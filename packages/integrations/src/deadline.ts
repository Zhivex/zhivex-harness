import { HarnessExecutionError } from "../../kernel/src/errors.js";

/** Bound custom clients too, including implementations that ignore AbortSignal. */
export const resourceDeadline = async <T>(
  timeoutMs: number,
  upstream: AbortSignal | undefined,
  operation: (signal: AbortSignal) => Promise<T>
): Promise<T> => {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = upstream ? AbortSignal.any([upstream, timeout]) : timeout;
  signal.throwIfAborted();
  let rejectAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    rejectAbort = () => reject(new HarnessExecutionError("MCP resource operation cancelled or timed out."));
    signal.addEventListener("abort", rejectAbort, { once: true });
  });
  try { return await Promise.race([operation(signal), aborted]); }
  finally { if (rejectAbort) signal.removeEventListener("abort", rejectAbort); }
};
