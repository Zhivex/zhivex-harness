import { z } from "zod";

export const USAGE_LEDGER_KEY = "zhivexUsageLedger";
const rate = z.number().finite().nonnegative();
export const usagePricingSchema = z.strictObject({
  schemaVersion: z.literal(1),
  prices: z.array(z.strictObject({
    provider: z.string().min(1).max(128), model: z.string().min(1).max(512),
    inputUsdPerMillion: rate, outputUsdPerMillion: rate,
    source: z.string().min(1).max(1024),
    asOf: z.iso.datetime(), expiresAt: z.iso.datetime()
  })).max(100)
}).superRefine((value, ctx) => {
  const keys = new Set<string>();
  for (const price of value.prices) {
    const key = JSON.stringify([price.provider, price.model]);
    if (keys.has(key) || Date.parse(price.expiresAt) <= Date.parse(price.asOf)) {
      ctx.addIssue({ code: "custom", message: "Duplicate model price or invalid validity interval." });
    }
    keys.add(key);
  }
});
export type UsagePricing = z.infer<typeof usagePricingSchema>;
export interface UsageAccountingOptions { pricing?: UsagePricing; limitUsd?: number; requireCompleteUsage?: boolean }
const summaryView = z.object({ calls: z.number().int().nonnegative(), inputTokens: rate, outputTokens: rate,
  usageComplete: z.boolean(), estimatedUsd: rate.nullable(), limitUsd: rate.nullable() });
const ledgerView = summaryView.extend({ schemaVersion: z.literal(1), runId: z.string().max(256),
  historicalUsageUnknown: z.boolean().optional(), costKind: z.literal("estimate-not-invoice"),
  routes: z.array(z.object({ provider: z.string().max(128), model: z.string().max(512),
    calls: z.number().int().nonnegative(), inputTokens: rate, outputTokens: rate,
    unknownCalls: z.number().int().nonnegative(), estimatedUsd: rate.nullable(),
    priceStatuses: z.array(z.enum(["missing", "stale", "estimate"])) })).max(100)
});
export const inspectUsageLedger = (value: unknown) => {
  const parsed = ledgerView.safeParse(value);
  return parsed.success ? parsed.data : null;
};
export const formatUsageLedger = (value: unknown) => {
  const parsed = summaryView.safeParse(value);
  if (!parsed.success) return "Usage: unavailable for this run.";
  const v = parsed.data;
  return `Usage: ${v.calls} calls · ${v.inputTokens} input / ${v.outputTokens} output tokens${v.usageComplete ? "" : " · INCOMPLETE"}` +
    ` · estimated USD ${v.estimatedUsd === null ? "unknown" : v.estimatedUsd.toFixed(6)}${v.limitUsd === null ? "" : ` / ${v.limitUsd} limit`} (not an invoice)`;
};
