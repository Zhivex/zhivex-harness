/** Completes a run from one approved local-tool receipt without another model turn. */
import { EnvironmentPatchDriftError } from "../execution/patch-diagnostics.js";
import { createHash, randomUUID } from "node:crypto";
import { tool, type AgentApprovalRequest, type AgentApprovalResponse, type AgentRunOutput, type ToolDefinition, type ToolExecutionContext, type ToolSet } from "@zhivex-ai/agents";
import { serializeJsonValue, type ModelMessage } from "@zhivex-ai/core";
import { HarnessStateConflictError } from "../kernel/errors.js";
import { TerminalVerificationFailure, terminalCheckpoint } from "../tools/shared.js";
import type { ZhivexHarness } from "./harness-contracts.js";

const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
};

const localApprovalResolutionPayload = (
  inputDigest: string,
  approve: boolean,
  reason: string | undefined
) => JSON.stringify({ inputDigest, approve, reason: reason ?? null });

const terminalToolCallId = (
  runId: string,
  step: number,
  providerToolCallId: string,
  toolName: string,
  input: unknown
) => `tool_${createHash("sha256")
  .update(`${runId}\0${step}\0${providerToolCallId}\0${toolName}\0${canonicalJson(input)}`)
  .digest("hex")}`;

const recoverableTerminalStaleDigest = (toolName: string, message: string) =>
  toolName === "verify_and_apply_reviewed_edits" && /^Stale patch rejected for .+\.$/.test(message);

// Only a typed, pre-import ID mismatch is recoverable. Unknown effects,
// changed snapshots and binding failures remain terminal.
const patchIdMismatch = (error: unknown): EnvironmentPatchDriftError | undefined => {
  for (let depth = 0; depth < 8 && error instanceof Error; depth++, error = error.cause) {
    if (error instanceof EnvironmentPatchDriftError && error.diagnosticCode === "OCI_PATCH_ID_MISMATCH") return error;
  }
  return undefined;
};

export const executeTerminalReceiptTool = async (harness: ZhivexHarness, waiting: AgentRunOutput,
  approval: AgentApprovalRequest, response: AgentApprovalResponse, retries: number, signal?: AbortSignal) => {
  const store = harness.store;
  if (!store.acquireLease || !store.renewLease || !store.releaseLease) throw new HarnessStateConflictError("Terminal execution requires a lease-capable store.");
  const ownerId = `terminal_${randomUUID()}`;
  const scope = waiting.state.scope;
  if (!await store.acquireLease(waiting.state.runId, { ownerId, ttlMs: 30000 }, scope)) throw new HarnessStateConflictError("Terminal execution is owned by another worker.");
  const controller = new AbortController();
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const checkpoint = async () => {
    combined.throwIfAborted();
    const latest = await store.load(waiting.state.runId, scope);
    if (!latest || latest.status !== "waiting_approval" || latest.revision !== waiting.state.revision) throw new HarnessStateConflictError("Terminal run changed or was cancelled before import.");
    if (!await store.renewLease!(waiting.state.runId, { ownerId, ttlMs: 30000 }, scope)) throw new HarnessStateConflictError("Terminal execution lease was lost.");
  };
  let monitor: Promise<void> | undefined;
  const timer = setInterval(() => { if (!monitor) monitor = checkpoint().catch(error => controller.abort(error)).finally(() => { monitor = undefined; }); }, 1000);
  timer.unref?.();
  try { await checkpoint(); return await executeTerminalReceiptToolOwned(harness, waiting, approval, response, retries, combined, checkpoint); }
  finally { clearInterval(timer); await monitor; await store.releaseLease(waiting.state.runId, ownerId, scope); }
};

const executeTerminalReceiptToolOwned = async (
  harness: ZhivexHarness,
  waiting: AgentRunOutput,
  approval: AgentApprovalRequest,
  response: AgentApprovalResponse,
  maxVerificationRetries: number,
  abortSignal?: AbortSignal,
  checkpoint?: () => Promise<void>
): Promise<AgentRunOutput> => {
  if (
    approval.kind !== "local-tool" ||
    response.provider !== approval.provider ||
    response.approvalRequestId !== approval.id ||
    !response.approve ||
    !approval.toolCallId ||
    approval.step === undefined
  ) {
    throw new Error("Terminal receipt finalization requires one matching approved local-tool request.");
  }
  abortSignal?.throwIfAborted();
  const candidate = (harness.agent.tools as ToolSet | undefined)?.[approval.name];
  if (!candidate || !("execute" in candidate)) {
    throw new Error(`Approved terminal tool ${approval.name} is not locally callable.`);
  }
  const definition = candidate as ToolDefinition;
  const parsedInput = definition.schema.parse(JSON.parse(approval.arguments));
  const serializedInput = serializeJsonValue(parsedInput);
  const session = await harness.executionEnvironment?.acquire({
    runId: waiting.state.runId,
    ...(abortSignal ? { abortSignal } : {}),
    ...(waiting.state.agentId ? { agentId: waiting.state.agentId } : {}),
    ...(waiting.state.scope ? { scope: waiting.state.scope } : {}),
    ...(waiting.state.metadata ? { metadata: waiting.state.metadata } : {})
  });
  if (!session) throw new Error("Terminal receipt finalization requires an active execution environment.");
  const release = session.release?.bind(session); let released = false;
  session.release = async result => { if (!released) { released = true; await release?.(result); } };
  try {

  const toolVersion = [
    definition.approvalVersion,
    `environment:${session.binding.fingerprint}`
  ].filter(Boolean).join("|") || "1";
  const inputDigest = createHash("sha256").update(canonicalJson({
    runId: waiting.state.runId,
    step: approval.step,
    toolCallId: approval.toolCallId,
    toolName: approval.name,
    input: serializedInput,
    toolVersion
  })).digest("hex");
  if (
    approval.id !== `approval_${inputDigest}` ||
    approval.inputDigest !== inputDigest ||
    approval.toolVersion !== toolVersion ||
    approval.arguments !== canonicalJson(serializedInput)
  ) {
    await session.release?.({ status: "failed", error: { message: "Approval binding mismatch." } });
    throw new Error("The terminal tool approval is stale or does not match the current runtime binding.");
  }
  if (harness.agent.toolApprovalSigner) {
    if (!approval.signature) {
      await session.release?.({ status: "failed", error: { message: "Missing approval signature." } });
      throw new Error("The terminal tool approval is missing its required signature.");
    }
    const valid = harness.agent.toolApprovalSigner.verify
      ? await harness.agent.toolApprovalSigner.verify(inputDigest, approval.signature)
      : await harness.agent.toolApprovalSigner.sign(inputDigest) === approval.signature;
    if (!valid) {
      await session.release?.({ status: "failed", error: { message: "Invalid approval signature." } });
      throw new Error("The terminal tool approval signature is invalid.");
    }
  }

  const toolCall = { id: approval.toolCallId, name: approval.name, input: serializedInput };
  const context: ToolExecutionContext & { [terminalCheckpoint]?: () => Promise<void> } = {
    ...(checkpoint ? { [terminalCheckpoint]: checkpoint } : {}),
    runId: waiting.state.runId,
    ...(abortSignal ? { abortSignal } : {}),
    ...(waiting.state.agentId ? { agentId: waiting.state.agentId } : {}),
    ...(harness.agent.name ? { agentName: harness.agent.name } : {}),
    ...(waiting.state.scope ? { scope: waiting.state.scope } : {}),
    ...(waiting.state.metadata ? { metadata: waiting.state.metadata } : {}),
    executionEnvironment: session,
    toolCall,
    step: approval.step,
    model: harness.agent.model,
    idempotencyKey: `${waiting.state.runId}:${approval.toolCallId}`
  };
  const authorization = {
    manifest: session.manifest,
    binding: session.binding,
    tool: definition,
    toolCall,
    input: parsedInput,
    context,
    phase: "execute" as const
  };
  const decision = await session.authorize(authorization);
  if (decision.decision === "deny") {
    await session.release?.({ status: "failed", error: { message: decision.reason } });
    throw new Error(`Terminal tool execution was denied by the execution environment: ${decision.reason}`);
  }

  const resolutionSignature = harness.agent.toolApprovalSigner
    ? await harness.agent.toolApprovalSigner.sign(localApprovalResolutionPayload(
      inputDigest,
      response.approve,
      response.reason
    ))
    : undefined;

  const durableId = terminalToolCallId(
    waiting.state.runId,
    approval.step,
    approval.toolCallId,
    approval.name,
    serializedInput
  );
  const idempotencyKey = `${waiting.state.runId}:${durableId}`;
  const journalCandidate = {
    runId: waiting.state.runId,
    ...(waiting.state.scope ? { scope: waiting.state.scope } : {}),
    toolCallId: durableId,
    toolName: approval.name,
    status: "pending" as const,
    idempotencyKey,
    revision: 0,
    input: serializedInput,
    updatedAt: Date.now()
  };
  const journal = harness.store.claimToolExecution
    ? await harness.store.claimToolExecution(journalCandidate)
    : undefined;
  let output;
  try {
    if (journal && !journal.claimed) {
      if (journal.entry.status === "completed") {
        output = journal.entry.output ?? null;
      } else if (journal.entry.status === "failed") {
        throw new Error(journal.entry.error?.message ?? `Tool "${approval.name}" previously failed.`);
      } else {
        throw new Error(`Tool "${approval.name}" has an indeterminate durable execution.`);
      }
    } else {
      abortSignal?.throwIfAborted();
      output = serializeJsonValue(await session.execute(authorization, () =>
        definition.execute(parsedInput, { ...context, idempotencyKey })
      ));
      if (journal?.claimed && harness.store.completeToolExecution) {
        await harness.store.completeToolExecution({
          ...journal.entry,
          status: "completed",
          output,
          completedAt: Date.now(),
          updatedAt: Date.now()
        }, { expectedRevision: journal.entry.revision });
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (journal?.claimed && harness.store.completeToolExecution) {
      await Promise.resolve(harness.store.completeToolExecution({
        ...journal.entry,
        status: "failed",
        error: { message },
        completedAt: Date.now(),
        updatedAt: Date.now()
      }, { expectedRevision: journal.entry.revision })).catch(() => undefined);
    }
    await session.release?.({
      status: "failed",
      error: { message }
    });
    const priorVerificationFailures = waiting.toolResults.filter((result) =>
      result.isError && ["verify_and_apply_environment_patch", "verify_and_apply_reviewed_edits"].includes(result.toolName) &&
      result.output && typeof result.output === "object" && !Array.isArray(result.output) &&
      result.output.kind === "terminal-verification-failure"
    ).length;
    const recoverVerifier = ["verify_and_apply_environment_patch", "verify_and_apply_reviewed_edits"].includes(approval.name) &&
      error instanceof TerminalVerificationFailure && error.recoverable &&
      priorVerificationFailures < maxVerificationRetries;
    const recoverPatchId = approval.name === "apply_environment_patch" && patchIdMismatch(error) !== undefined &&
      !waiting.toolResults.some(result => result.isError && result.toolName === "apply_environment_patch" &&
        result.output && typeof result.output === "object" && !Array.isArray(result.output) &&
        result.output.kind === "terminal-patch-id-mismatch");
    if (!recoverableTerminalStaleDigest(approval.name, message) && !recoverVerifier && !recoverPatchId) throw error;

    const now = Date.now();
    const toolResult = {
      toolCallId: approval.toolCallId,
      toolName: approval.name,
      error: { message },
      isError: true,
      ...(recoverPatchId ? {
        output: { kind: "terminal-patch-id-mismatch", diagnosticCode: "OCI_PATCH_ID_MISMATCH",
          instruction: "The submitted patch ID differs from the inspected unchanged patch. No patch was imported. Call inspect_environment_patch again, and request a new apply_environment_patch approval with {} so the runtime binds the inspected reference. This recovery is allowed once per run." }
      } : {}),
      ...(recoverVerifier && error instanceof TerminalVerificationFailure ? {
        output: { kind: "terminal-verification-failure", verification: error.verification,
          instruction: "Diagnose the failed verifier with a focused command, correct the check or repair, then inspect the patch and request a new verified import. The patch has not been imported." }
      } : {})
    };
    const messages: ModelMessage[] = [
      ...waiting.messages,
      { role: "tool", parts: [{ type: "tool-result", toolResult }] }
    ];
    const steps = waiting.steps.map((step) => step.index === approval.step
      ? {
          ...step,
          status: "completed" as const,
          finishedAt: now,
          toolResults: [...step.toolResults, toolResult]
        }
      : step);
    const previousRevision = waiting.state.revision ?? 0;
    const {
      finalOutput: _finalOutput,
      finishReason: _finishReason,
      providerFinishReason: _providerFinishReason,
      error: _stateError,
      ...resumableState
    } = waiting.state;
    const state = {
      ...resumableState,
      revision: previousRevision + 1,
      status: "running" as const,
      messages,
      steps,
      toolResults: [...waiting.toolResults, toolResult],
      pendingApprovals: [],
      approvalHistory: [
        ...(waiting.state.approvalHistory ?? []),
        {
          requestId: approval.id,
          kind: "local-tool" as const,
          provider: approval.provider,
          approve: true,
          ...(response.reason ? { reason: response.reason } : {}),
          toolCallId: approval.toolCallId,
          step: approval.step,
          inputDigest,
          toolVersion,
          ...(resolutionSignature ? { signature: resolutionSignature } : {}),
          resolvedAt: now
        }
      ],
      updatedAt: now
    };
    await harness.store.save(state, { expectedRevision: previousRevision });
    return {
      status: "running",
      outputText: state.outputText,
      ...(waiting.usage ? { usage: waiting.usage } : {}),
      messages,
      steps,
      toolResults: state.toolResults,
      state
    };
  }

  const now = Date.now();
  const toolResult = {
    toolCallId: approval.toolCallId,
    toolName: approval.name,
    output,
    isError: false
  };
  const messages: ModelMessage[] = [
    ...waiting.messages,
    { role: "tool", parts: [{ type: "tool-result", toolResult }] }
  ];
  const steps = waiting.steps.map((step) => step.index === approval.step
    ? {
        ...step,
        status: "completed" as const,
        finishedAt: now,
        toolResults: [...step.toolResults, toolResult]
      }
    : step);
  const outputText = canonicalJson(output);
  const previousRevision = waiting.state.revision ?? 0;
  const state = {
    ...waiting.state,
    revision: previousRevision + 1,
    status: "completed" as const,
    messages,
    steps,
    toolResults: [...waiting.toolResults, toolResult],
    outputText,
    finalOutput: output,
    finishReason: "stop" as const,
    providerFinishReason: "terminal-tool-receipt",
    pendingApprovals: [],
    approvalHistory: [
      ...(waiting.state.approvalHistory ?? []),
      {
        requestId: approval.id,
        kind: "local-tool" as const,
        provider: approval.provider,
        approve: true,
        ...(response.reason ? { reason: response.reason } : {}),
        toolCallId: approval.toolCallId,
        step: approval.step,
        inputDigest,
        toolVersion,
        ...(resolutionSignature ? { signature: resolutionSignature } : {}),
        resolvedAt: now
      }
    ],
    updatedAt: now
  };
  await harness.store.save(state, { expectedRevision: previousRevision });
  await session.release?.({ status: "completed" });
  return {
    status: "completed",
    outputText,
    finalOutput: output,
    finishReason: "stop",
    providerFinishReason: "terminal-tool-receipt",
    ...(waiting.usage ? { usage: waiting.usage } : {}),
    messages,
    steps,
    toolResults: state.toolResults,
    state
  };
  } finally { await session.release?.({ status: "failed" }); }
};
