import { boundedBatches } from "../../workspace/src/bounded-reads.js";
import { constants as fsConstants } from "node:fs";
import { chmod, copyFile, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { FileDigest } from "../../workspace/src/edit-contracts.js";
import { FileSizeLimitError, readRegularFileNoFollow, statRegularFileNoFollow } from "../../workspace/src/file-security.js";
import type { SnapshotSource } from "./execution-ports.js";
import { digest, isInside, privateDirectory } from "./execution-artifacts.js";

export interface SnapshotFile {
  path: string;
  digest: FileDigest;
  contents: Buffer;
  mode: number;
  bytes: number;
}

type SnapshotFileMetadata = Omit<SnapshotFile, "contents">;

export interface HarnessExecutionIoMetrics {
  // Cumulative for one acquired session and surfaced by environment_status.
  inventoryPasses: number;
  inventoryPages: number;
  verifiedContentReads: number;
  verifiedContentBytes: number;
  snapshotFiles: number;
  snapshotBytes: number;
  snapshotCloneFallbacks: number;
  containerStarts: number;
  containerReuses: number;
  workspacePublishes: number;
  workspaceExports: number;
}

const SNAPSHOT_INVENTORY_PAGE_SIZE = 5_000;
const COPY_ON_WRITE_UNSUPPORTED_CODES = new Set(["EINVAL", "ENOSYS", "ENOTSUP", "EOPNOTSUPP"]);

export const collectSnapshotInventory = async (
  workspace: SnapshotSource,
  maxWorkspaceBytes: number,
  metrics?: HarnessExecutionIoMetrics,
  maxEntries = Number.MAX_SAFE_INTEGER
): Promise<Map<string, SnapshotFileMetadata>> => {
  const files = new Map<string, SnapshotFileMetadata>();
  if (metrics) metrics.inventoryPasses += 1;
  let totalBytes = 0;
  let cursor: string | undefined;
  do {
    const page = await workspace.listFiles(".", {
      limit: SNAPSHOT_INVENTORY_PAGE_SIZE,
      includeDigests: false,
      ...(cursor ? { cursor } : {})
    });
    if (metrics) metrics.inventoryPages += 1;
    for await (const candidates of boundedBatches(page.files, async (file) => {
      const absolute = path.join(workspace.root, ...file.path.split("/"));
      if (!isInside(workspace.root, absolute)) throw new Error(`Snapshot file escaped its workspace: ${file.path}.`);
      if (await realpath(absolute) !== absolute) throw new Error("Snapshot inventory path traverses a symbolic link.");
      const entry = await statRegularFileNoFollow(absolute, { label: "Snapshot inventory file" });
      return { file, absolute, entry };
    }, 4)) {
      // Reserve the entire batch before allocating any contents. Each verified
      // read is capped at its reservation, so concurrent growth cannot exceed
      // the same aggregate byte budget enforced by the serial inventory.
      for (const { entry } of candidates) {
        if (entry.size > maxWorkspaceBytes - totalBytes) throw new FileSizeLimitError("Snapshot inventory file", maxWorkspaceBytes);
        totalBytes += entry.size;
      }
      for await (const batch of boundedBatches(candidates, async ({ file, absolute, entry }) => {
        const stable = await readRegularFileNoFollow(absolute, {
          label: "Snapshot inventory file", maxBytes: entry.size
        });
        if (stable.stat.dev !== entry.dev || stable.stat.ino !== entry.ino || stable.stat.size !== entry.size ||
            stable.stat.mtimeMs !== entry.mtimeMs || stable.stat.ctimeMs !== entry.ctimeMs) {
          throw new Error(`Snapshot inventory file changed while being read: ${file.path}.`);
        }
        return { path: file.path, digest: digest(stable.contents), mode: stable.stat.mode & 0o777, bytes: stable.contents.byteLength };
      }, 4)) for (const file of batch) {
        if (files.size >= maxEntries) throw new Error('Workspace snapshot entry limit exceeded.');
        files.set(file.path, file);
      }
    }
    cursor = page.nextCursor;
  } while (cursor);
  return files;
};

export const readSnapshotFile = async (
  workspace: Pick<SnapshotSource, "root">,
  expected: SnapshotFileMetadata,
  metrics?: HarnessExecutionIoMetrics,
  requireSingleLink = false
): Promise<SnapshotFile> => {
  // A fresh verified read binds copied/imported bytes to the inventory without
  // retaining every repository file in memory.
  const absolute = path.join(workspace.root, ...expected.path.split("/"));
  if (!isInside(workspace.root, absolute)) {
    throw new Error(`Snapshot file escaped its workspace: ${expected.path}.`);
  }
  if (await realpath(absolute) !== absolute) throw new Error("Snapshot source path traverses a symbolic link.");
  const file = await readRegularFileNoFollow(absolute, {
    label: `Snapshot source ${expected.path}`,
    maxBytes: expected.bytes,
    requireSingleLink
  });
  const { contents } = file;
  const entry = file.stat;
  const actualDigest = digest(contents);
  if (
    actualDigest !== expected.digest ||
    contents.byteLength !== expected.bytes ||
    (entry.mode & 0o777) !== expected.mode
  ) {
    throw new Error(`Snapshot source changed after inventory: ${expected.path}.`);
  }
  if (metrics) {
    metrics.verifiedContentReads += 1;
    metrics.verifiedContentBytes += contents.byteLength;
  }
  return { ...expected, contents };
};

const copySnapshotFile = async (
  source: string,
  target: string,
  metrics?: HarnessExecutionIoMetrics
) => {
  try {
    await copyFile(source, target, fsConstants.COPYFILE_FICLONE_FORCE);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!code || !COPY_ON_WRITE_UNSUPPORTED_CODES.has(code)) throw error;
    if (metrics) metrics.snapshotCloneFallbacks += 1;
    await copyFile(source, target);
  }
};

export const copyWorkspaceSnapshot = async (
  source: SnapshotSource,
  baseRoot: string,
  snapshotRoot: string,
  maxWorkspaceBytes: number,
  metrics?: HarnessExecutionIoMetrics
) => {
  const files = await collectSnapshotInventory(source, maxWorkspaceBytes, metrics);
  const totalBytes = [...files.values()].reduce((total, file) => total + file.bytes, 0);
  if (totalBytes > maxWorkspaceBytes) {
    throw new Error(`Workspace snapshot exceeds the ${maxWorkspaceBytes}-byte OCI limit.`);
  }
  for (const root of [baseRoot, snapshotRoot]) {
    await rm(root, { recursive: true, force: true });
    await privateDirectory(root);
  }
  for await (const _batch of boundedBatches([...files.values()], async (expected) => {
    const file = await readSnapshotFile(source, expected, metrics);
    const baseTarget = path.join(baseRoot, ...file.path.split("/"));
    const snapshotTarget = path.join(snapshotRoot, ...file.path.split("/"));
    await Promise.all([
      mkdir(path.dirname(baseTarget), { recursive: true, mode: 0o700 }),
      mkdir(path.dirname(snapshotTarget), { recursive: true, mode: 0o700 })
    ]);
    await writeFile(baseTarget, file.contents, { mode: file.mode });
    await chmod(baseTarget, file.mode);
    // copyFile preserves independent-file semantics; COPYFILE_FICLONE_FORCE only
    // makes the mutable workspace's starting copy COW when the filesystem allows it.
    await copySnapshotFile(baseTarget, snapshotTarget, metrics);
    await chmod(snapshotTarget, file.mode);
  }, 4)) { /* Each batch is drained before publication or cleanup. */ }
  if (metrics) {
    metrics.snapshotFiles += files.size;
    metrics.snapshotBytes += totalBytes;
  }
  return { files: files.size, bytes: totalBytes };
};
