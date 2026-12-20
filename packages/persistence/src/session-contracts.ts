import type { AgentStoreScope } from "@zhivex-ai/agents/ops";

export const HARNESS_SESSION_INDEX_FILE = "operations.sqlite";
export const HARNESS_SESSION_SCHEMA_VERSION = 1 as const;

export const SESSION_RUN_STATUSES = [
  "created",
  "running",
  "waiting_approval",
  "cancel_requested",
  "completed",
  "failed",
  "cancelled",
  "timed_out"
] as const;

export const TERMINAL_SESSION_RUN_STATUSES = [
  "completed",
  "failed",
  "cancelled",
  "timed_out"
] as const;

export type SessionRunStatus = (typeof SESSION_RUN_STATUSES)[number];

export interface SessionRunReference {
  turnId: string;
  sourceTurnId?: string;
  sequence: number;
  runId: string;
  provider: string;
  model: string;
  role?: string;
  status: SessionRunStatus;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
}

export interface CliSession {
  schemaVersion: typeof HARNESS_SESSION_SCHEMA_VERSION;
  sessionId: string;
  workspaceKey: string;
  scopeKey: string;
  title?: string;
  parentSessionId?: string;
  forkedFromTurnId?: string;
  revision: number;
  createdAt: number;
  updatedAt: number;
  archivedAt?: number;
  deletedAt?: number;
  runs: SessionRunReference[];
}

export interface CliSessionSummary extends Omit<CliSession, "runs"> {
  runCount: number;
  latestRun?: SessionRunReference;
}

export interface CreateSessionInput {
  /** A short operator-facing label. It is redacted before persistence and must not contain a prompt. */
  title?: string;
  initialRun?: AppendSessionRunInput;
}

export interface AppendSessionRunInput {
  runId: string;
  provider: string;
  model: string;
  role?: string;
  status?: SessionRunStatus;
  createdAt?: number;
}

export interface UpdateSessionRunInput {
  status: SessionRunStatus;
  updatedAt?: number;
  completedAt?: number;
  expectedSessionRevision?: number;
}

export interface UpdateSessionInput {
  title?: string | null;
  archived?: boolean;
  expectedRevision?: number;
}

export interface ListSessionsQuery {
  /** Literal case-insensitive substring of the title or session ID, before limiting. */
  search?: string;
  limit?: number;
  includeArchived?: boolean;
  includeDeleted?: boolean;
}

export interface ForkSessionInput {
  atTurnId?: string;
  title?: string;
  expectedRevision?: number;
}

export interface SessionRetentionResult {
  before: number;
  deletedSessions: number;
}

export interface OpenSessionStoreOptions {
  workspace: string;
  stateDirectory: string;
  scope: AgentStoreScope;
  retentionMs?: number;
  maxSessionsPerWorkspace?: number;
  maxRunsPerSession?: number;
  maxMetadataBytes?: number;
  maxIndexBytes?: number;
  busyTimeoutMs?: number;
  now?: () => number;
}

export interface CliSessionStore {
  readonly databasePath: string;
  readonly workspaceKey: string;
  readonly scopeKey: string;
  create(input?: CreateSessionInput): Promise<CliSession>;
  get(sessionId: string, options?: { includeDeleted?: boolean }): Promise<CliSession | undefined>;
  list(query?: ListSessionsQuery): Promise<CliSessionSummary[]>;
  latest(options?: { includeArchived?: boolean }): Promise<CliSession | undefined>;
  update(sessionId: string, input: UpdateSessionInput): Promise<CliSession>;
  rename(sessionId: string, title: string, options?: { expectedRevision?: number }): Promise<CliSession>;
  appendRun(
    sessionId: string,
    input: AppendSessionRunInput,
    options?: { expectedRevision?: number }
  ): Promise<CliSession>;
  updateRun(sessionId: string, runId: string, input: UpdateSessionRunInput): Promise<CliSession>;
  fork(sessionId: string, input?: ForkSessionInput): Promise<CliSession>;
  archive(sessionId: string, options?: { expectedRevision?: number }): Promise<CliSession>;
  delete(sessionId: string, options?: { expectedRevision?: number }): Promise<CliSession>;
  prune(options?: { before?: number }): Promise<SessionRetentionResult>;
  close(): void;
}

export interface SessionRow {
  session_id: string;
  title: string | null;
  parent_session_id: string | null;
  forked_from_turn_id: string | null;
  revision: number;
  activity_seq: number;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
  deleted_at: number | null;
}

export interface RunRow {
  turn_id: string;
  source_turn_id: string | null;
  ordinal: number;
  run_id: string;
  provider: string;
  model: string;
  role: string | null;
  status: SessionRunStatus;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
}

export interface CountRow {
  count: number;
}
