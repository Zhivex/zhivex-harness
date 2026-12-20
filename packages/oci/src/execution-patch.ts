import type { AgentExecutionEnvironment, AgentExecutionEnvironmentAcquireRequest } from "@zhivex-ai/agents";
import type { HarnessExecutionSession } from "./execution-environment.js";
import type { HarnessOciRuntimeAdapter, OciImageInspection } from "./oci-process.js";
import { EnvironmentPatchDriftError } from "./patch-diagnostics.js";
import { assertTaskAcceptanceImport, taskAcceptanceChecks, confirmTaskAcceptanceImport } from "../../kernel/src/records/task-acceptance-delivery.js";
import { acceptanceSnapshotDigest } from "./acceptance-snapshot.js";
import { withWorkspaceMutation } from "../../workspace/src/workspace-mutation-lock.js";
import {
  MAX_EDIT_CHANGES,
  MAX_EDIT_PROPOSAL_BYTES,
  createEditProposal,
  type FileDigest,
  type MutationAuditEntry
} from "../../workspace/src/edit-contracts.js";
import type { FileInspector, PatchTarget, SnapshotSource } from "./execution-ports.js";
import { HARNESS_EXECUTION_ARTIFACT_SCHEMA_VERSION } from "./execution-config.js";
import { digest } from "./execution-artifacts.js";
import { type SnapshotFile, type HarnessExecutionIoMetrics, collectSnapshotInventory, readSnapshotFile } from "./execution-snapshot.js";

export interface HarnessOciExecutionEnvironment extends AgentExecutionEnvironment {
  acquire(request: AgentExecutionEnvironmentAcquireRequest): Promise<HarnessExecutionSession>;
  previewPatch(request: Pick<AgentExecutionEnvironmentAcquireRequest,"runId"|"scope">, expectedPatchId: FileDigest): Promise<{patchId:FileDigest;entries:EnvironmentPatchEntry[]}>;
  pendingDelivery?(request: Pick<AgentExecutionEnvironmentAcquireRequest, "runId" | "scope">): Promise<boolean>;
  readonly image: OciImageInspection;
  readonly runtime: HarnessOciRuntimeAdapter;
}

interface EnvironmentPatchEntry {
  path: string;
  operation: "create" | "update" | "delete";
  beforeDigest?: FileDigest;
  afterDigest?: FileDigest;
  beforeMode?: number;
  afterMode?: number;
  beforeContent?: string;
  afterContent?: string;
  bytes: number;
}

export interface EnvironmentPatchInspection {
  schemaVersion: typeof HARNESS_EXECUTION_ARTIFACT_SCHEMA_VERSION;
  kind: "environment-patch";
  patchId: FileDigest;
  runId: string;
  entries: Array<Omit<EnvironmentPatchEntry, "beforeContent" | "afterContent">>;
  totalBytes: number;
}

export interface EnvironmentPatchImportResult {
  schemaVersion: typeof HARNESS_EXECUTION_ARTIFACT_SCHEMA_VERSION;
  kind: "environment-patch-import";
  patchId: FileDigest;
  runId: string;
  changes: MutationAuditEntry[];
}

export const patchPayload = (runId: string, entries: EnvironmentPatchEntry[]) => ({
  schemaVersion: HARNESS_EXECUTION_ARTIFACT_SCHEMA_VERSION,
  kind: "environment-patch" as const,
  runId,
  entries: entries.map(({ beforeContent: _before, afterContent: _after, ...entry }) => entry)
});

const textContent = (file: SnapshotFile, maxFileWriteBytes: number) => {
  if (file.contents.byteLength > maxFileWriteBytes) {
    throw new Error(`Environment patch file exceeds the ${maxFileWriteBytes}-byte import limit: ${file.path}.`);
  }
  if (file.contents.includes(0)) {
    throw new Error(`Environment patch contains a binary file that cannot be imported: ${file.path}.`);
  }
  try { return new TextDecoder("utf-8", {fatal:true,ignoreBOM:true}).decode(file.contents); }
  catch { throw new Error("Environment patch requires valid UTF-8 text."); }
};

export const createEnvironmentPatch = async (
  runId: string,
  base: SnapshotSource,
  current: SnapshotSource,
  maxFileWriteBytes: number,
  maxWorkspaceBytes: number,
  metrics?: HarnessExecutionIoMetrics,
  identity?: string
) => {
  const [before, after] = await Promise.all([
    collectSnapshotInventory(base, maxWorkspaceBytes, metrics),
    collectSnapshotInventory(current, maxWorkspaceBytes, metrics)
  ]);
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort();
  const entries: EnvironmentPatchEntry[] = [];
  let totalBytes = 0;
  for (const filePath of paths) {
    const oldFile = before.get(filePath);
    const newFile = after.get(filePath);
    if (oldFile?.digest === newFile?.digest && oldFile?.mode === newFile?.mode) continue;
    const operation = !oldFile ? "create" : !newFile ? "delete" : "update";
    const beforeContent = oldFile
      ? textContent(await readSnapshotFile(base, oldFile, metrics), maxFileWriteBytes)
      : undefined;
    const afterContent = newFile
      ? textContent(await readSnapshotFile(current, newFile, metrics), maxFileWriteBytes)
      : undefined;
    const bytes = newFile?.bytes ?? 0;
    totalBytes += bytes;
    entries.push({
      path: filePath,
      operation,
      ...(oldFile ? { beforeDigest: oldFile.digest } : {}),
      ...(oldFile ? { beforeMode: oldFile.mode } : {}),
      ...(beforeContent !== undefined ? { beforeContent } : {}),
      ...(newFile ? { afterDigest: newFile.digest } : {}),
      ...(newFile ? { afterMode: newFile.mode } : {}),
      ...(afterContent !== undefined ? { afterContent } : {}),
      bytes
    });
  }
  if (entries.length > MAX_EDIT_CHANGES) {
    throw new Error(`Environment patch exceeds the ${MAX_EDIT_CHANGES}-file import limit.`);
  }
  if (totalBytes > MAX_EDIT_PROPOSAL_BYTES) {
    throw new Error(`Environment patch exceeds the ${MAX_EDIT_PROPOSAL_BYTES}-byte import limit.`);
  }
  const payload = patchPayload(runId, entries);
  return { entries, totalBytes, patchId: digest(JSON.stringify({ ...payload, executionIdentity: identity ?? null })) };
};

export const inspectHostPrecondition = async (
  workspace: FileInspector,
  filePath: string,
  expectedDigest: FileDigest | undefined,
  expectedMode: number | undefined
) => {
  try {
    const current = await workspace.inspectFile(filePath);
    if (!expectedDigest) throw new Error(`Host patch target already exists: ${filePath}.`);
    if (current.digest !== expectedDigest) {
      throw new Error(`Host patch target changed after the environment snapshot: ${filePath}.`);
    }
    if (expectedMode !== undefined && current.mode !== expectedMode) {
      throw new Error(`Host patch target mode changed after the environment snapshot: ${filePath}.`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !expectedDigest) return;
    throw error;
  }
};

export const importPatch = async (
  runId: string,
  expectedPatchId: FileDigest,
  host: PatchTarget,
  base: SnapshotSource,
  current: SnapshotSource,
  maxFileWriteBytes: number,
  maxWorkspaceBytes: number,
  metrics?: HarnessExecutionIoMetrics,
  assertActive?: () => Promise<void>,
  identity?: string,
  lastInspectedPatchId?: FileDigest
): Promise<EnvironmentPatchImportResult> => withWorkspaceMutation(host.root, async () => {
  await assertActive?.();
  const patch = await createEnvironmentPatch(runId, base, current, maxFileWriteBytes, maxWorkspaceBytes, metrics, identity);
  if (patch.patchId !== expectedPatchId) {
    throw new EnvironmentPatchDriftError(expectedPatchId, patch.patchId, lastInspectedPatchId);
  }
  if (patch.entries.length === 0) throw new Error("Environment patch contains no changes.");
  const acceptanceBinding=taskAcceptanceChecks()?{runId,patchId:patch.patchId,executionIdentity:identity??runId,
    snapshotDigest:await acceptanceSnapshotDigest(current.root,maxWorkspaceBytes)}:undefined;
  assertTaskAcceptanceImport({workspace:host.root,runId,patchId:patch.patchId,entries:patch.entries,...acceptanceBinding});
  for (const entry of patch.entries) {
    await inspectHostPrecondition(host, entry.path, entry.beforeDigest, entry.beforeMode);
  }
  const writes = patch.entries.filter((entry) => entry.operation !== "delete");
  const deletes = patch.entries.filter((entry) => entry.operation === "delete");
  const audits: MutationAuditEntry[] = [];
  if (writes.length) {
    const changes = writes.map((entry) => ({
      path: entry.path,
      expectedDigest: entry.beforeDigest ?? null,
      content: entry.afterContent!
    }));
    const proposal = createEditProposal({ changes });
    const modes = new Map(writes.map((entry) => [entry.path, {
      ...(entry.beforeMode !== undefined ? { beforeMode: entry.beforeMode } : {}),
      afterMode: entry.afterMode!
    }]));
    const result = await host.applyPatchWithModes({ proposalId: proposal.proposalId, changes }, modes, assertActive);
    audits.push(...result.changes);
  }
  const quarantined: Array<{ quarantineId: string; path: string; digest: FileDigest }> = [];
  try {
    for (const entry of deletes) {
      const result = await host.quarantineFile({ path: entry.path, expectedDigest: entry.beforeDigest! }, assertActive);
      quarantined.push(result);
      audits.push(result.audit);
    }
    await assertActive?.();
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    for (const item of [...quarantined].reverse()) {
      try {
        await host.restoreQuarantined({ quarantineId: item.quarantineId, destination: item.path, expectedDigest: item.digest });
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    const updatedWrites = writes.filter((entry) => entry.operation === "update");
    if (updatedWrites.length) {
      try {
        const changes = updatedWrites.map((entry) => ({
          path: entry.path,
          expectedDigest: entry.afterDigest!,
          content: entry.beforeContent!
        }));
        const proposal = createEditProposal({ changes });
        const modes = new Map(updatedWrites.map((entry) => [entry.path, {
          beforeMode: entry.afterMode!,
          afterMode: entry.beforeMode!
        }]));
        await host.applyPatchWithModes({ proposalId: proposal.proposalId, changes }, modes);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    for (const entry of writes.filter((candidate) => candidate.operation === "create").reverse()) {
      try {
        await host.quarantineFile({ path: entry.path, expectedDigest: entry.afterDigest! });
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (rollbackErrors.length) {
      throw new AggregateError([error, ...rollbackErrors], "Environment patch deletion failed and rollback was incomplete.");
    }
    throw error;
  }
  if(acceptanceBinding)confirmTaskAcceptanceImport(acceptanceBinding,()=>withWorkspaceMutation(host.root,async()=>{
    if(await acceptanceSnapshotDigest(current.root,maxWorkspaceBytes)!==acceptanceBinding.snapshotDigest)return false;
    for(const entry of patch.entries) {
      try {
        const delivered=await host.inspectFile(entry.path);
        if(entry.operation==='delete' || delivered.digest!==entry.afterDigest || delivered.mode!==entry.afterMode)return false;
      } catch(error) {
        if(entry.operation!=='delete' || (error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
      }
    }
    return true;
  }));
  return {
    schemaVersion: HARNESS_EXECUTION_ARTIFACT_SCHEMA_VERSION,
    kind: "environment-patch-import",
    patchId: patch.patchId,
    runId,
    changes: audits
  };
});
