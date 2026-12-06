/** Durable harness identity (fingerprint binding) and composed budget guardrails. */
import { REQUEST_PROJECTION_VERSION } from '../context/request-projection.js';
import { createRuntimeBudget } from "./runtime-policy.js";
import { COMPACTION_STRATEGY } from "../context/compaction.js";
import { SEMANTIC_COMPACTION_VERSION } from "../context/semantic-compaction.js";
import { createHash } from "node:crypto";
import { Agent, getAgentBudgetStatus, type AgentInputGuardrail, type AgentOutputGuardrail, type AgentRunOutput, type LanguageModel } from "@zhivex-ai/agents";
import { estimateTokenCost } from "@zhivex-ai/agents/ops";
import { HARNESS_CONFIG_SCHEMA_VERSION, type HarnessConfig } from "./config.js";
import { inspectHarnessModelCapabilities } from "../providers/capabilities.js";
import { mcpConfigurationFingerprintInput, type HarnessMcpConfiguration } from "../integrations/mcp.js";
import { HARNESS_VERSION } from "../version.js";
import { executionFingerprintInput, type HarnessOciExecutionEnvironment } from "../execution/execution-environment.js";
import { harnessContextFingerprintInput, harnessLifecycleFingerprintInput, type HarnessContextBundle, type HarnessLifecycleHookRegistration } from "../context/context-engineering.js";
import { APPROVAL_VERSION } from "../tools/shared.js";
import type { CreateHarnessOptions } from "./harness-contracts.js";

export const TOOL_CONTRACT_VERSION = "workspace-verified-transaction-v3";

export const createHarnessBinding = (
  config: HarnessConfig,
  mcpConfiguration: HarnessMcpConfiguration,
  model: LanguageModel,
  subagentModels: CreateHarnessOptions["subagentModels"],
  providerTransportFingerprint: string,
  contextBundle: HarnessContextBundle,
  lifecycleHooks: readonly HarnessLifecycleHookRegistration[],
  executionEnvironment?: HarnessOciExecutionEnvironment
) => ({
  schemaVersion: 1 as const,
  id: "zhivex-harness",
  version: HARNESS_VERSION,
  fingerprint: `sha256:${createHash("sha256")
    .update(JSON.stringify({
      runtimePolicy: "assistant-recovery-v3-verified-delivery-v1",
      contextRuntime: "adaptive-context-progress-v9-numbered-read-replay",
      readScheduler: "independent-local-reads-v1",
      requireVerifiedDelivery: config.requireVerifiedDelivery,
      ...(config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {}),
      configSchemaVersion: HARNESS_CONFIG_SCHEMA_VERSION,
      approvalVersion: APPROVAL_VERSION,
      requestProjection: REQUEST_PROJECTION_VERSION,
      toolContractVersion: TOOL_CONTRACT_VERSION,
      compactionStrategy: `${COMPACTION_STRATEGY}:adaptive-tokens-v2`,
      ...(config.compaction.model ? { semanticCompaction: { version: SEMANTIC_COMPACTION_VERSION, ...config.compaction.model } } : {}),
      workspace: config.workspace,
      provider: config.provider,
      model: config.model,
      runtimeModel: inspectHarnessModelCapabilities(model),
      providerTransportFingerprint,
      // Reject resuming pre-migration Meta runs across a protocol change.
      ...([model, ...Object.values(subagentModels ?? {})].some(candidate => candidate?.provider === "meta")
        ? { metaTransportPolicy: "responses-continuation-recovery-v2" } : {}),
      subagentModels: Object.fromEntries(config.orchestration.profiles.map((profile) => [
        profile,
        inspectHarnessModelCapabilities(subagentModels?.[profile] ?? model)
      ])),
      scope: config.scope,
      requiredCapabilities: config.requiredCapabilities,
      orchestration: config.orchestration,
      context: harnessContextFingerprintInput(contextBundle),
      lifecycleHooks: harnessLifecycleFingerprintInput(lifecycleHooks),
      mcp: mcpConfigurationFingerprintInput(mcpConfiguration),
      execution: executionFingerprintInput(config.execution, executionEnvironment)
    }))
    .digest("hex")}`,
  algorithm: "sha256" as const
});

export const createCostGuardrails = (config: HarnessConfig) => {
  if (!config.costBudget) {
    return {};
  }
  const pricing = {
    inputCostPer1kTokens: config.costBudget.inputCostPer1kTokens,
    outputCostPer1kTokens: config.costBudget.outputCostPer1kTokens,
    currency: "USD"
  };
  const evaluate = (
    state: AgentRunOutput["state"],
    output?: { usage?: AgentRunOutput["usage"] }
  ) => {
    const status = getAgentBudgetStatus(state, { includeChildRuns: true }, output);
    const estimate = estimateTokenCost({
      inputTokens: status.consumption.inputTokens,
      outputTokens: status.consumption.outputTokens,
      totalTokens: status.consumption.totalTokens
    }, pricing);
    if ((estimate.totalCost ?? 0) >= config.costBudget!.maxCostUsd) {
      return {
        triggered: true as const,
        reason: `Agent cost budget exhausted: USD ${config.costBudget!.maxCostUsd}.`,
        metadata: {
          budgetLimit: "maxCostUsd",
          limit: config.costBudget!.maxCostUsd,
          actual: estimate.totalCost ?? 0,
          currency: "USD"
        }
      };
    }
    return undefined;
  };
  const inputGuardrail: AgentInputGuardrail = ({ state }) => evaluate(state);
  const outputGuardrail: AgentOutputGuardrail = ({ state, output }) => evaluate(
    state,
    { usage: "usage" in output ? output.usage : undefined }
  );
  return {
    inputGuardrails: [inputGuardrail],
    outputGuardrails: [outputGuardrail]
  };
};

export const createProviderCompatibleBudget = (config: HarnessConfig) => createRuntimeBudget(config.budget, false);
