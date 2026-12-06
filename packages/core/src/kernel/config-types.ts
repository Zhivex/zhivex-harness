/**
 * Configuration constants, types and pure schema migration. Lower layers import
 * these from the kernel; resolution against providers and the filesystem stays
 * in runtime/config.ts, which re-exports everything declared here.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { AgentStoreScope } from "@zhivex-ai/agents/ops";
import { HarnessConfigError } from "./errors.js";

export const PROVIDERS = ["meta", "qwen", "openai", "gemini", "anthropic", "vertex", "bedrock", "azure-openai"] as const;
export type BuiltInHarnessProvider = (typeof PROVIDERS)[number];
export type HarnessProvider = BuiltInHarnessProvider | (string & {});

export const reasoningEffortSchema = z.enum(["default", "none", "minimal", "low", "medium", "high", "xhigh", "max"]);
export type HarnessReasoningEffort = z.infer<typeof reasoningEffortSchema>;

export const DEFAULT_ALLOWED_CHECKS = ["test", "typecheck", "lint", "build"] as const;

export const HARNESS_CONFIG_SCHEMA_VERSION = 5 as const;
export const HARNESS_CONFIG_MIGRATABLE_SCHEMA_VERSIONS = [4, 5] as const;

export const HARNESS_STORE_BACKENDS = ["sqlite", "file"] as const;

export const HARNESS_EXECUTION_BACKENDS = ["none", "oci"] as const;
export const HARNESS_OCI_RUNTIMES = ["docker", "podman"] as const;
export const HARNESS_OCI_SHELL_MODES = ["deny", "ask"] as const;
export const HARNESS_EXECUTION_POLICY_VERSION = "2026-09-19-v5-scoped-oci" as const;

export const DEFAULT_OCI_EXECUTION = {
  runtime: "docker",
  image: "node:24-bookworm-slim",
  allowedCommands: ["node", "npm"],
  shellMode: "deny",
  maxProcessRuntimeMs: 120_000,
  maxProcessOutputBytes: 20_000,
  maxMemoryMb: 1_024,
  maxPids: 128,
  maxCpus: 2,
  maxWorkspaceBytes: 64 * 1024 * 1024,
  maxFileWriteBytes: 1024 * 1024,
  tmpfsMb: 256
} as const;

export const HARNESS_REQUIRED_CAPABILITIES = [
  "streaming",
  "tools",
  "structured-output",
  "parallel-tools",
  "reasoning",
  "web-search"
] as const;

export const HARNESS_SUBAGENT_PROFILES = [
  "explorer",
  "implementer",
  "tester",
  "reviewer"
] as const;

// Defaults remain finite; callers may explicitly select larger safe integer counts.
export const DEFAULT_HARNESS_MAX_STEPS = 50;

export const DEFAULT_HARNESS_BUDGET = {
  maxToolCalls: 32,
  maxToolErrors: 4,
  maxInputTokens: 100_000,
  maxOutputTokens: 30_000,
  maxTotalTokens: 120_000,
  includeChildRuns: true
} as const;

export const DEFAULT_HARNESS_COMPACTION = {
  maxMessages: 60,
  maxEstimatedInputTokens: 40_000,
  keepRecentMessages: 12
} as const;

export const DEFAULT_SUBAGENT_BUDGET = {
  maxSteps: 8,
  maxToolCalls: 16,
  maxToolErrors: 3,
  maxInputTokens: 30_000,
  maxOutputTokens: 8_000,
  maxTotalTokens: 36_000,
  includeChildRuns: false
} as const;

export type HarnessStoreBackend = (typeof HARNESS_STORE_BACKENDS)[number];
export type HarnessExecutionBackend = (typeof HARNESS_EXECUTION_BACKENDS)[number];
export type HarnessOciRuntime = (typeof HARNESS_OCI_RUNTIMES)[number];
export type HarnessOciShellMode = (typeof HARNESS_OCI_SHELL_MODES)[number];
export type HarnessRequiredCapability = (typeof HARNESS_REQUIRED_CAPABILITIES)[number];
export type HarnessSubagentProfile = (typeof HARNESS_SUBAGENT_PROFILES)[number];

export interface HarnessBudget {
  /** Disable cumulative token ceilings; numeric ceilings remain stored but inactive. */
  unlimitedTokens?: boolean;
  /** Disable cumulative step/call ceilings; stored numbers are inactive. */
  unlimitedSteps?: boolean;
  unlimitedToolCalls?: boolean;
  maxSteps: number;
  maxToolCalls: number;
  maxToolErrors: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  maxTotalTokens: number;
  includeChildRuns: boolean;
}

export interface HarnessCompactionConfig {
  model?: { provider: string; model: string };
  maxMessages: number;
  maxEstimatedInputTokens: number;
  keepRecentMessages: number;
}

export interface HarnessCostBudget {
  maxCostUsd: number;
  inputCostPer1kTokens: number;
  outputCostPer1kTokens: number;
}

export interface HarnessOrchestrationConfig {
  profiles: readonly HarnessSubagentProfile[];
  childBudget: HarnessBudget;
  childTimeoutMs: number;
  maxParallelReviews: number;
}

export interface HarnessContextConfig {
  enabled: boolean;
  configPath: string;
}

export type HarnessExecutionConfig =
  | { backend: "none" }
  | {
      backend: "oci";
      policyVersion: typeof HARNESS_EXECUTION_POLICY_VERSION;
      runtime: HarnessOciRuntime;
      image: string;
      allowedCommands: readonly string[];
      shellMode: HarnessOciShellMode;
      maxProcessRuntimeMs: number;
      maxProcessOutputBytes: number;
      maxMemoryMb: number;
      maxPids: number;
      maxCpus: number;
      maxWorkspaceBytes: number;
      maxFileWriteBytes: number;
      tmpfsMb: number;
    };

export interface HarnessConfig {
  schemaVersion: typeof HARNESS_CONFIG_SCHEMA_VERSION;
  provider: HarnessProvider;
  model: string;
  reasoningEffort?: HarnessReasoningEffort;
  workspace: string;
  stateDirectory: string;
  storeBackend: HarnessStoreBackend;
  scope: AgentStoreScope;
  maxSteps: number;
  timeoutMs: number;
  /** Disable the cumulative run deadline; per-operation timeouts remain. */
  unlimitedDuration?: boolean;
  requireVerifiedDelivery: boolean;
  budget: HarnessBudget;
  costBudget?: HarnessCostBudget;
  compaction: HarnessCompactionConfig;
  allowedChecks: readonly string[];
  requiredCapabilities: readonly HarnessRequiredCapability[];
  orchestration: HarnessOrchestrationConfig;
  context: HarnessContextConfig;
  execution: HarnessExecutionConfig;
  mcpConfigPath?: string;
}

export interface HarnessConfigInput {
  schemaVersion?: number;
  provider?: string;
  model?: string;
  reasoningEffort?: HarnessReasoningEffort;
  workspace?: string;
  stateDirectory?: string;
  storeBackend?: string;
  tenantId?: string;
  userId?: string;
  namespace?: string;
  maxSteps?: number;
  timeoutMs?: number;
  /** Require an actual verified repair instead of allowing an analysis-only completion. */
  requireVerifiedDelivery?: boolean;
  maxToolCalls?: number;
  maxToolErrors?: number;
  /** Disable cumulative token budgets for the main run and all subagents. */
  unlimitedTokens?: boolean;
  unlimitedSteps?: boolean;
  unlimitedToolCalls?: boolean;
  unlimitedDuration?: boolean;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  maxTotalTokens?: number;
  maxCostUsd?: number;
  inputCostPerMillion?: number;
  outputCostPerMillion?: number;
  compactionMaxMessages?: number;
  compactionMaxEstimatedInputTokens?: number;
  compactionKeepRecentMessages?: number;
  /** Explicit utility route. Omit for deterministic, zero-call compaction. */
  compactionModel?: string;
  compactionProvider?: string;
  allowedChecks?: readonly string[];
  requiredCapabilities?: readonly string[];
  subagentProfiles?: readonly string[];
  subagentMaxSteps?: number;
  subagentMaxToolCalls?: number;
  subagentMaxToolErrors?: number;
  subagentMaxInputTokens?: number;
  subagentMaxOutputTokens?: number;
  subagentMaxTotalTokens?: number;
  subagentTimeoutMs?: number;
  maxParallelReviews?: number;
  projectContext?: boolean;
  contextConfigPath?: string;
  executionBackend?: string;
  ociRuntime?: string;
  ociImage?: string;
  ociAllowedCommands?: readonly string[];
  ociShellMode?: string;
  ociMaxProcessRuntimeMs?: number;
  ociMaxProcessOutputBytes?: number;
  ociMaxMemoryMb?: number;
  ociMaxPids?: number;
  ociMaxCpus?: number;
  ociMaxWorkspaceBytes?: number;
  ociMaxFileWriteBytes?: number;
  ociTmpfsMb?: number;
  mcpConfigPath?: string;
}

export interface HarnessConfigMigrationResult {
  fromVersion: (typeof HARNESS_CONFIG_MIGRATABLE_SCHEMA_VERSIONS)[number];
  toVersion: typeof HARNESS_CONFIG_SCHEMA_VERSION;
  config: HarnessConfigInput;
  notes: readonly string[];
}

/**
 * Migrates a persisted configuration input without consulting process
 * environment variables or resolving filesystem paths. Schema 4 predates
 * project-context discovery and OCI shell exposure, so the migration records
 * both features as disabled to preserve the behavior of the original input.
 */
export const migrateHarnessConfigInput = (
  input: HarnessConfigInput
): HarnessConfigMigrationResult => {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new HarnessConfigError("Harness config migration requires an object.");
  }
  const fromVersion = input.schemaVersion;
  if (
    fromVersion !== 4 &&
    fromVersion !== HARNESS_CONFIG_SCHEMA_VERSION
  ) {
    throw new HarnessConfigError(
      `Unsupported config schema version for migration: ${String(fromVersion)}. ` +
      `Supported source versions: ${HARNESS_CONFIG_MIGRATABLE_SCHEMA_VERSIONS.join(", ")}.`
    );
  }
  if (fromVersion === HARNESS_CONFIG_SCHEMA_VERSION) {
    return {
      fromVersion,
      toVersion: HARNESS_CONFIG_SCHEMA_VERSION,
      config: { ...input },
      notes: []
    };
  }
  return {
    fromVersion,
    toVersion: HARNESS_CONFIG_SCHEMA_VERSION,
    config: {
      ...input,
      schemaVersion: HARNESS_CONFIG_SCHEMA_VERSION,
      projectContext: false,
      ...(input.executionBackend === "oci" ? { ociShellMode: "deny" } : {})
    },
    notes: [
      "Project context remains disabled to preserve schema 4 behavior; enable it explicitly after reviewing repository instructions.",
      ...(input.executionBackend === "oci"
        ? ["OCI shell exposure remains denied to preserve schema 4 behavior."]
        : [])
    ]
  };
};

export const defaultHarnessNamespace = (workspace: string) =>
  `workspace-${createHash("sha256").update(workspace).digest("hex").slice(0, 16)}`;

/** Project stored settings into the active SDK policy without inactive ceilings. */
export const effectiveRuntimeBudget = (budget: HarnessConfig["budget"]) => {
  const { unlimitedTokens, unlimitedSteps, unlimitedToolCalls, maxSteps, maxToolCalls,
    maxInputTokens, maxOutputTokens, maxTotalTokens, ...technicalBudget } = budget;
  return { ...technicalBudget, ...(unlimitedSteps ? {} : { maxSteps }), ...(unlimitedToolCalls ? {} : { maxToolCalls }),
    ...(unlimitedTokens ? {} : { maxInputTokens, maxOutputTokens, maxTotalTokens }) };
};
