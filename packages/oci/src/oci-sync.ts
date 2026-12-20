import { createHash, randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { FileDigest } from "../../workspace/src/edit-contracts.js";
import { FileSizeLimitError, readRegularFileNoFollow } from "../../workspace/src/file-security.js";
import { MAX_SYNC_ENTRIES } from "./execution-config.js";
import { digest, isInside } from "./execution-artifacts.js";

export interface ValidatedSnapshot {
  entries: number;
  totalBytes: number;
  seal: FileDigest;
  metadataFingerprint: FileDigest;
}

const updateSnapshotMetadata = (
  target: ReturnType<typeof createHash>,
  kind: "directory" | "file",
  relative: string,
  entry: Stats
) => {
  target.update([
    kind,
    relative,
    entry.dev,
    entry.ino,
    entry.size,
    entry.mtimeMs,
    entry.ctimeMs,
    entry.mode & 0o777
  ].join("\0"));
  target.update("\0");
};

export const validateSynchronizedSnapshot = async (
  stagedRoot: string,
  previousRoot: string,
  maxWorkspaceBytes: number,
  maxFileWriteBytes: number
): Promise<ValidatedSnapshot> => {
  let entries = 0;
  let totalBytes = 0;
  const seal = createHash("sha256");
  const metadata = createHash("sha256");
  const visit = async (directory: string, relativeDirectory = "") => {
    const children = (await readdir(directory, { withFileTypes: true }))
      .sort((left, right) => left.name.localeCompare(right.name));
    for (const child of children) {
      const name = child.name;
      const relative = relativeDirectory ? `${relativeDirectory}/${name}` : name;
      const absolute = path.join(directory, name);
      if (!isInside(stagedRoot, absolute) || relative.length > 1_024) {
        throw new Error(`OCI workspace export contains an invalid path: ${relative}.`);
      }
      entries += 1;
      if (entries > MAX_SYNC_ENTRIES) {
        throw new Error(`OCI workspace export exceeds the ${MAX_SYNC_ENTRIES}-entry limit.`);
      }
      if (relative === "node_modules") {
        await rm(absolute, { recursive: true, force: true });
        continue;
      }
      if (child.isSymbolicLink()) {
        throw new Error(`OCI workspace export contains a symbolic link: ${relative}.`);
      }
      if (child.isDirectory()) {
        const directoryEntry = await lstat(absolute);
        if (directoryEntry.isSymbolicLink() || !directoryEntry.isDirectory()) {
          throw new Error(`OCI workspace export directory changed while it was being validated: ${relative}.`);
        }
        updateSnapshotMetadata(metadata, "directory", relative, directoryEntry);
        seal.update(`directory\0${relative}\0${directoryEntry.mode & 0o777}\0`);
        await visit(absolute, relative);
        continue;
      }
      if (!child.isFile()) {
        throw new Error(`OCI workspace export contains a special or linked file: ${relative}.`);
      }
      let file;
      try {
        file = await readRegularFileNoFollow(absolute, {
          label: `OCI workspace export file ${relative}`,
          maxBytes: maxWorkspaceBytes - totalBytes,
          requireSingleLink: true
        });
      } catch (error) {
        if (error instanceof FileSizeLimitError) {
          throw new Error(`OCI workspace export exceeds the ${maxWorkspaceBytes}-byte workspace limit.`);
        }
        throw error;
      }
      const contents = file.contents;
      const entry = file.stat;
      totalBytes += entry.size;
      if (totalBytes > maxWorkspaceBytes) {
        throw new Error(`OCI workspace export exceeds the ${maxWorkspaceBytes}-byte workspace limit.`);
      }
      const contentDigest = digest(contents);
      updateSnapshotMetadata(metadata, "file", relative, entry);
      seal.update(`file\0${relative}\0${entry.mode & 0o777}\0${entry.size}\0${contentDigest}\0`);
      if (entry.size > maxFileWriteBytes) {
        const previous = path.join(previousRoot, ...relative.split("/"));
        let unchanged = false;
        try {
          const previousFile = await readRegularFileNoFollow(previous, {
            label: `Previous OCI workspace file ${relative}`,
            maxBytes: entry.size
          });
          unchanged = previousFile.stat.size === entry.size && digest(previousFile.contents) === contentDigest;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (!unchanged) {
          throw new Error(`OCI command wrote a file above the ${maxFileWriteBytes}-byte limit: ${relative}.`);
        }
      }
    }
  };
  await visit(stagedRoot);
  return {
    entries,
    totalBytes,
    seal: `sha256:${seal.digest("hex")}`,
    metadataFingerprint: `sha256:${metadata.digest("hex")}`
  };
};

export const snapshotMetadataFingerprint = async (
  root: string,
  maxWorkspaceBytes: number
): Promise<FileDigest> => {
  let entries = 0;
  let totalBytes = 0;
  const metadata = createHash("sha256");
  const visit = async (directory: string, relativeDirectory = "") => {
    for (const name of (await readdir(directory)).sort()) {
      const relative = relativeDirectory ? `${relativeDirectory}/${name}` : name;
      if (relative === "node_modules") continue;
      const absolute = path.join(directory, name);
      if (!isInside(root, absolute) || relative.length > 1_024) {
        throw new Error(`OCI workspace snapshot contains an invalid path: ${relative}.`);
      }
      entries += 1;
      if (entries > MAX_SYNC_ENTRIES) {
        throw new Error(`OCI workspace snapshot exceeds the ${MAX_SYNC_ENTRIES}-entry limit.`);
      }
      const entry = await lstat(absolute);
      if (entry.isSymbolicLink()) {
        throw new Error(`OCI workspace snapshot contains a symbolic link: ${relative}.`);
      }
      if (entry.isDirectory()) {
        updateSnapshotMetadata(metadata, "directory", relative, entry);
        await visit(absolute, relative);
        continue;
      }
      if (!entry.isFile() || entry.nlink !== 1) {
        throw new Error(`OCI workspace snapshot contains a special or linked file: ${relative}.`);
      }
      totalBytes += entry.size;
      if (totalBytes > maxWorkspaceBytes) {
        throw new Error(`OCI workspace snapshot exceeds the ${maxWorkspaceBytes}-byte workspace limit.`);
      }
      updateSnapshotMetadata(metadata, "file", relative, entry);
    }
  };
  await visit(root);
  return `sha256:${metadata.digest("hex")}`;
};

export const replaceSnapshot = async (snapshotRoot: string, stagedRoot: string) => {
  const backupRoot = `${snapshotRoot}.${randomUUID()}.previous`;
  await rename(snapshotRoot, backupRoot);
  try {
    await rename(stagedRoot, snapshotRoot);
  } catch (error) {
    await rename(backupRoot, snapshotRoot).catch(() => undefined);
    throw error;
  }
  await rm(backupRoot, { recursive: true, force: true });
};
