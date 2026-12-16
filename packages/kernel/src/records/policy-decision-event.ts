import { z } from 'zod';

export const harnessPolicyDecisionEventSchema = z.strictObject({
  schemaVersion: z.literal(1), type: z.literal('policy-decision'),
  phase: z.enum(['approval-request', 'tool-entry']).default('tool-entry'),
  toolName: z.string().max(512), decision: z.enum(['allow', 'ask_user', 'deny']),
  ruleIds: z.array(z.string().max(512)).max(128), reason: z.string().max(4096), reasonTruncated: z.boolean(),
  policyDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/).nullable(),
  source: z.enum(['operator-file', 'application', 'baseline']), approvalRequired: z.boolean(), explicitReviewRequired: z.boolean(),
  executionBackend: z.enum(['none', 'oci']), evidence: z.literal('policy-evaluation')
});
export type HarnessPolicyDecisionEvent = z.infer<typeof harnessPolicyDecisionEventSchema>;
