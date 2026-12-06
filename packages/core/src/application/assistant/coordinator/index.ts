/**
 * Composition point: hosts the managed Assistant in the application
 * coordinator. Public application entrypoints and the Node launcher use these
 * wrappers; the coordinator itself never imports Assistant.
 */
import {acquireApplicationCoordinatorHost, startApplicationCoordinatorHost} from '../../coordinator.js';
import {startManagedAssistant} from '../managed/setup.js';
import {managedAssistantApplication} from './methods.js';

type ManagedAssistantOptions = Parameters<typeof startManagedAssistant>[1];
const assistantFactory = (options: ManagedAssistantOptions) =>
  async (directory: string) => managedAssistantApplication(await startManagedAssistant(directory, options));

/** One manager lease and one authenticated control endpoint per private application directory. */
export function startApplicationCoordinator(directory: string, options: ManagedAssistantOptions) {
  return startApplicationCoordinatorHost(directory, assistantFactory(options));
}

/** Both launchers use the same discovery and lease-race resolution. Attached clients never own shutdown. */
export function acquireApplicationCoordinator(directory: string, options: ManagedAssistantOptions) {
  return acquireApplicationCoordinatorHost(directory, assistantFactory(options));
}
