import { boundedBatches } from "./bounded-reads.js";
import { type Stats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { type FileDigest } from "./edit-contracts.js";
import { readRegularFileNoFollow, statRegularFileNoFollow, UnsafeFileTypeError } from "./file-security.js";
import { HarnessWorkspaceError } from "../../kernel/src/errors.js";
import { isHardIgnored } from "./path-policy.js";
import {
  type IgnoreRule,
  type CollectedFile,
  type EntryFingerprint,
  type WorkspaceIndex,
  type WorkspaceOperations
} from "./workspace-contracts.js";
import { MAX_FILE_BYTES, wirePath, digestBytes } from "./workspace-paths.js";

export function fingerprint(
  relativePath: string,
  kind: EntryFingerprint["kind"],
  entry: Stats,
  digest?: FileDigest
): EntryFingerprint {
  return {
    path: relativePath || ".",
    kind,
    dev: entry.dev,
    ino: entry.ino,
    size: entry.size,
    mtimeMs: entry.mtimeMs,
    ctimeMs: entry.ctimeMs,
    ...(digest ? { digest } : {})
  };
}

export function sameFingerprint(entry: Stats, fingerprint: EntryFingerprint) {
  return entry.dev === fingerprint.dev && entry.ino === fingerprint.ino && entry.size === fingerprint.size &&
    entry.mtimeMs === fingerprint.mtimeMs && entry.ctimeMs === fingerprint.ctimeMs;
}

export async function rulesForDirectory(
  workspace: Pick<WorkspaceOperations, "fingerprint" | "root">,
  directory: string,
  base: string,
  inherited: readonly IgnoreRule[],
  ignoreFiles: EntryFingerprint[]
) {
  const rules = [...inherited];
  for (const filename of IGNORE_FILES) {
    try {
      const ignorePath = path.join(directory, filename);
      const inspected = await statRegularFileNoFollow(ignorePath, { label: "The ignore file" });
      if (inspected.size > MAX_FILE_BYTES) {
        ignoreFiles.push(workspace.fingerprint(wirePath(path.relative(workspace.root, ignorePath)), "ignore-file", inspected));
        continue;
      }
      const file = await readRegularFileNoFollow(ignorePath, {
        label: "The ignore file",
        maxBytes: MAX_FILE_BYTES
      });
      const digest = digestBytes(file.contents);
      ignoreFiles.push(workspace.fingerprint(wirePath(path.relative(workspace.root, ignorePath)), "ignore-file", file.stat, digest));
      rules.push(...parseIgnoreRules(file.contents.toString("utf8"), base));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof UnsafeFileTypeError)) throw error;
    }
  }
  return rules;
}

export async function collectFiles(
  workspace: Pick<WorkspaceOperations, "root" | "fingerprint" | "rulesForDirectory">,
  version: string
): Promise<WorkspaceIndex> {
  const files: CollectedFile[] = [];
  const directories: EntryFingerprint[] = [];
  const ignoreFiles: EntryFingerprint[] = [];
  // A shared breadth-first queue bounds the entire traversal, including deep
  // trees. Recursive Promise.all would multiply concurrency at each level.
  let pending: { directory: string; base: string; inherited: readonly IgnoreRule[] }[] = [
    { directory: workspace.root, base: "", inherited: [] }
  ];
  while (pending.length) {
    const next: typeof pending = [];
    for await (const batch of boundedBatches(pending, async ({ directory, base, inherited }) => {
      const directoryEntry = await lstat(directory);
      if (directoryEntry.isSymbolicLink() || !directoryEntry.isDirectory()) {
        throw new HarnessWorkspaceError(`A workspace directory changed while it was being indexed: ${base || "."}`);
      }
      directories.push(workspace.fingerprint(base, "directory", directoryEntry));
      const rules = await workspace.rulesForDirectory(directory, base, inherited, ignoreFiles);
      const children: typeof pending = [];
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const relative = base ? `${base}/${entry.name}` : entry.name;
        if (isHardIgnored(relative) || entry.isSymbolicLink() || isIgnoredByRules(relative, entry.isDirectory(), rules)) continue;
        if (entry.isDirectory()) children.push({ directory: path.join(directory, entry.name), base: relative, inherited: rules });
        else if (entry.isFile()) files.push({ path: relative });
      }
      return children;
    })) for (const children of batch) next.push(...children);
    pending = next;
  }
  directories.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  ignoreFiles.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { version, files, directories, ignoreFiles };
}

export async function isWorkspaceIndexFresh(
  workspace: Pick<WorkspaceOperations, "root" | "sameFingerprint">,
  index: WorkspaceIndex
) {
  try {
    for await (const batch of boundedBatches(index.directories, async (fingerprint) => {
      const absolute = fingerprint.path === "." ? workspace.root : path.join(workspace.root, fingerprint.path);
      const entry = await lstat(absolute);
      return !entry.isSymbolicLink() && entry.isDirectory() && workspace.sameFingerprint(entry, fingerprint);
    })) if (batch.some((fresh) => !fresh)) return false;
    for await (const batch of boundedBatches(index.ignoreFiles, async (fingerprint) => {
      const absolute = path.join(workspace.root, fingerprint.path);
      if (fingerprint.digest) {
        const file = await readRegularFileNoFollow(absolute, {
          label: "The ignore file",
          maxBytes: MAX_FILE_BYTES
        });
        return workspace.sameFingerprint(file.stat, fingerprint) && digestBytes(file.contents) === fingerprint.digest;
      }
      const inspected = await statRegularFileNoFollow(absolute, { label: "The ignore file" });
      return workspace.sameFingerprint(inspected, fingerprint);
    })) if (batch.some((fresh) => !fresh)) return false;
    return true;
  } catch {
    return false;
  }
}

const IGNORE_FILES = [".gitignore", ".zhivex-harnessignore"] as const;
const escapeRegex = (value: string) => value.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
const globRegex = (pattern: string) => {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index] ?? "";
    if (character === "*") {
      if (pattern[index + 1] === "*") {
        index += 1;
        if (pattern[index + 1] === "/") {
          index += 1;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (character === "?") {
      source += "[^/]";
    } else {
      source += escapeRegex(character);
    }
  }
  return source;
};

const parseIgnoreRules = (contents: string, base: string): IgnoreRule[] => {
  const rules: IgnoreRule[] = [];
  for (const rawLine of contents.split(/\r?\n/)) {
    let line = rawLine.trimEnd();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("\\#") || line.startsWith("\\!")) line = line.slice(1);
    const negated = line.startsWith("!");
    if (negated) line = line.slice(1);
    if (!line) continue;
    const directoryOnly = line.endsWith("/");
    if (directoryOnly) line = line.slice(0, -1);
    const anchored = line.startsWith("/");
    if (anchored) line = line.slice(1);
    if (!line) continue;
    const source = globRegex(line);
    rules.push({
      base,
      negated,
      directoryOnly,
      regex: anchored || line.includes("/") ? new RegExp(`^${source}$`) : new RegExp(`(?:^|/)${source}$`)
    });
  }
  return rules;
};

const isIgnoredByRules = (relativePath: string, isDirectory: boolean, rules: readonly IgnoreRule[]) => {
  let ignored = false;
  for (const rule of rules) {
    if (rule.directoryOnly && !isDirectory) continue;
    const local = rule.base
      ? relativePath === rule.base
        ? ""
        : relativePath.startsWith(`${rule.base}/`)
          ? relativePath.slice(rule.base.length + 1)
          : undefined
      : relativePath;
    if (local && rule.regex.test(local)) ignored = !rule.negated;
  }
  return ignored;
};
