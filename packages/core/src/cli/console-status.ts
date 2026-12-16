import type { CliCredentials } from "./cli-credentials.js";
import { USAGE_LEDGER_KEY, formatUsageLedger, inspectUsageLedger } from "../compat/code-support.js";
import { terminalRunFailure } from "./terminal/terminal-ui.js";
import type { AgentRunOutput } from "@zhivex-ai/agents";
import type { ZhivexHarness } from "../runtime/harness.js";
import type { CliSession } from "../persistence/sessions.js";
import type { CliOptions } from "./arguments.js";
import type { resolvedRouting } from "./routing.js";

export function renderConsoleStatus(
  current: CliSession,
  failedState: AgentRunOutput["state"] | undefined,
  routes: ReturnType<typeof resolvedRouting>,
  harness: ZhivexHarness,
  options: CliOptions,
  runtimeOptions: CliOptions,
  messages: AgentRunOutput["messages"],
  credentials: { store: CliCredentials },
  contextTokens: number
) {
  const latest = current.runs.at(-1);
  const routeText = routes.size === 0
    ? "default"
    : [...routes.values()].map((route) => `${route.profile}=${route.provider}:${route.model}`).join(", ");
  const cap = runtimeOptions.usageLimitUsd ?? "none";
  return `session ${current.sessionId} · ${harness.config.provider}/${harness.config.model}` +
    ` · steps ${harness.config.maxSteps} · approvals ${options.approvalMode ?? (options.yes ? "auto" : "ask")} · ${messages.length} messages · routes ${routeText}` +
    `${latest ? ` · last ${latest.runId} (${latest.status})` : ""}` +
    `\nCredential: ${credentials.store.source(harness.config.provider)}. Account access is not checked until your first task.` +
    `\nContext ~${contextTokens} retained tokens. Estimates cover retained messages only; they exclude request instructions and tools. Costs are estimates, not invoices.` +
    `\nNext run cap ${cap}.` +
    (failedState ? `\nLast failure: ${terminalRunFailure(failedState.error)} (${failedState.currentStep}/${failedState.maxSteps} steps).` : "") +
    "\nWhile working: type a draft, Enter queues the next task, Up recalls the last queued task. Ctrl+C stops and clears the queue.";
}

export function printConsoleLedger(metadata: AgentRunOutput["state"]["metadata"] | undefined, runtimeOptions: CliOptions) {
  const summary = inspectUsageLedger(metadata?.[USAGE_LEDGER_KEY]);
  if (typeof summary?.limitUsd === "number" || typeof runtimeOptions.usageLimitUsd === "number") {
    process.stderr.write(formatUsageLedger(metadata?.[USAGE_LEDGER_KEY]) + "\n");
  }
}
