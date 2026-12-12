#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDefaultAdapters, queryAllQuotas } from "./adapters/index.js";
import {
  DEFAULT_SAFETY_BUFFER_PERCENT,
  loadConfig,
  resolveStateDir,
  saveConfig,
} from "./config.js";
import { loadCheckpoint } from "./core/checkpoint.js";
import {
  computeNextTriggerDate,
  generateManualOsScheduleCommand,
  readDaemonState,
  runDaemonLoop,
  spawnBackgroundDaemon,
  stopNightShiftAndDaemon,
  validateTimeHHMM,
} from "./core/daemon.js";
import { validateCommandSafety, validateTargetPath } from "./core/guardrails.js";
import { addTask, loadQueue, parseTasksMarkdown } from "./core/queue.js";
import { runNightShift } from "./core/runner.js";
import type { BrakePolicy, NightShiftConfig, QuotaSnapshot } from "./types.js";

const __filename = fileURLToPath(import.meta.url);

function readPackageVersion(): string {
  try {
    const pkgPath = path.resolve(path.dirname(__filename), "..", "..", "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

interface ParsedCliArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean | string[]>;
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const command = argv[0] && !argv[0].startsWith("-") ? argv[0] : "help";
  const rest = command === "help" && argv[0]?.startsWith("-") ? argv : argv.slice(1);
  const positionals: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};

  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (!token.startsWith("-")) {
      positionals.push(token);
      continue;
    }

    const eqIdx = token.indexOf("=");
    let key: string;
    let value: string | boolean = true;

    if (eqIdx > 0) {
      key = token.slice(0, eqIdx).replace(/^-+/, "");
      value = token.slice(eqIdx + 1);
    } else {
      key = token.replace(/^-+/, "");
      const next = rest[i + 1];
      if (
        next !== undefined &&
        !next.startsWith("-") &&
        ![
          "json",
          "dry-run",
          "force",
          "once",
          "no-start",
          "print-schtasks",
          "help",
          "h",
          "version",
          "v",
        ].includes(key)
      ) {
        value = next;
        i++;
      }
    }

    const existing = flags[key];
    if (existing === undefined) {
      flags[key] = value;
    } else if (Array.isArray(existing)) {
      existing.push(String(value));
    } else {
      flags[key] = [String(existing), String(value)];
    }
  }

  return { command, positionals, flags };
}

function getFlagString(flags: ParsedCliArgs["flags"], ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = flags[k];
    if (typeof v === "string") return v;
    if (Array.isArray(v) && v.length > 0) return v[v.length - 1];
  }
  return undefined;
}

function getFlagBool(flags: ParsedCliArgs["flags"], ...keys: string[]): boolean {
  return keys.some((k) => flags[k] === true || flags[k] === "true");
}

function formatLocalTs(iso: string | null | undefined): string {
  if (!iso) return "未知";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function applyBudgetFlags(config: NightShiftConfig, flags: ParsedCliArgs["flags"]): void {
  const agentsStr = getFlagString(flags, "agents", "agent");
  if (agentsStr) {
    const list = agentsStr
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (list.length > 0) {
      config.agentOrder = list;
      for (const id of Object.keys(config.budgets)) {
        config.budgets[id] = { ...config.budgets[id], enabled: list.includes(id) };
      }
    }
  }

  const maxDropRaw = getFlagString(flags, "max-drop", "budget");
  const minRemRaw = getFlagString(flags, "min-remaining");
  const bufferRaw = getFlagString(flags, "safety-buffer");
  const onBrakeRaw = getFlagString(flags, "on-brake");
  const pollRaw = getFlagString(flags, "poll", "poll-interval");

  if (onBrakeRaw === "switch" || onBrakeRaw === "pause") {
    config.onBrake = onBrakeRaw as BrakePolicy;
  }
  if (pollRaw && Number.isFinite(Number(pollRaw))) {
    config.pollIntervalSec = Math.max(5, Math.min(300, Number(pollRaw)));
  }

  const maxDrop = maxDropRaw !== undefined && !maxDropRaw.includes("=") ? Number(maxDropRaw) : undefined;
  const minRem = minRemRaw !== undefined ? Number(minRemRaw) : undefined;
  const safetyBuffer = bufferRaw !== undefined ? Number(bufferRaw) : undefined;

  for (const agentId of config.agentOrder) {
    const prev = config.budgets[agentId] ?? { enabled: true, safetyBufferPercent: DEFAULT_SAFETY_BUFFER_PERCENT };
    config.budgets[agentId] = {
      ...prev,
      enabled: true,
      ...(typeof maxDrop === "number" && Number.isFinite(maxDrop) ? { maxDropPercent: maxDrop } : {}),
      ...(typeof minRem === "number" && Number.isFinite(minRem) ? { minRemainingPercent: minRem } : {}),
      ...(typeof safetyBuffer === "number" && Number.isFinite(safetyBuffer)
        ? { safetyBufferPercent: safetyBuffer }
        : {}),
    };
  }

  // Support per-agent budget overrides: --budget codex=3:20 (maxDrop=3, minRemaining=20)
  const budgetEntries = flags["budget"];
  const budgetList = Array.isArray(budgetEntries)
    ? budgetEntries
    : typeof budgetEntries === "string"
      ? [budgetEntries]
      : [];
  for (const entry of budgetList) {
    if (!entry.includes("=")) continue;
    const [agentId, spec] = entry.split("=");
    if (!agentId || !spec) continue;
    const [dropStr, minStr] = spec.split(":");
    const prev = config.budgets[agentId] ?? { enabled: true, safetyBufferPercent: DEFAULT_SAFETY_BUFFER_PERCENT };
    config.budgets[agentId] = {
      ...prev,
      enabled: true,
      ...(dropStr ? { maxDropPercent: Number(dropStr) } : {}),
      ...(minStr ? { minRemainingPercent: Number(minStr) } : {}),
    };
  }
}

export function formatStatusOutput(params: {
  quotas: Map<string, QuotaSnapshot>;
  agentOrder: string[];
  daemonRunning: boolean;
  daemonPid?: number;
  scheduleAt?: string;
  nextRunAt?: string | null;
  queueCount: number;
  pausedCount: number;
  completedCount: number;
  stateDir: string;
}): string {
  const lines: string[] = [];
  lines.push("=== Quota Night Shift 状态 ===");
  lines.push(`状态目录: ${params.stateDir}`);
  lines.push(
    `守护进程: ${params.daemonRunning ? `运行中 (PID ${params.daemonPid})` : "未运行"}${
      params.scheduleAt ? ` | 定时: 每天 ${params.scheduleAt}` : ""
    }${params.nextRunAt ? ` | 下次触发: ${formatLocalTs(params.nextRunAt)}` : ""}`,
  );
  lines.push(
    `任务队列: 排队 ${params.queueCount} | 额度挂起 ${params.pausedCount} | 已完成 ${params.completedCount}`,
  );
  lines.push("");
  lines.push("各 Agent 额度:");

  for (const id of params.agentOrder) {
    const snap = params.quotas.get(id);
    if (!snap) continue;
    const staleTag = snap.stale
      ? ` [⚠️ 可能已过期${snap.staleAgeMinutes !== undefined ? `，已 ${snap.staleAgeMinutes} 分钟未更新` : ""}]`
      : "";
    const sampleStr = snap.sampledAt ? formatLocalTs(snap.sampledAt) : "无采样";

    lines.push(`- ${snap.displayName} (${snap.agentId}) | 来源: ${snap.source}${snap.planType ? ` | plan=${snap.planType}` : ""}`);
    lines.push(`  采样时间: ${sampleStr}${staleTag}`);

    if (snap.windows.length > 0) {
      for (const w of snap.windows) {
        const resetStr = w.resetAt ? formatLocalTs(w.resetAt) : "无（满额或未提供）";
        lines.push(
          `  · [${w.label}] 剩余 ${w.displayRemainingPercent}% (精确 ${Math.round(w.remainingPercent * 100) / 100}%) | 重置时间: ${resetStr}`,
        );
      }
    } else {
      lines.push(`  · ${snap.note ?? "无可用额度窗口数据"}`);
    }
    if (snap.note && snap.windows.length > 0) {
      lines.push(`  · 说明: ${snap.note}`);
    }
  }

  return lines.join("\n");
}

function printHelp(): void {
  console.log(`quota-night-shift (qns) — 睡后收入：本地多 Agent 通宵调度器

用法:
  quota-night-shift <command> [options]

核心命令:
  add <一句话任务> [--path <目录>] [--agent <id1,id2>]
  add --file <tasks.md> [--path <目录>]
      添加单条任务或从 Markdown 清单批量导入任务

  status [--json]
      查看本机 Codex / Antigravity(Gemini & 3P) / Claude Code 实时额度、采样时间（超 10 分钟标注可能已过期）、守护进程与队列状态

  run [--agents codex,antigravity:3p] [--max-drop 3] [--min-remaining 20] [--on-brake switch|pause] [--poll 45] [--dry-run]
      立即启动一次夜班调度（支持从中断存档点自动续跑）

  schedule --at <HH:MM> [--once] [--agents ...] [--max-drop ...] [--on-brake switch|pause] [--no-start]
      设定每天固定开工时间（如 --at 01:00）并启动轻量后台 Node 守护进程（同时打印手动 schtasks/crontab 参考命令，绝不自动篡改系统计划任务）

  report [--json]
      查看最近一次晨报（Markdown 内容与可分享 SVG 卡片路径）

  stop [--force]
      优雅停止正在运行的夜班任务与后台守护进程（--force 立即终止子进程）

通用选项:
  --workspace <dir>   工作区根目录（默认当前目录）
  --state-dir <dir>   状态与存档目录（默认 <workspace>/.night-shift）
`);
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const parsed = parseCliArgs(argv);
  const workspaceRoot = path.resolve(getFlagString(parsed.flags, "workspace") ?? process.cwd());
  const stateDir = resolveStateDir(workspaceRoot, getFlagString(parsed.flags, "state-dir"));

  if (getFlagBool(parsed.flags, "version", "v")) {
    console.log(`quota-night-shift ${readPackageVersion()}`);
    return 0;
  }

  if (parsed.command === "help" || getFlagBool(parsed.flags, "help", "h")) {
    printHelp();
    return 0;
  }

  if (parsed.command === "__daemon-loop") {
    await runDaemonLoop({ workspaceRoot, stateDir });
    return 0;
  }

  const config = loadConfig(workspaceRoot, stateDir);

  switch (parsed.command) {
    case "add": {
      const targetPath = path.resolve(
        getFlagString(parsed.flags, "path", "repo", "dir") ?? workspaceRoot,
      );
      const pathCheck = validateTargetPath(targetPath, config.allowedPaths);
      if (!pathCheck.allowed) {
        console.error(`🚫 拒绝添加任务：${pathCheck.reason}`);
        return 1;
      }

      const preferredAgents = getFlagString(parsed.flags, "agent", "agents")
        ?.split(",")
        .map((s) => s.trim())
        .filter(Boolean);

      const mdFile = getFlagString(parsed.flags, "file", "f");
      if (mdFile) {
        const resolvedMd = path.resolve(mdFile);
        if (!fs.existsSync(resolvedMd)) {
          console.error(`未找到任务清单文件：${resolvedMd}`);
          return 1;
        }
        const mdContent = fs.readFileSync(resolvedMd, "utf8");
        const parsedTasks = parseTasksMarkdown(mdContent, targetPath);
        const added = [];
        let rejected = 0;

        for (const item of parsedTasks) {
          const itemPathCheck = validateTargetPath(item.targetPath, config.allowedPaths);
          if (!itemPathCheck.allowed) {
            console.error(`🚫 跳过越权路径任务「${item.title}」：${itemPathCheck.reason}`);
            rejected++;
            continue;
          }
          const fullText = [item.description, ...item.rawSubsteps].join("\n");
          const itemCmdCheck = validateCommandSafety(fullText, config);
          if (!itemCmdCheck.allowed) {
            console.error(`🚫 跳过危险指令任务「${item.title}」：${itemCmdCheck.reason}`);
            rejected++;
            continue;
          }
          added.push(
            addTask(stateDir, {
              title: item.title,
              description: item.description,
              targetPath: item.targetPath,
              rawSubsteps: item.rawSubsteps,
              preferredAgents,
              source: "markdown",
            }),
          );
        }

        console.log(`已从 ${resolvedMd} 导入 ${added.length} 条任务${rejected > 0 ? `（拦截 ${rejected} 条越权/危险任务）` : ""}：`);
        for (const t of added) {
          console.log(`  - [${t.id}] ${t.title}`);
        }
        return added.length === 0 && rejected > 0 ? 1 : 0;
      }

      const description = parsed.positionals.join(" ").trim();
      if (!description) {
        console.error('请提供任务描述，例如：quota-night-shift add "给 utils.ts 补全单元测试"');
        return 1;
      }

      const cmdCheck = validateCommandSafety(description, config);
      if (!cmdCheck.allowed) {
        console.error(`🚫 任务命中安全护栏，拒绝入队：${cmdCheck.reason}`);
        return 1;
      }

      const item = addTask(stateDir, {
        description,
        targetPath,
        preferredAgents,
        source: "cli",
      });
      console.log(`已加入夜班队列：[${item.id}] ${item.title}`);
      console.log(`目标目录：${item.targetPath}`);
      return 0;
    }

    case "status": {
      const adapters = createDefaultAdapters();
      const allIds = Array.from(
        new Set([...config.agentOrder, "codex", "antigravity:3p", "antigravity:gemini", "claude-code"]),
      ).filter((id) => adapters.has(id));
      const quotas = await queryAllQuotas(adapters, allIds, {
        staleThresholdMinutes: config.staleThresholdMinutes,
      });
      const { state: daemonState, running: daemonRunning } = readDaemonState(stateDir);
      const tasks = loadQueue(stateDir);
      const queueCount = tasks.filter((t) => t.status === "queued" || t.status === "running").length;
      const pausedCount = tasks.filter((t) => t.status === "paused_quota").length;
      const completedCount = tasks.filter((t) => t.status === "completed").length;

      if (getFlagBool(parsed.flags, "json")) {
        console.log(
          JSON.stringify(
            {
              stateDir,
              daemon: { running: daemonRunning, state: daemonState },
              schedule: config.schedule ?? null,
              queue: {
                queued: queueCount,
                paused: pausedCount,
                completed: completedCount,
                tasks: tasks.map((t) => {
                  const cp = loadCheckpoint(stateDir, t.id);
                  return {
                    id: t.id,
                    title: t.title,
                    status: t.status,
                    progress: cp
                      ? `${cp.chunks.filter((c) => c.status === "completed").length}/${cp.chunks.length}`
                      : "0/0",
                  };
                }),
              },
              quotas: Object.fromEntries(quotas.entries()),
            },
            null,
            2,
          ),
        );
        return 0;
      }

      console.log(
        formatStatusOutput({
          quotas,
          agentOrder: allIds,
          daemonRunning,
          daemonPid: daemonState?.pid,
          scheduleAt: config.schedule?.at,
          nextRunAt: daemonState?.nextRunAt ?? null,
          queueCount,
          pausedCount,
          completedCount,
          stateDir,
        }),
      );
      return 0;
    }

    case "run": {
      applyBudgetFlags(config, parsed.flags);
      saveConfig(stateDir, config);
      const dryRun = getFlagBool(parsed.flags, "dry-run");
      const result = await runNightShift({
        stateDir,
        config,
        trigger: "manual",
        dryRun,
        onLog: (line) => console.log(line),
      });
      console.log("");
      console.log(`晨报 Markdown: ${result.savedPaths.markdownPath}`);
      console.log(`晨报 SVG 卡片: ${result.savedPaths.svgPath}`);
      return 0;
    }

    case "schedule": {
      const atRaw = getFlagString(parsed.flags, "at");
      if (!atRaw) {
        console.error("请通过 --at 指定开工时间，例如：quota-night-shift schedule --at 01:00");
        return 1;
      }
      const { normalized } = validateTimeHHMM(atRaw);
      applyBudgetFlags(config, parsed.flags);
      config.schedule = {
        at: normalized,
        enabled: true,
        once: getFlagBool(parsed.flags, "once"),
        lastTriggeredDate: config.schedule?.lastTriggeredDate,
      };
      saveConfig(stateDir, config);

      const nextTrigger = computeNextTriggerDate(normalized, new Date(), config.schedule.lastTriggeredDate);
      console.log(`已保存定时计划：${config.schedule.once ? "单次" : "每天"} ${normalized} 自动开始夜班`);
      console.log(`预计下次触发时间：${formatLocalTs(nextTrigger.toISOString())}`);

      if (!getFlagBool(parsed.flags, "no-start")) {
        const daemon = spawnBackgroundDaemon({
          cliEntryPath: __filename,
          workspaceRoot,
          stateDir,
        });
        console.log(
          daemon.alreadyRunning
            ? `轻量后台守护进程已在运行中（PID ${daemon.pid}，已自动加载新计划）`
            : `已启动轻量后台守护进程（PID ${daemon.pid}，可用 stop 命令停止）`,
        );
      }

      const osHint = generateManualOsScheduleCommand({
        atHHMM: normalized,
        workspaceRoot,
        stateDir,
        cliEntryPath: __filename,
      });
      console.log("");
      console.log(`如需开机自启，可手动执行以下 ${osHint.platformLabel}：`);
      console.log(`  注册: ${osHint.command}`);
      console.log(`  取消: ${osHint.removeCommand}`);
      return 0;
    }

    case "report": {
      const latestPath = path.join(stateDir, "reports", "latest.json");
      if (!fs.existsSync(latestPath)) {
        console.log("暂无晨报记录。可先运行 quota-night-shift run 生成晨报。");
        return 0;
      }
      const ptr = JSON.parse(fs.readFileSync(latestPath, "utf8")) as {
        markdownPath: string;
        svgPath: string;
        jsonPath: string;
      };
      if (getFlagBool(parsed.flags, "json")) {
        console.log(fs.readFileSync(ptr.jsonPath, "utf8"));
        return 0;
      }
      console.log(fs.readFileSync(ptr.markdownPath, "utf8"));
      console.log("---");
      console.log(`Markdown 文件: ${ptr.markdownPath}`);
      console.log(`SVG 卡片文件: ${ptr.svgPath}`);
      return 0;
    }

    case "stop": {
      const force = getFlagBool(parsed.flags, "force");
      const res = stopNightShiftAndDaemon(stateDir, { force });
      console.log(
        `已发出停止信号（stop.flag 已写入）${
          res.stoppedDaemonPid ? `；已停止守护进程 PID ${res.stoppedDaemonPid}` : ""
        }${res.stoppedRunPid ? `；已终止运行进程 PID ${res.stoppedRunPid}` : ""}`,
      );
      return 0;
    }

    default:
      console.error(`未知命令：${parsed.command}`);
      printHelp();
      return 1;
  }
}

function isDirectCliExecution(): boolean {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  }
}

if (isDirectCliExecution()) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    },
  );
}
