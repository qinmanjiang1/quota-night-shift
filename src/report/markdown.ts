import fs from "node:fs";
import path from "node:path";
import { ensureStateLayout } from "../config.js";
import { sanitizeTextForSecrets } from "../core/guardrails.js";
import type { NightShiftReport, TaskStatus } from "../types.js";
import { renderMorningReportSvg } from "./svg-card.js";

function formatLocalDateTime(iso: string | null | undefined): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatPercent(val: number | null | undefined): string {
  if (val == null || !Number.isFinite(val)) return "-";
  return `${Math.round(val * 10) / 10}%`;
}

function statusBadge(status: TaskStatus): string {
  switch (status) {
    case "completed":
      return "✅ 已完成";
    case "paused_quota":
      return "⏸ 额度挂起";
    case "failed":
      return "❌ 失败";
    case "blocked":
      return "🚫 越权拦截";
    case "cancelled":
      return "⏹ 已取消";
    case "running":
      return "🔄 运行中";
    default:
      return "🕒 排队中";
  }
}

export function renderMorningReportMarkdown(report: NightShiftReport): string {
  const lines: string[] = [];
  const reportDate = report.finishedAt.slice(0, 10);

  const completed = report.tasks.filter((t) => t.status === "completed");
  const paused = report.tasks.filter((t) => t.status === "paused_quota");
  const failed = report.tasks.filter((t) => t.status === "failed" || t.status === "blocked");

  lines.push(`# 🌙 Quota Night Shift 晨报（${reportDate}）`);
  lines.push("");
  lines.push(`- **运行 ID**：\`${report.runId}\``);
  lines.push(
    `- **时段**：${formatLocalDateTime(report.startedAt)} → ${formatLocalDateTime(report.finishedAt)}`,
  );
  lines.push(`- **触发方式**：${report.trigger === "scheduled" ? "定时守护进程" : "手动运行"}`);
  lines.push(`- **到线策略**：${report.onBrake === "switch" ? "自动切换下一个 Agent 续跑" : "挂起等待重置/明晚续跑"}`);
  lines.push(`- **结束原因**：${sanitizeTextForSecrets(report.stopReason)}`);
  lines.push(
    `- **任务统计**：完成 ${completed.length} / 挂起 ${paused.length} / 失败或拦截 ${failed.length}（共 ${report.tasks.length} 项）`,
  );
  lines.push("");

  lines.push("## 1. 昨晚各 Agent 额度消耗");
  lines.push("");
  lines.push("| Agent | 数据源 | 窗口 | 开工剩余 | 收工剩余 | 消耗 | 重置时间 | 完成块 | 状态 |");
  lines.push("| :--- | :--- | :--- | ---: | ---: | ---: | :--- | ---: | :--- |");

  for (const a of report.agents) {
    const stateParts: string[] = [];
    if (a.braked) stateParts.push(`🛑 已刹车${a.brakeReason ? `（${a.brakeReason}）` : ""}`);
    else stateParts.push("正常");
    if (a.stale) stateParts.push("⚠️ 采样可能已过期");
    const consumedStr = a.consumedPercent == null ? "-" : `-${Math.round(a.consumedPercent * 10) / 10}pt`;

    lines.push(
      `| ${a.displayName} (\`${a.agentId}\`) | ${a.source} | ${a.windowLabel || "-"} | ${formatPercent(a.baselineRemainingPercent)} | ${formatPercent(a.finalRemainingPercent)} | ${consumedStr} | ${formatLocalDateTime(a.resetAt)} | ${a.chunksCompleted} | ${sanitizeTextForSecrets(stateParts.join("；"))} |`,
    );
  }
  lines.push("");

  lines.push("## 2. 任务执行结果与产出清单");
  lines.push("");
  if (report.tasks.length === 0) {
    lines.push("_本次夜班无待执行任务。_");
    lines.push("");
  } else {
    for (const t of report.tasks) {
      lines.push(`### ${statusBadge(t.status)} ${t.title} (\`${t.taskId}\`)`);
      lines.push(`- **进度**：${t.completedChunks}/${t.totalChunks} 块`);
      lines.push(`- **参与 Agent**：${t.agentsUsed.length > 0 ? t.agentsUsed.join(" → ") : "无"}`);
      if (t.sandboxPath) {
        lines.push(`- **待审区目录**：\`${t.sandboxPath}\``);
      }
      if (t.gitBranch) {
        lines.push(`- **待审 Git 分支**：\`${t.gitBranch}\`（未合并，等待人工审阅）`);
      }
      if (t.diffStat) {
        lines.push(`- **变更摘要**：${sanitizeTextForSecrets(t.diffStat)}`);
      }
      if (t.producedFiles.length > 0) {
        lines.push(`- **产出/改动文件**（${t.producedFiles.length}）：`);
        for (const f of t.producedFiles) {
          lines.push(`  - \`${f}\``);
        }
      } else {
        lines.push("- **产出/改动文件**：无文件改动");
      }
      if (t.resumeAfter) {
        lines.push(`- **预计可续跑时间**：${formatLocalDateTime(t.resumeAfter)}`);
      }
      if (t.failureReason) {
        lines.push(`- **失败/拦截原因**：${sanitizeTextForSecrets(t.failureReason)}`);
      }
      lines.push("");
    }
  }

  if (report.blockedEvents.length > 0) {
    lines.push("## 3. 安全与越权拦截记录");
    lines.push("");
    for (const ev of report.blockedEvents) {
      lines.push(
        `- [${formatLocalDateTime(ev.timestamp)}] (${ev.category}) ${sanitizeTextForSecrets(ev.message)}`,
      );
    }
    lines.push("");
  }

  lines.push(`## ${report.blockedEvents.length > 0 ? "4" : "3"}. 待用户审核确认事项`);
  lines.push("");
  lines.push("> ⚠️ **安全保障**：所有产出均保留在隔离待审区/分支中，**未自动合并、未推送、未发布、未发外部消息**。");
  lines.push("");

  const reviewItems =
    report.reviewItems.length > 0
      ? report.reviewItems
      : ["当前无待合入改动，可检查失败/挂起任务后决定是否续跑。"];
  for (const item of reviewItems) {
    lines.push(`- [ ] ${sanitizeTextForSecrets(item)}`);
  }
  lines.push("");

  return lines.join("\n");
}

export interface SavedReportPaths {
  markdownPath: string;
  svgPath: string;
  jsonPath: string;
  latestPointerPath: string;
}

export function saveMorningReport(stateDir: string, report: NightShiftReport): SavedReportPaths {
  ensureStateLayout(stateDir);
  const reportsDir = path.join(stateDir, "reports");
  const datePart = report.finishedAt.slice(0, 10);
  const stamp = report.runId.replace(/[^a-zA-Z0-9_-]/g, "");
  const baseName = `night-shift-${datePart}-${stamp}`;

  const markdownPath = path.join(reportsDir, `${baseName}.md`);
  const svgPath = path.join(reportsDir, `${baseName}.svg`);
  const jsonPath = path.join(reportsDir, `${baseName}.json`);
  const latestPointerPath = path.join(reportsDir, "latest.json");

  fs.writeFileSync(markdownPath, renderMorningReportMarkdown(report), "utf8");
  fs.writeFileSync(svgPath, renderMorningReportSvg(report), "utf8");
  fs.writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  const tmpLatest = `${latestPointerPath}.${process.pid}.tmp`;
  fs.writeFileSync(
    tmpLatest,
    `${JSON.stringify({ markdownPath, svgPath, jsonPath, runId: report.runId, finishedAt: report.finishedAt }, null, 2)}\n`,
    "utf8",
  );
  fs.renameSync(tmpLatest, latestPointerPath);

  return { markdownPath, svgPath, jsonPath, latestPointerPath };
}
