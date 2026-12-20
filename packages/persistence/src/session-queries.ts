import type { SqliteDatabase } from "../../sqlite/src/sqlite-database.js";
import { HarnessConfigError, HarnessStateConflictError } from "../../kernel/src/errors.js";
import {
  HARNESS_SESSION_SCHEMA_VERSION,
  SESSION_RUN_STATUSES,
  type CliSession,
  type AppendSessionRunInput,
  type SessionRow,
  type RunRow,
  type CountRow
} from "./session-contracts.js";
import {
  ACTIVE_STATUSES,
  assertTimestamp,
  assertIdentifier,
  turnId,
  toRunReference,
  metadataSize,
  isTerminal
} from "./session-validation.js";

export function sessionQueries(database: SqliteDatabase, workspaceKey: string, scopeKey: string, now: () => number, maxMetadataBytes: number) {
  const ensureRevision = (row: SessionRow, expected: number | undefined) => {
    if (expected !== undefined && row.revision !== expected) {
      throw new HarnessStateConflictError(`Session ${row.session_id} changed concurrently (expected revision ${expected}, found ${row.revision}).`, { retryable: true });
    }
  };

  const selectSessionRow = (candidateSessionId: string, includeDeleted = false) => {
    assertIdentifier("sessionId", candidateSessionId);
    return database.query<SessionRow, [string, string, string]>(`
      SELECT session_id, title, parent_session_id, forked_from_turn_id, revision, activity_seq,
             created_at, updated_at, archived_at, deleted_at
      FROM zhivex_cli_sessions
      WHERE session_id = ?1 AND workspace_key = ?2 AND scope_key = ?3
      ${includeDeleted ? "" : "AND deleted_at IS NULL"}
    `).get(candidateSessionId, workspaceKey, scopeKey);
  };

  const requireSessionRow = (candidateSessionId: string, includeDeleted = false) => {
    const row = selectSessionRow(candidateSessionId, includeDeleted);
    if (!row) {
      throw new HarnessStateConflictError(`Session ${candidateSessionId} was not found in this workspace and scope.`);
    }
    return row;
  };

  const selectRuns = (candidateSessionId: string) => database.query<RunRow, [string]>(`
    SELECT turn_id, source_turn_id, ordinal, run_id, provider, model, role, status,
           created_at, updated_at, completed_at
    FROM zhivex_cli_session_runs
    WHERE session_id = ?1
    ORDER BY ordinal ASC
  `).all(candidateSessionId).map(toRunReference);

  const nextActivitySequence = () => database.query<CountRow, [string, string]>(`
    SELECT COALESCE(MAX(activity_seq), 0) + 1 AS count
    FROM zhivex_cli_sessions
    WHERE workspace_key = ?1 AND scope_key = ?2
  `).get(workspaceKey, scopeKey)?.count ?? 1;

  const sessionBase = (row: SessionRow): Omit<CliSession, "runs"> => ({
    schemaVersion: HARNESS_SESSION_SCHEMA_VERSION,
    sessionId: row.session_id,
    workspaceKey,
    scopeKey,
    ...(row.title ? { title: row.title } : {}),
    ...(row.parent_session_id ? { parentSessionId: row.parent_session_id } : {}),
    ...(row.forked_from_turn_id ? { forkedFromTurnId: row.forked_from_turn_id } : {}),
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.archived_at === null ? {} : { archivedAt: row.archived_at }),
    ...(row.deleted_at === null ? {} : { deletedAt: row.deleted_at })
  });

  const hydrate = (row: SessionRow): CliSession => ({
    ...sessionBase(row),
    runs: selectRuns(row.session_id)
  });

  const latestRunRow = (candidateSessionId: string) => database.query<RunRow, [string]>(`
    SELECT turn_id, source_turn_id, ordinal, run_id, provider, model, role, status,
           created_at, updated_at, completed_at
    FROM zhivex_cli_session_runs
    WHERE session_id = ?1
    ORDER BY ordinal DESC
    LIMIT 1
  `).get(candidateSessionId);

  const assertNoActiveRun = (candidateSessionId: string, action: string) => {
    const latest = latestRunRow(candidateSessionId);
    if (latest && ACTIVE_STATUSES.has(latest.status)) {
      throw new HarnessStateConflictError(`Cannot ${action} session ${candidateSessionId} while run ${latest.run_id} is ${latest.status}.`);
    }
  };

  const insertRun = (
    candidateSessionId: string,
    input: AppendSessionRunInput,
    sequence: number,
    sourceTurnId?: string
  ) => {
    const runId = assertIdentifier("runId", input.runId);
    const provider = assertIdentifier("provider", input.provider);
    const model = assertIdentifier("model", input.model);
    const role = input.role === undefined ? null : assertIdentifier("role", input.role);
    const status = input.status ?? "created";
    if (!(SESSION_RUN_STATUSES as readonly string[]).includes(status)) {
      throw new HarnessConfigError(`Unsupported session run status: ${String(status)}.`);
    }
    const createdAt = input.createdAt ?? now();
    assertTimestamp("createdAt", createdAt);
    const entryBytes = metadataSize({ runId, provider, model, role });
    if (entryBytes > maxMetadataBytes) {
      throw new HarnessConfigError(`Run reference metadata exceeds the ${maxMetadataBytes}-byte limit.`);
    }
    const candidateTurnId = turnId();
    database.query(`
      INSERT INTO zhivex_cli_session_runs (
        turn_id, source_turn_id, session_id, ordinal, run_id, provider, model, role,
        status, created_at, updated_at, completed_at, metadata_bytes
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10, ?11, ?12)
    `).run(
      candidateTurnId,
      sourceTurnId ?? null,
      candidateSessionId,
      sequence,
      runId,
      provider,
      model,
      role,
      status,
      createdAt,
      isTerminal(status) ? createdAt : null,
      entryBytes
    );
  };

  return { ensureRevision, selectSessionRow, requireSessionRow, selectRuns, nextActivitySequence, sessionBase, hydrate, assertNoActiveRun, insertRun };
}
