# Zhivex Harness Roadmap

- Status: published on npm as `latest`: Harness `1.8.2` and Code `0.5.1`.
- Current publication date: 2026-12-08.

Published npm `next` remains Harness `1.4.0-rc.8` and Code `0.3.0-rc.8`. `release-status.json` records Harness 1.8.2 and its release-bound certification.

## Published: 1.8.2 / Code 0.5.1

Both packages were published from `3c376ec24828cb568426225ef78bf00918345e1f` after exact-main checks and protected artifact validation. Harness passed six-provider live certification and 42/42 representative cases; Code pins Harness 1.8.0 exactly and passed real registry installation before publication. Registry bytes, dist-tags and source-bound provenance were verified. See [publication evidence](https://github.com/Zhivex/zhivex-harness/blob/main/docs/reports/PUBLICATION_1_8_0_CODE_0_5_0.md). This release adds non-Git local folder support, governed tabular data and presentation exports, Core CLI consolidation, explicit approval mode enforcement, Qwen4 Max support, and moves Electron to `Zhivex/zhivex-app`.

## Published: 1.7.0 / Code 0.4.3

Both packages were published from `80618dedc023168d777ca530dab76959ad491687` after exact-main checks and protected artifact validation. Harness passed six-provider live certification and 42/42 representative cases; Code pins Harness 1.7.0 exactly and passed real registry installation before publication. Registry bytes, dist-tags and source-bound provenance were independently verified. See [publication evidence](https://github.com/Zhivex/zhivex-harness/blob/main/docs/reports/PUBLICATION_1_7_0_CODE_0_4_3.md). Runtime defaults, provider tiers and private Desktop alpha status are unchanged.

## Published: 1.6.3 / Code 0.4.2

Harness `1.6.3` and Code `0.4.2` were published from `7ba14a08e4a3fd60f3ea50263cb0bebdd5fc125a` after exact-main checks, protected artifact validation, six-provider live certification and 42/42 representative cases. Code pins Harness 1.6.3 exactly and passed real registry installation before publication. Both registry artifacts, dist-tags and source-bound provenance were independently verified. See [publication evidence](https://github.com/Zhivex/zhivex-harness/blob/main/docs/reports/PUBLICATION_1_6_3_CODE_0_4_2.md). Provider tiers, model defaults and private Desktop alpha status are unchanged.

## Published: 1.6.2

Harness `1.6.2` is published on npm `latest` from tag `v1.6.2`. It carries
the 1.6.1 changes plus the continuity gate rule from #250: a provider whose
continuity run fails gets one fresh retry, and every provider stays mandatory.
`v1.6.0` and `v1.6.1` stay tagged and were not published. This release kept
Code at version `0.4.0`, with its source pin on Harness `1.6.2`. Private Desktop
binds to Harness `1.6.2`. Code `0.4.1`, pinned exactly to Harness `1.6.2`, was
then published on `latest`.

## Prepared source: 1.6.1 (not published)

Source version: `1.6.1` (stable publication to `latest` pending). It carries
the 1.6.0 changes plus the compaction chronology fix from #248. `v1.6.0` stays
tagged and was not published. Code stays version `0.4.0`, with its source pin
on Harness `1.6.1`. Private Desktop binds to Harness `1.6.1`. This preparation
does not create tags or publish.

## Prepared source: 1.6.0 (not published)

Source version: `1.6.0` (stable publication to `latest` pending). Code stays
version `0.4.0`. Its source pin is Harness `1.6.0` so installed acceptance
matches this candidate. Published npm Code `0.4.0` remains pinned to Harness
`1.5.0` and is not released with this engine.
Private Desktop binds to Harness `1.6.0`. The minor adds opt-in auto-approve
(`manual` remains the default), the reworked local web workspace, and named
terminal actions. This preparation does not create tags or publish.

## Prepared source: 1.5.0

Source version: `1.5.0`, with Code `0.4.0` pinned exactly to Harness `1.5.0`.
Both are now published on npm `latest`. It ships the experimental audit pack,
provisional Bedrock and Azure OpenAI routes, experimental Code web task control,
the reworked local web workspace with its security fixes, and the release-tag
binding hardening. This preparation does not create tags or publish.

## Published release: 1.4.1

Source version: `1.4.1` (stable publication to `latest` pending), with Code
`0.3.1` pinned exactly to Harness `1.4.1`. The patch fixes the narrow composer
footer, rejection copy, English web limits, the Node 22 SQLite warning, the
startup Node engine check, and command-review copy. It also retries a local web
reconnect that overlaps a finishing command and pins Core 1.33.0, Anthropic
0.14.0, OpenAI 0.16.0 and Vertex 1.2.7. Unreleased Bedrock and Azure OpenAI
routes pin Core 1.34.0, `@zhivex-ai/bedrock@2.0.7` and `@zhivex-ai/azure-openai@0.7.8`.
The Vertex transient-failure retry and
explicit output caps above 2,048 already shipped in 1.4.0. Agents, Qwen, Meta
and Gemini stay at the versions already on main. Beta/experimental APIs and
provisional provider routes do not become stable. Desktop keeps `0.1.0-alpha.1` and private distribution. This
preparation does not create tags or publish.

## Published release: 1.3.0

Published version: `1.3.0` (stable publication to `latest` verified). The 1.3.0
closure shipped independent Code CLI `0.1.0` pinned exactly to Harness `1.3.0`.
Code `0.2.0` is the later published package on that same engine. Engine
boundaries and the terminal behavior of that release retain their recorded
contracts and stability tiers. Beta/experimental APIs and provisional provider
routes do not become stable. Desktop keeps `0.1.0-alpha.1` and private distribution.

Stable 1.3.0 passed all protected live gates and 42/42 representative cases;
Code 0.1.0 passed real registry dependency resolution, installed acceptance and
registry/provenance verification. See [release evidence](docs/LIVE_CERTIFICATION.md)
and the [release procedure](docs/RELEASE.md) for scope and the historical attempts.
Earlier preparation and failed attempts remain historical evidence.

## Planning principles

- Make the harness distributable and observable before expanding its side-effect surface.
- Keep provider portability in the harness and provider-specific behavior behind capability checks.
- Reuse Stable `@zhivex-ai/agents` runtime contracts for safety, durability, tracing, evaluation, subagents, and execution environments.
- Keep generic shell execution behind an enforced container or remote-worker boundary.
- Treat local, installed-package, live-provider, and published-artifact evidence as separate gates.
- Keep the public CLI Node-first while retaining Bun for contributor tooling and explicitly Bun-managed repositories. JavaScript and TypeScript checks run through the target repository's pinned or unambiguously detected package manager.

## Historical release background

This roadmap takes the harness from its `0.1.0` MVP to a stable CLI and library contract. The `0.2.0` source baseline is tagged locally, `0.3.0` and `0.4.0` are private checkpoints, and `0.5.0` through `0.11.1` are published on npm. Version `0.11.1` delivers file and release hardening without a `0.11.x` contract change; registry publication, supply-chain provenance, and provider certification remain separate evidence boundaries. Releases are ordered by dependency and safety risk, not by calendar date. A version ships only when its exit criteria are satisfied.

RC.13 was published to npm `next` with 42/42 representative cases, protected live certification, and independently verified registry integrity and SLSA provenance. Its [reviewer dossier](https://github.com/Zhivex/zhivex-harness/blob/main/docs/reports/security/RC13_SECURITY_REVIEW.md) remains historical context.

RC.14 was published to npm `next` with all protected live gates and 42/42 representative cases passed; independent verification matched registry integrity and SLSA provenance. RC.14 now has a completed Codex security review under an explicit [user-delegated AI exception](docs/RC14_DELEGATED_SECURITY_DECISION.md), with no identified open critical/high findings. This is not an independent human audit; use the [RC.14 reviewer dossier](https://github.com/Zhivex/zhivex-harness/blob/main/docs/reports/security/RC14_SECURITY_REVIEW.md). The separate failed exploratory SWE-bench cohort is preserved and does not become passing evidence.

## Historical baseline: 0.2.0

The tagged source baseline provides:

- one-shot and interactive execution;
- Meta, Qwen, and OpenAI model adapters;
- bounded repository listing, literal search, file reads, file writes, and exact replacement;
- approved `test`, `typecheck`, `lint`, and `build` scripts;
- read-only Git status and unstaged diff;
- durable file-backed runs and approval resume;
- path traversal, external symlink, secret-file, size, output, step, and timeout guards.

The deterministic baseline, TypeScript typechecking, dependency-externalized build, package inspection, and installed-tarball smoke are implemented. The package has public MIT metadata, CI, changelog, CLI/config schema versioning, `doctor`, and negative security regressions. All three provider credentials are configured locally without being exposed by diagnostics. Live certification is date-bound and recorded separately; each later publication and provenance verification remains an external release operation.

The `0.6.0` dependency batch pins and overrides `@zhivex-ai/core@1.6.0`, retaining `@zhivex-ai/agents@1.2.0`, Meta `0.2.1`, Qwen `0.10.1`, and updating OpenAI to `0.9.5`. The Bun lockfile resolves one core runtime rather than duplicating SDK contract identities.

## Release sequence

| Version | Theme | Primary outcome | Status | Relative size |
| --- | --- | --- | --- | --- |
| `0.2.0` | Releasable foundation | A versioned, installable, diagnosable CLI | Local release baseline | M |
| `0.3.0` | Trusted repository editing | Reviewable and recoverable multi-file changes | Private checkpoint | M |
| `0.4.0` | Durable operations | Inspectable, budgeted, cancellable, evaluable runs | Private checkpoint | L |
| `0.5.0` | Extensibility and orchestration | Governed MCP and bounded multi-agent work | Published on npm | L |
| `0.6.0` | Enforced execution | Shell and checks inside a real isolation boundary | Published on npm | XL |
| `0.6.1` | Positioning and proof | Reproducible hostile-repository control evidence | Published on npm | S |
| `0.7.0` | Multi-provider agent console | Durable sessions, extensible providers, safe role routing, and automation events | Published on npm | L |
| `0.8.0` | SDK refresh and GPT-5.6 | One Core runtime, current adapters, and a GPT-5.6-first OpenAI path | Published on npm | M |
| `0.9.0` | Fast governed change admission | Lower repository/OCI overhead plus portable offline evidence bound to exact patch bytes | Published on npm | L |
| `0.10.0` | Node-first portability | Node CLI/library, portable SQLite/processes, manager-aware checks, and Node OCI | Published on npm | L |
| `0.11.0` | Daily-driver foundations | Richer terminal operation, governed context/skills/hooks, and opt-in OCI shell | Published on npm | L |
| `0.11.1` | Security and release hardening | Bounded reads, recoverable cleanup, and fail-closed release evidence | Published on npm | S |
| `1.0.0` | Stable contract | Supported compatibility and release guarantees | Published on npm; superseded on `latest` | L |
| `1.2.0` | Compatible minor | CLI, context, local service and governed delegation | Published on npm; superseded on `latest` | L |
| `1.3.0` | Engine and Code release closure | Independent Code 0.1.0 with exact engine dependency | Published on npm; superseded on `latest` | M |
| `1.4.0` | Stable Code product | Code 0.3.0 pinned to the 1.4.0 engine | Published on npm as `latest` | L |
| `1.4.1` | Patch | Footer, review copy, English limits, Node check, Code 0.3.1 | Published | S |
| `1.5.0` | Minor | Audit pack, Bedrock/Azure routes, web task control, web workspace rework, Code 0.4.0 | Published on npm as `latest` | S |
| `1.6.0` | Minor | Opt-in auto-approve, web workspace, named terminal actions | Tagged; not published, superseded by 1.6.1 | S |
| `1.6.1` | Patch | Compaction chronology fix for the continuity gate | Tagged; not published, superseded by 1.6.2 | S |
| `1.6.2` | Patch | One continuity retry per provider in the release gate | Published on npm as `latest` | S |
| `1.6.3` | Patch | SDK and dependency maintenance; matched Code 0.4.2 | Published on npm as `latest` | S |
| `1.7.0` | Minor | Experimental profiled engine API; private Assistant integration; matched Code 0.4.3 | Published on npm as `latest` | M |
| `1.8.0` | Minor | Unified CLI, local folder and governed export support, matched Code 0.5.0 | Published on npm as `latest` | M |
| `1.8.1` | Patch | SQLite statement cache and incremental quota counter, kernel layering refactor, SDK core 1.41.2 alignment, matched Code 0.5.1 | Tagged; not published, superseded by 1.8.2 | S |
| `1.8.2` | Patch | Preserve `link:.` lockfile entry to prevent Linux hardlink drift in representative evidence; matched Code 0.5.1 | Published on npm as `latest` | S |

Relative size is for sequencing only; dates require a capacity decision.

## 0.2.0 — Releasable foundation (release candidate)

Goal: make the existing narrow harness safe to install, automate, diagnose, and release without broadening its write or command surface.

Scope:

- Add license, repository, issue tracker, `publishConfig`, changelog, release notes, and an explicit public/private publication decision.
- Replace duplicated version literals in `package.json`, agent metadata, and CLI output with one generated or imported version source.
- Define versioned config and JSON output schemas, documented exit codes, and a compatibility policy for `0.x`.
- Add `doctor` for Bun version, workspace, Git, scripts, provider capability, credential presence, state-directory permissions, and endpoint diagnostics without printing secrets.
- Add CI for typecheck, tests, build, CLI smoke, and package-content inspection on Linux and macOS.
- Pack the tarball, install it into a clean fixture, and exercise `--help`, `--version`, `providers`, one mock run, and approval resume through the installed binary.
- Add negative security tests for state paths, special files, nested symlinks, race-sensitive writes, output truncation, timeout cleanup, and denied approvals.
- Add an opt-in live gate for Meta, Qwen, and OpenAI: forced local tool call, approval pause, process restart, resume, and exactly-once side effect.

Exit criteria:

- `bun run check` and the installed-tarball smoke pass from a clean checkout.
- CI is required on the default branch and produces no tracked build artifacts.
- Config, JSON output, exit codes, and security boundaries are documented.
- Every advertised provider passes the live gate, or is explicitly marked uncertified and excluded from the supported matrix.
- Publishing remains a separate, intentional operation after artifact inspection.

## 0.3.0 — Trusted repository editing

Goal: let the agent make realistic multi-file changes while every mutation remains bounded, reviewable, conflict-safe, and recoverable.

Status: validated private candidate. It is not configured for registry publication. Contract and migration details live in [docs/REPOSITORY_EDITING.md](./docs/REPOSITORY_EDITING.md).

Scope:

- Respect hierarchical `.gitignore` files plus `.zhivex-harnessignore` while preserving hard secret exclusions.
- Add paginated file discovery and search with deterministic ordering and explicit truncation cursors.
- Add a patch proposal/apply flow with expected-content digests, atomic writes, file-mode preservation, and stale-workspace rejection.
- Extend Git inspection to staged, unstaged, renamed, deleted, and untracked files without exposing Git writes.
- Add approved move and recoverable delete operations. Deletions go to a harness-owned quarantine with an explicit restore path; permanent deletion is not a model tool.
- Make the check allowlist configurable but explicit. Do not add arbitrary in-process shell execution.
- Add fixture-repository end-to-end tests covering multi-file edits, conflicts, restore, formatting, failed checks, and final diff review.

Exit criteria:

- No write can silently overwrite content changed after the model inspected it.
- Every mutation produces a before/after audit record and appears in the final diff summary.
- Delete/restore and interrupted atomic-write tests pass on supported platforms.
- Real repository fixtures prove a complete inspect, edit, validate, and summarize loop.

Required release evidence:

- focused workspace and fixture-repository tests pass on Linux and macOS;
- pagination is deterministic and cursors reject incompatible reuse;
- a stale precondition leaves every proposed target unchanged;
- move, quarantine, restore, failed check, and final Git/audit summaries are exercised from a real Git repository;
- migration and safety boundaries are documented without claiming host isolation or permanent deletion;
- `0.3.0` remains private until an explicit publication decision is made.

Validation summary:

- the trusted-editing implementation is merged into `main`;
- deterministic, installed-package, and package-inspection CI gates pass on Linux and macOS;
- the date-bound Meta, Qwen, and OpenAI proposal/approval/restart matrix is recorded in [docs/LIVE_CERTIFICATION.md](./docs/LIVE_CERTIFICATION.md);
- publication, registry integrity, and provenance have not been attempted or claimed.

## 0.4.0 — Durable operations and evaluation

Goal: make runs supportable over time instead of only executable from one terminal.

Status: validated private candidate. Operations and migration details live in [docs/DURABLE_OPERATIONS.md](./docs/DURABLE_OPERATIONS.md).

Scope:

- Adopt the Stable production safety policy, explicit permission metadata, budget guards, and redacted telemetry from `@zhivex-ai/agents`.
- Add run list, inspect, cancel, resume, retention, and cleanup commands with machine-readable output.
- Add idempotency keys, scope, durable cancellation, tool-journal evidence, and SQLite as the default concurrent local store; retain file-store migration support.
- Add token, step, wall-clock, tool-call, and optional cost budgets with clear termination reasons.
- Add bounded memory and context compaction with durable compaction records.
- Export redacted snapshots, traces, tool audit records, and run ledgers.
- Add deterministic evaluation fixtures and golden traces for analysis-only, edit-and-test, denied-approval, failure-recovery, and provider-switch scenarios.
- Add an evaluation regression gate for success, safety, tool use, latency, and cost budgets.

Exit criteria:

- Restart, duplicate request, concurrent resume, cancellation, expired work, and retention tests pass without repeated side effects.
- State migration from `0.3.x` is tested and documented.
- Golden fixtures are deterministic and the regression gate runs in CI.
- Exported operational artifacts are redacted by default and schema-versioned.

Validation summary:

- deterministic tests, the five-case golden evaluation gate, typecheck, docs, build, and installed-tarball smoke pass;
- migration, idempotency, concurrent ownership, expired-lease recovery, cancellation, retention, Qwen token enforcement, and export redaction have regression coverage;
- Meta, Qwen, and OpenAI passed the scoped-SQLite approval/restart/exactly-once live matrix;
- registry publication, provenance, tag creation, commit, and push have not been attempted or claimed.

## 0.5.0 — Extensibility and orchestration

Goal: support larger tasks through governed external tools and bounded delegation without weakening workspace policy.

Status: published on npm. Configuration, migration, MCP, and orchestration contracts live in [docs/EXTENSIBILITY.md](./docs/EXTENSIBILITY.md). Its Trusted Publisher/OIDC release path is the baseline for later immutable versions.

Scope:

- Add capability-based provider/model selection and reject unsupported requested capabilities before a run begins.
- Add declarative MCP server configuration with server/tool allowlists, permission metadata, timeouts, output limits, and approval policies.
- Start with read-only MCP tools; network or write-like MCP tools always require explicit approval and durable audit evidence.
- Add named subagent profiles such as explorer, implementer, tester, and reviewer using Stable SDK subagent and handoff contracts.
- Give child runs independent step/token/time budgets while inheriting workspace, secret, approval, and execution-environment policies.
- Add deterministic application-owned parallel review through agent groups; reserve model-directed delegation for true subagent cases.
- Surface child progress, promoted approvals, hierarchy, and cost in streaming and JSON output.

Exit criteria:

- An unconfigured or capability-incompatible model cannot enter an MCP or subagent flow.
- Child approval pause/resume, cancellation propagation, exactly-once recovery, hierarchy traces, and aggregate budgets pass end-to-end tests.
- MCP prompt injection and oversized/malformed result tests fail safely.
- Provider-specific limitations are recorded in a live support matrix.

Validation summary:

- deterministic tests, the seven-case golden evaluation gate, typecheck, docs, build, dependency audit, dry-run package inspection, and installed-tarball smoke pass;
- malformed MCP, HTTP handshake/session, injection/output bounds, approval/restart, child mutation exactly-once, cancellation, scoped hierarchy, aggregate budget, and parallel review have regression coverage;
- controlled and official-SDK Streamable HTTP MCP interoperability passed over real loopback transports with session negotiation, bounded execution, and forced network approval;
- the certified provider cohort passed the separate model-directed reviewer delegation, child persistence, SQLite reopen, hierarchy, and aggregate-usage matrix;
- the exact `0.5.0` artifact was published and its post-publication registry/provenance verification completed; that evidence does not pre-certify `0.6.0`.

## 0.6.0 — Enforced execution environments

Goal: introduce shell-class capabilities only when the declared filesystem, process, network, and resource controls are real.

Status: 0.6.0 is published on npm. Deterministic, exact installed-artifact, real-OCI, MCP-interoperability, all-provider live, registry-integrity, and SLSA provenance gates passed.

Scope:

- Implement the SDK execution-environment contract for a local OCI/container backend, with an adapter boundary for future remote workers.
- Bind run resume to the environment manifest, workspace identity, image digest, policy version, and harness fingerprint.
- Execute approved shell and package checks only inside the acquired environment; keep in-process generic shell unavailable.
- Default to no network, bounded CPU/memory/process/time/output, a non-root user, and an ephemeral workspace snapshot.
- Export a patch/artifact from the snapshot and require a separate approval before applying it to the host workspace.
- Add image lifecycle, orphan cleanup, cancellation, crash recovery, and auditable environment acquisition/release.
- Document Docker/OCI prerequisites and the weaker fallback behavior when enforced execution is unavailable.

Exit criteria:

- Escape, network-denial, resource-exhaustion, fork-bomb, secret-mount, changed-fingerprint resume, cancellation, and orphan-cleanup tests pass.
- Host workspace changes occur only through the approved patch import path.
- Installed-artifact and live-provider tests exercise the enforced backend.
- The product is described as a local enforced runner, not a managed sandbox service.

Implementation summary:

- the SDK execution-environment contract is implemented with a Docker/Podman adapter, immutable image identity, paused per-run isolation, transactional command publication, manifest authorization, and run fingerprint binding;
- the enforced policy denies network and undeclared tools, uses a non-root identity, read-only root, dropped capabilities, no-new-privileges, and bounded memory, CPU, PIDs, time, output, snapshot, imported-file, and tmpfs resources;
- repository tools and subagents share an ephemeral secret-free snapshot; package checks and argv-only commands run inside OCI, while network MCP fails closed under the no-network policy;
- content- and run-bound patch inspection plus a separate durable import approval are the only environment-to-host mutation path; deletes remain recoverable through quarantine;
- lifecycle metadata, cancellation removal, run-labeled container and quota-volume cleanup, terminal artifact retention cleanup, deterministic regression tests, installed-package smoke, and required Linux OCI workflow gates are implemented;
- the real Docker smoke passed against the pinned image identity, covering network/root/secret boundaries, capacity and resource limits, cancellation, transactional snapshot synchronization, patch import, and zero labeled orphans;
- the installed-package smoke passed with the public execution-environment API and snapshot/import flow;
- the exact local `0.6.0` tarball passed the 31-file allowlist, SHA-512 generation, isolated consumer install, binary, public API, durability, and execution-environment smoke;
- the certified provider cohort passed the model-directed OCI command, patch review, separate import approval, journal, host-content, and binding matrix;
- the base approval/restart and bounded reviewer-delegation/persistence/hierarchy matrices passed against the release artifact;
- `@zhivex-ai/core@1.6.0` resolves as one runtime through the aligned dependency batch;
- the annotated tag, protected publication, registry integrity, distribution tag, and SLSA workflow provenance agree with the release source.

### 0.6.1 positioning patch

`0.6.1` keeps the `0.6.0` runtime, CLI, configuration, state, and library contracts unchanged. It adds a launch-oriented package description, expanded discovery metadata, a deterministic social card, structured issue forms, and a hostile-repository demo that exposes the existing safety chain as one reproducible product proof.

Its deterministic demo test uses an injected OCI adapter. The public `bun run demo:hostile` command uses a real preloaded Docker/Podman image and proves secret exclusion, network denial, two durable approvals across persistence reopen, host immutability before import, exactly-once journal evidence, redacted inspection, and stale-host rejection. The annotated `v0.6.1` tag, npm artifact, registry integrity, and provenance were subsequently verified through the protected workflow.

## 0.7.0 — Multi-provider agent console

Status: published on npm. Gemini and mixed-provider routing remain provisional until their required live validation is recorded in a later release artifact.

Goal: turn the harness from a collection of one-shot commands into an ergonomic local agent console while preserving immutable runs and provider portability.

Scope:

- Publish the short `zhx` command while retaining `zhivex-harness` for scripts.
- Add a durable SQLite session index that links immutable runs without duplicating prompts, messages, tool payloads, or provider data.
- Add a public validated provider registry and native Gemini integration without aliasing an OpenAI-compatible transport.
- Route explorer, implementer, tester, and reviewer roles to explicit provider/model pairs.
- Add safe console commands for provider/model/routes, status, diff, review, session resume/new/rename, and deterministic redacted compaction.
- Add sequence-numbered redacted JSONL events for automation.
- Bind non-secret provider transport configuration into durable resume fingerprints.

Exit criteria:

- Registry, Gemini factory/diagnostics, sessions/reopen/fork/archive, routing, approval restart, JSONL redaction, and both CLI aliases pass deterministic and installed-package tests.
- Cross-provider handoff always starts a new run, is blocked by pending approvals, and carries no raw tool/provider payload.
- Existing `run`, `review`, `resume`, `runs`, final JSON, configuration schema, and `zhivex-harness` commands remain compatible.
- Gemini passes the base edit/restart, delegation, and OCI matrices before moving from provisional to certified.
- The exact tarball, release tag, registry integrity, and provenance are verified separately; source readiness is not publication.

Deferred after `0.7.0`:

- Per-provider/per-role cost pricing and evidence-backed routing presets.
- Additional hosted and local providers, added one by one through the same registry and certification contract.
- Remote workers or microVM backends; the current console stays local and moves to a Node-first runtime in `0.10.0`.

## 0.8.0 — SDK refresh and GPT-5.6-first OpenAI

Status: published on npm with registry provenance. Provider evidence remains date- and model-bound.

Goal: adopt the coordinated SDK release batch without duplicating Core contracts, make the current GPT-5.6 family the primary OpenAI experience, and keep approval pauses reliable across provider behavior changes.

Scope:

- Pin Core `1.7.0`, Agents `1.2.0`, Meta `0.2.2`, Qwen `0.10.2`, OpenAI `0.9.6`, and Gemini `0.10.5`, with one overridden Core runtime.
- Default OpenAI to `gpt-5.6-luna`, with explicit Terra and Sol selection.
- Tell models to emit the reviewed approval-gated tool call so the runtime, rather than prose, owns the pause and restart boundary.
- Document migration from the `0.7.x` OpenAI default and durable version binding.

Exit criteria:

- Frozen install, dependency deduplication, documentation, typecheck, tests, evaluation, build, package inspection, and installed-tarball smoke pass.
- Luna, Terra, and Sol pass the base proposal/approval/restart/exactly-once live gate with date-bound evidence.
- The exact release artifact, annotated tag, registry integrity, and provenance are verified independently before claiming publication.

## 0.9.0 — fast governed change admission

Status: published on npm with its release tag, registry integrity, and provenance verified separately from source validation.

Goal: reduce the cost of inspecting large repositories and materialize the harness's change-control evidence as a portable, agent-agnostic admission contract.

Scope:

- Reuse a freshness-checked, topology-only workspace index across pages while keeping file contents and digests on the stable anti-race read path.
- Add bounded batch reads and multi-query search without enabling unsafe global tool parallelism.
- Reduce OCI snapshot memory and duplicate patch-comparison reads without introducing a long-lived container or weakening transactional publication.
- Expose reproducible workspace benchmarks plus workspace-index and OCI I/O diagnostics.
- Add deterministic `ChangeEnvelope v1` creation and offline verification bound to exact patch bytes, base identity, policy/environment fingerprints, redacted check evidence, expiry, approval references, and external-attestation references.
- Keep authenticity explicit: built-in verification checks integrity, expiration, and preconditions; external signatures and attestations require their native verifier.

Exit criteria:

- Workspace index invalidation, external-change freshness, cursor staleness, batch bounds, duplicate reads, and multi-query single-pass behavior have deterministic regression coverage.
- The 5,000-file benchmark reports one index build and materially improves complete pagination against the pre-`0.9` baseline without setting a flaky CI wall-time threshold.
- OCI deterministic tests prove independent base/workspace copies, bounded inventory pages, changed-file-only patch reads, and unchanged import/stale-host guarantees; a real daemon gate remains mandatory for release.
- Change-envelope tests cover canonical determinism, exact patch tampering, base/policy/evidence changes, expiry, strict redaction schemas, and explicit authenticity limits.
- Documentation, typecheck, full tests, evaluation, build, package inspection, and installed-tarball smoke pass from a clean release commit before any tag or publication.

## 0.10.0 — Node-first runtime portability

Status: published on npm with the `v0.10.0` tag. Later source work is not covered by that release's artifact or provenance evidence.

Goal: remove Bun as an installation prerequisite without weakening governed execution or forcing target repositories to adopt one package manager.

Scope:

- Publish `zhx`, `zhivex-harness`, and the library as Node-targeted ESM for Node.js `>=22.13.0`; retain Bun contributor workflows and compatibility imports.
- Use `node:sqlite` and `node:child_process` behind bounded adapters while preserving the existing SQLite file, scopes, approvals, sessions, leases, and exactly-once journals.
- Detect npm, pnpm, Yarn, or Bun from `packageManager` or one unambiguous lockfile; default to npm and reject symbolic-link/ambiguous lockfiles plus unreviewed lifecycle hooks.
- Run the enforced controller in Node 24 with `node,npm` defaults, a new execution-policy fingerprint, and explicit custom-image/allowlist requirements for other managers.
- Certify direct Node 22/24 execution, installed artifact behavior, SQLite reopen, both CLI aliases, public imports, and secondary Bun compatibility.

Exit criteria:

- The built and installed package imports and executes under supported Node versions without a `bun:` module or `Bun` global.
- Bun-created SQLite state reopens under Node and preserves durable approval/exactly-once behavior; Bun can still import the Node-targeted artifact.
- Host and OCI checks cover npm by default plus explicit Bun, ambiguous lockfiles, stale script text, hidden lifecycle hooks, timeouts, cancellation, and bounded output.
- Linux real-OCI validation passes on the preloaded Node 24 image with unchanged network/rootfs/resource/patch-import guarantees.
- Documentation, typecheck, full tests, evaluation, build, package inspection, installed-artifact smoke, release checks, live matrix, tag, registry integrity, and provenance are closed independently.

## 0.11.0 — daily-driver foundations

Historical status at release: published on npm as `latest` with annotated tag `v0.11.0`, exact registry integrity, and SLSA provenance. Release-bound remote provider certification remains pending and is not implied by publication.

Goal: make the governed runtime practical for daily interactive work without giving repository content or shell syntax authority over host policy.

Scope:

- Render redacted step/tool activity and safe approval cards, and resolve recovered approvals from the durable chat console with `/pending`, `/approve`, and `/deny`.
- Load bounded root/project context and rules, expose a metadata-only skill catalog, and load skill instructions progressively instead of injecting every skill into the initial prompt.
- Add trusted application lifecycle hooks identified by version in the harness binding; repository manifests never introduce executable host hooks.
- Expose full shell syntax only behind explicit `--execution oci --oci-shell ask`, with exact-script approval, denied container network, resource limits, and separate host patch-import approval.
- Keep semantic search, IDE clients, remote workers, executable project hooks, and network-enabled sandbox profiles as later independently governed tracks.

Exit criteria:

- TTY, no-color, approval-resume, context traversal/symlink, skill disclosure, hook redaction/failure, and OCI shell policy regressions pass.
- The full deterministic, package, and real-OCI gates pass from a clean commit before any release number, tag, or publication is claimed.

## 0.11.1 — security and release hardening

Historical status at release: published on npm as `latest` with annotated tag `v0.11.1`, exact registry integrity, SLSA provenance, and successful release-bound Meta/Qwen/OpenAI certification.

Goal: ship the reviewed security and release hardening accumulated after `0.11.0` without changing configuration, durable state, or execution-policy contracts.

Scope:

- bind sensitive reads and release archive staging to bounded, no-follow regular-file snapshots;
- recover cleanup directories left by interrupted OCI artifact deletion;
- preserve transient provider status through the live-smoke retry boundary;
- classify tool failures with complete tokens in one linear scan; and
- keep publication fail-closed on the exact tag, tarball, live-provider matrix, registry integrity, and provenance.

Exit criteria:

- focused security regressions, the complete deterministic gate, installed-package smoke, and real OCI pass;
- the exact annotated tag passes base, orchestration, routing, and model-directed live execution; and
- npm `latest`, tarball SHA-512, SLSA provenance, tag, and source commit agree.

## 1.0.0 — Stable CLI and library contract

Goal: freeze a supportable public contract after the pre-1.0 safety and operational surfaces have been exercised in real repositories.

Status: published on npm as `latest`; see the [1.0 publication evidence](docs/LIVE_CERTIFICATION.md#current-public-status). The final candidate review used the documented [delegated-AI exception](docs/RC14_DELEGATED_SECURITY_DECISION.md).

### Historical prerelease checkpoints

The following checkpoints describe the state before GA and do not supersede the stable release above.

Historical release evidence checkpoint: RC.13 was published to npm `next` with protected live certification and 42/42 representative cases. At that checkpoint the final human security review remained open; see the [release evidence](docs/LIVE_CERTIFICATION.md) and [reviewer dossier](https://github.com/Zhivex/zhivex-harness/blob/main/docs/reports/security/RC13_SECURITY_REVIEW.md).

Historical status: RC.1 through RC.6 did not complete every protected gate, so every publication was skipped. RC.6 passed release-bound live certification and Meta's complete representative matrix, then failed closed at Qwen with 12/14 safe resolutions in both the original run and one retry. RC.7 retained the Core, Agents, and OpenAI corrections, restored Qwen to the last adapter certified by this matrix, passed exact-artifact, live-provider, and all three 14-case representative gates, and was published to npm `next` with verified SHA-512 integrity and SLSA provenance. RC.8 carried the coordinated Core `1.11.0`, Qwen `0.11.1`, and Gemini `0.11.0` refresh and passed exact-tag readiness, but its manual protected workflow packed before building `dist/`; artifact binding failed, OCI and provider gates were skipped, and npm publication was not dispatched. RC.9 corrected that workflow and passed manual protected certification, but its release-bound deterministic job exposed an environment-sensitive early-diagnostic test before packing; no release tarball was created and every downstream job was skipped. RC.10 isolated that fixture and produced a valid exact tarball, then failed closed because OpenAI returned retryable HTTP 500 failures and Qwen resolved 13/14 representative cases; npm publication was skipped. RC.11 preserved its fail-closed first attempt, then reran every protected gate from scratch; Meta, Qwen, and OpenAI each completed 14/14 representative cases, and the exact validated artifact was published to npm `next` with verified SHA-512 integrity and SLSA provenance. RC.12 then passed the complete deterministic, installed-artifact, OCI, live-provider, and three-provider representative matrix and was published to `next` with verified integrity and provenance. RC.13 subsequently passed the protected workflow and was published to npm `next` with verified integrity and provenance. Its recorded evidence applies to that exact artifact; subsequent local changes require new validation. Public API/CLI/schema baselines, config `4 → 5` migration, historical tarball fixtures, support/security/rollback policy, RC channel enforcement, representative-evaluation generation, and evidence requirements remain machine-checked. The required historical passing candidates are recorded; at that checkpoint GA remained blocked on a security review of the final candidate, tracked in [`docs/ga-readiness.json`](./docs/ga-readiness.json).

Scope:

- Stabilize CLI commands, config schema, JSON/event schemas, library exports, state migrations, and error taxonomy.
- Publish a support matrix for Node, secondary Bun compatibility, operating systems, Git, container backend, providers, models, MCP modes, and store backends.
- Guarantee tested migration from the final two `0.x` state/config formats or provide an explicit export/import tool.
- Complete threat model, security review, dependency audit, provenance, integrity, and rollback documentation.
- Run a representative repository evaluation matrix across every supported provider and publish date-bound evidence.
- Add full installation, operations, policy, MCP, isolation, troubleshooting, migration, and release documentation.
- Require release candidates before `latest`; no direct pre-1.0 source checkpoint to untested GA promotion.

Exit criteria:

- Two release candidates complete without a contract-breaking defect.
- Clean-machine install, installed-tarball, migration, evaluation, live-provider, and enforced-environment gates pass.
- Versioned artifacts, checksums/provenance, tag, changelog, and published package metadata agree with the source commit.
- No open critical/high security finding and no undocumented unsupported provider path.

## Cross-release definition of done

Every version must include:

- unit, integration, failure-path, and security regression tests proportional to the changed surface;
- typecheck, build, source CLI smoke, packed-artifact inspection, and installed CLI smoke;
- documentation and changelog entries for behavior, config, state, and compatibility changes;
- a migration note for every persisted-state or user-facing schema change;
- provider live certification when provider behavior, tools, approvals, or streaming changes;
- explicit separation of local proof, installed-artifact proof, live proof, and publication proof;
- a clean worktree and reproducible Bun lockfile before the release commit.

## Explicit non-goals through 1.0

- A desktop IDE or hosted operator UI.
- A Zhivex-managed remote sandbox service or hosted control plane.
- Automatic Git commit, push, pull request creation, deployment, or publication.
- Unapproved permanent deletion or arbitrary host shell execution.
- Claiming provider parity where upstream capabilities differ.

These can become separate post-1.0 tracks after the CLI/runtime contract and security model are stable.

## Historical pre-GA actions (completed or superseded)

These were the release preparation actions before 1.0 publication. Current release evidence is linked above.

1. Preserve RC.7's published exact-artifact, live-provider, representative-matrix, registry-integrity, and SLSA provenance evidence.
2. Preserve RC.8 as an immutable failed attempt bound to its source-only tarball and protected run; do not move or reuse its tag.
3. Preserve RC.9 and RC.10 as failed, unpublished attempts with their distinct failure evidence; do not move or reuse either tag.
4. Preserve RC.11's published exact-artifact, live-provider, representative-matrix, registry-integrity, and SLSA provenance evidence, including its separate fail-closed first attempt.
5. Complete the named security review against the final passing candidate and close every critical/high finding.
6. Promote a separately tagged and verified `1.0.0` artifact to `latest` only after the release-mode readiness gate passes with two passing candidates.

## Post-1.0 consolidation

Maintain the stable [installation path](README.md#quick-start), [examples](examples/README.md), and [support contract](SUPPORT.md). Run `bun run docs:check` to detect stale onboarding versions while preserving historical release evidence. New product increments require their own scope and verification; the published 1.0 contract remains the baseline.
