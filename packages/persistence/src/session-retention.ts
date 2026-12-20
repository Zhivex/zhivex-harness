import type { SqliteDatabase } from "../../sqlite/src/sqlite-database.js";
import type { SessionRetentionResult, CountRow } from "./session-contracts.js";
import type { createSessionTransaction } from "./session-transactions.js";
import { assertTimestamp } from "./session-validation.js";

export function sessionRetention(database: SqliteDatabase, workspaceKey: string, scopeKey: string, now: () => number, retentionMs: number, transaction: ReturnType<typeof createSessionTransaction>) {
  const prune = async (input: { before?: number } = {}): Promise<SessionRetentionResult> => transaction(() => {
    const before = input.before ?? Math.max(0, now() - retentionMs);
    assertTimestamp("before", before);
    const deletedSessions = database.query<CountRow, [string, string, number]>(`
      SELECT COUNT(*) AS count FROM zhivex_cli_sessions
      WHERE workspace_key = ?1 AND scope_key = ?2
        AND updated_at < ?3
        AND (archived_at IS NOT NULL OR deleted_at IS NOT NULL)
    `).get(workspaceKey, scopeKey, before)?.count ?? 0;
    database.query(`
      DELETE FROM zhivex_cli_sessions
      WHERE workspace_key = ?1 AND scope_key = ?2
        AND updated_at < ?3
        AND (archived_at IS NOT NULL OR deleted_at IS NOT NULL)
    `).run(workspaceKey, scopeKey, before);
    return { before, deletedSessions };
  });

  return prune;
}
