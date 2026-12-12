import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  createDefaultAdapters,
  queryAllQuotas,
  type AgentAdapter,
  type HeadlessInvocation,
} from "../adapters/index.js";
import { findBinaryOnPath } from "../adapters/types.js";
import { appendAuditEvent, ensureStateLayout } from "../config.js";
import { saveMorningReport, type SavedReportPaths } from "../report/markdown.js";
import type {
  AgentQuotaReportRow,
  AuditEvent,
  Checkpoint,
  NightShiftConfig,
  NightShiftReport,
  QuotaSnapshot,
  TaskItem,
  TaskReportRow,
} from "../types.js";
import {
  computeAgentConsumedPercent,
  evaluateAgentBudget,
  evaluateGlobalBudget,
  pickPrimaryWindow,
  selectNextEligibleAgent,
  type AgentBudgetDecision,
} from "./budget.js";
import {
  buildHandoffContext,
  createOrLoadCheckpoint,
  findNextPendingChunkIndex,
  isProcessAlive,
  loadCheckpoint,
  saveCheckpoint,
} from "./checkpoint.js";
import {
  buildSafetyPromptPreamble,
  sanitizeTextForSecrets,
  validateCommandSafety,
  validateTargetPath,
} from "./guardrails.js";
import { loadQueue, saveQueue } from "./queue.js";
import { inspectSandboxChanges, prepareTaskSandbox } from "./sandbox.js";

export interface ChunkExecutionOutput {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  outputFileContent?: string;
  timedOut: boolean;
}

export type ChunkExecutor = (
  invocation: HeadlessInvocation,
  options: {
    timeoutMs: number;
    onSpawn?: (pid: number) => void;
    abortSignal?: AbortSignal;
  },
) => Promise<ChunkExecutionOutput>;

export interface RunNightShiftOptions {
  stateDir: string;
  config: NightShiftConfig;
  trigger: "manual" | "scheduled";
  dryRun?: boolean;
  adapters?: Map<string, AgentAdapter>;
  chunkExecutor?: ChunkExecutor;
  onLog?: (line: string) => void;
  onChildPidChange?: (pid: number | null) => void;
  shouldStop?: () => boolean;
}

export interface RunNightShiftResult {
  report: NightShiftReport;
  savedPaths: SavedReportPaths;
}

export function getRunLockPath(stateDir: string): string {
  return path.join(stateDir, "run.lock.json");
}

export function getStopFlagPath(stateDir: string): string {
  return path.join(stateDir, "stop.flag");
}

export function clearStopFlag(stateDir: string): void {
  const p = getStopFlagPath(stateDir);
  if (fs.existsSync(p)) {
    fs.rmSync(p, { force: true });
  }
}

export function hasStopFlag(stateDir: string): boolean {
  return fs.existsSync(getStopFlagPath(stateDir));
}

export const spawnHeadlessChunk: ChunkExecutor = async (invocation, options) => {
  const resolvedBin = (await findBinaryOnPath(invocation.command)) ?? invocation.command;

  let spawnCommand = resolvedBin;
  let spawnArgs = invocation.args;
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(resolvedBin)) {
    // Node >= 20.12 refuses direct spawn of .cmd/.bat without cmd.exe; only allow safe static args
    // (prompt content for .cmd wrappers like claude.cmd flows through stdin, never argv).
    const unsafeArg = invocation.args.find((a) => /[\r\n&|<>^%!]/.test(a));
    if (unsafeArg) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `拒绝通过 Windows .cmd 包装脚本传递含 Shell 元字符的参数`,
        timedOut: false,
      };
    }
    spawnCommand = process.env.ComSpec || "cmd.exe";
    spawnArgs = ["/d", "/c", resolvedBin, ...invocation.args];
  }

  return new Promise<ChunkExecutionOutput>((resolve) => {
    const child = spawn(spawnCommand, spawnArgs, {
      cwd: invocation.cwd,
      env: { ...process.env, ...invocation.env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    if (child.pid && options.onSpawn) {
      options.onSpawn(child.pid);
    }

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (stdout.length > 512_000) {
        stdout = stdout.slice(-512_000);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 256_000) {
        stderr = stderr.slice(-256_000);
      }
    });

    if (invocation.stdin !== undefined && child.stdin) {
      child.stdin.write(invocation.stdin, "utf8");
      child.stdin.end();
    } else {
      child.stdin?.end();
    }

    const timer =
      options.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            try {
              child.kill("SIGTERM");
            } catch {
              // Ignore kill error if already exited.
            }
          }, options.timeoutMs)
        : null;

    const onAbort = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore.
      }
    };
    options.abortSignal?.addEventListener("abort", onAbort, { once: true });

    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      options.abortSignal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode: 1,
        stdout,
        stderr: `${stderr}\n${err.message}`.trim(),
        timedOut,
      });
    });

    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      options.abortSignal?.removeEventListener("abort", onAbort);
      let outputFileContent: string | undefined;
      if (invocation.outputFile && fs.existsSync(invocation.outputFile)) {
        try {
          outputFileContent = fs.readFileSync(invocation.outputFile, "utf8");
        } catch {
          // Ignore output file read error.
        }
      }
      resolve({
        exitCode: code,
        stdout,
        stderr,
        outputFileContent,
        timedOut,
      });
    });
  });
};

function buildChunkPrompt(params: {
  checkpoint: Checkpoint;
  chunkIndex: number;
  sandboxPath: string;
}): string {
  const chunk = params.checkpoint.chunks[params.chunkIndex]!;
  const preamble = buildSafetyPromptPreamble({
    sandboxPath: params.sandboxPath,
    taskTitle: params.checkpoint.title,
    chunkIndex: params.chunkIndex,
    totalChunks: params.checkpoint.chunks.length,
    chunkTitle: chunk.title,
  });

  const sections = [preamble];
  if (params.checkpoint.handoffContext.trim()) {
    sections.push("", params.checkpoint.handoffContext.trim());
  }
  sections.push("", "【本块具体要求】", chunk.instructions);
  return sections.join("\n");
}

function isTaskRunnableNow(task: TaskItem, checkpoint: Checkpoint | null, nowMs: number): boolean {
  if (task.status === "queued" || task.status === "running") return true;
  if (task.status === "paused_quota") {
    const resumeAfter = checkpoint?.resumeAfter;
    if (!resumeAfter) return true;
    const resumeMs = Date.parse(resumeAfter);
    return Number.isNaN(resumeMs) || resumeMs <= nowMs;
  }
  return false;
}

export async function runNightShift(options: RunNightShiftOptions): Promise<RunNightShiftResult> {
  const { stateDir, config, trigger } = options;
  ensureStateLayout(stateDir);
  clearStopFlag(stateDir);

  const log = (msg: string) => {
    const line = `[${new Date().toISOString()}] ${sanitizeTextForSecrets(msg)}`;
    fs.appendFileSync(path.join(stateDir, "logs", "night-shift.log"), `${line}\n`, "utf8");
    options.onLog?.(line);
  };

  // Guard against concurrent night-shift runs corrupting queue/checkpoints/worktrees.
  const lockPath = getRunLockPath(stateDir);
  if (fs.existsSync(lockPath)) {
    try {
      const existingLock = JSON.parse(fs.readFileSync(lockPath, "utf8")) as {
        pid?: number;
        runId?: string;
      };
      if (
        existingLock.pid &&
        existingLock.pid !== process.pid &&
        isProcessAlive(existingLock.pid)
      ) {
        throw new Error(
          `已有夜班调度进程正在运行（PID ${existingLock.pid}, runId=${existingLock.runId ?? "unknown"}），请先等待完成或运行 stop 后再启动`,
        );
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes("已有夜班调度进程正在运行")) {
        throw err;
      }
      // Stale/corrupt lock file will be overwritten below.
    }
  }

  const adapters = options.adapters ?? createDefaultAdapters();
  const executor = options.chunkExecutor ?? spawnHeadlessChunk;
  const runId = `run-${new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14)}-${crypto
    .randomBytes(2)
    .toString("hex")}`;
  const startedAt = new Date().toISOString();
  const blockedEvents: AuditEvent[] = [];

  const recordAudit = (ev: Omit<AuditEvent, "timestamp">) => {
    const full: AuditEvent = { timestamp: new Date().toISOString(), ...ev };
    appendAuditEvent(stateDir, full);
    if (full.level === "blocked") {
      blockedEvents.push(full);
    }
  };

  const writeRunLock = (activeTaskId: string | null, childPid: number | null) => {
    const p = getRunLockPath(stateDir);
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(
      tmp,
      `${JSON.stringify(
        {
          runId,
          pid: process.pid,
          startedAt,
          activeTaskId,
          activeChildPid: childPid,
          updatedAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    fs.renameSync(tmp, p);
  };

  writeRunLock(null, null);

  const agentIds = config.agentOrder.filter((id) => adapters.has(id));
  const baselines = await queryAllQuotas(adapters, agentIds, {
    staleThresholdMinutes: config.staleThresholdMinutes,
  });
  const latestQuotas = new Map<string, QuotaSnapshot>(baselines);
  const wallHits = new Map<string, { hitAt: string; resetAt?: string | null; reason?: string }>();
  const brakedAgents = new Map<string, AgentBudgetDecision>();
  const chunksCompletedByAgent = new Map<string, number>();

  for (const id of agentIds) {
    chunksCompletedByAgent.set(id, 0);
  }

  const refreshAllDecisions = (): Map<string, AgentBudgetDecision> => {
    const map = new Map<string, AgentBudgetDecision>();
    for (const id of agentIds) {
      const existingBrake = brakedAgents.get(id);
      if (existingBrake) {
        map.set(id, existingBrake);
        continue;
      }
      const decision = evaluateAgentBudget({
        agentId: id,
        budget: config.budgets[id],
        baseline: baselines.get(id),
        current: latestQuotas.get(id),
        wallHit: wallHits.get(id),
      });
      if (decision.braked) {
        brakedAgents.set(id, decision);
      }
      map.set(id, decision);
    }
    return map;
  };

  log(`夜班开工 runId=${runId} trigger=${trigger} onBrake=${config.onBrake}`);
  for (const id of agentIds) {
    const snap = baselines.get(id);
    if (snap?.available && snap.stale) {
      log(`⚠️ [${id}] 基准额度采样可能已过期（${snap.note ?? "超过阈值未更新"}），将在执行后自动刷新`);
    }
  }

  const tasks = loadQueue(stateDir);
  const processedTaskIds = new Set<string>();
  let totalChunksExecuted = 0;
  let stopReason = "所有队列任务已处理完成";

  const shouldStopNow = () => hasStopFlag(stateDir) || Boolean(options.shouldStop?.());

  try {
    for (const task of tasks) {
      if (shouldStopNow()) {
        stopReason = "收到用户停止信号，已优雅收工";
        break;
      }

      const existingCp = loadCheckpoint(stateDir, task.id);
      if (!isTaskRunnableNow(task, existingCp, Date.now())) {
        continue;
      }

      processedTaskIds.add(task.id);

      // 1. Pre-authorized path guardrail check
      const pathCheck = validateTargetPath(task.targetPath, config.allowedPaths);
      if (!pathCheck.allowed) {
        task.status = "blocked";
        task.updatedAt = new Date().toISOString();
        saveQueue(stateDir, tasks);
        recordAudit({
          level: "blocked",
          category: "path",
          taskId: task.id,
          message: pathCheck.reason ?? "目标目录超出预授权范围",
        });
        log(`🚫 拦截任务 ${task.id}：${pathCheck.reason}`);
        continue;
      }

      // 2. Command / instruction safety guardrail check (check both description and all substeps)
      const fullTaskText = [task.description, ...(task.rawSubsteps ?? [])].join("\n");
      const cmdCheck = validateCommandSafety(fullTaskText, config);
      if (!cmdCheck.allowed) {
        task.status = "blocked";
        task.updatedAt = new Date().toISOString();
        saveQueue(stateDir, tasks);
        recordAudit({
          level: "blocked",
          category: "command",
          taskId: task.id,
          message: cmdCheck.reason ?? "任务包含禁止指令",
        });
        log(`🚫 拦截任务 ${task.id}：${cmdCheck.reason}`);
        continue;
      }

      // 3. Load or initialize checkpoint (recovers crashed/killed running chunks cleanly)
      const { checkpoint, resumed, recoveredFromCrash } = createOrLoadCheckpoint(stateDir, task);
      if (recoveredFromCrash) {
        log(`♻️ 检测到上次进程中断，任务 ${task.id} 将从第 ${checkpoint.currentChunkIndex + 1} 块续跑`);
      } else if (resumed) {
        log(`⏩ 任务 ${task.id} 从存档点续跑（已完成 ${checkpoint.chunks.filter((c) => c.status === "completed").length}/${checkpoint.chunks.length} 块）`);
      }

      // 4. Prepare isolated git worktree / sandbox folder
      const sandbox = await prepareTaskSandbox({
        stateDir,
        taskId: task.id,
        targetPath: task.targetPath,
      });
      checkpoint.sandboxPath = sandbox.sandboxPath;
      checkpoint.sandboxType = sandbox.sandboxType;
      checkpoint.gitBranch = sandbox.gitBranch;
      saveCheckpoint(stateDir, checkpoint);

      if (options.dryRun) {
        log(`[DRY-RUN] 任务 ${task.id} 已拆分为 ${checkpoint.chunks.length} 块，沙盒目录：${sandbox.sandboxPath}`);
        continue;
      }

      const candidateOrder = Array.from(
        new Set([...(task.preferredAgents ?? []), ...agentIds]),
      ).filter((id) => adapters.has(id));

      let preferredCurrentAgent: string | null = null;
      let shiftAbortedByGlobalCap = false;

      // 5. Execute chunks sequentially with live polling, soft brake, and checkpointing
      while (true) {
        if (shouldStopNow()) {
          stopReason = "收到用户停止信号，当前块完成后优雅收工";
          break;
        }

        const nextIdx = findNextPendingChunkIndex(checkpoint);
        if (nextIdx < 0) {
          checkpoint.status = "completed";
          checkpoint.ownerPid = null;
          checkpoint.resumeAfter = null;
          saveCheckpoint(stateDir, checkpoint);
          task.status = "completed";
          task.updatedAt = new Date().toISOString();
          saveQueue(stateDir, tasks);
          log(`✅ 任务 ${task.id} 全部 ${checkpoint.chunks.length} 块已完成`);
          break;
        }

        // Check global hard caps
        const globalDecision = evaluateGlobalBudget({
          config,
          baselines,
          currents: latestQuotas,
          chunksExecuted: totalChunksExecuted,
        });
        if (!globalDecision.canContinue) {
          stopReason = globalDecision.reason ?? "触发全局单晚硬上限";
          recordAudit({
            level: "warn",
            category: "budget",
            taskId: task.id,
            message: stopReason,
          });
          checkpoint.status = "paused_quota";
          checkpoint.ownerPid = null;
          saveCheckpoint(stateDir, checkpoint);
          task.status = "paused_quota";
          task.updatedAt = new Date().toISOString();
          saveQueue(stateDir, tasks);
          shiftAbortedByGlobalCap = true;
          log(`🛑 ${stopReason}`);
          break;
        }

        // Evaluate agent budgets & choose active agent
        const decisions = refreshAllDecisions();
        let chosenAgent: string | null = null;
        let earliestResetAt: string | null = null;

        if (preferredCurrentAgent && decisions.get(preferredCurrentAgent)?.canDispatch) {
          chosenAgent = preferredCurrentAgent;
        } else {
          const prevWasBraked =
            preferredCurrentAgent !== null && Boolean(decisions.get(preferredCurrentAgent)?.braked);

          if (prevWasBraked && config.onBrake === "pause") {
            const prevDecision = decisions.get(preferredCurrentAgent!);
            earliestResetAt = prevDecision?.earliestResetAt ?? null;
            chosenAgent = null;
          } else {
            const selection = selectNextEligibleAgent({
              candidateOrder,
              decisions,
            });
            chosenAgent = selection.agentId;
            earliestResetAt = selection.earliestResetAt;
            if (prevWasBraked && chosenAgent && chosenAgent !== preferredCurrentAgent) {
              log(`🔀 ${preferredCurrentAgent} 已刹车，带存档自动切换至 ${chosenAgent} 续跑任务 ${task.id}`);
              recordAudit({
                level: "info",
                category: "budget",
                taskId: task.id,
                agentId: chosenAgent,
                message: `从 ${preferredCurrentAgent} 切换至 ${chosenAgent} 续跑第 ${nextIdx + 1} 块`,
              });
            }
          }
        }

        if (!chosenAgent) {
          checkpoint.status = "paused_quota";
          checkpoint.resumeAfter = earliestResetAt;
          checkpoint.ownerPid = null;
          checkpoint.handoffContext = buildHandoffContext(checkpoint);
          saveCheckpoint(stateDir, checkpoint);
          task.status = "paused_quota";
          task.updatedAt = new Date().toISOString();
          saveQueue(stateDir, tasks);
          stopReason =
            config.onBrake === "pause"
              ? `Agent 触及预算刹车线，按策略挂起任务 ${task.id} 等待额度重置`
              : "所有可用 Agent 均已触及预算刹车线，挂起剩余任务";
          log(`⏸ ${stopReason}`);
          break;
        }

        preferredCurrentAgent = chosenAgent;
        const adapter = adapters.get(chosenAgent)!;
        const chunk = checkpoint.chunks[nextIdx]!;

        // Mark running and flush checkpoint BEFORE launching subprocess so a kill is recoverable!
        task.status = "running";
        task.updatedAt = new Date().toISOString();
        saveQueue(stateDir, tasks);

        checkpoint.status = "running";
        checkpoint.currentChunkIndex = nextIdx;
        checkpoint.lastAgentId = chosenAgent;
        checkpoint.ownerPid = process.pid;
        chunk.status = "running";
        chunk.agentId = chosenAgent;
        chunk.startedAt = new Date().toISOString();
        saveCheckpoint(stateDir, checkpoint);
        writeRunLock(task.id, null);

        log(`▶ [${chosenAgent}] 开始执行 ${task.id} 第 ${nextIdx + 1}/${checkpoint.chunks.length} 块：${chunk.title}`);

        const prompt = buildChunkPrompt({
          checkpoint,
          chunkIndex: nextIdx,
          sandboxPath: sandbox.workDir,
        });
        const outputFile = path.join(stateDir, "logs", `${task.id}-c${nextIdx + 1}.last.txt`);
        const invocation = adapter.buildHeadlessInvocation({
          prompt,
          cwd: sandbox.workDir,
          model: config.budgets[chosenAgent]?.model,
          outputFile,
          timeoutSec: config.chunkTimeoutMinutes * 60,
        });

        // Poll quota every pollIntervalSec while chunk is running (soft brake: NEVER kills active chunk!).
        const pollMs = Math.max(200, config.pollIntervalSec * 1000);
        let pollerBusy = false;
        const poller = setInterval(async () => {
          if (pollerBusy) return;
          pollerBusy = true;
          try {
            const snap = await adapter.getQuota({
              staleThresholdMinutes: config.staleThresholdMinutes,
            });
            latestQuotas.set(chosenAgent, snap);
            const midDecision = evaluateAgentBudget({
              agentId: chosenAgent,
              budget: config.budgets[chosenAgent],
              baseline: baselines.get(chosenAgent),
              current: snap,
              wallHit: wallHits.get(chosenAgent),
            });
            if (midDecision.braked && !brakedAgents.has(chosenAgent)) {
              brakedAgents.set(chosenAgent, midDecision);
              recordAudit({
                level: "warn",
                category: "budget",
                taskId: task.id,
                agentId: chosenAgent,
                message: `运行中轮询触发刹车（允许当前块跑完，结束后停派新块）：${midDecision.reason}`,
              });
              log(`🛑 [${chosenAgent}] 轮询触及刹车线（允许当前块跑完）：${midDecision.reason}`);
            }
          } catch {
            // Transient poll errors never abort active chunk.
          } finally {
            pollerBusy = false;
          }
        }, pollMs);

        let execResult: ChunkExecutionOutput;
        try {
          execResult = await executor(invocation, {
            timeoutMs: config.chunkTimeoutMinutes * 60 * 1000,
            onSpawn: (pid) => {
              writeRunLock(task.id, pid);
              options.onChildPidChange?.(pid);
            },
          });
        } finally {
          clearInterval(poller);
          writeRunLock(task.id, null);
          options.onChildPidChange?.(null);
        }

        totalChunksExecuted += 1;

        // Immediately refresh quota after chunk completes
        try {
          const postSnap = await adapter.getQuota({
            staleThresholdMinutes: config.staleThresholdMinutes,
          });
          latestQuotas.set(chosenAgent, postSnap);
          const postDecision = evaluateAgentBudget({
            agentId: chosenAgent,
            budget: config.budgets[chosenAgent],
            baseline: baselines.get(chosenAgent),
            current: postSnap,
            wallHit: wallHits.get(chosenAgent),
          });
          if (postDecision.braked && !brakedAgents.has(chosenAgent)) {
            brakedAgents.set(chosenAgent, postDecision);
            recordAudit({
              level: "warn",
              category: "budget",
              taskId: task.id,
              agentId: chosenAgent,
              message: `块完成后复核触发刹车：${postDecision.reason}`,
            });
            log(`🛑 [${chosenAgent}] 块完成后触及刹车线：${postDecision.reason}`);
          }
        } catch {
          // Keep previous snapshot if post-check fails.
        }

        // Inspect sandbox changes after chunk
        const changes = await inspectSandboxChanges({
          stateDir,
          taskId: task.id,
          sandboxPath: sandbox.sandboxPath,
          sandboxType: sandbox.sandboxType,
        });
        checkpoint.producedFiles = Array.from(
          new Set([...checkpoint.producedFiles, ...changes.producedFiles]),
        );

        const parsed = adapter.parseRunOutput(
          execResult.stdout,
          execResult.stderr,
          execResult.exitCode,
          execResult.outputFileContent,
        );

        chunk.finishedAt = new Date().toISOString();
        chunk.exitCode = execResult.exitCode;
        chunk.producedFiles = changes.producedFiles;

        if (parsed.rateLimited) {
          wallHits.set(chosenAgent, {
            hitAt: new Date().toISOString(),
            resetAt: parsed.rateLimitResetAt ?? null,
            reason: `执行返回限流信号：${sanitizeTextForSecrets(parsed.summary).slice(0, 160)}`,
          });
          chunk.status = "interrupted";
          chunk.error = `Agent ${chosenAgent} 撞限流墙，保留存档待切换/挂起`;
          checkpoint.lastError = chunk.error;
          checkpoint.handoffContext = buildHandoffContext(checkpoint);
          saveCheckpoint(stateDir, checkpoint);
          log(`🧱 [${chosenAgent}] 撞限流墙，已保存断点准备切换/挂起`);
          continue;
        }

        if (execResult.exitCode === 0 && !execResult.timedOut) {
          chunk.status = "completed";
          chunk.summary = sanitizeTextForSecrets(parsed.summary);
          chunk.error = undefined;
          checkpoint.lastError = undefined;
          chunksCompletedByAgent.set(
            chosenAgent,
            (chunksCompletedByAgent.get(chosenAgent) ?? 0) + 1,
          );
          checkpoint.handoffContext = buildHandoffContext(checkpoint);
          saveCheckpoint(stateDir, checkpoint);
          log(`✔ [${chosenAgent}] 完成 ${task.id} 第 ${nextIdx + 1}/${checkpoint.chunks.length} 块`);
        } else {
          chunk.status = "failed";
          chunk.error = execResult.timedOut
            ? `单块执行超时（>${config.chunkTimeoutMinutes} 分钟）`
            : sanitizeTextForSecrets(parsed.summary || `退出码 ${execResult.exitCode}`);
          checkpoint.retryCount += 1;
          checkpoint.lastError = chunk.error;
          checkpoint.handoffContext = buildHandoffContext(checkpoint);

          if (checkpoint.retryCount >= config.maxRetriesPerTask) {
            checkpoint.status = "failed";
            checkpoint.ownerPid = null;
            saveCheckpoint(stateDir, checkpoint);
            task.status = "failed";
            task.updatedAt = new Date().toISOString();
            saveQueue(stateDir, tasks);
            log(`❌ 任务 ${task.id} 达到最大重试上限（${checkpoint.retryCount}/${config.maxRetriesPerTask}），已停止：${chunk.error}`);
            break;
          } else {
            saveCheckpoint(stateDir, checkpoint);
            log(`⚠️ 任务 ${task.id} 第 ${nextIdx + 1} 块失败（第 ${checkpoint.retryCount}/${config.maxRetriesPerTask} 次），准备重试：${chunk.error}`);
          }
        }
      }

      if (shiftAbortedByGlobalCap) {
        break;
      }
    }
  } finally {
    const lockPath = getRunLockPath(stateDir);
    if (fs.existsSync(lockPath)) {
      fs.rmSync(lockPath, { force: true });
    }
  }

  // Final quota refresh for accurate morning report numbers
  const finalQuotas = await queryAllQuotas(adapters, agentIds, {
    staleThresholdMinutes: config.staleThresholdMinutes,
  });
  for (const [id, snap] of finalQuotas.entries()) {
    latestQuotas.set(id, snap);
  }

  const finalDecisions = refreshAllDecisions();
  const agentRows: AgentQuotaReportRow[] = agentIds.map((agentId) => {
    const base = baselines.get(agentId);
    const fin = latestQuotas.get(agentId);
    const decision = finalDecisions.get(agentId);
    const baseWin = pickPrimaryWindow(base);
    const finWin =
      (decision?.tightestWindow
        ? fin?.windows.find((w) => w.id === decision.tightestWindow?.windowId)
        : undefined) ?? pickPrimaryWindow(fin);
    const matchedBaseWin =
      finWin && base
        ? base.windows.find((w) => w.id === finWin.id) ??
          base.windows.find((w) => w.label === finWin.label) ??
          baseWin
        : baseWin;

    const displayedConsumed =
      matchedBaseWin && finWin
        ? Math.max(0, Math.round((matchedBaseWin.remainingPercent - finWin.remainingPercent) * 100) / 100)
        : computeAgentConsumedPercent(base, fin);

    return {
      agentId,
      displayName: fin?.displayName ?? base?.displayName ?? agentId,
      source: fin?.source ?? base?.source ?? "unavailable",
      windowLabel: finWin?.label ?? matchedBaseWin?.label ?? "-",
      baselineRemainingPercent: matchedBaseWin?.remainingPercent ?? null,
      finalRemainingPercent: finWin?.remainingPercent ?? null,
      consumedPercent: displayedConsumed,
      resetAt: finWin?.resetAt ?? decision?.earliestResetAt ?? null,
      sampledAt: fin?.sampledAt ?? null,
      stale: Boolean(fin?.stale),
      braked: Boolean(brakedAgents.has(agentId)),
      brakeReason: brakedAgents.get(agentId)?.reason,
      chunksCompleted: chunksCompletedByAgent.get(agentId) ?? 0,
    };
  });

  const taskRows: TaskReportRow[] = [];
  const reviewItems: string[] = [];

  for (const task of tasks) {
    if (!processedTaskIds.has(task.id) && task.status === "queued") continue;
    const cp = loadCheckpoint(stateDir, task.id);
    let diffStat = "";
    if (cp?.sandboxPath && cp.sandboxType) {
      const inspected = await inspectSandboxChanges({
        stateDir,
        taskId: task.id,
        sandboxPath: cp.sandboxPath,
        sandboxType: cp.sandboxType,
      });
      diffStat = inspected.diffStat;
    }

    const agentsUsed = cp
      ? Array.from(new Set(cp.chunks.map((c) => c.agentId).filter((a): a is string => Boolean(a))))
      : [];
    const completedChunks = cp ? cp.chunks.filter((c) => c.status === "completed").length : 0;
    const totalChunks = cp ? cp.chunks.length : 0;
    const producedFiles = cp?.producedFiles ?? [];

    taskRows.push({
      taskId: task.id,
      title: task.title,
      status: task.status,
      completedChunks,
      totalChunks,
      agentsUsed,
      producedFiles,
      sandboxPath: cp?.sandboxPath,
      gitBranch: cp?.gitBranch,
      diffStat,
      failureReason:
        task.status === "blocked"
          ? blockedEvents.find((e) => e.taskId === task.id)?.message
          : cp?.lastError,
      resumeAfter: cp?.resumeAfter ?? null,
    });

    if (cp?.gitBranch && producedFiles.length > 0) {
      reviewItems.push(
        `审阅任务「${task.title}」的待审分支 \`${cp.gitBranch}\`（${producedFiles.length} 个文件）：先运行 \`git diff HEAD...${cp.gitBranch}\`，确认无误后再手动合并`,
      );
    } else if (cp?.sandboxPath && producedFiles.length > 0) {
      reviewItems.push(
        `审阅任务「${task.title}」的沙盒产出目录 \`${cp.sandboxPath}\`（${producedFiles.length} 个文件），确认后再手动复制回项目`,
      );
    }
    if (task.status === "paused_quota") {
      reviewItems.push(
        `任务「${task.title}」因额度刹车挂起（已完成 ${completedChunks}/${totalChunks} 块），额度重置后可运行 \`quota-night-shift run\` 从存档续跑`,
      );
    }
    if (task.status === "failed" || task.status === "blocked") {
      reviewItems.push(
        `排查任务「${task.title}」的失败/拦截原因（${cp?.lastError ?? "见安全审计记录"}）`,
      );
    }
  }

  const finishedAt = new Date().toISOString();
  const report: NightShiftReport = {
    runId,
    startedAt,
    finishedAt,
    trigger,
    onBrake: config.onBrake,
    stopReason,
    agents: agentRows,
    tasks: taskRows,
    blockedEvents,
    reviewItems,
  };

  const savedPaths = saveMorningReport(stateDir, report);
  log(`🌅 晨报已生成：${savedPaths.markdownPath} & ${savedPaths.svgPath}`);
  return { report, savedPaths };
}
