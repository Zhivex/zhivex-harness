import {execFileSync} from 'node:child_process';
import { expect, test } from "bun:test";
import path from "node:path";
import { architectureViolations, checkArchitecture, sourceDependencies, engineBoundaryViolations, LOWER_LAYERS } from "../scripts/check-architecture.js";

test("source boundaries hold across runtime and Desktop", async () => {
  expect(await checkArchitecture(path.resolve(import.meta.dir, ".."))).toEqual([]);
});

test("Assistant uses public engine exports and Harness never depends on Assistant", () => {
  for (const target of ["../../../src/runtime/harness.js", "../../code/src/cli.js", "@zhivex-ai/harness", "@zhivex-ai/harness/dist/engine/index.js", "@zhivex-ai/code"]) {
    expect(architectureViolations("packages/assistant/src/host.ts", `export { host } from "${target}";`).length).toBeGreaterThan(0);
  }
  expect(architectureViolations("packages/assistant/src/host.ts", 'const runtime = import(userPath);')).toHaveLength(1);
  expect(architectureViolations("packages/assistant/src/host.ts", 'import { createProfiledHarness } from "@zhivex-ai/harness/engine";')).toEqual([]);
  expect(architectureViolations("src/runtime/example.ts", 'import { host } from "@zhivex-ai/assistant";')).toHaveLength(1);
});

test("Desktop cannot bypass the surface with direct, dynamic, or re-exported imports", () => {
  for (const source of [
    'import { createHarness } from "../../core/src/runtime/harness.js";',
    'export { createHarness } from "../../core/src/runtime/harness.js";',
    'const runtime = import("../../core/src/runtime/harness.js");',
    'const runtime = require("../../core/src/runtime/harness.js");',
    'type Runtime = import("../../core/src/runtime/harness.js").ZhivexHarness;',
  ]) expect(architectureViolations("packages/desktop/src/runtime.ts", source)).toHaveLength(1);
  expect(architectureViolations("packages/desktop/src/runtime.ts", 'import { createHarness } from "../../core/src/internal/desktop/runtime.js";')).toHaveLength(1);
  expect(architectureViolations("packages/desktop/src/runtime.ts", 'import { createHarness } from "@zhivex-ai/harness/engine";')).toEqual([]);
  for (const target of ["@zhivex-ai/harness", "@zhivex-ai/harness/dist/engine/index.js", "@zhivex-ai/code"]) {
    expect(architectureViolations("packages/desktop/src/runtime.ts", `import anything from "${target}";`)).toHaveLength(1);
  }
});

test("protocol boundaries distinguish erased type references from runtime loading", () => {
  expect(architectureViolations("src/client/protocol.ts", 'import type { CliSession } from "../persistence/sessions.js"; import { z } from "zod";')).toEqual([]);
  expect(architectureViolations("src/client/protocol.ts", 'import { type CliSession } from "../persistence/sessions.js";')).toEqual([]);
  for (const source of ['import "../persistence/sessions.js";', 'import { openCliSessionStore, type CliSession } from "../persistence/sessions.js";', 'import fs from "node:fs";']) {
    expect(architectureViolations("src/client/protocol.ts", source)).toHaveLength(1);
  }
  expect(architectureViolations("src/internal/desktop/protocol.ts", 'export { createHarness } from "../../runtime/harness.js";')).toHaveLength(1);
});

test("Desktop renderer catalog cannot load authentication or transport dependencies", async () => {
  expect(architectureViolations("src/internal/desktop/catalog.ts", 'export { createVertexModel } from "../../providers/vertex-auth.js";')).toHaveLength(1);
  const result = await Bun.build({ entrypoints: [path.resolve(import.meta.dir, "../packages/core/src/internal/desktop/catalog.ts")], target: "browser" });
  expect(result.success).toBe(true);
});

test("public model catalog bundles for browsers without provider transport or Node dependencies", async () => {
  const result = await Bun.build({ entrypoints: [path.resolve(import.meta.dir, "../packages/core/src/engine/models.ts")], target: "browser" });
  expect(result.success).toBe(true);
  const output = await result.outputs[0]!.text();
  expect(output).not.toMatch(/google-auth-library|@grpc\/grpc-js|node:fs|createVertexModel/);
});

test("implementation modules cannot depend back on their composition roots", () => {
  expect(architectureViolations("src/cli/console.ts", 'import { main } from "../cli.js";')).toHaveLength(1);
  expect(architectureViolations("src/tools/workspace.ts", 'import { createHarness } from "../runtime/harness.js";').some(v => v.includes("composition root"))).toBe(true);
  expect(architectureViolations("src/runtime/config.ts", 'import { modelSelectionSchema } from "../../desktop/src/model-selection.js";')).toHaveLength(1);
  expect(sourceDependencies('export type { CliSession } from "./sessions.js";')).toEqual([{ target: "./sessions.js", typeOnly: true }]);
});

test("kernel is the lowest layer and lower layers cannot reach into runtime", () => {
  expect(architectureViolations("src/kernel/errors.ts", 'import { providerDiagnostic } from "./provider-diagnostics.js";')).toEqual([]);
  expect(architectureViolations("src/kernel/errors.ts", 'import type { HarnessConfig } from "../runtime/config.js";')).toHaveLength(1);
  expect(architectureViolations("src/kernel/errors.ts", 'import { Workspace } from "../workspace/workspace.js";')).toHaveLength(1);
  expect(architectureViolations("src/kernel/errors.ts", 'import { z } from "zod";')).toEqual([]);
  for (const layer of LOWER_LAYERS) {
    expect(architectureViolations(`src/${layer}/example.ts`, 'import { HarnessConfigError } from "../kernel/errors.js";')).toEqual([]);
    expect(architectureViolations(`src/${layer}/example.ts`, 'import type { HarnessConfig } from "../runtime/config.js";')).toHaveLength(1);
  }
  expect(architectureViolations("src/kernel/records/example.ts", 'import { HarnessConfigError } from "../errors.js";')).toEqual([]);
  expect(architectureViolations("src/runtime/harness.ts", 'import { Workspace } from "../workspace/workspace.js";')).toEqual([]);
});

test("source root is reserved for entrypoints and package metadata", () => {
  expect(architectureViolations("src/new-feature.ts", "export const feature = true;")).toHaveLength(1);
  expect(architectureViolations("src/runtime/new-feature.ts", "export const feature = true;")).toEqual([]);
  for (const name of ["index", "cli", "service-cli", "version"]) {
    expect(architectureViolations(`src/${name}.ts`, "")).toEqual([]);
  }
});

test("Desktop protocol bundles for a browser without host runtime dependencies", async () => {
  const result = await Bun.build({ entrypoints: [path.resolve(import.meta.dir, "../packages/core/src/internal/desktop/protocol.ts")], target: "browser" });
  expect(result.success).toBe(true);
  expect(result.logs).toEqual([]);
});


test("engine closure rejects transitive runtime, re-export and erased reverse dependencies", () => {
  for (const edge of [
    'import "../cli/console.js";',
    'export { x } from "../../packages/cli/src/index.js";',
    'import type { X } from "../../desktop/src/types.js";',
    'type X = import("@zhivex-ai/code").X;',
    'const x = import("../cli/console.js");',
    'const x = require("../cli/console.js");',
    'const x = import(target);',
    'const x = require(target);',
    'import x = require("@zhivex-ai/code");',
  ]) {
    const sources = new Map([
      ["src/engine/index.ts", 'export { x } from "../runtime/bridge.js";'],
      ["src/runtime/bridge.ts", edge],
    ]);
    expect(engineBoundaryViolations(sources, ["src/engine/index.ts"])).toHaveLength(1);
  }
});

test("public protocol bundles for browsers with no host runtime", async () => {
  const result = await Bun.build({ entrypoints: [path.resolve(import.meta.dir, "../packages/core/src/engine/protocol.ts")], target: "browser" });
  expect(result.success).toBe(true);
  expect(result.logs).toEqual([]);
  const output = await result.outputs[0]!.text();
  expect(output).not.toContain("node:");
  expect(output).not.toContain("@napi-rs/keyring");
});

test("additive engine contracts enumerate exact named exports and preserve historical tiers", async () => {
  const ts = await import("typescript-compiler-api");
  const contract = await Bun.file(path.resolve(import.meta.dir, "../contracts/engine-api.json")).json();
  const historical = await Bun.file(path.resolve(import.meta.dir, "../contracts/public-api.json")).json();
  const manifest = await Bun.file(path.resolve(import.meta.dir, "../package.json")).json();
  for (const [subpath, value] of Object.entries(contract.entrypoints) as [string, { source: string; exports: { name: string; kind: string; tier: string }[] }][]) {
    expect(manifest.exports[subpath]).toEqual({
      types: "./" + value.source.replace(/^src\//, "dist/").replace(/\.ts$/, ".d.ts"),
      import: "./" + value.source.replace(/^src\//, "dist/").replace(/\.ts$/, ".js"),
    });
    const source = await Bun.file(path.resolve(import.meta.dir, "..", value.source.replace(/^src\//, "packages/core/src/"))).text();
    const ast = ts.createSourceFile(value.source, source, ts.ScriptTarget.Latest, true);
    const actual: {name:string;kind:string}[] = [];
    for (const statement of ast.statements) {
      if (!ts.isExportDeclaration(statement)) {
        if (ts.isVariableStatement(statement) && statement.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) {
          for (const declaration of statement.declarationList.declarations) {
            expect(ts.isIdentifier(declaration.name)).toBe(true);
            if (ts.isIdentifier(declaration.name)) actual.push({ name: declaration.name.text, kind: "runtime" });
          }
        }
        continue;
      }
      expect(statement.exportClause && ts.isNamedExports(statement.exportClause)).toBe(true);
      if (statement.exportClause && ts.isNamedExports(statement.exportClause)) for (const element of statement.exportClause.elements) actual.push({name:element.name.text,kind:statement.isTypeOnly ? "type" : "runtime"});
    }
    expect(actual).toEqual(value.exports.map(({name,kind}) => ({name,kind})));
    for (const item of value.exports) for (const tier of ["stable", "beta", "experimental"]) {
      if (historical[tier + (item.kind === "type" ? "TypeExports" : "RuntimeExports")].includes(item.name)) expect(item.tier).toBe(tier);
    }
  }
});


test("engine closure cannot bypass isolation through self-package aliases or terminal builtins", () => {
  for (const target of ["@zhivex-ai/harness", "@zhivex-ai/harness/engine", "@zhivex-ai/harness/code-support", "node:readline", "readline", "node:readline/promises", "readline/promises", "node:tty", "tty"]) {
    for (const edge of [`export { X } from "${target}";`, `import type { X } from "${target}";`, `const x = import("${target}");`]) {
      const sources = new Map([
        ["src/engine/index.ts", 'export { x } from "../runtime/bridge.js";'],
        ["src/runtime/bridge.ts", edge],
      ]);
      const violations = engineBoundaryViolations(sources, ["src/engine/index.ts"]);
      expect(violations).toHaveLength(1);
      expect(violations[0]).toContain(`src/engine/index.ts -> src/runtime/bridge.ts -> ${target}`);
    }
  }
});

test("application core and engine have a one-way boundary", () => {
  expect(architectureViolations("src/application/host.ts", 'import "electron";')).toHaveLength(1);
  expect(architectureViolations("src/runtime/harness.ts", 'import "../application/host.js";')).toHaveLength(1);
  expect(architectureViolations("packages/cli/src/example.ts", 'import "../../../src/runtime/harness.js";')).toHaveLength(1);
});

test("application client bundles without loading the host, SQLite or the agent runtime", async () => {
  const result = await Bun.build({ entrypoints: [path.resolve(import.meta.dir, "../packages/core/src/engine/application-client.ts")], target: "node", packages: "external" });
  expect(result.success).toBe(true);
  const output = await result.outputs[0]!.text();
  expect(output).not.toMatch(/node:sqlite|createHarnessClientAdapter|createApplicationReviewChannel|@zhivex-ai\/agents/);
});

test('application projections have no runtime or declaration dependency on host modules', async () => {
  const contracts = await Bun.file(path.resolve(import.meta.dir, '../packages/contracts/src/application.ts')).text();
  expect(sourceDependencies(contracts)).toEqual([]);
  expect(architectureViolations('src/application/contracts.ts', 'import type {Host} from "./host.js";')).toHaveLength(1);
  expect(architectureViolations('src/engine/application-protocol.ts', 'export type {Host} from "../application/host.js";')).toHaveLength(1);
  expect(architectureViolations('packages/desktop/src/unified/Example.tsx', 'import type {AgendaSnapshot} from "@zhivex-ai/harness/application/client";')).toHaveLength(1);
  expect(architectureViolations('packages/desktop/src/unified/Example.tsx', 'import type {AgendaSnapshot} from "@zhivex-ai/harness/application/protocol";')).toEqual([]);
  expect(architectureViolations('packages/desktop/src/unified/bridge.ts', 'import type {startManagedAssistant} from "@zhivex-ai/harness/assistant/managed/setup";')).toHaveLength(1);
  const result = await Bun.build({entrypoints: [path.resolve(import.meta.dir, '../packages/core/src/engine/application-protocol.ts')], target: 'browser'});
  expect(result.success).toBe(true);
  const output = await result.outputs[0]!.text();
  expect(output).not.toMatch(/node:|process\.|Buffer|require\(|connectCoordinator|createHarness|@zhivex-ai\/agents/);
  const exports = JSON.parse(execFileSync('node', ['--input-type=module', '-e', 'const module = await import(process.argv[1]); console.log(JSON.stringify(module));', 'data:text/javascript,' + encodeURIComponent(output)], {encoding: 'utf8'}));
  expect(exports).toEqual({APPLICATION_PROJECTION_VERSION: 1, APPLICATION_PROTOCOL_VERSION: 1});
});

test("private workspaces preserve direction for type, runtime and dynamic imports", () => {
  for (const [file, source] of [
    ["packages/sqlite/src/access.ts", 'import type { Workspace } from "../../workspace/src/workspace.js";'],
    ["packages/workspace/src/lock.ts", 'export * from "../../persistence/src/sessions.js";'],
    ["packages/execution/src/process.ts", 'import "../../oci/src/oci-runtime.js";'],
    ["packages/workspace/src/edits.ts", 'import("../../oci/src/execution-patch.js");'],
    ["packages/oci/src/runtime.ts", 'import type { Store } from "../../persistence/src/operations.js";'],
    ["packages/persistence/src/backup.ts", 'import "../../core/src/runtime/harness.js";'],
    ["packages/tools/src/workspace.ts", 'import "../../core/src/runtime/harness.js";'],
    ["packages/tools/src/shared.ts", 'import type { Client } from "../../mcp/src/mcp-stdio-client.js";'],
    ["packages/integrations/src/http.ts", 'export * from "../../mcp/src/mcp-host-session.js";'],
    ["packages/mcp/src/session.ts", 'import("../../core/src/execution/mcp-oci-server.js");'],
    ["packages/oci/src/channel.ts", 'import "../../mcp/src/mcp-oci-channel.js";'],
    ["packages/persistence/src/journal.ts", 'import type { Proposal } from "../../mcp/src/mcp-stdio-admission.js";'],
    ["packages/contracts/src/view.ts", 'import type { X } from "zod";'],
    ["packages/providers/src/model.ts", 'export * from "../../core/src/runtime/harness.js";'],
    ["packages/kernel/src/config.ts", 'import("../../providers/src/providers.js");'],
    ["packages/code-services/src/repository.ts", 'import "../../assistant-services/src/contracts.js";'],
    ["packages/application/src/client.ts", 'import(target);'],
    ["packages/cli/src/index.ts", 'import "../../kernel/src/errors.js";'],
    ["packages/core/src/runtime/run.ts", 'import "@zhivex-internal/kernel";']
  ] as const) expect(architectureViolations(file, source).length).toBeGreaterThan(0);
  expect(architectureViolations("packages/providers/src/model.ts", 'import "../../kernel/src/errors.js";')).toEqual([]);
});
