import type { QuotaSnapshot } from "../types.js";
import { AntigravityAdapter, fetchAllAntigravityQuotas } from "./antigravity.js";
import { ClaudeCodeAdapter } from "./claude-code.js";
import { CodexAdapter } from "./codex.js";
import type { AgentAdapter, QuotaQueryOptions } from "./types.js";

export { AntigravityAdapter, fetchAllAntigravityQuotas, parseAgyUsageJson } from "./antigravity.js";
export { ClaudeCodeAdapter, parseClaudeRunOutput } from "./claude-code.js";
export {
  CodexAdapter,
  formatCodexWindowLabel,
  parseCodexRateLimitsFromJsonl,
  readCodexQuotaFromSessions,
} from "./codex.js";
export type { AgentAdapter, HeadlessInvocation, ParsedRunOutput, ProbeResult } from "./types.js";

export function createDefaultAdapters(options?: {
  codexHome?: string;
  claudeHome?: string;
}): Map<string, AgentAdapter> {
  const adapters: AgentAdapter[] = [
    new CodexAdapter({ codexHome: options?.codexHome }),
    new AntigravityAdapter("3p"),
    new AntigravityAdapter("gemini"),
    new ClaudeCodeAdapter({ claudeHome: options?.claudeHome }),
  ];
  return new Map(adapters.map((a) => [a.id, a]));
}

/**
 * Query quotas for all requested agent IDs while coalescing Antigravity Gemini/3P
 * into a single `agy usage --json` subprocess invocation.
 */
export async function queryAllQuotas(
  adapters: Map<string, AgentAdapter>,
  agentIds: string[],
  options?: QuotaQueryOptions,
): Promise<Map<string, QuotaSnapshot>> {
  const results = new Map<string, QuotaSnapshot>();
  const agyIds = agentIds.filter(
    (id) => (id === "antigravity:gemini" || id === "antigravity:3p") && adapters.has(id),
  );
  const otherIds = agentIds.filter((id) => !agyIds.includes(id) && adapters.has(id));

  const tasks: Promise<void>[] = [];

  if (agyIds.length > 0) {
    tasks.push(
      (async () => {
        // If adapters are custom mock instances (not AntigravityAdapter), call their getQuota directly.
        const allBuiltinAgy = agyIds.every((id) => adapters.get(id) instanceof AntigravityAdapter);
        if (allBuiltinAgy) {
          const both = await fetchAllAntigravityQuotas(options);
          for (const id of agyIds) {
            results.set(id, id === "antigravity:gemini" ? both.gemini : both["3p"]);
          }
        } else {
          for (const id of agyIds) {
            const adapter = adapters.get(id);
            if (adapter) results.set(id, await adapter.getQuota(options));
          }
        }
      })(),
    );
  }

  for (const id of otherIds) {
    const adapter = adapters.get(id);
    if (!adapter) continue;
    tasks.push(
      adapter.getQuota(options).then((snap) => {
        results.set(id, snap);
      }),
    );
  }

  await Promise.all(tasks);
  return results;
}
