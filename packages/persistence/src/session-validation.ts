import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, realpath } from "node:fs/promises";
import path from "node:path";
import { createRedactionPolicy } from "@zhivex-ai/agents";
import type { AgentStoreScope } from "@zhivex-ai/agents/ops";
import { protectStateFromGit } from "./state-gitignore.js";
import { validateStateDirectory } from "./state-directory.js";
import { HarnessConfigError, HarnessWorkspaceError } from "../../kernel/src/errors.js";
import {
  HARNESS_SESSION_INDEX_FILE,
  TERMINAL_SESSION_RUN_STATUSES,
  type SessionRunStatus,
  type SessionRunReference,
  type RunRow
} from "./session-contracts.js";

export const DEFAULT_RETENTION_MS = 90 * 24 * 60 * 60 * 1_000;
export const DEFAULT_MAX_SESSIONS = 200;
export const DEFAULT_MAX_RUNS = 1_000;
export const DEFAULT_MAX_METADATA_BYTES = 4_096;
export const DEFAULT_MAX_INDEX_BYTES = 16 * 1024 * 1024;
export const MAX_LIST_LIMIT = 200;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/+\-]{0,255}$/;
const TERMINAL_STATUSES = new Set<SessionRunStatus>(TERMINAL_SESSION_RUN_STATUSES);
export const ACTIVE_STATUSES = new Set<SessionRunStatus>([
  "created",
  "running",
  "waiting_approval",
  "cancel_requested"
]);
export const STATUS_TRANSITIONS: Readonly<Record<SessionRunStatus, ReadonlySet<SessionRunStatus>>> = {
  created: new Set(["created", "running", "waiting_approval", "completed", "failed", "cancel_requested", "cancelled", "timed_out"]),
  running: new Set(["running", "waiting_approval", "cancel_requested", "completed", "failed", "cancelled", "timed_out"]),
  waiting_approval: new Set(["waiting_approval", "running", "cancel_requested", "completed", "failed", "cancelled", "timed_out"]),
  cancel_requested: new Set(["cancel_requested", "cancelled", "failed", "timed_out"]),
  completed: new Set(["completed"]),
  failed: new Set(["failed"]),
  cancelled: new Set(["cancelled"]),
  timed_out: new Set(["timed_out"])
};

const metadataRedaction = createRedactionPolicy({
  includeEmails: true,
  rules: [
    { name: "private-key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
    { name: "common-provider-key", pattern: /\b(?:sk|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/gi },
    { name: "url-credentials", pattern: /:\/\/[^\s/@:]+:[^\s/@]+@/g, replacement: "://[REDACTED]@" }
  ]
});

const byteLength = (value: string) => Buffer.byteLength(value, "utf8");

export const boundedInteger = (name: string, value: number | undefined, fallback: number, minimum: number) => {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < minimum) {
    throw new HarnessConfigError(`${name} must be an integer greater than or equal to ${minimum}.`);
  }
  return resolved;
};

export const assertTimestamp = (name: string, value: number) => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new HarnessConfigError(`${name} must be a non-negative integer timestamp.`);
  }
};

export const assertIdentifier = (name: string, value: string) => {
  if (!ID_PATTERN.test(value)) {
    throw new HarnessConfigError(`${name} contains unsupported characters or exceeds 256 bytes.`);
  }
  if (metadataRedaction.redactText(value) !== value) {
    throw new HarnessConfigError(`${name} resembles sensitive metadata and cannot be stored in the session index.`);
  }
  return value;
};

const assertScopeSegment = (name: string, value: string) => {
  const normalized = value.trim();
  if (!normalized || normalized.length > 128 || /[\u0000-\u001f\u007f]/.test(normalized)) {
    throw new HarnessConfigError(`${name} must contain 1-128 printable characters.`);
  }
  return normalized;
};

export const normalizeTitle = (value: string | undefined | null, maxMetadataBytes: number) => {
  if (value === undefined || value === null) {
    return value;
  }
  const normalized = metadataRedaction.redactText(value).replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (!normalized) {
    throw new HarnessConfigError("Session title must not be empty.");
  }
  if (byteLength(normalized) > maxMetadataBytes) {
    throw new HarnessConfigError(`Session title exceeds the ${maxMetadataBytes}-byte metadata limit.`);
  }
  return normalized;
};

export const normalizeScope = (scope: AgentStoreScope) => {
  const tenantId = assertScopeSegment("scope.tenantId", scope.tenantId);
  const userId = scope.userId === undefined ? "" : assertScopeSegment("scope.userId", scope.userId);
  const namespace = scope.namespace === undefined ? "" : assertScopeSegment("scope.namespace", scope.namespace);
  return `${tenantId}\u0000${userId}\u0000${namespace}`;
};

export const stableKey = (kind: string, value: string) =>
  createHash("sha256").update(kind).update("\u0000").update(value).digest("hex");

export const sessionId = () => `ses_${randomUUID()}`;
export const turnId = () => `turn_${randomUUID()}`;

export const ensurePrivateDatabase = async (workspace: string, stateDirectory: string) => {
  const requestedStateDirectory = path.resolve(stateDirectory);
  await validateStateDirectory(workspace, requestedStateDirectory);
  await mkdir(requestedStateDirectory, { recursive: true, mode: 0o700 });
  const directoryEntry = await lstat(requestedStateDirectory);
  if (directoryEntry.isSymbolicLink() || !directoryEntry.isDirectory()) {
    throw new HarnessWorkspaceError(`The session state directory must be a real directory: ${requestedStateDirectory}.`);
  }
  await chmod(requestedStateDirectory, 0o700);
  const canonicalStateDirectory = await realpath(requestedStateDirectory);
  await protectStateFromGit(workspace, canonicalStateDirectory);
  const databasePath = path.join(canonicalStateDirectory, HARNESS_SESSION_INDEX_FILE);

  let databaseEntry;
  try {
    const handle = await open(databasePath, "wx", 0o600);
    await handle.close();
    databaseEntry = await lstat(databasePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    databaseEntry = await lstat(databasePath);
  }
  if (databaseEntry.isSymbolicLink() || !databaseEntry.isFile()) {
    throw new HarnessWorkspaceError(`The session SQLite path must be a real file: ${databasePath}.`);
  }
  await chmod(databasePath, 0o600);
  return { databasePath, databaseEntry };
};

export const toRunReference = (row: RunRow): SessionRunReference => ({
  turnId: row.turn_id,
  ...(row.source_turn_id ? { sourceTurnId: row.source_turn_id } : {}),
  sequence: row.ordinal,
  runId: row.run_id,
  provider: row.provider,
  model: row.model,
  ...(row.role ? { role: row.role } : {}),
  status: row.status,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  ...(row.completed_at === null ? {} : { completedAt: row.completed_at })
});

export const metadataSize = (input: {
  title?: string | null;
  runId?: string;
  provider?: string;
  model?: string;
  role?: string | null;
}) => Object.values(input).reduce<number>((total, value) =>
  total + (typeof value === "string" ? byteLength(value) : 0), 0);

export const isTerminal = (status: SessionRunStatus) => TERMINAL_STATUSES.has(status);
