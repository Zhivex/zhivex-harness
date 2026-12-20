import { chmod, lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { SqliteDatabase } from "../../sqlite/src/sqlite-database.js";
import { HarnessConfigError, HarnessStateConflictError, HarnessWorkspaceError } from "../../kernel/src/errors.js";
import {
  HARNESS_SESSION_SCHEMA_VERSION,
  type OpenSessionStoreOptions,
  type CliSessionStore,
  type SessionRow,
  type RunRow,
  type CountRow
} from "./session-contracts.js";
import { ensureSessionUsageCounter, createSessionTransaction } from "./session-transactions.js";
import {
  DEFAULT_RETENTION_MS,
  DEFAULT_MAX_SESSIONS,
  DEFAULT_MAX_RUNS,
  DEFAULT_MAX_METADATA_BYTES,
  DEFAULT_MAX_INDEX_BYTES,
  MAX_LIST_LIMIT,
  STATUS_TRANSITIONS,
  boundedInteger,
  assertTimestamp,
  assertIdentifier,
  normalizeTitle,
  normalizeScope,
  stableKey,
  sessionId,
  ensurePrivateDatabase,
  toRunReference,
  metadataSize,
  isTerminal
} from "./session-validation.js";
import { sessionQueries } from "./session-queries.js";
import { sessionRetention } from "./session-retention.js";

export {
  HARNESS_SESSION_INDEX_FILE,
  HARNESS_SESSION_SCHEMA_VERSION,
  SESSION_RUN_STATUSES,
  TERMINAL_SESSION_RUN_STATUSES,
  type SessionRunStatus,
  type SessionRunReference,
  type CliSession,
  type CliSessionSummary,
  type CreateSessionInput,
  type AppendSessionRunInput,
  type UpdateSessionRunInput,
  type UpdateSessionInput,
  type ListSessionsQuery,
  type ForkSessionInput,
  type SessionRetentionResult,
  type OpenSessionStoreOptions,
  type CliSessionStore
} from "./session-contracts.js";
export { ensurePrivateDatabase } from "./session-validation.js";

export const openCliSessionStore = async (options: OpenSessionStoreOptions): Promise<CliSessionStore> => {
  const workspace = await realpath(path.resolve(options.workspace));
  const workspaceEntry = await stat(workspace);
  if (!workspaceEntry.isDirectory()) {
    throw new HarnessWorkspaceError(`The session workspace is not a directory: ${workspace}.`);
  }
  const scopeValue = normalizeScope(options.scope);
  const workspaceKey = stableKey("workspace", workspace);
  const scopeKey = stableKey("scope", scopeValue);
  const retentionMs = boundedInteger("retentionMs", options.retentionMs, DEFAULT_RETENTION_MS, 0);
  const maxSessions = boundedInteger("maxSessionsPerWorkspace", options.maxSessionsPerWorkspace, DEFAULT_MAX_SESSIONS, 1);
  const maxRuns = boundedInteger("maxRunsPerSession", options.maxRunsPerSession, DEFAULT_MAX_RUNS, 1);
  const maxMetadataBytes = boundedInteger("maxMetadataBytes", options.maxMetadataBytes, DEFAULT_MAX_METADATA_BYTES, 32);
  const maxIndexBytes = boundedInteger("maxIndexBytes", options.maxIndexBytes, DEFAULT_MAX_INDEX_BYTES, 1_024);
  const busyTimeoutMs=boundedInteger("busyTimeoutMs",options.busyTimeoutMs,5000,0);
  if(busyTimeoutMs>5000)throw new HarnessConfigError("busyTimeoutMs cannot exceed 5000.");
  const now = options.now ?? Date.now;
  const { databasePath, databaseEntry } = await ensurePrivateDatabase(workspace, options.stateDirectory);
  const database = new SqliteDatabase(databasePath, { create: false, strict: true });
  let closed = false;

  const assertOpen = () => {
    if (closed) {
      throw new HarnessStateConflictError("The CLI session store is closed.");
    }
  };

  const transaction = createSessionTransaction(database, workspaceKey, scopeKey, maxIndexBytes, assertOpen);
  const { ensureRevision, selectSessionRow, requireSessionRow, selectRuns, nextActivitySequence, sessionBase, hydrate, assertNoActiveRun, insertRun } =
    sessionQueries(database, workspaceKey, scopeKey, now, maxMetadataBytes);

  try {
    const openedEntry = await lstat(databasePath);
    if (
      openedEntry.isSymbolicLink() ||
      !openedEntry.isFile() ||
      openedEntry.dev !== databaseEntry.dev ||
      openedEntry.ino !== databaseEntry.ino
    ) {
      throw new HarnessWorkspaceError(`The session SQLite path changed while it was being opened: ${databasePath}.`);
    }
    database.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    database.exec("PRAGMA journal_mode = WAL");
    database.exec("PRAGMA foreign_keys = ON");
    database.exec(`
      CREATE TABLE IF NOT EXISTS zhivex_cli_session_schema (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        version INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO zhivex_cli_session_schema (singleton, version)
      VALUES (1, ${HARNESS_SESSION_SCHEMA_VERSION});
      CREATE TABLE IF NOT EXISTS zhivex_cli_sessions (
        session_id TEXT PRIMARY KEY,
        workspace_key TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        title TEXT,
        parent_session_id TEXT,
        forked_from_turn_id TEXT,
        revision INTEGER NOT NULL DEFAULT 0,
        activity_seq INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        archived_at INTEGER,
        deleted_at INTEGER,
        metadata_bytes INTEGER NOT NULL,
        CHECK (length(session_id) <= 260),
        CHECK (metadata_bytes >= 0)
      );
      CREATE INDEX IF NOT EXISTS zhivex_cli_sessions_latest
        ON zhivex_cli_sessions (workspace_key, scope_key, deleted_at, archived_at, activity_seq DESC);
      CREATE TABLE IF NOT EXISTS zhivex_cli_session_runs (
        turn_id TEXT PRIMARY KEY,
        source_turn_id TEXT,
        session_id TEXT NOT NULL REFERENCES zhivex_cli_sessions(session_id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL,
        run_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        role TEXT,
        status TEXT NOT NULL CHECK (status IN ('created', 'running', 'waiting_approval', 'cancel_requested', 'completed', 'failed', 'cancelled', 'timed_out')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER,
        metadata_bytes INTEGER NOT NULL,
        UNIQUE (session_id, ordinal),
        UNIQUE (session_id, run_id),
        CHECK (ordinal >= 0),
        CHECK (metadata_bytes >= 0)
      );
      CREATE INDEX IF NOT EXISTS zhivex_cli_session_runs_latest
        ON zhivex_cli_session_runs (session_id, ordinal DESC);
    `);
    const schemaVersion = database.query<{ version: number }, []>(
      "SELECT version FROM zhivex_cli_session_schema WHERE singleton = 1"
    ).get()?.version;
    if (schemaVersion !== HARNESS_SESSION_SCHEMA_VERSION) {
      throw new HarnessStateConflictError(`Unsupported CLI session schema version: ${String(schemaVersion)}.`);
    }
    ensureSessionUsageCounter(database);
    await chmod(databasePath, 0o600);
  } catch (error) {
    database.close(false);
    throw error;
  }

  const prune = sessionRetention(database, workspaceKey, scopeKey, now, retentionMs, transaction);

  const store: CliSessionStore = {
    databasePath,
    workspaceKey,
    scopeKey,

    async create(input = {}) {
      return transaction(() => {
        const cutoff = Math.max(0, now() - retentionMs);
        database.query(`
          DELETE FROM zhivex_cli_sessions
          WHERE workspace_key = ?1 AND scope_key = ?2 AND updated_at < ?3
            AND (archived_at IS NOT NULL OR deleted_at IS NOT NULL)
        `).run(workspaceKey, scopeKey, cutoff);
        const count = database.query<CountRow, [string, string]>(`
          SELECT COUNT(*) AS count FROM zhivex_cli_sessions
          WHERE workspace_key = ?1 AND scope_key = ?2
        `).get(workspaceKey, scopeKey)?.count ?? 0;
        if (count >= maxSessions) {
          throw new HarnessStateConflictError(`Session limit reached for this workspace and scope (${maxSessions}). Archive and prune an older session.`);
        }
        const createdAt = now();
        assertTimestamp("now", createdAt);
        const title = normalizeTitle(input.title, maxMetadataBytes) ?? null;
        const candidateSessionId = sessionId();
        const activitySequence = nextActivitySequence();
        database.query(`
          INSERT INTO zhivex_cli_sessions (
            session_id, workspace_key, scope_key, title, revision, created_at,
            updated_at, activity_seq, metadata_bytes
          ) VALUES (?1, ?2, ?3, ?4, 0, ?5, ?5, ?6, ?7)
        `).run(candidateSessionId, workspaceKey, scopeKey, title, createdAt, activitySequence, metadataSize({ title }));
        if (input.initialRun) {
          insertRun(candidateSessionId, input.initialRun, 0);
        }
        return hydrate(requireSessionRow(candidateSessionId));
      });
    },

    async get(candidateSessionId, input = {}) {
      assertOpen();
      const row = selectSessionRow(candidateSessionId, input.includeDeleted ?? false);
      return row ? hydrate(row) : undefined;
    },

    async list(query = {}) {
      assertOpen();
      const limit = boundedInteger("limit", query.limit, 50, 1);
      if (limit > MAX_LIST_LIMIT) {
        throw new HarnessConfigError(`limit cannot exceed ${MAX_LIST_LIMIT}.`);
      }
      const search = query.search?.trim() ?? "";
      if (search.length > 256) throw new HarnessConfigError("Session search exceeds 256 characters.");
      const rows = database.query<SessionRow, [string, string, number, string]>(`
        SELECT session_id, title, parent_session_id, forked_from_turn_id, revision, activity_seq,
               created_at, updated_at, archived_at, deleted_at
        FROM zhivex_cli_sessions
        WHERE workspace_key = ?1 AND scope_key = ?2
          AND (?4 = '' OR instr(lower(COALESCE(title, '')), lower(?4)) > 0 OR instr(lower(session_id), lower(?4)) > 0)
          ${query.includeArchived ? "" : "AND archived_at IS NULL"}
          ${query.includeDeleted ? "" : "AND deleted_at IS NULL"}
        ORDER BY activity_seq DESC
        LIMIT ?3
      `).all(workspaceKey, scopeKey, limit, search);
      if (rows.length === 0) return [];
      // Only aggregate runs for the selected page. One statement replaces two
      // prepared statements per session and returns no historical run payloads.
      const summaries = database.query<RunRow & { session_id: string; run_count: number }>(`
        WITH totals AS (
          SELECT session_id, COUNT(*) AS run_count, MAX(ordinal) AS latest_ordinal
          FROM zhivex_cli_session_runs WHERE session_id IN (SELECT value FROM json_each(?))
          GROUP BY session_id
        )
        SELECT r.*, totals.run_count FROM totals JOIN zhivex_cli_session_runs r
          ON r.session_id=totals.session_id AND r.ordinal=totals.latest_ordinal
      `).all(JSON.stringify(rows.map(row => row.session_id)));
      const bySession = new Map(summaries.map(row => [row.session_id, row]));
      return rows.map(row => {
        const latest = bySession.get(row.session_id);
        return { ...sessionBase(row), runCount: latest?.run_count ?? 0,
          ...(latest ? { latestRun: toRunReference(latest) } : {}) };
      });
    },

    async latest(input = {}) {
      assertOpen();
      const row = database.query<SessionRow, [string, string]>(`
        SELECT session_id, title, parent_session_id, forked_from_turn_id, revision, activity_seq,
               created_at, updated_at, archived_at, deleted_at
        FROM zhivex_cli_sessions
        WHERE workspace_key = ?1 AND scope_key = ?2 AND deleted_at IS NULL
          ${input.includeArchived ? "" : "AND archived_at IS NULL"}
        ORDER BY activity_seq DESC
        LIMIT 1
      `).get(workspaceKey, scopeKey);
      return row ? hydrate(row) : undefined;
    },

    async update(candidateSessionId, input) {
      return transaction(() => {
        const row = requireSessionRow(candidateSessionId);
        ensureRevision(row, input.expectedRevision);
        if (input.archived === true) {
          assertNoActiveRun(candidateSessionId, "archive");
        }
        const title = input.title === undefined
          ? row.title
          : normalizeTitle(input.title, maxMetadataBytes) ?? null;
        const updatedAt = now();
        assertTimestamp("now", updatedAt);
        const archivedAt = input.archived === undefined
          ? row.archived_at
          : input.archived ? updatedAt : null;
        const activitySequence = nextActivitySequence();
        database.query(`
          UPDATE zhivex_cli_sessions
          SET title = ?1, archived_at = ?2, updated_at = ?3, revision = revision + 1,
              metadata_bytes = ?4, activity_seq = ?5
          WHERE session_id = ?6 AND workspace_key = ?7 AND scope_key = ?8 AND revision = ?9
        `).run(
          title,
          archivedAt,
          updatedAt,
          metadataSize({ title }),
          activitySequence,
          candidateSessionId,
          workspaceKey,
          scopeKey,
          row.revision
        );
        return hydrate(requireSessionRow(candidateSessionId));
      });
    },

    async rename(candidateSessionId, title, input = {}) {
      return store.update(candidateSessionId, {
        title,
        ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision })
      });
    },

    async appendRun(candidateSessionId, input, appendOptions = {}) {
      return transaction(() => {
        const row = requireSessionRow(candidateSessionId);
        ensureRevision(row, appendOptions.expectedRevision);
        if (row.archived_at !== null) {
          throw new HarnessStateConflictError(`Cannot append a run to archived session ${candidateSessionId}.`);
        }
        const existing = database.query<RunRow, [string, string]>(`
          SELECT turn_id, source_turn_id, ordinal, run_id, provider, model, role, status,
                 created_at, updated_at, completed_at
          FROM zhivex_cli_session_runs WHERE session_id = ?1 AND run_id = ?2
        `).get(candidateSessionId, input.runId);
        if (existing) {
          const requestedStatus = input.status ?? "created";
          if (
            existing.provider === input.provider &&
            existing.model === input.model &&
            (existing.role ?? undefined) === input.role &&
            existing.status === requestedStatus
          ) {
            return hydrate(row);
          }
          throw new HarnessStateConflictError(`Run ${input.runId} is already immutably bound to ${existing.provider}/${existing.model} in this session.`);
        }
        assertNoActiveRun(candidateSessionId, "start another run in");
        const count = database.query<CountRow, [string]>(
          "SELECT COUNT(*) AS count FROM zhivex_cli_session_runs WHERE session_id = ?1"
        ).get(candidateSessionId)?.count ?? 0;
        if (count >= maxRuns) {
          throw new HarnessStateConflictError(`Run-reference limit reached for session ${candidateSessionId} (${maxRuns}).`);
        }
        insertRun(candidateSessionId, input, count);
        const updatedAt = now();
        assertTimestamp("now", updatedAt);
        const activitySequence = nextActivitySequence();
        database.query(`
          UPDATE zhivex_cli_sessions SET updated_at = ?1, activity_seq = ?2, revision = revision + 1
          WHERE session_id = ?3 AND revision = ?4
        `).run(updatedAt, activitySequence, candidateSessionId, row.revision);
        return hydrate(requireSessionRow(candidateSessionId));
      });
    },

    async updateRun(candidateSessionId, runId, input) {
      return transaction(() => {
        const session = requireSessionRow(candidateSessionId);
        ensureRevision(session, input.expectedSessionRevision);
        assertIdentifier("runId", runId);
        const run = database.query<RunRow, [string, string]>(`
          SELECT turn_id, source_turn_id, ordinal, run_id, provider, model, role, status,
                 created_at, updated_at, completed_at
          FROM zhivex_cli_session_runs WHERE session_id = ?1 AND run_id = ?2
        `).get(candidateSessionId, runId);
        if (!run) {
          throw new HarnessStateConflictError(`Run ${runId} is not linked to session ${candidateSessionId}.`);
        }
        if (!STATUS_TRANSITIONS[run.status].has(input.status)) {
          throw new HarnessStateConflictError(`Run ${runId} cannot transition from ${run.status} to ${input.status}.`);
        }
        const updatedAt = input.updatedAt ?? now();
        assertTimestamp("updatedAt", updatedAt);
        if (updatedAt < run.updated_at) {
          throw new HarnessStateConflictError(`Run ${runId} update timestamp cannot move backwards.`);
        }
        const completedAt = isTerminal(input.status)
          ? input.completedAt ?? updatedAt
          : null;
        if (completedAt !== null) {
          assertTimestamp("completedAt", completedAt);
          if (completedAt < run.created_at || completedAt > updatedAt) {
            throw new HarnessConfigError("completedAt must be between the run creation and update timestamps.");
          }
        }
        database.query(`
          UPDATE zhivex_cli_session_runs
          SET status = ?1, updated_at = ?2, completed_at = ?3
          WHERE session_id = ?4 AND run_id = ?5
        `).run(input.status, updatedAt, completedAt, candidateSessionId, runId);
        const activitySequence = nextActivitySequence();
        database.query(`
          UPDATE zhivex_cli_sessions SET updated_at = ?1, activity_seq = ?2, revision = revision + 1
          WHERE session_id = ?3 AND revision = ?4
        `).run(updatedAt, activitySequence, candidateSessionId, session.revision);
        return hydrate(requireSessionRow(candidateSessionId));
      });
    },

    async fork(candidateSessionId, input = {}) {
      return transaction(() => {
        const source = requireSessionRow(candidateSessionId);
        ensureRevision(source, input.expectedRevision);
        const sourceRuns = selectRuns(candidateSessionId);
        let forkRuns = sourceRuns;
        let forkedFromTurnId: string | undefined;
        if (input.atTurnId) {
          const index = sourceRuns.findIndex((run) => run.turnId === input.atTurnId);
          if (index < 0) {
            throw new HarnessStateConflictError(`Turn ${input.atTurnId} is not part of session ${candidateSessionId}.`);
          }
          forkRuns = sourceRuns.slice(0, index + 1);
          forkedFromTurnId = input.atTurnId;
        } else if (sourceRuns.length > 0) {
          forkedFromTurnId = sourceRuns.at(-1)!.turnId;
        }
        const branchPoint = forkRuns.at(-1);
        if (branchPoint && !isTerminal(branchPoint.status)) {
          throw new HarnessStateConflictError(`Cannot fork from non-terminal run ${branchPoint.runId} (${branchPoint.status}).`);
        }
        if (forkRuns.length > maxRuns) {
          throw new HarnessStateConflictError(`Fork history exceeds the ${maxRuns}-run limit.`);
        }
        const count = database.query<CountRow, [string, string]>(`
          SELECT COUNT(*) AS count FROM zhivex_cli_sessions
          WHERE workspace_key = ?1 AND scope_key = ?2
        `).get(workspaceKey, scopeKey)?.count ?? 0;
        if (count >= maxSessions) {
          throw new HarnessStateConflictError(`Session limit reached for this workspace and scope (${maxSessions}).`);
        }
        const createdAt = now();
        assertTimestamp("now", createdAt);
        const title = normalizeTitle(input.title, maxMetadataBytes) ?? source.title;
        const forkSessionId = sessionId();
        const activitySequence = nextActivitySequence();
        database.query(`
          INSERT INTO zhivex_cli_sessions (
            session_id, workspace_key, scope_key, title, parent_session_id,
            forked_from_turn_id, revision, created_at, updated_at, activity_seq, metadata_bytes
          ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, ?7, ?8, ?9)
        `).run(
          forkSessionId,
          workspaceKey,
          scopeKey,
          title,
          candidateSessionId,
          forkedFromTurnId ?? null,
          createdAt,
          activitySequence,
          metadataSize({ title })
        );
        for (const [index, run] of forkRuns.entries()) {
          insertRun(forkSessionId, {
            runId: run.runId,
            provider: run.provider,
            model: run.model,
            ...(run.role ? { role: run.role } : {}),
            status: run.status,
            createdAt: run.createdAt
          }, index, run.turnId);
          database.query(`
            UPDATE zhivex_cli_session_runs
            SET updated_at = ?1, completed_at = ?2
            WHERE session_id = ?3 AND ordinal = ?4
          `).run(run.updatedAt, run.completedAt ?? null, forkSessionId, index);
        }
        return hydrate(requireSessionRow(forkSessionId));
      });
    },

    async archive(candidateSessionId, input = {}) {
      return store.update(candidateSessionId, {
        archived: true,
        ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision })
      });
    },

    async delete(candidateSessionId, input = {}) {
      return transaction(() => {
        const row = requireSessionRow(candidateSessionId);
        ensureRevision(row, input.expectedRevision);
        assertNoActiveRun(candidateSessionId, "delete");
        const deletedAt = now();
        assertTimestamp("now", deletedAt);
        const activitySequence = nextActivitySequence();
        database.query(`
          UPDATE zhivex_cli_sessions
          SET deleted_at = ?1, updated_at = ?1, activity_seq = ?2, revision = revision + 1
          WHERE session_id = ?3 AND revision = ?4
        `).run(deletedAt, activitySequence, candidateSessionId, row.revision);
        return hydrate(requireSessionRow(candidateSessionId, true));
      });
    },

    prune,

    close() {
      if (!closed) {
        closed = true;
        database.close(false);
      }
    }
  };

  return store;
};

/** Compatibility-friendly name for consumers that do not care that the index is CLI-owned. */
export const openSessionStore = openCliSessionStore;
