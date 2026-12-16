import { wrapLanguageModel, type LanguageModel, type LanguageModelMiddleware, type ModelGenerateInput } from "@zhivex-ai/core";
import { qwenLocalContext } from "./qwen-context.js";
import { normalizeQwenReasoning, coalesceQwenReasoning } from "./qwen-reasoning.js";
import { resolveProviderCapabilities } from "./request-capabilities.js";

// Saved histories may contain parts from a different provider. Each normalizer
// recognizes its own tagged parts and leaves opaque or signed data untouched.
export const normalizeProviderHistory = normalizeQwenReasoning;

export function withProviderHistory(model: LanguageModel): LanguageModel {
  return resolveProviderCapabilities(model).localHistory ? wrapLanguageModel(model, [qwenLocalContext]) : model;
}

// Run-level features follow the configured route, even for injected models.
// Capture only immutable routing inputs, never the run's mutable harness.
export function providerRunAdapter(config: {provider: string; model: string}, semanticCompaction: boolean) {
  const route = { provider: config.provider, modelId: config.model };
  const capabilities = resolveProviderCapabilities(route);
  const transportTokens = capabilities.outputCap === "supported";
  if (capabilities.reasoningStream === "passthrough") return { transportTokens };
  const prepare = (input: ModelGenerateInput) => {
    if (semanticCompaction && resolveProviderCapabilities(route, input).outputCap !== "supported") delete input.maxTokens;
  };
  const middleware: LanguageModelMiddleware = {
    name: "qwen-reasoning-fragments",
    async wrapStream({input}, next) {
      prepare(input);
      return coalesceQwenReasoning(await next());
    },
    async wrapGenerate({input}, next) {
      prepare(input);
      const result = await next();
      return result.messages ? { ...result, messages: normalizeProviderHistory(result.messages) } : result;
    }
  };
  return { transportTokens, middleware };
}
