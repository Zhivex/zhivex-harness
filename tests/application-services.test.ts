import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { posix } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createMockLanguageModel } from "@zhivex-ai/agents/testing";
import { serviceBoundaryViolations } from "../scripts/check-architecture.js";
import { startManagedAssistant as standalone } from "../packages/core/src/application/assistant/managed/setup.js";
import { startManagedAssistant } from "../packages/core/src/engine/assistant/managed/setup.js";
import { startAssistantHost } from "../packages/core/src/application/assistant/host.js";
import { startApplicationCoordinator } from "../packages/core/src/engine/application.js";
import { connectCoordinator } from "../packages/core/src/engine/application-client.js";

test("shared helpers cannot smuggle a product into another service or Node into the renderer", () => {
  for (const [entry, edge] of [
    ["src/engine/index.ts", 'export * from "../application/code/projects.js"'],
    ["src/application/coordinator-server.ts", 'import("../application/assistant/host.js")'],
    ["src/application/code/host.ts", 'import type { Host } from "../application/assistant/host.js"'],
    ["src/application/assistant/host.ts", 'require("../application/code/host.js")'],
    ["desktop/src/renderer/view.tsx", 'export * from "node:sqlite"'],
    ["desktop/src/renderer/view.tsx", 'import("fs/promises")'],
    ["desktop/src/renderer/view.tsx", 'import("@zhivex-ai/harness/application/client")']
  ] as const) {
    const desktop = entry.startsWith("desktop/");
    const helper = desktop ? "desktop/src/shared/helper.ts" : "src/shared/helper.ts";
    const relative = posix.relative(posix.dirname(entry), helper).replace(/\.ts$/, ".js");
    const graph = new Map([[entry, 'export * from "' + relative + '"'], [helper, edge]]);
    const errors = serviceBoundaryViolations(graph);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("boundary: " + entry + " -> " + helper + " -> ");
    graph.set(helper, 'export const version = 1;');
    expect(serviceBoundaryViolations(graph)).toEqual([]);
  }
});

test("standalone Assistant has no Code registry, while the installed setup adapter retains both services", async () => {
  const directory = await mkdtemp("/tmp/zhx-solo-");
  const options = { secrets: { async read() { return null; }, async write() { throw new Error("unexpected write"); } } };
  try {
    const assistant = await standalone(directory, options);
    try {
      const db = new DatabaseSync(directory + "/setup.sqlite", { readOnly: true });
      try { expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'code_projects'").get()).toBeUndefined(); }
      finally { db.close(); }
    } finally { await assistant.close(); }
    const combined = await startManagedAssistant(directory, options);
    try {
      expect(combined.codeProjects.state().projects).toEqual([]);
      expect(combined.state().locked).toBe(false);
    } finally { await combined.close(); }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("switching Code projects preserves Assistant agenda and restores both bindings after restart", async () => {
  const root = await mkdtemp("/tmp/zhx-pair-");
  const dir = root + "/app";
  let saved: string | null = null;
  const start = () => startApplicationCoordinator(dir, {
    secrets: { async read() { return saved; }, async write(value) { saved = value; } },
    validateProvider: async () => {},
    startHost: async input => {
      const host = await startAssistantHost({ ...input, engine: { ...input.engine, modelInstance: createMockLanguageModel() } });
      return { ...host, agendaSource: { binding: "fixture", calendarId: "primary",
        async list() { return { events: [], complete: true, nextPageToken: null }; } } };
    }
  });
  let owner = await start();
  try {
    let client = await connectCoordinator(dir);
    await client.call("action", { name: "begin", value: {} });
    await client.call("action", { name: "provider", value: { baseURL: "https://example.invalid/v1", model: "mock", apiKey: "fixture-key" } });
    await client.call("action", { name: "start", value: {} });
    const initial = await client.catalog();
    const connectionId = initial.connections[0]!.id;
    const assistant = initial.runtimes.find(r => r.area === "assistant")!;
    const agenda = { projectId: assistant.projectId, date: "2026-12-15", timeZone: "UTC" };
    for (const workspace of [root + "/a", root + "/b"]) {
      await mkdir(workspace);
      await client.call("code-open", { workspace, connectionId });
      expect(await client.call("agenda", agenda)).toMatchObject({ connected: true, complete: true });
    }
    const projects = (await client.catalog()).projects;
    expect(projects.projects).toHaveLength(2);
    const first = projects.projects.find(p => p.id !== projects.active)!;
    await client.call("code-select", { id: first.id });
    const before = await client.catalog();
    expect(before.projects.active).toBe(first.id);
    expect(before.runtimes).toHaveLength(2);
    expect(before.runtimes).toContainEqual(assistant);
    expect(JSON.stringify(before)).not.toContain("fixture-key");
    await owner.close();
    owner = await start();
    client = await connectCoordinator(dir);
    const after = await client.catalog();
    expect(after.runtimes).toEqual(before.runtimes);
    expect(after.projects.active).toBe(first.id);
    expect(await client.call("agenda", agenda)).toMatchObject({ connected: true });
    expect(await client.call("shutdown-summary")).toMatchObject({
      runtimes: [{ area: "assistant", available: true }, { area: "code", available: true }]
    });
  } finally { await owner.close(); await rm(root, { recursive: true, force: true }); }
}, 30_000);
