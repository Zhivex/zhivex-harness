import path from "node:path";
import { acquireSetupLease } from "./setup-lease.js";
import { applicationLifecycle } from "./lifecycle.js";
import { startProfileService, type AssistantSetupOptions } from "./assistant/managed/setup.js";
import { withBoundedSecretReads } from "./assistant/managed/secrets.js";
import { setupProfiles, resolveConnection } from "./assistant/managed/setup-profiles.js";
import { openProjectRegistry } from "./code/registry.js";
import { assistantTasks } from "./assistant/tasks.js";
import { codeTasks } from "./code/tasks.js";
import type { ApplicationServices } from "./services.js";

/** Compatibility manager for the installed setup API. Keep the original shared lease and database. */
export async function startManagedAssistant(directory: string, options: AssistantSetupOptions) {
  const { lease, release } = await acquireSetupLease(directory);
  let manager;
  try {
    const profiles = setupProfiles(withBoundedSecretReads(options.secrets));
    const codeProjects = openProjectRegistry(path.join(directory, "code"), lease, id => resolveConnection(profiles, id));
    const assistant = await startProfileService(directory, options, profiles);
    manager = { ...assistant.profiles, ...applicationLifecycle(assistant, release, codeProjects), codeProjects };
    await codeProjects.restore();
    return manager;
  } catch (error) {
    if (manager) await manager.close();
    else release();
    throw error;
  }
}

export async function startApplicationServices(directory: string, options: AssistantSetupOptions): Promise<ApplicationServices> {
  const manager = await startManagedAssistant(directory, options);
  return {
    profiles: manager,
    projects: manager.codeProjects,
    assistant: assistantTasks(manager),
    code: codeTasks(manager.codeProjects),
    shutdownSummary: manager.shutdownSummary,
    close: manager.close
  };
}
