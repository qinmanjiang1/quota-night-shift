import type { TaskChunk, TaskItem } from "../types.js";

function cleanStepText(text: string): string {
  return text
    .replace(/^[-*+]\s+/, "")
    .replace(/^\d+[.)、]\s*/, "")
    .replace(/^[，,。；;：:\s]+/, "")
    .replace(/[，,。；;\s]+$/, "")
    .trim();
}

function extractExplicitStepsFromText(text: string): string[] {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const bulletLines = lines.filter((l) => /^(\d+[.)、]|[-*+])\s+/.test(l));
  if (bulletLines.length >= 2) {
    return bulletLines.map(cleanStepText).filter((s) => s.length >= 2);
  }

  // Inline numbered steps like "1. 读代码 2. 改逻辑 3. 跑测试"
  const inlineMatches = text.match(/(?:^|\s)\d+[.)、]\s*[^0-9]+?(?=(?:\s+\d+[.)、])|$)/g);
  if (inlineMatches && inlineMatches.length >= 2) {
    return inlineMatches.map(cleanStepText).filter((s) => s.length >= 2);
  }

  return [];
}

const ACTION_VERB_RE =
  /(修复|实现|新增|添加|创建|编写|补全|补充|重构|优化|迁移|更新|修改|删除|清理|整理|检查|验证|测试|分析|梳理|排查|生成|导出|支持|接入|设计|改造|fix|add|create|write|implement|refactor|update|remove|clean|test|verify|check|migrate|build|generate|document)/i;

function splitByClauses(text: string): string[] {
  // First split by explicit sentence/clause delimiters: semicolons, newlines, or explicit sequence connectors.
  const rawParts = text
    .replace(/\r?\n+/g, "；")
    .split(
      /\s*(?:[；;。]|(?<=\S)\s*(?:然后|接着|最后|并且|同时|以及)\s*|\s+and then\s+|\s+then\s+)\s*/i,
    )
    .map(cleanStepText)
    .filter((p) => p.length > 0);

  // Also split Chinese "，并" / "并" when both sides look like distinct actions.
  const expanded: string[] = [];
  for (const part of rawParts) {
    const subParts = part.split(/(?:[，,]\s*并(?=\S)|\s+and\s+(?=[a-z]))/i).map(cleanStepText);
    if (subParts.length >= 2 && subParts.every((s) => s.length >= 4 && ACTION_VERB_RE.test(s))) {
      expanded.push(...subParts);
    } else {
      expanded.push(part);
    }
  }

  // Merge tiny fragments back into neighbor so we never create meaningless micro-chunks.
  const merged: string[] = [];
  for (const seg of expanded) {
    if (merged.length > 0 && seg.length < 6 && !ACTION_VERB_RE.test(seg)) {
      merged[merged.length - 1] = `${merged[merged.length - 1]}，${seg}`;
    } else {
      merged.push(seg);
    }
  }

  return merged.filter((s) => s.length >= 2);
}

function extractMentionedPaths(text: string): string[] {
  const matches = text.match(/[A-Za-z0-9_./\\-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|md|json|yaml|yml|css|html|txt)/g);
  return matches ? Array.from(new Set(matches)) : [];
}

function buildConcreteInstruction(params: {
  task: TaskItem;
  stepText: string;
  index: number;
  total: number;
  allSteps: string[];
}): string {
  const lines: string[] = [];
  lines.push(`本块目标：${params.stepText}`);
  if (params.total > 1) {
    lines.push(`完整任务背景：${params.task.description}`);
    lines.push(
      `步骤上下文：共 ${params.total} 块，当前执行第 ${params.index + 1} 块。请专注完成本块目标，避免越界提前做后续块或重复已完成块。`,
    );
  }
  const files = extractMentionedPaths(`${params.stepText} ${params.task.description}`);
  if (files.length > 0) {
    lines.push(`任务提及的相关文件：${files.join(", ")}`);
  }
  lines.push("完成后请直接落盘修改并简要汇报：改动要点、涉及文件、是否通过相关验证。");
  return lines.join("\n");
}

/**
 * Decompose a task into concrete 10-20 min chunks tailored to its description.
 * Never stamps a rigid boilerplate 4-stage template; when a task is small or
 * ambiguous, deliberately prefers fewer (1-2) concrete chunks over empty filler.
 */
export function chunkTask(task: TaskItem): TaskChunk[] {
  const description = task.description.trim() || task.title.trim();

  // 1. User-supplied explicit substeps (e.g., from Markdown nested bullets or numbered list).
  const explicit =
    task.rawSubsteps && task.rawSubsteps.length > 0
      ? task.rawSubsteps.map(cleanStepText).filter((s) => s.length >= 2)
      : extractExplicitStepsFromText(description);

  let stepTitles: string[] = [];
  if (explicit.length >= 1) {
    stepTitles = explicit.slice(0, 8);
  } else {
    // 2. Multi-clause decomposition for compound descriptions.
    const clauses = splitByClauses(description);
    if (clauses.length >= 2) {
      stepTitles = clauses.slice(0, 6);
    } else {
      // 3. Single focused clause: only split into 2 concrete steps when clearly a large code change
      // that benefits from separating implementation and verification; otherwise keep as 1 chunk!
      const single = clauses[0] ?? description;
      const isComplexEngineering =
        single.length >= 28 &&
        /(重构|迁移|架构|多文件|模块|系统|完整实现|refactor|migrate|redesign|implement full)/i.test(
          single,
        );
      const mentionsTestsOrDocs =
        /(测试|单测|验证|test|spec|文档|readme)/i.test(single);

      if (isComplexEngineering) {
        const files = extractMentionedPaths(single);
        const scopeHint = files.length > 0 ? `（涉及 ${files.join(", ")}）` : "";
        stepTitles = [
          `完成核心改动：${single}`,
          mentionsTestsOrDocs
            ? `补齐并运行相关测试与检查${scopeHint}`
            : `验证改动并运行现有测试/类型检查${scopeHint}`,
        ];
      } else {
        // Keep focused/ambiguous tasks as a single concrete chunk rather than inventing filler steps.
        stepTitles = [single];
      }
    }
  }

  const estimate = stepTitles.length === 1 ? 15 : Math.max(10, Math.min(20, Math.round(15)));

  return stepTitles.map((title, index) => ({
    id: `${task.id}-c${index + 1}`,
    index,
    title,
    instructions: buildConcreteInstruction({
      task,
      stepText: title,
      index,
      total: stepTitles.length,
      allSteps: stepTitles,
    }),
    estimatedMinutes: estimate,
    status: "pending",
  }));
}
