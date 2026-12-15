import {test, expect} from 'bun:test';
import {mkdir, mkdtemp, rm, readFile, open, unlink} from 'node:fs/promises';
import path from 'node:path';
import {createMockLanguageModel} from '@zhivex-ai/agents/testing';
import {acquireApplicationCoordinator, startApplicationCoordinator} from '../packages/core/src/application/coordinator.js';
import {serveCoordinator} from '../packages/core/src/application/coordinator-server.js';
import {startApplicationServices} from '../packages/core/src/application/managed-host.js';
import {connectCoordinator} from '../packages/core/src/application/coordinator-client.js';
import {connectApplication} from '../packages/core/src/application/client.js';
import {startAssistantHost} from '../packages/core/src/application/assistant/host.js';
import {requestLocalServiceDocument} from '../packages/core/src/client/local-transport.js';

test('concurrent launchers discover one coordinator, share runtime state, and attached close preserves ownership', async () => {
  const root = await mkdtemp('/tmp/zhx-coordinator-');
  let stored: string | null = null, reads = 0;
  const options = {secrets: {async read() {reads++; return stored;}, async write(value: string) {stored = value;}}, validateProvider: async () => {},
    startHost: async (input: Parameters<typeof startAssistantHost>[0]) => startAssistantHost({...input, engine: {...input.engine, modelInstance: createMockLanguageModel({streamEvents: [[{type: 'text-delta', textDelta: 'Shared host'}, {type: 'finish', finishReason: 'stop'}]]})}})};
  const [first, second] = await Promise.all([acquireApplicationCoordinator(root, options), acquireApplicationCoordinator(root, options)]);
  const owner = first.ownsService ? first : second, attached = first.ownsService ? second : first;
  try {
    expect([first.ownsService, second.ownsService].filter(Boolean)).toHaveLength(1);
    expect(reads).toBe(1);
    await first.client.call('action', {name: 'begin', value: {}});
    await second.client.call('action', {name: 'provider', value: {baseURL: 'https://example.invalid/v1', model: 'mock', apiKey: 'fixture-key'}});
    await first.client.call('action', {name: 'start', value: {}});
    const a = await first.client.state(), b = await second.client.state();
    expect(a.credentialsPath).toBe(b.credentialsPath); expect(a.state.ready).toBe(true);
    const cli = await connectApplication(a.credentialsPath!), desktop = await connectApplication(b.credentialsPath!);
    const session = await cli.command({method: 'session.create', idempotencyKey: 'shared', title: 'From CLI'});
    expect(session.ok).toBe(true);
    expect(await desktop.command({method: 'session.list'})).toMatchObject({ok: true, data: {sessions: [{title: 'From CLI'}]}});
    await attached.close();
    expect((await (await connectCoordinator(root)).state()).state.ready).toBe(true);
    const file = path.join(root, 'coordinator.json');
    const handle = await open(file, 'r');
    let credentials;
    try {
      expect((await handle.stat()).mode & 0o777).toBe(0o600);
      credentials = JSON.parse(await handle.readFile('utf8'));
    } finally { await handle.close(); }
    expect(await requestLocalServiceDocument(credentials, 'application', {version: 2, method: 'state'})).toMatchObject({ok: false, error: 'COORDINATOR_VERSION_UNSUPPORTED', detail:{schemaVersion:1, recovery:'upgrade'}});
    await expect(requestLocalServiceDocument({...credentials, token: '0'.repeat(64)}, 'application', {version: 1, method: 'state'})).rejects.toThrow('LOCAL_SERVICE_HTTP_403');
    await expect(first.client.call('arbitrary' as never)).rejects.toThrow('COORDINATOR_REQUEST_FAILED');
    expect(JSON.stringify(await first.client.state())).not.toContain('fixture-key');
    await owner.close();
    await expect(connectCoordinator(root)).rejects.toThrow();
    const restarted = await acquireApplicationCoordinator(root, options);
    try {expect(restarted.ownsService).toBe(true); expect((await restarted.client.state()).state.ready).toBe(true);} finally {await restarted.close();}
  } finally {await owner.close(); await rm(root, {recursive: true, force: true});}
});

test('a second launcher waits for a live owner whose credential read exceeds the former three-second admission window', async () => {
  const root = await mkdtemp('/tmp/zhx-slow-owner-');
  let entered!: () => void, release!: () => void, reads = 0;
  const reading = new Promise<void>(resolve => {entered = resolve;});
  const gate = new Promise<void>(resolve => {release = resolve;});
  const options = {secrets: {async read() {reads++; entered(); await gate; return null;}, async write() {}}};
  const first = acquireApplicationCoordinator(root, options);
  await reading;
  const second = acquireApplicationCoordinator(root, options);
  // Attach handlers before holding the owner's publication barrier.
  const joined = Promise.all([first, second]); void joined.catch(() => {});
  const timer = setTimeout(release, 3500);
  try {
    const [owner, attached] = await joined;
    try {
      expect(owner.ownsService).toBe(true); expect(attached.ownsService).toBe(false);
      expect(reads).toBe(1);
      expect((await attached.client.state()).state.locked).toBe(false);
      await attached.close(); expect((await owner.client.state()).state.locked).toBe(false);
    } finally {await attached.close(); await owner.close();}
  } finally {
    clearTimeout(timer); release();
    const settled = await Promise.allSettled([first, second]);
    for (const result of settled) if (result.status === 'fulfilled') await result.value.close();
    await rm(root, {recursive: true, force: true});
  }
}, 10000);

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

const provider = {baseURL: 'https://example.invalid/v1', model: 'mock', apiKey: 'fixture-key'};

test('hello and state stay available during a four-second provider check while writes remain ordered', async () => {
  const root = await mkdtemp('/tmp/zhx-availability-');
  const entered = barrier(), validation = barrier();
  let validations = 0, writes = 0;
  const owner = await acquireApplicationCoordinator(root, {
    secrets: {async read() {return null;}, async write() {writes++;}},
    async validateProvider() {validations++; entered.release(); await validation.promise;},
  });
  try {
    const client = owner.client;
    await client.call('action', {name: 'begin', value: {}});
    const before = await client.state();
    const initialWrites = writes;
    const update = client.call('action', {name: 'provider', value: provider});
    await entered.promise;
    const timer = setTimeout(validation.release, 4000);
    const queued = client.call('action', {name: 'tools', value: {daily: true}});
    const completed = Promise.all([update, queued]);
    void completed.catch(() => {});
    try {
      const [second, during] = await Promise.all([connectCoordinator(root), client.state()]);
      expect(second.protocol.generation).toBe(client.protocol.generation);
      expect(await second.state()).toEqual(during);
      expect(during).toEqual({...before, state: {...before.state, busy: true}});
      expect(writes).toBe(initialWrites);
      expect(validations).toBe(1);
      await completed;
      const after = await second.state();
      expect(after.state.busy).toBe(false);
      expect(after.state.tools.daily).toBe(true);
      expect(after.state.connections).toHaveLength(1);
      expect(writes).toBe(initialWrites + 2);
    } finally {
      clearTimeout(timer);
      validation.release();
      await completed;
    }
  } finally {validation.release(); await owner.close(); await rm(root, {recursive: true, force: true});}
}, 10000);

test('a failed validation releases the snapshot and a subsequent save publishes the new state', async () => {
  const root = await mkdtemp('/tmp/zhx-validation-');
  const entered = barrier(), gate = barrier();
  let fail = true;
  const owner = await acquireApplicationCoordinator(root, {
    secrets: {async read() {return null;}, async write() {}},
    async validateProvider() {
      if (!fail) return;
      entered.release();
      await gate.promise;
      throw new Error('PROVIDER_REJECTED');
    },
  });
  try {
    const client = owner.client;
    await client.call('action', {name: 'begin', value: {}});
    const before = await client.state();
    const configure = () => client.call('action', {name: 'provider', value: provider});
    const rejected = configure();
    await entered.promise;
    expect((await client.state()).state.busy).toBe(true);
    gate.release();
    await expect(rejected).rejects.toThrow('PROVIDER_REJECTED');
    expect(await client.state()).toEqual(before);
    fail = false;
    await configure();
    expect((await client.state()).state.connections).toHaveLength(1);
  } finally {gate.release(); await owner.close(); await rm(root, {recursive: true, force: true});}
});

test('a replacement host stays unpublished until its profile is committed', async () => {
  const root = await mkdtemp('/tmp/zhx-profile-');
  const entered = barrier(), gate = barrier();
  let hold = false;
  const owner = await acquireApplicationCoordinator(root, {
    secrets: {async read() {return null;}, async write() {if (hold) {entered.release(); await gate.promise;}}},
    async validateProvider() {},
    startHost: input => startAssistantHost({...input, engine: {...input.engine, modelInstance: createMockLanguageModel()}}),
  });
  const action = (name: string, value: unknown = {}) => owner.client.call('action', {name, value});
  try {
    await action('begin', {name: 'First'});
    await action('provider', provider);
    await action('start');
    await action('begin', {name: 'Second'});
    await action('provider', provider);
    const before = await owner.client.state();
    expect(before.credentialsPath).toBeDefined();
    hold = true;
    const replacement = action('start');
    await entered.promise;
    const during = await (await connectCoordinator(root)).state();
    expect(during.state.profiles).toEqual(before.state.profiles);
    expect(during.state.ready).toBe(false);
    expect(during.credentialsPath).toBeUndefined();
    gate.release();
    await replacement;
    const after = await owner.client.state();
    expect(after.state.profiles.find(p => p.active)?.name).toBe('Second');
    expect(after.credentialsPath).toBeDefined();
    expect(after.credentialsPath).not.toBe(before.credentialsPath);
    await connectApplication(after.credentialsPath!);
  } finally {gate.release(); await owner.close(); await rm(root, {recursive: true, force: true});}
}, 10000);

test('close refuses new health reads, drains the active write and permits a fresh owner', async () => {
  const root = await mkdtemp('/tmp/zhx-drain-');
  const entered = barrier(), gate = barrier();
  let saved: string | null = null;
  const options = {
    secrets: {async read() {return saved;}, async write(value: string) {saved = value;}},
    async validateProvider() {entered.release(); await gate.promise;},
  };
  const owner = await acquireApplicationCoordinator(root, options);
  try {
    await owner.client.call('action', {name: 'begin', value: {}});
    const pending = owner.client.call('action', {name: 'provider', value: provider});
    await entered.promise;
    const closing = owner.close();
    await expect(owner.client.state()).rejects.toThrow('COORDINATOR_CLOSING');
    await expect(connectCoordinator(root)).rejects.toThrow('COORDINATOR_CLOSING');
    gate.release();
    await Promise.all([pending, closing]);
    const next = await acquireApplicationCoordinator(root, options);
    try {
      expect(next.ownsService).toBe(true);
      expect(next.client.protocol.generation).not.toBe(owner.client.protocol.generation);
      expect((await next.client.state()).state.connections).toHaveLength(1);
    } finally {await next.close();}
  } finally {gate.release(); await owner.close(); await rm(root, {recursive: true, force: true});}
});

test('a successor taking the lease during close keeps its credentials and listening socket', async () => {
  const root = await mkdtemp('/tmp/zhx-handoff-');
  const options = {secrets: {async read() {return null;}, async write() {}}};
  let successor: Awaited<ReturnType<typeof startApplicationCoordinator>> | undefined;
  let generation: string | undefined;
  try {
    const services = await startApplicationServices(root, options);
    const owner = await serveCoordinator(root, {
      ...services,
      async close() {
        await services.close();
        // Force the interleaving immediately after lease release, without a timer.
        successor = await startApplicationCoordinator(root, options);
        generation = (await connectCoordinator(root)).protocol.generation;
      }
    });
    const previous = (await connectCoordinator(root)).protocol.generation;
    await Promise.all([owner.close(), owner.close()]);
    const client = await connectCoordinator(root);
    expect(client.protocol.generation).not.toBe(previous);
    expect(client.protocol.generation).toBe(generation);
    expect((await client.state()).state.configured).toBe(false);
  } finally {
    try {
      await successor?.close().catch(error => {if (error.code !== 'ENOENT') throw error;});
    } finally {await rm(root, {recursive: true, force: true});}
  }
});

test('a failed endpoint cleanup still releases the coordinator lease', async () => {
  const root = await mkdtemp('/tmp/zhx-cleanup-');
  const options = {secrets: {async read() {return null;}, async write() {}}};
  try {
    const owner = await startApplicationCoordinator(root, options);
    await unlink(owner.credentialsPath);
    await mkdir(owner.credentialsPath);
    await expect(owner.close()).rejects.toThrow();
    await rm(owner.credentialsPath, {recursive: true});
    const next = await startApplicationCoordinator(root, options);
    try {await connectCoordinator(root);} finally {await next.close();}
  } finally {await rm(root, {recursive: true, force: true});}
});
