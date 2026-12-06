import { cancelAgentRun, cancelAgentRunTree } from "@zhivex-ai/agents";
import type { AgentRunStore } from "@zhivex-ai/agents/ops";
// AgentStatus is in scope so the emitted declaration matches the stable signature snapshot.
import type { AgentRunState, AgentStatus } from "@zhivex-ai/core";
import type { HarnessConfig } from "../kernel/config-types.js";
import { HarnessStateConflictError } from "../kernel/errors.js";
import { TASK_BUDGET_KEY, inspectTaskBudgetSummary } from "../kernel/records/task-budget-record.js";
import { HARNESS_OPERATIONS_SCHEMA_VERSION, TERMINAL_RUN_STATUSES, runSummary } from "../persistence/operations.js";
import { TaskBudget } from "./task-budget.js";

/**
 * Cancels a run (optionally its tree) and settles any task budget it holds.
 * Lives in runtime/ because it coordinates persistence with task budgets.
 */
export const cancelHarnessRun = async (
  store: AgentRunStore,
  config: HarnessConfig,
  runId: string,
  options: { reason?: string; cascade?: boolean; final?: boolean } = {}
) => {
  const before = await store.load(runId, config.scope);
  if (before && !TERMINAL_RUN_STATUSES.some(status => status === before.status)) {
    const binding = inspectTaskBudgetSummary(before.metadata?.[TASK_BUDGET_KEY]);
    if (binding) {
      const account = await TaskBudget.open({ store, scope: config.scope, taskId: binding.taskId,
        policy: { limits: binding.limits }, requireExisting: true });
      await account.requestCancellation(runId);
    }
  }
  // The SDK parent primitive can rewrite an already terminal state. Recheck at
  // every attempted write, including retries after a completion wins the CAS.
  // This guard preserves receipts; it does not confirm remote cancellation.
  const cancellationStore = new Proxy(store, { get(target, key) {
    if (key === 'save') return async (...args: Parameters<typeof target.save>) => {
      const current = await target.load(args[0].runId, args[0].scope);
      if (current && ['completed', 'failed', 'cancelled', 'timed_out'].includes(current.status)) return;
      return target.save(...args);
    };
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const cancellationOptions = {
    scope: config.scope,
    mode: options.final ? "final" as const : "request" as const,
    ...(options.reason ? { reason: options.reason } : {})
  };
  const result = options.cascade
    ? await cancelAgentRunTree(cancellationStore, runId, cancellationOptions)
    : await cancelAgentRun(cancellationStore, runId, cancellationOptions);
  if (!result || ("parent" in result && !result.parent)) {
    throw new HarnessStateConflictError(`Run ${runId} was not found in ${config.stateDirectory}.`);
  }
  const durable = async (state: AgentRunState) => {
    const current = await store.load(state.runId, state.scope);
    if (!current) throw new HarnessStateConflictError(`Run ${state.runId} disappeared during cancellation.`);
    return runSummary(current);
  };
  return {
    schemaVersion: HARNESS_OPERATIONS_SCHEMA_VERSION,
    kind: "run-cancellation" as const,
    cascade: options.cascade ?? false,
    ...(options.cascade
      ? {
          parent: await durable((result as Awaited<ReturnType<typeof cancelAgentRunTree>>).parent!),
          children: await Promise.all((result as Awaited<ReturnType<typeof cancelAgentRunTree>>).children.map(durable))
        }
      : { run: await durable(result as AgentRunState) })
  };
};
