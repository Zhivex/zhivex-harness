import type { FileDigest, MutationAuditEntry } from "./edit-contracts.js";
import type { fingerprint, sameFingerprint } from "./workspace-index.js";
import type { renderReadFile } from "./workspace-reads.js";
import type { readInternalRegularFile, readRestorableQuarantine } from "./workspace-quarantine.js";
import type { Workspace } from "./workspace.js";

export type HarnessCheck = string;

export interface WorkspaceFile {
  path: string;
  size: number;
  digest: FileDigest;
}

export interface WorkspaceTopologyFile {
  path: string;
}

export interface SearchMatch {
  path: string;
  line: number;
  text: string;
  digest: FileDigest;
}

export interface ListFilesOptions {
  limit?: number;
  cursor?: string;
  /**
   * Set to false to enumerate paths without reading file contents. Digest-bound
   * listings remain the default; edits still require a separately observed digest.
   */
  includeDigests?: boolean;
}

export interface ListFilesResult<TFile extends WorkspaceFile | WorkspaceTopologyFile = WorkspaceFile> {
  files: TFile[];
  truncated: boolean;
  nextCursor?: string;
}

export interface SearchFilesOptions {
  caseSensitive?: boolean;
  limit?: number;
  cursor?: string;
  /** @deprecated Use limit. */
  maxMatches?: number;
}

export interface CommandResult {
  command: string[];
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface IgnoreRule {
  base: string;
  negated: boolean;
  directoryOnly: boolean;
  regex: RegExp;
}

export interface CollectedFile {
  path: string;
}

export interface EntryFingerprint {
  path: string;
  kind: "directory" | "ignore-file";
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  digest?: FileDigest;
}

export interface WorkspaceIndex {
  version: string;
  files: readonly CollectedFile[];
  directories: readonly EntryFingerprint[];
  ignoreFiles: readonly EntryFingerprint[];
}

export interface StableFile {
  path: string;
  absolutePath: string;
  contents: Buffer;
  digest: FileDigest;
  mode: number;
}

export interface ListCursor {
  v: 2;
  kind: "list";
  path: string;
  limit: number;
  includeDigests: boolean;
  after: string;
  indexVersion: string;
}

export interface SearchCursor {
  v: 2;
  kind: "search";
  path: string;
  query: string;
  caseSensitive: boolean;
  limit: number;
  afterPath: string;
  afterLine: number;
  indexVersion: string;
}

export interface ReadFilesRequest {
  path: string;
  startLine?: number;
  endLine?: number;
}

export interface SearchManyQuery {
  query: string;
  caseSensitive?: boolean;
}

export interface SearchManyOptions {
  limitPerQuery?: number;
}

export interface WorkspaceIndexDiagnostics {
  builds: number;
  reuses: number;
  stableFileReads: number;
  version?: string;
  files: number;
  directories: number;
}

export interface QuarantineManifest {
  schemaVersion: 1;
  quarantineId: string;
  originalPath: string;
  digest: FileDigest;
  mode: number;
  status: "quarantined" | "restored";
  createdAt: string;
  restoredAt?: string;
  restoredPath?: string;
}


export interface WorkspaceOperations {
  audit: (entries: readonly Omit<MutationAuditEntry, "id" | "timestamp">[]) => Promise<MutationAuditEntry[]>;
  checkAuditCapacity: (count?: number) => void;
  fingerprint: typeof fingerprint;
  getWorkspaceIndex: () => Promise<WorkspaceIndex>;
  indexMetrics: { stableFileReads: number };
  invalidateWorkspaceIndex: () => void;
  lexicalPath: (relativePath: string) => string;
  readBinaryFile: Workspace["readBinaryFile"];
  readInternalRegularFile: typeof readInternalRegularFile;
  readRestorableQuarantine: (id: string) => ReturnType<typeof readRestorableQuarantine>;
  readStableFile: (relativePath: string, allowBinary?: boolean) => Promise<StableFile>;
  renderReadFile: typeof renderReadFile;
  root: string;
  rulesForDirectory: (directory: string, base: string, inherited: readonly IgnoreRule[], ignoreFiles: EntryFingerprint[]) => Promise<IgnoreRule[]>;
  safePath: (relativePath: string, options?: { requireFile?: boolean; allowMissing?: boolean; skipLeafValidation?: boolean }) => Promise<{ path: string; exists: boolean }>;
  sameFingerprint: typeof sameFingerprint;
  secureQuarantineDirectory: (create: boolean) => Promise<string>;
  secureWorkspaceDirectory: (directory: string, mode?: number) => Promise<string>;
  stageFile: (target: string, contents: string | Uint8Array, mode: number) => Promise<string>;
  writeManifest: (manifest: QuarantineManifest) => Promise<void>;
}
