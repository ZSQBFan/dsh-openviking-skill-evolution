import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { createMemoryRuntimeResolver } from '../src/memory-runtime.js';
import { createNativeConnectionResolver } from '../src/native-identity.js';

const plugin = '@openviking/dsh-memory-plugin';
const entry = input => ({ options: { name: plugin }, disabled: false,
  ctx: { baseUrl: import.meta.url }, fiber: { state: 2, effectiveConfig: input } });
const host = (entries, legacy) => ({ get: name => ({
  configEditor: { entries: () => entries }, openvikingMemory: legacy,
})[name] });

test('modern resolver uses the active activation input and session cwd; invalidates snapshots on reload', async () => {
  const input = { endpoint: 'https://fixture.invalid', apiKey: 'fixture-secret' };
  const entries = [entry(input)];
  const loaded = [];
  const calls = [];
  const resolve = createMemoryRuntimeResolver(host(entries), { loadConfig: async active => {
    loaded.push(active);
    return (options, env, cwd) => {
      calls.push([options, env, cwd]);
      return { baseUrl: options.endpoint, apiKey: options.apiKey, peerId: cwd };
    };
  } });
  const runtime = await resolve('/workspace/a');
  assert.equal(runtime.source, 'shared-config');
  assert.equal(runtime.config.peerId, '/workspace/a');
  assert.equal(calls[0][0], input);
  assert.equal(calls[0][1], process.env);
  assert.equal((await resolve('/workspace/b')).config.peerId, '/workspace/b');
  assert.equal(loaded.length, 1);
  assert.equal(runtime.readCurrent().config.apiKey, 'fixture-secret');
  entries[0].fiber = { state: 2, effectiveConfig: input };
  assert.equal(runtime.readCurrent(), undefined);
  assert.ok((await resolve()).config);
  entries[0].disabled = true;
  assert.equal(await resolve(), undefined);
});

test('missing, ambiguous, inactive or unsupported plugins fail closed; legacy service still wins', async () => {
  const legacy = { config: { enabled: false } };
  assert.equal((await createMemoryRuntimeResolver(host([entry({})], legacy))()).config, legacy.config);
  for (const entries of [[], [entry({}), entry({})], [{ ...entry({}), disabled: true }],
    [{ ...entry({}), fiber: { state: 3 } }]]) {
    assert.equal(await createMemoryRuntimeResolver(host(entries), { loadConfig: () => assert.fail() })(), undefined);
  }
  assert.equal(await createMemoryRuntimeResolver(host([entry({})]), { loadConfig: async () => { throw Error('fixture failure'); } })(), undefined);
});

test('modern connection verifies the server owner and invalidates writes after config changes or plugin removal', async t => {
  let calls = 0;
  const server = createServer((request, response) => {
    calls++;
    assert.equal(request.headers.authorization, 'Bearer fixture-key');
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ status: 'ok', result: { initialized: true, user: 'fixture' } }));
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const config = { baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: 'fixture-key', user: 'owner' };
  const entries = [entry(config)];
  const resolveRuntime = createMemoryRuntimeResolver(host(entries), { loadConfig: async () => value => ({ ...value }) });
  const resolve = createNativeConnectionResolver(resolveRuntime, tmpdir());
  const active = await resolve();
  assert.equal(active.owner, 'fixture');
  assert.equal(active.current(), true);
  assert.ok(active.writer);
  assert.equal((await resolve()).owner, 'fixture');
  assert.equal(calls, 1);
  config.apiKey = 'changed-key';
  assert.equal(active.current(), false);
  config.enabled = false;
  assert.deepEqual(await resolve(), { reason: 'draft_connection_unavailable' });
  entries.length = 0;
  assert.equal(active.current(), false);
  assert.deepEqual(await resolve(), { reason: 'draft_connection_unavailable' });
});
