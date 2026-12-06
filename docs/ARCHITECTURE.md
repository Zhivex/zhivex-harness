# Source architecture

Harness keeps its runtime package, a separately built Code terminal package in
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

## Assistant boundary

Assistant (`src/application/assistant/`) is a product built on the engine and is
planned to move to its own package. The application coordinator
(`src/application/coordinator.ts`) does not import it. The coordinator owns the
authenticated control endpoint, the Code projects lifecycle (creation, restore,
shutdown preview and close) and the built-in methods. The hosted product keeps
the directory lease, stores the Code project registry in it and resolves saved
model connections through `CodeProjectServices`.
It receives the hosted product through `ManagedApplicationFactory`
(`src/application/shared/managed-application.ts`). The product supplies its own
coordinator methods: agenda, automation, notes, personal state and the calendar,
mail and reply-watch proposals.

`src/application/assistant/coordinator/` adapts the managed Assistant to that
contract. It also provides `startApplicationCoordinator` and
`acquireApplicationCoordinator` with their previous signatures. Only the public
`./application` entrypoint and the Node coordinator launcher compose it.
Contracts that both sides need (calendar proposal schemas, time-zone helpers,
the secret store interface) live in `src/application/shared/`. The architecture
check rejects any other import from core into Assistant.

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
| `run-harness.ts` | Run loop: continuity, task budgets, authorization, usage accounting |
| `terminal-receipt.ts` | Completing a run from one approved local-tool receipt |
Workspace tool definitions live in `src/tools/workspace.ts`; isolated execution
tools live in `src/tools/execution.ts`. `src/tools/shared.ts` owns their common
approval metadata, verifier diagnostics and terminal checkpoint identity.
Tools must not load the harness composition root. Existing public tool factories
remain available through `src/runtime/harness.ts` and the package root.

The checkpoint symbol and verification error class have one shared owner so
cancellation callbacks and error classification remain identical across modules.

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
| `/protocol` | Browser-compatible request schema and erased client/activity types |
| `/engine` and `/desktop/v1/providers` | Model/configuration construction and host credential/catalog helpers |
| `/models` | Renderer-only catalog metadata without provider/authentication imports |
| `/service` | Local-service transport, authentication and recovery |
| `/desktop/v1/state` | Host-only snapshots, state validation, file safety and SQLite ownership |

Desktop cannot import Harness repository source (including internal bridges),
undeclared deep package paths, the broad compatibility root, or Code. The gate
enforces these rules for imports and re-exports, including type references.
Renderer uses `/models` and `/protocol`; host capabilities remain behind preload/IPC.
The runtime never imports Desktop. Existing internal bridge files are no longer
consumed by the application.

In zhivex-app, `prepare:harness` installs an explicit candidate tarball. App builds
bundle only that installed package and record its artifact hash; no source or
version/SQLite rewrite plugins are used. Harness has no Electron build dependency. See [Desktop development](https://github.com/Zhivex/zhivex-app/blob/main/packages/desktop/DEVELOPMENT.md)
for the exact candidate compatibility constraint and the distinction from the
previously deployed RC3 bytes.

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
