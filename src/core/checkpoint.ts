import fs from "node:fs";
import path from "node:path";
import { ensureStateLayout } from "../config.js";
import type { Checkpoint, TaskItem } from "../types.js";
import { chunkTask } from "./chunker.js";
import { sanitizeTextForSecrets } from "./guardrails.js";

export function getCheckpointJsonPath(stateDir: string, taskId: string): string {
  return path.join(stateDir, "checkpoints", `${taskId}.json`);
}

export function getCheckpointMarkdownPath(stateDir: string, taskId: string): string {
  return path.join(stateDir, "checkpoints", `${taskId}.md`);
}

export function isProcessAlive(pid: number | null | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

export function loadCheckpoint(stateDir: string, taskId: string): Checkpoint | null {
  const filePath = getCheckpointJsonPath(stateDir, taskId);
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, "utf8");
  return JSON.parse(raw) as Checkpoint;
}

export function saveCheckpoint(stateDir: string, checkpoint: Checkpoint): void {
  ensureStateLayout(stateDir);
  checkpoint.updatedAt = new Date().toISOString();

  const jsonPath = getCheckpointJsonPath(stateDir, checkpoint.taskId);
  const tmpPath = `${jsonPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(checkpoint, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, jsonPath);

  const mdPath = getCheckpointMarkdownPath(stateDir, checkpoint.taskId);
  fs.writeFileSync(mdPath, renderCheckpointMarkdown(checkpoint), "utf8");
}

export function buildHandoffContext(checkpoint: Checkpoint): string {
  const completed = checkpoint.chunks.filter((c) => c.status === "completed");
  const lines: string[] = [];

  if (completed.length > 0) {
    lines.push("【已完成步骤摘要（无需重做）】");
    for (const c of completed) {
      lines.push(
        `- 第 ${c.index + 1} 块（${c.title}，由 ${c.agentId ?? "unknown"} 完成）：${sanitizeTextForSecrets(
          c.summary ?? "已完成",
        ).slice(0, 300)}`,
      );
    }
  }

  if (checkpoint.producedFiles.length > 0) {
    lines.push("");
    lines.push("【当前待审目录已产出/修改的文件】");
    for (const f of checkpoint.producedFiles.slice(0, 30)) {
      lines.push(`- ${f}`);
    }
  }

  const interrupted = checkpoint.chunks.find((c) => c.status === "interrupted");
  if (interrupted) {
    lines.push("");
    lines.push(
      `【断点续跑提示】第 ${interrupted.index + 1} 块（${interrupted.title}）上次运行中途被中断，请先检查待审目录现有文件状态，在此基础上继续完成该块。`,
    );
  }

  if (checkpoint.lastError) {
    lines.push("");
    lines.push(`【上次错误参考】${sanitizeTextForSecrets(checkpoint.lastError).slice(0, 300)}`);
  }

  return lines.join("\n").trim();
}

export function renderCheckpointMarkdown(checkpoint: Checkpoint): string {
  const doneCount = checkpoint.chunks.filter((c) => c.status === "completed").length;
  const lines = [
    `# Checkpoint: ${checkpoint.title}`,
    "",
    `- **Task ID**: \`${checkpoint.taskId}\``,
    `- **Status**: \`${checkpoint.status}\``,
    `- **Progress**: ${doneCount}/${checkpoint.chunks.length} chunks`,
    `- **Sandbox**: \`${checkpoint.sandboxPath ?? "未创建"}\` (${checkpoint.sandboxType ?? "n/a"})`,
    checkpoint.gitBranch ? `- **Staging Branch**: \`${checkpoint.gitBranch}\`` : "",
    checkpoint.resumeAfter ? `- **Resume After**: \`${checkpoint.resumeAfter}\`` : "",
    `- **Updated At**: ${checkpoint.updatedAt}`,
    "",
    "## Steps",
  ].filter((line) => line !== "");

  for (const c of checkpoint.chunks) {
    const icon =
      c.status === "completed"
        ? "[x]"
        : c.status === "running"
          ? "[~]"
          : c.status === "interrupted"
            ? "[!]"
            : c.status === "failed"
              ? "[F]"
              : "[ ]";
    const meta = [c.agentId, c.status].filter(Boolean).join(", ");
    lines.push(`- ${icon} **Chunk ${c.index + 1}**: ${c.title} _(${meta})_`);
    if (c.summary) {
      lines.push(`  - Summary: ${sanitizeTextForSecrets(c.summary).replace(/\r?\n/g, " ").slice(0, 240)}`);
    }
    if (c.error) {
      lines.push(`  - Error: ${sanitizeTextForSecrets(c.error).replace(/\r?\n/g, " ").slice(0, 240)}`);
    }
  }

  if (checkpoint.producedFiles.length > 0) {
    lines.push("", "## Produced / Modified Files");
    for (const f of checkpoint.producedFiles) {
      lines.push(`- \`${f}\``);
    }
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Recover a checkpoint left in `running` state after a sudden kill or crash.
 * Completed chunks are preserved untouched; the interrupted chunk is reset to
 * `interrupted` so execution resumes precisely from that step.
 */
export function recoverInterruptedCheckpoint(
  checkpoint: Checkpoint,
  options?: { forceRecover?: boolean },
): { recovered: boolean; checkpoint: Checkpoint } {
  const ownerDead = options?.forceRecover || !isProcessAlive(checkpoint.ownerPid);
  let recovered = false;

  if (ownerDead) {
    for (const chunk of checkpoint.chunks) {
      if (chunk.status === "running") {
        chunk.status = "interrupted";
        chunk.error = chunk.error ?? "进程中途退出，等待从该存档块续跑";
        recovered = true;
      }
    }
    if (checkpoint.status === "running") {
      checkpoint.status = "queued";
      checkpoint.ownerPid = null;
      recovered = true;
    }
  }

  const nextIndex = checkpoint.chunks.findIndex(
    (c) => c.status === "interrupted" || c.status === "pending" || c.status === "failed",
  );
  if (nextIndex >= 0) {
    checkpoint.currentChunkIndex = nextIndex;
  }

  if (recovered) {
    checkpoint.handoffContext = buildHandoffContext(checkpoint);
  }

  return { recovered, checkpoint };
}

export function createOrLoadCheckpoint(
  stateDir: string,
  task: TaskItem,
  options?: { forceRecover?: boolean },
): { checkpoint: Checkpoint; resumed: boolean; recoveredFromCrash: boolean } {
  const existing = loadCheckpoint(stateDir, task.id);
  if (existing) {
    const { recovered, checkpoint } = recoverInterruptedCheckpoint(existing, options);
    if (recovered) {
      saveCheckpoint(stateDir, checkpoint);
    }
    const hasProgress = checkpoint.chunks.some((c) => c.status === "completed");
    return {
      checkpoint,
      resumed: hasProgress || recovered,
      recoveredFromCrash: recovered,
    };
  }

  const chunks = chunkTask(task);
  const checkpoint: Checkpoint = {
    version: 1,
    taskId: task.id,
    title: task.title,
    description: task.description,
    targetPath: task.targetPath,
    status: "queued",
    currentChunkIndex: 0,
    chunks,
    producedFiles: [],
    retryCount: 0,
    resumeAfter: null,
    handoffContext: "",
    ownerPid: null,
    updatedAt: new Date().toISOString(),
  };
  saveCheckpoint(stateDir, checkpoint);
  return { checkpoint, resumed: false, recoveredFromCrash: false };
}

export function findNextPendingChunkIndex(checkpoint: Checkpoint): number {
  return checkpoint.chunks.findIndex(
    (c) => c.status === "interrupted" || c.status === "pending" || c.status === "failed",
  );
}
