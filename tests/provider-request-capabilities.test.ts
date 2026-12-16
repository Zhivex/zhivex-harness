import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInMemoryAgentRunStore } from "@zhivex-ai/agents/ops";
import { createProviderRegistry } from "../packages/core/src/providers/providers.js";
import { createHarness, runHarness } from "../packages/core/src/runtime/harness.js";
import { isTaskTransportModel } from "../packages/core/src/runtime/task-transport.js";
import { expect, test } from "bun:test";
import { createMockLanguageModel } from "@zhivex-ai/agents/testing";
import { tool } from "@zhivex-ai/agents";
import type { ModelGenerateInput } from "@zhivex-ai/core";
import { z } from "zod";
import { providerTransportBinding, resolveProviderCapabilities } from "../packages/core/src/providers/request-capabilities.js";
import { providerRunAdapter } from "../packages/core/src/providers/run-adapter.js";
import { createModelBudget } from "../packages/core/src/runtime/model-budget.js";
import { createRepairController } from "../packages/core/src/runtime/repair-controller.js";

const routes: [string, Partial<ModelGenerateInput>, boolean, boolean][] = [
  ["unspecified", {}, false, false],
  ["chat", { providerOptions: { apiMode: "chat" } }, true, false],
  ["responses", { providerOptions: { apiMode: "responses" } }, false, false],
  ["auto", { providerOptions: { apiMode: "auto" } }, false, false],
  ["auto with cap", { providerOptions: { apiMode: "auto" }, maxTokens: 777 }, true, false],
  ["reasoning budget", { reasoning: { budgetTokens: 512 } }, true, false],
  ["responses with cap", { providerOptions: { apiMode: "responses" }, maxTokens: 777 }, false, false],
  ["no reasoning", { reasoning: { effort: "none" } }, false, true],
  ["thinking disabled", { providerOptions: { apiMode: "chat", enable_thinking: false } }, true, true],
];
const plan = tool({ name: "repair_plan", schema: z.object({}), execute: () => ({}) });
for (const provider of ["qwen", "openai", "meta", "anthropic", "vertex", "gemini", "bedrock", "azure-openai", "injected"]) {
  test(provider + " preserves transport and repair decisions for injected models", async () => {
    const model = createMockLanguageModel({provider, modelId: "fixture"});
    for (const [label, options, qwenCap, qwenChoice] of routes) {
      const input: ModelGenerateInput = { messages: [], ...structuredClone(options) };
      const budget = createModelBudget({inputTokens: 100000, outputTokens: 10000});
      await budget.middleware.wrapGenerate!({ model, input }, async () => ({
        usage: { inputTokens: 10, outputTokens: 7, totalTokens: 17 }
      }));
      const capped = provider === "qwen" ? qwenCap : true;
      expect(budget.stats.outputCapApplied, label).toBe(capped);
      expect(input.maxTokens, label).toBe(options.maxTokens ?? (capped ? 7000 : undefined));
      expect(input.providerOptions, label).toEqual(options.providerOptions);
      expect(budget.stats.outputTokens, label).toBe(7);
      const recovery = createRepairController({}, false, {requireVerifiedDelivery: true});
      await recovery.middleware.wrapGenerate!({model, input}, async () => ({finishReason: "stop"}));
      expect(input.toolChoice, label).toBe(provider === "qwen" && !qwenChoice ? "auto" : "required");
      const controller = createRepairController({}, true);
      controller.state.planRequired = true;
      input.tools = {repair_plan: plan};
      await controller.middleware.wrapGenerate!({model, input}, async () => ({finishReason: "stop"}));
      expect(input.toolChoice, label).toEqual(provider === "qwen" && !qwenChoice ? "auto" : {type: "tool", toolName: "repair_plan"});
    }
  });
}

test("per-request routing never certifies a custom transport or changes persisted bindings", () => {
  const custom = {provider: "new-adapter", modelId: "kimi-k3"};
  const meta = {provider: "meta", modelId: "mock"};
  expect(resolveProviderCapabilities(custom)).toMatchObject({
    boundedTransport: false, hostedThinkingOnly: false, reasoningStream: "passthrough"
  });
  expect(providerTransportBinding([custom, undefined])).toEqual({});
  expect(providerTransportBinding([custom, meta])).toEqual({metaTransportPolicy: "responses-continuation-recovery-v2"});
  expect(resolveProviderCapabilities(meta).boundedTransport).toBe(false);
  expect(providerRunAdapter({provider: custom.provider, model: custom.modelId}, true).middleware).toBeUndefined();
});

test("Qwen route inference is request-local and does not enable default task caps", () => {
  const model = {provider: "qwen", modelId: "kimi-k3"};
  expect(resolveProviderCapabilities(model).hostedThinkingOnly).toBe(true);
  expect(resolveProviderCapabilities(model, {maxTokens: 512}).outputCap).toBe("implicit-chat");
  expect(resolveProviderCapabilities(model, {providerOptions: {apiMode: "chat"}}).outputCap).toBe("supported");
  expect(resolveProviderCapabilities(model).outputCap).toBe("unavailable");
  expect(resolveProviderCapabilities(model, {providerOptions: {apiMode: "responses"}, maxTokens: 512}).outputCap).toBe("unavailable");
});

for (const streaming of [false, true]) test("compaction preserves explicit Chat caps and opaque reasoning, stream=" + streaming, async () => {
  const model = createMockLanguageModel({provider: "injected"});
  const fragment = {type: "provider-data" as const, provider: "qwen", data: {type: "reasoning_content", reasoningContent: "a"}};
  const opaque = {...fragment, data: {...fragment.data, signature: "opaque"}};
  const combined = {...fragment, data: {...fragment.data, reasoningContent: "aa"}};
  for (const mode of ["chat", "responses", "auto"]) for (const compact of [true, false]) {
    const adapter = providerRunAdapter({provider: "qwen", model: "fixture"}, compact);
    expect(adapter.transportTokens).toBe(false);
    const input: ModelGenerateInput = {messages: [], providerOptions: {apiMode: mode}, maxTokens: 512};
    const parts = [fragment, fragment, opaque];
    if (streaming) {
      const events = await adapter.middleware!.wrapStream!({model, input}, async () => (async function* () {yield* parts;})());
      expect(await Array.fromAsync(events)).toEqual([combined, opaque]);
    } else {
      const result = await adapter.middleware!.wrapGenerate!({model, input}, async () => ({messages: [{role: "assistant", parts}]}));
      expect(result.messages?.[0]?.parts).toEqual([combined, opaque]);
    }
    expect(input.maxTokens).toBe(!compact || mode === "chat" ? 512 : undefined);
    expect(input.providerOptions).toEqual({apiMode: mode});
  }
});

test("a new registry adapter streams a real run without acquiring trusted task provenance", async () => {
  const registry = createProviderRegistry([{
    descriptor: {id: "local-fixture", name: "Local fixture", defaultModel: "test-1", credentialNames: [],
      capabilities: ["streaming", "tool-calling"], support: "provisional"},
    factory: ({model}) => createMockLanguageModel({provider: "local-fixture", modelId: model,
      streamEvents: [[{type: "text-delta", textDelta: "fixture-complete"},
        {type: "finish", finishReason: "stop", usage: {inputTokens: 10, outputTokens: 7, totalTokens: 17}}]]})
  }]);
  const workspace = await mkdtemp(path.join(tmpdir(), "provider-run-"));
  try {
    const harness = await createHarness({workspace, provider: "local-fixture", providerRegistry: registry,
      requiredCapabilities: ["streaming"], subagentProfiles: [], store: createInMemoryAgentRunStore()});
    try {
      expect(isTaskTransportModel(harness.agent.model)).toBe(false);
      const result = await runHarness(harness, {runId: "provider-fixture", scope: harness.config.scope, prompt: "Return the fixture response."});
      expect(result.status).toBe("completed");
      expect(result.state.usage).toMatchObject({inputTokens: 10, outputTokens: 7});
      const saved = await harness.store.load(result.state.runId, harness.config.scope);
      expect(saved?.messages.at(-1)?.parts).toContainEqual({type: "text", text: "fixture-complete"});
    } finally {await harness.close();}
  } finally {await rm(workspace, {recursive: true, force: true});}
});
