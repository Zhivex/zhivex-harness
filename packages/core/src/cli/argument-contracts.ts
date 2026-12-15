import type { HarnessReasoningEffort } from "../providers/reasoning.js";
import type { AgentStatus } from "@zhivex-ai/agents";
import type { HarnessSubagentProfile } from "../runtime/config.js";
import { HarnessError } from "../kernel/errors.js";

export const CLI_COMMANDS = ["automations", "personal", "agents", "connections", "projects", "application", "init", "run", "review", "chat", "providers", "doctor", "policy", "resume", "runs", "sessions", "checkpoints", "changes", "state", "memory", "export-audit", "verify-audit", "help", "version"] as const;

export const CLI_RUNS_COMMANDS = ["list", "inspect", "cancel", "cleanup", "export", "report"] as const;

export const CLI_SESSIONS_COMMANDS = ["list", "inspect", "rename", "fork", "archive"] as const;

export const CLI_CHANGES_COMMANDS = ["create", "verify"] as const;

export const CLI_STATE_COMMANDS = ["status", "export", "import"] as const;

export type Command = (typeof CLI_COMMANDS)[number];

export type RunsCommand = (typeof CLI_RUNS_COMMANDS)[number];

export type SessionsCommand = (typeof CLI_SESSIONS_COMMANDS)[number];

export type ChangesCommand = (typeof CLI_CHANGES_COMMANDS)[number];

export type StateCommand = (typeof CLI_STATE_COMMANDS)[number];

export interface CliOptions {
  compactionModel?: string;
  compactionProvider?: string;
  serviceFile?: string;
  autoApproveMode?: "manual" | "auto-edits" | "auto-limits";
  autoApproveAllow?: string[];
  applicationDirectory?: string;
  applicationArea?: "assistant" | "code";
  managementAction?: string;
  managementArgs?: string[];
  managementInput?: unknown;
  automationCommand?: "status" | "apply";
  personalCommand?: "tasks" | "reminders" | "notes" | "search-notes" | "note";
  personalQuery?: string;
  personalNoteId?: string;
  personalOffset?: number;
  applicationCommand?: "status" | "start" | "stop";
  command: Command;
  helpTopic?: string;
  profile?: string;
  updateProfile?: boolean;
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
  maxToolCalls?: number;
  maxToolErrors?: number;
  unlimitedTokens?: boolean;
  unlimitedSteps?: boolean;
  unlimitedToolCalls?: boolean;
  unlimitedDuration?: boolean;
  compactionMaxEstimatedInputTokens?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  maxTotalTokens?: number;
  maxCostUsd?: number;
  inputCostPerMillion?: number;
  outputCostPerMillion?: number;
  allowedChecks?: string[];
  requiredCapabilities?: string[];
  subagentProfiles?: HarnessSubagentProfile[];
  reviewers?: HarnessSubagentProfile[];
  routes?: string[];
  subagentMaxSteps?: number;
  subagentMaxToolCalls?: number;
  subagentMaxToolErrors?: number;
  subagentMaxInputTokens?: number;
  subagentMaxOutputTokens?: number;
  subagentMaxTotalTokens?: number;
  subagentTimeoutMs?: number;
  maxParallelReviews?: number;
  executionBackend?: string;
  requireVerifiedDelivery?: boolean;
  ociRuntime?: string;
  ociImage?: string;
  ociAllowedCommands?: string[];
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
  contextConfigPath?: string;
  projectContext?: boolean;
  prompt?: string;
  runId?: string;
  idempotencyKey?: string;
  runsCommand?: RunsCommand;
  reportEnvelopePath?: string;
  sessionsCommand?: SessionsCommand;
  checkpointsCommand?: "list" | "capture" | "inspect" | "prepare" | "review" | "apply" | "recover" | "storage" | "prune-review" | "prune-apply";
  checkpointArguments?: string[];
  changesCommand?: ChangesCommand;
  memoryCommand?: string;
  memoryArguments?: string[];
  memorySource?: string;
  projectMemory?: boolean;
  stateCommand?: StateCommand;
  artifactPath?: string;
  patchPath?: string;
  preconditionsPath?: string;
  verificationTime?: string;
  backupPath?: string;
  sessionId?: string;
  sessionTitle?: string;
  sessionSearch?: string;
  pricingFile?: string;
  toolPolicyFile?: string;
  usageLimitUsd?: number;
  continueSession: boolean;
  implicitCommand: boolean;
  statuses?: AgentStatus[];
  limit?: number;
  cursor?: string;
  before?: number;
  reason?: string;
  cascade: boolean;
  final: boolean;
  apply: boolean;
  yes: boolean;
  approvalMode?: "ask" | "auto" | "restricted";
  approve?: boolean;
  json: boolean;
  jsonl: boolean;
  auditOut?: string;
  signingKeyFile?: string;
}

export class CliUsageError extends HarnessError {
  constructor(message: string) {
    super(message, { code: "CLI_USAGE_INVALID", category: "usage" });
    this.name = "CliUsageError";
  }
}
