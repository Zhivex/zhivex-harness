import type { Workspace } from "../workspace/workspace.js";
import type { CliSessionStore } from "./sessions.js";
import { openWorkspaceCheckpointStore as open } from "../../../persistence/src/workspace-checkpoints.js";

export * from "../../../persistence/src/workspace-checkpoints.js";

// Preserve the published parameter types while the store only sees its required capabilities.
export const openWorkspaceCheckpointStore: (workspace: Workspace, sessions: CliSessionStore) => ReturnType<typeof open> = open;
