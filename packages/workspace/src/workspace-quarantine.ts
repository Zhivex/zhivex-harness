import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";
import {
  moveFileInputSchema,
  quarantineFileInputSchema,
  restoreFileInputSchema,
  type MoveFileInput,
  type MoveFileResult,
  type QuarantineFileInput,
  type QuarantineFileResult,
  type RestoreFileInput,
  type RestoreFileResult
} from "./edit-contracts.js";
import { readRegularFileNoFollow } from "./file-security.js";
import { HarnessWorkspaceError } from "../../kernel/src/errors.js";
import { type QuarantineManifest, type WorkspaceOperations } from "./workspace-contracts.js";
import { MAX_FILE_BYTES, isInside, digestBytes } from "./workspace-paths.js";

export async function moveFileLocked(
  workspace: Pick<WorkspaceOperations, "checkAuditCapacity" | "readStableFile" | "safePath" | "secureWorkspaceDirectory" | "invalidateWorkspaceIndex" | "audit">,
  input: MoveFileInput
): Promise<MoveFileResult> {
  const parsed = moveFileInputSchema.parse(input);
  workspace.checkAuditCapacity();
  const source = await workspace.readStableFile(parsed.source);
  if (source.digest !== parsed.expectedDigest) throw new HarnessWorkspaceError(`Stale move rejected for ${parsed.source}.`);
  const destination = await workspace.safePath(parsed.destination, { allowMissing: true });
  if (destination.exists) throw new HarnessWorkspaceError(`Move destination already exists: ${parsed.destination}.`);
  await workspace.secureWorkspaceDirectory(path.dirname(destination.path));
  const destinationRecheck = await workspace.safePath(parsed.destination, { allowMissing: true });
  if (destinationRecheck.exists) throw new HarnessWorkspaceError(`Move destination already exists: ${parsed.destination}.`);
  if ((await workspace.readStableFile(parsed.source)).digest !== parsed.expectedDigest) throw new HarnessWorkspaceError(`Stale move rejected for ${parsed.source}.`);
  let linked = false;
  try {
    await link(source.absolutePath, destination.path);
    linked = true;
    const linkedFile = await workspace.readStableFile(parsed.destination);
    if (linkedFile.digest !== source.digest) {
      throw new HarnessWorkspaceError(`Move destination changed before commit: ${parsed.destination}.`);
    }
    await unlink(source.absolutePath);
  } catch (error) {
    if (linked) await unlink(destination.path).catch(() => {});
    throw error;
  }
  workspace.invalidateWorkspaceIndex();
  const audit = (await workspace.audit([{ operation: "move", path: parsed.source, destination: parsed.destination, beforeDigest: source.digest, afterDigest: source.digest }]))[0]!;
  return { source: parsed.source, destination: parsed.destination, digest: source.digest, audit };
}

export async function secureQuarantineDirectory(root: string, create: boolean) {
  const segments = [".zhivex-harness", "quarantine"];
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    try {
      const entry = await lstat(current);
      if (entry.isSymbolicLink()) {
        throw new HarnessWorkspaceError("Harness quarantine must not resolve through a symbolic link.");
      }
      if (!entry.isDirectory()) {
        throw new HarnessWorkspaceError("Harness quarantine path contains a non-directory entry.");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !create) throw error;
      try {
        await mkdir(current, { mode: 0o700 });
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== "EEXIST") throw mkdirError;
        const racedEntry = await lstat(current);
        if (racedEntry.isSymbolicLink() || !racedEntry.isDirectory()) {
          throw new HarnessWorkspaceError("Harness quarantine path changed during creation.");
        }
      }
    }
  }
  const resolved = await realpath(current);
  if (!isInside(root, resolved)) throw new HarnessWorkspaceError("Harness quarantine resolves outside the workspace.");
  return resolved;
}

export async function writeManifest(
  workspace: Pick<WorkspaceOperations, "secureQuarantineDirectory" | "stageFile">,
  manifest: QuarantineManifest
) {
  const directory = await workspace.secureQuarantineDirectory(true);
  const target = path.join(directory, `${manifest.quarantineId}.json`);
  const temporary = await workspace.stageFile(target, `${JSON.stringify(manifest, null, 2)}\n`, 0o600);
  await rename(temporary, target);
}

export async function readInternalRegularFile(target: string, label: string, maxBytes: number) {
  return await readRegularFileNoFollow(target, { label, maxBytes });
}

export async function quarantineFileLocked(
  workspace: Pick<WorkspaceOperations, "checkAuditCapacity" | "readStableFile" | "secureQuarantineDirectory" | "readInternalRegularFile" | "writeManifest" | "invalidateWorkspaceIndex" | "audit">,
  input: QuarantineFileInput,
  assertActive?: () => Promise<void>
): Promise<QuarantineFileResult> {
  const parsed = quarantineFileInputSchema.parse(input);
  workspace.checkAuditCapacity();
  const source = await workspace.readStableFile(parsed.path);
  if (source.digest !== parsed.expectedDigest) throw new HarnessWorkspaceError(`Stale quarantine rejected for ${parsed.path}.`);
  const quarantineId = `${Date.now()}-${randomUUID()}`;
  const directory = await workspace.secureQuarantineDirectory(true);
  const dataPath = path.join(directory, `${quarantineId}.data`);
  if ((await workspace.readStableFile(parsed.path)).digest !== parsed.expectedDigest) throw new HarnessWorkspaceError(`Stale quarantine rejected for ${parsed.path}.`);
  await link(source.absolutePath, dataPath);
  if (digestBytes((await workspace.readInternalRegularFile(dataPath, "Quarantine payload", MAX_FILE_BYTES)).contents) !== source.digest) {
    await unlink(dataPath).catch(() => {});
    throw new HarnessWorkspaceError(`Quarantine payload changed before commit: ${parsed.path}.`);
  }
  const manifest: QuarantineManifest = {
    schemaVersion: 1,
    quarantineId,
    originalPath: parsed.path,
    digest: source.digest,
    mode: source.mode,
    status: "quarantined",
    createdAt: new Date().toISOString()
  };
  try {
    await workspace.writeManifest(manifest);
    await assertActive?.();
    await unlink(source.absolutePath);
  } catch (error) {
    await unlink(dataPath).catch(() => {});
    await unlink(path.join(directory, `${quarantineId}.json`)).catch(() => {});
    throw error;
  }
  workspace.invalidateWorkspaceIndex();
  const audit = (await workspace.audit([{ operation: "quarantine", path: parsed.path, beforeDigest: source.digest, quarantineId }]))[0]!;
  return { quarantineId, path: parsed.path, digest: source.digest, audit };
}

export async function readRestorableQuarantine(
  workspace: Pick<WorkspaceOperations, "secureQuarantineDirectory" | "readInternalRegularFile">,
  quarantineId: string
) {
  const directory = await workspace.secureQuarantineDirectory(false);
  let manifest: QuarantineManifest;
  try {
    const manifestFile = await workspace.readInternalRegularFile(
      path.join(directory, `${quarantineId}.json`),
      "Quarantine manifest",
      64 * 1024
    );
    manifest = JSON.parse(manifestFile.contents.toString("utf8")) as QuarantineManifest;
  } catch {
    throw new HarnessWorkspaceError(`Quarantine entry was not found: ${quarantineId}.`);
  }
  if (manifest.schemaVersion !== 1 || manifest.quarantineId !== quarantineId || manifest.status !== "quarantined") {
    throw new HarnessWorkspaceError(`Quarantine entry is not restorable: ${quarantineId}.`);
  }
  const dataPath = path.join(directory, `${quarantineId}.data`);
  const dataFile = await workspace.readInternalRegularFile(dataPath, "Quarantine payload", MAX_FILE_BYTES);
  const digest = digestBytes(dataFile.contents);
  if (digest !== manifest.digest) {
    throw new HarnessWorkspaceError(`Quarantine digest mismatch: ${quarantineId}.`);
  }
  return { manifest, dataPath, dataFile, digest };
}

export async function previewRestore(
  workspace: Pick<WorkspaceOperations, "readRestorableQuarantine" | "safePath">,
  input: unknown
) {
  const parsed = restoreFileInputSchema.parse(input);
  const quarantined = await workspace.readRestorableQuarantine(parsed.quarantineId);
  if (parsed.expectedDigest !== quarantined.digest) {
    throw new HarnessWorkspaceError(`Quarantine digest mismatch: ${parsed.quarantineId}.`);
  }
  const destination = await workspace.safePath(parsed.destination, { allowMissing: true });
  if (destination.exists) throw new HarnessWorkspaceError(`Restore destination already exists: ${parsed.destination}.`);
  let after: string;
  try { after = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(quarantined.dataFile.contents); }
  catch { throw new HarnessWorkspaceError("Preview requires valid UTF-8 text."); }
  return {
    proposalId: parsed.expectedDigest,
    files: [{
      path: parsed.destination,
      expectedDigest: parsed.expectedDigest,
      before: null,
      after,
      afterDigest: quarantined.digest,
      operation: "restore" as const
    }]
  };
}

export async function restoreQuarantinedLocked(
  workspace: Pick<WorkspaceOperations, "checkAuditCapacity" | "readRestorableQuarantine" | "safePath" | "secureWorkspaceDirectory" | "readInternalRegularFile" | "writeManifest" | "invalidateWorkspaceIndex" | "audit">,
  input: RestoreFileInput
): Promise<RestoreFileResult> {
  const parsed = restoreFileInputSchema.parse(input);
  workspace.checkAuditCapacity();
  const quarantined = await workspace.readRestorableQuarantine(parsed.quarantineId);
  if (parsed.expectedDigest !== quarantined.digest) {
    throw new HarnessWorkspaceError(`Quarantine digest mismatch: ${parsed.quarantineId}.`);
  }
  const { manifest, dataPath, dataFile, digest } = quarantined;
  const destinationPath = parsed.destination;
  const destination = await workspace.safePath(destinationPath, { allowMissing: true });
  if (destination.exists) throw new HarnessWorkspaceError(`Restore destination already exists: ${destinationPath}.`);
  await workspace.secureWorkspaceDirectory(path.dirname(destination.path));
  const destinationRecheck = await workspace.safePath(destinationPath, { allowMissing: true });
  if (destinationRecheck.exists) throw new HarnessWorkspaceError(`Restore destination already exists: ${destinationPath}.`);
  const dataRecheck = await lstat(dataPath);
  if (dataRecheck.isSymbolicLink() || !dataRecheck.isFile() || dataRecheck.dev !== dataFile.stat.dev ||
    dataRecheck.ino !== dataFile.stat.ino || dataRecheck.size !== dataFile.stat.size ||
    dataRecheck.mtimeMs !== dataFile.stat.mtimeMs) {
    throw new HarnessWorkspaceError("Quarantine payload changed before restore commit.");
  }
  await link(dataPath, destination.path);
  const linkedDestination = await workspace.readInternalRegularFile(destination.path, "Restore destination", MAX_FILE_BYTES);
  if (linkedDestination.stat.dev !== dataFile.stat.dev || linkedDestination.stat.ino !== dataFile.stat.ino ||
    digestBytes(linkedDestination.contents) !== digest) {
    await unlink(destination.path).catch(() => {});
    throw new HarnessWorkspaceError("Restore destination did not match the quarantined payload.");
  }
  const restoredManifest: QuarantineManifest = {
    ...manifest,
    status: "restored",
    restoredAt: new Date().toISOString(),
    restoredPath: destinationPath
  };
  try {
    await workspace.writeManifest(restoredManifest);
  } catch (error) {
    await unlink(destination.path).catch(() => {});
    throw error;
  }
  try {
    await unlink(dataPath);
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    try {
      await workspace.writeManifest(manifest);
    } catch (rollbackError) {
      rollbackErrors.push(rollbackError);
    }
    try {
      await unlink(destination.path);
    } catch (rollbackError) {
      rollbackErrors.push(rollbackError);
    }
    throw rollbackErrors.length
      ? new AggregateError([error, ...rollbackErrors], "Restore failed and rollback was incomplete.")
      : error;
  }
  workspace.invalidateWorkspaceIndex();
  const audit = (await workspace.audit([{ operation: "restore", path: destinationPath, afterDigest: digest, quarantineId: parsed.quarantineId }]))[0]!;
  return { quarantineId: parsed.quarantineId, path: destinationPath, digest, audit };
}
