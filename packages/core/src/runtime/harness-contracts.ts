/** Public option and runtime contracts for createHarness and runHarness. */
import { type KnownFilePreload } from "./known-file-preload.js";
import { type TaskTelemetrySnapshot } from './task-telemetry.js';
import { type HarnessSharedBudgetOptions } from "./shared-budget.js";
import { createRequestMeasurements } from '../context/request-measurements.js';
import { createRequestProjection } from '../context/request-projection.js';
import { type HarnessIsolatedMcpSession } from '../integrations/mcp-host-session.js';
import { type HarnessDelegationContract } from "./delegation-contracts.js";
import { UsageLedger, type UsageAccountingOptions } from "./usage-ledger.js";
import { createModelBudget } from "./model-budget.js";
import { createRepairProgress } from "./repair-progress.js";
import type { TaskAcceptanceContract } from '../kernel/records/task-acceptance.js';
import { type HarnessToolPolicy, type HarnessToolPolicyDecision } from "./tool-policy.js";
import path from "node:path";
import { Agent, tool, type AgentApprovalRequest, type AgentApprovalResponse, type AgentRunOutput, type AgentStreamEvent, type LanguageModel } from "@zhivex-ai/agents";
import { type AgentMemoryStore, type AgentRunStore, type AgentTelemetryObserver, type AgentTraceCollector } from "@zhivex-ai/agents/ops";
import { type HarnessConfig, type HarnessConfigInput, type HarnessProviderRegistry } from "./config.js";
import { type HarnessModelCapabilityReport } from "../providers/capabilities.js";
import { Workspace } from "../workspace/workspace.js";
import { type HarnessPersistence } from "../persistence/operations.js";
import { type HarnessMcpClients, type HarnessMcpConfiguration, type HarnessMcpHttpOptions } from "../integrations/mcp.js";
import { type HarnessSubagentRuntime } from "./orchestration.js";
import { type HarnessOciExecutionEnvironment, type HarnessOciRuntimeAdapter } from "../execution/execution-environment.js";
import { type HarnessContextBundle, type HarnessLifecycleEvent, type HarnessLifecycleHookFailure, type HarnessLifecycleHookRegistration } from "../context/context-engineering.js";
import { runHarness } from "./run-harness.js";

export interface CreateHarnessOptions extends HarnessConfigInput {
  /** Experimental: true enables curated local project memory; false disables
   * curated and SDK memory, including caller-supplied memory. Omission preserves
   * the historical SDK integration; CLI hosts explicitly enable curated mode. */
  projectMemory?: boolean;
  /** Experimental: absolute host-owned policy path outside repository authority. */
  toolPolicyFile?: string;
  toolPolicy?: HarnessToolPolicy;
  toolPolicyPaths?: (toolName: string, input: unknown) => readonly string[];
  toolPolicyPathsVersion?: string;
  onToolPolicyDecision?: (toolName: string, decision: HarnessToolPolicyDecision) => void | Promise<void>;
  /** Application-owned least-privilege catalog for strict runs. */
  toolNames?: readonly string[];
  delegationContracts?: readonly HarnessDelegationContract[];
  usageAccounting?: UsageAccountingOptions;
  env?: NodeJS.ProcessEnv;
  providerRegistry?: HarnessProviderRegistry;
  modelInstance?: LanguageModel;
  compactionModelInstance?: LanguageModel;
  store?: AgentRunStore;
  memory?: AgentMemoryStore;
  mcpConfiguration?: HarnessMcpConfiguration | unknown;
  /** Host-issued capability; workspace configuration cannot create this session. */
  isolatedMcpSession?: HarnessIsolatedMcpSession;
  mcpClients?: HarnessMcpClients;
  mcpHttpOptions?: Readonly<Record<string, HarnessMcpHttpOptions>>;
  fetchImplementation?: typeof fetch;
  subagentModels?: Partial<Record<HarnessConfig["orchestration"]["profiles"][number], LanguageModel>>;
  onTelemetryEvent?: AgentTelemetryObserver;
  ociRuntimeAdapter?: HarnessOciRuntimeAdapter;
  lifecycleHooks?: readonly HarnessLifecycleHookRegistration[];
  onLifecycleHookError?: (failure: HarnessLifecycleHookFailure) => void | Promise<void>;
}

export interface ZhivexHarness {
  compactionModel?: LanguageModel;
  usageLedger?: UsageLedger;
  config: HarnessConfig;
  workspace: Workspace;
  agent: Agent<LanguageModel>;
  store: AgentRunStore;
  traceCollector: AgentTraceCollector;
  capabilities: HarnessModelCapabilityReport;
  context: HarnessContextBundle;
  mcpConfiguration: HarnessMcpConfiguration;
  subagents: HarnessSubagentRuntime["agents"];
  executionEnvironment?: HarnessOciExecutionEnvironment;
  persistence?: HarnessPersistence;
  dispatchLifecycle(event: HarnessLifecycleEvent): Promise<readonly HarnessLifecycleHookFailure[]>;
  close(): Promise<void>;
}

export interface HarnessRunDiagnostics {
  readAttempts?: ReturnType<ReturnType<typeof createRequestProjection>["readAttempts"]>;
  requireVerifiedDelivery: boolean;
  requestMeasurements?: ReturnType<ReturnType<typeof createRequestMeasurements>["snapshot"]>;
  approvalTimings?: { durationMs: number; resolved: boolean }[];
  budget?: ReturnType<typeof createModelBudget>["stats"];
  modelTimings?: ReturnType<typeof createModelBudget>["modelTimings"];
  contextMetrics?: ReturnType<typeof createModelBudget>["contextMetrics"];
  progress?: ReturnType<typeof createRepairProgress>["stats"];
}

export interface HarnessRunOptions {
  /** Opt-in host-owned shared SDK token reservations across primary, children and compaction. */
  sharedBudget?: HarnessSharedBudgetOptions;
  /** Experimental, application-owned requirements for a new run. */
  taskAcceptance?: TaskAcceptanceContract;
  onDiagnostics?: (diagnostics: HarnessRunDiagnostics) => void;

  onEvent?: (event: AgentStreamEvent) => void | Promise<void>;
  resolveApprovals?: (
    approvals: readonly AgentApprovalRequest[],
    state: AgentRunOutput["state"]
  ) => Promise<readonly AgentApprovalResponse[] | undefined>;
  /**
   * Application-owned local tools that may complete the run from their approved
   * receipt without another model turn. Only one approved local-tool request is
   * eligible, and it still passes schema validation, signature verification,
   * execution-environment authorization, and durable state persistence. A stale
   * digest rejection from the verified-edit transaction is journaled and
   * returned to the model so a corrected call must cross a new approval
   * boundary. A typed OCI patch-ID mismatch against an unchanged inspected
   * snapshot similarly allows one fresh approval per run; other failures remain terminal.
   */
  terminalReceiptTools?: readonly string[];
  /** Opt-in retries after a known verifier exit failure (0..3, default 0).
   * Counts persisted failure receipts across resumes; each new call requires
   * fresh approval. Timeouts, cancellation and indeterminate effects stay fatal. */
  maxTerminalVerificationRetries?: number;
}

/** Experimental Code host options; the Stable runHarness contract remains unchanged. */
export interface HarnessTaskRunOptions extends HarnessRunOptions {
  /** Opt-in bounded file snapshots for new local runs; never grants read permissions. */
  preloadFiles?: KnownFilePreload;
  taskBudgetExisting?: boolean;
  taskBudgetContinue?: boolean;
  /** Trusted host consent binding, rechecked during durable admission. Never metadata or model input. */
  taskAdmissionReview?: { runId: string; runRevision: number; contractDigest: string; snapshotDigest: string | null; budgetRevision: number };
  telemetryTemperature?: 'cold' | 'warm' | 'unknown';
  onTaskTelemetry?: (telemetry: TaskTelemetrySnapshot) => void;
}
