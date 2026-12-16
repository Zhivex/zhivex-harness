import { settleInterruptedRun } from "./run-interruption.js";
import type { AgentRunOutput } from "@zhivex-ai/agents";
import type { PreparedRun } from "./run-loop.js";

export async function finalizeCheckpoint(
  { harness, runId, interruptionKind, options }: PreparedRun,
  result: AgentRunOutput
): Promise<AgentRunOutput> {
  // SDK saves a cloned state. Context and accounting decorators update that
  // checkpoint, so every profile must return its matching persisted revision.
  // Never adopt a different revision owned by another continuation.
  const checkpoint = await harness.store.load(runId, result.state.scope);
  if (checkpoint && checkpoint.revision === result.state.revision) result = {
    ...result, state: checkpoint, status: checkpoint.status, outputText: checkpoint.outputText,
    ...(checkpoint.error ? { error: checkpoint.error } : {}),
    ...(checkpoint.usage ? { usage: checkpoint.usage } : {})
  };
  const interruption = interruptionKind();
  if (interruption && ["failed", "cancelled", "cancel_requested"].includes(result.status)) {
    const interrupted = await settleInterruptedRun(harness.store, runId, result.state.scope, interruption);
    if (interrupted) {
      result = interrupted;
      await options.onEvent?.({ type: "agent-run-finish", status: interrupted.status, state: interrupted.state });
    }
  }
  return result;
}
