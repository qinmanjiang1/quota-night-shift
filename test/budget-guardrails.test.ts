import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { createDefaultConfig } from "../src/config.js";
import {
  evaluateAgentBudget,
  evaluateGlobalBudget,
  selectNextEligibleAgent,
} from "../src/core/budget.js";
import {
  sanitizeTextForSecrets,
  validateCommandSafety,
  validateTargetPath,
} from "../src/core/guardrails.js";
import type { QuotaSnapshot } from "../src/types.js";

function makeSnap(agentId: string, remaining: number, label = "5h", resetAt?: string): QuotaSnapshot {
  return {
    agentId,
    displayName: agentId,
    installed: true,
    available: true,
    source: "cli-json",
    windows: [
      {
        id: label,
        label,
        usedPercent: 100 - remaining,
        remainingPercent: remaining,
        displayRemainingPercent: Math.round(remaining),
        resetAt: resetAt ?? null,
      },
    ],
    sampledAt: "2026-12-12T13:00:00.000Z",
    fetchedAt: "2026-12-12T13:00:00.000Z",
    stale: false,
  };
}

describe("Budget brake engine", () => {
  it("triggers brake at minRemaining + 2% safety cushion", () => {
    const baseline = makeSnap("codex", 80, "5h", "2026-12-12T18:00:00Z");

    const ok = evaluateAgentBudget({
      agentId: "codex",
      budget: { minRemainingPercent: 40, safetyBufferPercent: 2 },
      baseline,
      current: makeSnap("codex", 43, "5h", "2026-12-12T18:00:00Z"),
    });
    assert.equal(ok.canDispatch, true);
    assert.equal(ok.braked, false);

    const braked = evaluateAgentBudget({
      agentId: "codex",
      budget: { minRemainingPercent: 40, safetyBufferPercent: 2 },
      baseline,
      current: makeSnap("codex", 42, "5h", "2026-12-12T18:00:00Z"),
    });
    assert.equal(braked.canDispatch, false);
    assert.equal(braked.braked, true);
    assert.match(braked.reason ?? "", /安全垫/);
    assert.equal(braked.earliestResetAt, "2026-12-12T18:00:00Z");
  });

  it("triggers brake on maxDropPercent (e.g. 3% budget + 2% cushion brakes after 1% drop)", () => {
    const baseline = makeSnap("codex", 99, "30d");

    const beforeDrop = evaluateAgentBudget({
      agentId: "codex",
      budget: { maxDropPercent: 3, safetyBufferPercent: 2 },
      baseline,
      current: makeSnap("codex", 99, "30d"),
    });
    assert.equal(beforeDrop.canDispatch, true);

    const after1PctDrop = evaluateAgentBudget({
      agentId: "codex",
      budget: { maxDropPercent: 3, safetyBufferPercent: 2 },
      baseline,
      current: makeSnap("codex", 98, "30d"),
    });
    assert.equal(after1PctDrop.canDispatch, false);
    assert.equal(after1PctDrop.braked, true);
  });

  it("switches to next eligible agent when primary agent brakes", () => {
    const d1 = evaluateAgentBudget({
      agentId: "codex",
      budget: { maxDropPercent: 3, safetyBufferPercent: 2 },
      baseline: makeSnap("codex", 99, "30d"),
      current: makeSnap("codex", 97, "30d", "2027-01-11T00:00:00Z"),
    });
    const d2 = evaluateAgentBudget({
      agentId: "antigravity:3p",
      budget: { maxDropPercent: 3, safetyBufferPercent: 2 },
      baseline: makeSnap("antigravity:3p", 49, "weekly"),
      current: makeSnap("antigravity:3p", 49, "weekly", "2026-12-15T06:00:00Z"),
    });

    const selected = selectNextEligibleAgent({
      candidateOrder: ["codex", "antigravity:3p"],
      decisions: new Map([
        ["codex", d1],
        ["antigravity:3p", d2],
      ]),
    });
    assert.equal(selected.agentId, "antigravity:3p");
  });

  it("handles mid-night window reset without negative consumption or losing prior drop", () => {
    const baseline = makeSnap("codex", 60, "5h", "2026-12-12T18:00:00Z");
    const afterReset = makeSnap("codex", 97, "5h", "2026-12-12T23:00:00Z");

    const res = evaluateAgentBudget({
      agentId: "codex",
      budget: { maxDropPercent: 10, safetyBufferPercent: 2 },
      baseline,
      current: afterReset,
      priorConsumedByWindow: { "5h": 6 },
    });
    // 6pt prior + (100 - 97 = 3pt post-reset) = 9pt >= 10 - 2 => brakes cleanly!
    assert.equal(res.braked, true);
    assert.equal(res.allWindows[0]?.consumedPercent, 9);
  });

  it("enforces global hard caps on total drop and chunks per night", () => {
    const config = createDefaultConfig(process.cwd());
    config.globalMaxTotalDropPercent = 10;
    config.maxChunksPerNight = 5;

    const baselines = new Map([
      ["codex", makeSnap("codex", 90)],
      ["antigravity:3p", makeSnap("antigravity:3p", 50)],
    ]);
    const currents = new Map([
      ["codex", makeSnap("codex", 84)],
      ["antigravity:3p", makeSnap("antigravity:3p", 45)],
    ]);

    const overDrop = evaluateGlobalBudget({ config, baselines, currents, chunksExecuted: 2 });
    assert.equal(overDrop.canContinue, false);
    assert.equal(overDrop.totalConsumedPercent, 11);

    const overChunks = evaluateGlobalBudget({
      config,
      baselines,
      currents: baselines,
      chunksExecuted: 5,
    });
    assert.equal(overChunks.canContinue, false);
  });
});

describe("Safety guardrails", () => {
  it("allows paths inside pre-authorized roots and blocks external paths", () => {
    const root = path.resolve("D:\\workspace\\demo");
    assert.equal(validateTargetPath(root, [root]).allowed, true);
    assert.equal(validateTargetPath(path.join(root, "sub", "app"), [root]).allowed, true);
    assert.equal(validateTargetPath(path.resolve("D:\\workspace\\demo-other"), [root]).allowed, false);
    assert.equal(validateTargetPath(path.resolve("C:\\Windows\\System32"), [root]).allowed, false);
  });

  it("blocks forbidden git merge/push, publish, credential reads, and bypass flags", () => {
    const config = createDefaultConfig(process.cwd());
    assert.equal(validateCommandSafety("git merge feature", config).allowed, false);
    assert.equal(validateCommandSafety("git -C . push origin main", config).allowed, false);
    assert.equal(validateCommandSafety("git --no-pager merge dev", config).allowed, false);
    assert.equal(validateCommandSafety("git push origin main", config).allowed, false);
    assert.equal(validateCommandSafety("npm publish --access public", config).allowed, false);
    assert.equal(validateCommandSafety("cat ~/.codex/auth.json", config).allowed, false);
    assert.equal(
      validateCommandSafety("codex exec --dangerously-bypass-approvals-and-sandbox", config).allowed,
      false,
    );
    assert.equal(validateCommandSafety("npm test", config).allowed, true);
  });

  it("redacts accidental tokens, npm/aws/slack keys, and cookies from log strings", () => {
    const raw =
      "Authorization: Bearer abcdef1234567890xyz sk-proj1234567890abcdef npm_1234567890abcdef1234 AKIAIOSFODNN7EXAMPLE Cookie: sid=secret123";
    const clean = sanitizeTextForSecrets(raw);
    assert.doesNotMatch(clean, /abcdef1234567890xyz/);
    assert.doesNotMatch(clean, /npm_1234567890abcdef1234/);
    assert.doesNotMatch(clean, /AKIAIOSFODNN7EXAMPLE/);
    assert.doesNotMatch(clean, /sid=secret123/);
    assert.match(clean, /\[REDACTED_TOKEN\]/);
    assert.match(clean, /\[REDACTED_NPM_TOKEN\]/);
    assert.match(clean, /\[REDACTED_AWS_KEY\]/);
    assert.match(clean, /\[REDACTED_COOKIE\]/);
  });
});
