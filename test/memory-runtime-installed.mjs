import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createMemoryRuntimeResolver } from '../src/memory-runtime.js';
import { createNativeConnectionResolver } from '../src/native-identity.js';
import { createGovernance } from '../src/governance.js';
import { startWriterFixture } from './release-ov-fixture.mjs';
import { baseline, reviewed, sha256, uri } from './release-gate.mjs';
import { buildReplacementDiff } from '../src/review.js';
import { mountEvolution } from '../src/evolution.js';
import { readFile } from 'node:fs/promises';

const [pluginDir] = process.argv.slice(2);
assert.ok(pluginDir, 'usage: node test/memory-runtime-installed.mjs <installed-memory-plugin-directory>');
const directory = await mkdtemp(join(tmpdir(), 'skill-memory-installed-'));
const server = await startWriterFixture({ failFirstReadback: false });
const originalEnv = { ...process.env };
const dispose = [];
try {
  // Keep both connection files and all derived registry/state paths isolated.
  for (const name of Object.keys(process.env)) if (name.startsWith('OPENVIKING_')) delete process.env[name];
  process.env.OPENVIKING_CLI_CONFIG_FILE = join(directory, 'ovcli.conf');
  process.env.OPENVIKING_CONFIG_FILE = join(directory, 'ov.conf');
  process.env.OPENVIKING_HOME = join(directory, 'ov-home');
  await writeFile(process.env.OPENVIKING_CLI_CONFIG_FILE, JSON.stringify({ url: server.config.baseUrl, api_key: server.config.apiKey,
    user: 'stale-owner', plugin: { dsh: { authMode: 'api_key' } } }));
  await writeFile(process.env.OPENVIKING_CONFIG_FILE, '{}');
  const workspace = join(directory, 'workspace');
  await mkdir(join(workspace, '.openviking'), { recursive: true });
  await writeFile(join(workspace, '.openviking', 'config.json'), JSON.stringify({ version: 1, peer: { id: 'fixture-project' } }));
  const entry = { options: { name: '@openviking/dsh-memory-plugin' }, disabled: false,
    ctx: { baseUrl: pathToFileURL(join(resolve(pluginDir), 'index.mjs')).href }, fiber: { state: 2, effectiveConfig: {} } };
  const ctx = { get: name => name === 'configEditor' ? { entries: () => [entry] } : undefined };
  const resolveRuntime = createMemoryRuntimeResolver(ctx);
  const runtime = await resolveRuntime(workspace);
  assert.ok(runtime, 'installed configuration module must resolve via the entry module anchor');
  assert.equal(runtime.config.baseUrl, server.config.baseUrl);
  assert.equal(runtime.config.apiKey, server.config.apiKey);
  assert.equal(runtime.config.user, 'stale-owner');
  const resolveConnection = createNativeConnectionResolver(resolveRuntime, directory);
  const active = await resolveConnection();
  assert.equal(active.owner, 'fixture');
  assert.equal(active.current(), true);
  const governance = await createGovernance({ directory, owner: null, resolveConnection, settings: { mode: 'auto' } });
  const display = { action: 'patch', uri, baseSha256: sha256(baseline),
    reason: 'Verified installed configuration bridge.', diff: buildReplacementDiff(baseline, uri,
      { before: ['Run smoke.'], after: ['Run smoke and check exit status.'] }),
    evidence: { sessionId: 'fixture-session', sequences: [1, 2] } };
  const proposal = { ...display, proposalId: sha256(JSON.stringify(display)) };
  const outcome = await governance.submit(proposal, { signal: new AbortController().signal });
  assert.equal(outcome.status, 'applied', JSON.stringify(outcome));
  assert.equal(server.liveBody(), reviewed);
  assert.deepEqual(server.writes, ['upload', 'replace']);
  const rollback = await governance.vote('rollback', proposal.proposalId, new AbortController().signal);
  assert.equal(rollback.status, 'rolled_back', JSON.stringify(rollback));
  assert.equal(server.liveBody(), baseline);
  assert.deepEqual(server.errors, []);
  // Exercise the real dashboard and turn-end workflow scope, not just helpers.
  const handlers = new Map();
  let route;
  const agents = new Map();
  const fullCtx = { get: name => name === 'agents' ? { get: id => agents.get(id) } : ctx.get(name),
    on(name, fn) { handlers.set(name, fn); }, effect(fn) { dispose.push(fn()); },
    sessionProjections: { async register(projection) {
      return { stateOf: session => session.events.reduce(projection.apply, projection.init({}, 0)) };
    } },
    inject(deps, mount) { if (deps.includes('connection')) mount({ connection: { fetch: { register(value) { route = value; } } } }); },
  };
  await mountEvolution(fullCtx, { directory: join(directory, 'mounted'), owner: null, settings: { mode: 'approval' } }, { stateOf: () => ({ evidence: [] }) });
  const ledger = join(directory, 'mounted', 'governance.json');
  for (const id of ['first', 'second']) {
    const session = { id, header: { cwd: workspace }, events: [
      { seq: 0, type: 'user/message', time: Date.now(), data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Check fixture output' }] } },
      { seq: 1, type: 'user/message', time: Date.now(), data: { source: { kind: 'plugin', plugin: 'openviking-memory', form: 'recall' } } },
      { seq: 2, type: 'turn/end', time: Date.now(), data: {} },
    ] };
    agents.set(id, { session });
    handlers.get('session/event')(session, session.events[2]);
    const deadline = Date.now() + 3000;
    while (true) {
      const state = await readFile(ledger, 'utf8').then(JSON.parse).catch(() => ({}));
      if (state.workflowAttempts?.some(item => item.sessionIds.includes(id))) break;
      assert.ok(Date.now() < deadline, 'turn-end workflow must be persisted');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  const workflows = JSON.parse(await readFile(ledger, 'utf8')).workflowAttempts;
  assert.equal(workflows.length, 2);
  assert.equal(workflows[0].scope, workflows[1].scope, 'same verified project must aggregate across sessions');
  assert.doesNotMatch(workflows[0].scope, /^session:/);
  const dashboard = await (await route.fetch(new Request(`http://127.0.0.1${route.path}?sessionId=first`))).json();
  assert.equal(dashboard.data.memory.connection, 'verified');
  assert.equal(dashboard.data.memory.state, 'observed');
  assert.equal(dashboard.data.settings.effectiveMode, 'approval');
  assert.equal(dashboard.data.capabilities.approve, true);
  assert.doesNotMatch(JSON.stringify(dashboard), /isolated-fixture-key/);
  entry.disabled = true;
  assert.equal(active.current(), false);
  assert.deepEqual(await resolveConnection(), { reason: 'draft_connection_unavailable' });
  console.log(JSON.stringify({ installedConfig: 'passed', effectiveOwner: 'fixture', automaticWrite: outcome.status,
    rollback: rollback.status, writes: server.writes, disabledInvalidation: true }));
} finally {
  for (const fn of dispose) fn?.();
  for (const name of Object.keys(process.env)) if (!Object.hasOwn(originalEnv, name)) delete process.env[name];
  Object.assign(process.env, originalEnv);
  server.close();
  await rm(directory, { recursive: true, force: true });
}
