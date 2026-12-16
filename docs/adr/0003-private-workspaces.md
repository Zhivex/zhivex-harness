# ADR 0003 · Private workspaces behind the Harness package

Accepted on 2026-12-15 for phase 5 of the [compatibility plan](../HARNESS_APP_COMPATIBILITY_PLAN.md).

## Decision

Keep one published runtime, `@zhivex-ai/harness`. Code publishes independently as
`@zhivex-ai/code`. Desktop consumes installed artifacts in a separate repository.
Both clients use package exports. The private services here implement parts of
the products and have no terminal or Electron entrypoint.

| Workspace under packages | Allowed private dependencies | Owns |
| --- | --- | --- |
| contracts | None, including external and type imports | Application projections and review records |
| kernel | None | Errors, budget and acceptance records, configuration types, diagnostics and workspace paths |
| providers | kernel | Registry, catalog, transport policies, adapters, reasoning and routing |
| execution | None | Process lifetime, package manager selection and OCI observability |
| application | contracts | Approval tickets, shared secret reads and credential subprocess protocol |
| code-services | None | Repository and worktree handling, GitHub transports, remote and PR delivery |
| assistant-services | None | Calendar, integrations, Telegram storage and API, model clients, automation helpers and daily services |
| core | All seven through their respective layers | Runtime composition, persistence, host, coordinator and compatibility adapters |
| cli | None | Standalone Code CLI consuming the public Harness package |

The pilot moved the application projections first. After a clean install and a
Desktop compatibility run, we followed dependency order from Kernel through
Assistant. The table includes erased type dependencies. Core's old paths
re-export the moved definitions so a schema or class has one implementation.
Shared credential reads belong to Application because the credential process
also uses them outside managed Assistant setup.

Moving the remaining execution backends would require reverse edges to
workspace mutation, MCP sessions and the recovery journal. Application's host
and coordinator need persistence and runtime binding. Code project orchestration
and the Assistant host need those same services. Keep these adapters in core
until their dependencies can be inverted independently. The coordinator,
renderer and product isolation checks still follow the adapters transitively.

## Public imports and inventory

Prefer `@zhivex-ai/harness/engine` for runtime composition, `/service` for a
local daemon, `/application` for a host and `/application/client` for its clients.
Use `/models`, `/protocol` and `/application/protocol` in browser code.
Keep the two `/desktop/v1` subpaths and `/assistant/managed/setup` on the host.
The root and `/cli` remain available. See the [entrypoint guide](../ENGINE_API.md).

[The inventory](../../contracts/api-inventory.json) records one binding per
entrypoint and symbol. The TypeScript checker resolves owners through aliases.
Root tiers come from the public contract, named tiers from the engine contract.
CLI-only names without an assigned tier are marked `unclassified`.
`rootSignature` is the existing stable root digest for a matching name and
kind. A null value gives no additional stability guarantee.

Consumers are observed in the CLI and Desktop source trees. An empty list
means neither was observed. A namespace, star re-export or dynamic import
counts conservatively for the entire entrypoint. Run
`bun run api:inventory ../zhivex-app` to verify both trees. Without the sibling
checkout CI verifies every field except Desktop usage. Regenerate deliberately
with `bun run api:inventory ../zhivex-app --write` and review the diff.

## Distribution and checks

The root manifest owns third-party versions. Cross-workspace source imports
are relative so Bun bundles them even with `--packages external`. The private
manifests are discovery boundaries. No client installs them. TypeScript emits
the same package-relative layout below `dist`. Thin declaration facades keep
all historical export paths. Both signature verification and the build use
the same facades.

Run `bun run check:static`, `bun run architecture:check ../zhivex-app` and
`bun run test`. Then use `bun run scripts/package-smoke.ts <tarball>` for the
three executables, installed types and stable signatures. After a frozen install,
run `bun run dev:code` to link the local build before running `bun run typecheck:code`
and `bun run test:code`. Check both Code
installation orders with `HARNESS_CODE_HARNESS_ARTIFACT=<absolute-tarball> bun run smoke:engine-code bun`.
The [Desktop matrix](../HARNESS_APP_COMPATIBILITY_PLAN.md) remains the adoption gate.
