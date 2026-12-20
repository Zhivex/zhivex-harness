import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { type FileDigest } from "./edit-contracts.js";
import { readRegularFileNoFollow } from "./file-security.js";
import { HarnessWorkspaceError } from "../../kernel/src/errors.js";
import { firstDisallowedControlBytes } from "./text-integrity.js";
import { HARD_IGNORES, isSensitiveName, isHardIgnored } from "./path-policy.js";
import { type StableFile, type WorkspaceOperations } from "./workspace-contracts.js";

export function lexicalPath(root: string, relativePath: string) {
  if (!relativePath || relativePath.includes("\0")) throw new HarnessWorkspaceError("The path must be a valid relative path.");
  const candidate = path.resolve(root, relativePath);
  if (!isInside(root, candidate)) throw new HarnessWorkspaceError(`The path escapes the workspace: ${relativePath}`);
  const relative = wirePath(path.relative(root, candidate));
  if (relative && isHardIgnored(relative)) {
    const blocked = relative.split("/").find((segment) => HARD_IGNORES.has(segment.toLowerCase()) || isSensitiveName(segment));
    throw new HarnessWorkspaceError(`The path is protected by the harness policy: ${blocked}`);
  }
  return candidate;
}

export async function safePath(
  workspace: Pick<WorkspaceOperations, "lexicalPath" | "root">,
  relativePath: string,
  options: { requireFile?: boolean; allowMissing?: boolean; skipLeafValidation?: boolean } = {}
) {
  const candidate = workspace.lexicalPath(relativePath);
  if (candidate === workspace.root && options.requireFile) throw new HarnessWorkspaceError("The workspace root is not a regular file.");
  const segments = path.relative(workspace.root, candidate).split(path.sep).filter(Boolean);
  let current = workspace.root;
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index] as string);
    const leaf = index === segments.length - 1;
    if (leaf && options.skipLeafValidation) continue;
    let entry;
    try {
      entry = await lstat(current);
    } catch (error) {
      if (options.allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT") {
        return { path: candidate, exists: false as const };
      }
      throw error;
    }
    if (entry.isSymbolicLink()) {
      throw new HarnessWorkspaceError(`The path resolves outside the workspace or through a symbolic link: ${relativePath}`);
    }
    if (!leaf && !entry.isDirectory()) throw new HarnessWorkspaceError(`A path ancestor is not a directory: ${relativePath}`);
    if (leaf && options.requireFile && !entry.isFile()) throw new HarnessWorkspaceError("The path does not point to a regular file.");
  }
  return { path: candidate, exists: true as const };
}

export async function readStableFile(
  workspace: Pick<WorkspaceOperations, "indexMetrics" | "safePath" | "root">,
  relativePath: string,
  allowBinary = true
): Promise<StableFile> {
  workspace.indexMetrics.stableFileReads += 1;
  const safe = await workspace.safePath(relativePath, { skipLeafValidation: true });
  const file = await readRegularFileNoFollow(safe.path, {
    label: "The file",
    maxBytes: MAX_FILE_BYTES
  });
  const { contents } = file;
  if (!allowBinary && contents.includes(0)) {
    const hit = firstDisallowedControlBytes(contents);
    const where = hit ? `: ${hit.label} at L${hit.line}` : "";
    throw new HarnessWorkspaceError(`The file appears to be binary and cannot be read as text${where}.`);
  }
  return {
    path: wirePath(path.relative(workspace.root, safe.path)),
    absolutePath: safe.path,
    contents,
    digest: digestBytes(contents),
    mode: file.stat.mode & 0o777
  };
}

export const MAX_FILE_BYTES = 1024 * 1024;
export const isInside = (root: string, candidate: string) => {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
};

export const wirePath = (value: string) => value.split(path.sep).join("/");
export const digestBytes = (value: string | Uint8Array): FileDigest =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`;
