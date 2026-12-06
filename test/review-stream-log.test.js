import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { applyCreateDiff, applySkillDiff } from '../src/review.js';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { mountEvolution } from '../src/evolution.js';
import { parseReviewerOutput } from '../src/automatic-review.js';
import { createReviewStreamLog } from '../src/review-stream-log.js';
import { createGovernance } from '../src/governance.js';
import { createOpenVikingAdapter } from '../src/ov-adapter.js';

async function fixture(t, chunks, { evidence = [], onRequest, settings = {}, events: eventFixture, agents = [], sessionEvents,
  sessionRoute = { provider: 'session-provider', model: 'session-model' },
  expectedRoute = { provider: 'fixture-provider', model: 'fixture-model' }, writer, captureReviewReplay } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'skill-review-log-'));
  const logDirectory = join(directory, 'review-stream');
  const hooks = {};
  const dispose = [];
  t.after(async () => {
    for (const fn of dispose) fn();
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  const events = eventFixture ?? [{ type: 'user/message', seq: 1, data: {} }, { type: 'turn/end', seq: 2, data: {} }];
  const agent = { session: { id: 'fixture' }, model: { current: () => sessionRoute } };
  const llm = { async *stream(options) {
    assert.equal(options.purpose, 'automatic-review');
    assert.equal(options.provider, expectedRoute.provider);
    assert.equal(options.model, expectedRoute.model);
    onRequest?.(JSON.parse(options.messages[0].content[0].text), options);
    yield* (typeof chunks === 'function' ? chunks(options) : chunks);
  } };
  const ctx = {
    on(name, callback) { hooks[name] = callback; }, inject() {}, effect(fn) { dispose.push(fn()); },
    get(name) {
      if (name === 'llm') return llm;
      if (name === 'agents') return { list: () => agents };
    },
    sessionProjections: { async register(p) {
      return { stateOf: session => {
        if (!p.key.endsWith('/automatic-evidence')) return {};
        if (!sessionEvents) return { events };
        return sessionEvents[session.id].reduce(p.apply, p.init(session.header, session.inheritedEventCount ?? 0));
      } };
    } },
  };
  const mount = () => mountEvolution(ctx, { directory, owner: 'fixture', writer, captureReviewReplay, settings: {
    mode: 'approval', provider: 'fixture-provider', model: 'fixture-model', ...settings,
  } }, { stateOf: () => ({ evidence }) });
  return { directory, logDirectory, agent, mount, hooks, events };
}

const verdict = JSON.stringify({ decision: 'no_change', reason: 'PRIVATE_ANSWER', evidence: [{ seq: 1, kind: 'user/message' }] });
const mixed = [{ type: 'reasoning-delta', text: 'PRIVATE_REASONING' }, { type: 'text-delta', text: verdict }, { type: 'finish', reason: { kind: 'stop' } }];

async function readTrace(directory) {
  const [file] = await readdir(directory);
  const raw = await readFile(join(directory, file), 'utf8');
  assert.doesNotMatch(raw, /PRIVATE_/);
  return JSON.parse(raw);
}

test('turn completion records default-on workflow evidence without extra remote calls', async t => {
  const events = [
    { type: 'user/message', seq: 1, data: { text: 'verify plugin installation' }, text: 'verify plugin installation' },
    { type: 'tool/call', seq: 2, data: { name: 'shell', arguments: '{}' } },
    { type: 'tool/result', seq: 3, data: { name: 'shell', message: { isError: false, text: 'version ok' } } },
    { type: 'user/message', seq: 4, data: { source: { kind: 'user' }, text: '验收通过' } },
    { type: 'turn/end', seq: 5, data: { reason: { kind: 'completed' } } },
  ];
  const f = await fixture(t, mixed, { events });
  await f.mount();
  f.hooks['session/event'](f.agent.session, events.at(-1));
  await new Promise(resolve => setTimeout(resolve, 100));
  const state = JSON.parse(await readFile(join(f.directory, 'governance.json'), 'utf8'));
  assert.equal(state.workflowAttempts.length, 1);
  assert.equal(state.workflowAttempts[0].status, 'completed');
  assert.match(state.workflowAttempts[0].workflowId, /^workflow:/);
  assert.deepEqual(state.workflowAttempts[0].representative.toolSequence, ['shell']);
});

test('fork and replay share an attempt without counting inherited acceptance', async t => {
  const start = { type: 'user/message', seq: 0, time: 100, data: { source: { kind: 'user' }, text: 'Verify the installation report' } };
  const accept = seq => ({ type: 'user/message', seq, data: { source: { kind: 'user' }, text: 'Acceptance passed' } });
  const call = seq => ({ type: 'tool/call', seq, data: { name: 'shell' } });
  const end = seq => ({ type: 'turn/end', seq, data: { reason: { kind: 'completed' } } });
  const parent = [start, call(1), accept(2), end(3)];
  const child = [...structuredClone(parent), { type: 'session/end-seed', seq: 4, data: { inherited: true } }, end(5)];
  const independent = [{ ...start, time: 101 }, call(1), accept(2), end(3)];
  const f = await fixture(t, mixed, { sessionEvents: { parent, child, independent } });
  await f.mount();
  const publish = async (id, events, predicate, inheritedEventCount = 0) => {
    f.hooks['session/event']({ id, inheritedEventCount }, events.at(-1));
    const deadline = Date.now() + 3000;
    do {
      const data = await readFile(join(f.directory, 'governance.json'), 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      const attempts = data && JSON.parse(data).workflowAttempts;
      if (attempts && predicate(attempts)) return attempts;
      await new Promise(resolve => setTimeout(resolve, 10));
    } while (Date.now() < deadline);
    assert.fail(`workflow ledger did not converge for ${id}`);
  };
  const [unaccepted] = await publish('child', child, rows => rows.length === 1, 4);
  assert.equal(unaccepted.status, 'unknown');
  assert(!unaccepted.eventRefs.some(ref => ref.seq < 4));
  const [accepted] = await publish('parent', parent, rows => rows[0]?.status === 'completed');
  assert.equal(accepted.attemptId, unaccepted.attemptId);
  child.push(call(6), accept(7), end(8));
  const merged = await publish('child', child, rows => rows[0]?.outcomeEvidence[0]?.sessionId === 'child', 4);
  assert.equal(merged.length, 1);
  assert.deepEqual(new Set(merged[0].sessionIds), new Set(['parent', 'child']));
  const rows = await publish('independent', independent, values => values.length === 2);
  assert.notEqual(rows[0].attemptId, rows[1].attemptId);
  assert.equal(rows[0].workflowId, rows[1].workflowId);
});

test('automatic review logs mixed stream metadata and accepts the valid answer', async t => {
  const f = await fixture(t, mixed);
  const { run } = await f.mount();
  assert.deepEqual(await run(f.agent, 'automatic'), { status: 'no_change' });
  const trace = await readTrace(f.logDirectory);
  assert.equal(trace.status, 'no_change');
  assert.equal(trace.source, 'automatic');
  assert.deepEqual(trace.counts, { 'reasoning-delta': 1, 'text-delta': 1, finish: 1 });
  assert.deepEqual(trace.events.map(event => event.type), mixed.map(chunk => chunk.type));
  assert.equal(trace.events[1].bytes, Buffer.byteLength(verdict));
  assert.equal(trace.finish, 'stop');
  const ledger = JSON.parse(await readFile(join(f.directory, 'governance.json'), 'utf8')).runs[0];
  assert.equal(ledger.traceId, trace.traceId);
  assert.equal(ledger.evidenceBytes, trace.evidenceBytes);
  assert((await readdir(f.logDirectory)).includes(`review-${ledger.traceId}.json`));
});

test('review prompt gives no copyable example of an out-of-packet event ID', async t => {
  const seq = 101;
  let request;
  const events = [{ type: 'user/message', seq, data: {} }];
  const f = await fixture(t, [{ type: 'text-delta', text: verdict.replace('"seq":1', `"seq":${seq}`) }], {
    events, onRequest: (packet, { system }) => { request = { packet, system }; },
  });
  assert.deepEqual(await (await f.mount()).run(f.agent, 'automatic'), { status: 'no_change' });
  assert.deepEqual(request.packet.events.map(event => event.seq), [seq]);
  assert.doesNotMatch(request.system, /"seq"\s*:\s*\d+/);
});

test('a single JSON fence in the final text is accepted after reasoning deltas', async t => {
  const f = await fixture(t, [mixed[0], { type: 'text-delta', text: '```json\r\n' }, mixed[1],
    { type: 'text-delta', text: '\r\n```\n' }, mixed[2]]);
  assert.deepEqual(await (await f.mount()).run(f.agent, 'automatic'), { status: 'no_change' });
});

test('automatic review accepts minimal and fenced verdicts with historical stream counts', async t => {
  for (const [reasoningCount, textCount, text] of [
    [764, 39, '```json\n' + verdict + '\n```'],
    [141, 27, '          no_change          '],
  ]) await t.test(`${reasoningCount} reasoning and ${textCount} text deltas`, async sub => {
    const chunks = [
      { type: 'block-start', index: 0 },
      ...Array.from({ length: reasoningCount }, () => ({ type: 'reasoning-delta', index: 0, text: 'PRIVATE_REASONING' })),
      { type: 'block-end', index: 0 }, { type: 'block-start', index: 1 },
      ...Array.from({ length: textCount }, (_, i) => ({ type: 'text-delta', index: 1,
        text: text.slice(Math.floor(i * text.length / textCount), Math.floor((i + 1) * text.length / textCount)) })),
      { type: 'block-end', index: 1 }, { type: 'usage' }, mixed[2],
    ];
    const f = await fixture(sub, chunks);
    assert.deepEqual(await (await f.mount()).run(f.agent, 'automatic'), { status: 'no_change' });
    const trace = await readTrace(f.logDirectory);
    assert.equal(trace.counts['reasoning-delta'], reasoningCount);
    assert.equal(trace.counts['text-delta'], textCount);
    assert.equal(trace.textBytes, Buffer.byteLength(text));
    assert.equal(trace.finish, 'stop');
  });
});

test('an incomplete JSON answer can recover on the third correction without opening a second review', async t => {
  const inputs = [];
  let calls = 0;
  const partial = '{"decision":"no_change';
  const f = await fixture(t, () => [{ type: 'text-delta', text: ++calls === 4 ? verdict : partial }, mixed[2]], {
    onRequest: input => inputs.push(input),
  });
  assert.deepEqual(await (await f.mount()).run(f.agent, 'automatic'), { status: 'no_change' });
  assert.equal(calls, 4);
  assert.deepEqual(inputs.slice(1).map(({ repair_mode, original_decision, validation_feedback }) => [repair_mode, original_decision,
    validation_feedback[0].path, validation_feedback[0].code]), Array.from({ length: 3 }, () => ['regenerate', partial, '', 'reviewer_output_not_json']));
  const trace = await readTrace(f.logDirectory);
  assert.deepEqual(trace.validationAttempts.map(row => [row.attempt, row.errorCode, row.finish]),
    [1, 2, 3, 4].map(attempt => [attempt, attempt === 4 ? undefined : 'reviewer_output_not_json', 'stop']));
  const { runs } = JSON.parse(await readFile(join(f.directory, 'governance.json'), 'utf8'));
  assert.equal(runs.length, 1);
  assert.equal(runs[0].failureCount, undefined);
});

test('a correction keeps the draft intact, rejects edits outside the listed fields and accepts an equivalent whole result', async t => {
  const draft = { decision: 'approve', reason: 'Preserve this valid field', evidence: [99], proposal: { action: 'patch', uri, baseSha256,
    reason: 'Grounded change', replacement: { before: ['Old instruction.'], after: ['New instruction.'] } } };
  const inputs = [];
  const replies = [draft, { ...draft, evidence: [1], reason: 'Unrelated change' }, { ...draft, evidence: [1] }];
  const f = await fixture(t, () => [{ type: 'text', text: JSON.stringify(replies.shift()) }, mixed[2]], {
    evidence: [{ type: 'tool/result', seq: 0, uri, body: base, requestedUris: [uri] }], onRequest: input => inputs.push(input),
  });
  const result = await (await f.mount()).run(f.agent, 'manual');
  assert.equal(result.status, 'shadow', JSON.stringify(result));
  assert.deepEqual(inputs[1].original_decision, draft);
  assert.deepEqual(inputs[1].allowed_paths, ['/evidence/0']);
  assert.deepEqual(inputs[1].validation_feedback[0], { path: '/evidence/0', code: 'reviewer_evidence_uncommitted',
    actual: '99', expected: 'A sequence number from events, and its exact type if kind is supplied.',
    correction: 'Copy a relevant seq from events; do not invent a reference.' });
  assert.deepEqual(inputs[2].original_decision, draft);
  assert(inputs[2].validation_feedback.some(item => item.path === '/reason'));
});

test('independent schema violations share a single correction request', async t => {
  const draft = { decision: 'approve', evidence: ['1'], proposal: { action: 'patch', uri, baseSha256,
    replacement: { before: ['Old instruction.'], after: ['New instruction.'] } } };
  const inputs = [];
  const replies = [draft, { patches: [{ path: '/evidence/0', value: 1 }, { path: '/proposal/reason', value: 'Grounded change' }] }];
  const f = await fixture(t, () => [{ type: 'text', text: JSON.stringify(replies.shift()) }, mixed[2]], {
    evidence: [{ type: 'tool/result', seq: 0, uri, body: base, requestedUris: [uri] }], onRequest: input => inputs.push(input),
  });
  assert.equal((await (await f.mount()).run(f.agent, 'manual')).status, 'shadow');
  assert.deepEqual(inputs[1].allowed_paths, ['/evidence/0', '/proposal/reason']);
  assert.deepEqual(inputs[1].validation_feedback.map(issue => issue.code), ['reviewer_evidence_invalid', 'reviewer_operation_incomplete']);
  assert.equal(inputs.length, 2);
});

test('newline-delimited replacement text can be split into separate lines in one correction', async t => {
  const after = ['Old instruction.', 'New instruction.'];
  const draft = { decision: 'approve', evidence: [1], proposal: { action: 'patch', uri, baseSha256,
    reason: 'Grounded change', replacement: { before: [after[0]], after: [after.join('\n')] } } };
  const inputs = [];
  const replies = [draft, { patches: [{ path: '/proposal/replacement/after', value: after }] }];
  const f = await fixture(t, () => [{ type: 'text', text: JSON.stringify(replies.shift()) }, mixed[2]], {
    evidence: [{ type: 'tool/result', seq: 0, uri, body: base, requestedUris: [uri] }], onRequest: input => inputs.push(input),
  });
  assert.equal((await (await f.mount()).run(f.agent, 'manual')).status, 'shadow');
  assert.deepEqual(inputs[1].allowed_paths, ['/proposal/replacement/after']);
  assert.match(inputs[1].validation_feedback[0].correction, /split/i);
  assert.match((await getShadow(f)).diff, /\+Old instruction\.\r\n\+New instruction\./);
});

test('extra fields are carried to the model for an explicit rewrite before local patches may be used', async t => {
  const draft = { decision: 'no_change', explanation: 'PRIVATE_ANSWER' };
  const inputs = [];
  const replies = [draft, { decision: 'no_change', reason: [] }, { patches: [{ path: '/reason', value: draft.explanation }] }];
  const f = await fixture(t, () => [{ type: 'text', text: JSON.stringify(replies.shift()) }, mixed[2]], { onRequest: input => inputs.push(input) });
  assert.deepEqual(await (await f.mount()).run(f.agent, 'automatic'), { status: 'no_change' });
  assert.equal(inputs[1].repair_mode, 'rewrite');
  assert.deepEqual(inputs[1].original_decision, draft);
  assert.equal(inputs[1].validation_feedback[0].path, '/explanation');
  assert.match(inputs[1].validation_feedback[0].correction, /map/i);
  assert.equal(inputs[2].repair_mode, 'fields');
  assert.deepEqual(inputs[2].allowed_paths, ['/reason']);
  await readTrace(f.logDirectory);
});

test('a stream failure during correction stays a transport failure without further validation calls', async t => {
  let calls = 0;
  const f = await fixture(t, () => ++calls === 1 ? [{ type: 'text-delta', text: '{' }, mixed[2]] :
    [{ type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMITED' } } }]);
  assert.deepEqual(await (await f.mount()).run(f.agent, 'manual'), {
    status: 'failed', reason: 'RATE_LIMITED', errorCode: 'RATE_LIMITED', stage: 'stream',
  });
  assert.equal(calls, 2);
});

test('invalid output logs a stable error code and bounds the event sample', async t => {
  const f = await fixture(t, Array.from({ length: 300 }, () => ({ type: 'text-delta', text: 'PRIVATE_ANSWER' })));
  const { run } = await f.mount();
  assert.deepEqual(await run(f.agent, 'automatic'), { status: 'failed', reason: 'reviewer_output_not_json', errorCode: 'reviewer_output_not_json', stage: 'validate' });
  const trace = await readTrace(f.logDirectory);
  const ledger = JSON.parse(await readFile(join(f.directory, 'governance.json'), 'utf8')).runs[0];
  assert.equal(ledger.errorCode, trace.errorCode);
  assert.equal(ledger.stage, trace.stage);
  assert.equal(trace.errorCode, 'reviewer_output_not_json');
  assert.equal(trace.stage, 'validate');
  assert.equal(trace.counts['text-delta'], 300);
  assert.equal(trace.events.length, 128);
  assert.equal(trace.omittedEvents, 172);
});

test('repeated workflow holds before model or writes when catalog lookup fails', async t => {
  let searches = 0;
  const writer = { adapter: { async searchWorkflow(query, options) {
    searches++;
    assert.match(query, /installation/);
    assert.equal(options.limit, 8);
    throw new Error('fixture catalog unavailable');
  } } };
  const events = [
    { type: 'user/message', seq: 1, data: { text: 'verify plugin installation report' } },
    { type: 'tool/call', seq: 2, data: { name: 'shell' } },
    { type: 'user/message', seq: 3, data: { text: '验收通过' } },
  ];
  const f = await fixture(t, mixed, { events, writer, settings: { mode: 'auto' },
    onRequest: () => assert.fail('incomplete catalog must stop the workflow before model evaluation') });
  const { extractWorkflowEvidence } = await import('../src/workflow-evidence.js');
  const state = await createGovernance({ directory: f.directory, owner: 'fixture', writer });
  for (const sessionId of ['prior-a', 'prior-b']) {
    await state.recordWorkflowAttempt(extractWorkflowEvidence(events, { sessionId }));
  }
  const { run } = await f.mount();
  assert.deepEqual(await run(f.agent, 'automatic'), { status: 'needs_review', reason: 'workflow_catalog_unverified' });
  assert.equal(searches, 1);
});

const uri = 'viking://user/fixture/skills/demo/SKILL.md';
const base = '---\r\nname: demo\r\ndescription: Demo\r\n---\r\n\r\nOld instruction.\r\nUnchanged.\r\n';
const baseSha256 = createHash('sha256').update(base).digest('hex');
const answer = proposal => [{ type: 'text-delta', text: JSON.stringify({ decision: 'approve', reason: 'Grounded change',
  evidence: [{ seq: 1, kind: 'user/message' }], proposal }) }, { type: 'finish', reason: { kind: 'stop' } }];

test('catalog coverage routes default-on review through no-change, patch, create and hold', async t => {
  for (const name of ['complete', 'variant', 'distinct', 'uncertain', 'corrected quote']) await t.test(name, async sub => {
    const repairQuote = name === 'corrected quote';
    const relation = repairQuote ? 'complete' : name;
    const { extractWorkflowEvidence } = await import('../src/workflow-evidence.js');
    const events = [
      { type: 'user/message', seq: 1, data: { text: 'verify plugin installation report' } },
      { type: 'tool/call', seq: 2, data: { name: 'shell' } },
      { type: 'user/message', seq: 3, data: { text: '验收通过' } },
    ];
    const created = 'viking://user/fixture/skills/new-method/SKILL.md';
    const record = { body: base, files: { 'references/steps.txt': Buffer.from('Existing verification step.\n').toString('base64') },
      metadata: { directories: ['references'], source: null } };
    const live = new Map([[uri, record]]);
    const writes = [];
    const writer = { adapter: {
      mode: 'isolated-single-writer',
      async searchWorkflow() { return { complete: true, candidates: [{ uri, ...record }] }; },
      async read(target) { return live.get(target) ?? null; },
      async replace(target, next) { writes.push(['patch', target]); live.set(target, next); },
      async create(target, next) { writes.push(['create', target]); live.set(target, next); },
      async remove(target) { live.delete(target); },
      async verifyIndex() { return true; },
    } };
    const proposal = relation === 'variant' ? { action: 'patch', uri, baseSha256, reason: 'Verified variant',
      replacement: { before: ['Old instruction.'], after: ['Old instruction.', 'Recheck the version.'] } }
      : { action: 'create', uri: created, baseSha256: null, reason: 'Distinct workflow',
        description: 'A verified method', body: 'Verify installation and save the report.' };
    const reply = { decision: relation === 'complete' ? 'no_change' : 'approve', reason: 'Grounded change',
      evidence: [{ seq: 1, kind: 'user/message' }], ...(relation !== 'complete' && { proposal }),
      coverage: [{ uri, relation, quote: relation === 'uncertain' ? '' : 'Existing verification step.' }] };
    let calls = 0;
    if (repairQuote) reply.coverage[0].quote = 'Invented quote.';
    const f = await fixture(sub, () => [{ type: 'text-delta', text: JSON.stringify(++calls === 1 || !repairQuote ? reply :
      { patches: [{ path: '/coverage/0/quote', value: 'Existing verification step.' }] }) }], { events, writer, settings: { mode: 'auto' },
      onRequest: value => {
        assert.equal(value.workflow.catalogSize, 1);
        assert.equal(value.bases[0].support[0].excerpt, 'Existing verification step.\n');
        if (value.repair_mode) {
          assert.deepEqual(value.allowed_paths, ['/coverage/0/quote']);
          assert.equal(value.validation_feedback[0].actual, '"Invented quote."');
        }
      } });
    const state = await createGovernance({ directory: f.directory, owner: 'fixture', writer,
      settings: { provider: 'fixture-provider', model: 'fixture-model' } });
    for (const sessionId of ['prior-a', 'prior-b']) await state.recordWorkflowAttempt(extractWorkflowEvidence(events, { sessionId }));
    const { run } = await f.mount();
    const outcome = await run(f.agent, 'automatic');
    assert.equal(outcome.status, { complete: 'no_change', variant: 'applied', distinct: 'applied', uncertain: 'needs_review' }[relation], JSON.stringify(outcome));
    assert.deepEqual(writes, { complete: [], variant: [['patch', uri]], distinct: [['create', created]], uncertain: [] }[relation]);
    if (relation === 'variant') assert.deepEqual(live.get(uri).files, record.files);
  });
});

async function getShadow(f) {
  return JSON.parse(await readFile(join(f.directory, 'governance.json'), 'utf8')).shadows[0];
}

test('a pre-write conflict leaves the same evidence reviewable after remount', async t => {
  const proposal = { action: 'create', uri, baseSha256: null, reason: 'Reusable result',
    description: 'Demo', body: 'Verify the result.' };
  let reviews = 0;
  const writer = { adapter: {
    mode: 'isolated-single-writer',
    async read() { return { body: base, files: {}, metadata: { directories: [] } }; },
    async replace() { assert.fail('unexpected replacement'); },
    async create() { assert.fail('unexpected creation'); },
    async remove() { assert.fail('unexpected removal'); },
    async verifyIndex() { return true; },
  } };
  const f = await fixture(t, () => ++reviews === 1 ? answer(proposal) : mixed, { writer, settings: { mode: 'auto' } });
  assert.equal((await (await f.mount()).run(f.agent, 'automatic')).status, 'conflict');
  assert.deepEqual(await (await f.mount()).run(f.agent, 'manual'), { status: 'no_change' });
  assert.equal(reviews, 2);
});

test('snapshot reads stored Markdown and holds privacy-backed updates without writing', async t => {
  const ref = '{{ov_privacy:fixture:viking://~/privacy/credential/example#/values/token}}';
  const stored = base.replace('Unchanged.', `Unchanged. ${ref}`);
  const projected = stored.replace(ref, 'PRIVATE_FIXTURE_VALUE');
  const sha = value => createHash('sha256').update(value).digest('hex');
  const requests = [];
  let fileBytes = Buffer.from(stored);
  let invalidDownload = false;
  let invalidManifest = false;
  let includeProjection = true;
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    requests.push([req.method, url]);
    if (req.method === 'GET' && url.pathname === '/api/v1/skills/demo') {
      return res.end(JSON.stringify({ status: 'ok', result: {
        root_uri: uri.slice(0, -'/SKILL.md'.length), description: 'Demo',
        ...(includeProjection && { content: projected, content_sha256: sha(projected) }),
        files: [{ path: 'SKILL.md', uri, is_dir: false, size: fileBytes.length,
          sha256: sha(invalidManifest ? projected : fileBytes) }],
      } }));
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/content/download') {
      return res.end(invalidDownload ? stored.replace('Unchanged.', 'Substituted') : fileBytes);
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/skills/find') {
      return res.end(JSON.stringify({ status: 'ok', result: { skills: [{ uri, description: 'Demo' }] } }));
    }
    res.writeHead(500).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const adapter = createOpenVikingAdapter({ origin: `http://127.0.0.1:${server.address().port}`,
    managedUri: uri, mode: 'native-verified-readback' });
  const f = await fixture(t, answer({ action: 'patch', uri, baseSha256: sha(projected), reason: 'Grounded change',
    replacement: { before: ['Old instruction.'], after: ['New instruction.'] } }), {
    writer: { adapter }, settings: { mode: 'auto' },
    evidence: [{ type: 'tool/result', seq: 0, uri, body: projected, requestedUris: [uri] }],
  });
  const result = await (await f.mount()).run(f.agent, 'automatic');
  assert.equal(result.status, 'needs_review', JSON.stringify(result));
  assert.equal(result.reason, 'ov_skill_privacy_references');
  const localFiles = await readdir(f.directory);
  assert(!localFiles.includes('approvals.json') && !localFiles.includes('native'));
  const ledger = await readFile(join(f.directory, 'governance.json'), 'utf8');
  assert.doesNotMatch(ledger, /PRIVATE_FIXTURE_VALUE/);
  assert.equal(JSON.parse(ledger).runs[0].reason, result.reason);
  assert.equal((await readTrace(f.logDirectory)).status, 'needs_review');
  assert(requests.every(([method]) => method === 'GET'));

  includeProjection = false;
  const snapshot = await adapter.read(uri);
  assert.equal(snapshot.body, stored);
  assert.equal(await adapter.verifyIndex(uri, snapshot), true);
  assert.equal(await adapter.verifyIndex(uri, { ...snapshot, body: projected }), false);
  const details = requests.filter(([, url]) => url.pathname === '/api/v1/skills/demo');
  assert(details.every(([, url]) => url.searchParams.get('include_content') === 'false' &&
    url.searchParams.get('include_integrity') === 'true'));
  invalidDownload = true;
  await assert.rejects(adapter.read(uri), /Skill changed during the snapshot/);
  invalidDownload = false;
  invalidManifest = true;
  await assert.rejects(adapter.read(uri), /Skill changed during the snapshot/);
  invalidManifest = false;
  fileBytes = Buffer.from([0xff]);
  await assert.rejects(adapter.read(uri), /Skill Markdown is not valid UTF-8/);
  await assert.rejects(adapter.preflight(uri, { body: base }, snapshot), /Skill privacy references are outside write scope/);
});

test('a rejected snapshot request records only its HTTP status and operation', async t => {
  const server = createServer((_req, res) => res.writeHead(400).end('PRIVATE_RESPONSE'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const adapter = createOpenVikingAdapter({ origin: `http://127.0.0.1:${server.address().port}`,
    managedUri: uri, mode: 'isolated-single-writer' });
  const f = await fixture(t, answer({ action: 'create', uri, baseSha256: null, reason: 'Reusable result',
    description: 'Demo', body: 'Verify the result.' }), { writer: { adapter }, settings: { mode: 'auto' } });
  const result = await (await f.mount()).run(f.agent, 'automatic');
  assert.equal(result.errorCode, 'ov_http_bad_request');
  assert.deepEqual(result.ovRequest, { status: 400, operation: 'skill_detail' });
  assert.deepEqual((await readTrace(f.logDirectory)).ovRequest, result.ovRequest);
  const ledger = await readFile(join(f.directory, 'governance.json'), 'utf8');
  assert.doesNotMatch(ledger, /PRIVATE_RESPONSE/);
  assert.deepEqual(JSON.parse(ledger).runs[0].ovRequest, result.ovRequest);
});

test('manual review quotes an older base and produces an exact patch without model hunk math', async t => {
  let request;
  const f = await fixture(t, answer({ action: 'patch', uri, baseSha256, reason: 'Use checked steps',
    replacement: { before: ['Old instruction.'], after: ['Check the result.', 'Record the outcome.'] } }), {
    evidence: [{ type: 'tool/result', seq: 0, uri, body: base, requestedUris: [uri] }], onRequest: value => { request = value; },
  });
  const { run } = await f.mount();
  assert.equal((await run(f.agent, 'manual')).status, 'shadow');
  assert.equal(request.events.some(event => event.seq === 0), false);
  assert(request.bases[0].bodyExcerpt.includes('Old instruction.'));
  assert(!request.bases[0].bodyExcerpt.includes('description: Demo'));
  const proposal = await getShadow(f);
  assert.equal(applySkillDiff(base, proposal.diff, uri), base.replace('Old instruction.', 'Check the result.\r\nRecord the outcome.'));
});

test('short approval evidence must still identify an actual learning event', async t => {
  const proposal = { action: 'patch', uri, baseSha256, reason: 'Use checked steps',
    replacement: { before: ['Old instruction.'], after: ['Check the result.'] } };
  const events = [{ type: 'user/message', seq: 1, data: {} }, { type: 'assistant/message', seq: 2, data: {} }];
  for (const [label, evidence, proposalOverride, expectedError] of [
    ['committed user event', [1], {}, undefined],
    ['absent event', [99], {}, 'reviewer_evidence_uncommitted'],
    ['wrong event kind', [{ seq: 1, kind: 'tool/result' }], {}, 'reviewer_evidence_uncommitted'],
    ['assistant event alone', [2], {}, 'reviewer_learning_evidence_required'],
    ['stale baseline', [1], { baseSha256: '0'.repeat(64) }, 'reviewer_stale_base'],
  ]) await t.test(label, async sub => {
    const text = JSON.stringify({ decision: 'approve', evidence, proposal: { ...proposal, ...proposalOverride } });
    const f = await fixture(sub, [{ type: 'text-delta', text: `\`\`\`json\n${text}\n\`\`\`` }], {
      events, evidence: [{ type: 'tool/result', seq: 0, uri, body: base, requestedUris: [uri] }],
    });
    const outcome = await (await f.mount()).run(f.agent, 'automatic');
    const shadow = await getShadow(f);
    if (expectedError) {
      assert.equal(outcome.stage, 'validate');
      assert.equal(outcome.errorCode, expectedError);
      assert.equal(shadow, undefined);
    } else {
      assert.equal(outcome.status, 'shadow');
      assert.deepEqual(shadow.evidence.sequences, [1]);
      assert.equal(applySkillDiff(base, shadow.diff, uri), base.replace('Old instruction.', 'Check the result.'));
    }
  });
});

test('structured replacement rejects a duplicate anchor without recording a draft', async t => {
  const repeated = base.replace('Unchanged.', 'Old instruction.');
  const repeatedHash = createHash('sha256').update(repeated).digest('hex');
  const f = await fixture(t, answer({ action: 'patch', uri, baseSha256: repeatedHash, reason: 'Ambiguous selection',
    replacement: { before: ['Old instruction.'], after: ['New instruction.'] } }), {
    evidence: [{ type: 'tool/result', seq: 0, uri, body: repeated, requestedUris: [uri] }],
  });
  const { run } = await f.mount();
  assert.deepEqual(await run(f.agent, 'manual'), { status: 'failed', reason: 'reviewer_replacement_not_unique', errorCode: 'reviewer_replacement_not_unique', stage: 'validate' });
  assert.equal(await getShadow(f), undefined);
});

test('newer incomplete read suppresses the older patch base and blocks its use', async t => {
  let request;
  const f = await fixture(t, answer({ action: 'patch', uri, baseSha256, reason: 'Stale source',
    replacement: { before: ['Old instruction.'], after: ['New instruction.'] } }), {
    evidence: [
      { type: 'tool/result', seq: 0, uri, body: base, requestedUris: [uri] },
      { type: 'tool/result', seq: 1, requestedUris: [uri] },
    ], onRequest: value => { request = value; },
  });
  const { run } = await f.mount();
  assert.deepEqual(await run(f.agent, 'manual'), { status: 'failed', reason: 'reviewer_stale_base', errorCode: 'reviewer_stale_base', stage: 'validate' });
  assert.deepEqual(request.bases, []);
  assert.equal(await getShadow(f), undefined);
});

test('manual review builds a canonical create diff from Markdown and a description', async t => {
  const f = await fixture(t, answer({ action: 'create', uri, baseSha256: null, reason: 'Reusable result',
    description: 'Check: results', body: '## Procedure\n\nVerify the result.' }));
  const { run } = await f.mount();
  assert.equal((await run(f.agent, 'manual')).status, 'shadow');
  assert.equal(applyCreateDiff((await getShadow(f)).diff, uri), '---\nname: demo\ndescription: "Check: results"\n---\n\n## Procedure\n\nVerify the result.\n');
});

test('failed validation throttles manual and automatic retries across restart without consuming evidence', async t => {
  let attempt = 0;
  const f = await fixture(t, () => ++attempt <= 4
    ? answer({ action: 'create', uri, reason: 'Reproduce', diff: 'old operation' }) : mixed, { settings: { cooldownMs: 0 } });
  const first = await f.mount();
  assert.deepEqual(await first.run(f.agent, 'automatic'), { status: 'failed', reason: 'reviewer_operation_extra_field', errorCode: 'reviewer_operation_extra_field', stage: 'validate' });
  assert.equal((await readTrace(f.logDirectory)).errorCode, 'reviewer_operation_extra_field');
  const remounted = await f.mount();
  assert.equal((await remounted.run(f.agent, 'manual')).status, 'cooldown');
  assert.equal((await remounted.run(f.agent, 'automatic')).status, 'cooldown');
  assert.equal(attempt, 4);
  const path = join(f.directory, 'governance.json');
  const stored = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(stored.runs.length, 1);
  const finishedAt = new Date(Date.now() - 6 * 60_000).toISOString();
  stored.runs[0].finishedAt = finishedAt;
  stored.durableRuns[0].finishedAt = finishedAt;
  await writeFile(path, JSON.stringify(stored));
  const afterCooldown = await f.mount();
  assert.deepEqual(await afterCooldown.run(f.agent, 'manual'), { status: 'no_change' });
  assert.deepEqual(await afterCooldown.run(f.agent, 'manual'), { status: 'deduped' });
});

async function waitForReviewRows(t, f, count) {
  const path = join(f.directory, 'governance.json');
  const deadline = performance.now() + 1500;
  do {
    t.mock.timers.tick(0);
    const { runs } = await readFile(path, 'utf8').then(JSON.parse, error => {
      if (error.code === 'ENOENT') return {};
      throw error;
    });
    if (runs?.length >= count) {
      const ready = await Promise.all(runs.slice(0, count).map(row =>
        readFile(join(f.logDirectory, `review-${row.traceId}.json`), 'utf8').then(() => true, error => {
          if (error.code === 'ENOENT') return false;
          throw error;
        })));
      if (ready.every(Boolean)) return runs;
    }
  } while (performance.now() < deadline);
  assert.fail(`expected ${count} persisted review runs`);
}

const streamFailure = [{ type: 'finish', reason: { kind: 'error' } }];

function triggerReview(f, seq = 2) {
  f.hooks['agent/created']({ agent: f.agent });
  f.hooks['session/event'](f.agent.session, { type: 'turn/end', seq, data: {} });
}

test('the automatic queue wakes after a transient stream failure without another turn', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  let calls = 0;
  const events = [{ type: 'user/message', seq: 1, text: 'Skill correction', data: {} }, { type: 'turn/end', seq: 2, data: {} }];
  const f = await fixture(t, () => ++calls === 1 ? streamFailure : mixed, {
    events, settings: { cooldownMs: 0, workflow: { enabled: false } },
  });
  await f.mount();
  triggerReview(f);
  assert.equal((await waitForReviewRows(t, f, 1))[0].errorCode, 'reviewer_stream_failed');
  t.mock.timers.tick(29_999);
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  const rows = await waitForReviewRows(t, f, 2);
  assert.deepEqual(rows.map(row => [row.status, row.seq]), [['failed', 2], ['no_change', 2]]);
});

test('the automatic queue retains a fresh turn that arrives during cooldown', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const f = await fixture(t, mixed, { settings: { cooldownMs: 90_000, workflow: { enabled: false } },
    events: [{ type: 'user/message', seq: 1, text: 'Skill correction' }, { type: 'turn/end', seq: 2 }] });
  await f.mount();
  triggerReview(f);
  await waitForReviewRows(t, f, 1);
  f.events.push({ type: 'user/message', seq: 3, text: 'Another correction' }, { type: 'turn/end', seq: 4 });
  triggerReview(f, 4);
  t.mock.timers.tick(89_999);
  const rows = JSON.parse(await readFile(join(f.directory, 'governance.json'), 'utf8')).runs;
  assert.equal(rows.length, 1);
  t.mock.timers.tick(1);
  assert.deepEqual((await waitForReviewRows(t, f, 2)).map(row => row.seq), [2, 4]);
});

test('a transient failure chain stops after two automatic retries even when error codes vary', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const codes = ['RATE_LIMITED', 'STREAM_CLOSED', undefined];
  let calls = 0;
  const f = await fixture(t, () => [{ type: 'finish', reason: { kind: 'error', failure: { code: codes[calls++] } } }], {
    settings: { cooldownMs: 0, workflow: { enabled: false } },
    events: [{ type: 'user/message', seq: 1, text: 'Skill correction' }, { type: 'turn/end', seq: 2 }],
  });
  await f.mount();
  triggerReview(f);
  await waitForReviewRows(t, f, 1);
  for (const count of [2, 3]) {
    t.mock.timers.tick(30_000);
    await waitForReviewRows(t, f, count);
  }
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(60_000);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(calls, 3);
});

test('automatic review leaves an unconfirmed write to the verification worker', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  let live = null;
  let writes = 0;
  let modelCalls = 0;
  let blockReadback = true;
  const writer = { adapter: {
    mode: 'isolated-single-writer',
    async read() {
      if (live && blockReadback) throw Error('OpenViking request failed (409)');
      return live;
    },
    async replace() { assert.fail('unexpected replacement'); },
    async create(_uri, value) { writes++; live = value; },
    async remove() { assert.fail('unexpected removal'); },
    async verifyIndex() { return true; },
  } };
  const f = await fixture(t, answer({ action: 'create', uri, baseSha256: null, reason: 'Verified reuse',
    description: 'Demo', body: 'Verify the result.' }), {
    events: [{ type: 'user/message', seq: 1, text: 'Skill correction' }, { type: 'turn/end', seq: 2 }],
    onRequest: () => { modelCalls++; }, writer, settings: { mode: 'auto', cooldownMs: 0, workflow: { enabled: false } },
  });
  await f.mount();
  triggerReview(f);
  assert.equal((await waitForReviewRows(t, f, 1))[0].status, 'write_unconfirmed');
  blockReadback = false;
  t.mock.timers.tick(60_000);
  const path = join(f.directory, 'versions', 'approvals.json');
  const deadline = performance.now() + 1500;
  let status;
  do {
    t.mock.timers.tick(0);
    ({ records: [{ status }] } = JSON.parse(await readFile(path, 'utf8')));
  } while (status !== 'applied' && performance.now() < deadline);
  assert.equal(status, 'applied');
  assert.equal(modelCalls, 1);
  assert.equal(writes, 1);
});

test('generic OpenViking failures share a retry budget across new evidence, clear and restart', async t => {
  const start = Date.now();
  const minute = 60_000;
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const server = createServer((_req, res) => res.writeHead(418).end());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const adapter = createOpenVikingAdapter({ origin: `http://127.0.0.1:${server.address().port}`,
    managedUri: uri, mode: 'isolated-single-writer' });
  const events = [{ type: 'user/message', seq: 1, data: {} }, { type: 'turn/end', seq: 2, data: {} }];
  let modelCalls = 0;
  const f = await fixture(t, answer({ action: 'create', uri, baseSha256: null, reason: 'Reusable result',
    description: 'Demo', body: 'Verify the result.' }), { writer: { adapter }, settings: { mode: 'auto' },
    events, onRequest: () => { modelCalls++; } });
  let { run } = await f.mount();
  const advanceEvidence = () => events.push({ type: 'turn/end', seq: events.at(-1).seq + 1, data: {} });
  for (let attempt = 0; attempt < 3; attempt++) {
    assert.equal((await run(f.agent, 'automatic')).errorCode, 'ov_request_failed');
    advanceEvidence();
    if (attempt === 0) assert.deepEqual(await run(f.agent, 'automatic'), {
      status: 'cooldown', retryAt: new Date(start + 15 * minute).toISOString(),
    });
    if (attempt < 2) t.mock.timers.tick(15 * minute);
  }
  const governance = await createGovernance({ directory: f.directory, owner: 'fixture' });
  assert.deepEqual(governance.durableHistory().map(row => [row.seq, row.failureCount]), [[4, 3], [3, 2], [2, 1]]);
  assert.equal((await governance.clearHistory({ confirm: true })).count, 3);
  ({ run } = await f.mount());
  assert.deepEqual(await run(f.agent, 'manual'), {
    status: 'retry_blocked', retryAt: new Date(start + 60 * minute).toISOString(),
  });
  assert.equal(modelCalls, 3);
  t.mock.timers.tick(30 * minute);
  assert.equal((await run(f.agent, 'automatic')).errorCode, 'ov_request_failed');
  assert.equal(modelCalls, 4);
});

test('review inherits the complete source session route when the override is empty or incomplete', async t => {
  const expectedRoute = { provider: 'session-provider', model: 'session-model' };
  for (const [settings, source] of [
    [{ provider: '', model: '' }, 'automatic'],
    [{ provider: 'override-provider', model: '' }, 'manual'],
    [{ provider: ' ', model: 'override-model' }, 'manual'],
  ]) {
    const f = await fixture(t, mixed, { settings, sessionRoute: expectedRoute, expectedRoute });
    const { run } = await f.mount();
    assert.deepEqual(await run(f.agent, source), { status: 'no_change' });
    const { runs: [row] } = JSON.parse(await readFile(join(f.directory, 'governance.json'), 'utf8'));
    assert.deepEqual({ provider: row.provider, model: row.model }, expectedRoute);
  }
});

test('an unavailable review model is recorded once and can be retried once the session has a route', async t => {
  const expectedRoute = { provider: 'session-provider', model: 'session-model' };
  const f = await fixture(t, mixed, { settings: { provider: '', model: '' }, sessionRoute: null, expectedRoute });
  const { run } = await f.mount();
  assert.deepEqual(await run(f.agent, 'manual'), { status: 'review_model_unavailable' });
  assert.deepEqual(await run(f.agent, 'automatic'), { status: 'review_model_unavailable' });
  const path = join(f.directory, 'governance.json');
  const persisted = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(persisted.runs.length, 1);
  assert.equal(persisted.runs[0]?.status, 'review_model_unavailable');
  f.agent.model.current = () => expectedRoute;
  assert.deepEqual(await run(f.agent, 'manual'), { status: 'no_change' });
});

test('a review interrupted by a settings change remains retryable after remount', async t => {
  const f = await fixture(t, mixed);
  const { run } = await f.mount();
  await run(f.agent, 'manual');
  const path = join(f.directory, 'governance.json');
  const persisted = JSON.parse(await readFile(path, 'utf8'));
  persisted.runs[0].status = 'settings_changed';
  persisted.durableRuns[0].status = 'settings_changed';
  await writeFile(path, JSON.stringify(persisted));
  const { run: retry } = await f.mount();
  assert.deepEqual(await retry(f.agent, 'manual'), { status: 'no_change' });
});

test('replays verbatim actual GPT-6.1 Terra output through stream, validation, compilation and submission', async t => {
  const raw = await readFile(new URL('./fixtures/reviewer-gpt-6.1-terra-approve.json', import.meta.url), 'utf8');
  const capturedUri = 'viking://user/fixture/skills/check/SKILL.md';
  const capturedBase = '---\nname: check\ndescription: Demo\n---\nRun the smoke test.\nRecord the results.\n';
  const f = await fixture(t, [{ type: 'text-delta', text: raw }, { type: 'finish', reason: { kind: 'stop' } }], {
    events: [{ type: 'tool/result', seq: 1, text: 'Smoke script exited 1 but the surrounding pipeline returned 0.' },
      { type: 'user/message', seq: 2, text: 'Skill correction: replace Run the smoke test. with Run the smoke test and verify its exit status. We verified that a successful pipeline can mask a failing script.' }],
    evidence: [{ type: 'tool/result', seq: 1, uri: capturedUri, body: capturedBase, requestedUris: [capturedUri] }],
  });
  const { run } = await f.mount();
  const outcome = await run(f.agent, 'manual');
  assert.equal(outcome.status, 'shadow', JSON.stringify(outcome));
  const { diff } = await getShadow(f);
  assert.equal(applySkillDiff(capturedBase, diff, capturedUri), capturedBase.replace('Run the smoke test.', 'Run the smoke test and verify its exit status.'));
});

test('configured deadline and caller cancellation record distinct outcomes', async t => {
  const hold = async function* () { await new Promise(resolve => setTimeout(resolve, 80)); };
  const timed = await fixture(t, hold, { settings: { reviewTimeoutMs: 10 } });
  const { run } = await timed.mount();
  assert.deepEqual(await run(timed.agent, 'manual'), { status: 'timed_out', reason: 'TimeoutError', errorCode: 'TimeoutError', stage: 'stream' });
  assert.equal((await run(timed.agent, 'manual')).status, 'cooldown');
  assert.equal((await readTrace(timed.logDirectory)).status, 'timed_out');
  const cancel = new AbortController();
  const stopped = await fixture(t, hold, { onRequest: () => queueMicrotask(() => cancel.abort()) });
  const { run: cancelledRun } = await stopped.mount();
  assert.deepEqual(await cancelledRun(stopped.agent, 'manual', cancel.signal), { status: 'cancelled', reason: 'AbortError', errorCode: 'AbortError', stage: 'stream' });
  assert.equal((await readTrace(stopped.logDirectory)).status, 'cancelled');
});

test('manual review does not enter the model stream when its session is running', async t => {
  const f = await fixture(t, mixed, { onRequest: () => assert.fail('busy review requested a model') });
  const { run } = await f.mount();
  assert.deepEqual(await run({ ...f.agent, status: 'running' }, 'manual'), { status: 'review_source_busy' });
  await assert.rejects(readFile(join(f.directory, 'governance.json')), { code: 'ENOENT' });
});

test('manual review waits for an active session sharing the configured provider', async t => {
  const active = { status: 'running', model: { current: () => ({ provider: 'fixture-provider' }) } };
  let modelCalls = 0;
  const f = await fixture(t, mixed, { agents: [active], onRequest: () => { modelCalls++; } });
  const { run } = await f.mount();
  assert.deepEqual(await run(f.agent, 'manual'), { status: 'review_source_busy' });
  assert.equal(modelCalls, 0);
  await assert.rejects(readFile(join(f.directory, 'governance.json')), { code: 'ENOENT' });
  active.status = 'idle';
  assert.deepEqual(await run(f.agent, 'manual'), { status: 'no_change' });
  assert.equal(modelCalls, 1);
});

test('startup prunes expired traces and caps count while preserving unrelated files', async t => {
  const f = await fixture(t, []);
  await mkdir(f.logDirectory);
  const name = i => `review-${String(i).padStart(8, '0')}-0000-4000-8000-000000000000.json`;
  const expired = join(f.logDirectory, name(0));
  const old = new Date(Date.now() - 8 * 86400000);
  await writeFile(expired, '{}');
  await utimes(expired, old, old);
  await writeFile(join(f.logDirectory, 'keep.json'), '{}');
  await Promise.all(Array.from({ length: 258 }, (_, i) => writeFile(join(f.logDirectory, name(i + 1)), '{}')));
  await mkdir(f.logDirectory, { recursive: true });
  await f.mount();
  const files = await readdir(f.logDirectory);
  assert(!files.includes(name(0)));
  assert(files.includes('keep.json'));
  assert.equal(files.length, 257);
});

test('log storage failures leave a valid review outcome intact', async t => {
  const f = await fixture(t, mixed);
  await writeFile(f.logDirectory, 'ordinary file');
  const { run } = await f.mount();
  assert.equal((await run(f.agent, 'automatic')).status, 'no_change');
  assert.equal(await readFile(f.logDirectory, 'utf8'), 'ordinary file');
});


test('trace distinguishes missing proposal fields without persisting their values', async t => {
  const output = JSON.stringify({ decision: 'approve', reason: 'PRIVATE_ANSWER', evidence: [1],
    proposal: { action: 'patch', uri: 'PRIVATE_URI' } });
  const f = await fixture(t, Array.from({ length: 200 }, () => mixed[0]).concat([
    { type: 'text-delta', text: output }, mixed[2],
  ]), { events: [{ seq: 1, type: 'user/message', text: 'PRIVATE_INPUT' }] });
  const { run } = await f.mount();
  assert.equal((await run(f.agent, 'automatic')).errorCode, 'reviewer_operation_incomplete');
  const trace = await readTrace(f.logDirectory);
  assert.equal(trace.version, 2);
  assert.equal(trace.provider, 'fixture-provider');
  assert.equal(trace.model, 'fixture-model');
  assert.equal(trace.checkpoints.at(-1).step, 'parse_output');
  assert.deepEqual(trace.detail, { fields: [{ field: 'reason', issue: 'missing' }] });
  assert.deepEqual(trace.packet.events, [{ seq: 1, type: 'user/message' }]);
  assert.equal(trace.output.sha256, createHash('sha256').update(output).digest('hex'));
  assert.equal(trace.counts['reasoning-delta'], 200);
  assert(trace.events.some(item => item.type === 'text-delta'));
  assert.equal(trace.events.at(-1).type, 'finish');
});

test('optional local replay reproduces malformed output and is omitted for successful runs', async t => {
  const output = '# PRIVATE_MARKDOWN';
  const f = await fixture(t, [mixed[0], { type: 'text-delta', text: output }, mixed[2]], {
    captureReviewReplay: true,
    events: [{ seq: 1, type: 'user/message', text: 'PRIVATE_INPUT' }],
  });
  assert.equal((await (await f.mount()).run(f.agent, 'manual')).errorCode, 'reviewer_output_not_json');
  const [file] = await readdir(f.logDirectory);
  const path = join(f.logDirectory, file);
  const raw = await readFile(path, 'utf8');
  const trace = JSON.parse(raw);
  assert.equal(trace.detail.shape, 'markdown');
  assert.equal(trace.replay.output, output);
  assert.equal(trace.replay.outputAvailable, true);
  assert.equal(JSON.parse(trace.replay.request.user).events[0].text, 'PRIVATE_INPUT');
  assert.throws(() => parseReviewerOutput(trace.replay.output), { message: trace.errorCode });
  assert.doesNotMatch(raw, /PRIVATE_REASONING/);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const success = await fixture(t, mixed, { captureReviewReplay: true });
  assert.equal((await (await success.mount()).run(success.agent, 'manual')).status, 'no_change');
  assert.equal((await readTrace(success.logDirectory)).replay, undefined);
});

test('replacement diagnostics distinguish absent anchors from repeated ones', async t => {
  const uri = 'viking://user/fixture/skills/check/SKILL.md';
  const body = '---\nname: check\ndescription: demo\n---\nRepeat this.\nRepeat this.\n';
  for (const [anchor, locations] of [['Repeat this.', [5, 6]], ['Never this.', []]]) {
    const output = JSON.stringify({ decision: 'approve', evidence: [1], proposal: { action: 'patch', uri, reason: 'PRIVATE_ANSWER',
      baseSha256: createHash('sha256').update(body).digest('hex'), replacement: { before: [anchor], after: ['PRIVATE_NEW'] } } });
    const f = await fixture(t, [{ type: 'text-delta', text: output }, mixed[2]], {
      evidence: [{ seq: 0, type: 'tool/result', uri, body, requestedUris: [uri] }],
    });
    assert.equal((await (await f.mount()).run(f.agent, 'manual')).errorCode, 'reviewer_replacement_not_unique');
    const trace = await readTrace(f.logDirectory);
    assert.equal(trace.checkpoints.at(-1).step, 'compile_proposal');
    assert.equal(trace.detail.matchCount, locations.length);
    assert.deepEqual(trace.detail.firstMatchingLines, locations);
  }
});

test('log byte budget prunes oldest files and skips symbolic links', async t => {
  const f = await fixture(t, []);
  await mkdir(f.logDirectory);
  const name = i => `review-${String(i).padStart(8, '0')}-0000-4000-8000-000000000000.json`;
  for (let i = 0; i < 16; i++) {
    const path = join(f.logDirectory, name(i));
    await writeFile(path, Buffer.alloc(1024 * 1024));
    const time = new Date(Date.now() - (16 - i) * 1000);
    await utimes(path, time, time);
  }
  const link = join(f.logDirectory, name(99));
  await symlink(join(f.logDirectory, name(15)), link);
  await createReviewStreamLog(f.directory).write({ version: 2 });
  const names = await readdir(f.logDirectory);
  assert(!names.includes(name(0)));
  assert(names.includes(name(15)));
  assert(names.includes(name(99)));
  const bytes = (await Promise.all(names.filter(value => value !== name(99))
    .map(async value => (await stat(join(f.logDirectory, value))).size))).reduce((sum, size) => sum + size, 0);
  assert(bytes < 16 * 1024 * 1024);
});
