import { CODE_TASK_KEY, restoredCodeTask } from "./console/console-task.js";
import { readHarnessTaskDraft } from "../compat/code-support.js";
import { sanitizeTerminalText } from "./terminal/terminal-ui.js";
import { resolveHarnessConfig } from "../runtime/config.js";
import type { ZhivexHarness } from "../runtime/harness.js";
import { openHarnessPersistence } from "../persistence/operations.js";
import type { CliSession } from "../persistence/sessions.js";
import { HarnessStateConflictError } from "../kernel/errors.js";

export function consoleRestoration(
  baseConfig: ReturnType<typeof resolveHarnessConfig>,
  currentHarness: () => ZhivexHarness | undefined
) {
  const latestState = async (selected: CliSession) => {
    const latest = selected.runs.at(-1);
    if (!latest) return undefined;
    const persistenceHarness = currentHarness();
    const reusable = persistenceHarness &&
      persistenceHarness.config.workspace === baseConfig.workspace &&
      persistenceHarness.config.stateDirectory === baseConfig.stateDirectory &&
      persistenceHarness.config.storeBackend === baseConfig.storeBackend &&
      persistenceHarness.config.scope.tenantId === baseConfig.scope.tenantId &&
      persistenceHarness.config.scope.userId === baseConfig.scope.userId &&
      persistenceHarness.config.scope.namespace === baseConfig.scope.namespace
      ? persistenceHarness : undefined;
    const persistence = reusable ? undefined : await openHarnessPersistence(baseConfig);
    try {
      const state = await (reusable?.store ?? persistence!.store).load(latest.runId, baseConfig.scope);
      if (!state && latest.status === 'failed') {
        process.stderr.write(`Run ${sanitizeTerminalText(latest.runId)} has no durable checkpoint. Inspect the admission error; no effects are retried automatically. Use /new for a fresh conversation.\n`);
        return undefined;
      }
      if (!state) throw new HarnessStateConflictError(`Run ${latest.runId} referenced by session ${selected.sessionId} was not found.`);
      return state;
    } finally {
      persistence?.close();
    }
  };

  const restorableState = async (selected: CliSession) => {
    const latest = await latestState(selected);
    if (latest || selected.runs.at(-1)?.status !== "failed") return latest;
    // Failed admission can precede a new run checkpoint. Preserve the task's
    // prior durable identity and context; the failed session entry stays failed.
    const persistence = await openHarnessPersistence(baseConfig);
    try {
      for (const run of selected.runs.slice(0, -1).reverse()) {
        const state = await persistence.store.load(run.runId, baseConfig.scope);
        if (state) return restoredCodeTask(state) ? state : undefined;
      }
      return undefined;
    } finally { persistence.close(); }
  };

  const sessionTaskDraft = async (selected: CliSession) => {
    const persistence = await openHarnessPersistence(baseConfig);
    try {
      const draft = await readHarnessTaskDraft(persistence.store, baseConfig.scope, selected.sessionId);
      return draft === undefined ? undefined : restoredCodeTask({ metadata: { [CODE_TASK_KEY]: JSON.parse(JSON.stringify(draft)) } });
    } finally { persistence.close(); }
  };

  return { latestState, restorableState, sessionTaskDraft };
}
