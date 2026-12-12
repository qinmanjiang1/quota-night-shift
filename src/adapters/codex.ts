import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { QuotaSnapshot, QuotaWindow } from "../types.js";
import {
  clampPercent,
  computeStaleness,
  findBinaryOnPath,
  getBinaryVersion,
  type AgentAdapter,
  type HeadlessInvocation,
  type ParsedRunOutput,
  type ProbeResult,
  type QuotaQueryOptions,
} from "./types.js";

export interface CodexRawWindow {
  used_percent?: number | null;
  window_minutes?: number | null;
  resets_at?: number | string | null;
}

export interface CodexRawRateLimits {
  limit_id?: string | null;
  limit_name?: string | null;
  primary?: CodexRawWindow | null;
  secondary?: CodexRawWindow | null;
  plan_type?: string | null;
  rate_limit_reached_type?: string | null;
}

export interface CodexParsedQuotaEntry {
  timestamp: string | null;
  planType: string | null;
  windows: QuotaWindow[];
  rateLimitReachedType: string | null;
}

export function formatCodexWindowLabel(
  windowMinutes: number | null | undefined,
  fallbackId: "primary" | "secondary",
): string {
  if (typeof windowMinutes !== "number" || !Number.isFinite(windowMinutes) || windowMinutes <= 0) {
    return fallbackId;
  }
  if (windowMinutes <= 360) {
    return `${Math.round(windowMinutes / 60)}h`;
  }
  if (windowMinutes >= 9_000 && windowMinutes <= 11_520) {
    return "weekly";
  }
  if (windowMinutes >= 40_000 && windowMinutes <= 45_000) {
    return "30d";
  }
  if (windowMinutes < 1_440) {
    return `${Math.round(windowMinutes / 60)}h`;
  }
  return `${Math.round(windowMinutes / 1_440)}d`;
}

function normalizeResetAt(resetsAt: number | string | null | undefined): string | null {
  if (resetsAt == null) return null;
  if (typeof resetsAt === "number" && Number.isFinite(resetsAt)) {
    const ms = resetsAt > 1e12 ? resetsAt : resetsAt * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof resetsAt === "string") {
    const parsed = Date.parse(resetsAt);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return null;
}

function parseCodexWindow(
  id: "primary" | "secondary",
  raw: CodexRawWindow | null | undefined,
): QuotaWindow | null {
  if (!raw || typeof raw.used_percent !== "number" || !Number.isFinite(raw.used_percent)) {
    return null;
  }
  const usedPercent = clampPercent(raw.used_percent);
  const remainingPercent = clampPercent(100 - usedPercent);
  const windowMinutes =
    typeof raw.window_minutes === "number" && Number.isFinite(raw.window_minutes)
      ? raw.window_minutes
      : undefined;

  return {
    id,
    label: formatCodexWindowLabel(windowMinutes, id),
    windowMinutes,
    usedPercent,
    remainingPercent,
    displayRemainingPercent: Math.round(remainingPercent),
    resetAt: normalizeResetAt(raw.resets_at),
  };
}

/**
 * Extract the latest non-null rate_limits entry from a Codex rollout JSONL string.
 * Scans from bottom to top so the freshest event wins.
 */
export function parseCodexRateLimitsFromJsonl(content: string): CodexParsedQuotaEntry | null {
  const lines = content.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (!line || !line.includes("rate_limits")) continue;
    try {
      const record = JSON.parse(line) as {
        timestamp?: string;
        type?: string;
        payload?: {
          type?: string;
          rate_limits?: CodexRawRateLimits | null;
        };
      };
      if (record.type !== "event_msg" || record.payload?.type !== "token_count") {
        continue;
      }
      const rl = record.payload.rate_limits;
      if (!rl) continue;
      const windows: QuotaWindow[] = [];
      const primary = parseCodexWindow("primary", rl.primary);
      const secondary = parseCodexWindow("secondary", rl.secondary);
      if (primary) windows.push(primary);
      if (secondary) windows.push(secondary);
      if (windows.length === 0) continue;

      return {
        timestamp: typeof record.timestamp === "string" ? record.timestamp : null,
        planType: typeof rl.plan_type === "string" ? rl.plan_type : null,
        windows,
        rateLimitReachedType:
          typeof rl.rate_limit_reached_type === "string" ? rl.rate_limit_reached_type : null,
      };
    } catch {
      // Skip malformed partial lines (e.g., mid-write JSONL line).
    }
  }
  return null;
}

function collectJsonlFiles(rootDir: string, out: { filePath: string; mtimeMs: number }[]): void {
  if (!fs.existsSync(rootDir)) return;
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      collectJsonlFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      try {
        const stat = fs.statSync(full);
        out.push({ filePath: full, mtimeMs: stat.mtimeMs });
      } catch {
        // Ignore transient disappeared files.
      }
    }
  }
}

export function resolveCodexHome(overrideHome?: string): string {
  if (overrideHome) return path.resolve(overrideHome);
  if (process.env.CODEX_HOME) return path.resolve(process.env.CODEX_HOME);
  return path.join(os.homedir(), ".codex");
}

export function readCodexQuotaFromSessions(
  codexHome: string,
  options?: QuotaQueryOptions & { installed?: boolean },
): QuotaSnapshot {
  const now = options?.now ?? new Date();
  const staleThresholdMinutes = options?.staleThresholdMinutes ?? 10;
  const fetchedAt = now.toISOString();
  const installed = options?.installed ?? true;

  const candidates: { filePath: string; mtimeMs: number }[] = [];
  collectJsonlFiles(path.join(codexHome, "sessions"), candidates);
  collectJsonlFiles(path.join(codexHome, "archived_sessions"), candidates);
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  // Scan the 30 most recent rollout files for the freshest non-null rate_limits snapshot.
  const limit = Math.min(candidates.length, 30);
  for (let i = 0; i < limit; i++) {
    const file = candidates[i];
    if (!file) continue;
    try {
      const content = fs.readFileSync(file.filePath, "utf8");
      const entry = parseCodexRateLimitsFromJsonl(content);
      if (!entry) continue;

      const sampledAt = entry.timestamp ?? new Date(file.mtimeMs).toISOString();
      const { stale, staleAgeMinutes } = computeStaleness(sampledAt, now, staleThresholdMinutes);
      return {
        agentId: "codex",
        displayName: "Codex",
        installed,
        available: installed,
        source: "session-log",
        planType: entry.planType,
        windows: entry.windows,
        sampledAt,
        fetchedAt,
        stale,
        staleAgeMinutes,
        note: stale
          ? `数据已超过 ${staleThresholdMinutes} 分钟未更新，可能已过期（Codex 仅在会话回合时写入新日志）`
          : undefined,
        rawSource: file.filePath,
      };
    } catch {
      // Continue to next rollout file.
    }
  }

  return {
    agentId: "codex",
    displayName: "Codex",
    installed,
    available: false,
    source: installed ? "session-log" : "unavailable",
    windows: [],
    sampledAt: null,
    fetchedAt,
    stale: true,
    note: installed
      ? "未在 ~/.codex/sessions 或 archived_sessions 中找到包含 rate_limits 的会话日志"
      : "未检测到本机 codex CLI",
  };
}

export class CodexAdapter implements AgentAdapter {
  readonly id = "codex";
  readonly displayName = "Codex";
  readonly cliName = "codex";
  private readonly codexHome?: string;

  constructor(options?: { codexHome?: string }) {
    this.codexHome = options?.codexHome;
  }

  async probe(): Promise<ProbeResult> {
    const binaryPath = await findBinaryOnPath("codex");
    if (!binaryPath) {
      return { installed: false };
    }
    const version = await getBinaryVersion(binaryPath);
    return { installed: true, binaryPath, version };
  }

  async getQuota(options?: QuotaQueryOptions): Promise<QuotaSnapshot> {
    const probe = await this.probe();
    const home = resolveCodexHome(this.codexHome);
    return readCodexQuotaFromSessions(home, {
      ...options,
      installed: probe.installed,
    });
  }

  buildHeadlessInvocation(params: {
    prompt: string;
    cwd: string;
    model?: string;
    outputFile?: string;
  }): HeadlessInvocation {
    // Deliberately omit --ephemeral so Codex persists rollout JSONL with fresh rate_limits,
    // and never pass --dangerously-bypass-approvals-and-sandbox.
    const args = [
      "exec",
      "-C",
      params.cwd,
      "-s",
      "workspace-write",
      "--skip-git-repo-check",
      "--color",
      "never",
      "--json",
    ];
    if (params.model) {
      args.push("-m", params.model);
    }
    if (params.outputFile) {
      args.push("-o", params.outputFile);
    }
    args.push("-");

    return {
      command: "codex",
      args,
      stdin: params.prompt,
      cwd: params.cwd,
      outputFile: params.outputFile,
    };
  }

  parseRunOutput(
    stdout: string,
    stderr: string,
    exitCode: number | null,
    outputFileContent?: string,
  ): ParsedRunOutput {
    const combined = `${stdout}\n${stderr}`;
    const rateLimited =
      exitCode !== 0 &&
      /rate[_ -]?limit|usage[_ -]?limit|too many requests|\b429\b|quota\s*(exceeded|exhausted)/i.test(
        combined,
      );

    let summary = outputFileContent?.trim() ?? "";
    if (!summary) {
      // Extract last agent text from Codex --json JSONL stream if present.
      const lines = stdout.split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]?.trim();
        if (!line) continue;
        try {
          const ev = JSON.parse(line) as {
            type?: string;
            item?: { type?: string; text?: string };
            message?: string;
          };
          if (ev.item?.type === "agent_message" && typeof ev.item.text === "string") {
            summary = ev.item.text.trim();
            break;
          }
          if (typeof ev.message === "string" && ev.message.trim()) {
            summary = ev.message.trim();
            break;
          }
        } catch {
          // Ignore non-JSON lines.
        }
      }
    }

    if (!summary) {
      summary =
        exitCode === 0
          ? "Codex 执行完成（无文本摘要）"
          : (stderr.trim() || stdout.trim() || `Codex exited with code ${exitCode}`).slice(0, 400);
    }

    return {
      summary: summary.slice(0, 1_500),
      rateLimited,
      rateLimitResetAt: null,
    };
  }
}
