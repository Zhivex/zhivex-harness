import { withWorkspaceMutation } from "./workspace-mutation-lock.js";
import { replacementEditSchema, type ReplacementEdit } from "./replacement-edits.js";
import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { validateEditProposal, type ApplyEditProposalInput, type ApplyPatchResult, type FileDigest } from "./edit-contracts.js";
import { readRegularFileNoFollow } from "./file-security.js";
import { HarnessWorkspaceError } from "../../kernel/src/errors.js";
import { binaryAfterEditMessage, textGuards } from "./text-integrity.js";
import { type StableFile, type WorkspaceOperations } from "./workspace-contracts.js";
import { MAX_FILE_BYTES, isInside, wirePath, digestBytes } from "./workspace-paths.js";

export async function secureWorkspaceDirectory(root: string, directory: string, mode = 0o755) {
  const resolvedInput = path.resolve(directory);
  if (!isInside(root, resolvedInput)) {
    throw new HarnessWorkspaceError("A mutation directory escapes the workspace.");
  }
  const segments = path.relative(root, resolvedInput).split(path.sep).filter(Boolean);
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    try {
      const entry = await lstat(current);
      if (entry.isSymbolicLink()) throw new HarnessWorkspaceError("A mutation directory must not contain a symbolic link.");
      if (!entry.isDirectory()) throw new HarnessWorkspaceError("A mutation directory contains a non-directory entry.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      try {
        await mkdir(current, { mode });
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== "EEXIST") throw mkdirError;
        const raced = await lstat(current);
        if (raced.isSymbolicLink() || !raced.isDirectory()) {
          throw new HarnessWorkspaceError("A mutation directory changed during creation.");
        }
      }
    }
  }
  const canonical = await realpath(current);
  if (!isInside(root, canonical)) throw new HarnessWorkspaceError("A mutation directory resolves outside the workspace.");
  return canonical;
}

export async function stageFile(
  workspace: Pick<WorkspaceOperations, "secureWorkspaceDirectory">,
  target: string,
  contents: string | Uint8Array,
  mode: number
) {
  const directory = await workspace.secureWorkspaceDirectory(path.dirname(target));
  const temporary = path.join(directory, `.${path.basename(target)}.zhivex-${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", mode);
  try {
    await handle.writeFile(contents);
    await handle.chmod(mode);
    await handle.sync();
  } catch (error) {
    await handle.close();
    await unlink(temporary).catch(() => {});
    throw error;
  }
  await handle.close();
  return temporary;
}

export async function previewPatch(
  workspace: Pick<WorkspaceOperations, "safePath" | "readStableFile">,
  input: ApplyEditProposalInput
) {
  const proposal = validateEditProposal(input);
  const files: Array<{path: string; expectedDigest: FileDigest | null; before: string | null; after: string; afterDigest: FileDigest}> = [];
  let bytes = 0;
  for (const change of proposal.changes) {
    const safe = await workspace.safePath(change.path, { allowMissing: true });
    let before: string | null = null;
    if (change.expectedDigest === null) {
      if (safe.exists) throw new HarnessWorkspaceError(`The patch target already exists: ${change.path}.`);
    } else {
      const file = await workspace.readStableFile(change.path, false);
      if (file.digest !== change.expectedDigest) throw new HarnessWorkspaceError(`Stale patch rejected for ${change.path}.`);
      try { before = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(file.contents); }
      catch { throw new HarnessWorkspaceError("Preview requires valid UTF-8 text."); }
    }
    bytes += Buffer.byteLength(before ?? "") + Buffer.byteLength(change.content);
    if (bytes > 4 * 1024 * 1024) throw new HarnessWorkspaceError("Preview exceeds the complete-content byte limit.");
    files.push({path: change.path, expectedDigest: change.expectedDigest, before, after: change.content, afterDigest: digestBytes(Buffer.from(change.content))});
  }
  return {proposalId: proposal.proposalId, files};
}

export async function replacementChanges(
  workspace: Pick<WorkspaceOperations, "readStableFile">,
  input: ReplacementEdit
) {
  const edit = replacementEditSchema.parse(input);
  const file = await workspace.readStableFile(edit.path, false);
  if (file.digest !== edit.expectedDigest) throw new HarnessWorkspaceError(`Stale patch rejected for ${edit.path}.`);
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(file.contents); }
  catch { throw new HarnessWorkspaceError("Replacement requires valid UTF-8 text."); }
  const position = text.indexOf(edit.oldText);
  if (position < 0 || text.indexOf(edit.oldText, position + 1) >= 0) {
    throw new HarnessWorkspaceError("Replacement requires exactly one literal match; include more surrounding context.");
  }
  return [{
    path: edit.path,
    expectedDigest: edit.expectedDigest,
    content: text.slice(0, position) + edit.newText + text.slice(position + edit.oldText.length)
  }];
}

export async function applyPatchWithModesLocked(
  workspace: Pick<WorkspaceOperations, "checkAuditCapacity" | "safePath" | "readStableFile" | "stageFile" | "invalidateWorkspaceIndex" | "audit">,
  input: ApplyEditProposalInput,
  modes: ReadonlyMap<string, { beforeMode?: number; afterMode: number }>,
  assertActive?: () => Promise<void>,
  host: { allowControlBytes?: boolean } = {}
): Promise<ApplyPatchResult> {
  const proposal = validateEditProposal(input);
  workspace.checkAuditCapacity(proposal.changes.length);
  const targetPaths = new Set(proposal.changes.map((change) => change.path));
  for (const [targetPath, binding] of modes) {
    if (!targetPaths.has(targetPath)) {
      throw new HarnessWorkspaceError(`Patch mode binding has no matching content target: ${targetPath}.`);
    }
    for (const [label, mode] of [["before", binding.beforeMode], ["after", binding.afterMode]] as const) {
      if (mode !== undefined && (!Number.isSafeInteger(mode) || mode < 0 || mode > 0o777)) {
        throw new HarnessWorkspaceError(`Patch ${label} mode must be an integer between 0 and 0777: ${targetPath}.`);
      }
    }
  }
  const ordered = [...proposal.changes].sort((a, b) => a.path < b.path ? -1 : 1);
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1];
    const current = ordered[index];
    if (previous && current && current.path.startsWith(`${previous.path}/`)) {
      throw new HarnessWorkspaceError(`Patch targets conflict as ancestor and descendant: ${previous.path}, ${current.path}.`);
    }
  }
  const prepared: Array<{
    change: (typeof proposal.changes)[number];
    target: string;
    before?: StableFile;
    modeBinding?: { beforeMode?: number; afterMode: number };
    temporary: string;
  }> = [];
  try {
    for (const change of proposal.changes) {
      const safe = await workspace.safePath(change.path, { allowMissing: true });
      const modeBinding = modes.get(change.path);
      let before: StableFile | undefined;
      if (change.expectedDigest === null) {
        if (safe.exists) throw new HarnessWorkspaceError(`The patch target already exists: ${change.path}.`);
        if (modeBinding?.beforeMode !== undefined) {
          throw new HarnessWorkspaceError(`Create-only patch mode binding cannot declare a before mode: ${change.path}.`);
        }
      } else {
        if (!safe.exists) throw new HarnessWorkspaceError(`The patch target no longer exists: ${change.path}.`);
        before = await workspace.readStableFile(change.path);
        if (before.digest !== change.expectedDigest) {
          throw new HarnessWorkspaceError(`Stale patch rejected for ${change.path}: expected ${change.expectedDigest}, found ${before.digest}.`);
        }
        if (modeBinding?.beforeMode !== undefined && before.mode !== modeBinding.beforeMode) {
          throw new HarnessWorkspaceError(`Stale patch mode rejected for ${change.path}: expected ${modeBinding.beforeMode.toString(8)}, found ${before.mode.toString(8)}.`);
        }
      }
      textGuards.beforeWrite(change.content, host.allowControlBytes === true);
      const temporary = await workspace.stageFile(
        safe.path,
        change.content,
        modeBinding?.afterMode ?? before?.mode ?? 0o644
      );
      prepared.push({
        change,
        target: safe.path,
        ...(before ? { before } : {}),
        ...(modeBinding ? { modeBinding } : {}),
        temporary
      });
    }
  } catch (error) {
    await Promise.all(prepared.map((item) => unlink(item.temporary).catch(() => {})));
    throw error;
  }
  const committed: typeof prepared = [];
  try {
    for (const item of prepared) {
      await workspace.safePath(item.change.path, { allowMissing: item.change.expectedDigest === null });
      if (item.before) {
        const current = await workspace.readStableFile(item.change.path);
        if (current.digest !== item.change.expectedDigest) throw new HarnessWorkspaceError(`Stale patch rejected for ${item.change.path}.`);
        if (item.modeBinding?.beforeMode !== undefined && current.mode !== item.modeBinding.beforeMode) {
          throw new HarnessWorkspaceError(`Stale patch mode rejected for ${item.change.path}.`);
        }
        await assertActive?.();
        await rename(item.temporary, item.target);
      } else {
        try {
          await assertActive?.();
          await link(item.temporary, item.target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            throw new HarnessWorkspaceError(`The patch target was created concurrently: ${item.change.path}.`);
          }
          throw error;
        }
        await unlink(item.temporary);
      }
      committed.push(item);
      const published = await readRegularFileNoFollow(item.target, {
        label: "The published file",
        maxBytes: MAX_FILE_BYTES
      });
      const corrupt = textGuards.afterWrite(published.contents, host.allowControlBytes === true);
      if (corrupt) throw new HarnessWorkspaceError(binaryAfterEditMessage(corrupt));
      await assertActive?.();
    }
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    for (const item of [...committed].reverse()) {
      try {
        if (item.before) {
          const rollback = await workspace.stageFile(item.target, item.before.contents, item.before.mode);
          await rename(rollback, item.target);
        } else {
          await unlink(item.target);
        }
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    await Promise.all(prepared.map((item) => unlink(item.temporary).catch(() => {})));
    if (rollbackErrors.length) throw new AggregateError([error, ...rollbackErrors], "Patch failed and rollback was incomplete.");
    throw error;
  }
  workspace.invalidateWorkspaceIndex();
  const changes = await workspace.audit(prepared.map(item => ({
    operation: item.before ? "update" : "create",
    path: item.change.path,
    ...(item.before ? { beforeDigest: item.before.digest } : {}),
    afterDigest: digestBytes(item.change.content)
  })));
  return { proposalId: proposal.proposalId, changes };
}

export async function readBinaryFile(
  workspace: Pick<WorkspaceOperations, "safePath" | "root">,
  relativePath: string,
  maxBytes = 8 * 1024 * 1024
): Promise<{ path: string; contents: Buffer; digest: FileDigest; size: number }> {
  const safe = await workspace.safePath(relativePath, { skipLeafValidation: true });
  const file = await readRegularFileNoFollow(safe.path, {
    label: "The file",
    maxBytes
  });
  return {
    path: wirePath(path.relative(workspace.root, safe.path)),
    contents: file.contents,
    digest: digestBytes(file.contents),
    size: file.contents.byteLength
  };
}

export async function writeBinaryFile(
  workspace: Pick<WorkspaceOperations, "root" | "safePath" | "stageFile" | "readBinaryFile" | "invalidateWorkspaceIndex" | "audit">,
  relativePath: string,
  contents: Uint8Array,
  expectedDigest: FileDigest | null = null,
  maxBytes = 16 * 1024 * 1024
): Promise<{ path: string; bytes: number; digest: FileDigest; overwritten: boolean }> {
  if (contents.byteLength > maxBytes) {
    throw new HarnessWorkspaceError(`Output file exceeds the ${maxBytes}-byte limit.`);
  }
  return withWorkspaceMutation(workspace.root, async () => {
    const safe = await workspace.safePath(relativePath, { allowMissing: true });
    let before: { digest: FileDigest; mode: number } | undefined;
    if (safe.exists) {
      const current = await readRegularFileNoFollow(safe.path, { label: "The target file", maxBytes });
      const currentDigest = digestBytes(current.contents);
      if (expectedDigest === null) {
        throw new HarnessWorkspaceError(`Cannot create ${relativePath}: the file already exists. Pass expectedDigest to overwrite.`);
      }
      if (currentDigest !== expectedDigest) {
        throw new HarnessWorkspaceError(`Stale digest rejected for ${relativePath}.`);
      }
      before = { digest: currentDigest, mode: current.stat.mode & 0o777 };
    } else if (expectedDigest !== null) {
      throw new HarnessWorkspaceError(`Cannot overwrite ${relativePath}: the file does not exist.`);
    }
    const temporary = await workspace.stageFile(safe.path, contents, before?.mode ?? 0o644);
    try {
      if (before) {
        const current = await workspace.readBinaryFile(relativePath, maxBytes);
        if (current.digest !== before.digest) {
          throw new HarnessWorkspaceError(`Stale digest rejected for ${relativePath}.`);
        }
        await rename(temporary, safe.path);
      } else {
        try {
          await link(temporary, safe.path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            throw new HarnessWorkspaceError(`The target file was created concurrently: ${relativePath}.`);
          }
          throw error;
        }
        await unlink(temporary);
      }
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw error;
    }
    const normalized = wirePath(path.relative(workspace.root, safe.path));
    const afterDigest = digestBytes(contents);
    workspace.invalidateWorkspaceIndex();
    await workspace.audit([{
      operation: before ? "update" : "create",
      path: normalized,
      ...(before ? { beforeDigest: before.digest } : {}),
      afterDigest
    }]);
    return { path: normalized, bytes: contents.byteLength, digest: afterDigest, overwritten: Boolean(before) };
  });
}
