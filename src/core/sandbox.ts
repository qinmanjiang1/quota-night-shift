import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { ensureStateLayout } from "../config.js";

const execFileAsync = promisify(execFile);

const COPY_SKIP_NAMES = new Set([
  ".git",
  ".night-shift",
  "node_modules",
  "dist",
  ".venv",
  "__pycache__",
  ".next",
]);

export interface SandboxHandle {
  sandboxPath: string;
  workDir: string;
  sandboxType: "git-worktree" | "sandbox-copy";
  gitBranch?: string;
}

export interface SandboxChanges {
  producedFiles: string[];
  diffStat: string;
}

async function runGit(
  args: string[],
  cwd: string,
  options?: { preserveLeadingWhitespace?: boolean },
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      timeout: 30_000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
    return {
      ok: true,
      stdout: options?.preserveLeadingWhitespace ? stdout.replace(/[\r\n]+$/, "") : stdout.trim(),
      stderr: stderr.trim(),
    };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: (e.stdout ?? "").trim(),
      stderr: (e.stderr ?? e.message ?? "").trim(),
    };
  }
}

function snapshotFiles(rootDir: string, currentDir = rootDir, out: Record<string, string> = {}): Record<string, string> {
  if (!fs.existsSync(currentDir)) return out;
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (COPY_SKIP_NAMES.has(entry.name)) continue;
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      snapshotFiles(rootDir, full, out);
    } else if (entry.isFile()) {
      try {
        const stat = fs.statSync(full);
        const rel = path.relative(rootDir, full).replace(/\\/g, "/");
        out[rel] = `${stat.size}:${Math.floor(stat.mtimeMs)}`;
      } catch {
        // Ignore disappeared files.
      }
    }
  }
  return out;
}

function copyFilteredDir(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    if (COPY_SKIP_NAMES.has(entry.name)) continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyFilteredDir(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * Prepare an isolated staging environment for a task:
 * - Git repository (with HEAD commit): dedicated git worktree on branch `night-shift/<taskId>`.
 * - Non-git directory (or unborn git repo): isolated sandbox copy under `.night-shift/staging/<taskId>`.
 * If the staging directory already exists (e.g., checkpoint resume), reuses it cleanly.
 */
export async function prepareTaskSandbox(params: {
  stateDir: string;
  taskId: string;
  targetPath: string;
}): Promise<SandboxHandle> {
  ensureStateLayout(params.stateDir);
  const stagingRoot = path.join(params.stateDir, "staging");
  const sandboxPath = path.join(stagingRoot, params.taskId);
  const resolvedTarget = path.resolve(params.targetPath);

  const insideGit = await runGit(["rev-parse", "--is-inside-work-tree"], resolvedTarget);
  const headCheck = insideGit.ok ? await runGit(["rev-parse", "--verify", "HEAD"], resolvedTarget) : { ok: false, stdout: "", stderr: "" };

  if (insideGit.ok && insideGit.stdout === "true" && headCheck.ok) {
    const topRes = await runGit(["rev-parse", "--show-toplevel"], resolvedTarget);
    const repoTop = topRes.ok ? path.resolve(topRes.stdout) : resolvedTarget;
    const relSubdir = path.relative(repoTop, resolvedTarget);
    const branch = `night-shift/${params.taskId}`;

    if (!fs.existsSync(sandboxPath)) {
      // Check whether the staging branch already exists from a previous partial setup.
      const branchExists = await runGit(["show-ref", "--verify", `refs/heads/${branch}`], repoTop);
      const addArgs = branchExists.ok
        ? ["worktree", "add", sandboxPath, branch]
        : ["worktree", "add", "-b", branch, sandboxPath, "HEAD"];
      const addRes = await runGit(addArgs, repoTop);
      if (!addRes.ok) {
        throw new Error(`创建 git worktree 失败: ${addRes.stderr || addRes.stdout}`);
      }
    }

    const workDir = relSubdir && !relSubdir.startsWith("..") ? path.join(sandboxPath, relSubdir) : sandboxPath;
    return {
      sandboxPath,
      workDir,
      sandboxType: "git-worktree",
      gitBranch: branch,
    };
  }

  // Fallback for non-git folders or empty repos: isolated sandbox copy with baseline manifest.
  const baselineManifestPath = path.join(stagingRoot, `${params.taskId}.baseline.json`);
  if (!fs.existsSync(sandboxPath)) {
    fs.mkdirSync(sandboxPath, { recursive: true });
    if (fs.existsSync(resolvedTarget) && fs.statSync(resolvedTarget).isDirectory()) {
      copyFilteredDir(resolvedTarget, sandboxPath);
    }
    const baseline = snapshotFiles(sandboxPath);
    fs.writeFileSync(baselineManifestPath, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
  }

  return {
    sandboxPath,
    workDir: sandboxPath,
    sandboxType: "sandbox-copy",
  };
}

/**
 * Inspect produced/modified files inside the task sandbox without merging or mutating target.
 */
export async function inspectSandboxChanges(params: {
  stateDir: string;
  taskId: string;
  sandboxPath: string;
  sandboxType: "git-worktree" | "sandbox-copy";
}): Promise<SandboxChanges> {
  if (!fs.existsSync(params.sandboxPath)) {
    return { producedFiles: [], diffStat: "" };
  }

  if (params.sandboxType === "git-worktree") {
    const status = await runGit(["status", "--porcelain"], params.sandboxPath, {
      preserveLeadingWhitespace: true,
    });
    const workingFiles = status.ok
      ? status.stdout
          .split(/\r?\n/)
          .filter((line) => line.length > 3)
          .map((line) => line.slice(3).trim().replace(/^"|"$/g, ""))
      : [];

    // Also include files committed onto the staging branch relative to origin/HEAD base if agent committed locally.
    const committedRes = await runGit(["diff", "--name-only", "HEAD@{1}..HEAD"], params.sandboxPath);
    const committedFiles = committedRes.ok
      ? committedRes.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
      : [];

    const producedFiles = Array.from(new Set([...workingFiles, ...committedFiles]));
    const diff = await runGit(["diff", "--stat"], params.sandboxPath);
    const untrackedCount = status.ok
      ? status.stdout.split(/\r?\n/).filter((l) => l.startsWith("??")).length
      : 0;
    const diffStat = [
      diff.ok && diff.stdout ? diff.stdout : "",
      untrackedCount > 0 ? `(${untrackedCount} new untracked file(s) in staging)` : "",
    ]
      .filter(Boolean)
      .join(" | ");

    return {
      producedFiles: Array.from(new Set(producedFiles)),
      diffStat,
    };
  }

  const baselineManifestPath = path.join(params.stateDir, "staging", `${params.taskId}.baseline.json`);
  let baseline: Record<string, string> = {};
  if (fs.existsSync(baselineManifestPath)) {
    try {
      baseline = JSON.parse(fs.readFileSync(baselineManifestPath, "utf8")) as Record<string, string>;
    } catch {
      baseline = {};
    }
  }

  const current = snapshotFiles(params.sandboxPath);
  const changed: string[] = [];
  for (const [rel, sig] of Object.entries(current)) {
    if (baseline[rel] !== sig) {
      changed.push(rel);
    }
  }
  changed.sort();

  return {
    producedFiles: changed,
    diffStat: changed.length > 0 ? `${changed.length} file(s) created or modified in sandbox` : "",
  };
}
