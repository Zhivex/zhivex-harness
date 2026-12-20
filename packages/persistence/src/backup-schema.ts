import { canonicalChunks } from "./state-backup-stream.js";
import { workspaceCheckpointSchema, workspaceRestoreOperationSchema } from "./workspace-checkpoints.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { HarnessConfig } from "../../kernel/src/config-types.js";
import { HARNESS_OPERATIONS_SCHEMA_VERSION } from "./operations.js";
import { HARNESS_SESSION_SCHEMA_VERSION } from "./sessions.js";
import { sdkCanonicalKey, sdkLegacyKey } from "./sdk-store-identity.js";

export const HARNESS_STATE_BACKUP_SCHEMA_VERSION = 1 as const;
export const HARNESS_STATE_BACKUP_MAX_BYTES = 64 * 1024 * 1024;

export const terminalRunStatuses = new Set(["completed", "failed", "cancelled", "timed_out"]);
export const terminalSessionStatuses = new Set(["completed", "failed", "cancelled", "timed_out"]);
const digestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const bindingKeySchema = z.string().regex(/^[a-f0-9]{64}$/);
export const jsonRecordSchema = z.record(z.string(), z.unknown());
const durableScopeSchema = z.object({
  tenantId: z.string().min(1),
  userId: z.string().min(1).optional(),
  namespace: z.string().min(1).optional()
}).strict();
export const journalEntrySchema = z.object({
  runId: z.string().min(1),
  scope: durableScopeSchema,
  toolCallId: z.string().min(1),
  toolName: z.string().min(1),
  status: z.enum(["pending", "running", "completed", "failed"]),
  idempotencyKey: z.string().min(1),
  revision: z.number().int().nonnegative(),
  input: z.json().optional(),
  output: z.json().optional(),
  error: z.object({ message: z.string() }).strict().optional(),
  startedAt: z.number().nonnegative().optional(),
  completedAt: z.number().nonnegative().optional(),
  updatedAt: z.number().nonnegative()
}).passthrough();

export const runRecordSchema = z.object({
  key: z.string().min(1).max(1_024),
  state: jsonRecordSchema,
  updatedAt: z.number().int().nonnegative()
}).strict();
const journalRecordSchema = z.object({
  runKey: z.string().min(1).max(1_024),
  toolCallId: z.string().min(1).max(1_024),
  entry: journalEntrySchema,
  revision: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative()
}).strict();
const idempotencyRecordSchema = z.object({
  key: z.string().min(1).max(1_024),
  runKey: z.string().min(1).max(1_024),
  updatedAt: z.number().int().nonnegative()
}).strict();
const parentRecordSchema = z.object({
  runKey: z.string().min(1).max(1_024),
  parentRunKey: z.string().min(1).max(1_024),
  updatedAt: z.number().int().nonnegative()
}).strict();
const memoryRecordSchema = z.object({
  key: z.string().min(1).max(1_024),
  messages: z.array(z.unknown()),
  updatedAt: z.number().int().nonnegative()
}).strict();

export const serializedMemory = (entry: z.infer<typeof memoryRecordSchema>) => JSON.stringify(entry.key.startsWith("agent-memory:v2:")
  ? { schemaVersion: 1, memoryKey: entry.key, messages: entry.messages } : entry.messages);

export const memoryKeysForRuns = (config: HarnessConfig, runs: readonly { state: { runId?: unknown; agentId?: unknown } }[]) =>
  new Set(runs.flatMap(({ state }) => [...new Set([state.runId, state.agentId].filter((id): id is string => typeof id === "string"))]
    .flatMap(id => [sdkLegacyKey(config.scope, id), sdkCanonicalKey("agent-memory", config.scope, id)])));
const sessionRecordSchema = z.object({
  sessionId: z.string().min(1).max(260),
  workspaceKey: bindingKeySchema,
  scopeKey: bindingKeySchema,
  title: z.string().nullable(),
  parentSessionId: z.string().nullable(),
  forkedFromTurnId: z.string().nullable(),
  revision: z.number().int().nonnegative(),
  activitySequence: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  archivedAt: z.number().int().nonnegative().nullable(),
  deletedAt: z.number().int().nonnegative().nullable(),
  metadataBytes: z.number().int().nonnegative()
}).strict();
const sessionRunRecordSchema = z.object({
  turnId: z.string().min(1).max(260),
  sourceTurnId: z.string().nullable(),
  sessionId: z.string().min(1).max(260),
  ordinal: z.number().int().nonnegative(),
  runId: z.string().min(1).max(260),
  provider: z.string().min(1).max(260),
  model: z.string().min(1).max(260),
  role: z.string().nullable(),
  status: z.string().min(1),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  completedAt: z.number().int().nonnegative().nullable(),
  metadataBytes: z.number().int().nonnegative()
}).strict();

const checkpointRecordSchema = z.discriminatedUnion("kind", [
  z.object({ id: z.string().uuid(), workspaceKey: bindingKeySchema, scopeKey: bindingKeySchema,
    kind: z.literal("checkpoint"), body: workspaceCheckpointSchema }).strict(),
  z.object({ id: z.string().uuid(), workspaceKey: bindingKeySchema, scopeKey: bindingKeySchema,
    kind: z.literal("restore"), body: workspaceRestoreOperationSchema }).strict()
]);
export interface CheckpointRow { id: string; workspace_key: string; scope_key: string; kind: string; body: string }
export const checkpointTableSql = "CREATE TABLE IF NOT EXISTS zhivex_workspace_checkpoints (id TEXT PRIMARY KEY, workspace_key TEXT NOT NULL, scope_key TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL)";

export const stateBackupPayloadSchema = z.object({
  schemaVersion: z.literal(HARNESS_STATE_BACKUP_SCHEMA_VERSION),
  kind: z.literal("state-backup"),
  createdAt: z.iso.datetime({ precision: 3 }),
  binding: z.object({
    workspaceKey: bindingKeySchema,
    scopeKey: bindingKeySchema,
    scopePrefix: z.string().min(1).max(1_024)
  }).strict(),
  schemas: z.object({
    operations: z.literal(HARNESS_OPERATIONS_SCHEMA_VERSION),
    sessions: z.literal(HARNESS_SESSION_SCHEMA_VERSION)
  }).strict(),
  records: z.object({
    runs: z.array(runRecordSchema),
    toolJournal: z.array(journalRecordSchema),
    idempotency: z.array(idempotencyRecordSchema),
    parents: z.array(parentRecordSchema),
    memory: z.array(memoryRecordSchema),
    sessions: z.array(sessionRecordSchema),
    sessionRuns: z.array(sessionRunRecordSchema),
    workspaceCheckpoints: z.array(checkpointRecordSchema).max(100).optional(),
    budgetLedgers: z.array(runRecordSchema).optional()
  }).strict()
}).strict();

export const stateBackupBundleSchema = stateBackupPayloadSchema.extend({ checksum: digestSchema }).strict();
export type HarnessStateBackupBundle = z.infer<typeof stateBackupBundleSchema>;
export type HarnessStateBackupPayload = z.infer<typeof stateBackupPayloadSchema>;

export interface HarnessStateImportOptions {
  dryRun?: boolean;
  /** Test-only deterministic failure injection used to certify rollback. */
  failAfterWrites?: number;
}

export const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
    .join(",")}}`;
};

export const checksumPayload = (payload: HarnessStateBackupPayload) => {
  const hash = createHash("sha256");
  for (const chunk of canonicalChunks(payload)) hash.update(chunk);
  return `sha256:${hash.digest("hex")}`;
};
