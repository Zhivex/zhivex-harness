import { canonicalChunks, segmentedChunks, readBackupTransport } from "./state-backup-stream.js";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, link, open, unlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { AgentRunState } from "@zhivex-ai/agents";
import { createSqliteAgentRunStore } from "@zhivex-ai/agents/ops";
import type { HarnessConfig } from "../../kernel/src/config-types.js";
import { HarnessStateConflictError, HarnessWorkspaceError } from "../../kernel/src/errors.js";
import { HARNESS_OPERATIONS_SCHEMA_VERSION, sqliteAdapter } from "./operations.js";
import { HARNESS_SESSION_SCHEMA_VERSION } from "./sessions.js";
import { SqliteDatabase } from "../../sqlite/src/sqlite-database.js";
import { projectMemoryRecordKey } from "./project-memory.js";
import type { SqliteAccessLease } from "../../sqlite/src/sqlite-access.js";
import { validateRecordedWorkspace } from "./recorded-workspace.js";
import { assertTaskBudgetBackupLinks } from "../../kernel/src/records/task-budget-record.js";
import { BUDGET_LEDGER_NAMESPACE, budgetLedgerNamespace } from "../../kernel/src/budget-ledger-scope.js";
import {
  HARNESS_STATE_BACKUP_SCHEMA_VERSION,
  HARNESS_STATE_BACKUP_MAX_BYTES,
  terminalSessionStatuses,
  journalEntrySchema,
  memoryKeysForRuns,
  type CheckpointRow,
  stateBackupPayloadSchema,
  stateBackupBundleSchema,
  type HarnessStateBackupBundle,
  type HarnessStateBackupPayload,
  checksumPayload
} from "./backup-schema.js";
import {
  stableKey,
  scopeValue,
  scopePrefix,
  stateMatchesScope,
  coordinatorIds,
  validateBudgetLedger,
  bindingForConfig,
  parseJsonRecord,
  prepareDatabase,
  locateExistingDatabase,
  type RunRow,
  type JournalRow,
  type IdempotencyRow,
  type ParentRow,
  type LeaseRow,
  type MemoryRow,
  type SessionRow,
  type SessionRunRow,
  assertTerminalState,
  validatedRunState
} from "./backup-storage.js";
import { validateStateBackupBundle } from "./backup-validation.js";

export const readPayload = async (config: HarnessConfig, recordedWorkspace?: string, accessLease?: SqliteAccessLease): Promise<HarnessStateBackupPayload> => {
  const databasePath = recordedWorkspace ? await locateExistingDatabase(config) : await prepareDatabase(config);
  if (!databasePath) throw new HarnessStateConflictError("Archived state database is missing.");
  const binding = recordedWorkspace ? {workspaceKey: stableKey("workspace", recordedWorkspace), scopeKey: stableKey("scope", scopeValue(config)), scopePrefix: scopePrefix(config)} : await bindingForConfig(config);
  const database = new SqliteDatabase(databasePath, { create: false, strict: true, ...(recordedWorkspace ? {readonly: true} : {}), ...(accessLease ? {accessLease} : {}) });
  let transactionStarted = false;
  try {
    database.exec("PRAGMA busy_timeout = 5000");
    database.exec("PRAGMA foreign_keys = ON");
    database.exec(recordedWorkspace ? "BEGIN" : "BEGIN IMMEDIATE");
    transactionStarted = true;
    if (recordedWorkspace && database.query<{version: number}>("SELECT version FROM zhivex_cli_session_schema WHERE singleton=1").get()?.version !== HARNESS_SESSION_SCHEMA_VERSION) throw new HarnessStateConflictError("Archived session schema is incompatible.");
    const allRunRows = database.query<RunRow, []>(
      "SELECT run_id, state_json, updated_at_ms FROM zhivex_agent_runs ORDER BY run_id"
    ).all();
    let historyReader: ReturnType<typeof createSqliteAgentRunStore> | undefined;
    const runRows = allRunRows.flatMap((row) => {
      const record = parseJsonRecord(row.state_json, `Run ${row.run_id}`);
      // Export a self-contained legacy-compatible state, never dangling history
      // pointers. The source transaction gives history and checkpoint one snapshot.
      const hydrated = record.checkpointHistory
        ? (historyReader ??= createSqliteAgentRunStore({ db: sqliteAdapter(database), history: "incremental" }))
          .load(String(record.runId), record.scope as AgentRunState["scope"])
        : record;
      if (hydrated instanceof Promise || !hydrated) throw new HarnessStateConflictError("Cannot hydrate state backup history.");
      const state = validatedRunState(hydrated as unknown as Record<string, unknown>, `Run ${row.run_id}`);
      return stateMatchesScope(config, state) ? [{ row, state }] : [];
    });
    const runs = runRows.map(({ row, state }) => {
      assertTerminalState(state, `Run ${row.run_id}`);
      return { key: row.run_id, state, updatedAt: row.updated_at_ms };
    });
    assertTaskBudgetBackupLinks(runs.map(run => run.state));
    const identities = coordinatorIds(runs);
    const budgetLedgers = allRunRows.flatMap((row) => {
      const state = parseJsonRecord(row.state_json, `Run ${row.run_id}`);
      const metadata = state.metadata as Record<string, unknown> | undefined;
      if (typeof metadata?.budgetIdentity !== "string" || !identities.has(metadata.budgetIdentity)) {
        const scope = state.scope as Record<string, unknown> | undefined;
        const sameTenant = scope?.tenantId === config.scope.tenantId &&
          (scope?.userId ?? undefined) === (config.scope.userId ?? undefined);
        const boundNamespace = config.scope.namespace ? budgetLedgerNamespace(config.scope.namespace) : undefined;
        if (sameTenant && (scope?.namespace === BUDGET_LEDGER_NAMESPACE || scope?.namespace === boundNamespace)) {
          throw new HarnessStateConflictError("An unlinked shared budget ledger cannot be safely assigned to this backup scope; retain the original database.");
        }
        return [];
      }
      const record = { key: row.run_id, state, updatedAt: row.updated_at_ms };
      validateBudgetLedger(config, record, identities);
      return [record];
    });
    if (new Set(budgetLedgers.map((run) => (run.state.metadata as Record<string, unknown>).budgetIdentity)).size !== identities.size || budgetLedgers.length !== identities.size) {
      throw new HarnessStateConflictError("An exported run has a missing or duplicate shared budget ledger.");
    }
    const runKeys = new Set([...runs, ...budgetLedgers].map((run) => run.key));
    const activeLeases = database.query<LeaseRow, []>(
      "SELECT run_key, expires_at_ms FROM zhivex_agent_runs_leases"
    ).all().filter((row) => runKeys.has(row.run_key) && row.expires_at_ms > Date.now()).length;
    if (activeLeases > 0) {
      throw new HarnessStateConflictError("State export refuses to capture active run leases.", { retryable: true });
    }
    const journal = database.query<JournalRow, []>(
      "SELECT run_key, tool_call_id, entry_json, revision, updated_at_ms FROM zhivex_agent_runs_tool_journal ORDER BY run_key, tool_call_id"
    ).all().filter((row) => runKeys.has(row.run_key)).map((row) => {
      let entry: z.infer<typeof journalEntrySchema>;
      try {
        entry = journalEntrySchema.parse(parseJsonRecord(row.entry_json, `Tool journal ${row.tool_call_id}`));
      } catch (error) {
        throw new HarnessStateConflictError(`Tool journal ${row.tool_call_id} is invalid.`, { cause: error });
      }
      if (!stateMatchesScope(config, entry)) {
        throw new HarnessStateConflictError(
          `Tool journal ${row.tool_call_id} is bound to another durable scope.`
        );
      }
      return {
        runKey: row.run_key,
        toolCallId: row.tool_call_id,
        entry,
        revision: row.revision,
        updatedAt: row.updated_at_ms
      };
    });
    const idempotency = database.query<IdempotencyRow, []>(
      "SELECT idempotency_key, run_id, updated_at_ms FROM zhivex_agent_runs_idempotency ORDER BY idempotency_key"
    ).all().filter((row) => runKeys.has(row.run_id)).map((row) => ({
      key: row.idempotency_key, runKey: row.run_id, updatedAt: row.updated_at_ms
    }));
    const parents = database.query<ParentRow, []>(
      "SELECT run_id, parent_run_id, updated_at_ms FROM zhivex_agent_runs_parents ORDER BY run_id"
    ).all().filter((row) => runKeys.has(row.run_id) && runKeys.has(row.parent_run_id)).map((row) => ({
      runKey: row.run_id, parentRunKey: row.parent_run_id, updatedAt: row.updated_at_ms
    }));
    const memoryKeys = memoryKeysForRuns(config, runs);
    memoryKeys.add(projectMemoryRecordKey(binding));
    const memory = database.query<MemoryRow, []>(
      "SELECT memory_key, messages_json, updated_at_ms FROM zhivex_agent_memory ORDER BY memory_key"
    ).all().filter((row) => memoryKeys.has(row.memory_key)).map((row) => {
      const value: unknown = JSON.parse(row.messages_json);
      if (row.memory_key.startsWith("agent-memory:v2:")) {
        const envelope = z.strictObject({ schemaVersion: z.literal(1), memoryKey: z.literal(row.memory_key), messages: z.array(z.unknown()) }).parse(value);
        return { key: row.memory_key, messages: envelope.messages, updatedAt: row.updated_at_ms };
      }
      return { key: row.memory_key, messages: z.array(z.unknown()).parse(value), updatedAt: row.updated_at_ms };
    });
    const sessionRows = database.query<SessionRow, []>(
      "SELECT * FROM zhivex_cli_sessions ORDER BY session_id"
    ).all().filter((row) => row.workspace_key === binding.workspaceKey && row.scope_key === binding.scopeKey);
    const selectedSessionIds = new Set(sessionRows.map((row) => row.session_id));
    const sessionRunRows = database.query<SessionRunRow, []>(
      "SELECT * FROM zhivex_cli_session_runs ORDER BY session_id, ordinal"
    ).all().filter((row) => selectedSessionIds.has(row.session_id));
    for (const row of sessionRunRows) {
      if (!terminalSessionStatuses.has(row.status) || !runs.some((run) => run.state.runId === row.run_id)) {
        throw new HarnessStateConflictError(`Session run ${row.run_id} is active or has no terminal run state.`);
      }
    }
    const sessions = sessionRows.map((row) => ({
      sessionId: row.session_id, workspaceKey: row.workspace_key, scopeKey: row.scope_key,
      title: row.title, parentSessionId: row.parent_session_id, forkedFromTurnId: row.forked_from_turn_id,
      revision: row.revision, activitySequence: row.activity_seq, createdAt: row.created_at,
      updatedAt: row.updated_at, archivedAt: row.archived_at, deletedAt: row.deleted_at,
      metadataBytes: row.metadata_bytes
    }));
    const sessionRuns = sessionRunRows.map((row) => ({
      turnId: row.turn_id, sourceTurnId: row.source_turn_id, sessionId: row.session_id,
      ordinal: row.ordinal, runId: row.run_id, provider: row.provider, model: row.model,
      role: row.role, status: row.status, createdAt: row.created_at, updatedAt: row.updated_at,
      completedAt: row.completed_at, metadataBytes: row.metadata_bytes
    }));
    const hasCheckpoints = database.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='zhivex_workspace_checkpoints'").get();
    const workspaceCheckpoints = hasCheckpoints ? database.query<CheckpointRow>("SELECT * FROM zhivex_workspace_checkpoints WHERE workspace_key=? AND scope_key=? ORDER BY id")
      .all(binding.workspaceKey, binding.scopeKey).map((row) => ({ id: row.id, workspaceKey: row.workspace_key,
        scopeKey: row.scope_key, kind: row.kind, body: JSON.parse(row.body) as unknown })) : [];
    const payload = stateBackupPayloadSchema.parse({
      schemaVersion: HARNESS_STATE_BACKUP_SCHEMA_VERSION,
      kind: "state-backup",
      createdAt: new Date().toISOString(),
      binding,
      schemas: { operations: HARNESS_OPERATIONS_SCHEMA_VERSION, sessions: HARNESS_SESSION_SCHEMA_VERSION },
      records: { runs, toolJournal: journal, idempotency, parents, memory, sessions, sessionRuns, ...(workspaceCheckpoints.length ? { workspaceCheckpoints } : {}), ...(budgetLedgers.length ? { budgetLedgers } : {}) }
    });
    for (const record of payload.records.workspaceCheckpoints ?? []) {
      if (record.kind === "restore" && record.body.stage !== "completed") {
        throw new HarnessStateConflictError("State backup refuses an unfinished workspace restore operation.");
      }
    }
    database.exec("COMMIT");
    transactionStarted = false;
    return payload;
  } catch (error) {
    if (transactionStarted) database.exec("ROLLBACK");
    throw error;
  } finally {
    database.close(false);
  }
};

export const createHarnessStateBackup = async (config: HarnessConfig): Promise<HarnessStateBackupBundle> => {
  const payload = await readPayload(config);
  return stateBackupBundleSchema.parse({ ...payload, checksum: checksumPayload(payload) });
};

/** Internal desktop archive reader: preserve the recorded workspace/scope binding
 * when its checkout has been removed. Reads existing SQLite only; no migration,
 * workspace creation, import or rebinding. Not exported by the public entrypoint.
 */
export const createArchivedHarnessStateBackup = async (config: HarnessConfig, options: {accessLease?: SqliteAccessLease} = {}): Promise<HarnessStateBackupBundle> => {
  const workspace = await validateRecordedWorkspace(config.workspace, true);
  const payload = await readPayload(config, workspace, options.accessLease);
  return stateBackupBundleSchema.parse({...payload, checksum: checksumPayload(payload)});
};

const writePrivateBackup = async (target: string, contents: Iterable<string>) => {
  const requested = path.resolve(target);
  const parent = path.dirname(requested);
  let parentHandle;
  try {
    parentHandle = await open(parent, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    if (!(await parentHandle.stat()).isDirectory()) {
      throw new Error("Backup parent is not a directory.");
    }
  } catch (error) {
    await parentHandle?.close();
    throw new HarnessWorkspaceError(`Backup parent must be a real non-symlink directory: ${parent}.`, {
      cause: error
    });
  }
  const staged = path.join(parent, `.zhivex-state-backup-${randomUUID()}.tmp`);
  let handle;
  let published = false;
  let stagedExists = false;
  try {
    handle = await open(
      staged,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600
    );
    stagedExists = true;
    let pending: string[] = [];
    let pendingBytes = 0;
    for (const chunk of contents) {
      pending.push(chunk);
      pendingBytes += Buffer.byteLength(chunk);
      if (pendingBytes >= 64 * 1024) {
        await handle.writeFile(pending.join(""), "utf8");
        pending = []; pendingBytes = 0;
      }
    }
    if (pending.length) await handle.writeFile(pending.join(""), "utf8");
    await handle.sync();
    await chmod(staged, 0o600);
    await handle.close();
    handle = undefined;
    // A hard link publishes the fully synced inode atomically and, unlike
    // rename(), fails instead of replacing an existing backup target.
    await link(staged, requested);
    published = true;
    await unlink(staged);
    stagedExists = false;
    await parentHandle.sync();
  } catch (error) {
    if (published) await unlink(requested).catch(() => undefined);
    throw error;
  } finally {
    await handle?.close();
    if (stagedExists) await unlink(staged).catch(() => undefined);
    await parentHandle.close();
  }
};

export const exportHarnessStateBackup = async (config: HarnessConfig, target: string) => {
  const bundle = await createHarnessStateBackup(config);
  let bytes = 0;
  for (const chunk of canonicalChunks(bundle)) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > HARNESS_STATE_BACKUP_MAX_BYTES) break;
  }
  await writePrivateBackup(target, bytes > HARNESS_STATE_BACKUP_MAX_BYTES
    ? segmentedChunks(bundle) : canonicalChunks(bundle));
  return {
    schemaVersion: HARNESS_STATE_BACKUP_SCHEMA_VERSION,
    kind: "state-export" as const,
    path: path.resolve(target),
    checksum: bundle.checksum,
    counts: Object.fromEntries(Object.entries(bundle.records).map(([name, rows]) => [name, rows?.length ?? 0]))
  };
};

export const readHarnessStateBackup = async (source: string): Promise<HarnessStateBackupBundle> => {
  let input: unknown;
  try {
    input = await readBackupTransport(path.resolve(source), HARNESS_STATE_BACKUP_MAX_BYTES);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new HarnessStateConflictError("Harness state backup is not valid JSON.", { cause: error });
    }
    throw error;
  }
  return validateStateBackupBundle(input);
};
