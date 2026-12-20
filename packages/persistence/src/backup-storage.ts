import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { normalizeAgentRunState, type AgentRunState } from "@zhivex-ai/agents";
import type { HarnessConfig } from "../../kernel/src/config-types.js";
import { HarnessStateConflictError, HarnessWorkspaceError } from "../../kernel/src/errors.js";
import { HARNESS_SQLITE_FILE, openHarnessPersistence } from "./operations.js";
import { openCliSessionStore } from "./sessions.js";
import { validateStateDirectory } from "./state-directory.js";
import { sdkRunKeyMatches } from "./sdk-store-identity.js";
import { BUDGET_OWNER_NAMESPACE_KEY, budgetLedgerNamespace } from "../../kernel/src/budget-ledger-scope.js";
import { terminalRunStatuses, jsonRecordSchema, runRecordSchema } from "./backup-schema.js";

export const stableKey = (kind: string, value: string) =>
  createHash("sha256").update(kind).update("\u0000").update(value).digest("hex");

export const scopeValue = (config: HarnessConfig) =>
  `${config.scope.tenantId}\u0000${config.scope.userId ?? ""}\u0000${config.scope.namespace ?? ""}`;

export const scopePrefix = (config: HarnessConfig) =>
  `${encodeURIComponent(config.scope.namespace ?? "default")}:${encodeURIComponent(config.scope.tenantId)}:${encodeURIComponent(config.scope.userId ?? "*")}:`;

export const stateMatchesScope = (config: HarnessConfig, state: unknown) => {
  if (!state || typeof state !== "object" || Array.isArray(state)) return false;
  const candidate = state as { scope?: unknown };
  if (!candidate.scope || typeof candidate.scope !== "object" || Array.isArray(candidate.scope)) return false;
  const scope = candidate.scope as Record<string, unknown>;
  return scope.tenantId === config.scope.tenantId &&
    (scope.userId ?? undefined) === (config.scope.userId ?? undefined) &&
    (scope.namespace ?? undefined) === (config.scope.namespace ?? undefined);
};

export const coordinatorIds = (runs: readonly { state: unknown }[]) => new Set(runs.flatMap(({ state }) => {
  const id = (state as { budgetCoordinatorId?: unknown }).budgetCoordinatorId;
  return typeof id === "string" ? [id] : [];
}));
export const validateBudgetLedger = (config: HarnessConfig, run: z.infer<typeof runRecordSchema>, identities: ReadonlySet<string>) => {
  const state = validatedRunState(run.state, `Budget ledger ${run.key}`);
  const identity = state.metadata?.budgetIdentity;
  const ownerNamespace = config.scope.namespace;
  if (!ownerNamespace || state.scope?.namespace !== budgetLedgerNamespace(ownerNamespace) || state.metadata?.[BUDGET_OWNER_NAMESPACE_KEY] !== ownerNamespace ||
    state.scope?.tenantId !== config.scope.tenantId ||
    (state.scope?.userId ?? undefined) !== (config.scope.userId ?? undefined) || state.provider !== "zhivex" || state.modelId !== "budget-coordinator" ||
    state.metadata?.budgetCoordinator !== true || typeof identity !== "string" || !identities.has(identity) ||
    !/^budget_[a-f0-9]{64}$/.test(state.runId) || !sdkRunKeyMatches(run.key, state.scope, state.runId)) {
    throw new HarnessStateConflictError("Budget ledger is not bound to an exported run and durable scope.");
  }
  assertTerminalState(state, `Budget ledger ${run.key}`);
  const allocations = state.metadata?.allocations;
  if (!allocations || typeof allocations !== "object" || Array.isArray(allocations)) throw new HarnessStateConflictError("Invalid budget ledger allocations.");
  for (const [id, value] of Object.entries(allocations)) {
    if (!/^sha256:[a-f0-9]{64}$/.test(id) || !value || typeof value !== "object" || Array.isArray(value) || value.status !== "confirmed") {
      throw new HarnessStateConflictError("Budget ledger retains unresolved reservations or unknown consumption.");
    }
    const tokens = value.tokens;
    if (!tokens || typeof tokens !== "object" || Array.isArray(tokens) ||
      ![tokens.inputTokens, tokens.outputTokens, tokens.totalTokens].every((amount) => typeof amount === "number" && Number.isSafeInteger(amount) && amount >= 0) ||
      (tokens.totalTokens as number) < (tokens.inputTokens as number) + (tokens.outputTokens as number)) {
      throw new HarnessStateConflictError("Invalid budget ledger token receipt.");
    }
  }
  return identity;
};

export const bindingForConfig = async (config: HarnessConfig) => ({
  workspaceKey: stableKey("workspace", await realpath(path.resolve(config.workspace))),
  scopeKey: stableKey("scope", scopeValue(config)),
  scopePrefix: scopePrefix(config)
});

export const parseJsonRecord = (value: string, label: string) => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new HarnessStateConflictError(`${label} contains invalid JSON.`, { cause: error });
  }
  return jsonRecordSchema.parse(parsed);
};

export const prepareDatabase = async (config: HarnessConfig) => {
  if (config.storeBackend !== "sqlite") {
    throw new HarnessStateConflictError("State backup requires the sqlite store backend.");
  }
  const persistence = await openHarnessPersistence(config, { migrateLegacyFileStore: false });
  persistence.close();
  const sessions = await openCliSessionStore({
    workspace: config.workspace,
    stateDirectory: config.stateDirectory,
    scope: config.scope
  });
  sessions.close();
  return path.join(await realpath(config.stateDirectory), HARNESS_SQLITE_FILE);
};

export const locateExistingDatabase = async (config: HarnessConfig) => {
  if (config.storeBackend !== "sqlite") {
    throw new HarnessStateConflictError("State backup requires the sqlite store backend.");
  }
  await validateStateDirectory(config.workspace, config.stateDirectory);
  let canonicalStateDirectory: string;
  try {
    canonicalStateDirectory = await realpath(config.stateDirectory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const databasePath = path.join(canonicalStateDirectory, HARNESS_SQLITE_FILE);
  try {
    const entry = await lstat(databasePath);
    if (entry.isSymbolicLink() || !entry.isFile()) {
      throw new HarnessWorkspaceError(`The SQLite state path must be a real file: ${databasePath}.`);
    }
    return databasePath;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
};

export interface RunRow { run_id: string; state_json: string; updated_at_ms: number }
export interface JournalRow { run_key: string; tool_call_id: string; entry_json: string; revision: number; updated_at_ms: number }
export interface IdempotencyRow { idempotency_key: string; run_id: string; updated_at_ms: number }
export interface ParentRow { run_id: string; parent_run_id: string; updated_at_ms: number }
export interface LeaseRow { run_key: string; expires_at_ms: number }
export interface MemoryRow { memory_key: string; messages_json: string; updated_at_ms: number }
export interface SessionRow {
  session_id: string; workspace_key: string; scope_key: string; title: string | null;
  parent_session_id: string | null; forked_from_turn_id: string | null; revision: number;
  activity_seq: number; created_at: number; updated_at: number; archived_at: number | null;
  deleted_at: number | null; metadata_bytes: number;
}
export interface SessionRunRow {
  turn_id: string; source_turn_id: string | null; session_id: string; ordinal: number;
  run_id: string; provider: string; model: string; role: string | null; status: string;
  created_at: number; updated_at: number; completed_at: number | null; metadata_bytes: number;
}

export const assertTerminalState = (state: unknown, label: string) => {
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    throw new HarnessStateConflictError(`${label} is not a terminal run.`);
  }
  const candidate = state as { runId?: unknown; status?: unknown; pendingApprovals?: unknown; compactionAttempts?: unknown; childRuns?: unknown; unknownCompactionUsage?: unknown };
  if (typeof candidate.runId !== "string" || !terminalRunStatuses.has(String(candidate.status))) {
    throw new HarnessStateConflictError(`${label} is not a terminal run.`);
  }
  const unresolvedAuxiliary = (value: unknown): boolean => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const entry = value as Record<string, unknown>;
    return entry.unknownCompactionUsage === true ||
      (Array.isArray(entry.compactionAttempts) && entry.compactionAttempts.some((attempt) =>
        !attempt || typeof attempt !== "object" || (attempt as { status?: unknown }).status !== "confirmed")) ||
      (Array.isArray(entry.childRuns) && entry.childRuns.some(unresolvedAuxiliary)) ||
      (entry.resumeState !== undefined && unresolvedAuxiliary(entry.resumeState));
  };
  if (unresolvedAuxiliary(candidate)) throw new HarnessStateConflictError(`${label} retains unresolved auxiliary model consumption.`);
  if (Array.isArray(candidate.pendingApprovals) && candidate.pendingApprovals.length > 0) {
    throw new HarnessStateConflictError(`${label} retains approval authority and cannot be backed up.`);
  }
};

export const validatedRunState = (value: Record<string, unknown>, label: string): AgentRunState => {
  try {
    return normalizeAgentRunState(value);
  } catch (error) {
    throw new HarnessStateConflictError(`${label} is not a valid AgentRunState.`, { cause: error });
  }
};
