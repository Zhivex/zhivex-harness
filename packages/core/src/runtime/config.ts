import { reasoningEffortSchema, type HarnessReasoningEffort } from "../providers/reasoning.js";
import { markTaskTransportModel } from './task-transport.js';
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";

import type { LanguageModel } from "@zhivex-ai/agents";
import type { AgentStoreScope } from "@zhivex-ai/agents/ops";
import { HarnessConfigError, HarnessProviderError } from "../kernel/errors.js";
import {
  BUILTIN_PROVIDER_REGISTRATIONS,
  DEFAULT_PROVIDER_REGISTRY,
  PROVIDERS,
  PROVIDER_DESCRIPTORS,
  createProviderRegistry,
  type BuiltInHarnessProvider,
  type HarnessProvider,
  type HarnessProviderRegistry,
  type ProviderAvailability,
  type ProviderCapability,
  type ProviderCredentials,
  type ProviderDescriptor,
  type ProviderDiagnosticsDescriptor,
  type ProviderEnumDiagnostic,
  type ProviderModelFactory,
  type ProviderModelFactoryContext,
  type ProviderPresenceDiagnostic,
  type ProviderRegistration,
  type ProviderSupport
} from "../providers/providers.js";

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

const integerOption = (
  name: string,
  input: number | undefined,
  envValue: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number
) => {
  const value = input ?? (envValue === undefined ? fallback : Number(envValue));
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new HarnessConfigError(`${name} must be an integer between ${minimum} and ${maximum}.`);
  }
  return value;
};

const scopeValue = (name: string, value: string | undefined, fallback?: string) => {
  const configured = value?.trim();
  const normalized = configured || fallback?.trim();
  if (!normalized) {
    return undefined;
  }
  if (normalized.length > 128 || /[\u0000-\u001f\u007f]/.test(normalized)) {
    throw new HarnessConfigError(`${name} must contain 1-128 printable characters.`);
  }
  if (name === "userId" && normalized === "*") {
    throw new HarnessConfigError('userId cannot be the reserved "*" scope marker.');
  }
  return normalized;
};

const nonNegativeNumberOption = (
  name: string,
  input: number | undefined,
  envValue: string | undefined
) => {
  if (input === undefined && envValue === undefined) {
    return undefined;
  }
  const value = input ?? Number(envValue);
  if (!Number.isFinite(value) || value! < 0) {
    throw new HarnessConfigError(`${name} must be a non-negative number.`);
  }
  return value!;
};

export const defaultHarnessNamespace = (workspace: string) =>
  `workspace-${createHash("sha256").update(workspace).digest("hex").slice(0, 16)}`;

const canonicalStateDirectory = (
  requestedWorkspace: string,
  canonicalWorkspace: string,
  configured: string | undefined
) => {
  if (!configured) {
    return path.join(canonicalWorkspace, ".zhivex-harness", "runs");
  }
  const requestedStateDirectory = path.resolve(configured);
  const relative = path.relative(requestedWorkspace, requestedStateDirectory);
  const insideRequestedWorkspace = relative === "" || (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
  return insideRequestedWorkspace
    ? path.resolve(canonicalWorkspace, relative)
    : requestedStateDirectory;
};

const resolveAllowedChecks = (configured: readonly string[] | undefined) => {
  const source = configured ?? (
    process.env.ZHIVEX_HARNESS_ALLOWED_CHECKS === undefined
      ? DEFAULT_ALLOWED_CHECKS
      : process.env.ZHIVEX_HARNESS_ALLOWED_CHECKS.split(",")
  );
  const checks = [...new Set(source.map((value) => value.trim()).filter(Boolean))];
  if (checks.length > 50) {
    throw new HarnessConfigError("allowedChecks cannot contain more than 50 script names.");
  }
  const invalid = checks.find((value) => !/^[A-Za-z0-9][A-Za-z0-9:_-]{0,63}$/.test(value));
  if (invalid) {
    throw new HarnessConfigError(
      `Invalid allowed check name: ${invalid}. Use 1-64 letters, digits, colon, underscore, or hyphen.`
    );
  }
  return checks;
};

const commaSeparatedValues = (
  configured: readonly string[] | undefined,
  envValue: string | undefined,
  fallback: readonly string[]
) => configured ?? (envValue === undefined ? fallback : envValue.split(","));

const resolveRequiredCapabilities = (configured: readonly string[] | undefined) => {
  const values = commaSeparatedValues(
    configured,
    process.env.ZHIVEX_HARNESS_REQUIRED_CAPABILITIES,
    ["streaming", "tools"]
  );
  const capabilities = [...new Set(values.map((value) => value.trim()).filter(Boolean))];
  const invalid = capabilities.find((value) =>
    !(HARNESS_REQUIRED_CAPABILITIES as readonly string[]).includes(value)
  );
  if (invalid) {
    throw new HarnessConfigError(
      `Unknown required capability: ${invalid}. Use ${HARNESS_REQUIRED_CAPABILITIES.join(", ")}.`
    );
  }
  return capabilities as HarnessRequiredCapability[];
};

const resolveSubagentProfiles = (configured: readonly string[] | undefined) => {
  const values = commaSeparatedValues(
    configured,
    process.env.ZHIVEX_HARNESS_SUBAGENTS,
    HARNESS_SUBAGENT_PROFILES
  );
  const profiles = [...new Set(values.map((value) => value.trim()).filter(Boolean))];
  const invalid = profiles.find((value) =>
    !(HARNESS_SUBAGENT_PROFILES as readonly string[]).includes(value)
  );
  if (invalid) {
    throw new HarnessConfigError(
      `Unknown subagent profile: ${invalid}. Use ${HARNESS_SUBAGENT_PROFILES.join(", ")}.`
    );
  }
  return profiles as HarnessSubagentProfile[];
};

const resolveOciAllowedCommands = (configured: readonly string[] | undefined) => {
  const values = commaSeparatedValues(
    configured,
    process.env.ZHIVEX_HARNESS_OCI_ALLOWED_COMMANDS,
    DEFAULT_OCI_EXECUTION.allowedCommands
  );
  const commands = [...new Set(values.map((value) => value.trim()).filter(Boolean))];
  if (commands.length === 0 || commands.length > 50) {
    throw new HarnessConfigError("ociAllowedCommands must contain between 1 and 50 executable names.");
  }
  const invalid = commands.find((value) => !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(value));
  if (invalid) {
    throw new HarnessConfigError(`Invalid OCI command name: ${invalid}. Use a bare executable name without a path.`);
  }
  if (!commands.some((command) => ["npm", "pnpm", "yarn", "bun"].includes(command))) {
    throw new HarnessConfigError(
      "ociAllowedCommands must include npm, pnpm, yarn, or bun so declared package checks remain available."
    );
  }
  return commands;
};

const resolveExecutionConfig = (input: HarnessConfigInput): HarnessExecutionConfig => {
  const backend = (input.executionBackend ?? process.env.ZHIVEX_HARNESS_EXECUTION ?? "none")
    .trim()
    .toLowerCase();
  if (!(HARNESS_EXECUTION_BACKENDS as readonly string[]).includes(backend)) {
    throw new HarnessConfigError(`executionBackend must be one of: ${HARNESS_EXECUTION_BACKENDS.join(", ")}.`);
  }
  if (backend === "none") {
    return { backend: "none" };
  }
  const runtime = (input.ociRuntime ?? process.env.ZHIVEX_HARNESS_OCI_RUNTIME ?? DEFAULT_OCI_EXECUTION.runtime)
    .trim()
    .toLowerCase();
  if (!(HARNESS_OCI_RUNTIMES as readonly string[]).includes(runtime)) {
    throw new HarnessConfigError(`ociRuntime must be one of: ${HARNESS_OCI_RUNTIMES.join(", ")}.`);
  }
  const image = (input.ociImage ?? process.env.ZHIVEX_HARNESS_OCI_IMAGE ?? DEFAULT_OCI_EXECUTION.image).trim();
  if (!image || image.length > 512 || /[\u0000-\u001f\u007f\s]/.test(image) || image.startsWith("-")) {
    throw new HarnessConfigError("ociImage must be a non-empty OCI image reference without whitespace or control characters.");
  }
  const shellMode = (
    input.ociShellMode ??
    process.env.ZHIVEX_HARNESS_OCI_SHELL ??
    DEFAULT_OCI_EXECUTION.shellMode
  ).trim().toLowerCase();
  if (!(HARNESS_OCI_SHELL_MODES as readonly string[]).includes(shellMode)) {
    throw new HarnessConfigError(`ociShellMode must be one of: ${HARNESS_OCI_SHELL_MODES.join(", ")}.`);
  }
  const maxWorkspaceBytes = integerOption(
    "ociMaxWorkspaceBytes",
    input.ociMaxWorkspaceBytes,
    process.env.ZHIVEX_HARNESS_OCI_MAX_WORKSPACE_BYTES,
    DEFAULT_OCI_EXECUTION.maxWorkspaceBytes,
    1024 * 1024,
    1024 * 1024 * 1024
  );
  const maxFileWriteBytes = integerOption(
    "ociMaxFileWriteBytes",
    input.ociMaxFileWriteBytes,
    process.env.ZHIVEX_HARNESS_OCI_MAX_FILE_WRITE_BYTES,
    DEFAULT_OCI_EXECUTION.maxFileWriteBytes,
    1024,
    16 * 1024 * 1024
  );
  if (maxFileWriteBytes > maxWorkspaceBytes) {
    throw new HarnessConfigError("ociMaxFileWriteBytes cannot exceed ociMaxWorkspaceBytes.");
  }
  return {
    backend: "oci",
    policyVersion: HARNESS_EXECUTION_POLICY_VERSION,
    runtime: runtime as HarnessOciRuntime,
    image,
    allowedCommands: resolveOciAllowedCommands(input.ociAllowedCommands),
    shellMode: shellMode as HarnessOciShellMode,
    maxProcessRuntimeMs: integerOption("ociMaxProcessRuntimeMs", input.ociMaxProcessRuntimeMs, process.env.ZHIVEX_HARNESS_OCI_MAX_PROCESS_RUNTIME_MS, DEFAULT_OCI_EXECUTION.maxProcessRuntimeMs, 1_000, 60 * 60_000),
    maxProcessOutputBytes: integerOption("ociMaxProcessOutputBytes", input.ociMaxProcessOutputBytes, process.env.ZHIVEX_HARNESS_OCI_MAX_PROCESS_OUTPUT_BYTES, DEFAULT_OCI_EXECUTION.maxProcessOutputBytes, 1_024, 1024 * 1024),
    maxMemoryMb: integerOption("ociMaxMemoryMb", input.ociMaxMemoryMb, process.env.ZHIVEX_HARNESS_OCI_MAX_MEMORY_MB, DEFAULT_OCI_EXECUTION.maxMemoryMb, 64, 64 * 1024),
    maxPids: integerOption("ociMaxPids", input.ociMaxPids, process.env.ZHIVEX_HARNESS_OCI_MAX_PIDS, DEFAULT_OCI_EXECUTION.maxPids, 16, 4_096),
    maxCpus: integerOption("ociMaxCpus", input.ociMaxCpus, process.env.ZHIVEX_HARNESS_OCI_MAX_CPUS, DEFAULT_OCI_EXECUTION.maxCpus, 1, 64),
    maxWorkspaceBytes,
    maxFileWriteBytes,
    tmpfsMb: integerOption("ociTmpfsMb", input.ociTmpfsMb, process.env.ZHIVEX_HARNESS_OCI_TMPFS_MB, DEFAULT_OCI_EXECUTION.tmpfsMb, 16, 4_096)
  };
};

const canonicalWorkspaceFile = (
  requestedWorkspace: string,
  canonicalWorkspace: string,
  configured: string | undefined
) => {
  if (!configured?.trim()) {
    return undefined;
  }
  const requestedPath = path.resolve(requestedWorkspace, configured.trim());
  const relative = path.relative(requestedWorkspace, requestedPath);
  const insideRequestedWorkspace = relative === "" || (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
  return insideRequestedWorkspace
    ? path.resolve(canonicalWorkspace, relative)
    : requestedPath;
};

const canonicalProjectContextFile = (
  requestedWorkspace: string,
  canonicalWorkspace: string,
  configured: string
) => {
  const candidate = canonicalWorkspaceFile(requestedWorkspace, canonicalWorkspace, configured)!;
  const relative = path.relative(canonicalWorkspace, candidate);
  if (
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new HarnessConfigError("contextConfigPath must resolve inside the workspace.");
  }
  return candidate;
};

export const parseProvider = (
  value: string | undefined,
  registry: HarnessProviderRegistry = DEFAULT_PROVIDER_REGISTRY
): HarnessProvider => {
  try {
    return registry.parse(value);
  } catch (error) {
    if (error instanceof HarnessConfigError) throw error;
    throw new HarnessConfigError(
      error instanceof Error ? error.message : String(error),
      { cause: error }
    );
  }
};

export const providerDescriptor = (
  provider: HarnessProvider,
  registry: HarnessProviderRegistry = DEFAULT_PROVIDER_REGISTRY
): ProviderDescriptor => registry.descriptor(provider);

export const resolveHarnessConfig = (
  input: HarnessConfigInput = {},
  registry: HarnessProviderRegistry = DEFAULT_PROVIDER_REGISTRY
): HarnessConfig => {
  if (
    input.schemaVersion !== undefined &&
    input.schemaVersion !== HARNESS_CONFIG_SCHEMA_VERSION
  ) {
    throw new HarnessConfigError(
      `Unsupported config schema version: ${input.schemaVersion}. Expected ${HARNESS_CONFIG_SCHEMA_VERSION}.`
    );
  }
  const provider = parseProvider(input.provider ?? process.env.ZHIVEX_HARNESS_PROVIDER, registry);
  const descriptor = providerDescriptor(provider, registry);
  const requestedWorkspace = path.resolve(input.workspace ?? process.cwd());
  let workspace = requestedWorkspace;
  try {
    workspace = realpathSync(requestedWorkspace);
  } catch {
    // Workspace.open and doctor produce the actionable existence/type diagnostic.
  }
  const maxSteps = integerOption(
    "maxSteps",
    input.maxSteps,
    process.env.ZHIVEX_HARNESS_MAX_STEPS,
    DEFAULT_HARNESS_MAX_STEPS,
    1,
    Number.MAX_SAFE_INTEGER
  );
  const storeBackend = (input.storeBackend ?? process.env.ZHIVEX_HARNESS_STORE ?? "sqlite").trim().toLowerCase();
  if (!(HARNESS_STORE_BACKENDS as readonly string[]).includes(storeBackend)) {
    throw new HarnessConfigError(`storeBackend must be one of: ${HARNESS_STORE_BACKENDS.join(", ")}.`);
  }
  const tenantId = scopeValue(
    "tenantId",
    input.tenantId ?? process.env.ZHIVEX_HARNESS_TENANT_ID,
    "local"
  )!;
  const userId = scopeValue("userId", input.userId ?? process.env.ZHIVEX_HARNESS_USER_ID);
  const namespace = scopeValue(
    "namespace",
    input.namespace ?? process.env.ZHIVEX_HARNESS_NAMESPACE,
    defaultHarnessNamespace(workspace)
  );
  const timeoutMs = integerOption(
    "timeoutMs",
    input.timeoutMs,
    process.env.ZHIVEX_HARNESS_TIMEOUT_MS,
    15 * 60_000,
    1_000,
    24 * 60 * 60_000
  );
  for (const key of ["unlimitedTokens", "unlimitedSteps", "unlimitedToolCalls", "unlimitedDuration"] as const) {
    if (input[key] !== undefined && typeof input[key] !== "boolean") throw new HarnessConfigError(`${key} must be a boolean.`);
  }
  const tokenMode = input.unlimitedTokens === undefined ? {} : { unlimitedTokens: input.unlimitedTokens };
  const budget: HarnessBudget = {
    ...tokenMode,
    ...(input.unlimitedSteps === undefined ? {} : { unlimitedSteps: input.unlimitedSteps }),
    ...(input.unlimitedToolCalls === undefined ? {} : { unlimitedToolCalls: input.unlimitedToolCalls }),
    maxSteps,
    maxToolCalls: integerOption("maxToolCalls", input.maxToolCalls, process.env.ZHIVEX_HARNESS_MAX_TOOL_CALLS, DEFAULT_HARNESS_BUDGET.maxToolCalls, 0, Number.MAX_SAFE_INTEGER),
    maxToolErrors: integerOption("maxToolErrors", input.maxToolErrors, process.env.ZHIVEX_HARNESS_MAX_TOOL_ERRORS, DEFAULT_HARNESS_BUDGET.maxToolErrors, 0, 100),
    maxInputTokens: integerOption("maxInputTokens", input.maxInputTokens, process.env.ZHIVEX_HARNESS_MAX_INPUT_TOKENS, DEFAULT_HARNESS_BUDGET.maxInputTokens, 1, 10_000_000),
    maxOutputTokens: integerOption("maxOutputTokens", input.maxOutputTokens, process.env.ZHIVEX_HARNESS_MAX_OUTPUT_TOKENS, DEFAULT_HARNESS_BUDGET.maxOutputTokens, 1, 10_000_000),
    maxTotalTokens: integerOption("maxTotalTokens", input.maxTotalTokens, process.env.ZHIVEX_HARNESS_MAX_TOTAL_TOKENS, DEFAULT_HARNESS_BUDGET.maxTotalTokens, 1, 20_000_000),
    includeChildRuns: true
  };
  if (budget.maxTotalTokens < budget.maxInputTokens || budget.maxTotalTokens < budget.maxOutputTokens) {
    throw new HarnessConfigError("maxTotalTokens must be greater than or equal to the input and output token limits.");
  }
  const maxCostUsd = nonNegativeNumberOption(
    "maxCostUsd",
    input.maxCostUsd,
    process.env.ZHIVEX_HARNESS_MAX_COST_USD
  );
  const inputCostPerMillion = nonNegativeNumberOption(
    "inputCostPerMillion",
    input.inputCostPerMillion,
    process.env.ZHIVEX_HARNESS_INPUT_COST_PER_MILLION
  );
  const outputCostPerMillion = nonNegativeNumberOption(
    "outputCostPerMillion",
    input.outputCostPerMillion,
    process.env.ZHIVEX_HARNESS_OUTPUT_COST_PER_MILLION
  );
  if (maxCostUsd !== undefined && inputCostPerMillion === undefined && outputCostPerMillion === undefined) {
    throw new HarnessConfigError("maxCostUsd requires inputCostPerMillion or outputCostPerMillion pricing.");
  }
  if (maxCostUsd === undefined && (inputCostPerMillion !== undefined || outputCostPerMillion !== undefined)) {
    throw new HarnessConfigError("Token pricing requires maxCostUsd.");
  }
  const compaction: HarnessCompactionConfig = {
    ...(input.compactionModel ? { model: { provider: input.compactionProvider ?? provider, model: input.compactionModel } } : {}),
    maxMessages: integerOption("compactionMaxMessages", input.compactionMaxMessages, process.env.ZHIVEX_HARNESS_COMPACTION_MAX_MESSAGES, DEFAULT_HARNESS_COMPACTION.maxMessages, 4, 10_000),
    maxEstimatedInputTokens: integerOption("compactionMaxEstimatedInputTokens", input.compactionMaxEstimatedInputTokens, process.env.ZHIVEX_HARNESS_COMPACTION_MAX_INPUT_TOKENS, DEFAULT_HARNESS_COMPACTION.maxEstimatedInputTokens, 1_000, 10_000_000),
    keepRecentMessages: integerOption("compactionKeepRecentMessages", input.compactionKeepRecentMessages, process.env.ZHIVEX_HARNESS_COMPACTION_KEEP_RECENT, DEFAULT_HARNESS_COMPACTION.keepRecentMessages, 2, 1_000)
  };
  if (compaction.keepRecentMessages >= compaction.maxMessages) {
    throw new HarnessConfigError("compactionKeepRecentMessages must be smaller than compactionMaxMessages.");
  }
  if (input.compactionProvider && !input.compactionModel) throw new HarnessConfigError("compactionProvider requires compactionModel.");
  if (compaction.model && (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/.test(compaction.model.model) ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(compaction.model.provider))) throw new HarnessConfigError("Invalid compaction model route.");
  const childBudget: HarnessBudget = {
    ...tokenMode,
    maxSteps: integerOption("subagentMaxSteps", input.subagentMaxSteps, process.env.ZHIVEX_HARNESS_SUBAGENT_MAX_STEPS, DEFAULT_SUBAGENT_BUDGET.maxSteps, 1, Number.MAX_SAFE_INTEGER),
    maxToolCalls: integerOption("subagentMaxToolCalls", input.subagentMaxToolCalls, process.env.ZHIVEX_HARNESS_SUBAGENT_MAX_TOOL_CALLS, DEFAULT_SUBAGENT_BUDGET.maxToolCalls, 0, Number.MAX_SAFE_INTEGER),
    maxToolErrors: integerOption("subagentMaxToolErrors", input.subagentMaxToolErrors, process.env.ZHIVEX_HARNESS_SUBAGENT_MAX_TOOL_ERRORS, DEFAULT_SUBAGENT_BUDGET.maxToolErrors, 0, 50),
    maxInputTokens: integerOption("subagentMaxInputTokens", input.subagentMaxInputTokens, process.env.ZHIVEX_HARNESS_SUBAGENT_MAX_INPUT_TOKENS, DEFAULT_SUBAGENT_BUDGET.maxInputTokens, 1, 2_000_000),
    maxOutputTokens: integerOption("subagentMaxOutputTokens", input.subagentMaxOutputTokens, process.env.ZHIVEX_HARNESS_SUBAGENT_MAX_OUTPUT_TOKENS, DEFAULT_SUBAGENT_BUDGET.maxOutputTokens, 1, 2_000_000),
    maxTotalTokens: integerOption("subagentMaxTotalTokens", input.subagentMaxTotalTokens, process.env.ZHIVEX_HARNESS_SUBAGENT_MAX_TOTAL_TOKENS, DEFAULT_SUBAGENT_BUDGET.maxTotalTokens, 1, 4_000_000),
    includeChildRuns: false
  };
  if (childBudget.maxTotalTokens < childBudget.maxInputTokens || childBudget.maxTotalTokens < childBudget.maxOutputTokens) {
    throw new HarnessConfigError("subagentMaxTotalTokens must be greater than or equal to the child input and output token limits.");
  }
  const orchestration: HarnessOrchestrationConfig = {
    profiles: resolveSubagentProfiles(input.subagentProfiles),
    childBudget,
    childTimeoutMs: integerOption(
      "subagentTimeoutMs",
      input.subagentTimeoutMs,
      process.env.ZHIVEX_HARNESS_SUBAGENT_TIMEOUT_MS,
      Math.min(timeoutMs, 5 * 60_000),
      1_000,
      24 * 60 * 60_000
    ),
    maxParallelReviews: integerOption(
      "maxParallelReviews",
      input.maxParallelReviews,
      process.env.ZHIVEX_HARNESS_MAX_PARALLEL_REVIEWS,
      2,
      1,
      4
    )
  };
  const mcpConfigPath = canonicalWorkspaceFile(
    requestedWorkspace,
    workspace,
    input.mcpConfigPath ?? process.env.ZHIVEX_HARNESS_MCP_CONFIG
  );
  const projectContext = input.projectContext ?? process.env.ZHIVEX_HARNESS_PROJECT_CONTEXT !== "0";
  const contextConfigPath = canonicalProjectContextFile(
    requestedWorkspace,
    workspace,
    input.contextConfigPath ?? process.env.ZHIVEX_HARNESS_CONTEXT_CONFIG ?? ".zhivex/harness.json"
  );
  const execution = resolveExecutionConfig(input);
  if (input.requireVerifiedDelivery !== undefined && typeof input.requireVerifiedDelivery !== "boolean") throw new HarnessConfigError("requireVerifiedDelivery must be boolean.");

  return {
    schemaVersion: HARNESS_CONFIG_SCHEMA_VERSION,
    provider,
    model: input.model ?? process.env.ZHIVEX_HARNESS_MODEL ?? descriptor.defaultModel,
    ...(input.reasoningEffort === undefined || input.reasoningEffort === "default" ? {} : { reasoningEffort: reasoningEffortSchema.parse(input.reasoningEffort) }),
    workspace,
    stateDirectory: canonicalStateDirectory(requestedWorkspace, workspace, input.stateDirectory),
    storeBackend: storeBackend as HarnessStoreBackend,
    scope: {
      tenantId,
      ...(userId ? { userId } : {}),
      ...(namespace ? { namespace } : {})
    },
    maxSteps,
    timeoutMs,
    ...(input.unlimitedDuration === undefined ? {} : { unlimitedDuration: input.unlimitedDuration }),
    requireVerifiedDelivery: input.requireVerifiedDelivery ?? false,
    budget,
    ...(maxCostUsd === undefined
      ? {}
      : {
          costBudget: {
            maxCostUsd,
            inputCostPer1kTokens: (inputCostPerMillion ?? 0) / 1_000,
            outputCostPer1kTokens: (outputCostPerMillion ?? 0) / 1_000
          }
        }),
    compaction,
    allowedChecks: resolveAllowedChecks(input.allowedChecks),
    requiredCapabilities: resolveRequiredCapabilities(input.requiredCapabilities),
    orchestration,
    context: {
      enabled: projectContext,
      configPath: contextConfigPath
    },
    execution,
    ...(mcpConfigPath ? { mcpConfigPath } : {})
  };
};

export const createProviderModel = (
  config: Pick<HarnessConfig, "provider" | "model">,
  env: NodeJS.ProcessEnv = process.env,
  registry: HarnessProviderRegistry = DEFAULT_PROVIDER_REGISTRY
): LanguageModel => {
  try {
    const model = registry.createModel(config, env);
    // Meta has continuation retries below the SDK's request ceiling. Custom
    // registries and refreshable injected transports are outside guided tasks.
    return registry === DEFAULT_PROVIDER_REGISTRY && ['anthropic', 'openai', 'gemini', 'vertex', 'qwen', 'bedrock', 'azure-openai'].includes(config.provider)
      ? markTaskTransportModel(model) : model;
  } catch (error) {
    throw new HarnessProviderError(`Provider ${config.provider} could not be initialized.`, {
      cause: error,
      retryable: false
    });
  }
};

export const providerAvailability = (
  env: NodeJS.ProcessEnv = process.env,
  registry: HarnessProviderRegistry = DEFAULT_PROVIDER_REGISTRY
): readonly ProviderAvailability[] => registry.availability(env);

export {
  BUILTIN_PROVIDER_REGISTRATIONS,
  DEFAULT_PROVIDER_REGISTRY,
  PROVIDERS,
  PROVIDER_DESCRIPTORS,
  createProviderRegistry
};

export type {
  BuiltInHarnessProvider,
  HarnessProvider,
  HarnessProviderRegistry,
  ProviderAvailability,
  ProviderCapability,
  ProviderCredentials,
  ProviderDescriptor,
  ProviderDiagnosticsDescriptor,
  ProviderEnumDiagnostic,
  ProviderModelFactory,
  ProviderModelFactoryContext,
  ProviderPresenceDiagnostic,
  ProviderRegistration,
  ProviderSupport
};
