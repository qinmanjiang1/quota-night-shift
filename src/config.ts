import fs from "node:fs";
import path from "node:path";
import { sanitizeTextForSecrets } from "./core/guardrails.js";
import type { NightShiftConfig } from "./types.js";

export const DEFAULT_STATE_DIR_NAME = ".night-shift";
export const DEFAULT_SAFETY_BUFFER_PERCENT = 2;
export const DEFAULT_STALE_THRESHOLD_MINUTES = 10;

export const BUILTIN_BLOCKED_COMMAND_PATTERNS: readonly string[] = [
  "git merge",
  "git push",
  "git rebase",
  "git reset --hard",
  "npm publish",
  "pnpm publish",
  "yarn publish",
  "gh pr merge",
  "gh release create",
  "rm -rf /",
  "Remove-Item -Recurse -Force C:\\",
  "curl -X POST",
  "Invoke-RestMethod -Method Post",
];

export function resolveStateDir(workspaceRoot: string, customStateDir?: string): string {
  if (customStateDir) {
    return path.resolve(customStateDir);
  }
  return path.join(path.resolve(workspaceRoot), DEFAULT_STATE_DIR_NAME);
}

export function createDefaultConfig(workspaceRoot: string): NightShiftConfig {
  const resolvedRoot = path.resolve(workspaceRoot);
  return {
    version: 1,
    workspaceRoot: resolvedRoot,
    allowedPaths: [resolvedRoot],
    blockedCommandPatterns: [...BUILTIN_BLOCKED_COMMAND_PATTERNS],
    agentOrder: ["codex", "antigravity:3p", "antigravity:gemini", "claude-code"],
    budgets: {
      codex: {
        enabled: true,
        maxDropPercent: 30,
        minRemainingPercent: 20,
        safetyBufferPercent: DEFAULT_SAFETY_BUFFER_PERCENT,
      },
      "antigravity:3p": {
        enabled: true,
        maxDropPercent: 30,
        minRemainingPercent: 20,
        safetyBufferPercent: DEFAULT_SAFETY_BUFFER_PERCENT,
        model: "claude-sonnet-5-5-medium",
      },
      "antigravity:gemini": {
        enabled: true,
        maxDropPercent: 30,
        minRemainingPercent: 20,
        safetyBufferPercent: DEFAULT_SAFETY_BUFFER_PERCENT,
        model: "gemini-4-carbon-medium",
      },
      "claude-code": {
        enabled: true,
        maxDropPercent: 30,
        minRemainingPercent: 20,
        safetyBufferPercent: DEFAULT_SAFETY_BUFFER_PERCENT,
      },
    },
    onBrake: "switch",
    pollIntervalSec: 45,
    staleThresholdMinutes: DEFAULT_STALE_THRESHOLD_MINUTES,
    chunkTimeoutMinutes: 20,
    maxRetriesPerTask: 2,
    globalMaxTotalDropPercent: 80,
    maxChunksPerNight: 24,
  };
}

export function ensureStateLayout(stateDir: string): void {
  const dirs = [
    stateDir,
    path.join(stateDir, "checkpoints"),
    path.join(stateDir, "staging"),
    path.join(stateDir, "reports"),
    path.join(stateDir, "logs"),
  ];
  for (const dir of dirs) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function getConfigPath(stateDir: string): string {
  return path.join(stateDir, "config.json");
}

export function loadConfig(workspaceRoot: string, stateDir: string): NightShiftConfig {
  const defaults = createDefaultConfig(workspaceRoot);
  const configPath = getConfigPath(stateDir);
  if (!fs.existsSync(configPath)) {
    return defaults;
  }
  const raw = fs.readFileSync(configPath, "utf8");
  const parsed = JSON.parse(raw) as Partial<NightShiftConfig>;

  const mergedBudgets = { ...defaults.budgets };
  if (parsed.budgets) {
    for (const [agentId, budget] of Object.entries(parsed.budgets)) {
      mergedBudgets[agentId] = {
        ...defaults.budgets[agentId],
        ...budget,
      };
    }
  }

  const mergedBlocked = Array.from(
    new Set([
      ...BUILTIN_BLOCKED_COMMAND_PATTERNS,
      ...(parsed.blockedCommandPatterns ?? []),
    ]),
  );

  return {
    ...defaults,
    ...parsed,
    workspaceRoot: path.resolve(parsed.workspaceRoot ?? defaults.workspaceRoot),
    allowedPaths: (parsed.allowedPaths ?? defaults.allowedPaths).map((p) => path.resolve(p)),
    blockedCommandPatterns: mergedBlocked,
    budgets: mergedBudgets,
    staleThresholdMinutes: parsed.staleThresholdMinutes ?? DEFAULT_STALE_THRESHOLD_MINUTES,
    pollIntervalSec: Math.max(5, Math.min(300, parsed.pollIntervalSec ?? defaults.pollIntervalSec)),
  };
}

export function saveConfig(stateDir: string, config: NightShiftConfig): void {
  ensureStateLayout(stateDir);
  const configPath = getConfigPath(stateDir);
  const tmpPath = `${configPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, configPath);
}

export function appendAuditEvent(
  stateDir: string,
  event: {
    timestamp?: string;
    level: "info" | "warn" | "blocked";
    category: "path" | "command" | "budget" | "safety" | "daemon" | "task";
    message: string;
    taskId?: string;
    agentId?: string;
    detail?: string;
  },
): void {
  ensureStateLayout(stateDir);
  const logPath = path.join(stateDir, "audit.log");
  const record = {
    timestamp: event.timestamp ?? new Date().toISOString(),
    ...event,
    message: sanitizeTextForSecrets(event.message),
    ...(event.detail ? { detail: sanitizeTextForSecrets(event.detail) } : {}),
  };
  fs.appendFileSync(logPath, `${JSON.stringify(record)}\n`, "utf8");
}
