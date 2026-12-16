import { createAssistantProvider } from "../providers/provider.js";
import { providerConfig } from "./setup-provider.js";
import { connectionsFor, encodeSaved, decodeSaved, type Saved } from "./setup-state.js";
import type { SecretStore } from "./secrets.js";

export function setupProfiles(secrets: SecretStore) {
  let saved: Saved = { version: 1, profiles: [] };
  let loaded = false;
  const save = async (next: Saved) => {
    const connections = [...connectionsFor(next)].map(([id, provider]) => ({ id, provider }));
    if (connections.length > 200) throw new Error('SETUP_CONNECTION_LIMIT');
    const normalized = { ...next, connections };
    try {await secrets.write(encodeSaved(normalized));}
    catch (error) {loaded = false; throw error;}
    saved = normalized;
  };
  const load = async () => {
    const value = await secrets.read();
    saved = value ? decodeSaved(value) : { version: 1, profiles: [] };
    if (value && JSON.parse(value).version === 1) await save(saved);
    loaded = true;
  };
  return { load, save, get saved() { return saved; }, get loaded() { return loaded; } };
}

/** Resolve on each selection, so a locked store or a rotated secret cannot reuse a prior key. */
export function resolveConnection(profiles: ReturnType<typeof setupProfiles>, id: string) {
  if (!profiles.loaded) throw new Error("SETUP_KEYCHAIN_UNAVAILABLE");
  const saved = connectionsFor(profiles.saved).get(id);
  if (!saved) return undefined;
  const config = providerConfig(saved);
  const provider = createAssistantProvider(config, { env: { ASSISTANT_WEB_MODEL_KEY: saved.apiKey } });
  return { provider: provider.provider, model: config.model, modelInstance: provider.model, sensitiveValues: [saved.apiKey] };
}
