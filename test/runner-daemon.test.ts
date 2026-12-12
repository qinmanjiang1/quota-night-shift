import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { AgentAdapter } from "../src/adapters/index.js";
import { main as cliMain } from "../src/cli.js";
import { createDefaultConfig } from "../src/config.js";
import { loadCheckpoint, saveCheckpoint } from "../src/core/checkpoint.js";
import {
  computeNextTriggerDate,
  generateManualOsScheduleCommand,
  shouldTriggerScheduleNow,
  validateTimeHHMM,
} from "../src/core/daemon.js";
import { addTask, loadQueue, updateTaskStatus } from "../src/core/queue.js";
import { getRunLockPath, runNightShift } from "../src/core/runner.js";
import type { QuotaSnapshot } from "../src/types.js";

function makeMockAdapter(
  id: string,
  displayName: string,
  getRemaining: () => number,
  resetAt = "2026-12-15T06:00:00.000Z",
): AgentAdapter {
  return {
    id,
    displayName,
    cliName: id,
    async probe() {
      return { installed: true, binaryPath: id, version: "mock-1.0" };
    },
    async getQuota() {
      const rem = getRemaining();
      const snap: QuotaSnapshot = {
        agentId: id,
        displayName,
        installed: true,
        available: true,
        source: "cli-json",
        windows: [
          {
            id: "primary",
            label: "5h",
            usedPercent: 100 - rem,
            remainingPercent: rem,
            displayRemainingPercent: Math.round(rem),
            resetAt,
          },
        ],
        sampledAt: new Date().toISOString(),
        fetchedAt: new Date().toISOString(),
        stale: false,
      };
      return snap;
    },
    buildHeadlessInvocation(params) {
      return { command: id, args: ["--mock"], stdin: params.prompt, cwd: params.cwd };
    },
    parseRunOutput(stdout, stderr, exitCode) {
      return {
        summary: stdout.trim() || stderr.trim() || `exit=${exitCode}`,
        rateLimited: /429|rate limit/i.test(`${stdout}\n${stderr}`),
        rateLimitResetAt: null,
      };
    },
  };
}

describe("Runner end-to-end orchestration (mocked, zero quota burned)", () => {
  it("finishes active chunk on brake, switches to backup agent with handoff, and reconciles morning report", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qns-run-switch-"));
    try {
      const projectDir = path.join(tmpDir, "app");
      const stateDir = path.join(tmpDir, ".night-shift");
      fs.mkdirSync(projectDir, { recursive: true });
      fs.writeFileSync(path.join(projectDir, "index.ts"), "export const a = 1;\n", "utf8");

      const config = createDefaultConfig(tmpDir);
      config.allowedPaths = [tmpDir];
      config.agentOrder = ["codex", "antigravity:3p"];
      config.onBrake = "switch";
      config.pollIntervalSec = 5;
      config.budgets["codex"] = { enabled: true, maxDropPercent: 3, safetyBufferPercent: 2 };
      config.budgets["antigravity:3p"] = { enabled: true, maxDropPercent: 10, safetyBufferPercent: 2 };

      addTask(stateDir, {
        description: "创建 step1.txt 写入第一块产出；创建 step2.txt 写入第二块产出",
        targetPath: projectDir,
      });

      let codexRemaining = 99;
      let agy3pRemaining = 50;
      const adapters = new Map<string, AgentAdapter>([
        ["codex", makeMockAdapter("codex", "Codex", () => codexRemaining)],
        ["antigravity:3p", makeMockAdapter("antigravity:3p", "Antigravity (Claude/GPT 3P)", () => agy3pRemaining)],
      ]);

      const executionTrace: { agent: string; prompt: string }[] = [];
      const result = await runNightShift({
        stateDir,
        config,
        trigger: "manual",
        adapters,
        chunkExecutor: async (inv) => {
          executionTrace.push({ agent: inv.command, prompt: inv.stdin ?? "" });
          if (inv.command === "codex") {
            fs.writeFileSync(path.join(inv.cwd, "step1.txt"), "done by codex\n", "utf8");
            // Drop codex by 2 percentage points (99 -> 97), crossing 3% maxDrop + 2% cushion (stop line 98)
            codexRemaining = 97;
            return { exitCode: 0, stdout: "step1 written by codex", stderr: "", timedOut: false };
          }
          fs.writeFileSync(path.join(inv.cwd, "step2.txt"), "done by agy 3p\n", "utf8");
          agy3pRemaining = 48.5;
          return { exitCode: 0, stdout: "step2 written by agy 3p", stderr: "", timedOut: false };
        },
      });

      assert.equal(executionTrace.length, 2);
      assert.equal(executionTrace[0]?.agent, "codex");
      assert.equal(executionTrace[1]?.agent, "antigravity:3p");
      // Second agent must receive checkpoint handoff context mentioning chunk 1 and step1.txt
      assert.match(executionTrace[1]?.prompt ?? "", /无需重做/);
      assert.match(executionTrace[1]?.prompt ?? "", /step1\.txt/);

      assert.equal(result.report.tasks[0]?.status, "completed");
      assert.equal(result.report.tasks[0]?.completedChunks, 2);
      assert.deepEqual(result.report.tasks[0]?.agentsUsed, ["codex", "antigravity:3p"]);

      const codexRow = result.report.agents.find((a) => a.agentId === "codex");
      const agyRow = result.report.agents.find((a) => a.agentId === "antigravity:3p");
      assert.equal(codexRow?.baselineRemainingPercent, 99);
      assert.equal(codexRow?.finalRemainingPercent, 97);
      assert.equal(codexRow?.consumedPercent, 2);
      assert.equal(codexRow?.braked, true);
      assert.equal(agyRow?.consumedPercent, 1.5);
      assert.equal(agyRow?.braked, false);

      assert.ok(fs.existsSync(result.savedPaths.markdownPath));
      assert.ok(fs.existsSync(result.savedPaths.svgPath));
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Ignore transient Windows temp lock.
      }
    }
  });

  it("pauses task when onBrake=pause and resumes from checkpoint after simulated mid-run kill", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qns-run-resume-"));
    try {
      const projectDir = path.join(tmpDir, "app");
      const stateDir = path.join(tmpDir, ".night-shift");
      fs.mkdirSync(projectDir, { recursive: true });

      const config = createDefaultConfig(tmpDir);
      config.allowedPaths = [tmpDir];
      config.agentOrder = ["codex"];
      config.onBrake = "pause";
      config.budgets["codex"] = { enabled: true, maxDropPercent: 10, safetyBufferPercent: 2 };

      const task = addTask(stateDir, {
        description: "步骤一：生成 alpha.txt；步骤二：生成 beta.txt",
        targetPath: projectDir,
      });

      const adapters = new Map<string, AgentAdapter>([
        ["codex", makeMockAdapter("codex", "Codex", () => 95)],
      ]);

      // First run: execute chunk 1, then simulate crash during chunk 2 by setting checkpoint state directly
      const executedChunks: number[] = [];
      let callCount = 0;
      await runNightShift({
        stateDir,
        config,
        trigger: "manual",
        adapters,
        chunkExecutor: async (inv) => {
          callCount++;
          if (callCount === 1) {
            executedChunks.push(1);
            fs.writeFileSync(path.join(inv.cwd, "alpha.txt"), "ok\n", "utf8");
            return { exitCode: 0, stdout: "chunk 1 ok", stderr: "", timedOut: false };
          }
          // Simulate kill during chunk 2 via stop.flag + leaving checkpoint running
          const cp = loadCheckpoint(stateDir, task.id)!;
          cp.ownerPid = 999_999;
          cp.status = "running";
          cp.chunks[1]!.status = "running";
          saveCheckpoint(stateDir, cp);
          return { exitCode: 137, stdout: "", stderr: "killed", timedOut: false };
        },
      });

      // Reset task & checkpoint to exact state left by a hard SIGKILL mid-chunk-2
      updateTaskStatus(stateDir, task.id, "running");
      const killedCp = loadCheckpoint(stateDir, task.id)!;
      killedCp.status = "running";
      killedCp.ownerPid = 999_999;
      killedCp.retryCount = 0;
      killedCp.chunks[0]!.status = "completed";
      killedCp.chunks[1]!.status = "running";
      saveCheckpoint(stateDir, killedCp);

      // Restart runner: MUST skip chunk 1 and execute ONLY chunk 2
      const secondRunPrompts: string[] = [];
      const second = await runNightShift({
        stateDir,
        config,
        trigger: "manual",
        adapters,
        chunkExecutor: async (inv) => {
          secondRunPrompts.push(inv.stdin ?? "");
          fs.writeFileSync(path.join(inv.cwd, "beta.txt"), "resumed\n", "utf8");
          return { exitCode: 0, stdout: "chunk 2 resumed ok", stderr: "", timedOut: false };
        },
      });

      assert.equal(secondRunPrompts.length, 1);
      assert.match(secondRunPrompts[0] ?? "", /第 2\/2 块/);
      assert.equal(second.report.tasks[0]?.status, "completed");
      assert.equal(second.report.tasks[0]?.completedChunks, 2);
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Ignore transient Windows temp lock.
      }
    }
  });

  it("terminates cleanly without infinite switch loop when every agent hits a rate-limit wall", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qns-run-wall-"));
    try {
      const projectDir = path.join(tmpDir, "app");
      const stateDir = path.join(tmpDir, ".night-shift");
      fs.mkdirSync(projectDir, { recursive: true });

      const config = createDefaultConfig(tmpDir);
      config.allowedPaths = [tmpDir];
      config.agentOrder = ["codex", "antigravity:3p"];
      config.onBrake = "switch";

      addTask(stateDir, { description: "创建 hello.txt", targetPath: projectDir });

      const adapters = new Map<string, AgentAdapter>([
        ["codex", makeMockAdapter("codex", "Codex", () => 90)],
        ["antigravity:3p", makeMockAdapter("antigravity:3p", "AGY 3P", () => 50)],
      ]);

      const tried: string[] = [];
      const result = await runNightShift({
        stateDir,
        config,
        trigger: "manual",
        adapters,
        chunkExecutor: async (inv) => {
          tried.push(inv.command);
          return { exitCode: 1, stdout: "", stderr: "429 rate limit exceeded", timedOut: false };
        },
      });

      // Each agent tried exactly once, then paused cleanly — no infinite loop!
      assert.deepEqual(tried, ["codex", "antigravity:3p"]);
      assert.equal(result.report.tasks[0]?.status, "paused_quota");
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Ignore transient Windows temp lock.
      }
    }
  });

  it("rejects concurrent runNightShift when another live PID holds run.lock.json", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qns-run-lock-"));
    try {
      const stateDir = path.join(tmpDir, ".night-shift");
      fs.mkdirSync(stateDir, { recursive: true });
      // Use parent PID (guaranteed alive and != process.pid) to simulate another live runner.
      fs.writeFileSync(
        getRunLockPath(stateDir),
        JSON.stringify({ runId: "existing", pid: process.ppid }),
        "utf8",
      );

      const config = createDefaultConfig(tmpDir);
      await assert.rejects(
        () => runNightShift({ stateDir, config, trigger: "manual" }),
        /已有夜班调度进程正在运行/,
      );
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Ignore transient Windows temp lock.
      }
    }
  });

  it("blocks out-of-scope [path: ...] and forbidden substep commands during CLI add --file", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qns-md-guard-"));
    try {
      const workspace = path.join(tmpDir, "ws");
      const stateDir = path.join(tmpDir, ".night-shift");
      fs.mkdirSync(workspace, { recursive: true });
      const mdPath = path.join(workspace, "tasks.md");
      fs.writeFileSync(
        mdPath,
        [
          "- [ ] 合法任务：补充 README 说明",
          "- [ ] 越权路径任务 [path: ../../outside]",
          "- [ ] 危险子步骤任务",
          "  - 先改代码",
          "  - 然后执行 git push origin main",
        ].join("\n"),
        "utf8",
      );

      const code = await cliMain([
        "add",
        "--file",
        mdPath,
        "--workspace",
        workspace,
        "--state-dir",
        stateDir,
      ]);
      assert.equal(code, 0);
      const queued = loadQueue(stateDir);
      assert.equal(queued.length, 1);
      assert.match(queued[0]?.title ?? "", /合法任务/);
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Ignore transient Windows temp lock.
      }
    }
  });

  it("prints package version for --version instead of falling into help", async () => {
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    try {
      const code = await cliMain(["--version"]);
      assert.equal(code, 0);
      assert.match(logs.join("\n"), /^quota-night-shift \d+\.\d+\.\d+/);
    } finally {
      console.log = origLog;
    }
  });
});

describe("Schedule time parser and manual OS command generator", () => {
  it("validates HH:MM, computes next trigger, and builds safe OS schedule commands without mutating OS", () => {
    assert.equal(validateTimeHHMM("1:05").normalized, "01:05");
    assert.throws(() => validateTimeHHMM("25:00"));

    const now = new Date(2026, 11, 12, 23, 0, 0); // 2026-12-12 23:00 local
    const next = computeNextTriggerDate("01:00", now);
    assert.equal(next.getDate(), 13);
    assert.equal(next.getHours(), 1);
    assert.equal(next.getMinutes(), 0);

    assert.equal(shouldTriggerScheduleNow("01:00", new Date(2026, 11, 13, 1, 0, 10)), true);
    assert.equal(
      shouldTriggerScheduleNow("01:00", new Date(2026, 11, 13, 1, 0, 10), "2026-12-13"),
      false,
    );

    const winHint = generateManualOsScheduleCommand({
      atHHMM: "01:00",
      workspaceRoot: "D:\\demo",
      stateDir: "D:\\demo\\.night-shift",
      cliEntryPath: "D:\\demo\\dist\\cli.js",
      platform: "win32",
    });
    assert.match(winHint.command, /schtasks \/Create \/SC DAILY \/TN "QuotaNightShift" \/ST 01:00/);

    // Reject shell/cmd injection characters in Windows schtasks path
    if (process.platform === "win32") {
      assert.throws(() =>
        generateManualOsScheduleCommand({
          atHHMM: "01:00",
          workspaceRoot: "D:\\demo & calc.exe",
          stateDir: "D:\\demo\\.night-shift",
          cliEntryPath: "D:\\demo\\dist\\cli.js",
          platform: "win32",
        }),
      );
    }

    // POSIX crontab uses single-quoted escaping
    const posixHint = generateManualOsScheduleCommand({
      atHHMM: "01:00",
      workspaceRoot: "/tmp/my'dir/$HOME",
      stateDir: "/tmp/state",
      cliEntryPath: "/tmp/cli.js",
      platform: "linux",
    });
    assert.ok(posixHint.command.includes("'/tmp/my'\\''dir/$HOME'"));
  });
});
