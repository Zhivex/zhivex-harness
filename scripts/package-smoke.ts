import ts from "typescript-compiler-api";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { runPortableProcess } from "../packages/core/src/execution/process-runtime.js";
import {
  assertStableApiSignatureSnapshot,
  buildStableApiSignatureSnapshot,
  parseStableApiSignatureSnapshot,
  type PublicApiStabilityContract
} from "./stable-api-signatures.js";

interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const workspace = path.resolve(import.meta.dir, "..");
const manifest = JSON.parse(await readFile(path.join(workspace, "package.json"), "utf8")) as {
  name: string;
  version: string;
  engines?: { node?: string; bun?: string };
  publishConfig?: { access?: string; provenance?: boolean; registry?: string };
};
const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "zhivex-harness-package-smoke-"));
const providedTarball = process.argv[2];
const tarball = providedTarball
  ? path.resolve(process.cwd(), providedTarball)
  : path.join(temporaryDirectory, "zhivex-harness.tgz");
const consumer = path.join(temporaryDirectory, "consumer");

const commandEnvironment = { ...process.env };
commandEnvironment.NPM_CONFIG_CACHE = path.join(temporaryDirectory, "npm-cache");
for (const name of [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "OPENAI_API_KEY",
  "MODEL_API_KEY",
  "DASHSCOPE_API_KEY",
  "QWEN_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "META_BASE_URL",
  "QWEN_BASE_URL",
  "OPENAI_BASE_URL",
  "GEMINI_BASE_URL"
]) {
  delete commandEnvironment[name];
}

const run = async (
  command: string[],
  options: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    allowFailure?: boolean;
    timeoutMs?: number;
  } = {}
): Promise<CommandResult> => {
  const result = await runPortableProcess(command, {
    cwd: options.cwd ?? workspace,
    env: options.env ?? commandEnvironment,
    timeoutMs: options.timeoutMs ?? 180_000,
    maxOutputCharacters: 100_000
  });
  if (result.timedOut) {
    throw new Error(`${command.join(" ")} timed out after ${options.timeoutMs ?? 180_000}ms`);
  }
  if (result.exitCode !== 0 && !options.allowFailure) {
    throw new Error(
      `${command.join(" ")} failed with exit ${result.exitCode}\n${result.stdout}\n${result.stderr}`
    );
  }
  return {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr
  };
};

let succeeded = false;
try {
  await mkdir(consumer, { recursive: true });
  if (!providedTarball) {
    await run(["bun", "pm", "pack", "--quiet", "--ignore-scripts", "--filename", tarball]);
  }
  assert((await stat(tarball)).isFile(), "bun pm pack did not create a tarball");

  const archive = await run(["tar", "-tzf", tarball]);
  for (const required of [
    "package/package.json",
    "package/LICENSE",
    "package/README.md",
    "package/CHANGELOG.md",
    "package/SECURITY.md",
    "package/SUPPORT.md",
    "package/docs/CLI.md",
    "package/docs/CONTEXT_ENGINEERING.md",
    "package/docs/DURABLE_OPERATIONS.md",
    "package/docs/EXTENSIBILITY.md",
    "package/docs/FIRST_USE.md",
    "package/docs/USAGE.md",
    "package/docs/CHANGE_ENVELOPES.md",
    "package/docs/REPOSITORY_EDITING.md",
    "package/docs/PUBLIC_SECURITY.md",
    "package/docs/SUPPORT_MATRIX.md",
    "package/docs/THREAT_MODEL.md",
    "package/docs/STABILITY.md",
    "package/docs/DEPRECATIONS.md",
    "package/contracts/public-api.json",
    "package/contracts/stable-api-signatures.json",
    "package/contracts/security-controls.json",
    "package/fixtures/contracts/v1/error.json",
    "package/fixtures/contracts/v1/doctor.json",
    "package/fixtures/contracts/v1/init.json",
    "package/fixtures/contracts/v1/observational-documents.json",
    "package/fixtures/contracts/v1/providers.json",
    "package/fixtures/contracts/v1/run-result-forward.json",
    "package/fixtures/contracts/v1/run-result.json",
    "package/fixtures/contracts/v1/run-stream-result.jsonl",
    "package/fixtures/migrations/0.10.0.json",
    "package/fixtures/migrations/0.10.0.sqlite",
    "package/fixtures/migrations/0.11.1.json",
    "package/fixtures/migrations/0.11.1.sqlite",
    "package/fixtures/migrations/README.md",
    "package/evaluations/golden-expectations.json",
    "package/evaluations/representative-assembly-matrix.json",
    "package/evaluations/representative-matrix.json",
    "package/evaluations/representative-repositories.jsonl",
    "package/examples/mcp-config.json",
    "package/examples/change-envelope-input.json",
    "package/examples/change.patch",
    "package/dist/index.js",
    "package/dist/index.d.ts",
    "package/dist/cli.js",
    "package/dist/zhx.js",
    "package/dist/acp-cli.js",
    "package/dist/hostile-repository-demo.js",
    "package/dist/verify-historical-migrations.js"
  ]) {
    assert(archive.stdout.split(/\r?\n/).includes(required), `packed artifact is missing ${required}`);
  }
  for (const forbidden of [
    "package/.env",
    "package/release-status.json",
    "package/dist/scripts/",
    "package/dist/src/",
    "package/src/",
    "package/tests/",
    ".sqlite-wal",
    ".sqlite-shm"
  ]) {
    assert(!archive.stdout.includes(forbidden), `packed artifact contains ${forbidden}`);
  }

  await writeFile(
    path.join(consumer, "package.json"),
    `${JSON.stringify({
      name: "zhivex-harness-installed-smoke",
      private: true,
      type: "module",
      packageManager: "bun@1.4.0",
      scripts: {
        test: "node -e \"console.log('test-ok')\"",
        typecheck: "node -e \"console.log('typecheck-ok')\"",
        lint: "node -e \"console.log('lint-ok')\"",
        build: "node -e \"console.log('build-ok')\""
      }
    }, null, 2)}\n`,
    "utf8"
  );
  await run(["git", "init", "--quiet"], { cwd: consumer });
  await run(["bun", "add", "--ignore-scripts", tarball], { cwd: consumer });

  // Verify the renderer contract from installed bytes, not a checkout alias.
  const modelsConsumer = path.join(consumer, "models-consumer.mjs");
  await writeFile(modelsConsumer, `
import assert from "node:assert/strict";
globalThis.fetch = () => { throw new Error("Catalog import attempted network access"); };
const models = await import("@zhivex-ai/harness/models");
assert.deepEqual(Object.keys(models).sort(), ["bundledDefaultModel", "bundledModelCatalog", "catalogModelSchema", "catalogModels", "modelCatalogSchema", "modelDescription"].sort());
assert.equal(models.modelCatalogSchema.safeParse(models.bundledModelCatalog).success, true);
for (const provider of models.bundledModelCatalog.providers) {
  assert.equal(models.bundledDefaultModel(provider.id), provider.defaultModel);
  assert(models.catalogModels(models.bundledModelCatalog, provider.id).some(model => model.id === provider.defaultModel));
}
console.log("INSTALLED_MODELS_OK");
`);
  assert((await run(["node", modelsConsumer], { cwd: consumer })).stdout.includes("INSTALLED_MODELS_OK"));
  const rendererConsumer = path.join(consumer, "renderer-catalog.js");
  const rendererBundle = path.join(consumer, "renderer-catalog-bundle.js");
  await writeFile(rendererConsumer, 'export { bundledModelCatalog, modelDescription } from "@zhivex-ai/harness/models";\n');
  await run(["bun", "build", rendererConsumer, "--target", "browser", "--outfile", rendererBundle], { cwd: consumer });
  assert(!/google-auth-library|@grpc\/grpc-js|node:fs|createVertexModel/.test(await readFile(rendererBundle, "utf8")), "renderer catalog contains host implementation");

  const desktopStateConsumer = path.join(consumer, "desktop-state-consumer.mjs");
  await writeFile(desktopStateConsumer, `
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveHarnessConfig, openHarnessPersistence, openCliSessionStore } from "@zhivex-ai/harness/engine";
import { openHarnessActivityStore } from "@zhivex-ai/harness/service";
import * as state from "@zhivex-ai/harness/desktop/v1/state";
assert.equal("SqliteDatabase" in state, false);
const workspace = path.resolve("desktop-state-workspace"), stateDirectory = path.resolve("desktop-state-data");
await mkdir(workspace); await mkdir(stateDirectory, {mode: 0o700});
const config = resolveHarnessConfig({ workspace, stateDirectory, provider: "openai", storeBackend: "sqlite" });
const persistence = await openHarnessPersistence(config);
const run = {schemaVersion:1, revision:0, runId:"snapshot-run", provider:"openai", modelId:"fixture", status:"completed", messages:[], steps:[], toolResults:[], currentStep:0, maxSteps:2, outputText:"finished", pendingApprovals:[], compactions:[], scope:config.scope, startedAt:1000, updatedAt:2000};
await persistence.store.save(run); persistence.close();
const sessions = await openCliSessionStore({workspace, stateDirectory, scope:config.scope});
const session = await sessions.create({title:"Packaged snapshot", initialRun:{runId:run.runId, provider:"openai", model:"fixture", status:"completed"}}); sessions.close();
const activity = await openHarnessActivityStore(config);
activity.prompt(session.sessionId, run.runId, "Retain the conversation"); activity.checkpoint(session.sessionId, run.runId, "completed"); activity.close();
const database = path.join(stateDirectory, state.HARNESS_SQLITE_FILE);
const lease = state.acquireSqliteAccess(database, true);
try {
  const bound = {...config, ...(lease ? {accessLease:lease} : {})};
  const backup = await state.createHostDatabaseSnapshot(bound, path.resolve("desktop-state-backups"));
  await state.verifyHostDatabaseSnapshot(backup);
  if (lease) {
    assert(Number.isInteger(state.exclusiveSqliteAccessDescriptor(lease, database)));
    await state.verifyHostDatabaseState(bound);
  }
  const restored = await openCliSessionStore({workspace, stateDirectory:backup.directory, scope:config.scope});
  assert.equal((await restored.get(session.sessionId)).title, "Packaged snapshot"); restored.close();
  const snapshotFile = path.join(backup.directory, state.HARNESS_SQLITE_FILE);
  const bytes = await readFile(snapshotFile); bytes[0] ^= 255; await writeFile(snapshotFile, bytes);
  await assert.rejects(state.verifyHostDatabaseSnapshot(backup), /DESKTOP_BACKUP_INVALID/);
} finally { lease?.close(); }
console.log("INSTALLED_DESKTOP_STATE_OK");
`);
  assert((await run(["node", desktopStateConsumer], { cwd: consumer })).stdout.includes("INSTALLED_DESKTOP_STATE_OK"));

  const installedTypeConsumer = `
import { bundledModelCatalog, type ModelCatalog } from "@zhivex-ai/harness/models";
const catalog: ModelCatalog = bundledModelCatalog;
void catalog;
import {
  CLI_COMMAND_OPTION_CONTRACTS,
  HarnessConfigError,
  HarnessStateConflictError,
  createHarness,
  migrateHarnessConfigInput,
  parseCliJsonDocument,
  parseCliJsonLineDocument,
  resolveHarnessConfig,
  type CliJsonDocument,
  type HarnessConfigInput,
  type HarnessConfigMigrationResult,
  type ZhivexHarness
} from "@zhivex-ai/harness";

const legacy: HarnessConfigInput = { schemaVersion: 4, projectContext: false };
const migrated: HarnessConfigMigrationResult = migrateHarnessConfigInput(legacy);
const config = resolveHarnessConfig(migrated.config);
const typedError: HarnessConfigError = new HarnessConfigError("fixture");
const stateError: HarnessStateConflictError = new HarnessStateConflictError("fixture");
const parsed: CliJsonDocument = parseCliJsonDocument({
  schemaVersion: 1,
  kind: "providers",
  providers: [],
  additive: true
});
const streamed = parseCliJsonLineDocument(JSON.stringify({
  schemaVersion: 1,
  kind: "run-stream-result",
  sequence: 1,
  runId: "run-1",
  status: "completed",
  provider: "openai",
  model: "fixture",
  steps: 0,
  toolCalls: 0,
  pendingApprovals: [],
  children: []
}));
const create = async (): Promise<ZhivexHarness> => createHarness({
  provider: config.provider,
  workspace: config.workspace
});
void typedError.code;
void stateError.retryable;
void parsed.kind;
void streamed.kind;
void CLI_COMMAND_OPTION_CONTRACTS["runs:list"].allowed;
void create;
`;
  await writeFile(path.join(consumer, "installed-types.ts"), installedTypeConsumer, "utf8");
  await writeFile(path.join(consumer, "tsconfig.json"), `${JSON.stringify({
    compilerOptions: {
      target: "ES2022",
      module: "NodeNext",
      moduleResolution: "NodeNext",
      strict: true,
      noEmit: true,
      skipLibCheck: true
    },
    include: ["installed-types.ts"]
  }, null, 2)}\n`, "utf8");
  await run([
    "node",
    path.join(workspace, "node_modules", "typescript", "bin", "tsc"),
    "--project",
    path.join(consumer, "tsconfig.json")
  ], { cwd: consumer });

  const installedPackageRoot = path.join(consumer, "node_modules", "@zhivex-ai", "harness");
  const installedManifest = JSON.parse(
    await readFile(path.join(installedPackageRoot, "package.json"), "utf8")
  ) as {
    name: string;
    version: string;
    private?: boolean;
    publishConfig?: { access?: string; provenance?: boolean; registry?: string };
    exports: Record<string, { types: string }>;
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    bin?: Record<string, string>;
    engines?: { node?: string; bun?: string };
  };
  for (const group of [installedManifest.dependencies, installedManifest.optionalDependencies, installedManifest.peerDependencies]) {
    for (const [name, version] of Object.entries(group ?? {})) {
      assert(!name.startsWith("@zhivex-internal/"), name);
      assert(!/^(?:workspace:|link:|file:|\.|\/)/.test(version), name + " depends on local files");
    }
  }
  assert.equal(installedManifest.name, manifest.name);
  assert.equal(installedManifest.version, manifest.version);
  assert.notEqual(installedManifest.private, true, "installed package is still private");
  assert.deepEqual(installedManifest.publishConfig, manifest.publishConfig);
  assert.deepEqual(installedManifest.engines, manifest.engines);
  assert.equal(installedManifest.engines?.node, ">=22.13.0");
  assert.deepEqual(installedManifest.bin, {
    "zhivex-harness": "./dist/cli.js",
    zhx: "./dist/zhx.js",
    "zhx-acp": "./dist/acp-cli.js"
  });

  const installedCli = path.join(consumer, "node_modules", ".bin", "zhivex-harness");
  const installedShortCli = path.join(consumer, "node_modules", ".bin", "zhx");
  const acpHelp = await run([path.join(consumer, "node_modules", ".bin", "zhx-acp"), "--help"], { cwd: consumer });
  assert(acpHelp.stderr.includes("Experimental ACP v1 text-session subset"), "installed ACP entrypoint is unavailable");
  assert.equal(acpHelp.stdout, "", "installed ACP help contaminated the protocol output");
  for (const cli of [installedCli, installedShortCli]) {
    const version = await run([cli, "--version"], { cwd: consumer });
    assert(version.stdout.includes(manifest.version), `installed ${path.basename(cli)} version does not match package.json`);
    assert.equal(version.stderr, "", `installed ${path.basename(cli)} version emitted an unexpected warning`);
    const help = await run([cli, "--help"], { cwd: consumer });
    assert(help.stdout.includes("Zhivex Harness"), `installed ${path.basename(cli)} help is unavailable`);
    assert.equal(help.stderr, "", `installed ${path.basename(cli)} help emitted an unexpected warning`);
    const irrelevantMatrix = [
      ["run", "task", "--before", "1"],
      ["review", "task", "--jsonl"],
      ["review", "task", "--yes"],
      ["review", "task", "--idempotency-key", "request-1"],
      ["review", "task", "--max-steps", "1"],
      ["review", "task", "--execution", "oci"],
      ["review", "task", "--route", "implementer=openai"],
      ["chat", "--json"],
      ["chat", "--idempotency-key", "request-1"],
      ["providers", "--provider", "openai", "--json"],
      ["doctor", "--yes"],
      ["resume", "run-1", "--approve", "--model", "fixture"],
      ["runs", "inspect", "run-1", "--status", "failed"],
      ["sessions", "inspect", "session-1", "--before", "1"],
      ["changes", "create", "input.json", "--patch", "change.patch", "--json"],
      ["state", "status", "--apply"],
      ["version", "--json"],
      ["help", "--json"]
    ];
    for (const arguments_ of irrelevantMatrix) {
      const irrelevant = await run([cli, ...arguments_], { cwd: consumer, allowFailure: true });
      assert.equal(
        irrelevant.exitCode,
        2,
        `installed ${path.basename(cli)} accepted irrelevant options for ${arguments_[0]}`
      );
    }
    const structuredUsage = await run([cli, "providers", "--provider", "openai", "--json"], {
      cwd: consumer,
      allowFailure: true
    });
    assert.deepEqual(JSON.parse(structuredUsage.stderr), {
      schemaVersion: 1,
      kind: "error",
      error: { code: "CLI_USAGE_INVALID", category: "usage", retryable: false }
    });
  }

  const nodeImport = await run([
    "node",
    "--input-type=module",
    "-e",
    'import("@zhivex-ai/harness").then((module) => console.log(module.HARNESS_VERSION))'
  ], { cwd: consumer });
  assert(nodeImport.stdout.includes(manifest.version), "installed package is not importable through Node");
  assert.equal(nodeImport.stderr, "", "plain Node library import emitted an unexpected warning");

  const inventory = JSON.parse(await readFile(path.join(installedPackageRoot, "contracts/api-inventory.json"), "utf8")) as
    { entry: string; name: string; kind: string }[];
  const entries = Object.keys(installedManifest.exports);
  assert.deepEqual([...new Set(inventory.map(row => row.entry))].sort(), [...entries].sort());
  const installedRuntimeNamespace = await run([
    "node", "--input-type=module", "-e",
    `const names = {};
     for (const entry of ${JSON.stringify(entries)}) {
       const api = await import("@zhivex-ai/harness" + entry.slice(1));
       names[entry] = Object.keys(api).sort();
     }
     console.log(JSON.stringify(names));`
  ], { cwd: consumer });
  const namespaces = JSON.parse(installedRuntimeNamespace.stdout) as Record<string, string[]>;
  const installedContract = JSON.parse(
    await readFile(path.join(installedPackageRoot, "contracts", "public-api.json"), "utf8")
  ) as {
    schemaVersion?: number;
    runtimeExports?: string[];
    stableRuntimeExports?: string[];
    betaRuntimeExports?: string[];
    experimentalRuntimeExports?: string[];
    typeExports?: string[];
    stableTypeExports?: string[];
    betaTypeExports?: string[];
    experimentalTypeExports?: string[];
    stableSignatures?: string;
  };
  assert.equal(installedContract.schemaVersion, 1, "installed public API contract must use schema 1");
  const installedRuntimeNames = namespaces["."]!;
  assert.deepEqual(installedContract.runtimeExports, installedRuntimeNames);
  assert.deepEqual(
    [
      ...(installedContract.stableRuntimeExports ?? []),
      ...(installedContract.betaRuntimeExports ?? []),
      ...(installedContract.experimentalRuntimeExports ?? [])
    ].sort(),
    installedRuntimeNames,
    "installed runtime exports must have exactly one explicit stability tier"
  );
  // Resolve re-exports from the installed public facade, including transitive
  // workspace declarations. A missing target must fail even for erased types.
  const declaration = (entry: string) => path.resolve(installedPackageRoot, installedManifest.exports[entry]!.types);
  const program = ts.createProgram(entries.map(declaration), {
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ES2022, skipLibCheck: true
  });
  const checker = program.getTypeChecker();
  const declaredNames = (entry: string) => {
    const file = program.getSourceFile(declaration(entry));
    assert(file, "Missing installed declaration " + entry);
    return checker.getExportsOfModule(checker.getSymbolAtLocation(file)!).map(symbol => {
      const resolved = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
      assert(resolved.declarations?.length, "Missing installed symbol " + entry + " " + symbol.name);
      return symbol.name;
    }).sort();
  };
  for (const entry of entries) {
    const expected = inventory.filter(row => row.entry === entry);
    assert.deepEqual(namespaces[entry], expected.filter(row => row.kind === "runtime").map(row => row.name).sort(), entry);
    assert.deepEqual(declaredNames(entry), expected.map(row => row.name).sort(), entry);
  }
  const installedTypeNames = declaredNames(".").filter(name => !installedRuntimeNames.includes(name));
  assert.deepEqual(installedContract.typeExports, installedTypeNames);
  assert.deepEqual(
    [
      ...(installedContract.stableTypeExports ?? []),
      ...(installedContract.betaTypeExports ?? []),
      ...(installedContract.experimentalTypeExports ?? [])
    ].sort(),
    installedTypeNames,
    "installed type exports must have exactly one explicit stability tier"
  );
  assert.equal(installedContract.stableSignatures, "stable-api-signatures.json");
  const expectedStableSignatures = parseStableApiSignatureSnapshot(JSON.parse(
    await readFile(path.join(installedPackageRoot, "contracts", installedContract.stableSignatures), "utf8")
  ));
  const actualStableSignatures = buildStableApiSignatureSnapshot(
    path.join(installedPackageRoot, "dist", "index.d.ts"),
    installedContract as PublicApiStabilityContract
  );
  assertStableApiSignatureSnapshot(expectedStableSignatures, actualStableSignatures);

  const installedErrors = await run([
    "node",
    "--input-type=module",
    "-e",
    `import {
      HarnessApprovalError,
      harnessErrorDocument,
      loadHarnessMcpConfiguration,
      normalizeHarnessError,
      resolveHarnessConfig,
      runHarnessReviewGroup,
      validateStateDirectory,
      Workspace
    } from "@zhivex-ai/harness";
    const documents = [];
    try { resolveHarnessConfig({ maxSteps: 0 }); } catch (error) { documents.push(harnessErrorDocument(error)); }
    try { await validateStateDirectory(process.cwd(), process.cwd()); } catch (error) { documents.push(harnessErrorDocument(error)); }
    try { await Workspace.open(process.cwd() + "/missing-workspace"); } catch (error) { documents.push(harnessErrorDocument(error)); }
    try { await loadHarnessMcpConfiguration(process.cwd(), process.cwd() + "/missing-mcp.json"); } catch (error) { documents.push(harnessErrorDocument(error)); }
    try { await runHarnessReviewGroup({ config: { orchestration: { maxParallelReviews: 2 } }, subagents: new Map() }, { prompt: "fixture" }, []); } catch (error) { documents.push(harnessErrorDocument(error)); }
    documents.push(harnessErrorDocument(Object.assign(new Error("secret"), { status: 503 })));
    documents.push(harnessErrorDocument(new HarnessApprovalError("secret")));
    documents.push(harnessErrorDocument(Object.assign(new Error("secret"), { name: "ConflictError" })));
    documents.push(harnessErrorDocument(new Error("secret")));
    documents.push(harnessErrorDocument(Object.assign(new Error("secret"), {
      name: "QwenStreamEventError", provider: "qwen", transport: "responses",
      diagnosticCode: "QWEN_SSE_EVENT_INVALID", reason: "invalid_json", retryable: false
    })));
    console.log(JSON.stringify(documents));`
  ], { cwd: consumer });
  const installedErrorCodes = (JSON.parse(installedErrors.stdout) as Array<{ error: { code: string } }>)
    .map((document) => document.error.code);
  assert.deepEqual(installedErrorCodes, [
    "CONFIG_INVALID",
    "WORKSPACE_UNSAFE",
    "WORKSPACE_UNSAFE",
    "WORKSPACE_UNSAFE",
    "CONFIG_INVALID",
    "PROVIDER_UNAVAILABLE",
    "APPROVAL_REQUIRED",
    "STATE_CONFLICT",
    "EXECUTION_FAILED",
    "PROVIDER_UNAVAILABLE"
  ]);
  assert.deepEqual(JSON.parse(installedErrors.stdout).at(-1).error.providerDiagnostic, {
    provider: "qwen", transport: "responses", diagnosticCode: "QWEN_SSE_EVENT_INVALID",
    reason: "invalid_json", retryable: false
  });
  assert(!installedErrors.stdout.includes("secret"));

  const historicalMigrations = await run([
    "node",
    path.join(installedPackageRoot, "dist", "verify-historical-migrations.js")
  ], { cwd: consumer });
  assert(historicalMigrations.stdout.includes("migration fixtures passed"));

  const stateStatus = await run([installedShortCli, "state", "status", "--json"], { cwd: consumer });
  assert.deepEqual(
    (({ kind, compatible }) => ({ kind, compatible }))(JSON.parse(stateStatus.stdout)),
    { kind: "state-status", compatible: true }
  );

  const providers = await run([installedCli, "providers", "--json"], { cwd: consumer });
  const providersDocument = JSON.parse(providers.stdout) as {
    providers?: Array<{ id?: string; support?: string }>;
  };
  assert(providersDocument.providers?.some((provider) =>
    provider.id === "gemini" && provider.support === "provisional"
  ));
  assert(providersDocument.providers?.some(provider => provider.id === "anthropic" && provider.support === "provisional"));
  assert(!providers.stdout.includes("package-smoke-secret"), "provider output exposed a credential");

  const profileConfigDirectory = path.join(temporaryDirectory, "profile-config");
  const profileEnvironment = {
    ...commandEnvironment,
    ZHIVEX_HARNESS_CONFIG_DIR: profileConfigDirectory,
    OPENAI_API_KEY: "package-smoke-secret"
  };
  const initialized = await run([
    installedShortCli,
    "init",
    "--profile",
    "package-smoke",
    "--provider",
    "openai",
    "--model",
    "gpt-5.6-terra",
    "--json"
  ], { cwd: consumer, env: profileEnvironment });
  const initializedDocument = JSON.parse(initialized.stdout) as {
    kind?: string;
    profile?: { name?: string; provider?: string; model?: string };
    credential?: { configured?: boolean };
  };
  assert.deepEqual(
    {
      kind: initializedDocument.kind,
      profile: {
        name: initializedDocument.profile?.name,
        provider: initializedDocument.profile?.provider,
        model: initializedDocument.profile?.model
      },
      configured: initializedDocument.credential?.configured
    },
    {
      kind: "init",
      profile: { name: "package-smoke", provider: "openai", model: "gpt-5.6-terra" },
      configured: true
    }
  );
  assert(!initialized.stdout.includes("package-smoke-secret"), "init output exposed a credential");
  assert.equal(
    (await stat(path.join(profileConfigDirectory, "profiles", "package-smoke.json"))).mode & 0o777,
    0o600,
    "installed CLI profile must use owner-only permissions"
  );

  const doctor = await run([installedCli, "doctor", "--profile", "package-smoke", "--json"], {
    cwd: consumer,
    env: profileEnvironment
  });
  const doctorDocument = JSON.parse(doctor.stdout) as {
    kind?: string;
    ok?: boolean;
    schemaVersion?: number;
    configuration?: { provider?: string; model?: string };
  };
  assert.deepEqual(
    {
      kind: doctorDocument.kind,
      ok: doctorDocument.ok,
      schemaVersion: doctorDocument.schemaVersion,
      configuration: {
        provider: doctorDocument.configuration?.provider,
        model: doctorDocument.configuration?.model
      }
    },
    {
      kind: "doctor",
      ok: true,
      schemaVersion: 1,
      configuration: { provider: "openai", model: "gpt-5.6-terra" }
    }
  );
  assert(!doctor.stdout.includes("package-smoke-secret"), "doctor output exposed a credential");

  const installedEnvelopePath = path.join(consumer, "installed-change-envelope.json");
  const installedEnvelope = await run([
    installedCli,
    "changes",
    "create",
    path.join(installedPackageRoot, "examples", "change-envelope-input.json"),
    "--patch",
    path.join(installedPackageRoot, "examples", "change.patch")
  ], { cwd: consumer });
  const installedEnvelopeDocument = JSON.parse(installedEnvelope.stdout) as {
    kind?: string;
    envelopeId?: string;
  };
  assert.equal(installedEnvelopeDocument.kind, "change-envelope");
  assert.match(installedEnvelopeDocument.envelopeId ?? "", /^sha256:[a-f0-9]{64}$/);
  await writeFile(installedEnvelopePath, installedEnvelope.stdout, "utf8");
  const installedEnvelopeVerification = await run([
    installedShortCli,
    "changes",
    "verify",
    installedEnvelopePath,
    "--patch",
    path.join(installedPackageRoot, "examples", "change.patch")
  ], { cwd: consumer });
  assert.deepEqual(
    (({ kind, valid, verificationScope }) => ({ kind, valid, verificationScope }))(
      JSON.parse(installedEnvelopeVerification.stdout) as {
        kind?: string;
        valid?: boolean;
        verificationScope?: string;
      }
    ),
    {
      kind: "change-envelope-verification",
      valid: true,
      verificationScope: "integrity-expiration-and-preconditions-only"
    }
  );

  const bunCreatedRunPath = path.join(consumer, "bun-created-run.json");
  const bunCreationSource = `
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createEditProposal, createHarness, runHarness } from "@zhivex-ai/harness";
import { createMockLanguageModel } from "@zhivex-ai/agents/testing";

const workspace = process.cwd();
const stateDirectory = path.join(workspace, ".zhivex-harness", "runs");
const changes = [{ path: "installed-approved.txt", expectedDigest: null, content: "fixture-sensitive-payload\\n" }];
const proposal = createEditProposal({ changes });
const harness = await createHarness({
  provider: "openai",
  workspace,
  stateDirectory,
  modelInstance: createMockLanguageModel({
    provider: "installed-mock",
    modelId: "installed-mock-model",
    streamEvents: [
      [
        {
          type: "tool-call",
          toolCall: {
            id: "installed-proposal-1",
            name: "propose_edits",
            input: { changes }
          }
        },
        { type: "finish", finishReason: "tool-calls" }
      ],
      [
        {
          type: "tool-call",
          toolCall: {
            id: "installed-apply-1",
            name: "apply_patch",
            input: { proposalId: proposal.proposalId, changes }
          }
        },
        { type: "finish", finishReason: "tool-calls" }
      ]
    ]
  })
});
const waiting = await runHarness(harness, {
  prompt: "Create installed-approved.txt",
  idempotencyKey: "installed-request-42",
  scope: harness.config.scope
});
assert.equal(waiting.status, "waiting_approval");
await assert.rejects(readFile(path.join(workspace, "installed-approved.txt"), "utf8"));
await writeFile("bun-created-run.json", JSON.stringify({ runId: waiting.state.runId }), "utf8");
await harness.close();
console.log("BUN_CREATED_DURABLE_RUN_OK");
`;
  const bunCreationPath = path.join(consumer, "bun-create-durable-run.mjs");
  await writeFile(bunCreationPath, bunCreationSource, "utf8");
  const bunCreation = await run(["bun", bunCreationPath], { cwd: consumer });
  assert(bunCreation.stdout.includes("BUN_CREATED_DURABLE_RUN_OK"));
  assert((await stat(bunCreatedRunPath)).isFile());

  const installedSmokeSource = `
import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  HARNESS_SQLITE_FILE,
  DEFAULT_PROVIDER_REGISTRY,
  Workspace,
  createChangeEnvelope,
  createHarness,
  createHarnessOciExecutionEnvironment,
  digestChangeEnvelopeArtifact,
  inspectHarnessModelCapabilities,
  inspectHarnessRun,
  listHarnessRuns,
  normalizeHarnessMcpConfiguration,
  openCliSessionStore,
  parseHarnessModelRoute,
  resolveHarnessConfig,
  runHarness,
  streamEventDocument,
  verifyChangeEnvelope
} from "@zhivex-ai/harness";
import { createMockLanguageModel } from "@zhivex-ai/agents/testing";

const workspace = process.cwd();
const stateDirectory = path.join(workspace, ".zhivex-harness", "runs");
const installedDemo = await import(pathToFileURL(path.join(
  workspace,
  "node_modules",
  "@zhivex-ai",
  "harness",
  "dist",
  "hostile-repository-demo.js"
)).href);
assert.equal(typeof installedDemo.runHostileRepositoryDemo, "function");
assert.equal(typeof createChangeEnvelope, "function");
assert.equal(typeof digestChangeEnvelopeArtifact, "function");
assert.equal(typeof verifyChangeEnvelope, "function");
const bunCreatedRun = JSON.parse(await readFile(path.join(workspace, "bun-created-run.json"), "utf8"));
assert.equal(DEFAULT_PROVIDER_REGISTRY.has("gemini"), true);
assert.equal(parseHarnessModelRoute("reviewer=gemini").provider, "gemini");
assert.equal(streamEventDocument({ type: "text-delta", textDelta: "ok" }, 1).sequence, 1);
assert.throws(() => normalizeHarnessMcpConfiguration({
  schemaVersion: 1,
  servers: [{
    name: "unsafe",
    transport: "http",
    url: "http://example.com",
    includeTools: ["lookup"],
    permissions: ["network"]
  }]
}));
await assert.rejects(readFile(path.join(workspace, "installed-approved.txt"), "utf8"));

const restartedHarness = await createHarness({
  provider: "openai",
  workspace,
  stateDirectory,
  modelInstance: createMockLanguageModel({
    provider: "installed-mock",
    modelId: "installed-mock-model",
    streamEvents: [[
      { type: "text-delta", textDelta: "installed-smoke-ok" },
      { type: "finish", finishReason: "stop" }
    ]]
  })
});
assert.equal(restartedHarness.config.schemaVersion, 5);
assert.deepEqual([...restartedHarness.subagents.keys()], ["explorer", "implementer", "tester", "reviewer"]);
assert.equal(inspectHarnessModelCapabilities(restartedHarness.agent.model).capabilities.tools, true);
const checkpoint = await restartedHarness.store.load(bunCreatedRun.runId, restartedHarness.config.scope);
assert(checkpoint);
const completed = await runHarness(restartedHarness, {
  state: checkpoint,
  approvals: checkpoint.pendingApprovals.map((approval) => ({
    provider: approval.provider,
    approvalRequestId: approval.id,
    approve: true,
    reason: "Installed package smoke approval."
  }))
});
assert.equal(completed.status, "completed");
assert.equal(completed.toolResults.filter((result) => result.toolName === "apply_patch").length, 1);
assert.equal(await readFile(path.join(workspace, "installed-approved.txt"), "utf8"), "fixture-sensitive-payload\\n");
const journal = await restartedHarness.store.listToolCalls?.(
  completed.state.runId,
  restartedHarness.config.scope
) ?? [];
assert.equal(
  journal.filter((entry) => entry.toolName === "apply_patch" && entry.status === "completed").length,
  1
);
assert.equal((await listHarnessRuns(restartedHarness.store, restartedHarness.config)).runs.length, 1);
const inspection = await inspectHarnessRun(
  restartedHarness.store,
  restartedHarness.config,
  completed.state.runId
);
assert.equal(inspection.kind, "run-inspection");
assert(!JSON.stringify(inspection).includes("fixture-sensitive-payload"));
assert((await stat(path.join(stateDirectory, HARNESS_SQLITE_FILE))).isFile());
await restartedHarness.close();

const cliSessions = await openCliSessionStore({
  workspace,
  stateDirectory,
  scope: restartedHarness.config.scope
});
const installedCliSession = await cliSessions.create({ title: "installed smoke" });
assert.equal((await cliSessions.get(installedCliSession.sessionId))?.title, "installed smoke");
cliSessions.close();

const executionConfig = resolveHarnessConfig({ workspace, stateDirectory, executionBackend: "oci" });
assert.equal(executionConfig.execution.backend, "oci");
if (executionConfig.execution.backend !== "oci") throw new Error("Expected installed OCI config.");
const fakeRuntime = {
  inspectImage: async (imageReference) => ({
    runtime: "docker",
    runtimeVersion: "installed-fixture",
    imageReference,
    imageId: "sha256:" + "a".repeat(64),
    imageDigest: "sha256:" + "a".repeat(64)
  }),
  run: async (request) => {
    await writeFile(path.join(request.snapshotRoot, "isolated-installed.txt"), "isolated-installed-ok\\n");
    return {
      command: request.command,
      exitCode: 0,
      stdout: "installed-oci-ok\\n",
      stderr: "",
      timedOut: false,
      cancelled: false,
      outputLimitExceeded: false
    };
  },
  removeRunContainers: async () => 0,
  cleanupOrphans: async () => 0
};
const installedWorkspace = await Workspace.open(workspace);
assert.equal((await installedWorkspace.readFiles([{ path: "package.json" }])).files.length, 1);
assert.equal((await installedWorkspace.searchMany([
  { query: "zhivex-harness-installed-smoke" },
  { query: "operations.sqlite" }
])).results.length, 2);
const installedEnvironment = await createHarnessOciExecutionEnvironment({
  config: executionConfig.execution,
  workspace: installedWorkspace,
  stateDirectory,
  runtime: fakeRuntime
});
const installedSession = await installedEnvironment.acquire({ runId: "installed-oci-run" });
await installedSession.runCommand("npm", ["test"]);
await assert.rejects(readFile(path.join(workspace, "isolated-installed.txt"), "utf8"));
const installedPatch = await installedSession.inspectPatch();
assert.equal(installedPatch.entries.some((entry) => entry.path === "isolated-installed.txt"), true);
await installedSession.importPatch(installedWorkspace, installedPatch.patchId);
assert.equal(await readFile(path.join(workspace, "isolated-installed.txt"), "utf8"), "isolated-installed-ok\\n");
await installedSession.release?.({ status: "completed" });
console.log("INSTALLED_HARNESS_SMOKE_OK");
`;
  const installedSmokePath = path.join(consumer, "installed-smoke.mjs");
  await writeFile(installedSmokePath, installedSmokeSource, "utf8");
  const installedSmoke = await run(["node", installedSmokePath], { cwd: consumer });
  assert(installedSmoke.stdout.includes("INSTALLED_HARNESS_SMOKE_OK"));

  const releaseContractsPath = path.join(consumer, "installed-release-contracts.mjs");
  await writeFile(releaseContractsPath, await readFile(path.join(workspace, "scripts/installed-release-contracts.mjs")));
  const releaseContracts = await run(["node", releaseContractsPath], { cwd: consumer });
  assert(releaseContracts.stdout.includes("INSTALLED_RELEASE_CONTRACTS_OK"));

  const bunImport = await run([
    "bun",
    "-e",
    'import("@zhivex-ai/harness").then((module) => console.log(module.HARNESS_VERSION))'
  ], { cwd: consumer });
  assert(bunImport.stdout.includes(manifest.version), "installed package is not importable through Bun");

  const sessionList = await run([installedShortCli, "sessions", "list", "--json"], { cwd: consumer });
  const sessionListDocument = JSON.parse(sessionList.stdout) as { kind?: string; sessions?: unknown[] };
  assert.equal(sessionListDocument.kind, "session-list");
  assert.equal(sessionListDocument.sessions?.length, 1);

  const runList = await run([installedCli, "runs", "list", "--json"], { cwd: consumer });
  const runListDocument = JSON.parse(runList.stdout) as { kind?: string; runs?: unknown[] };
  assert.equal(runListDocument.kind, "run-list");
  assert.equal(runListDocument.runs?.length, 1);

  await run(["python3", path.join(workspace, "scripts/console-pty-smoke.py"), installedCli], {
    timeoutMs: 90_000
  });
  await run(["bun", "--no-env-file", "run", path.join(workspace, "scripts/first-use-smoke.ts"), installedCli], { timeoutMs: 90_000 });

  await run(["bun", "--no-env-file", "run", path.join(workspace, "scripts/client-contract-smoke.ts"), path.join(installedPackageRoot, "dist", "index.js")], { timeoutMs: 90_000 });

  await run(["bun", "--no-env-file", "run", path.join(workspace, "scripts/local-service-smoke.ts"), path.join(installedPackageRoot, "dist", "index.js")], { timeoutMs: 90_000 });

  succeeded = true;
  process.stdout.write(`Installed package smoke passed for ${manifest.name}@${manifest.version}.\n`);
} finally {
  if (succeeded) {
    await rm(temporaryDirectory, { recursive: true, force: true });
  } else {
    process.stderr.write(`Installed package smoke retained its fixture at ${temporaryDirectory}.\n`);
  }
}
