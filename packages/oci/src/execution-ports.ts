import type {
  ApplyEditProposalInput,
  ApplyPatchResult,
  FileDigest,
  QuarantineFileInput,
  QuarantineFileResult,
  RestoreFileInput
} from "../../workspace/src/edit-contracts.js";

/** The snapshotter verifies file contents itself using the paths from this listing. */
export interface SnapshotSource {
  readonly root: string;
  listFiles(
    path: string,
    options: { limit: number; includeDigests: false; cursor?: string }
  ): Promise<{ files: { path: string }[]; nextCursor?: string }>;
}

export interface FileInspector {
  inspectFile(path: string): Promise<{ digest: FileDigest; mode: number }>;
}

/** Only patch delivery needs writes and the compensating operations for rollback. */
export interface PatchTarget extends FileInspector {
  readonly root: string;
  applyPatchWithModes(
    input: ApplyEditProposalInput,
    modes: ReadonlyMap<string, { beforeMode?: number; afterMode: number }>,
    assertActive?: () => Promise<void>
  ): Promise<ApplyPatchResult>;
  quarantineFile(input: QuarantineFileInput, assertActive?: () => Promise<void>): Promise<QuarantineFileResult>;
  restoreQuarantined(input: RestoreFileInput): Promise<unknown>;
}
