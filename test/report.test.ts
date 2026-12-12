import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderMorningReportMarkdown } from "../src/report/markdown.js";
import { renderMorningReportSvg, SVG_FONT_SANS } from "../src/report/svg-card.js";
import type { NightShiftReport } from "../src/types.js";

const SAMPLE_REPORT: NightShiftReport = {
  runId: "run-20261212-01",
  startedAt: "2026-12-12T17:00:00.000Z",
  finishedAt: "2026-12-12T22:30:00.000Z",
  trigger: "scheduled",
  onBrake: "switch",
  stopReason: "所有队列任务已完成",
  agents: [
    {
      agentId: "codex",
      displayName: "Codex",
      source: "session-log",
      windowLabel: "30d",
      baselineRemainingPercent: 99,
      finalRemainingPercent: 96,
      consumedPercent: 3,
      resetAt: "2027-01-11T00:47:59.000Z",
      sampledAt: "2026-12-12T22:25:00.000Z",
      stale: false,
      braked: true,
      brakeReason: "已触及今晚预算上限 3 个百分点",
      chunksCompleted: 2,
    },
    {
      agentId: "antigravity:3p",
      displayName: "Antigravity (Claude/GPT 3P)",
      source: "cli-json",
      windowLabel: "weekly",
      baselineRemainingPercent: 49,
      finalRemainingPercent: 47.5,
      consumedPercent: 1.5,
      resetAt: "2026-12-15T06:24:38.000Z",
      sampledAt: "2026-12-12T22:29:00.000Z",
      stale: false,
      braked: false,
      chunksCompleted: 1,
    },
  ],
  tasks: [
    {
      taskId: "t-abc123",
      title: "重构日期工具并补全单测 <special & chars>",
      status: "completed",
      completedChunks: 2,
      totalChunks: 2,
      agentsUsed: ["codex", "antigravity:3p"],
      producedFiles: ["src/date.ts", "test/date.test.ts"],
      sandboxPath: "D:\\demo\\.night-shift\\staging\\t-abc123",
      gitBranch: "night-shift/t-abc123",
      diffStat: "2 files changed, 84 insertions(+)",
    },
  ],
  blockedEvents: [
    {
      timestamp: "2026-12-12T20:00:00.000Z",
      level: "blocked",
      category: "command",
      message: "拒绝越权指令 git push",
    },
  ],
  reviewItems: [
    "审阅分支 night-shift/t-abc123 并确认是否手动合并",
  ],
};

describe("Morning report Markdown and SVG card generation", () => {
  it("renders complete Markdown report with quota deltas, staging branches, and review checklist", () => {
    const md = renderMorningReportMarkdown(SAMPLE_REPORT);
    assert.match(md, /Quota Night Shift 晨报/);
    assert.match(md, /99%/);
    assert.match(md, /96%/);
    assert.match(md, /-3pt/);
    assert.match(md, /night-shift\/t-abc123/);
    assert.match(md, /src\/date\.ts/);
    assert.match(md, /拒绝越权指令 git push/);
    assert.match(md, /- \[ \] 审阅分支 night-shift\/t-abc123/);
  });

  it("renders valid Windows-CJK-safe SVG card with escaped XML and Chinese font fallbacks", () => {
    const svg = renderMorningReportSvg(SAMPLE_REPORT);
    assert.ok(svg.startsWith("<svg "));
    assert.ok(svg.trim().endsWith("</svg>"));
    assert.ok(svg.includes("Microsoft YaHei"));
    assert.ok(svg.includes("PingFang SC"));
    assert.ok(svg.includes("Noto Sans CJK SC"));
    assert.ok(SVG_FONT_SANS.includes("Microsoft YaHei UI"));
    // Special XML chars must be escaped
    assert.ok(svg.includes("&lt;special &amp; chars&gt;"));
    assert.ok(!svg.includes("<special & chars>"));
    assert.match(svg, /99% → 96%/);
    assert.match(svg, /已刹车/);
  });
});
