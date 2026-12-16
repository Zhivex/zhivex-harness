import { publishPendingPolicyDecision } from "./policy-decisions.js";
import { requiresExplicitHostReview } from "../approvals/host-policy-identity.js";
import { admitExplicitReviewResponses, hasHostApprovalReceipt, issueObservedApprovalResponses } from "../approvals/explicit-review.js";
import type { AgentApprovalRequest, AgentApprovalResponse, AgentRunOutput } from "@zhivex-ai/agents";
import type { PreparedRun } from "./run-loop.js";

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

export function createRunApprovals({ harness, runId, delivery, authorityHost, options, input, approvalTimings, policyController }: PreparedRun) {
  const announcedApprovals = new Set<string>();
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

  const announce = async (result: AgentRunOutput) => {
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
  };

  const resolve = async (result: AgentRunOutput) => {
    const approvalSnapshot = structuredClone(result.state);
    const approvalStarted = performance.now();
    let approvals: readonly AgentApprovalResponse[] | undefined;
    try { approvals = options.resolveApprovals ? await awaitWithAbort(
      options.resolveApprovals(result.state.pendingApprovals, result.state), input.abortSignal
    ) : undefined; }
    finally { if (approvalTimings.length < 50) approvalTimings.push({ durationMs: performance.now() - approvalStarted, resolved: approvals !== undefined }); }
    if (!approvals) {
      return undefined;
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
    return { result, approvals };
  };
  return { dispatchResolvedApprovals, announce, resolve };
}
