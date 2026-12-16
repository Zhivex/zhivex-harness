import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as api from "../packages/core/src/index.js";
import { CliOciRuntimeAdapter } from "../packages/core/src/execution/execution-environment.js";
import { openCliSessionStore } from "../packages/core/src/persistence/sessions.js";
import { stateBackupBundleSchema } from "../packages/core/src/persistence/state-backup.js";
import { runHarness } from "../packages/core/src/runtime/run-harness.js";
import { Workspace } from "../packages/core/src/workspace/workspace.js";

test("core entry points share their constructors, schema and session alias", () => {
  expect(api.CliOciRuntimeAdapter).toBe(CliOciRuntimeAdapter);
  expect(api.Workspace).toBe(Workspace);
  expect(api.openSessionStore).toBe(openCliSessionStore);
  expect(api.stateBackupBundleSchema).toBe(stateBackupBundleSchema);
  expect(api.runHarness).toBe(runHarness);
});

test("workspace reads and edits reject escapes with the public error and leave no audit entry", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "core-facade-"));
  try {
    const workspace = await api.Workspace.open(root);
    expect(workspace).toBeInstanceOf(Workspace);
    await expect(workspace.readFile("../outside")).rejects.toBeInstanceOf(api.HarnessWorkspaceError);
    await expect(workspace.writeFile("../outside", "denied")).rejects.toBeInstanceOf(api.HarnessWorkspaceError);
    expect(workspace.mutationAudit()).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
