import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apply } from '../index.js';
import { baseline, seedReview, uri } from './release-gate.mjs';
import { execFileSync } from 'node:child_process';

test('projection modules select Zod v4 even when a host caches the bare zod namespace', () => {
  const script = `
    import { registerHooks } from 'node:module';
    const hooks = registerHooks({ resolve(name, context, next) {
      if (name === 'zod') return { url: 'data:text/javascript,export const z = {}', shortCircuit: true };
      return next(name, context);
    } });
    await import('./src/evidence.js');
    await import('./src/memory-link.js');
    await import('./src/evolution.js');
    hooks.deregister();
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: new URL('../', import.meta.url), stdio: 'pipe' });
});

test('all versioned DSH projections restore existing checkpoints and reject malformed rows', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'skill-projections-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const units = new Map();
  await apply({
    get() {}, inject() {}, on() {}, effect(start) { t.after(start()); },
    commands: { register() {} },
    sessionProjections: { async register(unit) { units.set(unit.key.split('/')[1], unit); return {}; } },
  }, { evolution: { directory, owner: 'fixture' } });
  const events = [];
  const append = (type, data, sourceEventSeqs) => {
    const event = { type, data, seq: events.length, time: 1000 + events.length };
    if (sourceEventSeqs) event.sourceEventSeqs = sourceEventSeqs;
    events.push(event);
    return event;
  };
  append('turn/start', { turn: 1 });
  seedReview(append, baseline, 'Verify smoke.');
  const experience = 'viking://user/fixture/memories/experiences/test.md';
  append('tool/call', { name: 'mcp__openviking__read', callId: 'exp', arguments: JSON.stringify({ uri: experience }) });
  append('tool/result', { message: { source: { kind: 'tool', callId: 'exp' }, isError: false,
    content: [{ type: 'text', text: 'Verified.' }] } });
  append('tool/call', { name: 'mcp__openviking__list', callId: 'pending', arguments: '{"uri":"viking://~/memories/experiences"}' });
  append('user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `技能纠正 ${uri}` }] });
  append('command/run', { name: 'skill-refine', commandId: 'review' });
  append('command/done', { kind: 'success', commandId: 'review', text: JSON.stringify({ proposalId: 'a'.repeat(64) }) });
  append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  for (const [key, version, field] of [['evidence', 2, 'evidence'], ['memory-link', 1, 'experiences'], ['automatic-evidence', 2, 'events']]) {
    const unit = units.get(key);
    assert.equal(unit.stateVersion, version);
    assert.ok(unit.stateSchema, `${unit.key} requires a stateSchema`);
    const initial = unit.init({}, 1);
    assert.deepEqual(unit.stateSchema.parse(initial), initial);
    const state = events.reduce(unit.apply, initial);
    assert.ok(state[field].length);
    assert.deepEqual(unit.stateSchema.parse(JSON.parse(JSON.stringify(state))), state);
    assert.equal(unit.stateSchema.safeParse({ ...state, [field]: [{}] }).success, false);
    assert.equal(unit.stateSchema.safeParse({ ...state, inheritedEventCount: -1 }).success, false);
  }
});
