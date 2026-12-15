import { startApplicationServices } from "./managed-host.js";
import { serveCoordinator } from "./coordinator-server.js";

type CoordinatorOptions = Parameters<typeof startApplicationServices>[1];

export async function startApplicationCoordinator(directory: string, options: CoordinatorOptions) {
  const services = await startApplicationServices(directory, options);
  try {
    return await serveCoordinator(directory, services);
  } catch (error) {
    await services.close();
    throw error;
  }
}

/** Both launchers use the same discovery and lease-race resolution. Attached clients never own shutdown. */
export async function acquireApplicationCoordinator(directory: string, options: CoordinatorOptions) {
  const {connectCoordinator} = await import('./coordinator-client.js');
  let owner: Awaited<ReturnType<typeof startApplicationCoordinator>> | undefined;
  let client: Awaited<ReturnType<typeof connectCoordinator>> | undefined;
  try {client = await connectCoordinator(directory);} catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && (!(error instanceof Error) || error.message !== 'LOCAL_SERVICE_UNAVAILABLE')) throw error;
    try {owner = await startApplicationCoordinator(directory, options);} catch (failure) {
      if (!(failure instanceof Error) || failure.message !== 'SETUP_ALREADY_RUNNING') throw failure;
      // The owner may still be reading credentials (8s native / 10s custom store).
      // Match discovery's startup budget; a live lease is never permission to take over.
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        try {client = await connectCoordinator(directory); break;}
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && (!(error instanceof Error) || error.message !== 'LOCAL_SERVICE_UNAVAILABLE')) throw error;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      }
      if (!client) throw failure;
    }
    try {client ??= await connectCoordinator(directory);} catch (failure) {await owner?.close(); throw failure;}
  }
  return {client, ownsService: Boolean(owner), close: async () => {await owner?.close();}};
}
