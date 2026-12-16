import type { LanguageModel, ModelGenerateInput } from "@zhivex-ai/core";

type ModelIdentity = Pick<LanguageModel, "provider" | "modelId">;
type RequestOptions = Pick<ModelGenerateInput, "providerOptions" | "reasoning" | "maxTokens">;

// Only adapters with bounded dispatch qualify. The host must independently
// verify the registry and mark the actual transport before admitting a task.
const boundedTransports = new Set(["anthropic", "openai", "gemini", "vertex", "qwen", "bedrock", "azure-openai"]);

/**
 * Request-specific transport facts. Keep them out of the public model report
 * and durable fingerprint: the same model may change route on its next call.
 *
 * An existing cap or reasoning budget can already imply Chat in auto mode.
 * This permits tightening that cap, but does not certify an explicit route
 * for task reservations or justify inserting a new monetary ceiling.
 */
export function resolveProviderCapabilities({provider, modelId}: ModelIdentity, input: RequestOptions = {}) {
  const qwen = provider === "qwen";
  const mode = input.providerOptions?.apiMode;
  const outputCap = !qwen || mode === "chat" ? "supported"
    : mode !== "responses" && (input.maxTokens !== undefined || input.reasoning?.budgetTokens !== undefined)
      ? "implicit-chat" : "unavailable";
  const forcedChoice = !qwen || input.reasoning?.effort === "none" || input.providerOptions?.enable_thinking === false;
  return {
    outputCap,
    requiredToolChoice: forcedChoice,
    namedToolChoice: forcedChoice,
    boundedTransport: boundedTransports.has(provider),
    reasoningStream: qwen ? "qwen-fragments" : "passthrough",
    localHistory: qwen,
    compactionApiMode: qwen ? "chat" : undefined,
    hostedThinkingOnly: qwen && modelId === "kimi-k3",
  } as const;
}

// This is a persisted transport version, independent of per-request options.
// Keep the exact key and value for existing Meta runs, including subagents.
export function providerTransportBinding(models: readonly (ModelIdentity | undefined)[]) {
  return models.some(model => model?.provider === "meta")
    ? { metaTransportPolicy: "responses-continuation-recovery-v2" } : {};
}
