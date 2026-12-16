import { connectApplication } from "./client.js";

interface Owner {
  currentHost(): { credentialsPath: string } | undefined;
  close(): Promise<void>;
}

/** Keep the lease until both products have drained, including failed shutdowns. */
export function applicationLifecycle(assistant: {
  ownedHost(): { credentialsPath: string } | undefined;
  backgroundServices(): boolean;
  stopAdmission(): Promise<void>;
  dispose(): Promise<void>;
}, release: () => void, projects?: Owner) {
  let closing: Promise<void> | undefined;
  return {
    async shutdownSummary() {
      const runtimes: { area: "assistant" | "code"; activeRuns: number; pendingReviews: number; available: boolean }[] = [];
      for (const [area, owned] of [["assistant", assistant.ownedHost()], ["code", projects?.currentHost()]] as const) {
        if (!owned) continue;
        try {
          const client = await connectApplication(owned.credentialsPath);
          const result = await client.command({ method: "session.list" });
          if (!result.ok || result.data.kind !== "sessions") throw new Error("SHUTDOWN_STATE_UNAVAILABLE");
          const runs = result.data.sessions.flatMap(session => session.runs)
            .filter(run => !["completed", "failed", "cancelled", "timed_out"].includes(run.status));
          runtimes.push({ area, activeRuns: runs.length, pendingReviews: runs.filter(run => run.status === "waiting_approval").length, available: true });
        } catch {
          runtimes.push({ area, activeRuns: 0, pendingReviews: 0, available: false });
        }
      }
      return { runtimes, backgroundServices: assistant.backgroundServices() };
    },
    close: () => closing ??= (async () => {
      try { await assistant.stopAdmission(); }
      finally {
        try { await projects?.close(); }
        finally { try { await assistant.dispose(); } finally { release(); } }
      }
    })()
  };
}
