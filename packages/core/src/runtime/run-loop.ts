import type { createOciDelivery } from "./oci-delivery.js";
import type { createRepairController } from "./repair-controller.js";
import { type composeRunInterruption, settleInterruptedRun } from "./run-interruption.js";
import type { AgentRunInput, AgentRunOutput, LanguageModel } from "@zhivex-ai/agents";
import { HarnessExecutionError, HarnessStateConflictError, normalizeHarnessError } from "../kernel/errors.js";
import type { ZhivexHarness, HarnessRunOptions } from "./harness-contracts.js";
import { executeTerminalReceiptTool } from "./terminal-receipt.js";
import { collectRunEvents } from "./run-events.js";
import { finalizeCheckpoint } from "./run-finalization.js";
import { createRunApprovals } from "./run-approvals.js";

export interface PreparedRun {
  harness: ZhivexHarness;
  authorityHost: ZhivexHarness;
  input: AgentRunInput<LanguageModel>;
  options: HarnessRunOptions;
  runId: string;
  executionFailure: AbortController;
  interruptionKind: ReturnType<typeof composeRunInterruption>["kind"];
  delivery: ReturnType<typeof createOciDelivery> | undefined;
  policyController: ReturnType<typeof createRepairController> | undefined;
  approvalTimings: { durationMs: number; resolved: boolean }[];
  reportDiagnostics: () => void;
}

export async function runPrepared(context: PreparedRun): Promise<AgentRunOutput> {
  const { harness, input, options, runId, interruptionKind, reportDiagnostics } = context;
  const { dispatchResolvedApprovals, announce, resolve } = createRunApprovals(context);
  const maxVerificationRetries = options.maxTerminalVerificationRetries ?? (harness.config.requireVerifiedDelivery ? 2 : 0);
  if (!Number.isSafeInteger(maxVerificationRetries) || maxVerificationRetries < 0 || maxVerificationRetries > 3) {
    throw new Error("maxTerminalVerificationRetries must be an integer from 0 to 3.");
  }
  let nextInput: AgentRunInput<LanguageModel> = "state" in input
    ? input
    : { ...input, runId };
  let lifecycleFinished = false;
  const dispatchFinished = async (status: string) => {
    lifecycleFinished = true;
    await harness.dispatchLifecycle({ type: "run-finished", runId, status });
  };
  const continuationOptions = {
    ...(input.maxSteps !== undefined ? { maxSteps: input.maxSteps } : {}),
    ...(input.context !== undefined ? { context: input.context } : {}),
    ...(input.tools !== undefined ? { tools: input.tools } : {}),
    ...(input.toolChoice !== undefined ? { toolChoice: input.toolChoice } : {}),
    ...(input.toolExecution !== undefined ? { toolExecution: input.toolExecution } : {}),
    ...(input.toolApprovalPolicy !== undefined ? { toolApprovalPolicy: input.toolApprovalPolicy } : {}),
    ...(input.executionEnvironment !== undefined ? { executionEnvironment: input.executionEnvironment } : {}),
    ...(input.compaction !== undefined ? { compaction: input.compaction } : {}),
    ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
    ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
    ...(input.reasoning !== undefined ? { reasoning: input.reasoning } : {}),
    ...(input.providerOptions !== undefined ? { providerOptions: input.providerOptions } : {}),
    ...(input.policy !== undefined ? { policy: input.policy } : {}),
    ...(input.abortSignal !== undefined ? { abortSignal: input.abortSignal } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.maxRetries !== undefined ? { maxRetries: input.maxRetries } : {}),
    ...(input.retryBackoffMs !== undefined ? { retryBackoffMs: input.retryBackoffMs } : {})
  } satisfies Partial<AgentRunInput<LanguageModel>>;

  await harness.dispatchLifecycle({
    type: "run-started",
    runId,
    provider: harness.agent.model.provider,
    model: harness.agent.model.modelId
  });
  if ("state" in input && input.approvals) {
    await dispatchResolvedApprovals(input.approvals, input.state.pendingApprovals);
  }

  try {
    for (let approvalRound = 0; approvalRound < 50; approvalRound += 1) {
      if ("state" in nextInput && nextInput.state.harness && harness.agent.harness) {
        const expected = harness.agent.harness;
        const actual = nextInput.state.harness;
        if (
          actual.id !== expected.id ||
          actual.version !== expected.version ||
          actual.fingerprint !== expected.fingerprint
        ) {
          throw new HarnessStateConflictError(
            `Run ${nextInput.state.runId} was created by a different harness fingerprint and cannot be resumed.`
          );
        }
      }
      const collected = await collectRunEvents(context, nextInput);
      let result = await finalizeCheckpoint(context, collected);
      await announce(result);

      if (result.status !== "waiting_approval" || result.state.pendingApprovals.length === 0) {
        await dispatchFinished(result.status);
        return result;
      }

      const resolution = await resolve(result);
      if (!resolution) return result;
      result = resolution.result;
      const { approvals } = resolution;

      const terminalTools = new Set(options.terminalReceiptTools ?? (harness.config.requireVerifiedDelivery
        ? ["verify_and_apply_environment_patch", "verify_and_apply_reviewed_edits"] : []));
      if (
        result.state.pendingApprovals.length === 1 &&
        approvals.length === 1 &&
        approvals[0]?.approve === true &&
        terminalTools.has(result.state.pendingApprovals[0]!.name)
      ) {
        let terminalResult = await executeTerminalReceiptTool(
          harness,
          result,
          result.state.pendingApprovals[0]!,
          approvals[0]!,
          maxVerificationRetries,
          input.abortSignal
        );
        const savedTerminal = await harness.store.load(runId, terminalResult.state.scope);
        if (savedTerminal && savedTerminal.revision === terminalResult.state.revision && savedTerminal.status === "failed") {
          terminalResult = { ...terminalResult, status: "failed", state: savedTerminal,
            outputText: savedTerminal.outputText, ...(savedTerminal.error ? { error: savedTerminal.error } : {}) };
          await dispatchFinished("failed");
          return terminalResult;
        }
        if (terminalResult.status === "completed") {
          await dispatchFinished(terminalResult.status);
          return terminalResult;
        }
        nextInput = {
          ...continuationOptions,
          state: terminalResult.state
        };
        continue;
      }

      nextInput = {
        ...continuationOptions,
        state: result.state,
        approvals: [...approvals]
      };
    }

    throw new HarnessExecutionError("The run exceeded the limit of 50 approval rounds.");
  } catch (error) {
    const interruption = interruptionKind();
    if (interruption && !lifecycleFinished) {
      const interrupted = await settleInterruptedRun(harness.store, runId,
        "state" in input ? input.state.scope : input.scope, interruption);
      if (interrupted) {
        await options.onEvent?.({ type: "agent-run-finish", status: interrupted.status, state: interrupted.state });
        await dispatchFinished(interrupted.status);
        return interrupted;
      }
    }
    if (!lifecycleFinished) {
      await harness.dispatchLifecycle({ type: "run-finished", runId, status: "failed" });
    }
    throw normalizeHarnessError(error);
  } finally { reportDiagnostics(); }
}
