import { sanitizeTextForSecrets } from "../core/guardrails.js";
import type { NightShiftReport, TaskStatus } from "../types.js";

// Windows-first Chinese font fallback stack so screenshots never show tofu boxes.
export const SVG_FONT_SANS =
  "'Microsoft YaHei UI', 'Microsoft YaHei', 'PingFang SC', 'Noto Sans CJK SC', 'Hiragino Sans GB', 'Segoe UI', system-ui, -apple-system, sans-serif";
export const SVG_FONT_MONO =
  "'Cascadia Mono', 'Consolas', 'Microsoft YaHei UI', 'SFMono-Regular', ui-monospace, monospace";

function escapeXml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function truncateVisual(input: string, maxCols: number): string {
  const clean = sanitizeTextForSecrets(input).replace(/\s+/g, " ").trim();
  let cols = 0;
  let out = "";
  for (const ch of clean) {
    const w = ch.charCodeAt(0) > 255 ? 2 : 1;
    if (cols + w > maxCols - 1) {
      return `${out}…`;
    }
    cols += w;
    out += ch;
  }
  return out;
}

function formatClock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function statusPillMeta(status: TaskStatus): { label: string; bg: string; fg: string } {
  switch (status) {
    case "completed":
      return { label: "已完成", bg: "#064E3B", fg: "#6EE7B7" };
    case "paused_quota":
      return { label: "额度挂起", bg: "#78350F", fg: "#FCD34D" };
    case "blocked":
      return { label: "越权拦截", bg: "#7F1D1D", fg: "#FCA5A5" };
    case "failed":
      return { label: "失败", bg: "#7F1D1D", fg: "#FCA5A5" };
    default:
      return { label: status, bg: "#1E293B", fg: "#CBD5E1" };
  }
}

/**
 * Render a crisp, zero-dependency, Windows-CJK-safe shareable SVG morning report card.
 */
export function renderMorningReportSvg(report: NightShiftReport): string {
  const width = 960;
  const padX = 40;
  const innerW = width - padX * 2;

  const completedCount = report.tasks.filter((t) => t.status === "completed").length;
  const pausedCount = report.tasks.filter((t) => t.status === "paused_quota").length;
  const failedCount = report.tasks.filter(
    (t) => t.status === "failed" || t.status === "blocked",
  ).length;
  const totalFiles = new Set(report.tasks.flatMap((t) => t.producedFiles)).size;

  const visibleAgents = report.agents.slice(0, 6);
  const visibleTasks = report.tasks.slice(0, 8);

  const headerH = 112;
  const kpiH = 88;
  const agentRowH = 56;
  const agentsSectionH = 52 + Math.max(1, visibleAgents.length) * agentRowH + 16;
  const taskRowH = 54;
  const tasksSectionH = 52 + Math.max(1, visibleTasks.length) * taskRowH + 16;
  const footerH = 64;

  const yKpi = headerH + 18;
  const yAgents = yKpi + kpiH + 22;
  const yTasks = yAgents + agentsSectionH + 20;
  const yFooter = yTasks + tasksSectionH + 18;
  const totalHeight = yFooter + footerH + 24;

  const dateLabel = report.finishedAt.slice(0, 10);
  const windowLabel = `${formatClock(report.startedAt)} → ${formatClock(report.finishedAt)}`;

  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${totalHeight}" viewBox="0 0 ${width} ${totalHeight}" role="img" aria-label="Quota Night Shift 晨报">`,
  );
  parts.push(`  <defs>
    <linearGradient id="bgGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#090E1A" />
      <stop offset="100%" stop-color="#11192E" />
    </linearGradient>
    <linearGradient id="heroGrad" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#1D4ED8" stop-opacity="0.32" />
      <stop offset="100%" stop-color="#0F766E" stop-opacity="0.24" />
    </linearGradient>
    <linearGradient id="barOk" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#10B981" />
      <stop offset="100%" stop-color="#38BDF8" />
    </linearGradient>
    <linearGradient id="barBrake" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#F59E0B" />
      <stop offset="100%" stop-color="#EF4444" />
    </linearGradient>
    <style>
      .sans { font-family: ${SVG_FONT_SANS}; }
      .mono { font-family: ${SVG_FONT_MONO}; }
    </style>
  </defs>`);

  // Canvas background
  parts.push(`  <rect width="${width}" height="${totalHeight}" rx="20" fill="url(#bgGrad)" />`);
  parts.push(
    `  <rect x="1" y="1" width="${width - 2}" height="${totalHeight - 2}" rx="19" fill="none" stroke="#1E293B" stroke-width="2" />`,
  );

  // Header Banner
  parts.push(`  <rect x="${padX}" y="24" width="${innerW}" height="${headerH - 24}" rx="14" fill="url(#heroGrad)" stroke="#334155" stroke-width="1" />`);
  parts.push(
    `  <text x="${padX + 24}" y="58" class="sans" font-size="24" font-weight="700" fill="#F8FAFC">Quota Night Shift · 睡后收入晨报</text>`,
  );
  parts.push(
    `  <text x="${padX + 24}" y="86" class="sans" font-size="13" fill="#CBD5E1">${escapeXml(
      truncateVisual(`结束原因：${report.stopReason}`, 74),
    )}</text>`,
  );
  parts.push(
    `  <rect x="${width - padX - 210}" y="40" width="188" height="32" rx="16" fill="#0F172A" stroke="#38BDF8" stroke-opacity="0.5" />`,
  );
  parts.push(
    `  <text x="${width - padX - 116}" y="61" text-anchor="middle" class="mono" font-size="13" fill="#7DD3FC">${escapeXml(
      `${dateLabel} ${windowLabel}`,
    )}</text>`,
  );

  // KPI Row (4 cards)
  const kpiGap = 16;
  const kpiW = (innerW - kpiGap * 3) / 4;
  const kpis = [
    { label: "已完成任务", value: String(completedCount), accent: "#34D399" },
    { label: "挂起 / 失败", value: `${pausedCount} / ${failedCount}`, accent: pausedCount + failedCount > 0 ? "#FBBF24" : "#94A3B8" },
    { label: "待审产出文件", value: String(totalFiles), accent: "#38BDF8" },
    { label: "待人工确认项", value: String(report.reviewItems.length), accent: "#C084FC" },
  ];
  kpis.forEach((k, idx) => {
    const x = padX + idx * (kpiW + kpiGap);
    parts.push(
      `  <rect x="${x}" y="${yKpi}" width="${kpiW}" height="${kpiH}" rx="12" fill="#0F172A" stroke="#1E293B" />`,
    );
    parts.push(
      `  <text x="${x + 18}" y="${yKpi + 30}" class="sans" font-size="13" fill="#94A3B8">${escapeXml(k.label)}</text>`,
    );
    parts.push(
      `  <text x="${x + 18}" y="${yKpi + 66}" class="mono" font-size="28" font-weight="700" fill="${k.accent}">${escapeXml(k.value)}</text>`,
    );
  });

  // Section 1: Agent Quotas
  parts.push(
    `  <rect x="${padX}" y="${yAgents}" width="${innerW}" height="${agentsSectionH}" rx="14" fill="#0F172A" stroke="#1E293B" />`,
  );
  parts.push(
    `  <text x="${padX + 22}" y="${yAgents + 34}" class="sans" font-size="16" font-weight="700" fill="#E2E8F0">各 Agent 额度消耗（开工 → 收工）</text>`,
  );

  if (visibleAgents.length === 0) {
    parts.push(
      `  <text x="${padX + 22}" y="${yAgents + 74}" class="sans" font-size="13" fill="#64748B">暂无 Agent 额度记录</text>`,
    );
  } else {
    visibleAgents.forEach((agent, idx) => {
      const rowY = yAgents + 52 + idx * agentRowH;
      const barX = padX + 280;
      const barW = 310;
      const startPct = agent.baselineRemainingPercent ?? 0;
      const endPct = agent.finalRemainingPercent ?? 0;
      const hasNumeric = agent.finalRemainingPercent != null;
      const fillW = hasNumeric ? Math.max(0, Math.min(barW, Math.round((endPct / 100) * barW))) : 0;
      const startMarkerX = barX + Math.max(0, Math.min(barW, Math.round((startPct / 100) * barW)));

      parts.push(
        `  <line x1="${padX + 20}" y1="${rowY}" x2="${width - padX - 20}" y2="${rowY}" stroke="#1E293B" stroke-width="1" />`,
      );
      parts.push(
        `  <text x="${padX + 22}" y="${rowY + 24}" class="sans" font-size="14" font-weight="600" fill="#F1F5F9">${escapeXml(
          truncateVisual(agent.displayName, 26),
        )}</text>`,
      );
      parts.push(
        `  <text x="${padX + 22}" y="${rowY + 44}" class="mono" font-size="11" fill="#94A3B8">${escapeXml(
          `${agent.windowLabel || agent.source} · 完成 ${agent.chunksCompleted} 块${agent.stale ? " · 可能已过期" : ""}`,
        )}</text>`,
      );

      // Progress track
      parts.push(
        `  <rect x="${barX}" y="${rowY + 18}" width="${barW}" height="14" rx="7" fill="#1E293B" />`,
      );
      if (hasNumeric && fillW > 0) {
        parts.push(
          `  <rect x="${barX}" y="${rowY + 18}" width="${fillW}" height="14" rx="7" fill="${
            agent.braked ? "url(#barBrake)" : "url(#barOk)"
          }" />`,
        );
      }
      if (agent.baselineRemainingPercent != null) {
        parts.push(
          `  <line x1="${startMarkerX}" y1="${rowY + 14}" x2="${startMarkerX}" y2="${rowY + 36}" stroke="#F8FAFC" stroke-width="2" stroke-opacity="0.7" />`,
        );
      }

      const pctText = hasNumeric
        ? `${Math.round(startPct)}% → ${Math.round(endPct)}%`
        : "撞墙检测模式";
      const deltaText =
        agent.consumedPercent != null ? `(-${Math.round(agent.consumedPercent * 10) / 10}pt)` : "";
      parts.push(
        `  <text x="${barX + barW + 18}" y="${rowY + 29}" class="mono" font-size="13" font-weight="600" fill="#E2E8F0">${escapeXml(
          `${pctText} ${deltaText}`.trim(),
        )}</text>`,
      );

      if (agent.braked) {
        parts.push(
          `  <rect x="${width - padX - 92}" y="${rowY + 13}" width="72" height="24" rx="12" fill="#78350F" />`,
        );
        parts.push(
          `  <text x="${width - padX - 56}" y="${rowY + 29}" text-anchor="middle" class="sans" font-size="11" font-weight="600" fill="#FCD34D">已刹车</text>`,
        );
      } else {
        parts.push(
          `  <rect x="${width - padX - 92}" y="${rowY + 13}" width="72" height="24" rx="12" fill="#064E3B" />`,
        );
        parts.push(
          `  <text x="${width - padX - 56}" y="${rowY + 29}" text-anchor="middle" class="sans" font-size="11" font-weight="600" fill="#6EE7B7">正常</text>`,
        );
      }
    });
  }

  // Section 2: Tasks
  parts.push(
    `  <rect x="${padX}" y="${yTasks}" width="${innerW}" height="${tasksSectionH}" rx="14" fill="#0F172A" stroke="#1E293B" />`,
  );
  parts.push(
    `  <text x="${padX + 22}" y="${yTasks + 34}" class="sans" font-size="16" font-weight="700" fill="#E2E8F0">任务与待审产出清单</text>`,
  );

  if (visibleTasks.length === 0) {
    parts.push(
      `  <text x="${padX + 22}" y="${yTasks + 72}" class="sans" font-size="13" fill="#64748B">本次夜班无任务记录</text>`,
    );
  } else {
    visibleTasks.forEach((task, idx) => {
      const rowY = yTasks + 52 + idx * taskRowH;
      const pill = statusPillMeta(task.status);
      parts.push(
        `  <line x1="${padX + 20}" y1="${rowY}" x2="${width - padX - 20}" y2="${rowY}" stroke="#1E293B" stroke-width="1" />`,
      );
      parts.push(
        `  <rect x="${padX + 22}" y="${rowY + 14}" width="76" height="24" rx="12" fill="${pill.bg}" />`,
      );
      parts.push(
        `  <text x="${padX + 60}" y="${rowY + 30}" text-anchor="middle" class="sans" font-size="11" font-weight="600" fill="${pill.fg}">${escapeXml(pill.label)}</text>`,
      );
      parts.push(
        `  <text x="${padX + 112}" y="${rowY + 24}" class="sans" font-size="14" font-weight="600" fill="#F8FAFC">${escapeXml(
          truncateVisual(task.title, 54),
        )}</text>`,
      );
      const metaLine = [
        `${task.completedChunks}/${task.totalChunks} 块`,
        task.agentsUsed.length > 0 ? task.agentsUsed.join("→") : "未派发",
        task.producedFiles.length > 0 ? `${task.producedFiles.length} 个文件` : "无文件改动",
        task.gitBranch ? `分支 ${task.gitBranch}` : "",
        task.failureReason ? `原因: ${task.failureReason}` : "",
      ]
        .filter(Boolean)
        .join(" · ");
      parts.push(
        `  <text x="${padX + 112}" y="${rowY + 44}" class="sans" font-size="11" fill="#94A3B8">${escapeXml(
          truncateVisual(metaLine, 78),
        )}</text>`,
      );
    });
  }

  // Footer Safety Banner
  parts.push(
    `  <rect x="${padX}" y="${yFooter}" width="${innerW}" height="${footerH - 12}" rx="12" fill="#0C192C" stroke="#1E3A5F" />`,
  );
  parts.push(
    `  <text x="${padX + 22}" y="${yFooter + 31}" class="sans" font-size="13" fill="#93C5FD">安全边界：所有改动仅写入隔离待审区/分支 · 零自动合并、零自动发布、零凭证读取 · 请审阅后手动合入</text>`,
  );

  parts.push("</svg>");
  return `${parts.join("\n")}\n`;
}
