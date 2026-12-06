import { z } from 'zod';
import { fingerprintAgentHarness, type AgentRunState, type AgentStoreScope } from '@zhivex-ai/core';
import { usagePricingSchema } from './usage-ledger-record.js';

/** Durable identity of a task budget account run. */
export const taskBudgetAccountId = (scope: AgentStoreScope, taskId: string) =>
  `task_budget_${fingerprintAgentHarness({ scope, taskId }).slice('sha256:'.length)}`;

export const TASK_BUDGET_KEY = 'zhivexTaskBudgetV1';
export const TASK_BUDGET_ACCOUNT_KEY = 'zhivexTaskBudgetAccountV1';
export const token = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const tokensSchema = z.strictObject({ inputTokens: token, outputTokens: token, totalTokens: token });
export const policySchema = z.strictObject({ limits: tokensSchema, closureReserve: z.number().min(0).max(0.9),
  usageAccounting: z.strictObject({ pricing: usagePricingSchema.optional(), limitUsd: z.number().finite().positive().optional(),
    requireCompleteUsage: z.boolean().optional() }).optional() });
export const cancellationSchema = z.strictObject({ runId: z.string().min(1).max(256), requestedAt: token,
  origin: z.enum(['operator', 'abort', 'timeout', 'lease_lost']), localToolsDrainedAt: token.optional() });
export const accountSchema = z.strictObject({ schemaVersion: z.union([z.literal(1), z.literal(2)]), taskId: z.string().min(1).max(256),
  policy: policySchema, runs: z.array(z.string().min(1).max(256)).max(4096), admissionsClosed: z.boolean(),
  cancellations: z.array(cancellationSchema).max(4096).optional(),
  invocation: z.strictObject({ runId: z.string().min(1).max(256), ownerId: z.string().min(1).max(256) }).optional() });
// The metadata key remains stable for discovery; its payload version owns the
// Experimental format. Version 1 also reads the unpublished HU71 v0 snapshot.
export function parseAccount(value: unknown) {
  const version = value && typeof value === 'object' ? Reflect.get(value, 'schemaVersion') : undefined;
  if (version !== 1 && version !== 2) throw new Error('TASK_BUDGET_ACCOUNT_VERSION_UNSUPPORTED: preserve the complete database and use a compatible task-account reader; do not remove control fields.');
  const parsed = accountSchema.safeParse(value);
  if (!parsed.success) throw new Error('TASK_BUDGET_ACCOUNT_INVALID: preserve the complete database; task-account control is not readable.');
  return parsed.data;
}
export const allocationSchema = z.record(z.string(), z.strictObject({ status: z.enum(['reserved', 'confirmed', 'unknown']), tokens: tokensSchema }));
export const summarySchema = z.strictObject({ schemaVersion: z.literal(1), taskId: z.string().min(1).max(256),
  accountRunId: z.string().min(1).max(256), revision: token, limits: tokensSchema, confirmed: tokensSchema,
  reserved: tokensSchema, unknown: tokensSchema, remaining: tokensSchema, usageComplete: z.boolean(),
  admissionsClosed: z.boolean(), invocationPending: z.boolean(), activeRunId: z.string().min(1).max(256).nullable(),
  runs: z.array(z.string().min(1).max(256)).max(4096), coordinatorId: z.string().min(1) });
export function inspectTaskBudgetSummary(value: unknown) {
  const parsed = summarySchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Portable snapshots must carry the original control identity/policy alongside every projection. */
export function assertTaskBudgetBackupLinks(states: readonly AgentRunState[]) {
  const byIdentity = new Map(states.map(state => [fingerprintAgentHarness({ scope: state.scope, runId: state.runId }), state]));
  for (const state of states) {
    const rawAccount = state.metadata?.[TASK_BUDGET_ACCOUNT_KEY];
    if (rawAccount !== undefined || state.runId.startsWith('task_budget_')) {
      const account = parseAccount(rawAccount);
      if (account.invocation) throw new Error('TASK_BUDGET_BACKUP_INVOCATION_PENDING');
      if (!state.scope || state.runId !== taskBudgetAccountId(state.scope, account.taskId) ||
        state.budgetCoordinatorId !== fingerprintAgentHarness({ budgetId: state.runId, scope: state.scope, limits: account.policy.limits }) ||
        new Set(account.runs).size !== account.runs.length) throw new Error('TASK_BUDGET_BACKUP_IDENTITY_MISMATCH');
    }
    const rawProjection = state.metadata?.[TASK_BUDGET_KEY];
    if (rawProjection === undefined) continue;
    const projection = summarySchema.parse(rawProjection);
    const root = byIdentity.get(fingerprintAgentHarness({ scope: state.scope, runId: projection.accountRunId }));
    if (!root) throw new Error('TASK_BUDGET_BACKUP_CONTROL_MISSING');
    const account = parseAccount(root.metadata?.[TASK_BUDGET_ACCOUNT_KEY]);
    if (account.taskId !== projection.taskId || root.budgetCoordinatorId !== projection.coordinatorId ||
        JSON.stringify(account.policy.limits) !== JSON.stringify(projection.limits) ||
        (!state.runId.startsWith('task_draft_') && !account.runs.includes(state.runId))) throw new Error('TASK_BUDGET_BACKUP_BINDING_MISMATCH');
  }
}
