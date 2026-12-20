import type { HarnessConfig } from "../../kernel/src/config-types.js";
import { HarnessStateConflictError } from "../../kernel/src/errors.js";
import { SqliteDatabase } from "../../sqlite/src/sqlite-database.js";
import { projectMemoryRecordKey } from "./project-memory.js";
import {
  HARNESS_STATE_BACKUP_SCHEMA_VERSION,
  serializedMemory,
  memoryKeysForRuns,
  type CheckpointRow,
  checkpointTableSql,
  type HarnessStateBackupBundle,
  type HarnessStateImportOptions,
  canonicalJson
} from "./backup-schema.js";
import {
  stateMatchesScope,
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
  type SessionRunRow
} from "./backup-storage.js";
import { readPayload, readHarnessStateBackup } from "./backup-export.js";
import { validateStateBackupBundle, validateBundleBinding } from "./backup-validation.js";

export {
  HARNESS_STATE_BACKUP_SCHEMA_VERSION,
  HARNESS_STATE_BACKUP_MAX_BYTES,
  stateBackupBundleSchema,
  type HarnessStateBackupBundle,
  type HarnessStateImportOptions
} from "./backup-schema.js";
export {
  createHarnessStateBackup,
  createArchivedHarnessStateBackup,
  exportHarnessStateBackup,
  readHarnessStateBackup
} from "./backup-export.js";

const rowJson = (value: unknown) => canonicalJson(value);

const setEquals = (left: ReadonlySet<string>, right: ReadonlySet<string>) =>
  left.size === right.size && [...left].every((value) => right.has(value));

export const importHarnessStateBackup = async (
  config: HarnessConfig,
  bundle: HarnessStateBackupBundle,
  options: HarnessStateImportOptions = {}
) => {
  bundle = validateStateBackupBundle(bundle);
  await validateBundleBinding(config, bundle);
  const databasePath = options.dryRun
    ? await locateExistingDatabase(config)
    : await prepareDatabase(config);
  if (!databasePath) {
    return {
      schemaVersion: HARNESS_STATE_BACKUP_SCHEMA_VERSION,
      kind: "state-import" as const,
      dryRun: true,
      checksum: bundle.checksum,
      inserted: {},
      identical: 0
    };
  }
  const database = new SqliteDatabase(databasePath, {
    create: false,
    strict: true,
    ...(options.dryRun ? { readonly: true } : {})
  });
  database.exec("PRAGMA busy_timeout = 5000");
  database.exec("PRAGMA foreign_keys = ON");
  database.exec(options.dryRun ? "BEGIN" : "BEGIN IMMEDIATE");
  const availableTables = new Set(database.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'table'"
  ).all().map((row) => row.name));
  let writes = 0;
  let identical = 0;
  const inserted: Record<string, number> = {};
  const checkFailure = () => {
    if (options.failAfterWrites !== undefined && writes >= options.failAfterWrites) {
      throw new Error("Injected state import failure.");
    }
  };
  const insertOrCompare = (
    table: string,
    keyWhere: string,
    keyBindings: readonly unknown[],
    selectColumns: string,
    expected: readonly unknown[],
    insertSql: string,
    insertBindings: readonly unknown[]
  ) => {
    if (!availableTables.has(table)) {
      if (options.dryRun) return;
      throw new HarnessStateConflictError(`Required state table ${table} is unavailable.`);
    }
    const existing = database.query<Record<string, unknown>>(
      `SELECT ${selectColumns} FROM ${table} WHERE ${keyWhere}`
    ).get(...keyBindings as never[]);
    if (existing) {
      const actual = Object.values(existing).map((value) => typeof value === "string" && (value.startsWith("{") || value.startsWith("["))
        ? rowJson(JSON.parse(value))
        : value);
      const normalizedExpected = expected.map((value) => typeof value === "string" && (value.startsWith("{") || value.startsWith("["))
        ? rowJson(JSON.parse(value))
        : value);
      if (rowJson(actual) !== rowJson(normalizedExpected)) {
        throw new HarnessStateConflictError(`Conflicting state already exists in ${table}.`);
      }
      identical += 1;
      return;
    }
    if (options.dryRun) return;
    checkFailure();
    database.query(insertSql).run(...insertBindings as never[]);
    writes += 1;
    inserted[table] = (inserted[table] ?? 0) + 1;
  };

  try {
    const expectedKeys = {
      runs: new Set([...bundle.records.runs, ...(bundle.records.budgetLedgers ?? [])].map((row) => row.key)),
      toolJournal: new Set(bundle.records.toolJournal.map((row) => `${row.runKey}\u0000${row.toolCallId}`)),
      idempotency: new Set(bundle.records.idempotency.map((row) => row.key)),
      parents: new Set(bundle.records.parents.map((row) => row.runKey)),
      memory: new Set(bundle.records.memory.map((row) => row.key)),
      sessions: new Set(bundle.records.sessions.map((row) => row.sessionId)),
      sessionRuns: new Set(bundle.records.sessionRuns.map((row) => row.turnId)),
      workspaceCheckpoints: new Set((bundle.records.workspaceCheckpoints ?? []).map((row) => row.id))
    };
    const expectedBudgetKeys = new Set((bundle.records.budgetLedgers ?? []).map((row) => row.key));
    const destinationRunRows = availableTables.has("zhivex_agent_runs")
      ? database.query<RunRow, []>(
          "SELECT run_id, state_json, updated_at_ms FROM zhivex_agent_runs ORDER BY run_id"
        ).all().filter((row) => expectedBudgetKeys.has(row.run_id) || stateMatchesScope(config, parseJsonRecord(row.state_json, `Run ${row.run_id}`)))
      : [];
    const destinationRunKeys = new Set(destinationRunRows.map((row) => row.run_id));
    const destinationSessionRows = availableTables.has("zhivex_cli_sessions")
      ? database.query<SessionRow, []>("SELECT * FROM zhivex_cli_sessions ORDER BY session_id")
          .all().filter((row) => row.workspace_key === bundle.binding.workspaceKey && row.scope_key === bundle.binding.scopeKey)
      : [];
    const destinationSessionIds = new Set(destinationSessionRows.map((row) => row.session_id));
    const destinationKeys = {
      workspaceCheckpoints: new Set(availableTables.has("zhivex_workspace_checkpoints")
        ? database.query<CheckpointRow>("SELECT * FROM zhivex_workspace_checkpoints WHERE workspace_key=? AND scope_key=?")
          .all(bundle.binding.workspaceKey, bundle.binding.scopeKey).map((row) => row.id) : []),
      runs: destinationRunKeys,
      toolJournal: new Set(availableTables.has("zhivex_agent_runs_tool_journal")
        ? database.query<JournalRow, []>(
            "SELECT run_key, tool_call_id, entry_json, revision, updated_at_ms FROM zhivex_agent_runs_tool_journal"
          ).all().filter((row) => destinationRunKeys.has(row.run_key))
            .map((row) => `${row.run_key}\u0000${row.tool_call_id}`)
        : []),
      idempotency: new Set(availableTables.has("zhivex_agent_runs_idempotency")
        ? database.query<IdempotencyRow, []>(
            "SELECT idempotency_key, run_id, updated_at_ms FROM zhivex_agent_runs_idempotency"
          ).all().filter((row) => destinationRunKeys.has(row.run_id)).map((row) => row.idempotency_key)
        : []),
      parents: new Set(availableTables.has("zhivex_agent_runs_parents")
        ? database.query<ParentRow, []>(
            "SELECT run_id, parent_run_id, updated_at_ms FROM zhivex_agent_runs_parents"
          ).all().filter((row) => destinationRunKeys.has(row.run_id)).map((row) => row.run_id)
        : []),
      memory: new Set(availableTables.has("zhivex_agent_memory")
        ? database.query<MemoryRow, []>(
            "SELECT memory_key, messages_json, updated_at_ms FROM zhivex_agent_memory"
          ).all().filter((row) => row.memory_key === projectMemoryRecordKey(bundle.binding) || destinationRunRows.some((run) => {
            const state = JSON.parse(run.state_json) as Record<string, unknown>;
            return memoryKeysForRuns(config, [{ state }]).has(row.memory_key);
          })).map((row) => row.memory_key)
        : []),
      sessions: destinationSessionIds,
      sessionRuns: new Set(availableTables.has("zhivex_cli_session_runs")
        ? database.query<SessionRunRow, []>(
            "SELECT * FROM zhivex_cli_session_runs ORDER BY session_id, ordinal"
          ).all().filter((row) => destinationSessionIds.has(row.session_id)).map((row) => row.turn_id)
        : [])
    };
    if (availableTables.has("zhivex_agent_runs_leases")) {
      const activeLease = database.query<LeaseRow, []>(
        "SELECT run_key, expires_at_ms FROM zhivex_agent_runs_leases"
      ).all().some((row) => (
        destinationRunKeys.has(row.run_key) || expectedKeys.runs.has(row.run_key)
      ) && row.expires_at_ms > Date.now());
      if (activeLease) {
        throw new HarnessStateConflictError("State import refuses a destination with active run leases.", {
          retryable: true
        });
      }
    }
    const destinationHasState = Object.values(destinationKeys).some((keys) => keys.size > 0);
    if (destinationHasState && Object.keys(expectedKeys).some((name) =>
      !setEquals(
        destinationKeys[name as keyof typeof destinationKeys],
        expectedKeys[name as keyof typeof expectedKeys]
      ))) {
      throw new HarnessStateConflictError(
        "State import requires an empty destination or an exactly identical prior import."
      );
    }
    for (const run of [...bundle.records.runs, ...(bundle.records.budgetLedgers ?? [])]) {
      const metadata = run.state.metadata as Record<string, unknown> | undefined;
      const draftOwner = metadata?.zhivexTaskDraftV1 !== undefined ? metadata.taskDraftOwnerId : undefined;
      if (metadata?.zhivexTaskDraftV1 !== undefined && (typeof draftOwner !== 'string' || !draftOwner))
        throw new HarnessStateConflictError('TASK_DRAFT_IMPORT_OWNER_REQUIRED');
      // The import owns this BEGIN IMMEDIATE transaction, has rejected active
      // destination leases above, and restores immutable draft bytes. Its
      // transient application lease satisfies the draft INSERT fence only;
      // it grants no model invocation or monetary authority.
      const importingDraft = !options.dryRun && typeof draftOwner === 'string' && !database.query<{ run_id: string }>(
        'SELECT run_id FROM zhivex_agent_runs WHERE run_id = ?').get(run.key);
      if (importingDraft) database.query(`INSERT INTO zhivex_agent_runs_leases (run_key, run_id, owner_id, expires_at_ms)
        VALUES (?, ?, ?, ?) ON CONFLICT(run_key) DO UPDATE SET owner_id=excluded.owner_id, expires_at_ms=excluded.expires_at_ms`)
        .run(run.key, run.state.runId, draftOwner, Date.now() + 30_000);
      try {
        insertOrCompare("zhivex_agent_runs", "run_id = ?", [run.key], "state_json, updated_at_ms",
          [JSON.stringify(run.state), run.updatedAt],
          "INSERT INTO zhivex_agent_runs (run_id, state_json, updated_at_ms) VALUES (?, ?, ?)",
          [run.key, JSON.stringify(run.state), run.updatedAt]);
      } finally {
        if (importingDraft) database.query('DELETE FROM zhivex_agent_runs_leases WHERE run_key = ? AND owner_id = ?')
          .run(run.key, draftOwner);
      }
    }
    for (const entry of bundle.records.idempotency) insertOrCompare(
      "zhivex_agent_runs_idempotency", "idempotency_key = ?", [entry.key], "run_id, updated_at_ms",
      [entry.runKey, entry.updatedAt],
      "INSERT INTO zhivex_agent_runs_idempotency (idempotency_key, run_id, updated_at_ms) VALUES (?, ?, ?)",
      [entry.key, entry.runKey, entry.updatedAt]
    );
    for (const entry of bundle.records.parents) insertOrCompare(
      "zhivex_agent_runs_parents", "run_id = ?", [entry.runKey], "parent_run_id, updated_at_ms",
      [entry.parentRunKey, entry.updatedAt],
      "INSERT INTO zhivex_agent_runs_parents (run_id, parent_run_id, updated_at_ms) VALUES (?, ?, ?)",
      [entry.runKey, entry.parentRunKey, entry.updatedAt]
    );
    for (const entry of bundle.records.toolJournal) insertOrCompare(
      "zhivex_agent_runs_tool_journal", "run_key = ? AND tool_call_id = ?", [entry.runKey, entry.toolCallId],
      "entry_json, revision, updated_at_ms", [JSON.stringify(entry.entry), entry.revision, entry.updatedAt],
      "INSERT INTO zhivex_agent_runs_tool_journal (run_key, tool_call_id, entry_json, revision, updated_at_ms) VALUES (?, ?, ?, ?, ?)",
      [entry.runKey, entry.toolCallId, JSON.stringify(entry.entry), entry.revision, entry.updatedAt]
    );
    for (const entry of bundle.records.memory) insertOrCompare(
      "zhivex_agent_memory", "memory_key = ?", [entry.key], "messages_json, updated_at_ms",
      [serializedMemory(entry), entry.updatedAt],
      "INSERT INTO zhivex_agent_memory (memory_key, messages_json, updated_at_ms) VALUES (?, ?, ?)",
      [entry.key, serializedMemory(entry), entry.updatedAt]
    );
    for (const session of bundle.records.sessions) insertOrCompare(
      "zhivex_cli_sessions", "session_id = ?", [session.sessionId],
      "workspace_key, scope_key, title, parent_session_id, forked_from_turn_id, revision, activity_seq, created_at, updated_at, archived_at, deleted_at, metadata_bytes",
      [session.workspaceKey, session.scopeKey, session.title, session.parentSessionId, session.forkedFromTurnId,
        session.revision, session.activitySequence, session.createdAt, session.updatedAt, session.archivedAt,
        session.deletedAt, session.metadataBytes],
      "INSERT INTO zhivex_cli_sessions (session_id, workspace_key, scope_key, title, parent_session_id, forked_from_turn_id, revision, activity_seq, created_at, updated_at, archived_at, deleted_at, metadata_bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [session.sessionId, session.workspaceKey, session.scopeKey, session.title, session.parentSessionId,
        session.forkedFromTurnId, session.revision, session.activitySequence, session.createdAt, session.updatedAt,
        session.archivedAt, session.deletedAt, session.metadataBytes]
    );
    for (const run of bundle.records.sessionRuns) insertOrCompare(
      "zhivex_cli_session_runs", "turn_id = ?", [run.turnId],
      "source_turn_id, session_id, ordinal, run_id, provider, model, role, status, created_at, updated_at, completed_at, metadata_bytes",
      [run.sourceTurnId, run.sessionId, run.ordinal, run.runId, run.provider, run.model, run.role, run.status,
        run.createdAt, run.updatedAt, run.completedAt, run.metadataBytes],
      "INSERT INTO zhivex_cli_session_runs (turn_id, source_turn_id, session_id, ordinal, run_id, provider, model, role, status, created_at, updated_at, completed_at, metadata_bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [run.turnId, run.sourceTurnId, run.sessionId, run.ordinal, run.runId, run.provider, run.model, run.role,
        run.status, run.createdAt, run.updatedAt, run.completedAt, run.metadataBytes]
    );
    if ((bundle.records.workspaceCheckpoints?.length ?? 0) > 0 && !options.dryRun && !availableTables.has("zhivex_workspace_checkpoints")) {
      database.exec(checkpointTableSql);
      availableTables.add("zhivex_workspace_checkpoints");
    }
    for (const record of bundle.records.workspaceCheckpoints ?? []) insertOrCompare(
      "zhivex_workspace_checkpoints", "id=?", [record.id], "workspace_key, scope_key, kind, body",
      [record.workspaceKey, record.scopeKey, record.kind, JSON.stringify(record.body)],
      "INSERT INTO zhivex_workspace_checkpoints(id,workspace_key,scope_key,kind,body) VALUES(?,?,?,?,?)",
      [record.id, record.workspaceKey, record.scopeKey, record.kind, JSON.stringify(record.body)]
    );
    if (options.dryRun) database.exec("ROLLBACK");
    else database.exec("COMMIT");
    return {
      schemaVersion: HARNESS_STATE_BACKUP_SCHEMA_VERSION,
      kind: "state-import" as const,
      dryRun: options.dryRun ?? false,
      checksum: bundle.checksum,
      inserted,
      identical
    };
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  } finally {
    database.close(false);
  }
};

export const importHarnessStateBackupFile = async (
  config: HarnessConfig,
  source: string,
  options: HarnessStateImportOptions = {}
) => importHarnessStateBackup(config, await readHarnessStateBackup(source), options);

export const inspectHarnessState = async (config: HarnessConfig) => {
  const payload = await readPayload(config);
  return {
    schemaVersion: HARNESS_STATE_BACKUP_SCHEMA_VERSION,
    kind: "state-status" as const,
    compatible: true,
    schemas: payload.schemas,
    counts: Object.fromEntries(Object.entries(payload.records).map(([name, rows]) => [name, rows?.length ?? 0]))
  };
};
