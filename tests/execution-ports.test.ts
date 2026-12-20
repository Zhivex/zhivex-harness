import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createEnvironmentPatch, importPatch } from "../packages/core/src/execution/execution-patch.js";
import type { PatchTarget, SnapshotSource } from "../packages/core/src/execution/execution-ports.js";

test("OCI patch delivery checks all host paths before mutating through the target", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "zhx-patch-port-")));
  try {
    await writeFile(path.join(root, "a"), "first");
    await writeFile(path.join(root, "b"), "second");
    const base: SnapshotSource = { root, async listFiles() { return { files: [] }; } };
    const current: SnapshotSource = {
      root,
      async listFiles(_, { cursor }) {
        return cursor ? { files: [{ path: "b" }] } : { files: [{ path: "a" }], nextCursor: "second" };
      }
    };
    const patch = await createEnvironmentPatch("run", base, current, 1024, 2048);
    const calls: string[] = [];
    const unexpectedWrite = async (): Promise<never> => {
      calls.push("write");
      throw new Error("Unexpected host mutation");
    };
    const host: PatchTarget = {
      root,
      async inspectFile(file) {
        calls.push(file);
        if (file === "a") throw Object.assign(new Error("absent"), { code: "ENOENT" });
        return { digest: "already present", mode: 0o600 };
      },
      applyPatchWithModes: unexpectedWrite,
      quarantineFile: unexpectedWrite,
      restoreQuarantined: unexpectedWrite
    };
    await expect(importPatch("run", patch.patchId, host, base, current, 1024, 2048))
      .rejects.toThrow("Host patch target already exists: b");
    expect(calls).toEqual(["a", "b"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
