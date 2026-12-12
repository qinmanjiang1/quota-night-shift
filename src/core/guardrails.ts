import fs from "node:fs";
import path from "node:path";
import { BUILTIN_BLOCKED_COMMAND_PATTERNS } from "../config.js";
import type { NightShiftConfig } from "../types.js";

export interface GuardrailResult {
  allowed: boolean;
  reason?: string;
}

const HARD_FORBIDDEN_REGEXES: { pattern: RegExp; reason: string }[] = [
  { pattern: /\bgit\b(?:\s+(?:-[A-Za-z]|--[\w-]+)(?:\s+\S+)?)*\s+merge\b/i, reason: "禁止自动合并代码（git merge）" },
  { pattern: /\bgit\b(?:\s+(?:-[A-Za-z]|--[\w-]+)(?:\s+\S+)?)*\s+push\b/i, reason: "禁止自动推送远程仓库（git push）" },
  { pattern: /\bgit\b(?:\s+(?:-[A-Za-z]|--[\w-]+)(?:\s+\S+)?)*\s+rebase\b/i, reason: "禁止自动 rebase 分支" },
  { pattern: /\bgit\b(?:\s+(?:-[A-Za-z]|--[\w-]+)(?:\s+\S+)?)*\s+reset\s+--hard\b/i, reason: "禁止破坏性 git reset --hard" },
  { pattern: /\b(npm|pnpm|yarn)\s+publish\b/i, reason: "禁止自动发布包（publish）" },
  { pattern: /\bgh\s+pr\s+merge\b/i, reason: "禁止自动合并 PR" },
  { pattern: /\bgh\s+release\s+create\b/i, reason: "禁止自动发布 Release" },
  { pattern: /\b(twine\s+upload|cargo\s+publish|docker\s+push)\b/i, reason: "禁止自动发布构建产物" },
  { pattern: /\b(auth\.json|\.credentials\.json|cookies\.sqlite)\b/i, reason: "禁止读取任何凭证、Cookie 或 token 文件" },
  { pattern: /--dangerously-(bypass-approvals-and-sandbox|skip-permissions)/i, reason: "禁止绕过 Agent 沙盒与权限检查" },
  { pattern: /\b(rm\s+-rf\s+\/|Remove-Item\s+.*-Recurse.*-Force\s+[A-Za-z]:\\)/i, reason: "禁止高危根目录递归删除" },
];

function resolveRealWithMissingTail(target: string): string {
  const resolved = path.resolve(target);
  if (fs.existsSync(resolved)) {
    try {
      return fs.realpathSync(resolved);
    } catch {
      return resolved;
    }
  }
  const tailSegments: string[] = [];
  let cursor = resolved;
  while (true) {
    const parent = path.dirname(cursor);
    if (parent === cursor) return resolved;
    tailSegments.unshift(path.basename(cursor));
    cursor = parent;
    if (fs.existsSync(cursor)) {
      try {
        return path.join(fs.realpathSync(cursor), ...tailSegments);
      } catch {
        return resolved;
      }
    }
  }
}

function normalizeForComparison(p: string): string {
  const resolved = resolveRealWithMissingTail(p);
  const normalized = path.normalize(resolved).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/**
 * Verify that `targetPath` is strictly inside one of the user's pre-authorized paths.
 */
export function validateTargetPath(targetPath: string, allowedPaths: string[]): GuardrailResult {
  if (!targetPath || !targetPath.trim()) {
    return { allowed: false, reason: "目标路径为空" };
  }
  if (!allowedPaths || allowedPaths.length === 0) {
    return { allowed: false, reason: "未配置任何预授权目录（allowedPaths 为空）" };
  }

  const targetNorm = normalizeForComparison(targetPath);
  for (const allowed of allowedPaths) {
    const allowedNorm = normalizeForComparison(allowed);
    if (targetNorm === allowedNorm) {
      return { allowed: true };
    }
    const prefix = `${allowedNorm}${path.sep}`;
    if (targetNorm.startsWith(prefix)) {
      return { allowed: true };
    }
  }

  return {
    allowed: false,
    reason: `目标路径 "${path.resolve(targetPath)}" 超出用户预授权范围（允许目录：${allowedPaths.join(", ")}）`,
  };
}

/**
 * Validate any shell command or task-requested instruction against hard safety rules
 * and user-configured blocklists/allowlists.
 */
export function validateCommandSafety(
  commandOrInstruction: string,
  config: Pick<NightShiftConfig, "blockedCommandPatterns" | "allowedCommandPrefixes">,
): GuardrailResult {
  const text = commandOrInstruction.trim();
  if (!text) return { allowed: true };

  for (const rule of HARD_FORBIDDEN_REGEXES) {
    if (rule.pattern.test(text)) {
      return { allowed: false, reason: rule.reason };
    }
  }

  const allBlocked = new Set([
    ...BUILTIN_BLOCKED_COMMAND_PATTERNS,
    ...(config.blockedCommandPatterns ?? []),
  ]);
  const lower = text.toLowerCase();
  for (const pattern of allBlocked) {
    const trimmed = pattern.trim().toLowerCase();
    if (trimmed && lower.includes(trimmed)) {
      return {
        allowed: false,
        reason: `命中禁止命令策略：${pattern}`,
      };
    }
  }

  if (config.allowedCommandPrefixes && config.allowedCommandPrefixes.length > 0) {
    const matched = config.allowedCommandPrefixes.some((prefix) =>
      lower.startsWith(prefix.trim().toLowerCase()),
    );
    if (!matched) {
      return {
        allowed: false,
        reason: `命令不在用户预授权白名单内（允许前缀：${config.allowedCommandPrefixes.join(", ")}）`,
      };
    }
  }

  return { allowed: true };
}

/**
 * Redact common API keys/tokens before persisting logs, checkpoints, or reports.
 */
export function sanitizeTextForSecrets(text: string): string {
  return text
    .replace(/\b(sk-[A-Za-z0-9_-]{12,})\b/g, "[REDACTED_KEY]")
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{12,})\b/g, "[REDACTED_GH_TOKEN]")
    .replace(/\b(npm_[A-Za-z0-9]{16,})\b/g, "[REDACTED_NPM_TOKEN]")
    .replace(/\b(xox[baprs]-[A-Za-z0-9-]{12,})\b/g, "[REDACTED_SLACK_TOKEN]")
    .replace(/\b(AKIA[0-9A-Z]{16})\b/g, "[REDACTED_AWS_KEY]")
    .replace(/\b(AIza[0-9A-Za-z_-]{20,})\b/g, "[REDACTED_API_KEY]")
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{16,}/gi, "$1[REDACTED_TOKEN]")
    .replace(/((?:Set-)?Cookie:\s*)[^\r\n]+/gi, "$1[REDACTED_COOKIE]");
}

/**
 * Build mandatory non-destructive guardrails prepended to every headless chunk prompt.
 */
export function buildSafetyPromptPreamble(params: {
  sandboxPath: string;
  taskTitle: string;
  chunkIndex: number;
  totalChunks: number;
  chunkTitle: string;
}): string {
  return [
    "【Night-Shift 安全边界（必须严格遵守）】",
    `1. 仅允许在当前隔离待审目录内读写文件：${params.sandboxPath}`,
    "2. 严禁修改该目录以外的任何文件；严禁读取任何 auth.json / .credentials.json / Cookie / token / 私钥。",
    "3. 严禁执行 git merge、git push、npm publish、发外部消息、支付或调用付费外部服务。",
    "4. 所有产出保留在当前待审目录中，供用户次日晨报审阅后手动合并。",
    "5. 完成本块后，请用简短清晰的中文/英文列出：做了什么、改动/新增了哪些文件、下一步建议（若有）。",
    "",
    `【当前任务】${params.taskTitle}`,
    `【当前步骤】第 ${params.chunkIndex + 1}/${params.totalChunks} 块：${params.chunkTitle}`,
  ].join("\n");
}
