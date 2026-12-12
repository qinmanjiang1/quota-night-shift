import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ensureStateLayout } from "../config.js";
import type { TaskItem, TaskStatus } from "../types.js";

export interface QueueFile {
  version: 1;
  tasks: TaskItem[];
}

export function getQueuePath(stateDir: string): string {
  return path.join(stateDir, "queue.json");
}

export function loadQueue(stateDir: string): TaskItem[] {
  const queuePath = getQueuePath(stateDir);
  if (!fs.existsSync(queuePath)) {
    return [];
  }
  const raw = fs.readFileSync(queuePath, "utf8");
  const parsed = JSON.parse(raw) as Partial<QueueFile>;
  return Array.isArray(parsed.tasks) ? parsed.tasks : [];
}

export function saveQueue(stateDir: string, tasks: TaskItem[]): void {
  ensureStateLayout(stateDir);
  const queuePath = getQueuePath(stateDir);
  const payload: QueueFile = { version: 1, tasks };
  const tmpPath = `${queuePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, queuePath);
}

function makeTaskId(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 18);
  const shortHex = crypto.randomBytes(3).toString("hex");
  return `t-${shortHex}${slug && /^[a-z0-9-]+$/.test(slug) ? `-${slug}` : ""}`;
}

export function addTask(
  stateDir: string,
  params: {
    description: string;
    title?: string;
    targetPath: string;
    preferredAgents?: string[];
    rawSubsteps?: string[];
    source?: "cli" | "markdown";
  },
): TaskItem {
  const tasks = loadQueue(stateDir);
  const now = new Date().toISOString();
  const description = params.description.trim();
  const title = (params.title?.trim() || description.split(/\r?\n/)[0] || description).slice(0, 90);

  const item: TaskItem = {
    id: makeTaskId(title),
    title,
    description,
    targetPath: path.resolve(params.targetPath),
    status: "queued",
    preferredAgents: params.preferredAgents?.length ? params.preferredAgents : undefined,
    rawSubsteps: params.rawSubsteps?.length ? params.rawSubsteps : undefined,
    source: params.source ?? "cli",
    createdAt: now,
    updatedAt: now,
  };

  tasks.push(item);
  saveQueue(stateDir, tasks);
  return item;
}

export function updateTaskStatus(
  stateDir: string,
  taskId: string,
  status: TaskStatus,
): TaskItem | null {
  const tasks = loadQueue(stateDir);
  const found = tasks.find((t) => t.id === taskId);
  if (!found) return null;
  found.status = status;
  found.updatedAt = new Date().toISOString();
  saveQueue(stateDir, tasks);
  return found;
}

export interface ParsedMarkdownTask {
  title: string;
  description: string;
  targetPath: string;
  rawSubsteps: string[];
}

/**
 * Parse unchecked Markdown checklist tasks (`- [ ] ...`) and indented sub-bullets.
 * Supports optional inline target override like `[path: ./sub-repo]` or `@./sub-repo`.
 */
export function parseTasksMarkdown(
  markdown: string,
  defaultTargetPath: string,
): ParsedMarkdownTask[] {
  const lines = markdown.split(/\r?\n/);
  const result: ParsedMarkdownTask[] = [];
  let current: ParsedMarkdownTask | null = null;

  for (const rawLine of lines) {
    const topMatch = rawLine.match(/^[-*+]\s+\[([ xX])\]\s+(.+)$/);
    if (topMatch) {
      const checked = topMatch[1]?.toLowerCase() === "x";
      if (checked) {
        current = null;
        continue;
      }
      let body = (topMatch[2] ?? "").trim();
      let targetPath = path.resolve(defaultTargetPath);

      const bracketTarget = body.match(/\[(?:path|repo|dir):\s*([^\]]+)\]/i);
      if (bracketTarget?.[1]) {
        targetPath = path.resolve(defaultTargetPath, bracketTarget[1].trim());
        body = body.replace(bracketTarget[0], "").trim();
      }

      current = {
        title: body.slice(0, 90),
        description: body,
        targetPath,
        rawSubsteps: [],
      };
      result.push(current);
      continue;
    }

    if (current) {
      const subMatch = rawLine.match(/^\s{2,}(?:[-*+]|\d+[.)、])\s+(?:\[\s\]\s+)?(.+)$/);
      if (subMatch?.[1]) {
        current.rawSubsteps.push(subMatch[1].trim());
      } else if (rawLine.trim() === "") {
        current = null;
      }
    }
  }

  return result;
}

export function addTasksFromMarkdownFile(
  stateDir: string,
  markdownFilePath: string,
  defaultTargetPath: string,
  preferredAgents?: string[],
): TaskItem[] {
  const content = fs.readFileSync(markdownFilePath, "utf8");
  const parsed = parseTasksMarkdown(content, defaultTargetPath);
  return parsed.map((item) =>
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
