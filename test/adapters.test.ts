import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  AntigravityAdapter,
  parseAgyUsageJson,
  parseClaudeRunOutput,
  parseCodexRateLimitsFromJsonl,
  readCodexQuotaFromSessions,
} from "../src/adapters/index.js";
import { findBinaryOnPath } from "../src/adapters/types.js";

describe("Codex adapter quota parsing", () => {
  it("parses primary + secondary 5h/weekly windows and takes latest non-null entry", () => {
    const jsonl = [
      JSON.stringify({
        timestamp: "2026-12-12T01:00:00.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            plan_type: "plus",
            primary: { used_percent: 25.5, window_minutes: 300, resets_at: 1797048000 },
            secondary: { used_percent: 40.0, window_minutes: 10080, resets_at: 1797600000 },
          },
        },
      }),
      // Trailing event with null rate_limits must be skipped
      JSON.stringify({
        timestamp: "2026-12-12T01:05:00.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: { primary: null, secondary: null },
        },
      }),
    ].join("\n");

    const parsed = parseCodexRateLimitsFromJsonl(jsonl);
    assert.ok(parsed);
    assert.equal(parsed.planType, "plus");
    assert.equal(parsed.timestamp, "2026-12-12T01:00:00.000Z");
    assert.equal(parsed.windows.length, 2);
    assert.equal(parsed.windows[0]?.label, "5h");
    assert.equal(parsed.windows[0]?.remainingPercent, 74.5);
    assert.equal(parsed.windows[0]?.displayRemainingPercent, 75);
    assert.equal(parsed.windows[1]?.label, "weekly");
    assert.equal(parsed.windows[1]?.remainingPercent, 60);
  });

  it("reads freshest rollout across sessions & archived_sessions and flags staleness >10m", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qns-codex-test-"));
    try {
      const sessDir = path.join(tmpDir, "sessions", "2026", "12", "12");
      fs.mkdirSync(sessDir, { recursive: true });
      const filePath = path.join(sessDir, "rollout-sample.jsonl");
      fs.writeFileSync(
        filePath,
        `${JSON.stringify({
          timestamp: "2026-12-12T10:00:00.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            rate_limits: {
              plan_type: "free",
              primary: { used_percent: 1.0, window_minutes: 43200, resets_at: 1799628479 },
              secondary: null,
            },
          },
        })}\n`,
        "utf8",
      );

      // Fresh check (5 min later)
      const freshSnap = readCodexQuotaFromSessions(tmpDir, {
        now: new Date("2026-12-12T10:05:00.000Z"),
        staleThresholdMinutes: 10,
        installed: true,
      });
      assert.equal(freshSnap.stale, false);
      assert.equal(freshSnap.windows[0]?.label, "30d");
      assert.equal(freshSnap.windows[0]?.remainingPercent, 99);
      assert.equal(freshSnap.windows[0]?.resetAt, "2027-01-11T00:47:59.000Z");

      // Stale check (15 min later)
      const staleSnap = readCodexQuotaFromSessions(tmpDir, {
        now: new Date("2026-12-12T10:15:00.000Z"),
        staleThresholdMinutes: 10,
        installed: true,
      });
      assert.equal(staleSnap.stale, true);
      assert.match(staleSnap.note ?? "", /可能已过期/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Antigravity adapter quota parsing", () => {
  it("separates Gemini Models and Claude/GPT 3P groups accurately", () => {
    const sample = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  window: "weekly",
                  remaining_fraction: 0.0715875,
                  reset_time: "2026-12-15T06:25:49Z",
                },
                {
                  id: "gemini-5h",
                  window: "5h",
                  remaining_fraction: 0.996769,
                  reset_time: "2026-12-12T18:13:54Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "3p-weekly",
                  window: "weekly",
                  remaining_fraction: 0.486176,
                  reset_time: "2026-12-15T06:24:38Z",
                },
                {
                  id: "3p-5h",
                  window: "5h",
                  remaining_fraction: 1,
                },
              ],
            },
          ],
        },
      },
    });

    const parsed = parseAgyUsageJson(sample, {
      now: new Date("2026-12-12T13:30:00.000Z"),
      installed: true,
    });

    assert.equal(parsed.gemini.available, true);
    assert.equal(parsed.gemini.windows.length, 2);
    assert.equal(parsed.gemini.windows[0]?.displayRemainingPercent, 7);
    assert.equal(parsed.gemini.windows[1]?.displayRemainingPercent, 100);
    assert.equal(parsed.gemini.stale, false);

    assert.equal(parsed["3p"].available, true);
    assert.equal(parsed["3p"].windows[0]?.displayRemainingPercent, 49);
    assert.equal(parsed["3p"].windows[1]?.displayRemainingPercent, 100);
    assert.equal(parsed["3p"].windows[1]?.resetAt, null);
  });

  it("does not falsely flag rateLimited on exitCode=0 when task summary mentions the word quota", () => {
    const adapter = new AntigravityAdapter("3p");
    const agyRes = adapter.parseRunOutput(
      JSON.stringify({ status: "SUCCESS", response: "Updated quota parser and docs." }),
      "",
      0,
    );
    assert.equal(agyRes.rateLimited, false);

    const claudeRes = parseClaudeRunOutput(
      JSON.stringify({ is_error: false, result: "Refactored quota budget calculation." }),
      "",
      0,
    );
    assert.equal(claudeRes.rateLimited, false);
  });

  it("places --output-format before --print=<prompt> for agy headless invocation", () => {
    const adapter = new AntigravityAdapter("3p");
    const inv = adapter.buildHeadlessInvocation({
      prompt: "do task",
      cwd: process.cwd(),
      timeoutSec: 600,
    });
    assert.equal(inv.command, "agy");
    assert.equal(inv.stdin, undefined);
    const fmtIdx = inv.args.indexOf("--output-format");
    const printIdx = inv.args.findIndex((a) => a.startsWith("--print="));
    assert.ok(fmtIdx >= 0 && printIdx > fmtIdx);
    assert.equal(inv.args[printIdx], "--print=do task");
  });
});

describe("Claude Code adapter wall-detect parsing", () => {
  it("detects rate-limit errors and extracts ISO reset timestamp if present", () => {
    const result = parseClaudeRunOutput(
      JSON.stringify({
        is_error: true,
        result: "Usage limit reached. Your limit resets at 2026-12-13T04:00:00Z.",
      }),
      "",
      1,
    );
    assert.equal(result.rateLimited, true);
    assert.equal(result.rateLimitResetAt, "2026-12-13T04:00:00Z");
  });

  it("handles normal JSON completion cleanly", () => {
    const result = parseClaudeRunOutput(
      JSON.stringify({ is_error: false, result: "Completed step 1." }),
      "",
      0,
    );
    assert.equal(result.rateLimited, false);
    assert.equal(result.summary, "Completed step 1.");
  });
});

describe("Cross-platform Unicode PATH resolution", () => {
  it("resolves executables inside non-ASCII (Chinese) directories without codepage corruption", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qns-unicode-路径-"));
    try {
      const binName = process.platform === "win32" ? "fake-agent.exe" : "fake-agent";
      const binPath = path.join(tmpDir, binName);
      fs.writeFileSync(binPath, "stub", "utf8");
      if (process.platform !== "win32") {
        fs.chmodSync(binPath, 0o755);
      }

      const found = await findBinaryOnPath("fake-agent", {
        PATH: tmpDir,
        PATHEXT: ".EXE;.CMD",
      });
      assert.equal(found, binPath);
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Ignore transient Windows temp lock.
      }
    }
  });
});
