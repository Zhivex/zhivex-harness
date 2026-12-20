# Source architecture

Harness builds one runtime from core and fourteen private workspaces.
[ADR 0004](adr/0004-storage-and-execution.md) extends the dependency graph in
[ADR 0003](adr/0003-private-workspaces.md). Both use the same
[public inventory](../contracts/api-inventory.json). Code builds separately in
`packages/cli`. The Electron application is maintained in the separate
[zhivex-app repository](https://github.com/Zhivex/zhivex-app). Additive public
[engine entrypoints](ENGINE_API.md) expose the motor independently of terminal
presentation. Persisted-state and client protocol versions remain unchanged.

The proposed future split between Harness and Code is recorded in
[ADR 0001](adr/0001-harness-code-public-boundary.md). It inventories the current
boundary and defines the compatible migration. HAR-HU-37/38 implement the additive
engine interfaces and local Code package; Desktop migration and release
certification remain separate work.

## Module ownership

| Folder | Responsibility |
| --- | --- |
| `application/` | Shared coordinator, lifecycle, approval reviews and client projections for Desktop and CLI |
| `application/code/` | Project hosts, Git delivery, worktrees and Code context |
| `application/assistant/` | Managed profiles, provider setup, personal tools and automation services |
| `kernel/` | Lowest layer: error taxonomy, configuration constants and types, workspace path schema, provider failure diagnostics, budget ledger scopes and persisted-state records (`records/`); depends on no other source folder |
| `runtime/` | Agent composition, configuration, policies, budgets, repair and diagnostics |
| `approvals/` | Approval history, diffs and review previews |
| `workspace/` | Safe file access, edits, change envelopes and mutation locks |
| `execution/` | Isolated OCI execution, processes and package manager detection |
| `persistence/` | Run/session stores, SQLite ownership, backups and state validation |
| `providers/` | Provider catalog, capabilities and model routing |
| `context/` | Project context, compaction, metrics and task memory |
| `integrations/` | MCP clients and configuration |
| `client/` | Client protocol, dispatch, local transport and activity events |
| `cli/` | Commands and presentation, with `console/` and `terminal/` subfolders |
| `tools/` | Tool definitions and registration |
| `internal/desktop/` | Explicit integration surfaces consumed by Desktop |
| `engine/` | Explicit public entrypoints without terminal implementation |
| `compat/` | Shared CLI option contracts and named Code host helpers |

Only `index.ts`, `cli.ts`, `service-cli.ts` and `version.ts` remain at the source
root, together with `cli-entry.ts` and `acp-cli.ts`. All except `version.ts` are
public/build entrypoints. `version.ts` stays beside
them so its package metadata lookup has the same relative path in source and
bundled Node entrypoints. The architecture check rejects new root modules.

Internal source paths are not public package exports. Repository consumers,
tests and tooling follow the grouped paths; the supported package-root exports,
binary paths and stable declaration signatures remain unchanged.

## Application services

`application/managed-host.ts` composes the two products. It acquires the
directory lease, opens the project registry in the existing setup database,
loads profiles and restores the active project. The registry resolves a model
connection by ID at selection time. Code sets its own execution and review
policy. Only the profile service reads or writes the credential store.

`application/coordinator-server.ts` consumes the interfaces in
`application/services.ts`. It owns the authenticated socket, request ordering,
catalog projection and shutdown barrier. Profile and project transitions still
share one queue. Agenda reads can be cancelled independently. The application
review channel retains approval authority for both products.

| Owner | Operations |
| --- | --- |
| `application/code/` | Projects, worktrees, repository checks, context, Git delivery and pull requests |
| `application/assistant/` | Profiles, agenda, calendar changes, mail drafts, notes, personal tasks and automations |
| `application/lifecycle.ts` | Advisory shutdown inspection, admission stop, ordered cleanup and final lease release |

The installed `/assistant/managed/setup` entrypoint keeps its combined manager,
including `codeProjects`. The internal standalone Assistant starts without a
Code registry. The `/engine` entrypoint can create and run a profiled agent
independently of either product.

The architecture check follows imports, re-exports and literal dynamic imports
from each product separately. It also checks the runtime dependencies of the
browser entrypoints. To include the renderer and shared sources from a Desktop
checkout, run `bun run architecture:check ../zhivex-app`.

## Core facades

The following modules keep the existing entrypoints. Internal modules own
individual operations and share the same errors, schemas and lock owners.
The workspace, persistence and OCI implementations live under
`packages/workspace/src`, `packages/persistence/src` and `packages/oci/src`.
Both the mutation lock and the session store use `packages/sqlite/src`.
Core supplies the Harness version to the HTTP client and assembles governance reports.

## Integrations and isolated MCP

| Private package | Allowed private dependencies | Responsibility |
| --- | --- | --- |
| integrations | kernel, workspace | Configuration, HTTP transport, resource deadlines, tool discovery and approvals |
| mcp | integrations, oci, execution, persistence | Stdio admission, host sessions, container channels, journal adapters and cleanup |
| tools | kernel, workspace, oci | Local and isolated tools, shared approval metadata and registration |

The public MCP facade binds the runtime version at composition time. Both
HTTP protocols use it. The isolated stdio path receives an admitted client
and has no HTTP fallback. The transport supplies its error class to the
journal so the persistence layer can distinguish pre-dispatch failures
without importing MCP. Core re-exports the original modules so receipt
identity, class identity and session ownership survive the extraction.

| Facade | Internal responsibilities |
| --- | --- |
| `execution/execution-environment.ts` | Composes OCI configuration, bounded processes, runtime sessions, snapshot synchronization, patch import and artifact cleanup. |
| `workspace/workspace.ts` | Owns instance state, index invalidation and mutations. Path, index, read, edit, quarantine and Git helpers receive the operations they need. Binary writes and text edits share the existing workspace mutation lock. |
| `persistence/sessions.ts` | Opens the database and assembles scoped queries, validation, transactions and retention. Pruning uses the same transaction and usage counter as other writes. |
| `persistence/state-backup.ts` | Coordinates restore using the same schema, storage checks and validation as backup export. |
| `cli/arguments.ts` and `cli/console.ts` | Parse input and drive the interactive session. Command validation, session restoration and status formatting have separate modules. |
| `application/assistant/managed/setup.ts` | Owns transitions and shutdown. Lease acquisition, secret-backed profile storage, provider checks and host creation are separate. |

## Client protocol and execution

- `src/client/protocol.ts` defines schemas and client types. Its only runtime
  dependency is Zod. References to session, approval and SDK types are erased.
- `src/client/adapter.ts` implements negotiation, command dispatch, idempotency,
  revision checks, approval admission and cancellation against the host runtime.
- `src/client/local-service.ts` owns the authenticated local transport.
- `src/client/index.ts` collects client exports for the package root.
  Internal consumers import the protocol or adapter directly.

## Runtime composition and tools

`src/runtime/harness.ts` is the composition root: it builds the agent, persistence,
policies and execution lifecycle, and re-exports the public run API. The rest is split
by responsibility:

| Module | Responsibility |
| --- | --- |
| `harness-contracts.ts` | `CreateHarnessOptions`, `ZhivexHarness` and run option types |
| `harness-instructions.ts` | System instructions filtered to the exposed tools |
| `harness-binding.ts` | Durable harness fingerprint and cost/budget guardrails |
| `harness-state.ts` | The only module-level registries keyed by harness, config or run options |
| `run-harness.ts` and `run-preparation.ts` | Continuity, request preparation, authorization, task budgets and accounting |
| `run-loop.ts` | Run lifecycle, continuation and terminal receipt dispatch |
| `run-events.ts` | Event delivery, cancellation and draining outstanding work |
| `run-approvals.ts` | Pending decision notifications, explicit review and approval receipts |
| `run-finalization.ts` | Reconciliation of the matching checkpoint revision and interrupted runs |
| `terminal-receipt.ts` | Completing a run from one approved local-tool receipt |

Workspace tool definitions live in `packages/tools/src/workspace.ts`; isolated execution
tools live in `packages/tools/src/execution.ts`. `packages/tools/src/shared.ts` owns their common
approval metadata, verifier diagnostics and terminal checkpoint identity.
Tools must not load the harness composition root. Existing public tool factories
remain available through `src/runtime/harness.ts` and the package root.

The checkpoint symbol and verification error class have one shared owner so
cancellation callbacks and error classification remain identical across modules.

## Provider capabilities

`packages/providers/src/capabilities.ts` owns the public model report.
`packages/providers/src/request-capabilities.ts` resolves transport facts for each request
from model identity, API mode and reasoning options. These facts can change
between calls and stay out of the persisted model fingerprint. The existing
Meta transport version remains part of the binding.

`packages/providers/src/run-adapter.ts` handles history normalization, streaming fragments
and compaction middleware. Runtime owns authorization, trusted transport
provenance, reservations and accounting. For example, an implicit Qwen Chat
route allows tightening an existing output limit. Task dispatch requires
explicit Chat for Qwen, and shared reservations still exclude Qwen routes.

## CLI

`src/cli.ts` owns process entry, command dispatch and compatibility re-exports.
The `src/cli/` modules separate argument parsing, help, presentation, routing,
runtime construction, run/review/resume commands, interactive conversation,
provider setup, diagnostics, and run/session/change/state management.
Resume metadata has a dedicated module. Implementation modules never import the
executable facade; they depend directly on the module owning a capability.

## Desktop integration

Desktop consumes declared exports from an installed Harness candidate:

| Surface | Responsibility |
| --- | --- |
| `/application` | Shared host composition, projects, reviews and delivery |
| `/application/client` | Local coordinator and application clients |
| `/application/protocol` | Standalone projection contracts |
| `/assistant/managed/setup` | Managed Assistant setup and profile state |
| `/protocol` | Browser-compatible request schema and erased client/activity types |
| `/engine` and `/desktop/v1/providers` | Model/configuration construction and host credential/catalog helpers |
| `/models` | Renderer-only catalog metadata without provider/authentication imports |
| `/service` | Local-service transport, authentication and recovery |
| `/desktop/v1/state` | Host-only snapshots, state validation, file safety and SQLite ownership |

Desktop cannot import Harness repository source (including internal bridges),
undeclared deep package paths, the broad compatibility root, or Code. The gate
enforces these rules for imports and re-exports, including type references.
Renderer uses `/models`, `/protocol` and `/application/protocol`; host capabilities remain behind preload/IPC.
The runtime never imports Desktop. Existing internal bridge files are no longer
consumed by the application.

In zhivex-app, `prepare:harness` installs an explicit candidate tarball. App builds
bundle only that installed package and record its artifact hash; no source or
version/SQLite rewrite plugins are used. Harness has no Electron build dependency. See [Desktop development](https://github.com/Zhivex/zhivex-app/blob/main/packages/desktop/DEVELOPMENT.md)
for the exact candidate compatibility constraint and the distinction from the
previously deployed RC3 bytes.

## Desktop compatibility gate

Harness CI compares the candidate with the producer pinned by Desktop. The
contract check covers export conditions, binary names, tiers, stable signatures
and the v1 wire schema. An installed consumer creates a session and pending
approval with the reference, completes the edit with the candidate and reopens
the result with the reference. Run against a clean reference checkout and
two separately built tarballs with these commands.

```sh
bun run scripts/check-app-compatibility.ts "$REFERENCE_CHECKOUT"
bun run smoke:state-upgrade "$BASELINE_TGZ" "$CANDIDATE_TGZ" compatible
```

[App CI](https://github.com/Zhivex/zhivex-app/blob/main/.github/workflows/ci.yml)
owns the mixed coordinator and CLI tests, interrupted Code sessions and both
packaged Electron builds. Keep the producer SHA synchronized in both workflows.
See the [migration plan](HARNESS_APP_COMPATIBILITY_PLAN.md) for adoption criteria.

## Code integration

Code owns its terminal source and independent build/tests in `packages/cli`.
It imports the named Harness subpaths, with no source-relative links. The existing
Harness CLI remains a compatibility snapshot for its 1.x binaries. Shared wire
serialization, result documents and continuation reconstruction live in `client/`;
old CLI paths are re-export bridges. Public CLI option contracts live in `compat/`.
Harness has no dependency on Code. The same public build uses shared chunks to
preserve class and schema identity across entrypoints.

## Enforcement and verification

`bun run architecture:check` checks static imports, re-exports, literal dynamic
imports, `require` calls and import types. It runs in the main Harness `check` gate.
It also enforces layering: `kernel/` imports no other source folder, and the
lower layers (`workspace/`, `persistence/`, `providers/`, `execution/`, `tools/`,
`context/`, `integrations/`, `approvals/`) may use `kernel/` but not `runtime/`.
Persisted-state contracts that lower layers read (usage ledger, task budget,
task acceptance and policy decision records) live in `kernel/records/`;
`runtime/` re-exports them next to the behavior that writes them. The App repository owns its
separate import-boundary and packaged-runtime checks. Computed module paths are not a supported way to cross these boundaries.
The architecture tests also bundle the Desktop protocol for a browser to catch
accidental transitive host dependencies.

Refactors must preserve `bun run contract:check`, including the existing stable
declaration signatures; do not regenerate that baseline just to accommodate file
movement. Existing client, CLI, approval, execution and Desktop regression suites
verify behavior. Packaged runtime and Desktop smoke tests validate the bundled
entrypoints separately from source checks.
