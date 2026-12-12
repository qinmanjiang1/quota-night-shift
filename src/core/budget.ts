import { DEFAULT_SAFETY_BUFFER_PERCENT } from "../config.js";
import type {
  AgentBudgetConfig,
  NightShiftConfig,
  QuotaSnapshot,
  QuotaWindow,
} from "../types.js";

export interface WindowBudgetEvaluation {
  windowId: string;
  windowLabel: string;
  baselineRemainingPercent: number;
  currentRemainingPercent: number;
  consumedPercent: number;
  effectiveRedlinePercent: number | null;
  stopLinePercent: number | null;
  shouldBrake: boolean;
  reason?: string;
  resetAt?: string | null;
}

export interface AgentBudgetDecision {
  agentId: string;
  canDispatch: boolean;
  braked: boolean;
  reason?: string;
  tightestWindow?: WindowBudgetEvaluation;
  allWindows: WindowBudgetEvaluation[];
  earliestResetAt: string | null;
}

export interface GlobalBudgetDecision {
  canContinue: boolean;
  reason?: string;
  totalConsumedPercent: number;
  chunksExecuted: number;
}

function findMatchingBaselineWindow(
  baseline: QuotaSnapshot | undefined,
  currentWindow: QuotaWindow,
): QuotaWindow | undefined {
  if (!baseline) return undefined;
  return (
    baseline.windows.find((w) => w.id === currentWindow.id) ??
    baseline.windows.find((w) => w.label === currentWindow.label)
  );
}

export function pickPrimaryWindow(snapshot: QuotaSnapshot | undefined): QuotaWindow | null {
  if (!snapshot || snapshot.windows.length === 0) return null;
  return snapshot.windows.reduce((lowest, win) =>
    win.remainingPercent < lowest.remainingPercent ? win : lowest,
  );
}

/**
 * Evaluate whether a single agent is allowed to receive a new chunk.
 * In-flight chunks are NEVER aborted by this decision; the runner lets the
 * active chunk finish and stops dispatching further chunks once `braked === true`.
 */
export function evaluateAgentBudget(params: {
  agentId: string;
  budget: AgentBudgetConfig | undefined;
  baseline: QuotaSnapshot | undefined;
  current: QuotaSnapshot | undefined;
  wallHit?: { hitAt: string; resetAt?: string | null; reason?: string };
  priorConsumedByWindow?: Record<string, number>;
}): AgentBudgetDecision {
  const { agentId, budget, baseline, current, wallHit, priorConsumedByWindow } = params;

  if (budget && budget.enabled === false) {
    return {
      agentId,
      canDispatch: false,
      braked: true,
      reason: "配置中已禁用该 Agent",
      allWindows: [],
      earliestResetAt: null,
    };
  }

  if (wallHit) {
    return {
      agentId,
      canDispatch: false,
      braked: true,
      reason: wallHit.reason ?? "触发限流撞墙检测，已停止派发新块",
      allWindows: [],
      earliestResetAt: wallHit.resetAt ?? null,
    };
  }

  if (!current || !current.installed || !current.available) {
    return {
      agentId,
      canDispatch: false,
      braked: true,
      reason: current?.note ?? "Agent 当前不可用或未安装",
      allWindows: [],
      earliestResetAt: null,
    };
  }

  // Wall-detect-only agents (e.g., Claude Code) have no numeric remaining % windows;
  // allow dispatch until they hit a rate-limit wall or global chunk cap.
  if (current.source === "wall-detect-only" && current.windows.length === 0) {
    return {
      agentId,
      canDispatch: true,
      braked: false,
      allWindows: [],
      earliestResetAt: null,
    };
  }

  const safetyBuffer = budget?.safetyBufferPercent ?? DEFAULT_SAFETY_BUFFER_PERCENT;
  const maxDrop = budget?.maxDropPercent;
  const minRemaining = budget?.minRemainingPercent;

  const evaluations: WindowBudgetEvaluation[] = [];
  let earliestResetMs = Number.POSITIVE_INFINITY;
  let earliestResetAt: string | null = null;

  for (const win of current.windows) {
    const baseWin = findMatchingBaselineWindow(baseline, win);
    const baselineRemaining = baseWin?.remainingPercent ?? win.remainingPercent;
    const windowResetOccurred =
      Boolean(baseWin?.resetAt && win.resetAt && baseWin.resetAt !== win.resetAt) ||
      win.remainingPercent > baselineRemaining + 0.5;
    const priorConsumed = priorConsumedByWindow?.[win.id] ?? 0;
    const rawDrop = windowResetOccurred
      ? Math.max(0, 100 - win.remainingPercent)
      : Math.max(0, baselineRemaining - win.remainingPercent);
    const consumed = round2(priorConsumed + rawDrop);

    const minRedline = typeof minRemaining === "number" ? minRemaining : null;
    const dropRedline =
      typeof maxDrop === "number"
        ? (windowResetOccurred ? 100 : baselineRemaining) - Math.max(0, maxDrop - priorConsumed)
        : null;

    let effectiveRedline: number | null = null;
    let triggerKind: "min" | "drop" | null = null;

    if (minRedline !== null && dropRedline !== null) {
      if (minRedline >= dropRedline) {
        effectiveRedline = minRedline;
        triggerKind = "min";
      } else {
        effectiveRedline = dropRedline;
        triggerKind = "drop";
      }
    } else if (minRedline !== null) {
      effectiveRedline = minRedline;
      triggerKind = "min";
    } else if (dropRedline !== null) {
      effectiveRedline = dropRedline;
      triggerKind = "drop";
    }

    // If the user configured a tiny maxDrop <= safetyBuffer (and no higher minRemaining),
    // scale down the buffer for that drop rule so the agent isn't blocked at 0% consumed.
    const effectiveBuffer =
      triggerKind === "drop" &&
      typeof maxDrop === "number" &&
      maxDrop <= safetyBuffer &&
      minRedline === null
        ? Math.max(0, round2(maxDrop / 2))
        : safetyBuffer;

    const stopLine =
      effectiveRedline !== null ? Math.min(100, round2(effectiveRedline + effectiveBuffer)) : null;

    let shouldBrake = false;
    let reason: string | undefined;

    if (stopLine !== null && win.remainingPercent <= stopLine + 1e-9) {
      shouldBrake = true;
      if (triggerKind === "min" && minRedline !== null) {
        reason = `${win.label} 剩余 ${round2(win.remainingPercent)}% 已触及下限红线 ${minRedline}% + ${effectiveBuffer}% 安全垫（刹车线 ${stopLine}%）`;
      } else if (triggerKind === "drop" && typeof maxDrop === "number") {
        reason = `${win.label} 已消耗 ${consumed} 个百分点（剩余 ${round2(win.remainingPercent)}%），已触及今晚预算上限 ${maxDrop} 个百分点 + ${effectiveBuffer}% 安全垫（刹车线 ${stopLine}%）`;
      }
    }

    if (win.resetAt) {
      const ms = Date.parse(win.resetAt);
      if (!Number.isNaN(ms) && ms < earliestResetMs) {
        earliestResetMs = ms;
        earliestResetAt = win.resetAt;
      }
    }

    evaluations.push({
      windowId: win.id,
      windowLabel: win.label,
      baselineRemainingPercent: baselineRemaining,
      currentRemainingPercent: win.remainingPercent,
      consumedPercent: consumed,
      effectiveRedlinePercent: effectiveRedline,
      stopLinePercent: stopLine,
      shouldBrake,
      reason,
      resetAt: win.resetAt ?? null,
    });
  }

  const brakedWindow = evaluations.find((e) => e.shouldBrake);
  const tightestWindow =
    brakedWindow ??
    evaluations.reduce<WindowBudgetEvaluation | undefined>((tightest, item) => {
      if (!tightest) return item;
      const curMargin = item.stopLinePercent !== null ? item.currentRemainingPercent - item.stopLinePercent : item.currentRemainingPercent;
      const prevMargin = tightest.stopLinePercent !== null ? tightest.currentRemainingPercent - tightest.stopLinePercent : tightest.currentRemainingPercent;
      return curMargin < prevMargin ? item : tightest;
    }, undefined);

  return {
    agentId,
    canDispatch: !brakedWindow,
    braked: Boolean(brakedWindow),
    reason: brakedWindow?.reason,
    tightestWindow,
    allWindows: evaluations,
    earliestResetAt,
  };
}

/**
 * Evaluate global hard caps for the entire night shift (total combined drop + max chunks).
 */
export function evaluateGlobalBudget(params: {
  config: NightShiftConfig;
  baselines: Map<string, QuotaSnapshot>;
  currents: Map<string, QuotaSnapshot>;
  chunksExecuted: number;
}): GlobalBudgetDecision {
  const { config, baselines, currents, chunksExecuted } = params;

  if (chunksExecuted >= config.maxChunksPerNight) {
    return {
      canContinue: false,
      reason: `已达到单晚最大块数硬上限（${chunksExecuted}/${config.maxChunksPerNight}）`,
      totalConsumedPercent: computeTotalConsumed(baselines, currents),
      chunksExecuted,
    };
  }

  const totalConsumed = computeTotalConsumed(baselines, currents);
  if (totalConsumed >= config.globalMaxTotalDropPercent) {
    return {
      canContinue: false,
      reason: `全 Agent 单晚总消耗已达硬上限（${totalConsumed} / ${config.globalMaxTotalDropPercent} 个百分点）`,
      totalConsumedPercent: totalConsumed,
      chunksExecuted,
    };
  }

  return {
    canContinue: true,
    totalConsumedPercent: totalConsumed,
    chunksExecuted,
  };
}

export function computeAgentConsumedPercent(
  baseline: QuotaSnapshot | undefined,
  current: QuotaSnapshot | undefined,
): number | null {
  if (!baseline || !current || current.windows.length === 0) return null;
  let maxDrop = 0;
  let matched = false;
  for (const win of current.windows) {
    const base = findMatchingBaselineWindow(baseline, win);
    if (!base) continue;
    matched = true;
    const drop = Math.max(0, base.remainingPercent - win.remainingPercent);
    if (drop > maxDrop) maxDrop = drop;
  }
  return matched ? round2(maxDrop) : null;
}

function computeTotalConsumed(
  baselines: Map<string, QuotaSnapshot>,
  currents: Map<string, QuotaSnapshot>,
): number {
  let total = 0;
  for (const [agentId, current] of currents.entries()) {
    const consumed = computeAgentConsumedPercent(baselines.get(agentId), current);
    if (consumed !== null) total += consumed;
  }
  return round2(total);
}

/**
 * Pick the next eligible agent according to task preferences and config order.
 */
export function selectNextEligibleAgent(params: {
  candidateOrder: string[];
  decisions: Map<string, AgentBudgetDecision>;
  excludeAgents?: Set<string>;
}): { agentId: string | null; earliestResetAt: string | null } {
  let earliestResetMs = Number.POSITIVE_INFINITY;
  let earliestResetAt: string | null = null;

  for (const agentId of params.candidateOrder) {
    const decision = params.decisions.get(agentId);
    if (!decision) continue;
    if (decision.earliestResetAt) {
      const ms = Date.parse(decision.earliestResetAt);
      if (!Number.isNaN(ms) && ms < earliestResetMs) {
        earliestResetMs = ms;
        earliestResetAt = decision.earliestResetAt;
      }
    }
    if (params.excludeAgents?.has(agentId)) continue;
    if (decision.canDispatch) {
      return { agentId, earliestResetAt };
    }
  }

  return { agentId: null, earliestResetAt };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
