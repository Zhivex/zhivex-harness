import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  AgentExecutionEnvironmentAcquireRequest,
  AgentExecutionEnvironmentBinding,
  AgentStatus
} from "@zhivex-ai/agents";
import type { FileDigest } from "../../workspace/src/edit-contracts.js";
import { readRegularFileNoFollow } from "../../workspace/src/file-security.js";
import { HARNESS_EXECUTION_ARTIFACT_SCHEMA_VERSION, MAX_SYNC_ENTRIES } from "./execution-config.js";
import type { OciImageInspection } from "./oci-process.js";

const TERMINAL_STATUSES = new Set<AgentStatus>([
  "completed",
  "failed",
  "cancelled",
  "timed_out"
]);
const EXECUTION_ARTIFACT_DIRECTORY_PATTERN = /^[a-f0-9]{24}$/;
const STAGED_EXECUTION_ARTIFACT_DIRECTORY_PATTERN =
  /^\.cleanup-([a-f0-9]{24})-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export const digest = (value: string | Uint8Array): FileDigest =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`;

export const executionScopeKey = (scope: AgentExecutionEnvironmentAcquireRequest["scope"]) => {
  if (scope) {
    for (const value of [scope.tenantId, scope.userId, scope.namespace]) {
      if (value !== undefined && (typeof value !== "string" || !value || value.includes("\0"))) {
        throw new Error("Invalid OCI execution scope.");
      }
    }
    if (!scope.tenantId) throw new Error("OCI execution scope requires tenantId.");
  }
  return JSON.stringify([scope?.tenantId ?? null, scope?.userId ?? null, scope?.namespace ?? null]);
};

export const executionIdentity = (workspace: string, stateDirectory: string, runId: string, scopeKey: string) =>
  digest(JSON.stringify(["scoped-oci-v2", workspace, stateDirectory, scopeKey, runId]));

export const runHash = (runId: string) => createHash("sha256").update(runId).digest("hex").slice(0, 24);

export const isInside = (root: string, candidate: string) => {
  const relative = path.relative(root, candidate);
  return relative === "" || (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
};

export const privateDirectory = async (directory: string) => {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const entry = await lstat(directory);
  if (entry.isSymbolicLink() || !entry.isDirectory()) {
    throw new Error(`Execution artifact directory must be a real directory: ${directory}.`);
  }
  await chmod(directory, 0o700);
};

export const atomicJson = async (target: string, value: unknown) => {
  const temporary = `${target}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, target);
};

export interface EnvironmentMetadata {
  schemaVersion: typeof HARNESS_EXECUTION_ARTIFACT_SCHEMA_VERSION;
  runId: string;
  hostWorkspace: string;
  stateDirectory: string;
  scopeKey: string;
  executionIdentity: string;
  binding: AgentExecutionEnvironmentBinding;
  image: OciImageInspection;
  createdAt: string;
  acquiredAt: string;
  releasedAt?: string;
  status?: AgentStatus;
  snapshot: { files: number; bytes: number };
  lastInspectedPatchId?: FileDigest;
  deliveryPaths?: string[];
}

// Import intentions survive exceptions and restarts without retaining file contents.
export const deliveryPaths = (value: unknown): string[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_SYNC_ENTRIES ||
    value.some(item => typeof item !== "string" || !item || item.length > 8192 ||
      item.includes("\\") || item.includes("\0") || path.posix.isAbsolute(item) ||
      item.split("/").some(segment => !segment || segment === "." || segment === "..")) ||
    Buffer.byteLength(JSON.stringify(value)) > 512 * 1024) {
    throw new Error("Invalid or oversized OCI delivery path history.");
  }
  return [...new Set(value as string[])];
};

export interface ExecutionArtifactCleanupResult {
  scanned: number;
  deleted: number;
  skipped: number;
}

export const cleanupHarnessExecutionArtifacts = async (
  stateDirectory: string,
  before: number,
  selection?: { workspace: string; scope: AgentExecutionEnvironmentAcquireRequest["scope"] }
): Promise<ExecutionArtifactCleanupResult> => {
  const root = path.join(stateDirectory, "environments");
  const result = { scanned: 0, deleted: 0, skipped: 0 };
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return result;
    throw error;
  }
  for (const entry of entries) {
    const stagedMatch = STAGED_EXECUTION_ARTIFACT_DIRECTORY_PATTERN.exec(entry.name);
    const artifactName = EXECUTION_ARTIFACT_DIRECTORY_PATTERN.test(entry.name)
      ? entry.name
      : stagedMatch?.[1];
    if (!entry.isDirectory() || entry.isSymbolicLink() || !artifactName) {
      result.skipped += 1;
      continue;
    }
    result.scanned += 1;
    const directory = path.join(root, entry.name);
    try {
      const resolved = await realpath(directory);
      if (!isInside(root, resolved)) throw new Error("unsafe execution artifact directory");
      const directoryEntry = await lstat(directory);
      if (directoryEntry.isSymbolicLink() || !directoryEntry.isDirectory()) {
        throw new Error("unsafe execution artifact directory");
      }
      const metadataPath = path.join(directory, "environment.json");
      const metadataFile = await readRegularFileNoFollow(metadataPath, {
        label: "Execution cleanup metadata",
        maxBytes: 1024 * 1024
      });
      const metadata = JSON.parse(metadataFile.contents.toString("utf8")) as EnvironmentMetadata;
      if (selection && (metadata.hostWorkspace !== await realpath(selection.workspace) ||
        metadata.scopeKey !== executionScopeKey(selection.scope))) {
        result.skipped += 1;
        continue;
      }
      if (metadata.executionIdentity && (metadata.stateDirectory !== await realpath(stateDirectory) ||
        metadata.executionIdentity !== executionIdentity(metadata.hostWorkspace, metadata.stateDirectory,
          metadata.runId, metadata.scopeKey) || runHash(metadata.executionIdentity) !== artifactName)) {
        result.skipped += 1;
        continue;
      }
      const releasedAt = metadata.releasedAt ? Date.parse(metadata.releasedAt) : Number.NaN;
      if (!metadata.status || !TERMINAL_STATUSES.has(metadata.status) || !Number.isFinite(releasedAt) || releasedAt >= before) {
        result.skipped += 1;
        continue;
      }

      const stagedDirectory = path.join(root, `.cleanup-${artifactName}-${randomUUID()}`);
      let staged = false;
      try {
        await rename(directory, stagedDirectory);
        staged = true;
        const movedEntry = await lstat(stagedDirectory);
        if (
          movedEntry.isSymbolicLink() ||
          !movedEntry.isDirectory() ||
          movedEntry.dev !== directoryEntry.dev ||
          movedEntry.ino !== directoryEntry.ino
        ) {
          throw new Error("execution artifact directory changed before cleanup");
        }
        const recheckedMetadata = await readRegularFileNoFollow(
          path.join(stagedDirectory, "environment.json"),
          { label: "Execution cleanup metadata", maxBytes: 1024 * 1024 }
        );
        if (!recheckedMetadata.contents.equals(metadataFile.contents)) {
          throw new Error("execution artifact metadata changed before cleanup");
        }
        await rm(stagedDirectory, { recursive: true, force: true });
        staged = false;
        result.deleted += 1;
      } catch (error) {
        if (staged) await rename(stagedDirectory, directory).catch(() => undefined);
        throw error;
      }
    } catch {
      result.skipped += 1;
    }
  }
  return result;
};
