import { createHash } from "node:crypto";
import type { HarnessConfig } from "../../kernel/src/config-types.js";
import { HarnessStateConflictError } from "../../kernel/src/errors.js";
import { decodeProjectMemory, projectMemoryRecordKey } from "./project-memory.js";
import { sdkRunKeyMatches } from "./sdk-store-identity.js";
import { assertTaskBudgetBackupLinks } from "../../kernel/src/records/task-budget-record.js";
import {
  terminalSessionStatuses,
  memoryKeysForRuns,
  stateBackupBundleSchema,
  type HarnessStateBackupBundle,
  canonicalJson,
  checksumPayload
} from "./backup-schema.js";
import {
  stateMatchesScope,
  coordinatorIds,
  validateBudgetLedger,
  bindingForConfig,
  assertTerminalState,
  validatedRunState
} from "./backup-storage.js";

export const validateStateBackupBundle = (input: unknown): HarnessStateBackupBundle => {
  let bundle: HarnessStateBackupBundle;
  try {
    bundle = stateBackupBundleSchema.parse(input);
  } catch (error) {
    throw new HarnessStateConflictError("Harness state backup schema is invalid or unsupported.", { cause: error });
  }
  const { checksum, ...payload } = bundle;
  if (checksumPayload(payload) !== checksum) {
    throw new HarnessStateConflictError("Harness state backup checksum does not match its payload.");
  }
  return bundle;
};

export const validateBundleBinding = async (config: HarnessConfig, bundle: HarnessStateBackupBundle) => {
  const expected = await bindingForConfig(config);
  if (canonicalJson(expected) !== canonicalJson(bundle.binding)) {
    throw new HarnessStateConflictError("Harness state backup cannot be rebound to a different workspace or scope.");
  }
  const runKeys = new Set(bundle.records.runs.map((run) => run.key));
  if (runKeys.size !== bundle.records.runs.length) {
    throw new HarnessStateConflictError("Harness state backup contains duplicate run keys.");
  }
  const runIds = new Set<string>();
  for (const run of bundle.records.runs) {
    const state = validatedRunState(run.state, `Run ${run.key}`);
    assertTerminalState(state, `Run ${run.key}`);
    if (!stateMatchesScope(config, state)) {
      throw new HarnessStateConflictError(`Run ${run.key} is bound to another durable scope.`);
    }
    runIds.add(state.runId);
    if (!sdkRunKeyMatches(run.key, config.scope, state.runId)) {
      throw new HarnessStateConflictError(`Run ${run.key} does not match its bound scope and runId.`);
    }
  }
  assertTaskBudgetBackupLinks(bundle.records.runs.map(run => validatedRunState(run.state, `Run ${run.key}`)));
  const identities = coordinatorIds(bundle.records.runs);
  const ledgerIdentities = new Set<string>();
  const ledgerKeys = new Set<string>();
  for (const ledger of bundle.records.budgetLedgers ?? []) {
    const identity = validateBudgetLedger(config, ledger, identities);
    if (ledgerIdentities.has(identity) || ledgerKeys.has(ledger.key) || runKeys.has(ledger.key)) throw new HarnessStateConflictError("Duplicate shared budget ledger.");
    ledgerIdentities.add(identity); ledgerKeys.add(ledger.key);
  }
  if (ledgerIdentities.size !== identities.size) throw new HarnessStateConflictError("An imported run is missing its shared budget ledger.");
  const journalKeys = new Set<string>();
  for (const entry of bundle.records.toolJournal) {
    const journalKey = `${entry.runKey}\u0000${entry.toolCallId}`;
    if (journalKeys.has(journalKey) || !runKeys.has(entry.runKey) ||
      !stateMatchesScope(config, entry.entry) ||
      entry.entry.runId !== bundle.records.runs.find(run => run.key === entry.runKey)?.state.runId) {
      throw new HarnessStateConflictError(`Tool journal ${entry.toolCallId} is not bound to an imported run.`);
    }
    journalKeys.add(journalKey);
  }
  const idempotencyKeys = new Set<string>();
  for (const entry of bundle.records.idempotency) {
    if (idempotencyKeys.has(entry.key) || !runKeys.has(entry.runKey)) {
      throw new HarnessStateConflictError("Idempotency record is duplicated or targets a missing run.");
    }
    idempotencyKeys.add(entry.key);
    const state = bundle.records.runs.find((run) => run.key === entry.runKey)!.state;
    if (typeof state.idempotencyKey !== "string" || !sdkRunKeyMatches(entry.key, config.scope, state.idempotencyKey)) {
      throw new HarnessStateConflictError("Idempotency record does not match its bound run state.");
    }
  }
  const parentKeys = new Set<string>();
  for (const entry of bundle.records.parents) {
    if (parentKeys.has(entry.runKey) || !runKeys.has(entry.runKey) || !runKeys.has(entry.parentRunKey)) {
      throw new HarnessStateConflictError("Parent record targets a missing run.");
    }
    parentKeys.add(entry.runKey);
  }
  const memoryKeys = new Set<string>();
  const allowedMemoryKeys = memoryKeysForRuns(config, bundle.records.runs);
  for (const entry of bundle.records.memory) {
    const projectRecord = entry.key === projectMemoryRecordKey(expected);
    if (projectRecord) decodeProjectMemory(entry.messages, expected);
    if (memoryKeys.has(entry.key) || (!projectRecord && !allowedMemoryKeys.has(entry.key))) {
      throw new HarnessStateConflictError(`Memory record ${entry.key} is not bound to an imported run.`);
    }
    memoryKeys.add(entry.key);
  }
  for (const session of bundle.records.sessions) {
    if (session.workspaceKey !== expected.workspaceKey || session.scopeKey !== expected.scopeKey) {
      throw new HarnessStateConflictError(`Session ${session.sessionId} is bound to another workspace or scope.`);
    }
  }
  const sessionIds = new Set(bundle.records.sessions.map((session) => session.sessionId));
  if (sessionIds.size !== bundle.records.sessions.length) {
    throw new HarnessStateConflictError("Harness state backup contains duplicate session IDs.");
  }
  for (const session of bundle.records.sessions) {
    if (session.parentSessionId && !sessionIds.has(session.parentSessionId)) {
      throw new HarnessStateConflictError(`Session ${session.sessionId} targets a missing parent session.`);
    }
  }
  const turnIds = new Set<string>();
  const sessionOrdinals = new Set<string>();
  const sessionRunIds = new Set<string>();
  for (const run of bundle.records.sessionRuns) {
    const ordinalKey = `${run.sessionId}\u0000${run.ordinal}`;
    const sessionRunKey = `${run.sessionId}\u0000${run.runId}`;
    if (turnIds.has(run.turnId) || sessionOrdinals.has(ordinalKey) || sessionRunIds.has(sessionRunKey) ||
      !sessionIds.has(run.sessionId) || !runIds.has(run.runId) || !terminalSessionStatuses.has(run.status)) {
      throw new HarnessStateConflictError(`Session run ${run.runId} is active or targets a missing session.`);
    }
    turnIds.add(run.turnId);
    sessionOrdinals.add(ordinalKey);
    sessionRunIds.add(sessionRunKey);
  }
  const checkpointIds = new Set<string>();
  for (const record of bundle.records.workspaceCheckpoints ?? []) {
    if (checkpointIds.has(record.id) || record.id !== record.body.id || record.workspaceKey !== expected.workspaceKey || record.scopeKey !== expected.scopeKey) {
      throw new HarnessStateConflictError("Invalid checkpoint identity or workspace/scope binding.");
    }
    checkpointIds.add(record.id);
    const checkpoint = record.kind === "checkpoint" ? record.body : record.body.checkpoint;
    const turn = bundle.records.sessionRuns.find((run) => run.turnId === checkpoint.turnId && run.sessionId === checkpoint.sessionId);
    if (!turn || !terminalSessionStatuses.has(turn.status)) throw new HarnessStateConflictError("Checkpoint targets a missing terminal turn.");
    if (new Set(checkpoint.files.map((file) => file.path)).size !== checkpoint.files.length || checkpoint.files.some((file) =>
      `sha256:${createHash("sha256").update(file.content).digest("hex")}` !== file.digest || Buffer.byteLength(file.content) > 65536)) {
      throw new HarnessStateConflictError("Checkpoint content identity is invalid.");
    }
    if (record.kind === "restore") {
      const operation = record.body;
      // Portable import cannot recreate in-flight filesystem state or grant old approval authority.
      if (operation.stage !== "completed") throw new HarnessStateConflictError("State backup refuses an unfinished workspace restore operation.");
      const fork = bundle.records.sessions.find((session) => session.sessionId === operation.forkSessionId);
      if (!fork || fork.parentSessionId !== checkpoint.sessionId || fork.forkedFromTurnId !== checkpoint.turnId) {
        throw new HarnessStateConflictError("Restore operation targets a missing conversation fork.");
      }
    }
  }
  for (const run of bundle.records.sessionRuns) {
    if (run.sourceTurnId && !turnIds.has(run.sourceTurnId)) {
      throw new HarnessStateConflictError(`Session run ${run.runId} targets a missing source turn.`);
    }
  }
};
