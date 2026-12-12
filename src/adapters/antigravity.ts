import type { QuotaSnapshot, QuotaWindow } from "../types.js";
import {
  clampPercent,
  execFileAsync,
  findBinaryOnPath,
  getBinaryVersion,
  type AgentAdapter,
  type HeadlessInvocation,
  type ParsedRunOutput,
  type ProbeResult,
  type QuotaQueryOptions,
} from "./types.js";

export type AntigravityGroupKey = "gemini" | "3p";

interface AgyUsageBucket {
  id?: string;
  name?: string;
  description?: string;
  window?: string;
  remaining_fraction?: number;
  reset_time?: string;
}

interface AgyUsageGroup {
  name?: string;
  description?: string;
  buckets?: AgyUsageBucket[];
}

interface AgyUsageEnvelope {
  status?: string;
  response?: string;
  command?: {
    name?: string;
    data?: {
      description?: string;
      groups?: AgyUsageGroup[];
    };
  };
}

function classifyAgyGroup(group: AgyUsageGroup): AntigravityGroupKey | null {
  const name = (group.name ?? "").toLowerCase();
  const bucketIds = (group.buckets ?? []).map((b) => (b.id ?? "").toLowerCase());
  if (name.includes("gemini") || bucketIds.some((id) => id.startsWith("gemini"))) {
    return "gemini";
  }
  if (
    name.includes("claude") ||
    name.includes("gpt") ||
    bucketIds.some((id) => id.startsWith("3p"))
  ) {
    return "3p";
  }
  return null;
}

function normalizeAgyBucket(bucket: AgyUsageBucket, index: number): QuotaWindow | null {
  if (typeof bucket.remaining_fraction !== "number" || !Number.isFinite(bucket.remaining_fraction)) {
    return null;
  }
  const remainingPercent = clampPercent(bucket.remaining_fraction * 100);
  const usedPercent = clampPercent(100 - remainingPercent);
  const label =
    bucket.window === "5h"
      ? "5h"
      : bucket.window === "weekly"
        ? "weekly"
        : bucket.window || bucket.name || `window-${index}`;
  const windowMinutes =
    bucket.window === "5h" ? 300 : bucket.window === "weekly" ? 10_080 : undefined;

  return {
    id: bucket.id ?? label,
    label,
    windowMinutes,
    usedPercent,
    remainingPercent,
    displayRemainingPercent: Math.round(remainingPercent),
    resetAt: typeof bucket.reset_time === "string" && bucket.reset_time ? bucket.reset_time : null,
    description: bucket.description,
  };
}

/**
 * Parse the exact JSON stdout produced by `agy usage --json` into separate
 * QuotaSnapshots for Gemini Models (`antigravity:gemini`) and Third-Party Models (`antigravity:3p`).
 */
export function parseAgyUsageJson(
  rawJson: string,
  options?: QuotaQueryOptions & { installed?: boolean },
): Record<AntigravityGroupKey, QuotaSnapshot> {
  const now = options?.now ?? new Date();
  const fetchedAt = now.toISOString();
  const installed = options?.installed ?? true;

  const makeEmpty = (group: AntigravityGroupKey, note: string): QuotaSnapshot => ({
    agentId: `antigravity:${group}`,
    displayName: group === "gemini" ? "Antigravity (Gemini)" : "Antigravity (Claude/GPT 3P)",
    installed,
    available: false,
    source: installed ? "cli-json" : "unavailable",
    windows: [],
    sampledAt: null,
    fetchedAt,
    stale: true,
    note,
    rawSource: "agy usage --json",
  });

  let parsed: AgyUsageEnvelope;
  try {
    parsed = JSON.parse(rawJson.trim()) as AgyUsageEnvelope;
  } catch (err) {
    const msg = `无法解析 agy usage --json 输出: ${err instanceof Error ? err.message : String(err)}`;
    return {
      gemini: makeEmpty("gemini", msg),
      "3p": makeEmpty("3p", msg),
    };
  }

  const groups = parsed.command?.data?.groups;
  if (!Array.isArray(groups) || groups.length === 0) {
    const msg = `agy usage --json 未返回 command.data.groups（status=${parsed.status ?? "unknown"}）`;
    return {
      gemini: makeEmpty("gemini", msg),
      "3p": makeEmpty("3p", msg),
    };
  }

  const result: Partial<Record<AntigravityGroupKey, QuotaSnapshot>> = {};
  for (const group of groups) {
    const key = classifyAgyGroup(group);
    if (!key) continue;
    const windows: QuotaWindow[] = [];
    for (let i = 0; i < (group.buckets ?? []).length; i++) {
      const bucket = group.buckets?.[i];
      if (!bucket) continue;
      const win = normalizeAgyBucket(bucket, i);
      if (win) windows.push(win);
    }

    result[key] = {
      agentId: `antigravity:${key}`,
      displayName: key === "gemini" ? "Antigravity (Gemini)" : "Antigravity (Claude/GPT 3P)",
      installed,
      available: installed && windows.length > 0,
      source: "cli-json",
      windows,
      sampledAt: fetchedAt,
      fetchedAt,
      stale: false,
      staleAgeMinutes: 0,
      rawSource: "agy usage --json",
    };
  }

  return {
    gemini: result.gemini ?? makeEmpty("gemini", "agy usage --json 中未包含 Gemini Models 组"),
    "3p": result["3p"] ?? makeEmpty("3p", "agy usage --json 中未包含 Claude and GPT models 组"),
  };
}

export async function fetchAllAntigravityQuotas(
  options?: QuotaQueryOptions,
): Promise<Record<AntigravityGroupKey, QuotaSnapshot>> {
  const binaryPath = await findBinaryOnPath("agy");
  const now = options?.now ?? new Date();
  if (!binaryPath) {
    const fetchedAt = now.toISOString();
    const missing = (group: AntigravityGroupKey): QuotaSnapshot => ({
      agentId: `antigravity:${group}`,
      displayName: group === "gemini" ? "Antigravity (Gemini)" : "Antigravity (Claude/GPT 3P)",
      installed: false,
      available: false,
      source: "unavailable",
      windows: [],
      sampledAt: null,
      fetchedAt,
      stale: true,
      note: "未检测到本机 agy CLI",
    });
    return { gemini: missing("gemini"), "3p": missing("3p") };
  }

  try {
    const { stdout } = await execFileAsync(binaryPath, ["usage", "--json"], {
      timeout: 20_000,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
    });
    return parseAgyUsageJson(stdout, { ...options, installed: true });
  } catch (err) {
    const msg = `调用 agy usage --json 失败: ${err instanceof Error ? err.message : String(err)}`;
    return {
      gemini: {
        agentId: "antigravity:gemini",
        displayName: "Antigravity (Gemini)",
        installed: true,
        available: false,
        source: "cli-json",
        windows: [],
        sampledAt: null,
        fetchedAt: now.toISOString(),
        stale: true,
        note: msg,
        rawSource: "agy usage --json",
      },
      "3p": {
        agentId: "antigravity:3p",
        displayName: "Antigravity (Claude/GPT 3P)",
        installed: true,
        available: false,
        source: "cli-json",
        windows: [],
        sampledAt: null,
        fetchedAt: now.toISOString(),
        stale: true,
        note: msg,
        rawSource: "agy usage --json",
      },
    };
  }
}

export class AntigravityAdapter implements AgentAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly cliName = "agy";
  readonly group: AntigravityGroupKey;
  readonly defaultModel: string;

  constructor(group: AntigravityGroupKey, defaultModel?: string) {
    this.group = group;
    this.id = `antigravity:${group}`;
    this.displayName =
      group === "gemini" ? "Antigravity (Gemini)" : "Antigravity (Claude/GPT 3P)";
    this.defaultModel =
      defaultModel ??
      (group === "gemini" ? "gemini-4-carbon-medium" : "claude-sonnet-5-5-medium");
  }

  async probe(): Promise<ProbeResult> {
    const binaryPath = await findBinaryOnPath("agy");
    if (!binaryPath) return { installed: false };
    const version = await getBinaryVersion(binaryPath);
    return { installed: true, binaryPath, version };
  }

  async getQuota(options?: QuotaQueryOptions): Promise<QuotaSnapshot> {
    const all = await fetchAllAntigravityQuotas(options);
    return all[this.group];
  }

  buildHeadlessInvocation(params: {
    prompt: string;
    cwd: string;
    model?: string;
    timeoutSec?: number;
  }): HeadlessInvocation {
    // Never pass --dangerously-skip-permissions; keep --sandbox + --mode accept-edits.
    // agy expects --print=<prompt> with other flags placed before it.
    const model = params.model ?? this.defaultModel;
    const args = [
      "--output-format",
      "json",
      "--mode",
      "accept-edits",
      "--sandbox",
      "--disable-slash-commands",
      "--model",
      model,
    ];
    if (params.timeoutSec && params.timeoutSec > 0) {
      args.push("--print-timeout", `${Math.round(params.timeoutSec)}s`);
    }
    args.push(`--print=${params.prompt}`);

    return {
      command: "agy",
      args,
      cwd: params.cwd,
    };
  }

  parseRunOutput(stdout: string, stderr: string, exitCode: number | null): ParsedRunOutput {
    let summary = "";
    let isErrorEnvelope = false;
    try {
      const parsed = JSON.parse(stdout.trim()) as {
        status?: string;
        response?: string;
        error?: string;
      };
      if (parsed.status && parsed.status.toUpperCase() !== "SUCCESS") {
        isErrorEnvelope = true;
      }
      if (typeof parsed.response === "string" && parsed.response.trim()) {
        summary = parsed.response.trim();
      } else if (typeof parsed.error === "string" && parsed.error.trim()) {
        summary = parsed.error.trim();
        isErrorEnvelope = true;
      }
    } catch {
      // Fallback to raw stdout/stderr below.
    }

    const combined = `${summary || stdout}\n${stderr}`;
    const rateLimited =
      (exitCode !== 0 || isErrorEnvelope) &&
      /rate[_ -]?limit|quota\s*(exceeded|exhausted|limit)|limit reached|too many requests|\b429\b/i.test(
        combined,
      );

    if (!summary) {
      summary =
        exitCode === 0
          ? "Antigravity 执行完成（无文本摘要）"
          : (stderr.trim() || stdout.trim() || `agy exited with code ${exitCode}`).slice(0, 400);
    }

    return {
      summary: summary.slice(0, 1_500),
      rateLimited,
      rateLimitResetAt: null,
    };
  }
}
