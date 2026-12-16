import type {ApplicationCatalogSnapshot, ApplicationHello, ApplicationError} from './contracts.js';
import {connectApplication} from './client.js';
import {manageApplication} from './management.js';
import { createServer } from 'node:http';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmod, lstat, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { ApplicationServices } from "./services.js";
import type { CoordinatorSnapshot } from './coordinator-client.js';

const requestSchema = z.object({version: z.number().int(), method: z.enum(['reply-watch-proposal', 'mail-draft-proposal', 'catalog', 'calendar-create-proposal', 'notes', 'agenda', 'authorization', 'automation', 'hello', 'personal-state', 'management', 'state', 'shutdown', 'shutdown-summary', 'action', 'code-configure', 'code-open', 'code-select', 'code-retry', 'code-tools', 'code-delivery']), input: z.unknown().optional()}).strict();
const actionSchema = z.object({name: z.string(), value: z.unknown().optional()}).strict();
/** One manager lease and one authenticated control endpoint per private application directory. */
export async function serveCoordinator(directory: string, services: ApplicationServices) {
  const { profiles, projects, assistant, code: codeTasks } = services;
  let queue = Promise.resolve(), closing = false, closePromise: Promise<void> | undefined;
  let socketOwned = false, credentialsOwned = false;
  directory = await realpath(directory);
  const socketPath = path.join(directory, 'coordinator.sock'), credentialsPath = path.join(directory, 'coordinator.json');
  const token = randomBytes(32).toString('hex'), generation = randomUUID();
  const state = (): CoordinatorSnapshot => ({state: profiles.state(), credentialsPath: profiles.currentHost()?.credentialsPath, code: projects.state(), codeCredentialsPath: projects.currentHost()?.credentialsPath});
  const readController = new AbortController();
  const dispatch = async (request: z.infer<typeof requestSchema>) => {
    switch (request.method) {
      case 'hello': {
        const input = z.object({versions: z.array(z.number().int()).min(1).max(16)}).strict().parse(request.input ?? {versions:[1]});
        if (!input.versions.includes(1)) throw new Error('COORDINATOR_VERSION_UNSUPPORTED');
        return {version: 1, projectionVersion: 1, activityVersion: 1, generation, capabilities: ['application.state', 'application.setup', 'application.code', 'application.shutdown-preview', 'application.shutdown', 'application.management', 'application.personal-state', 'application.automation', 'application.authorization', 'application.agenda', 'application.notes', 'application.calendar-create-proposal', 'application.code-context', 'application.catalog', 'application.mail-draft-proposal', 'application.reply-watch-proposal'] } satisfies ApplicationHello;
      }
      case 'catalog': {
        const snapshot = profiles.state(), code = projects.state();
        const runtimes: ApplicationCatalogSnapshot['runtimes'] = [];
        for (const [area, host, id] of [['assistant', profiles.currentHost(), snapshot.profiles.find(profile => profile.active)?.id], ['code', projects.currentHost(), code.active]] as const) {
          if (host && id) runtimes.push({area, id, projectId:(await connectApplication(host.credentialsPath)).projectId, binding:host.binding()});
        }
        const body = {locked:snapshot.locked, agents:snapshot.profiles, connections:snapshot.connections, projects:code, runtimes};
        return {schemaVersion:1, generation, revision:createHash('sha256').update(JSON.stringify(body)).digest('hex'), ...body} satisfies ApplicationCatalogSnapshot;
      }
      case 'state': return state();
      case 'reply-watch-proposal': return assistant.proposeWatch(request.input);
      case 'mail-draft-proposal': return assistant.draftMail(request.input);
      case 'calendar-create-proposal': return assistant.createEvent(request.input);
      case 'agenda': return assistant.agenda(request.input, readController.signal);
      case 'authorization': return {url: profiles.authorizationUrl() ?? null};
      case 'automation': return assistant.automation(request.input);
      case 'notes': return assistant.notes(request.input);
      case 'personal-state': return assistant.personalState(request.input);
      case 'management': return manageApplication(services, request.input);
      case 'shutdown': z.object({confirmed: z.literal(true)}).strict().parse(request.input); return {status: 'stop-requested'};
      case 'shutdown-summary': return services.shutdownSummary();
      case 'action': {const input = actionSchema.parse(request.input); await profiles.action(input.name, input.value); return state();}
      case 'code-configure': {const input = z.object({id: z.string(), connectionId: z.string()}).strict().parse(request.input); await projects.configure(input.id, input.connectionId); return state();}
      case 'code-open': {const input = z.object({workspace: z.string(), connectionId: z.string()}).strict().parse(request.input); await projects.open(input.workspace, input.connectionId); return state();}
      case 'code-select': {const input = z.object({id: z.string()}).strict().parse(request.input); await projects.select(input.id); return state();}
      case 'code-retry': await projects.restore(); return state();
      case 'code-delivery': return codeTasks.delivery(request.input);
      case 'code-tools': return codeTasks.tools(request.input, state);
    }
  };
  let close!: () => Promise<void>;
  const server = createServer(async (request, response) => {
    const send = (status: number, value: unknown) => {response.writeHead(status, {'content-type': 'application/json', 'cache-control': 'no-store'}); response.end(JSON.stringify(value));};
    const authorization = Buffer.from(request.headers.authorization ?? '');
    const expected = Buffer.from(`Bearer ${token}`);
    if (request.method !== 'POST' || request.url !== '/application' || request.headers.origin || authorization.length !== expected.length || !timingSafeEqual(authorization, expected)) {send(403, {ok: false, error: 'COORDINATOR_UNAUTHORIZED'}); return;}
    try {
      if (closing) throw new Error('COORDINATOR_CLOSING');
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of request) {size += chunk.length; if (size > 128 * 1024) throw new Error('COORDINATOR_REQUEST_TOO_LARGE'); chunks.push(chunk);}
      // A shutdown may have started while the request body was arriving.
      if (closing) throw new Error('COORDINATOR_CLOSING');
      const input = requestSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      if (input.version !== 1) throw new Error('COORDINATOR_VERSION_UNSUPPORTED');
      // Only negotiation, committed projections and the cancellable agenda
      // read are independent of the queue. Keep host-dependent reads ordered.
      if (input.method === 'hello' || input.method === 'state' || input.method === 'agenda') {
        send(200, {ok: true, result: await dispatch(input)});
        return;
      }
      const operation = queue.then(async () => {
        if (closing) throw new Error('COORDINATOR_CLOSING');
        const result = await dispatch(input);
        if (input.method === 'shutdown') closing = true;
        return result;
      });
      queue = operation.then(() => {}, () => {});
      send(200, {ok: true, result: await operation});
      if (input.method === 'shutdown') void close().catch(() => {});
    } catch (error) {
      const code = error instanceof Error && /^[A-Z][A-Z0-9_]{1,90}$/.test(error.message) ? error.message : 'COORDINATOR_REQUEST_FAILED';
      const detail: ApplicationError = {schemaVersion:1, code, recovery:code === 'COORDINATOR_VERSION_UNSUPPORTED' ? 'upgrade' : code === 'APPLICATION_SCOPE_CHANGED' ? 'refresh' : /BUSY|UNCONFIRMED|UNAVAILABLE|CLOSING/.test(code) ? 'reconcile' : 'review-request'};
      send(200, {ok: false, error: code, detail});
    }
  });
  server.requestTimeout = 15_000;
  const removeOwned = async () => {if (credentialsOwned) await unlink(credentialsPath); if (socketOwned) await unlink(socketPath).catch(error => {if (error.code !== 'ENOENT') throw error;});};
  try {
    if (Buffer.byteLength(socketPath) > 100) throw new Error('LOCAL_SERVICE_SOCKET_PATH_TOO_LONG');
    // Only the manager lease holder can remove a dead owner's socket.
    try {const info = await lstat(socketPath); if (!info.isSocket() || info.uid !== process.getuid?.()) throw new Error('COORDINATOR_SOCKET_UNSAFE'); await unlink(socketPath);} catch (error) {if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;}
    await new Promise<void>((resolve, reject) => {server.once('error', reject); server.listen(socketPath, () => {server.off('error', reject); resolve();});}); socketOwned = true;
    await chmod(socketPath, 0o600);
    const temporary = credentialsPath + '.' + randomBytes(8).toString('hex');
    try {await writeFile(temporary, JSON.stringify({schemaVersion: 1, socketPath, token}), {mode: 0o600, flag: 'wx'}); await rename(temporary, credentialsPath); credentialsOwned = true;} finally {await unlink(temporary).catch(() => {});}
  } catch (error) {if (server.listening) await new Promise<void>(resolve => server.close(() => resolve())); await removeOwned(); throw error;}
  close = () => closePromise ??= (async () => {
    closing = true;
    readController.abort();
    await queue;
    try {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      // services.close() releases the lease. A successor can reuse both paths immediately.
      await removeOwned();
    } finally {
      await services.close();
    }
  })();
  return {credentialsPath, state: () => {
    if (closing) throw new Error('COORDINATOR_CLOSING');
    return state();
  }, close};
}
