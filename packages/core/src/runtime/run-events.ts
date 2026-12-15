import type { AgentRunInput, AgentRunOutput, LanguageModel } from "@zhivex-ai/agents";
import type { PreparedRun } from "./run-loop.js";

export async function collectRunEvents(
  { harness, input, options, runId, policyController, delivery, executionFailure }: PreparedRun,
  nextInput: AgentRunInput<LanguageModel>
): Promise<AgentRunOutput> {
  // This wrapper consumes events immediately and returns a collected result,
  // never a replayable stream. Retain only a bounded tail for SDK internals;
  // active subscribers still receive every event with backpressure.
  const streamed = harness.agent.stream({ ...nextInput, streamBuffer: {
    replayOverflow: "drop-oldest", ...harness.agent.streamBuffer, ...input.streamBuffer
  } });
  // Observe completion immediately, including when event iteration fails first.
  const collected = streamed.collect();
  void collected.catch(() => undefined);
  try {
    for await (const event of streamed.eventStream) {
      if (input.abortSignal?.aborted && (event.type === "error" ||
        (event.type === "agent-run-finish" && event.status === "failed"))) continue;
      if (event.type === "agent-run-finish" && event.status === "completed" && policyController?.completionPending()) {
        const checkpoint = await harness.store.load(runId, event.state.scope);
        await options.onEvent?.({ ...event, status: "failed", state: checkpoint ?? {
          ...event.state, status: "failed", outputText: "Repair incomplete: the candidate has not been verified and delivered.",
          error: { message: "REPAIR_INCOMPLETE" }
        } });
      } else if (delivery && event.type === "agent-run-finish" && event.status === "completed") {
        const saved = await harness.store.load(runId, event.state.scope);
        await options.onEvent?.(saved && saved.revision === event.state.revision
          ? { ...event, status: saved.status, state: saved } : event);
      } else await options.onEvent?.(event);
    }
  } catch (error) {
    // Event consumers share the lifetime of the execution. Do not return a
    // failure while the SDK can still issue requests or execute tools.
    executionFailure.abort(new Error('Run event delivery failed.'));
    await collected.catch(() => undefined);
    throw error;
  }
  return collected;
}
