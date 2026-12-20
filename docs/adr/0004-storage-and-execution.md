# ADR 0004 · Separate storage, workspace operations and OCI execution

This extends [ADR 0003](0003-private-workspaces.md). The original private
dependency rules still apply. The following four packages are also private.

| Workspace | Allowed private dependencies | Responsibility |
| --- | --- | --- |
| sqlite | None | Database adapter, access leases and protection of process secrets |
| workspace | sqlite, execution, kernel | Safe file access, Git, change envelopes, edits, quarantine and mutation locking |
| persistence | sqlite, workspace, kernel | Journals, sessions, recovery, checkpoints and backups |
| oci | execution, workspace, kernel | Container lifecycle, snapshots, synchronization, delivery and cleanup |

## Why these boundaries

Workspace mutation locks and session databases must share SQLite access
tracking. Keeping the adapter below both packages avoids a dependency from
workspace back to persistence. Similarly, workspace checks use execution's
process runner. The container backend needs workspace operations, so it
lives above both packages. The graph includes type-only imports.

Snapshot sources only list paths. Patch targets also support inspection,
writes and compensation. Checkpoint storage takes the subset of workspace
and session methods it uses. Core supplies the MCP transport error class
to the journal so pre-dispatch failures retain their original semantics.
The host still owns Docker recovery, MCP sessions and governance reporting.

## Compatibility

Existing core paths forward to one implementation. Keep the public types
on adapters that accept a full workspace or admitted proposal. A change of
owner in the [inventory](../../contracts/api-inventory.json) must preserve
the entry, symbol, kind, environment, tier, signatures and consumers.
No persisted format or client protocol changes are needed.

Run `bun run check:static`, `bun run architecture:check ../zhivex-app`,
`bun run api:inventory ../zhivex-app` and `bun run test`. Validate a packed
artifact with the [Desktop compatibility plan](../HARNESS_APP_COMPATIBILITY_PLAN.md).
