export type KnownAgentId =
  | "codex"
  | "antigravity:gemini"
  | "antigravity:3p"
  | "claude-code";

export type QuotaSourceType =
  | "cli-json"
  | "session-log"
  | "wall-detect-only"
  | "unavailable";

export interface QuotaWindow {
  id: string;
  label: string;
  windowMinutes?: number;
  usedPercent: number;
  remainingPercent: number;
  displayRemainingPercent: number;
  resetAt?: string | null;
  description?: string;
}

export interface QuotaSnapshot {
  agentId: string;
  displayName: string;
  installed: boolean;
  available: boolean;
  source: QuotaSourceType;
  planType?: string | null;
  windows: QuotaWindow[];
  /** Timestamp when the underlying quota metric was actually recorded. */
  sampledAt: string | null;
  /** Timestamp when quota-night-shift queried this source. */
  fetchedAt: string;
  /** True when sampledAt is older than staleThresholdMinutes (default 10m). */
  stale: boolean;
  staleAgeMinutes?: number;
  note?: string;
  rawSource?: string;
}

export interface AgentBudgetConfig {
  /** Maximum percentage points allowed to drop from night-shift baseline (e.g., 50). */
  maxDropPercent?: number;
  /** Minimum remaining percentage floor (e.g., 40 means do not drop below 40%). */
  minRemainingPercent?: number;
  /** Extra safety cushion in percentage points before stopping dispatch (default 2). */
  safetyBufferPercent?: number;
  /** Whether this agent can be scheduled for night shift. */
  enabled?: boolean;
  /** Optional explicit model ID passed to headless CLI. */
  model?: string;
}

export type BrakePolicy = "switch" | "pause";

export interface ScheduleConfig {
  /** Local HH:MM time (24h, e.g. "01:00" or "23:30"). */
  at: string;
  enabled: boolean;
  once?: boolean;
  lastTriggeredDate?: string;
}

export interface NightShiftConfig {
  version: 1;
  workspaceRoot: string;
  /** Pre-authorized directories tasks are allowed to read/write inside. */
  allowedPaths: string[];
  /** Explicit blocked shell/git/publish patterns (always merged with built-in hard blocks). */
  blockedCommandPatterns: string[];
  /** Optional allowlist of command prefixes if the user restricts execution further. */
  allowedCommandPrefixes?: string[];
  /** Priority order of agents when dispatching and switching on brake. */
  agentOrder: string[];
  budgets: Record<string, AgentBudgetConfig>;
  onBrake: BrakePolicy;
  /** Quota poll interval while chunks are running (seconds, default 45). */
  pollIntervalSec: number;
  /** Threshold in minutes after which a quota sample is flagged as possibly stale (default 10). */
  staleThresholdMinutes: number;
  /** Per-chunk execution timeout in minutes (default 20). */
  chunkTimeoutMinutes: number;
  /** Maximum retries per task across transient/agent failures (default 2). */
  maxRetriesPerTask: number;
  /** Hard cap on combined percentage-point drop across all agents in a single night (default 80). */
  globalMaxTotalDropPercent: number;
  /** Hard cap on total chunks executed in a single night (default 24). */
  maxChunksPerNight: number;
  schedule?: ScheduleConfig;
}

export type TaskStatus =
  | "queued"
  | "running"
  | "completed"
  | "paused_quota"
  | "failed"
  | "cancelled"
  | "blocked";

export type ChunkStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "interrupted"
  | "skipped";

export interface TaskChunk {
  id: string;
  index: number;
  title: string;
  instructions: string;
  estimatedMinutes: number;
  status: ChunkStatus;
  agentId?: string;
  startedAt?: string;
  finishedAt?: string;
  exitCode?: number | null;
  summary?: string;
  producedFiles?: string[];
  error?: string;
}

export interface TaskItem {
  id: string;
  title: string;
  description: string;
  targetPath: string;
  status: TaskStatus;
  preferredAgents?: string[];
  rawSubsteps?: string[];
  source: "cli" | "markdown";
  createdAt: string;
  updatedAt: string;
}

export interface Checkpoint {
  version: 1;
  taskId: string;
  title: string;
  description: string;
  targetPath: string;
  sandboxPath?: string;
  sandboxType?: "git-worktree" | "sandbox-copy";
  gitBranch?: string;
  status: TaskStatus;
  currentChunkIndex: number;
  chunks: TaskChunk[];
  producedFiles: string[];
  retryCount: number;
  resumeAfter?: string | null;
  lastAgentId?: string;
  lastError?: string;
  handoffContext: string;
  ownerPid?: number | null;
  updatedAt: string;
}

export interface AuditEvent {
  timestamp: string;
  level: "info" | "warn" | "blocked";
  category: "path" | "command" | "budget" | "safety" | "daemon" | "task";
  message: string;
  taskId?: string;
  agentId?: string;
  detail?: string;
}

export interface AgentQuotaReportRow {
  agentId: string;
  displayName: string;
  source: QuotaSourceType;
  windowLabel: string;
  baselineRemainingPercent: number | null;
  finalRemainingPercent: number | null;
  consumedPercent: number | null;
  resetAt?: string | null;
  sampledAt?: string | null;
  stale: boolean;
  braked: boolean;
  brakeReason?: string;
  chunksCompleted: number;
}

export interface TaskReportRow {
  taskId: string;
  title: string;
  status: TaskStatus;
  completedChunks: number;
  totalChunks: number;
  agentsUsed: string[];
  producedFiles: string[];
  sandboxPath?: string;
  gitBranch?: string;
  diffStat?: string;
  failureReason?: string;
  resumeAfter?: string | null;
}

export interface NightShiftReport {
  runId: string;
  startedAt: string;
  finishedAt: string;
  trigger: "manual" | "scheduled";
  onBrake: BrakePolicy;
  stopReason: string;
  agents: AgentQuotaReportRow[];
  tasks: TaskReportRow[];
  blockedEvents: AuditEvent[];
  reviewItems: string[];
}

export interface DaemonState {
  pid: number;
  startedAt: string;
  heartbeatAt: string;
  stateDir: string;
  mode: "idle" | "running" | "stopping";
  scheduleAt?: string;
  nextRunAt?: string | null;
  activeRunId?: string | null;
  activeTaskId?: string | null;
  activeChildPid?: number | null;
}
