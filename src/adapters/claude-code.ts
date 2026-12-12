import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { QuotaSnapshot } from "../types.js";
import {
  findBinaryOnPath,
  getBinaryVersion,
  type AgentAdapter,
  type HeadlessInvocation,
  type ParsedRunOutput,
  type ProbeResult,
  type QuotaQueryOptions,
} from "./types.js";

/**
 * Detect Claude Code rate-limit wall hits from headless stdout/stderr without
 * touching any credentials or fabricating quota percentages.
 */
export function parseClaudeRunOutput(
  stdout: string,
  stderr: string,
  exitCode: number | null,
): ParsedRunOutput {
  let summary = "";
  let textToScan = `${stdout}\n${stderr}`;
  let isErrorEnvelope = false;

  try {
    const parsed = JSON.parse(stdout.trim()) as {
      is_error?: boolean;
      result?: string;
      error?: string;
    };
    if (parsed.is_error === true) {
      isErrorEnvelope = true;
    }
    if (typeof parsed.result === "string" && parsed.result.trim()) {
      summary = parsed.result.trim();
      textToScan = `${summary}\n${stderr}`;
    } else if (typeof parsed.error === "string" && parsed.error.trim()) {
      summary = parsed.error.trim();
      textToScan = `${summary}\n${stderr}`;
      isErrorEnvelope = true;
    }
  } catch {
    // Non-JSON output is handled below.
  }

  const rateLimited =
    (exitCode !== 0 || isErrorEnvelope) &&
    /rate[_ -]?limit|usage limit|limit reached|too many requests|\b429\b|hit your limit|quota\s*(exceeded|exhausted)/i.test(
      textToScan,
    );

  // Extract ISO timestamp if an error message includes one.
  const isoMatch = textToScan.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/);
  const rateLimitResetAt = isoMatch ? isoMatch[0] : null;

  if (!summary) {
    summary =
      exitCode === 0
        ? "Claude Code 执行完成（无文本摘要）"
        : (stderr.trim() || stdout.trim() || `claude exited with code ${exitCode}`).slice(0, 400);
  }

  return {
    summary: summary.slice(0, 1_500),
    rateLimited,
    rateLimitResetAt,
  };
}

export class ClaudeCodeAdapter implements AgentAdapter {
  readonly id = "claude-code";
  readonly displayName = "Claude Code";
  readonly cliName = "claude";
  private readonly claudeHome?: string;

  constructor(options?: { claudeHome?: string }) {
    this.claudeHome = options?.claudeHome;
  }

  async probe(): Promise<ProbeResult> {
    const binaryPath = await findBinaryOnPath("claude");
    if (!binaryPath) {
      return { installed: false };
    }
    const version = await getBinaryVersion(binaryPath);
    return { installed: true, binaryPath, version };
  }

  async getQuota(options?: QuotaQueryOptions): Promise<QuotaSnapshot> {
    const now = options?.now ?? new Date();
    const fetchedAt = now.toISOString();
    const probe = await this.probe();
    const homeDir = this.claudeHome ?? path.join(os.homedir(), ".claude");

    // Never read .credentials.json or any OAuth/cookie/token files.
    // Only check whether non-sensitive local stats-cache.json exists for diagnostics.
    const hasStatsCache = fs.existsSync(path.join(homeDir, "stats-cache.json"));

    if (!probe.installed) {
      return {
        agentId: this.id,
        displayName: this.displayName,
        installed: false,
        available: false,
        source: "unavailable",
        windows: [],
        sampledAt: null,
        fetchedAt,
        stale: true,
        note: "本机未安装 Claude Code CLI；且无公开免凭证剩余百分比来源（仅支持撞墙检测）",
      };
    }

    return {
      agentId: this.id,
      displayName: this.displayName,
      installed: true,
      available: true,
      source: "wall-detect-only",
      windows: [],
      sampledAt: null,
      fetchedAt,
      stale: false,
      note: hasStatsCache
        ? "只能撞墙检测（本地 stats-cache.json 仅含历史用量统计，不含实时剩余百分比）"
        : "只能撞墙检测（未探测到免凭证实时剩余额度数据源，撞限流后自动切换/挂起）",
    };
  }

  buildHeadlessInvocation(params: {
    prompt: string;
    cwd: string;
    model?: string;
  }): HeadlessInvocation {
    const args = ["-p", "--output-format", "json", "--permission-mode", "acceptEdits"];
    if (params.model) {
      args.push("--model", params.model);
    }
    return {
      command: "claude",
      args,
      stdin: params.prompt,
      cwd: params.cwd,
    };
  }

  parseRunOutput(stdout: string, stderr: string, exitCode: number | null): ParsedRunOutput {
    return parseClaudeRunOutput(stdout, stderr, exitCode);
  }
}
