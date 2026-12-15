import type { startAssistantHost } from "./host.js";

/** Resolve per operation. Callers can recheck identity after an asynchronous read. */
export interface AssistantAccess {
  currentHost(): Awaited<ReturnType<typeof startAssistantHost>> | undefined;
}
