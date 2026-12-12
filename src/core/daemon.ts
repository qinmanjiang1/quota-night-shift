import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { appendAuditEvent, ensureStateLayout, loadConfig, saveConfig } from "../config.js";
import type { DaemonState } from "../types.js";
import { isProcessAlive } from "./checkpoint.js";
import { getRunLockPath, getStopFlagPath, hasStopFlag, runNightShift } from "./runner.js";

export function getDaemonStatePath(stateDir: string): string {
  return path.join(stateDir, "daemon.json");
}

export function validateTimeHHMM(input: string): { hour: number; minute: number; normalized: string } {
  const match = input.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) {
    throw new Error(`无效时间格式 "${input}"，请使用 24 小时制 HH:MM（如 01:00 或 23:30）`);
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new Error(`无效时间范围 "${input}"，小时需 00-23，分钟需 00-59`);
  }
  return {
    hour,
    minute,
    normalized: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
  };
}

export function formatLocalDateKey(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function computeNextTriggerDate(
  atHHMM: string,
  now = new Date(),
  lastTriggeredDate?: string,
): Date {
  const { hour, minute } = validateTimeHHMM(atHHMM);
  const candidate = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    hour,
    minute,
    0,
    0,
  );
  const todayKey = formatLocalDateKey(now);
  if (candidate.getTime() <= now.getTime() || lastTriggeredDate === todayKey) {
    candidate.setDate(candidate.getDate() + 1);
  }
  return candidate;
}

export function shouldTriggerScheduleNow(
  atHHMM: string,
  now: Date,
  lastTriggeredDate?: string,
): boolean {
  const { hour, minute } = validateTimeHHMM(atHHMM);
  const todayKey = formatLocalDateKey(now);
  if (lastTriggeredDate === todayKey) return false;
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const targetMinutes = hour * 60 + minute;
  // Trigger within a 2-minute window after scheduled HH:MM so brief sleep/jitter never skips a night.
  return nowMinutes >= targetMinutes && nowMinutes <= targetMinutes + 2;
}

export function readDaemonState(stateDir: string): { state: DaemonState | null; running: boolean } {
  const p = getDaemonStatePath(stateDir);
  if (!fs.existsSync(p)) {
    return { state: null, running: false };
  }
  try {
    const state = JSON.parse(fs.readFileSync(p, "utf8")) as DaemonState;
    const alive = isProcessAlive(state.pid);
    return { state, running: alive };
  } catch {
    return { state: null, running: false };
  }
}

export function writeDaemonState(stateDir: string, state: DaemonState): void {
  ensureStateLayout(stateDir);
  const p = getDaemonStatePath(stateDir);
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, p);
}

function assertSafeSchedulePath(label: string, value: string): void {
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`${label} 包含非法换行/控制字符，拒绝生成计划任务命令`);
  }
  if (process.platform === "win32" && /["&|<>^%!]/.test(value)) {
    throw new Error(`${label} 包含可能触发 cmd/schtasks 注入的特殊字符（"&|<>^%!），请改用常规路径`);
  }
}

function shellSingleQuotePosix(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Generate copy-pasteable manual OS scheduler registration commands without ever
 * mutating Windows Task Scheduler or crontab automatically.
 */
export function generateManualOsScheduleCommand(params: {
  atHHMM: string;
  workspaceRoot: string;
  stateDir: string;
  cliEntryPath: string;
  platform?: NodeJS.Platform;
}): { platformLabel: string; command: string; removeCommand: string } {
  const { normalized, hour, minute } = validateTimeHHMM(params.atHHMM);
  const plat = params.platform ?? process.platform;
  const nodeBin = process.execPath;

  if (plat === "win32") {
    assertSafeSchedulePath("workspaceRoot", params.workspaceRoot);
    assertSafeSchedulePath("stateDir", params.stateDir);
    assertSafeSchedulePath("cliEntryPath", params.cliEntryPath);
    const taskName = "QuotaNightShift";
    const action = `\\"${nodeBin}\\" \\"${params.cliEntryPath}\\" run --workspace \\"${params.workspaceRoot}\\" --state-dir \\"${params.stateDir}\\"`;
    return {
      platformLabel: "Windows 任务计划程序（需手动执行，本工具绝不自动修改系统计划任务）",
      command: `schtasks /Create /SC DAILY /TN "${taskName}" /ST ${normalized} /TR "${action}" /F`,
      removeCommand: `schtasks /Delete /TN "${taskName}" /F`,
    };
  }

  if (/[\r\n\0]/.test(`${params.workspaceRoot}${params.stateDir}${params.cliEntryPath}`)) {
    throw new Error("路径包含非法换行或控制字符，拒绝生成 crontab 命令");
  }
  const cronLog = path.join(params.stateDir, "logs", "cron.log");
  return {
    platformLabel: "macOS / Linux crontab（需手动执行 crontab -e 添加）",
    command: `${minute} ${hour} * * * ${shellSingleQuotePosix(nodeBin)} ${shellSingleQuotePosix(params.cliEntryPath)} run --workspace ${shellSingleQuotePosix(params.workspaceRoot)} --state-dir ${shellSingleQuotePosix(params.stateDir)} >> ${shellSingleQuotePosix(cronLog)} 2>&1`,
    removeCommand: "crontab -e  # 删除对应行即可",
  };
}

export function spawnBackgroundDaemon(params: {
  cliEntryPath: string;
  workspaceRoot: string;
  stateDir: string;
}): { pid: number; alreadyRunning: boolean } {
  ensureStateLayout(params.stateDir);
  const existing = readDaemonState(params.stateDir);
  if (existing.running && existing.state) {
    return { pid: existing.state.pid, alreadyRunning: true };
  }

  const logFile = path.join(params.stateDir, "logs", "daemon.log");
  const outFd = fs.openSync(logFile, "a");

  const child = spawn(
    process.execPath,
    [
      params.cliEntryPath,
      "__daemon-loop",
      "--workspace",
      params.workspaceRoot,
      "--state-dir",
      params.stateDir,
    ],
    {
      cwd: params.workspaceRoot,
      detached: true,
      stdio: ["ignore", outFd, outFd],
      windowsHide: true,
    },
  );
  child.unref();
  fs.closeSync(outFd);

  if (!child.pid) {
    throw new Error("启动后台守护进程失败（未获取到 PID）");
  }

  const config = loadConfig(params.workspaceRoot, params.stateDir);
  const nextRunAt = config.schedule?.at
    ? computeNextTriggerDate(config.schedule.at, new Date(), config.schedule.lastTriggeredDate).toISOString()
    : null;

  writeDaemonState(params.stateDir, {
    pid: child.pid,
    startedAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
    stateDir: params.stateDir,
    mode: "idle",
    scheduleAt: config.schedule?.at,
    nextRunAt,
    activeRunId: null,
    activeTaskId: null,
    activeChildPid: null,
  });

  return { pid: child.pid, alreadyRunning: false };
}

export async function runDaemonLoop(params: {
  workspaceRoot: string;
  stateDir: string;
}): Promise<void> {
  const { workspaceRoot, stateDir } = params;
  ensureStateLayout(stateDir);
  const startedAt = new Date().toISOString();
  let runningShift = false;
  let activeChildPid: number | null = null;
  let stopRequested = false;

  const requestStop = () => {
    stopRequested = true;
  };
  process.on("SIGTERM", requestStop);
  process.on("SIGINT", requestStop);

  const persist = (mode: DaemonState["mode"]) => {
    const cfg = loadConfig(workspaceRoot, stateDir);
    const nextRunAt =
      cfg.schedule?.enabled && cfg.schedule.at
        ? computeNextTriggerDate(cfg.schedule.at, new Date(), cfg.schedule.lastTriggeredDate).toISOString()
        : null;
    writeDaemonState(stateDir, {
      pid: process.pid,
      startedAt,
      heartbeatAt: new Date().toISOString(),
      stateDir,
      mode,
      scheduleAt: cfg.schedule?.at,
      nextRunAt,
      activeChildPid,
    });
  };

  persist("idle");
  appendAuditEvent(stateDir, {
    level: "info",
    category: "daemon",
    message: `守护进程已启动 (PID ${process.pid})`,
  });

  while (!stopRequested && !hasStopFlag(stateDir)) {
    const cfg = loadConfig(workspaceRoot, stateDir);
    persist(runningShift ? "running" : "idle");

    if (
      !runningShift &&
      cfg.schedule?.enabled &&
      cfg.schedule.at &&
      shouldTriggerScheduleNow(cfg.schedule.at, new Date(), cfg.schedule.lastTriggeredDate)
    ) {
      runningShift = true;
      const todayKey = formatLocalDateKey(new Date());
      cfg.schedule.lastTriggeredDate = todayKey;
      if (cfg.schedule.once) {
        cfg.schedule.enabled = false;
      }
      saveConfig(stateDir, cfg);
      persist("running");

      try {
        await runNightShift({
          stateDir,
          config: cfg,
          trigger: "scheduled",
          onChildPidChange: (pid) => {
            activeChildPid = pid;
            persist("running");
          },
          shouldStop: () => stopRequested || hasStopFlag(stateDir),
        });
      } catch (err) {
        appendAuditEvent(stateDir, {
          level: "warn",
          category: "daemon",
          message: `定时夜班运行异常: ${err instanceof Error ? err.message : String(err)}`,
        });
      } finally {
        runningShift = false;
        activeChildPid = null;
        persist("idle");
      }
    }

    await new Promise((r) => setTimeout(r, 15_000));
  }

  persist("stopping");
  const daemonPath = getDaemonStatePath(stateDir);
  if (fs.existsSync(daemonPath)) {
    fs.rmSync(daemonPath, { force: true });
  }
  appendAuditEvent(stateDir, {
    level: "info",
    category: "daemon",
    message: `守护进程已退出 (PID ${process.pid})`,
  });
}

function inspectProcessCommandLine(pid: number): string | null {
  try {
    if (process.platform === "win32") {
      const out = execFileSync(
        "powershell",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`,
        ],
        { timeout: 3_000, windowsHide: true, encoding: "utf8" },
      );
      return out.trim() || null;
    }
    const out = execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      timeout: 3_000,
      encoding: "utf8",
    });
    return out.trim() || null;
  } catch {
    return null;
  }
}

function isLikelyNightShiftProcess(pid: number): boolean {
  const cmd = inspectProcessCommandLine(pid);
  if (cmd === null) {
    // If OS inspection is unavailable, fall back to heartbeat/lock presence check by caller.
    return true;
  }
  return /quota-night-shift|__daemon-loop|dist[\\/]+src[\\/]+cli\.js/i.test(cmd);
}

function killPidBestEffort(pid: number, force: boolean, verifyNightShiftOwner = true): boolean {
  if (!isProcessAlive(pid)) return false;
  if (verifyNightShiftOwner && !isLikelyNightShiftProcess(pid)) {
    return false;
  }
  try {
    if (process.platform === "win32" && force) {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      process.kill(pid, force ? "SIGKILL" : "SIGTERM");
    }
    return true;
  } catch {
    return false;
  }
}

export function stopNightShiftAndDaemon(
  stateDir: string,
  options?: { force?: boolean },
): { stoppedDaemonPid: number | null; stoppedRunPid: number | null; wroteStopFlag: boolean } {
  ensureStateLayout(stateDir);
  fs.writeFileSync(getStopFlagPath(stateDir), `${new Date().toISOString()}\n`, "utf8");

  let stoppedDaemonPid: number | null = null;
  let stoppedRunPid: number | null = null;

  const { state: daemonState, running: daemonAlive } = readDaemonState(stateDir);
  if (daemonState && daemonAlive) {
    const owned = isLikelyNightShiftProcess(daemonState.pid);
    if (owned && options?.force && daemonState.activeChildPid) {
      killPidBestEffort(daemonState.activeChildPid, true, false);
    }
    if (owned && killPidBestEffort(daemonState.pid, Boolean(options?.force), false)) {
      stoppedDaemonPid = daemonState.pid;
    }
    const p = getDaemonStatePath(stateDir);
    if (fs.existsSync(p)) fs.rmSync(p, { force: true });
  }

  const lockPath = getRunLockPath(stateDir);
  if (fs.existsSync(lockPath)) {
    try {
      const lock = JSON.parse(fs.readFileSync(lockPath, "utf8")) as {
        pid?: number;
        activeChildPid?: number | null;
      };
      const owned = Boolean(lock.pid && isLikelyNightShiftProcess(lock.pid));
      if (owned && options?.force && lock.activeChildPid) {
        killPidBestEffort(lock.activeChildPid, true, false);
      }
      if (owned && lock.pid && isProcessAlive(lock.pid) && lock.pid !== process.pid) {
        if (options?.force) {
          killPidBestEffort(lock.pid, true, false);
          stoppedRunPid = lock.pid;
        }
      }
    } catch {
      // Ignore corrupt lock file.
    }
  }

  return { stoppedDaemonPid, stoppedRunPid, wroteStopFlag: true };
}
