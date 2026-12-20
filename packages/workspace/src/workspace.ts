import { withWorkspaceMutation } from "./workspace-mutation-lock.js";
import { type ReplacementEdit } from "./replacement-edits.js";
import { randomUUID } from "node:crypto";
import { type Stats } from "node:fs";
import { open, realpath, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import {
  mutationAuditEntrySchema,
  createEditProposal,
  type ApplyEditProposalInput,
  type ApplyPatchResult,
  type FileDigest,
  type MoveFileInput,
  type MoveFileResult,
  type MutationAuditEntry,
  type QuarantineFileInput,
  type QuarantineFileResult,
  type RestoreFileInput,
  type RestoreFileResult
} from "./edit-contracts.js";
import { readRegularFileNoFollow } from "./file-security.js";
import { resolvePackageCheckCommand } from "../../execution/src/package-manager.js";
import { runPortableProcess } from "../../execution/src/process-runtime.js";
import { HarnessWorkspaceError } from "../../kernel/src/errors.js";
import {
  type HarnessCheck,
  type WorkspaceFile,
  type WorkspaceTopologyFile,
  type ListFilesOptions,
  type ListFilesResult,
  type SearchMatch,
  type SearchFilesOptions,
  type CommandResult,
  type IgnoreRule,
  type EntryFingerprint,
  type WorkspaceIndex,
  type StableFile,
  type ReadFilesRequest,
  type SearchManyQuery,
  type SearchManyOptions,
  type WorkspaceIndexDiagnostics,
  type QuarantineManifest
} from "./workspace-contracts.js";
import { lexicalPath, safePath, readStableFile } from "./workspace-paths.js";
import { fingerprint, sameFingerprint, rulesForDirectory, collectFiles, isWorkspaceIndexFresh } from "./workspace-index.js";
import { listFiles, renderReadFile, readFile, readFiles, inspectFile, searchFiles, searchMany } from "./workspace-reads.js";
import {
  secureWorkspaceDirectory,
  stageFile,
  previewPatch,
  replacementChanges,
  applyPatchWithModesLocked,
  readBinaryFile,
  writeBinaryFile
} from "./workspace-edits.js";
import { gitCommand, gitDiscovery, filteredGitStatus, runFilteredGitDiff } from "./workspace-git.js";
import {
  moveFileLocked,
  secureQuarantineDirectory,
  writeManifest,
  readInternalRegularFile,
  quarantineFileLocked,
  readRestorableQuarantine,
  previewRestore,
  restoreQuarantinedLocked
} from "./workspace-quarantine.js";

export {
  type HarnessCheck,
  type WorkspaceFile,
  type WorkspaceTopologyFile,
  type SearchMatch,
  type ListFilesOptions,
  type ListFilesResult,
  type SearchFilesOptions,
  type CommandResult,
  type ReadFilesRequest,
  type SearchManyQuery,
  type SearchManyOptions,
  type WorkspaceIndexDiagnostics
} from "./workspace-contracts.js";

/** Host-only. Model tool input cannot set this, and the default is off. */
interface HostTextEditOptions {
  allowControlBytes?: boolean;
}

const DEFAULT_CHECKS = ["test", "typecheck", "lint", "build"] as const;
const workspaceIndexFreshness = new WeakMap<Workspace, { index: WorkspaceIndex; promise: Promise<boolean> }>();

export class Workspace {
  readonly root: string;
  private readonly auditEntries: MutationAuditEntry[] = [];
  private readonly indexIdentity = randomUUID();
  private indexRevision = 0;
  private workspaceIndex: WorkspaceIndex | undefined;
  private indexBuild: { revision: number; promise: Promise<WorkspaceIndex> } | undefined;
  private readonly indexMetrics = { builds: 0, reuses: 0, stableFileReads: 0 };

  private constructor(root: string, private readonly auditPath?: string) {
    this.root = root;
  }

  static async open(root: string, options: { auditPath?: string } = {}): Promise<Workspace> {
    try {
      const resolved = await realpath(path.resolve(root));
      if (!(await stat(resolved)).isDirectory()) {
        throw new HarnessWorkspaceError(`The workspace is not a directory: ${root}`);
      }
      const workspace = new Workspace(resolved, options.auditPath);
      if (options.auditPath) {
        try {
          const data = await readRegularFileNoFollow(options.auditPath, { label: "Mutation audit", maxBytes: 8 * 1024 * 1024 });
          const entries: unknown = JSON.parse(data.contents.toString("utf8"));
          if (!Array.isArray(entries) || entries.length > 10000) throw new Error("Invalid mutation audit.");
          workspace.auditEntries.push(...entries.map(entry => mutationAuditEntrySchema.parse(entry)));
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
      return workspace;
    } catch (error) {
      if (error instanceof HarnessWorkspaceError) throw error;
      throw new HarnessWorkspaceError(`The workspace could not be opened safely: ${root}`, { cause: error });
    }
  }

  private lexicalPath(relativePath: string) {
    return lexicalPath(this.root, relativePath);
  }

  private async safePath(
    relativePath: string,
    options: { requireFile?: boolean; allowMissing?: boolean; skipLeafValidation?: boolean } = {}
  ) {
    return safePath({
      lexicalPath: this.lexicalPath.bind(this),
      root: this.root
    }, relativePath, options);
  }

  private async readStableFile(relativePath: string, allowBinary = true): Promise<StableFile> {
    return readStableFile({
      indexMetrics: this.indexMetrics,
      safePath: this.safePath.bind(this),
      root: this.root
    }, relativePath, allowBinary);
  }

  private fingerprint(
    relativePath: string,
    kind: EntryFingerprint["kind"],
    entry: Stats,
    digest?: FileDigest
  ): EntryFingerprint {
    return fingerprint(relativePath, kind, entry, digest);
  }

  private sameFingerprint(entry: Stats, fingerprint: EntryFingerprint) {
    return sameFingerprint(entry, fingerprint);
  }

  private async rulesForDirectory(
    directory: string,
    base: string,
    inherited: readonly IgnoreRule[],
    ignoreFiles: EntryFingerprint[]
  ) {
    return rulesForDirectory({
      fingerprint: this.fingerprint.bind(this),
      root: this.root
    }, directory, base, inherited, ignoreFiles);
  }

  private async collectFiles(version: string): Promise<WorkspaceIndex> {
    return collectFiles({
      root: this.root,
      fingerprint: this.fingerprint.bind(this),
      rulesForDirectory: this.rulesForDirectory.bind(this)
    }, version);
  }

  private async isWorkspaceIndexFresh(index: WorkspaceIndex) {
    return isWorkspaceIndexFresh({
      root: this.root,
      sameFingerprint: this.sameFingerprint.bind(this)
    }, index);
  }

  private invalidateWorkspaceIndex() {
    this.indexRevision += 1;
    this.workspaceIndex = undefined;
  }

  private async buildWorkspaceIndex(revision: number) {
    const version = `${this.indexIdentity}:${revision}`;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const index = await this.collectFiles(version);
        if (await this.isWorkspaceIndexFresh(index)) return index;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const changedDuringIndexing = error instanceof Error && error.message.includes("while the workspace was being indexed");
        if (attempt === 2 || (code !== "ENOENT" && !changedDuringIndexing)) throw error;
      }
    }
    throw new HarnessWorkspaceError("The workspace kept changing while its file index was being built.");
  }

  private async getWorkspaceIndex(): Promise<WorkspaceIndex> {
    const cached = this.workspaceIndex;
    if (cached) {
      // Concurrent readers share only an in-flight check, never a timed cache.
      // A later request must still observe externally changed paths/ignore rules.
      let freshness = workspaceIndexFreshness.get(this);
      if (freshness?.index !== cached) {
        const promise = this.isWorkspaceIndexFresh(cached).finally(() => {
          if (workspaceIndexFreshness.get(this)?.promise === promise) workspaceIndexFreshness.delete(this);
        });
        freshness = { index: cached, promise };
        workspaceIndexFreshness.set(this, freshness);
      }
      const fresh = await freshness.promise;
      if (this.workspaceIndex !== cached) return this.getWorkspaceIndex();
      if (fresh) {
        this.indexMetrics.reuses += 1;
        return cached;
      }
      this.invalidateWorkspaceIndex();
    }
    const revision = this.indexRevision;
    if (!this.indexBuild || this.indexBuild.revision !== revision) {
      const promise = this.buildWorkspaceIndex(revision);
      this.indexBuild = { revision, promise };
    }
    const build = this.indexBuild;
    let index: WorkspaceIndex;
    try {
      index = await build.promise;
    } catch (error) {
      if (this.indexBuild === build) this.indexBuild = undefined;
      throw error;
    }
    if (revision !== this.indexRevision) return this.getWorkspaceIndex();
    if (this.indexBuild === build) this.indexBuild = undefined;
    if (this.workspaceIndex?.version !== index.version) {
      this.workspaceIndex = index;
      this.indexMetrics.builds += 1;
    }
    return this.workspaceIndex;
  }

  workspaceIndexDiagnostics(): WorkspaceIndexDiagnostics {
    const index = this.workspaceIndex;
    return {
      ...this.indexMetrics,
      ...(index ? { version: index.version } : {}),
      files: index?.files.length ?? 0,
      directories: index?.directories.length ?? 0
    };
  }

  async listFiles(
    relativePath: string,
    options: ListFilesOptions & { includeDigests: false }
  ): Promise<ListFilesResult<WorkspaceTopologyFile>>;
  async listFiles(
    relativePath?: string,
    options?: number | (ListFilesOptions & { includeDigests?: true })
  ): Promise<ListFilesResult<WorkspaceFile>>;
  async listFiles(
    relativePath: string,
    options: ListFilesOptions
  ): Promise<ListFilesResult<WorkspaceFile | WorkspaceTopologyFile>>;
  async listFiles(
    relativePath = ".",
    options: number | ListFilesOptions = {}
  ): Promise<ListFilesResult<WorkspaceFile | WorkspaceTopologyFile>> {
    return listFiles({
      safePath: this.safePath.bind(this),
      root: this.root,
      getWorkspaceIndex: this.getWorkspaceIndex.bind(this),
      readStableFile: this.readStableFile.bind(this)
    }, relativePath, options);
  }

  private renderReadFile(file: StableFile, startLine = 1, endLine?: number, maxCharacters = 16_000) {
    return renderReadFile(file, startLine, endLine, maxCharacters);
  }

  async readFile(relativePath: string, startLine = 1, endLine?: number) {
    return readFile({
      renderReadFile: this.renderReadFile.bind(this),
      readStableFile: this.readStableFile.bind(this)
    }, relativePath, startLine, endLine);
  }

  async readFiles(requests: readonly ReadFilesRequest[]) {
    return readFiles({
      root: this.root,
      lexicalPath: this.lexicalPath.bind(this),
      readStableFile: this.readStableFile.bind(this),
      renderReadFile: this.renderReadFile.bind(this)
    }, requests);
  }

  async inspectFile(relativePath: string) {
    return inspectFile({ readStableFile: this.readStableFile.bind(this) }, relativePath);
  }

  async searchFiles(query: string, relativePath = ".", options: SearchFilesOptions = {}) {
    return searchFiles({
      safePath: this.safePath.bind(this),
      root: this.root,
      readStableFile: this.readStableFile.bind(this),
      getWorkspaceIndex: this.getWorkspaceIndex.bind(this)
    }, query, relativePath, options);
  }

  async searchMany(queries: readonly SearchManyQuery[], relativePath = ".", options: SearchManyOptions = {}) {
    return searchMany({
      safePath: this.safePath.bind(this),
      root: this.root,
      getWorkspaceIndex: this.getWorkspaceIndex.bind(this),
      readStableFile: this.readStableFile.bind(this)
    }, queries, relativePath, options);
  }

  private checkAuditCapacity(count = 1) {
    if (this.auditPath && this.auditEntries.length + count > 10000) throw new HarnessWorkspaceError("Mutation audit capacity exceeded; retain evidence and start a new run.");
  }

  private async audit(entries: readonly Omit<MutationAuditEntry, "id" | "timestamp">[]): Promise<MutationAuditEntry[]> {
    if (entries.length === 0) return [];
    const records = entries.map(entry => ({ id: randomUUID(), timestamp: new Date().toISOString(), ...entry } as MutationAuditEntry));
    if (this.auditPath) {
      const temporary = `${this.auditPath}.${randomUUID()}.tmp`;
      try {
        const handle = await open(temporary, "wx", 0o600);
        try { await handle.writeFile(JSON.stringify([...this.auditEntries, ...records])); await handle.sync(); }
        finally { await handle.close(); }
        await rename(temporary, this.auditPath);
      } finally { await unlink(temporary).catch(() => {}); }
    }
    this.auditEntries.push(...records);
    return records;
  }

  mutationAudit(): readonly MutationAuditEntry[] {
    return this.auditEntries.map((entry) => ({ ...entry }));
  }

  private async secureWorkspaceDirectory(directory: string, mode = 0o755) {
    return secureWorkspaceDirectory(this.root, directory, mode);
  }

  private async stageFile(target: string, contents: string | Uint8Array, mode: number) {
    return stageFile({ secureWorkspaceDirectory: this.secureWorkspaceDirectory.bind(this) }, target, contents, mode);
  }

  /** Read-only, complete UTF-8 preimages bound to the proposed content digests. */
  async previewPatch(input: ApplyEditProposalInput) {
    return previewPatch({
      safePath: this.safePath.bind(this),
      readStableFile: this.readStableFile.bind(this)
    }, input);
  }

  async previewReplacement(input: ReplacementEdit) {
    const changes = await this.replacementChanges(input);
    return this.previewPatch({proposalId: createEditProposal({changes}).proposalId, changes});
  }

  private async replacementChanges(input: ReplacementEdit) {
    return replacementChanges({ readStableFile: this.readStableFile.bind(this) }, input);
  }

  async applyReplacement(input: ReplacementEdit, host: HostTextEditOptions = {}): Promise<ApplyPatchResult> {
    const changes = await this.replacementChanges(input);
    // applyPatch rechecks the digest at its existing atomic publication boundary.
    return this.applyPatch({ proposalId: createEditProposal({ changes }).proposalId, changes }, host);
  }

  async applyPatch(input: ApplyEditProposalInput, host: HostTextEditOptions = {}): Promise<ApplyPatchResult> {
    return this.applyPatchWithModes(input, new Map(), undefined, host);
  }

  async applyPatchWithModes(
    input: ApplyEditProposalInput,
    modes: ReadonlyMap<string, { beforeMode?: number; afterMode: number }>,
    assertActive?: () => Promise<void>,
    host: HostTextEditOptions = {}
  ): Promise<ApplyPatchResult> {
    return withWorkspaceMutation(this.root, () => this.applyPatchWithModesLocked(input, modes, assertActive, host));
  }

  private async applyPatchWithModesLocked(
    input: ApplyEditProposalInput,
    modes: ReadonlyMap<string, { beforeMode?: number; afterMode: number }>,
    assertActive?: () => Promise<void>,
    host: HostTextEditOptions = {}
  ): Promise<ApplyPatchResult> {
    return applyPatchWithModesLocked({
      checkAuditCapacity: this.checkAuditCapacity.bind(this),
      safePath: this.safePath.bind(this),
      readStableFile: this.readStableFile.bind(this),
      stageFile: this.stageFile.bind(this),
      invalidateWorkspaceIndex: this.invalidateWorkspaceIndex.bind(this),
      audit: this.audit.bind(this)
    }, input, modes, assertActive, host);
  }

  async readBinaryFile(relativePath: string, maxBytes = 8 * 1024 * 1024): Promise<{ path: string; contents: Buffer; digest: FileDigest; size: number }> {
    return readBinaryFile({
      safePath: this.safePath.bind(this),
      root: this.root
    }, relativePath, maxBytes);
  }

  async writeBinaryFile(
    relativePath: string,
    contents: Uint8Array,
    expectedDigest: FileDigest | null = null,
    maxBytes = 16 * 1024 * 1024
  ): Promise<{ path: string; bytes: number; digest: FileDigest; overwritten: boolean }> {
    return writeBinaryFile({
      root: this.root,
      safePath: this.safePath.bind(this),
      stageFile: this.stageFile.bind(this),
      readBinaryFile: this.readBinaryFile.bind(this),
      invalidateWorkspaceIndex: this.invalidateWorkspaceIndex.bind(this),
      audit: this.audit.bind(this)
    }, relativePath, contents, expectedDigest, maxBytes);
  }

  /** @deprecated Use applyPatch with an inspected expectedDigest. */
  async writeFile(relativePath: string, content: string, overwrite = false) {
    const safe = await this.safePath(relativePath, { allowMissing: true });
    if (safe.exists && !overwrite) throw new HarnessWorkspaceError("The file already exists; use applyPatch with its expected digest.");
    const before = safe.exists ? await this.readStableFile(relativePath) : undefined;
    const changes = [{ path: relativePath, expectedDigest: before?.digest ?? null, content }];
    const proposal = createEditProposal({ changes });
    await this.applyPatch({ proposalId: proposal.proposalId, changes });
    return { path: relativePath, bytes: Buffer.byteLength(content), overwritten: Boolean(before) };
  }

  /** @deprecated Use applyPatch with an inspected expectedDigest. */
  async replaceInFile(relativePath: string, oldText: string, newText: string) {
    if (!oldText) throw new HarnessWorkspaceError("oldText cannot be empty.");
    const before = await this.readStableFile(relativePath, false);
    const contents = before.contents.toString("utf8");
    const occurrences = contents.split(oldText).length - 1;
    if (occurrences !== 1) throw new HarnessWorkspaceError(`oldText must occur exactly once; found ${occurrences} occurrences.`);
    const updated = contents.replace(oldText, newText);
    const changes = [{ path: relativePath, expectedDigest: before.digest, content: updated }];
    const proposal = createEditProposal({ changes });
    await this.applyPatch({ proposalId: proposal.proposalId, changes });
    return { path: relativePath, beforeBytes: before.contents.byteLength, afterBytes: Buffer.byteLength(updated) };
  }

  async moveFile(input: MoveFileInput): Promise<MoveFileResult> {
    return withWorkspaceMutation(this.root, () => this.moveFileLocked(input));
  }

  private async moveFileLocked(input: MoveFileInput): Promise<MoveFileResult> {
    return moveFileLocked({
      checkAuditCapacity: this.checkAuditCapacity.bind(this),
      readStableFile: this.readStableFile.bind(this),
      safePath: this.safePath.bind(this),
      secureWorkspaceDirectory: this.secureWorkspaceDirectory.bind(this),
      invalidateWorkspaceIndex: this.invalidateWorkspaceIndex.bind(this),
      audit: this.audit.bind(this)
    }, input);
  }

  private async secureQuarantineDirectory(create: boolean) {
    return secureQuarantineDirectory(this.root, create);
  }

  private async writeManifest(manifest: QuarantineManifest) {
    return writeManifest({
      secureQuarantineDirectory: this.secureQuarantineDirectory.bind(this),
      stageFile: this.stageFile.bind(this)
    }, manifest);
  }

  private async readInternalRegularFile(target: string, label: string, maxBytes: number) {
    return readInternalRegularFile(target, label, maxBytes);
  }

  async quarantineFile(input: QuarantineFileInput, assertActive?: () => Promise<void>): Promise<QuarantineFileResult> {
    return withWorkspaceMutation(this.root, () => this.quarantineFileLocked(input, assertActive));
  }

  private async quarantineFileLocked(input: QuarantineFileInput, assertActive?: () => Promise<void>): Promise<QuarantineFileResult> {
    return quarantineFileLocked({
      checkAuditCapacity: this.checkAuditCapacity.bind(this),
      readStableFile: this.readStableFile.bind(this),
      secureQuarantineDirectory: this.secureQuarantineDirectory.bind(this),
      readInternalRegularFile: this.readInternalRegularFile.bind(this),
      writeManifest: this.writeManifest.bind(this),
      invalidateWorkspaceIndex: this.invalidateWorkspaceIndex.bind(this),
      audit: this.audit.bind(this)
    }, input, assertActive);
  }

  private async readRestorableQuarantine(quarantineId: string) {
    return readRestorableQuarantine({
      secureQuarantineDirectory: this.secureQuarantineDirectory.bind(this),
      readInternalRegularFile: this.readInternalRegularFile.bind(this)
    }, quarantineId);
  }

  /** Read-only preview of a pinned restore. Destination and digest are required, and nothing is written. */
  async previewRestore(input: unknown) {
    return previewRestore({
      readRestorableQuarantine: this.readRestorableQuarantine.bind(this),
      safePath: this.safePath.bind(this)
    }, input);
  }

  async restoreQuarantined(input: RestoreFileInput): Promise<RestoreFileResult> {
    return withWorkspaceMutation(this.root, () => this.restoreQuarantinedLocked(input));
  }

  private async restoreQuarantinedLocked(input: RestoreFileInput): Promise<RestoreFileResult> {
    return restoreQuarantinedLocked({
      checkAuditCapacity: this.checkAuditCapacity.bind(this),
      readRestorableQuarantine: this.readRestorableQuarantine.bind(this),
      safePath: this.safePath.bind(this),
      secureWorkspaceDirectory: this.secureWorkspaceDirectory.bind(this),
      readInternalRegularFile: this.readInternalRegularFile.bind(this),
      writeManifest: this.writeManifest.bind(this),
      invalidateWorkspaceIndex: this.invalidateWorkspaceIndex.bind(this),
      audit: this.audit.bind(this)
    }, input);
  }

  async runCheck(check: HarnessCheck, expectedScript: string, allowedChecks: readonly string[] = DEFAULT_CHECKS, signal?: AbortSignal): Promise<CommandResult> {
    let manifest: { packageManager?: unknown; scripts?: unknown };
    try {
      manifest = JSON.parse(
        (await this.readStableFile("package.json", false)).contents.toString("utf8")
      ) as { packageManager?: unknown; scripts?: unknown };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new HarnessWorkspaceError("The workspace does not contain a package.json file.");
      throw error;
    }
    const resolved = await resolvePackageCheckCommand(
      this.root,
      manifest,
      check,
      expectedScript,
      allowedChecks
    );
    try {
      return await runPortableProcess(resolved.command, {cwd: this.root, timeoutMs: 120_000, ...(signal ? {signal} : {})});
    } finally {
      this.invalidateWorkspaceIndex();
    }
  }

  async gitDiff(): Promise<{ status: CommandResult; diff: CommandResult; staged: CommandResult }> {
    const [statusDiscovery, diffDiscovery, stagedDiscovery] = await Promise.all([
      gitDiscovery(gitCommand("status", "--short", "--untracked-files=all", "--ignore-submodules=all", "-z"), this.root),
      gitDiscovery(gitCommand("diff", "--name-status", "-z", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all"), this.root),
      gitDiscovery(gitCommand("diff", "--cached", "--name-status", "-z", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all"), this.root)
    ]);
    const statusResult = filteredGitStatus(statusDiscovery);
    const [diffResult, stagedResult] = await Promise.all([
      runFilteredGitDiff(diffDiscovery, this.root, false),
      runFilteredGitDiff(stagedDiscovery, this.root, true)
    ]);
    return { status: statusResult, diff: diffResult, staged: stagedResult };
  }
}
