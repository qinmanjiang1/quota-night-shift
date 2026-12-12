import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { QuotaSnapshot } from "../types.js";

export const execFileAsync = promisify(execFile);

export interface ProbeResult {
  installed: boolean;
  binaryPath?: string;
  version?: string;
}

export interface QuotaQueryOptions {
  now?: Date;
  staleThresholdMinutes?: number;
}

export interface HeadlessInvocation {
  command: string;
  args: string[];
  stdin?: string;
  cwd: string;
  outputFile?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ParsedRunOutput {
  summary: string;
  rateLimited: boolean;
  rateLimitResetAt?: string | null;
}

export interface AgentAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly cliName: string;
  probe(): Promise<ProbeResult>;
  getQuota(options?: QuotaQueryOptions): Promise<QuotaSnapshot>;
  buildHeadlessInvocation(params: {
    prompt: string;
    cwd: string;
    model?: string;
    outputFile?: string;
    timeoutSec?: number;
  }): HeadlessInvocation;
  parseRunOutput(
    stdout: string,
    stderr: string,
    exitCode: number | null,
    outputFileContent?: string,
  ): ParsedRunOutput;
}

export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

export function computeStaleness(
  sampledAt: string | null,
  now: Date,
  staleThresholdMinutes = 10,
): { stale: boolean; staleAgeMinutes?: number } {
  if (!sampledAt) {
    return { stale: true };
  }
  const sampledMs = Date.parse(sampledAt);
  if (Number.isNaN(sampledMs)) {
    return { stale: true };
  }
  const ageMs = Math.max(0, now.getTime() - sampledMs);
  const ageMinutes = Math.round((ageMs / 60_000) * 10) / 10;
  return {
    stale: ageMs > staleThresholdMinutes * 60_000,
    staleAgeMinutes: ageMinutes,
  };
}

/**
 * Resolve an executable on PATH purely via Node.js fs APIs.
 * Avoids `where.exe` OEM/GBK codepage corruption on Windows with non-ASCII usernames.
 */
export async function findBinaryOnPath(
  binaryName: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  if (!binaryName) return undefined;
  if (path.isAbsolute(binaryName) && fs.existsSync(binaryName)) {
    return binaryName;
  }

  const pathEnv = env.PATH ?? env.Path ?? "";
  const dirs = pathEnv
    .split(path.delimiter)
    .map((d) => d.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);

  if (process.platform === "win32") {
    const pathext = (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
      .split(";")
      .map((e) => e.trim())
      .filter(Boolean);
    // Prefer direct binaries (.exe/.cmd/.bat) over .ps1 scripts for direct execFile/spawn.
    const orderedExts = [".exe", ".cmd", ".bat", ...pathext.map((e) => e.toLowerCase())];
    const uniqueExts = Array.from(new Set(orderedExts));
    const hasExt = path.extname(binaryName).length > 0;

    for (const dir of dirs) {
      const candidates = hasExt
        ? [path.join(dir, binaryName)]
        : uniqueExts.map((ext) => path.join(dir, `${binaryName}${ext}`));
      for (const candidate of candidates) {
        try {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return candidate;
          }
        } catch {
          // Ignore inaccessible PATH entries.
        }
      }
    }
    return undefined;
  }

  for (const dir of dirs) {
    const candidate = path.join(dir, binaryName);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Continue searching PATH.
    }
  }
  return undefined;
}

export async function getBinaryVersion(
  binaryPath: string,
  args: string[] = ["--version"],
): Promise<string | undefined> {
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, args, {
      timeout: 5_000,
      windowsHide: true,
    });
    const combined = `${stdout}\n${stderr}`
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    return combined || undefined;
  } catch {
    return undefined;
  }
}
