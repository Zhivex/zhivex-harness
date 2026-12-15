/** Compare with the actual Desktop producer checkout, independently of regenerated candidate snapshots. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const candidate = path.resolve(import.meta.dir, '..');
const baseline = process.argv[2];
assert(baseline, 'Pass the pinned Desktop producer checkout');
const json = async (dir: string, name: string) => JSON.parse(await readFile(path.join(dir, name), 'utf8'));
const pair = (file: string) => Promise.all([json(baseline, file), json(candidate, file)] as const);
const [previous, next] = await pair('package.json');
assert.equal(previous.name, next.name);
for (const name of Object.keys(previous.bin)) assert(next.bin[name], 'Removed binary ' + name);
for (const name of Object.keys(previous.exports)) {
  for (const condition of Object.keys(previous.exports[name]))
    assert(next.exports[name]?.[condition], 'Removed package export ' + name + ' / ' + condition);
}

const [oldEngine, engine] = await pair('contracts/engine-api.json');
for (const key of Object.keys(oldEngine.entrypoints)) {
  const before = oldEngine.entrypoints[key], after = engine.entrypoints[key];
  assert(after, 'Removed entrypoint ' + key);
  assert.equal(after.environment, before.environment, key);
  for (const symbol of before.exports) {
    const found = after.exports.find((item: {name: string; kind: string}) => item.name === symbol.name && item.kind === symbol.kind);
    assert(found, 'Removed ' + key + ' ' + symbol.kind + ' ' + symbol.name);
    assert.equal(found.tier, symbol.tier, key + ' ' + symbol.name);
  }
}
const [oldSignatures, signatures] = await pair('contracts/stable-api-signatures.json');
const [oldApi, api] = await pair('contracts/public-api.json');
for (const kind of ['RuntimeExports', 'TypeExports']) {
  for (const tier of ['stable', 'beta', 'experimental']) {
    const category = tier + kind;
    for (const name of oldApi[category]) assert(api[category].includes(name), 'Removed or reclassified ' + category + ': ' + name);
  }
  const stable = 'stable' + kind;
  for (const item of oldSignatures[stable]) {
    assert.deepEqual(signatures[stable].find((s: {name: string}) => s.name === item.name), item, 'Changed signature ' + item.name);
  }
}
const [oldProtocol, protocol] = await pair('contracts/client-protocol-v1.schema.json');
assert.deepEqual(protocol, oldProtocol, 'The Desktop v1 wire schema changed');
console.log('Desktop baseline contracts preserved', previous.version, '->', next.version);
