/** Run loop: task continuity and budgets, authorization, usage accounting and the agent turn. */
import { parseKnownFilePreload, readKnownFilePreload } from "./known-file-preload.js";
import { TaskBudget, TASK_BUDGET_KEY, inspectTaskBudgetSummary } from './task-budget.js';
import { readTaskContinuity } from './task-continuity.js';
import { compileTaskAcceptanceContract } from '../kernel/records/task-acceptance.js';
import { openHarnessTaskBudget } from './task-budget-host.js';
import { createTaskTelemetry } from './task-telemetry.js';
import { withSharedBudget } from "./shared-budget.js";
import { createRequestMeasurements } from '../context/request-measurements.js';
import { createRequestProjection, selectRequestTools, canProjectToolResults } from '../context/request-projection.js';
import { withFreshSystemInstructions } from "./runtime-instructions.js";
import { createOciDelivery, pendingDescendantDelivery } from "./oci-delivery.js";
import { canRecoverEditReferences, createModelEditReferences } from "./model-edit-references.js";
import { normalizeQwenReasoning, coalesceQwenReasoning } from "../context/qwen-reasoning.js";
import { USAGE_LEDGER_KEY, runUsageLedgerWithPolicy } from "./usage-ledger.js";
import { createCheckpointTokenCap } from "./runtime-policy.js";
import { createRepairController } from "./repair-controller.js";
import { runtimeCheckpointStore, tokenUsageCheckpointStore, assistantResponseCheckpointStore, RUNTIME_DIAGNOSTICS_KEY } from "./runtime-checkpoints.js";
import { MODEL_BUDGET_KEY, createModelBudget, workBudgetReached } from "./model-budget.js";
import { createRepairProgress } from "./repair-progress.js";
import { captureTaskSources, taskSources, TASK_SOURCE_KEY, ASSISTANT_RESPONSE_KEY, assistantResponses, captureAssistantResponses } from "../context/task-memory.js";
import { withTaskAcceptanceRun } from './task-acceptance-host.js';
import { readTaskAcceptanceLedger, taskAcceptanceCheckpointStore, type TaskAcceptanceLedger } from '../kernel/records/task-acceptance-record.js';
import { nativeTaskTools } from './task-acceptance-native.js';
import { compactedTaskSources, compactedAssistantResponses } from "../context/compaction.js";
import { createAdaptiveCompaction } from "../context/adaptive-compaction.js";
import { createSemanticCompactor, SEMANTIC_COMPACTION_VERSION, SEMANTIC_COMPACTION_INPUT_RESERVATION, SEMANTIC_COMPACTION_OUTPUT_RESERVATION } from "../context/semantic-compaction.js";
import { createContextRuntime } from "./context-runtime.js";
import { createProjectMemoryMiddleware } from "../context/project-memory-context.js";
import { harnessToolExecution } from "./tool-execution.js";
import { publishPendingPolicyDecision } from "./policy-decisions.js";
import { requiresExplicitHostReview } from "../approvals/host-policy-identity.js";
import { admitExplicitReviewResponses, hasHostApprovalReceipt, issueObservedApprovalResponses } from "../approvals/explicit-review.js";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { composeRunInterruption, settleInterruptedRun } from "./run-interruption.js";
import { Agent, getAgentBudgetStatus, tool, type AgentApprovalRequest, type AgentApprovalResponse, type AgentRunInput, type AgentRunOutput, type AgentStreamEvent, type LanguageModel, type ToolSet } from "@zhivex-ai/agents";
import { type AgentRunStore } from "@zhivex-ai/agents/ops";
import { wrapLanguageModel, serializeJsonValue, toToolSet, type ModelMessage } from "@zhivex-ai/core";
import { HarnessConfigError, HarnessExecutionError, HarnessStateConflictError, normalizeHarnessError } from "../kernel/errors.js";
import type { ZhivexHarness, HarnessRunOptions, HarnessTaskRunOptions } from "./harness-contracts.js";
import { preloadReaders, taskInvocationOptions, semanticSourceProvenance, isolatedSessions, projectMemories } from "./harness-state.js";
import { executeTerminalReceiptTool } from "./terminal-receipt.js";

export const runHarnessTask = (harness: ZhivexHarness, input: AgentRunInput<LanguageModel>, options: HarnessTaskRunOptions = {}): Promise<AgentRunOutput> => {
  options = { ...options, ...(options.preloadFiles ? { preloadFiles: parseKnownFilePreload(options.preloadFiles) } : {}) };
  const stableOptions: HarnessRunOptions = { ...options };
  taskInvocationOptions.set(stableOptions, options);
  return runHarness(harness, input, stableOptions);
};

const awaitWithAbort = async <T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> => {
  if (!signal) return pending;
  let listener: () => void = () => {};
  const aborted = new Promise<never>((_, reject) => {
    listener = () => reject(signal.reason);
    if (signal.aborted) listener();
    else signal.addEventListener("abort", listener, { once: true });
  });
  try { return await Promise.race([pending, aborted]); }
  finally { signal.removeEventListener("abort", listener); }
};

export const runHarness = async (
  harness: ZhivexHarness,
  input: AgentRunInput<LanguageModel>,
  options: HarnessRunOptions = {}
): Promise<AgentRunOutput> => {
  const taskOptions = taskInvocationOptions.get(options);
  const telemetry = createTaskTelemetry({ temperature: taskOptions?.telemetryTemperature ?? 'unknown' });
  telemetry.mark('prepare-start');
  const eventOptions = { ...options, onEvent: async (event: AgentStreamEvent) => {
    telemetry.observeEvent(event);
    await options.onEvent?.(event);
  } };
  if (taskOptions?.preloadFiles) {
    if ('state' in input || input.tools || input.executionEnvironment || harness.executionEnvironment || harness.agent.executionEnvironment ||
        input.toolApprovalPolicy || requiresExplicitHostReview(harness) ||
        !preloadReaders.has(harness) || !preloadReaders.get(harness) ||
        toToolSet(harness.agent.tools)?.read_files !== preloadReaders.get(harness))
      throw new HarnessConfigError('PRELOAD_UNSUPPORTED_CONTEXT: requires a new local run with the original read_files tool and no approval override');
    taskInvocationOptions.set(eventOptions, taskOptions);
  }
  let invocation='state'in input?input:{...input,runId:input.runId??`run_${randomUUID()}`};
  try {
    const durableState = 'state' in invocation ? await harness.store.load(invocation.state.runId, harness.config.scope) : undefined;
    const durableBinding = inspectTaskBudgetSummary(durableState?.metadata?.[TASK_BUDGET_KEY]);
    if ('state' in invocation && durableBinding && JSON.stringify(invocation.state.metadata?.[TASK_BUDGET_KEY]) !== JSON.stringify(durableState?.metadata?.[TASK_BUDGET_KEY]))
      throw new Error('TASK_CONTINUITY_BINDING_CONFLICT');
    const continuityTaskId = durableBinding?.taskId ?? (taskOptions?.taskBudgetExisting ? options.taskAcceptance?.taskId : undefined);
    const continuity = continuityTaskId ? await readTaskContinuity(harness, continuityTaskId) : undefined;
    const priorLedger = continuity?.report.runs.at(-1)?.ledger;
    if (taskOptions?.taskAdmissionReview) {
      const expected = taskOptions.taskAdmissionReview, latest = continuity?.report.runs.at(-1);
      if (!continuity || !latest || latest.runId !== expected.runId || latest.revision !== expected.runRevision ||
        continuity.report.currentContract?.digest !== expected.contractDigest || latest.snapshot?.snapshotDigest !== expected.snapshotDigest ||
        continuity.report.budget.revision !== expected.budgetRevision) throw new Error('TASK_CONTINUITY_CHANGED');
    }
    if (continuity) {
      if ('state' in invocation && (continuity.report.runs.at(-1)?.runId !== invocation.state.runId ||
        readTaskAcceptanceLedger(invocation.state)?.revisions.at(-1)?.digest !== priorLedger?.revisions.at(-1)?.digest))
        throw new Error('TASK_CONTINUITY_STALE_RUN');
      if (options.taskAcceptance && priorLedger && compileTaskAcceptanceContract(options.taskAcceptance).digest !== priorLedger.revisions.at(-1)!.digest)
        throw new Error('TASK_CONTINUITY_CONTRACT_CONFLICT');
      const blocking = continuity.report.reasons.filter(reason => reason !== 'TASK_BUDGET_CANCELLED' || !taskOptions?.taskBudgetContinue || 'state' in invocation);
      if (blocking.length) throw new Error(blocking[0]);
      if (!('state' in invocation) && priorLedger) {
        invocation = { ...invocation, metadata: { ...invocation.metadata,
          [TASK_SOURCE_KEY]: serializeJsonValue(continuity.report.runs.flatMap(run => run.sources)),
          [ASSISTANT_RESPONSE_KEY]: serializeJsonValue(continuity.report.runs.at(-1)?.assistantResponses.map(({ untrusted: _u, verified: _v, ...response }) => response) ?? []) } };
      }
    }
    return await withTaskAcceptanceRun(harness,invocation,options.taskAcceptance,async (prepared,ledger) => {
      const metadata = 'state' in prepared ? prepared.state.metadata : prepared.metadata;
      const binding = inspectTaskBudgetSummary(metadata?.[TASK_BUDGET_KEY]);
      let account: TaskBudget | undefined;
      let expectedAccountRevision = continuity?.report.budget.revision;
      if (taskOptions?.taskBudgetExisting || binding) {
        if (prepared.tools || prepared.compaction || prepared.executionEnvironment || prepared.policy?.budgetCoordinator)
          throw new Error('TASK_BUDGET_DISPATCH_OVERRIDE_UNSUPPORTED');
        const taskId = ledger?.revisions.at(-1)?.contract.taskId;
        if (!taskId || (binding && binding.taskId !== taskId)) throw new Error('TASK_BUDGET_ACCEPTANCE_BINDING_REQUIRED');
        account = await openHarnessTaskBudget(harness, taskId);
        await account.assertMonetaryReceipts(harness.usageLedger!);
        const summary = await account.summary();
        if (expectedAccountRevision !== undefined && summary.revision !== expectedAccountRevision) throw new Error('TASK_CONTINUITY_CHANGED');
        const runId = 'state' in prepared ? prepared.state.runId : prepared.runId!;
        if (summary.admissionsClosed && taskOptions?.taskBudgetContinue && !('state' in prepared) && !summary.runs.includes(runId)) {
          await account.reopen(summary.revision);
          expectedAccountRevision = summary.revision + 1;
        }
      }
      telemetry.mark('prepare-end');
      const execute = async (signal?: AbortSignal) => {
        await continuity?.verify();
        const request = signal ? { ...prepared, abortSignal: signal } : prepared;
        return runHarnessAuthorized(harness, request, eventOptions, ledger, account, telemetry);
      };
      if (!account) return execute();
      const runId = 'state' in prepared ? prepared.state.runId : prepared.runId!;
      const signal = AbortSignal.any([...(prepared.abortSignal ? [prepared.abortSignal] : []),
        AbortSignal.timeout(prepared.timeoutMs ?? harness.config.timeoutMs)]);
      const cancelled = () => telemetry.mark('cancel-requested');
      signal.addEventListener('abort', cancelled, { once: true });
      try { return await account.run(runId, execute, { signal, ...(expectedAccountRevision === undefined ? {} : { expectedAccountRevision }) }); }
      finally { signal.removeEventListener('abort', cancelled); if (signal.aborted) telemetry.mark('cancel-settled'); }
    }, priorLedger);
  } finally {
    telemetry.finish();
    const snapshot = telemetry.snapshot();
    try { taskOptions?.onTaskTelemetry?.(snapshot); } catch { /* Supplemental diagnostics cannot change mandatory accounting. */ }
  }
};

const runHarnessAuthorized = async (
  harness: ZhivexHarness,
  input: AgentRunInput<LanguageModel>,
  options: HarnessRunOptions,
  acceptanceLedger?: TaskAcceptanceLedger,
  taskBudget?: TaskBudget,
  telemetry?: ReturnType<typeof createTaskTelemetry>
): Promise<AgentRunOutput> => {
  if (requiresExplicitHostReview(harness)) {
    if (input.toolApprovalPolicy !== undefined) throw new HarnessConfigError('EXPLICIT_REVIEW_DISALLOWS_APPROVAL_OVERRIDE');
  }
  // Reject incompatible resumes before recording any approval intent.
  if ('state' in input && input.state.harness && harness.agent.harness) {
    const actual = input.state.harness;
    const expected = harness.agent.harness;
    if (actual.id !== expected.id || actual.version !== expected.version || actual.fingerprint !== expected.fingerprint) {
      throw new HarnessStateConflictError(`Run ${input.state.runId} was created by a different harness fingerprint and cannot be resumed.`);
    }
  }
  if ('state' in input && input.approvals?.length) {
    const approvals = hasHostApprovalReceipt(input.approvals) ? input.approvals
      : issueObservedApprovalResponses(harness, input.state, input.approvals, 'application-resume', input.approvals.map(() => 'application'));
    input = { ...input, approvals, state: await admitExplicitReviewResponses(harness, harness.store, input.state, approvals) };
  }
  const runId = "state" in input ? input.state.runId : input.runId ?? `run_${randomUUID()}`;
  const isolated = isolatedSessions.get(harness.config);
  if (isolated) {
    const scope = 'state' in input ? input.state.scope : input.scope ?? harness.config.scope;
    if (!isolated.active || runId !== isolated.runId || scope?.tenantId !== isolated.scope.tenantId ||
        scope?.userId !== isolated.scope.userId || scope?.namespace !== isolated.scope.namespace) {
      throw new HarnessConfigError('Run does not match its host-admitted MCP session.');
    }
    if (!('state' in input)) input = { ...input, scope };
  }
  let invocation = "state" in input ? input : { ...input, runId };
  if (options.sharedBudget) {
    const shared = await withSharedBudget(harness, runId, invocation, options.sharedBudget);
    harness = shared.harness;
    invocation = shared.input;
  }
  if (harness.usageLedger && "state" in input && input.state.metadata?.[USAGE_LEDGER_KEY]) harness.usageLedger.assertResume(taskBudget?.accountRunId ?? runId);
  const ownerId = taskBudget?.accountRunId ?? runId;
  const result = await (harness.usageLedger
    ? runUsageLedgerWithPolicy(harness.usageLedger, ownerId, () => runHarnessInternal(harness, invocation, options, acceptanceLedger, taskBudget, telemetry),
      !taskBudget && "state" in input && !input.state.metadata?.[USAGE_LEDGER_KEY], taskBudget?.policy.usageAccounting)
    : runHarnessInternal(harness, invocation, options, acceptanceLedger, taskBudget, telemetry));
  return harness.usageLedger ? { ...result, state: { ...result.state,
    metadata: { ...result.state.metadata, [USAGE_LEDGER_KEY]: harness.usageLedger.summary(ownerId) }
  } } : result;
};

const runHarnessInternal = async (
  harness: ZhivexHarness,
  input: AgentRunInput<LanguageModel>,
  options: HarnessRunOptions,
  acceptanceLedger?: TaskAcceptanceLedger,
  taskBudget?: TaskBudget,
  telemetry?: ReturnType<typeof createTaskTelemetry>
): Promise<AgentRunOutput> => {
  const authorityHost = harness;
  if (telemetry) {
    const measuredStore = telemetry.store(harness.store);
    harness = { ...harness, store: measuredStore, agent: new Agent({
      ...Object.fromEntries(Object.entries(harness.agent).filter(([, value]) => value !== undefined)),
      store: measuredStore, model: wrapLanguageModel(harness.agent.model, [telemetry.middleware])
    }), ...(harness.compactionModel ? { compactionModel: wrapLanguageModel(harness.compactionModel,
      [telemetry.modelMiddleware('compaction')]) } : {}) };
  }
  if(acceptanceLedger) {
    const store=taskAcceptanceCheckpointStore(harness.store,'state'in input?input.state.runId:input.runId!,acceptanceLedger);
    harness={...harness,store,agent:new Agent({...Object.fromEntries(Object.entries(harness.agent).filter(([,value])=>value!==undefined)),store,
      ...(typeof harness.agent.instructions==='string'?{instructions:harness.agent.instructions+'\nThis run has application-owned acceptance requirements. Consult read_task for the exact acceptance contract before planning and after compaction. Agent proposals cannot change it. Subjective review remains pending; run completion alone is not acceptance evidence.'}:{})
    } as ConstructorParameters<typeof Agent>[0])};
  }
  if (taskBudget) {
    const accountStore = taskBudget.checkpointStore(harness.store);
    const store = new Proxy(accountStore, { get(target, key) {
      if (key === 'save') return async (...args: Parameters<AgentRunStore['save']>) => {
        const id = 'state' in input ? input.state.runId : input.runId;
        if (args[0].runId === id && harness.usageLedger) args[0].metadata = { ...args[0].metadata,
          [USAGE_LEDGER_KEY]: serializeJsonValue(harness.usageLedger.summary(taskBudget.accountRunId)) };
        return target.save(...args);
      };
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    harness = { ...harness, store, agent: new Agent({
      ...Object.fromEntries(Object.entries(harness.agent).filter(([, value]) => value !== undefined)), store, model: harness.agent.model
    }) };
  }
  const callerSignal = input.abortSignal;
  const invocationTimeout = input.timeoutMs ?? (harness.config.unlimitedDuration ? undefined : harness.config.timeoutMs);
  const invocationSignal = invocationTimeout === undefined ? undefined : AbortSignal.timeout(invocationTimeout);
  const executionFailure = new AbortController();
  const interruption = composeRunInterruption(callerSignal, invocationSignal, executionFailure.signal);
  const combinedSignal = interruption.signal, interruptionKind = interruption.kind;
  try {
  const scheduling = { ...harnessToolExecution, ...harness.agent.toolExecution, ...input.toolExecution };
  // Until a shared coordinator is supplied, semantic auxiliary calls and
  // subagents use the SDK's compatible serial path. Keep its safety guard intact.
  const semantic = input.compaction !== false && (harness.compactionModel || input.compaction?.auxiliary);
  if (semantic && harness.agent.subagents?.length && !input.policy?.budgetCoordinator && !harness.agent.policy?.budgetCoordinator) {
    scheduling.parallel = false;
    scheduling.maxConcurrency = 1;
  }
  input = { ...input,
    toolExecution: scheduling,
    abortSignal: combinedSignal };
  if (!("state" in input)) {
    const messages: ModelMessage[] = input.messages ?? (input.prompt ? [{ role: "user", parts: [{ type: "text", text: input.prompt }] }] : []);
    const sources = captureTaskSources({ ...input.metadata, [TASK_SOURCE_KEY]: taskSources(input.metadata).length ? taskSources(input.metadata) : compactedTaskSources(messages) ?? [] }, messages);
    input = { ...input, metadata: { ...input.metadata, [TASK_SOURCE_KEY]: sources,
      [ASSISTANT_RESPONSE_KEY]: captureAssistantResponses({ ...input.metadata,
        [ASSISTANT_RESPONSE_KEY]: assistantResponses(input.metadata).length ? assistantResponses(input.metadata) : compactedAssistantResponses(messages) ?? [] }, messages) } };
  }
  // Normalize copies, including saved histories, before the SDK estimates or compacts.
  input = "state" in input
    ? { ...input, state: { ...input.state, messages: normalizeQwenReasoning(input.state.messages) } }
    : input.messages ? { ...input, messages: normalizeQwenReasoning(input.messages) } : input;
  if (harness.config.provider === "qwen") {
    harness = { ...harness, agent: new Agent({
      ...Object.fromEntries(Object.entries(harness.agent).filter(([, value]) => value !== undefined)),
      model: wrapLanguageModel(harness.agent.model, [{ name: "qwen-reasoning-fragments",
        wrapStream: async (context, next) => {
          // Qwen Responses does not expose an output ceiling. Keep its existing
          // transport behavior while the SDK enforces durable run admission.
          if (harness.compactionModel && context.input.providerOptions?.apiMode !== "chat") delete context.input.maxTokens;
          return coalesceQwenReasoning(await next());
        },
        wrapGenerate: async (context, next) => {
          if (harness.compactionModel && context.input.providerOptions?.apiMode !== "chat") delete context.input.maxTokens;
          const result = await next(); return result.messages ? { ...result, messages: normalizeQwenReasoning(result.messages) } : result;
        }
      }])
    }) };
  }
  const runId = "state" in input ? input.state.runId : input.runId ?? `run_${randomUUID()}`;
  const requestMeasurements = createRequestMeasurements();
  const assistantStore = assistantResponseCheckpointStore(harness.store, runId);
  harness = { ...harness, store: assistantStore, agent: new Agent({
    ...Object.fromEntries(Object.entries(harness.agent).filter(([, value]) => value !== undefined)),
    store: assistantStore, model: wrapLanguageModel(harness.agent.model, [requestMeasurements.middleware])
  }) };
  let tokenCap: ReturnType<typeof createCheckpointTokenCap> | undefined;
  if (harness.config.orchestration.profiles.length === 0 || harness.compactionModel) {
    const store = harness.store;
    const fallbackUsage = "state" in input ? input.state.usage : undefined;
    tokenCap = createCheckpointTokenCap(harness.config.budget, async () => {
      const saved = await store.load(runId, harness.config.scope);
      return saved?.usage ?? fallbackUsage;
    }, harness.config.provider !== "qwen",
      { ...(fallbackUsage ? { initialUsage: fallbackUsage } : {}), closeOnBudget: !harness.config.requireVerifiedDelivery,
        additionalUsage: async () => {
          const saved = await store.load(runId, harness.config.scope);
          if (!saved) return {};
          const total = getAgentBudgetStatus(saved, { includeChildRuns: true }).consumption;
          return { inputTokens: Math.max(0, total.inputTokens - (saved.usage?.inputTokens ?? 0)),
            outputTokens: Math.max(0, total.outputTokens - (saved.usage?.outputTokens ?? 0)),
            totalTokens: Math.max(0, total.totalTokens - (saved.usage?.totalTokens ?? ((saved.usage?.inputTokens ?? 0) + (saved.usage?.outputTokens ?? 0)))) };
        } });
    const checkpointStore = tokenUsageCheckpointStore(store, runId, () => tokenCap!.observed);
    harness = { ...harness, store: checkpointStore, agent: new Agent({
      ...Object.fromEntries(Object.entries(harness.agent).filter(([, value]) => value !== undefined)),
      store: checkpointStore, model: wrapLanguageModel(harness.agent.model, [tokenCap])
    }) };
  }
  let policyController: ReturnType<typeof createRepairController> | undefined;
  let policyBudget: ReturnType<typeof createModelBudget> | undefined;
  let policyProgress: ReturnType<typeof createRepairProgress> | undefined;
  const approvalTimings: { durationMs: number; resolved: boolean }[] = [];
  if (harness.config.requireVerifiedDelivery) {
    const limits = taskBudget ? { inputTokens: taskBudget.policy.limits.inputTokens, outputTokens: taskBudget.policy.limits.outputTokens } : { inputTokens: harness.config.budget.unlimitedTokens ? Infinity : harness.config.budget.maxInputTokens,
      outputTokens: harness.config.budget.unlimitedTokens ? Infinity : harness.config.budget.maxOutputTokens };
    const metadata = ("state" in input ? input.state.metadata : input.metadata) ?? {};
    policyController = createRepairController(metadata, harness.config.execution.backend === "oci", {
      requireVerifiedDelivery: harness.config.requireVerifiedDelivery,
      workBudgetReached: request => workBudgetReached(request, policyBudget!.stats, limits),
      progressContext: () => policyProgress!.workingContext()
    });
    const priorTask = taskBudget ? await taskBudget.summary() : undefined;
    const savedBudget = priorTask ? { inputTokens: priorTask.confirmed.inputTokens, outputTokens: priorTask.confirmed.outputTokens,
      cachedInputTokens: 0, modelCalls: 0, usageComplete: priorTask.usageComplete, inFlight: false } : metadata[MODEL_BUDGET_KEY] ?? ("state" in input ? {
      inputTokens: input.state.usage?.inputTokens ?? 0, outputTokens: input.state.usage?.outputTokens ?? 0,
      cachedInputTokens: input.state.usage?.cachedInputTokens ?? 0, modelCalls: input.state.steps.length,
      usageComplete: false, inFlight: false
    } : undefined);
    policyBudget = createModelBudget(limits, { ...(savedBudget === undefined ? {} : { saved: savedBudget }), closure: () => policyController!.closure() || (policyController!.state.verifier !== null && (policyProgress?.closing() ?? false)), diagnostics: metadata[RUNTIME_DIAGNOSTICS_KEY] });
    // A process may have died after a billed request but before the SDK saved
    // its result. Running checkpoints cannot certify complete accounting.
    if ("state" in input && input.state.status === "running") policyBudget.stats.usageComplete = false;
    policyProgress = createRepairProgress(() => policyBudget!.stats, limits, metadata);
    const tools = policyController.wrapTools(policyProgress.wrapTools((harness.agent.tools ?? {}) as ToolSet));
    const store = runtimeCheckpointStore(harness.store, runId, policyBudget, policyProgress, policyController);
    harness = { ...harness, store, agent: new Agent({ ...Object.fromEntries(Object.entries(harness.agent).filter(([, value]) => value !== undefined)), tools, store,
      model: wrapLanguageModel(harness.agent.model, [policyController.middleware, policyBudget.middleware]),
      instructions: harness.agent.instructions + "\nRepair controller: record exact verifier argv and purpose in repair_plan before editing. A concrete verifier commits the repair to producing and verifying a candidate before completion; a plan alone is not delivery. A candidate creates a mandatory verification obligation. " + (harness.config.budget.unlimitedTokens && !taskBudget ? "Cumulative token budgets are disabled." : "Thirty percent of tokens are reserved for closure; ordinary exploration cannot consume them.") }) };
  }
  input = withFreshSystemInstructions(input, typeof harness.agent.instructions === "string" ? harness.agent.instructions : undefined);
  if (taskBudget) {
    const middleware = taskBudget.middleware({ closure: () => policyController?.closure() ?? false, closeOnBudget: !harness.config.requireVerifiedDelivery });
    const tools = toToolSet(harness.agent.tools) ?? {};
    harness = { ...harness, agent: new Agent({
      ...Object.fromEntries(Object.entries(harness.agent).filter(([, value]) => value !== undefined)),
      tools, model: wrapLanguageModel(harness.agent.model, [middleware])
    }), ...(harness.compactionModel ? { compactionModel: wrapLanguageModel(harness.compactionModel,
      [taskBudget.middleware({ auxiliary: true, closure: () => policyController?.closure() ?? false })]) } : {}) };
  }
  const latestInputMessage = !("state" in input) ? input.messages?.at(-1) : undefined;
  const isNewUserText = (text: string) => text.trim().length > 0 && !/^\[Compacted (?:conversation context|prior conversation)\]/.test(text.trimStart());
  const newUserRequest = !("state" in input) && (Boolean(input.prompt && isNewUserText(input.prompt)) ||
    (latestInputMessage?.role === "user" && latestInputMessage.parts.some(part => part.type === "text" &&
      isNewUserText(part.text))));
  const deliveryScope = "state" in input ? input.state.scope : input.scope ?? harness.config.scope;
  const delivery = harness.executionEnvironment?.pendingDelivery ? createOciDelivery(
    () => harness.executionEnvironment!.pendingDelivery!({ runId, ...(deliveryScope ? { scope: deliveryScope } : {}) }),
    ("state" in input ? input.state.metadata : input.metadata) ?? {}, newUserRequest,
    state => pendingDescendantDelivery(state, harness.store,
      request => harness.executionEnvironment!.pendingDelivery!(request))
  ) : undefined;
  if (delivery) {
    const store = delivery.store(harness.store, runId);
    harness = { ...harness, store, agent: new Agent({
      ...Object.fromEntries(Object.entries(harness.agent).filter(([, value]) => value !== undefined)),
      store, model: wrapLanguageModel(harness.agent.model, [delivery.middleware])
    }) };
  }
  const initializeContext = () => createContextRuntime(harness.workspace,
    structuredClone(("state" in input ? input.state.metadata : input.metadata) ?? {}), harness.config.context.enabled, {
      newUserRequest, ...(telemetry ? { measurePreparation: (work: () => Promise<void>) => telemetry.measure('context', work) } : {}) });
  const contextRuntime = await (telemetry ? telemetry.measure('context', initializeContext) : initializeContext());
  const contextStore = contextRuntime.store(harness.store, runId);
  const mutationNames = new Set(["apply_reviewed_edits", "apply_reviewed_replacement", "verify_and_apply_reviewed_edits", "apply_patch"]);
  const recoverySteps = "state" in input && !input.state.pendingApprovals.some(approval => mutationNames.has(approval.name))
    ? input.state.steps.slice(input.state.steps.map(step => step.toolResults.some(result => !result.isError && mutationNames.has(result.toolName))).lastIndexOf(true) + 1) : [];
  const failedEditCalls = recoverySteps.flatMap(step => {
    const rejected = new Map(step.toolResults.map(result => [result.toolCallId, result]));
    return (step.response?.messages ?? []).flatMap(message => message.parts.flatMap(part =>
      part.type === "tool-call" && rejected.has(part.toolCall.id) && canRecoverEditReferences(part.toolCall, rejected.get(part.toolCall.id)!) ? [part.toolCall] : []));
  });
  const nativeTools = nativeTaskTools(contextRuntime.wrapTools(toToolSet(input.tools ?? harness.agent.tools) ?? {}));
  const governedTools = taskBudget ? taskBudget.wrapTools(nativeTools) : nativeTools;
  const runtimeTools = telemetry ? telemetry.tools(governedTools) : governedTools;
  const preload = taskInvocationOptions.get(options)?.preloadFiles;
  if (preload && !("state" in input)) {
    const snapshot = await readKnownFilePreload(preload, runtimeTools, harness.agent.model, combinedSignal, harness.agent.toolApprovalPolicy);
    const messages: ModelMessage[] = input.messages ?? (input.prompt ? [{ role: "user", parts: [{ type: "text", text: input.prompt }] }] : []);
    const { prompt: _preloadPrompt, ...withoutPrompt } = input;
    input = { ...withoutPrompt, messages: [...messages, { role: "user", parts: [{ type: "text", text: snapshot.text }] }],
      metadata: { ...input.metadata, zhivexKnownFilePreload: serializeJsonValue(snapshot.receipt) } };
  }
  harness = { ...harness, store: contextStore, agent: new Agent({
    ...Object.fromEntries(Object.entries(harness.agent).filter(([, value]) => value !== undefined)),
    tools: runtimeTools, store: contextStore, model: wrapLanguageModel(harness.agent.model, [createModelEditReferences(toToolSet(harness.agent.tools) ?? {}, failedEditCalls), contextRuntime.middleware,
      ...(projectMemories.get(harness.config) ? [createProjectMemoryMiddleware(projectMemories.get(harness.config)!)] : [])])
  }) };
  if (input.tools) input = { ...input, tools: runtimeTools };
  const recoverableResponses = assistantResponses("state" in input ? input.state.metadata : input.metadata).length > 0;
  const preservedTools = harness.config.requireVerifiedDelivery ? ["repair_plan", "read_task"] : recoverableResponses ? ["read_task"] : [];
  // Match the SDK/tool context scope; scoped stores supply their own default.
  // Injecting config.scope here breaks recovery with custom unscoped stores.
  const projectionScope = "state" in input ? input.state.scope : input.scope;
  const projection = createRequestProjection(async () => harness.store.load(runId, projectionScope), preservedTools);
  if ("state" in input) projection.observe(await harness.store.load(runId, projectionScope));
  const projectionStore = projection.store(harness.store, runId);
  harness = { ...harness, agent: new Agent({
    ...Object.fromEntries(Object.entries(harness.agent).filter(([, value]) => value !== undefined)),
    store: projectionStore, model: wrapLanguageModel(harness.agent.model, [projection])
  }) };
  harness = { ...harness, store: projectionStore };
  if (input.compaction === undefined) {
    let utilityModel = harness.compactionModel;
    if (utilityModel && tokenCap) utilityModel = wrapLanguageModel(utilityModel, [tokenCap.auxiliary()]);
    if (utilityModel && policyBudget) utilityModel = wrapLanguageModel(utilityModel, [policyBudget.middleware]);
    input = { ...input, compaction: createAdaptiveCompaction(harness.config.compaction, {
      ...(utilityModel ? { compactor: createSemanticCompactor(utilityModel, {
        ...(semanticSourceProvenance.has(harness.config) ? { sourceProvenance: semanticSourceProvenance.get(harness.config)! } : {})
      }), auxiliary: {
        provider: utilityModel.provider,
        modelId: utilityModel.modelId,
        fingerprint: createHash("sha256").update(JSON.stringify({
          harness: harness.agent.harness, strategy: SEMANTIC_COMPACTION_VERSION, lifecycle: "sdk-durable-v1"
        })).digest("hex"),
        reservation: { inputTokens: SEMANTIC_COMPACTION_INPUT_RESERVATION,
          outputTokens: SEMANTIC_COMPACTION_OUTPUT_RESERVATION,
          totalTokens: SEMANTIC_COMPACTION_INPUT_RESERVATION + SEMANTIC_COMPACTION_OUTPUT_RESERVATION }
      } } : {}),
      tools: toToolSet(input.tools ?? harness.agent.tools) ?? {},
      projectMessages: messages => {
        const tools = selectRequestTools(toToolSet(input.tools ?? harness.agent.tools) ?? {}, messages, preservedTools);
        return canProjectToolResults(tools) ? projection.measureMessages(messages) : [...messages];
      },
      selectTools: messages => selectRequestTools(toToolSet(input.tools ?? harness.agent.tools) ?? {}, messages, preservedTools),
      remainingInputTokens: () => harness.config.budget.unlimitedTokens ? Infinity :
        Math.max(0, harness.config.budget.maxInputTokens - (policyBudget?.stats.inputTokens ?? tokenCap?.observed.inputTokens ??
          ("state" in input ? input.state.usage?.inputTokens ?? 0 : 0)))
    }) };
  }
  const reportDiagnostics = () => { try { options.onDiagnostics?.({ requireVerifiedDelivery: harness.config.requireVerifiedDelivery, approvalTimings, requestMeasurements: requestMeasurements.snapshot(), readAttempts: projection.readAttempts(),
    ...(policyBudget ? { budget: policyBudget.stats, modelTimings: policyBudget.modelTimings, contextMetrics: policyBudget.contextMetrics } : {}),
    ...(policyProgress ? { progress: policyProgress.stats } : {}) }); } catch { /* Observers cannot change run outcomes. */ } };
  const maxVerificationRetries = options.maxTerminalVerificationRetries ?? (harness.config.requireVerifiedDelivery ? 2 : 0);
  if (!Number.isSafeInteger(maxVerificationRetries) || maxVerificationRetries < 0 || maxVerificationRetries > 3) {
    throw new Error("maxTerminalVerificationRetries must be an integer from 0 to 3.");
  }
  let nextInput: AgentRunInput<LanguageModel> = "state" in input
    ? input
    : { ...input, runId };
  let lifecycleFinished = false;
  const dispatchResolvedApprovals = async (
    responses: readonly AgentApprovalResponse[],
    pending: readonly AgentApprovalRequest[]
  ) => {
    for (const response of responses) {
      const approval = pending.find((candidate) =>
        candidate.id === response.approvalRequestId && candidate.provider === response.provider
      );
      if (!approval) continue;
      delivery?.resolved(approval.name, response.approve);
      await harness.dispatchLifecycle({
        type: "approval-resolved",
        runId,
        approvalId: approval.id,
        toolName: approval.name,
        approved: response.approve
      });
    }
  };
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
    const announcedApprovals = new Set<string>();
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
      // This wrapper consumes events immediately and returns a collected result,
      // never a replayable stream. Retain only a bounded tail for SDK internals;
      // active subscribers still receive every event with backpressure.
      const streamed = harness.agent.stream({ ...nextInput, streamBuffer: {
        replayOverflow: "drop-oldest", ...harness.agent.streamBuffer, ...input.streamBuffer
      } });
      // Observe completion immediately, including when event iteration fails first.
      const collected = streamed.collect();
      void collected.catch(() => undefined);
      try {
        for await (const event of streamed.eventStream) {
          if (input.abortSignal?.aborted && (event.type === "error" ||
            (event.type === "agent-run-finish" && event.status === "failed"))) continue;
          if (event.type === "agent-run-finish" && event.status === "completed" && policyController?.completionPending()) {
            const checkpoint = await harness.store.load(runId, event.state.scope);
            await options.onEvent?.({ ...event, status: "failed", state: checkpoint ?? {
              ...event.state, status: "failed", outputText: "Repair incomplete: the candidate has not been verified and delivered.",
              error: { message: "REPAIR_INCOMPLETE" }
            } });
          } else if (delivery && event.type === "agent-run-finish" && event.status === "completed") {
            const saved = await harness.store.load(runId, event.state.scope);
            await options.onEvent?.(saved && saved.revision === event.state.revision
              ? { ...event, status: saved.status, state: saved } : event);
          } else await options.onEvent?.(event);
        }
      } catch (error) {
        // Event consumers share the lifetime of the execution. Do not return a
        // failure while the SDK can still issue requests or execute tools.
        executionFailure.abort(new Error('Run event delivery failed.'));
        await collected.catch(() => undefined);
        throw error;
      }
      let result = await collected;
      // SDK saves a cloned state. Context and accounting decorators update that
      // checkpoint, so every profile must return its matching persisted revision.
      // Never adopt a different revision owned by another continuation.
      const checkpoint = await harness.store.load(runId, result.state.scope);
      if (checkpoint && checkpoint.revision === result.state.revision) result = {
        ...result, state: checkpoint, status: checkpoint.status, outputText: checkpoint.outputText,
        ...(checkpoint.error ? { error: checkpoint.error } : {}),
        ...(checkpoint.usage ? { usage: checkpoint.usage } : {})
      };
      const interruption = interruptionKind();
      if (interruption && ["failed", "cancelled", "cancel_requested"].includes(result.status)) {
        const interrupted = await settleInterruptedRun(harness.store, runId, result.state.scope, interruption);
        if (interrupted) {
          result = interrupted;
          await options.onEvent?.({ type: "agent-run-finish", status: interrupted.status, state: interrupted.state });
        }
      }

      for (const approval of result.state.pendingApprovals) {
        if (announcedApprovals.has(approval.id)) continue;
        announcedApprovals.add(approval.id);
        await publishPendingPolicyDecision(authorityHost, approval.name, approval.kind === 'subagent');
        await harness.dispatchLifecycle({
          type: "approval-requested",
          runId,
          approvalId: approval.id,
          toolName: approval.name
        });
      }

      if (result.status !== "waiting_approval" || result.state.pendingApprovals.length === 0) {
        await dispatchFinished(result.status);
        return result;
      }

      const approvalSnapshot = structuredClone(result.state);
      const approvalStarted = performance.now();
      let approvals: readonly AgentApprovalResponse[] | undefined;
      try { approvals = options.resolveApprovals ? await awaitWithAbort(
        options.resolveApprovals(result.state.pendingApprovals, result.state), input.abortSignal
      ) : undefined; }
      finally { if (approvalTimings.length < 50) approvalTimings.push({ durationMs: performance.now() - approvalStarted, resolved: approvals !== undefined }); }
      if (!approvals) {
        return result;
      }
      input.abortSignal?.throwIfAborted();
      if (approvals.length && !hasHostApprovalReceipt(approvals)) {
        approvals = issueObservedApprovalResponses(authorityHost, approvalSnapshot, approvals, 'application-resolver', approvals.map(() => 'application'));
      }
      if ((requiresExplicitHostReview(authorityHost) && approvals.some(response => response.approve)) || hasHostApprovalReceipt(approvals)) {
        result = { ...result, state: await admitExplicitReviewResponses(authorityHost, authorityHost.store, result.state, approvals) };
      }
      await dispatchResolvedApprovals(approvals, result.state.pendingApprovals);
      if (policyController?.completionPending() && approvals.some(response => !response.approve)) policyController.markIncomplete();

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
  } finally { interruption.dispose(); }
};
