import { syncPrivateDirectory } from "../private-directory.js";
import type { AssistantSetupState } from "../../contracts.js";
import { applicationLifecycle } from "../../lifecycle.js";
import {
  secret,
  providerSchema,
  calendarSchema,
  agentName,
  connectionId,
  profileConnectionId,
  connectionsFor,
  type Profile,
  type Saved
} from "./setup-state.js";
import { microsoftConfigSchema, openMicrosoftConnection, startMicrosoftAuthorization } from "../microsoft/connection.js";
import { dailyIntegrationSchema } from "../modules/catalog.js";
import { openGoogleConnection } from "../integrations/google.js";
import { randomBytes } from "node:crypto";
import { open, rm, readFile, rename } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { startAssistantHost } from "../host.js";
import { createAssistantProvider } from "../providers/provider.js";
import { openCalendarConnection } from "../calendar/connection.js";
import { startCalendarAuthorization } from "../calendar/oauth.js";
import { createTelegramApi, updateSchema } from "../telegram/api.js";
import { connectAssistant } from "../client.js";
import { withBoundedSecretReads, type SecretStore } from "./secrets.js";
import { providerConfig, webSearchEnabled, providerSummary, testProvider } from "./setup-provider.js";
import { acquireSetupLease } from "../../setup-lease.js";
import { setupProfiles } from "./setup-profiles.js";
import { createHostFactory } from "./setup-host.js";

export { providerConfig, testProvider } from "./setup-provider.js";

type Host = Awaited<ReturnType<typeof startAssistantHost>>;
const code = (error: unknown) =>
  error instanceof Error &&
  ['EACCES', 'EPERM', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')
    ? 'SETUP_STORAGE_UNAVAILABLE'
    : error instanceof Error && /^[A-Z][A-Z0-9_]{1,90}$/.test(error.message)
      ? error.message
      : 'SETUP_FAILED';

export interface AssistantSetupOptions {
  secrets: SecretStore;
  validateProvider?: typeof testProvider;
  startHost?: typeof startAssistantHost;
  integrationFetch?: typeof fetch;
  onStop?: () => void;
}

/** The standalone profile service never opens a project registry. */
export async function startManagedAssistant(directory: string, options: AssistantSetupOptions) {
  const { release } = await acquireSetupLease(directory);
  try {
    const profiles = setupProfiles(withBoundedSecretReads(options.secrets));
    const assistant = await startProfileService(directory, options, profiles);
    return { ...assistant.profiles, ...applicationLifecycle(assistant, release) };
  } catch (error) {
    release();
    throw error;
  }
}

export async function startProfileService(
  directory: string,
  options: AssistantSetupOptions,
  profiles: ReturnType<typeof setupProfiles>
) {
  const { save, load } = profiles;
  let host: Host | undefined,
    failure = '',
    transition: AssistantSetupState | undefined;
  let oauth: Awaited<ReturnType<typeof startCalendarAuthorization>> | undefined;
  let oauthWork: Promise<void> | undefined;
  let telegram:
    | {
        token: string;
        username: string;
        code: string;
        expires: number;
        offset: number;
        candidate?: string;
      }
    | undefined;
  const writeBinding = async (file: string, contents: Buffer) => {
    const temporary = file + '.' + randomBytes(8).toString('hex');
    try {
      const handle = await open(temporary, 'wx', 0o600);
      try {await handle.writeFile(contents); await handle.sync();} finally {await handle.close();}
      await rename(temporary, file); await syncPrivateDirectory(path.dirname(file), 'ASSISTANT_DIRECTORY_UNSAFE');
    } finally {await rm(temporary, {force: true});}
  };
  const runtime = (p: Profile) => path.join(directory, p.id);
  const makeHost = createHostFactory(runtime, options);
  const ensureIdle = async () => {
    if (!host) return;
    const client = await connectAssistant(host.credentialsPath),
      response = await client.command({ method: 'session.list' });
    if (!response.ok || response.data.kind !== 'sessions')
      throw new Error('SETUP_STATE_UNAVAILABLE');
    if (
      response.data.sessions.some((s) =>
        s.runs.some((r) => !['completed', 'failed', 'cancelled', 'timed_out'].includes(r.status)),
      )
    )
      throw new Error('SETUP_PENDING_RUNS');
    const automation = host.automation?.status() as
      | {
          schedule?: {
            enabled?: number;
          };
        }
      | undefined;
    if (automation?.schedule?.enabled) throw new Error('SETUP_PAUSE_AUTOMATION');
  };
  const draft = () => {
    if (!profiles.saved.draft) throw new Error('SETUP_DRAFT_REQUIRED');
    return profiles.saved.draft;
  };
  const state = (): AssistantSetupState => ({
    managed: true,
    setupRevision: 4,
    canStop: Boolean(options.onStop),
    ready: Boolean(host),
    busy: Boolean(transition),
    error: failure || null,
    locked: !profiles.loaded,
    configured: Boolean(profiles.saved.active),
    editing: Boolean(profiles.saved.draft),
    draftName: profiles.saved.draft?.name,
    editingExisting: Boolean(profiles.saved.draft && profiles.saved.profiles.some(p => p.id === profiles.saved.draft!.id)),
    microsoft: {
      connected: Boolean(profiles.saved.draft?.microsoft?.email),
      email: profiles.saved.draft?.microsoft?.email,
      clientId: profiles.saved.draft?.microsoft?.clientId,
      tenantId: profiles.saved.draft?.microsoft?.tenantId,
      mail: profiles.saved.draft?.microsoft?.mail ?? true,
      calendar: profiles.saved.draft?.microsoft?.calendar ?? true,
    },
    tools: profiles.saved.draft?.tools ?? { daily: false },
    google: {
      connected: Boolean(profiles.saved.draft?.google?.email),
      email: profiles.saved.draft?.google?.email,
      mail: profiles.saved.draft?.google?.mail ?? false,
      drive: profiles.saved.draft?.google?.drive ?? false,
    },
    provider: providerSummary(
      (profiles.saved.draft ?? profiles.saved.profiles.find((p) => p.id === profiles.saved.active))?.provider,
    ),
    calendar: {
      connected: Boolean(profiles.saved.draft?.calendar?.email),
      allowCreate: profiles.saved.draft?.calendar?.allowCreate === true,
      email: profiles.saved.draft?.calendar?.email,
      pending: Boolean(oauth),
      available: Boolean(process.env.ASSISTANT_GOOGLE_CLIENT_ID),
    },
    telegram: {
      configured: Boolean(profiles.saved.draft?.telegram),
      pending: Boolean(telegram),
      candidate: telegram?.candidate,
      url: telegram
        ? `https://t.me/${telegram.username}?start=${telegram.code}`
        : host?.pairingCode && !host.diagnostics().telegram?.linked
          ? `https://t.me/${profiles.saved.profiles.find((p) => p.id === profiles.saved.active)?.telegram?.username}?start=${host.pairingCode}`
          : undefined,
    },
    connections: [...connectionsFor(profiles.saved)].map(([id, provider]) => ({
      id,
      agents: profiles.saved.profiles
        .filter((p) => profileConnectionId(p) === id)
        .map((p) => ({ id: p.id, name: p.name })),
      draft: Boolean(profiles.saved.draft && profileConnectionId(profiles.saved.draft) === id),
      ...providerSummary(provider),
      label:
        'kind' in provider
          ? provider.kind === 'qwen'
            ? `Qwen · ${provider.service ?? 'model-studio'} · ${provider.region}`
            : 'Muse / Meta'
          : new URL(provider.baseURL).host,
    })),
    profiles: profiles.saved.profiles.map((p) => ({
      id: p.id,
      name: p.name,
      active: p.id === profiles.saved.active,
      connectionId: profileConnectionId(p),
      integrations: {
        microsoft: Boolean(p.microsoft?.email),
        microsoftEmail: p.microsoft?.email,
        outlookMail: Boolean(p.microsoft?.email && p.microsoft.mail),
        outlookCalendar: Boolean(p.microsoft?.email && p.microsoft.calendar),
        daily: Boolean(p.tools?.daily),
        github: Boolean(p.tools?.github),
        web: Boolean(p.tools?.web),
        mail: Boolean(p.google?.email && p.google.mail),
        drive: Boolean(p.google?.email && p.google.drive),
        calendar: Boolean(p.calendar?.email),
        calendarEmail: p.calendar?.email,
        telegram: Boolean(p.telegram),
      },
      provider: providerSummary(p.provider),
    })),
  });
  // Actions and background OAuth completions share this boundary. Readers see
  // the last committed profile, never a newly started host before save succeeds.
  const beginTransition = () => {
    transition = { ...structuredClone(state()), busy: true, ready: false };
  };
  const publishedState = (): AssistantSetupState => transition ? structuredClone(transition) : state();
  const action = async (name: string, input: unknown): Promise<unknown> => {
    if (oauth && !profiles.saved.draft && !['calendar-cancel', 'shutdown'].includes(name))
      throw new Error('SETUP_OAUTH_PENDING');
    if (transition) throw new Error('SETUP_BUSY');
    beginTransition();
    failure = '';
    try {
      if (name === 'retry') {
        if (!profiles.loaded) await load();
        if (!host && profiles.saved.active && profiles.saved.draft?.id !== profiles.saved.active)
          host = await makeHost(profiles.saved.profiles.find((p) => p.id === profiles.saved.active)!);
      } else {
        if (!profiles.loaded) throw new Error('SETUP_KEYCHAIN_UNAVAILABLE');
        if (name === 'shutdown' && options.onStop) {
          setTimeout(options.onStop, 100);
          return { stopped: true };
        } else if (name === 'begin') {
          if (oauth) throw new Error('SETUP_OAUTH_PENDING');
          await ensureIdle();
          if (profiles.saved.profiles.length >= 50) throw new Error('SETUP_AGENT_LIMIT');
          const { name } = z.strictObject({ name: agentName.optional() }).parse(input);
          if (!profiles.saved.draft)
            await save({
              ...profiles.saved,
              draft: {
                id: randomBytes(6).toString('hex'),
                name: name ?? `Mi agente ${profiles.saved.profiles.length + 1}`,
              },
            });
        } else if (name === 'edit-integrations') {
          if (profiles.saved.draft || oauth) throw new Error('SETUP_DRAFT_PENDING');
          const {id} = z.strictObject({id: z.string()}).parse(input);
          const current = profiles.saved.profiles.find(profile => profile.id === id);
          if (!current || id !== profiles.saved.active) throw new Error('SETUP_SELECT_AGENT_FIRST');
          await ensureIdle();
          // Stop readers before OAuth or pairing can replace tokens in this profile's stores.
          await host?.close(); host = undefined;
          try {await writeBinding(path.join(runtime(current), 'state/host-before-edit.json'), await readFile(path.join(runtime(current), 'state/host.json'))); await save({...profiles.saved, draft: {...current}});}
          catch (error) {host = await makeHost(current); throw error;}
        } else if (name === 'integration-remove') {
          const {integration} = z.strictObject({integration: z.enum(['calendar', 'google', 'microsoft'])}).parse(input);
          if (oauth) throw new Error('SETUP_OAUTH_PENDING');
          const next = {...draft()}; delete next[integration];
          await save({...profiles.saved, draft: next});
        } else if (name === 'rename') {
          const value = z
            .strictObject({ id: z.string().optional(), name: agentName })
            .safeParse(input);
          if (!value.success) throw new Error('SETUP_AGENT_NAME_INVALID');
          const { id, name: nextName } = value.data;
          if (!id) await save({ ...profiles.saved, draft: { ...draft(), name: nextName } });
          else {
            if (!profiles.saved.profiles.some((p) => p.id === id)) throw new Error('SETUP_AGENT_NOT_FOUND');
            await save({
              ...profiles.saved,
              profiles: profiles.saved.profiles.map((p) => (p.id === id ? { ...p, name: nextName } : p)),
            });
          }
        } else if (name === 'enable-web-search') {
          if (profiles.saved.draft || oauth) throw new Error('SETUP_DRAFT_PENDING');
          await ensureIdle();
          const current = profiles.saved.profiles.find((p) => p.id === profiles.saved.active);
          if (!current?.provider) throw new Error('SETUP_PROVIDER_REQUIRED');
          if ('kind' in current.provider) throw new Error('SETUP_WEB_SEARCH_UNSUPPORTED');
          const value = {
            ...current.provider,
            apiMode: 'responses' as const,
            webSearch: true as const,
          };
          providerConfig(value);
          await (options.validateProvider ?? testProvider)(value);
          await save({
            ...profiles.saved,
            draft: {
              id: randomBytes(6).toString('hex'),
              name: `Mi asistente con búsqueda ${profiles.saved.profiles.length + 1}`,
              provider: value,
            },
          });
        } else if (name === 'delete-connection') {
          const { id } = z.strictObject({ id: z.string() }).parse(input);
          if (!connectionsFor(profiles.saved).has(id)) throw new Error('SETUP_CONNECTION_NOT_FOUND');
          if (
            [...profiles.saved.profiles, ...(profiles.saved.draft ? [profiles.saved.draft] : [])].some(
              (p) => profileConnectionId(p) === id,
            )
          )
            throw new Error('SETUP_CONNECTION_IN_USE');
          await save({
            ...profiles.saved,
            connections: (profiles.saved.connections ?? []).filter((c) => c.id !== id),
          });
        } else if (name === 'delete-agent') {
          const { id } = z.strictObject({ id: z.string() }).parse(input);
          const current = profiles.saved.profiles.find((p) => p.id === id);
          if (!current) throw new Error('SETUP_AGENT_NOT_FOUND');
          if (oauth) throw new Error('SETUP_OAUTH_PENDING');
          const active = profiles.saved.active === id;
          if (active) {
            await ensureIdle();
            await host?.close();
            host = undefined;
          }
          const { active: previousActive, ...rest } = profiles.saved;
          try {
            await save({
              ...rest,
              ...(!active && previousActive ? { active: previousActive } : {}),
              profiles: profiles.saved.profiles.filter((p) => p.id !== id),
              connections: [...connectionsFor(profiles.saved)].map(([id, provider]) => ({ id, provider })),
            });
          } catch (error) {
            if (active) {
              try {
                host = await makeHost(current);
              } catch {}
            }
            throw error;
          }
          await rm(runtime(current), { recursive: true, force: true });
        } else if (name === 'connection-key') {
          const { id, apiKey } = z.strictObject({ id: z.string(), apiKey: secret }).parse(input);
          if (oauth) throw new Error('SETUP_OAUTH_PENDING');
          if (!connectionsFor(profiles.saved).has(id)) throw new Error('SETUP_CONNECTION_NOT_FOUND');
          const current = profiles.saved.profiles.find((p) => p.id === profiles.saved.active);
          const restart = Boolean(current && profileConnectionId(current) === id);
          if (restart) await ensureIdle();
          const update = (p: Profile): Profile =>
            profileConnectionId(p) === id && p.provider
              ? { ...p, connectionId: id, provider: { ...p.provider, apiKey } }
              : p;
          const next: Saved = {
            ...profiles.saved,
            connections: (profiles.saved.connections ?? []).map((c) =>
              c.id === id ? { ...c, provider: { ...c.provider, apiKey } } : c,
            ),
            profiles: profiles.saved.profiles.map(update),
            ...(profiles.saved.draft ? { draft: update(profiles.saved.draft) } : {}),
          };
          // Check every distinct model/protocol using this key before changing any state.
          const checked = new Set<string>();
          if (
            ![...next.profiles, ...(next.draft ? [next.draft] : [])].some(
              (p) => profileConnectionId(p) === id,
            )
          )
            await (options.validateProvider ?? testProvider)({
              ...connectionsFor(profiles.saved).get(id)!,
              apiKey,
            });
          for (const p of [...next.profiles, ...(next.draft ? [next.draft] : [])]) {
            if (profileConnectionId(p) !== id || !p.provider) continue;
            const signature = JSON.stringify(providerConfig(p.provider));
            if (checked.has(signature)) continue;
            checked.add(signature);
            await (options.validateProvider ?? testProvider)(p.provider);
          }
          if (!restart) await save(next);
          else {
            await host?.close();
            host = undefined;
            try {
              host = await makeHost(update(current!));
              await save(next);
            } catch (error) {
              await host?.close();
              host = undefined;
              try {
                host = await makeHost(current!);
              } catch {}
              throw error;
            }
          }
        } else if (name === 'reuse-provider') {
          const p = draft();
          const { id, model } = z
            .strictObject({ id: z.string(), model: z.string().trim().min(1).max(200).optional() })
            .parse(input);
          const connection = connectionsFor(profiles.saved).get(id);
          if (!connection) throw new Error('SETUP_CONNECTION_NOT_FOUND');
          const value = providerSchema.parse({ ...connection, ...(model ? { model } : {}) });
          providerConfig(value);
          await (options.validateProvider ?? testProvider)(value);
          await save({ ...profiles.saved, draft: { ...p, connectionId: id, provider: value } });
        } else if (name === 'model' || name === 'agent-connection' || name === 'agent-update') {
          if (profiles.saved.draft || oauth) throw new Error('SETUP_DRAFT_PENDING');
          await ensureIdle();
          const change =
            name === 'agent-update'
              ? z
                  .strictObject({
                    id: z.string(),
                    name: agentName,
                    connectionId: z.string(),
                    model: z.string().trim().min(1).max(200),
                    webSearch: z.boolean(),
                  })
                  .parse(input)
              : name === 'model'
                ? z
                    .strictObject({ id: z.string(), model: z.string().trim().min(1).max(200) })
                    .parse(input)
                : z
                    .strictObject({
                      id: z.string(),
                      connectionId: z.string(),
                      model: z.string().trim().min(1).max(200).optional(),
                    })
                    .parse(input);
          const { id, model } = change;
          const current = profiles.saved.profiles.find((p) => p.id === id);
          if (!current?.provider) throw new Error('SETUP_AGENT_NOT_FOUND');
          if (id !== profiles.saved.active) throw new Error('SETUP_SELECT_AGENT_FIRST');
          const selectedId =
            'connectionId' in change ? change.connectionId : profileConnectionId(current)!;
          const connection =
            'connectionId' in change ? connectionsFor(profiles.saved).get(selectedId) : current.provider;
          if (!connection) throw new Error('SETUP_CONNECTION_NOT_FOUND');
          let value = providerSchema.parse({ ...connection, ...(model ? { model } : {}) });
          if ('webSearch' in change) {
            if ('kind' in value) {
              if (change.webSearch) throw new Error('SETUP_WEB_SEARCH_UNSUPPORTED');
            } else {
              const { webSearch: _, ...rest } = value;
              value = {
                ...rest,
                ...(change.webSearch
                  ? { webSearch: true as const, apiMode: 'responses' as const }
                  : {}),
              };
            }
          }
          providerConfig(value);
          await (options.validateProvider ?? testProvider)(value);
          const binding =
            current.profileBinding ??
            createAssistantProvider(providerConfig(current.provider), {
              env: { ASSISTANT_WEB_MODEL_KEY: current.provider.apiKey },
            }).binding;
          const updated = {
            ...current,
            ...('name' in change && typeof change.name === 'string' ? { name: change.name } : {}),
            provider: value,
            connectionId: selectedId,
            profileBinding: binding,
            profileWebSearch:
              current.profileWebSearch ?? webSearchEnabled(providerConfig(current.provider)),
          };
          await host?.close();
          host = undefined;
          try {
            host = await makeHost(updated);
            await save({
              ...profiles.saved,
              profiles: profiles.saved.profiles.map((p) => (p.id === id ? updated : p)),
            });
          } catch (error) {
            await host?.close();
            host = undefined;
            try {
              host = await makeHost(current);
            } catch {}
            throw error;
          }
        } else if (name === 'provider') {
          const p = draft(),
            parsed = providerSchema.safeParse(input);
          if (!parsed.success) throw new Error('ASSISTANT_PROVIDER_CONFIG_INVALID');
          const value = parsed.data;
          providerConfig(value);
          await (options.validateProvider ?? testProvider)(value);
          await save({
            ...profiles.saved,
            draft: { ...p, connectionId: connectionId(value), provider: value },
          });
        } else if (name === 'tools') {
          const p = draft();
          if (oauth) throw new Error('SETUP_OAUTH_PENDING');
          const tools = dailyIntegrationSchema.parse(input);
          if (tools.web && !process.env[tools.web.apiKeyEnv]?.trim())
            throw new Error('WEB_CREDENTIAL_MISSING');
          if (
            tools.github &&
            !/^Bearer \S+$/.test(process.env[tools.github.authorizationEnv] ?? '')
          )
            throw new Error('GITHUB_CREDENTIAL_MISSING');
          await save({ ...profiles.saved, draft: { ...p, tools } });
        } else if (name === 'microsoft-reconnect') {
          if (profiles.saved.draft || oauth) throw new Error('SETUP_DRAFT_PENDING');
          const { id } = z.strictObject({ id: z.string() }).parse(input);
          const p = profiles.saved.profiles.find((profile) => profile.id === id);
          if (!p?.microsoft?.email) throw new Error('MICROSOFT_NOT_CONNECTED');
          if (profiles.saved.active !== id) throw new Error('SETUP_SELECT_AGENT_FIRST');
          await ensureIdle();
          await host?.close();
          host = undefined;
          let connection: Awaited<ReturnType<typeof openMicrosoftConnection>> | undefined;
          try {
            connection = await openMicrosoftConnection(
              runtime(p),
              'local-owner',
              {
                ...p.microsoft,
                ...(options.integrationFetch ? { fetcher: options.integrationFetch } : {}),
              },
              true,
            );
            oauth = await startMicrosoftAuthorization(connection.oauth);
          } catch (error) {
            await connection?.close();
            try {
              host = await makeHost(p);
            } catch {}
            throw error;
          }
          const flow = oauth,
            opened = connection;
          oauthWork = flow.result
            .then(async (account) => {
              while (transition) await new Promise((resolve) => setTimeout(resolve, 20));
              beginTransition();
              try {
                await save({
                  ...profiles.saved,
                  profiles: profiles.saved.profiles.map((profile) =>
                    profile.id === id
                      ? {
                          ...profile,
                          microsoft: {
                            ...p.microsoft!,
                            email: (
                              account as {
                                email: string;
                              }
                            ).email,
                          },
                        }
                      : profile,
                  ),
                });
              } finally {
                transition = undefined;
              }
            })
            .catch((error) => {
              failure = code(error);
            })
            .finally(async () => {
              await opened.close();
              try {
                host = await makeHost(profiles.saved.profiles.find((profile) => profile.id === id)!);
              } catch (error) {
                failure = code(error);
              }
              oauth = undefined;
            });
          return { ...state(), busy: false, authorizationUrl: flow.url };
        } else if (name === 'microsoft-disconnect') {
          const p = draft();
          if (oauth) throw new Error('SETUP_OAUTH_PENDING');
          if (p.microsoft) {
            const connection = await openMicrosoftConnection(
              runtime(p),
              'local-owner',
              p.microsoft,
              true,
            );
            try {
              await connection.oauth.disconnect();
            } finally {
              await connection.close();
            }
          }
          if (p.microsoft) {
            const { email: _, ...microsoft } = p.microsoft;
            await save({ ...profiles.saved, draft: { ...p, microsoft } });
          }
        } else if (name === 'microsoft') {
          const p = draft();
          if (oauth) throw new Error('SETUP_OAUTH_PENDING');
          const parsed = microsoftConfigSchema.safeParse(input);
          if (!parsed.success) throw new Error('MICROSOFT_CONFIG_INVALID');
          const value = parsed.data;
          if (value.calendar && p.calendar?.email) throw new Error('MICROSOFT_AGENDA_CONFLICT');
          if (
            p.microsoft?.email &&
            (p.microsoft.clientId !== value.clientId ||
              p.microsoft.tenantId !== value.tenantId ||
              p.microsoft.mail !== value.mail ||
              p.microsoft.calendar !== value.calendar)
          )
            throw new Error('MICROSOFT_ACCOUNT_MISMATCH_DISCONNECT_FIRST');
          const microsoft = {
            ...value,
            encryptionKey: p.microsoft?.encryptionKey ?? randomBytes(32).toString('base64'),
            ...(p.microsoft?.email ? { email: p.microsoft.email } : {}),
          };
          await save({ ...profiles.saved, draft: { ...p, microsoft } });
          const connection = await openMicrosoftConnection(
            runtime(p),
            'local-owner',
            {
              ...microsoft,
              ...(options.integrationFetch ? { fetcher: options.integrationFetch } : {}),
            },
            true,
          );
          try {
            oauth = await startMicrosoftAuthorization(connection.oauth);
          } catch (error) {
            await connection.close();
            throw error;
          }
          const flow = oauth;
          oauthWork = flow.result
            .then(async (account) => {
              while (transition) await new Promise((resolve) => setTimeout(resolve, 20));
              beginTransition();
              try {
                await save({
                  ...profiles.saved,
                  draft: {
                    ...draft(),
                    microsoft: {
                      ...microsoft,
                      email: (
                        account as {
                          email: string;
                        }
                      ).email,
                    },
                  },
                });
              } finally {
                transition = undefined;
              }
            })
            .catch((error) => {
              failure = code(error);
            })
            .finally(async () => {
              await connection.close();
              oauth = undefined;
            });
          return { ...state(), busy: false, authorizationUrl: flow.url };
        } else if (name === 'google') {
          const p = draft();
          if (oauth) throw new Error('SETUP_OAUTH_PENDING');
          const inputSchema = calendarSchema
            .partial()
            .extend({ mail: z.boolean(), drive: z.boolean() })
            .refine((v) => v.mail || v.drive);
          const supplied = inputSchema.parse(input);
          const value = calendarSchema.parse({
            clientId: supplied.clientId || process.env.ASSISTANT_GOOGLE_CLIENT_ID,
            ...(supplied.clientSecret || process.env.ASSISTANT_GOOGLE_CLIENT_SECRET
              ? {
                  clientSecret: supplied.clientSecret || process.env.ASSISTANT_GOOGLE_CLIENT_SECRET,
                }
              : {}),
          });
          const google = {
            ...value,
            mail: supplied.mail,
            drive: supplied.drive,
            encryptionKey: p.google?.encryptionKey ?? randomBytes(32).toString('base64'),
          };
          await save({ ...profiles.saved, draft: { ...p, google } });
          const connection = await openGoogleConnection(
            runtime(p),
            'local-owner',
            {
              ...google,
              ...(options.integrationFetch ? { fetcher: options.integrationFetch } : {}),
            },
            true,
          );
          try {
            oauth = await startCalendarAuthorization(connection.oauth);
          } catch (error) {
            await connection.close();
            throw error;
          }
          const flow = oauth;
          oauthWork = flow.result
            .then(async (account) => {
              while (transition) await new Promise((resolve) => setTimeout(resolve, 20));
              beginTransition();
              try {
                await save({
                  ...profiles.saved,
                  draft: {
                    ...draft(),
                    google: {
                      ...google,
                      email: (
                        account as {
                          email: string;
                        }
                      ).email,
                    },
                  },
                });
              } finally {
                transition = undefined;
              }
            })
            .catch((error) => {
              failure = code(error);
            })
            .finally(async () => {
              await connection.close();
              oauth = undefined;
            });
          return { ...state(), busy: false, authorizationUrl: flow.url };
        } else if (name === 'calendar') {
          const p = draft();
          if (p.microsoft?.email && p.microsoft.calendar)
            throw new Error('MICROSOFT_AGENDA_CONFLICT');
          if (oauth) throw new Error('SETUP_OAUTH_PENDING');
          const supplied = calendarSchema.extend({allowCreate: z.boolean().optional()}).partial().parse(input);
          const value = calendarSchema.parse({
            clientId: supplied.clientId || p.calendar?.clientId || process.env.ASSISTANT_GOOGLE_CLIENT_ID,
            ...(supplied.clientSecret || p.calendar?.clientSecret || process.env.ASSISTANT_GOOGLE_CLIENT_SECRET
              ? {
                  clientSecret: supplied.clientSecret || p.calendar?.clientSecret || process.env.ASSISTANT_GOOGLE_CLIENT_SECRET,
                }
              : {}),
          });
          const calendar = {
            ...value,
            allowCreate: supplied.allowCreate === true,
            encryptionKey: p.calendar?.encryptionKey ?? randomBytes(32).toString('base64'),
          };
          await save({ ...profiles.saved, draft: { ...p, calendar } });
          const connection = await openCalendarConnection(
            runtime(p),
            'local-owner',
            {
              clientId: calendar.clientId,
              encryptionKey: calendar.encryptionKey,
              ...(options.integrationFetch ? { fetcher: options.integrationFetch } : {}),
              ...(calendar.clientSecret ? { clientSecret: calendar.clientSecret } : {}),
            },
            true,
          );
          try {
            oauth = await startCalendarAuthorization(connection.oauth);
          } catch (error) {
            await connection.close();
            throw error;
          }
          const flow = oauth;
          oauthWork = flow.result
            .then(async (account) => {
              // OAuth completion uses the same serial mutation gate as HTTP configuration writes.
              while (transition) await new Promise((resolve) => setTimeout(resolve, 20));
              beginTransition();
              try {
                await save({
                  ...profiles.saved,
                  draft: {
                    ...draft(),
                    calendar: {
                      ...calendar,
                      email: (
                        account as {
                          email: string;
                        }
                      ).email,
                    },
                  },
                });
              } finally {
                transition = undefined;
              }
            })
            .catch((error) => {
              failure = code(error);
            })
            .finally(async () => {
              await connection.close();
              oauth = undefined;
            });
          return { ...state(), busy: false, authorizationUrl: flow.url };
        } else if (name === 'calendar-cancel') {
          oauth?.close();
        } else if (name === 'telegram-cancel') {
          draft(); telegram = undefined;
        } else if (name === 'telegram-remove') {
          const {telegram: _telegram, ...rest} = draft();
          await save({...profiles.saved, draft: rest}); telegram = undefined;
        } else if (name === 'telegram') {
          draft();
          const { token } = z.strictObject({ token: secret }).parse(input),
            api = createTelegramApi(token, options.integrationFetch);
          const me = (await api.call('getMe', {})) as {
            is_bot: boolean;
            username: string;
          };
          const webhook = (await api.call('getWebhookInfo', {})) as {
            url: string;
          };
          if (!me.is_bot || !/^[A-Za-z0-9_]{5,64}$/.test(me.username))
            throw new Error('TELEGRAM_BOT_INVALID');
          if (webhook.url !== '') throw new Error('TELEGRAM_WEBHOOK_CONFIGURED');
          telegram = {
            token,
            username: me.username,
            code: randomBytes(16).toString('hex'),
            expires: Date.now() + 600000,
            offset: 0,
          };
        } else if (name === 'telegram-check') {
          if (!telegram || telegram.expires < Date.now()) {
            telegram = undefined;
            throw new Error('SETUP_PAIR_EXPIRED');
          }
          const updates = (await createTelegramApi(telegram.token, options.integrationFetch).call(
            'getUpdates',
            { offset: telegram.offset, timeout: 0, allowed_updates: ['message'] },
          )) as unknown[];
          for (const raw of updates) {
            const parsed = updateSchema.safeParse(raw);
            if (!parsed.success) continue;
            const update = parsed.data;
            telegram.offset = Math.max(telegram.offset, update.update_id + 1);
            const m = update.message;
            if (
              m?.chat.type === 'private' &&
              !m.from?.is_bot &&
              m.from?.id === m.chat.id &&
              m.text === `/start ${telegram.code}`
            )
              telegram.candidate = String(m.from.id);
          }
        } else if (name === 'telegram-confirm') {
          if (!telegram?.candidate || telegram.expires < Date.now())
            throw new Error('SETUP_PAIR_EXPIRED');
          const { userId } = z.strictObject({ userId: z.string() }).parse(input);
          if (userId !== telegram.candidate) throw new Error('TELEGRAM_OWNER_INVALID');
          await save({
            ...profiles.saved,
            draft: {
              ...draft(),
              telegram: {
                token: telegram.token,
                username: telegram.username,
                userId,
                offset: telegram.offset,
              },
            },
          });
          telegram = undefined;
        } else if (name === 'discard') {
          if (oauth) throw new Error('SETUP_OAUTH_PENDING');
          const { draft: abandoned, ...rest } = profiles.saved;
          if (abandoned && abandoned.id === profiles.saved.active) {
            const previous = await readFile(path.join(runtime(abandoned), 'state/host-before-edit.json'));
            await writeBinding(path.join(runtime(abandoned), 'state/host.json'), previous);
          }
          await save(rest);
          telegram = undefined;
          if (!host && profiles.saved.active) host = await makeHost(profiles.saved.profiles.find(p => p.id === profiles.saved.active)!);
          if (abandoned && abandoned.id === profiles.saved.active) await rm(path.join(runtime(abandoned), 'state/host-before-edit.json'), {force: true});
        } else if (name === 'start' || name === 'select') {
          if (telegram) throw new Error('SETUP_TELEGRAM_PENDING');
          if (oauth) throw new Error('SETUP_OAUTH_PENDING');
          await ensureIdle();
          const startName =
            name === 'start'
              ? z.strictObject({ name: agentName.optional() }).parse(input).name
              : undefined;
          const p =
            name === 'start'
              ? { ...draft(), ...(startName ? { name: startName } : {}) }
              : profiles.saved.profiles.find(
                  (p) => p.id === z.strictObject({ id: z.string() }).parse(input).id,
                );
          if (!p?.provider) throw new Error('SETUP_PROVIDER_REQUIRED');
          if (name === 'start' && !profiles.saved.profiles.some(old => old.id === p.id) && profiles.saved.profiles.length >= 50) throw new Error('SETUP_AGENT_LIMIT');
          if (name === 'select' && profiles.saved.draft) throw new Error('SETUP_DRAFT_PENDING');
          const previous = profiles.saved.profiles.find((profile) => profile.id === profiles.saved.active);
          await host?.close();
          host = undefined;
          try {
            const editingExisting = name === 'start' && profiles.saved.profiles.some(old => old.id === p.id);
            const previousManifest = editingExisting ? await readFile(path.join(runtime(p), 'state/host.json'), 'utf8') : undefined;
            host = await makeHost(p, previousManifest);
            const { draft: _, ...rest } = profiles.saved;
            await save({
              ...rest,
              active: p.id,
              profiles: profiles.saved.profiles.some((old) => old.id === p.id)
                ? profiles.saved.profiles.map(old => old.id === p.id ? p : old)
                : [...profiles.saved.profiles, p],
            });
            await rm(path.join(runtime(p), 'state/host-before-edit.json'), {force: true});
          } catch (error) {
            await host?.close();
            host = undefined;
            if (previous) {
              try {
                const backup = await readFile(path.join(runtime(previous), 'state/host-before-edit.json')).catch(() => undefined);
                if (backup) await writeBinding(path.join(runtime(previous), 'state/host.json'), backup);
                host = await makeHost(previous);
              } catch {}
            }
            throw error;
          }
        } else throw new Error('SETUP_ACTION_INVALID');
      }
      return { ...state(), busy: false };
    } catch (error) {
      const actionError = code(error);
      // Request failures belong to the initiating form, not every agent's status.
      // Only unavailable storage/runtime failures remain visible in global state.
      if (!profiles.loaded || (!host && profiles.saved.active)) failure = actionError;
      throw new Error(actionError);
    } finally {
      transition = undefined;
    }
  };
  try {
    await load();
    if (profiles.saved.active && profiles.saved.draft?.id !== profiles.saved.active) {
      host = await makeHost(profiles.saved.profiles.find(p => p.id === profiles.saved.active)!);
    }
  } catch (error) {
    failure = code(error);
  }
  return {
    profiles: {
      state: publishedState, action,
      authorizationUrl: () => oauth?.url,
      currentHost: () => transition ? undefined : host
    },
    ownedHost: () => host,
    backgroundServices: () => Boolean(host?.daily || host?.automation),
    async stopAdmission() {
      oauth?.close();
      host?.pauseAdmission();
      await host?.cancelActive();
      await oauthWork;
    },
    dispose: async () => { await host?.close(); }
  };
}
