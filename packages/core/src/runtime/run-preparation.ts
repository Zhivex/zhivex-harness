import { normalizeProviderHistory } from "../providers/run-adapter.js";
import {
  captureTaskSources,
  taskSources,
  TASK_SOURCE_KEY,
  ASSISTANT_RESPONSE_KEY,
  assistantResponses,
  captureAssistantResponses
} from "../context/task-memory.js";
import { compactedTaskSources, compactedAssistantResponses } from "../context/compaction.js";
import { harnessToolExecution } from "./tool-execution.js";
import type { AgentRunInput, LanguageModel } from "@zhivex-ai/agents";
import type { ModelMessage } from "@zhivex-ai/core";
import type { ZhivexHarness } from "./harness-contracts.js";

export function prepareRunInput(harness: ZhivexHarness, input: AgentRunInput<LanguageModel>, combinedSignal: AbortSignal) {
  const scheduling = { ...harnessToolExecution, ...harness.agent.toolExecution, ...input.toolExecution };
  // Until a shared coordinator is supplied, semantic auxiliary calls and
  // subagents use the SDK's compatible serial path. Keep its safety guard intact.
  const semantic = input.compaction !== false && (harness.compactionModel || input.compaction?.auxiliary);
  if (semantic && harness.agent.subagents?.length && !input.policy?.budgetCoordinator && !harness.agent.policy?.budgetCoordinator) {
    scheduling.parallel = false;
    scheduling.maxConcurrency = 1;
  }
  input = { ...input,
    toolExecution: scheduling,
    abortSignal: combinedSignal };
  if (!("state" in input)) {
    const messages: ModelMessage[] = input.messages ?? (input.prompt ? [{ role: "user", parts: [{ type: "text", text: input.prompt }] }] : []);
    const sources = captureTaskSources({ ...input.metadata, [TASK_SOURCE_KEY]: taskSources(input.metadata).length ? taskSources(input.metadata) : compactedTaskSources(messages) ?? [] }, messages);
    input = { ...input, metadata: { ...input.metadata, [TASK_SOURCE_KEY]: sources,
      [ASSISTANT_RESPONSE_KEY]: captureAssistantResponses({ ...input.metadata,
        [ASSISTANT_RESPONSE_KEY]: assistantResponses(input.metadata).length ? assistantResponses(input.metadata) : compactedAssistantResponses(messages) ?? [] }, messages) } };
  }
  // Normalize copies, including saved histories, before the SDK estimates or compacts.
  input = "state" in input
    ? { ...input, state: { ...input.state, messages: normalizeProviderHistory(input.state.messages) } }
    : input.messages ? { ...input, messages: normalizeProviderHistory(input.messages) } : input;
  return input;
}
