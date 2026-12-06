import test from 'node:test';
import assert from 'node:assert/strict';
import {
  automaticReviewProjection,
  buildEvidencePacket,
  createDshReviewAdapter,
  parseReviewerOutput,
  projectReviewPolicy,
  reviewerOperationToProposal,
} from '../src/automatic-review.js';

test('policy bounds turns, tools, duration and repeated failures', () => {
  let state;
  for (let seq = 0; seq < 3; seq++) state = automaticReviewProjection(state, { seq, type: 'error' });
  assert.equal(projectReviewPolicy(state, {}, 1, 0).reason, 'failure');
  assert.equal(projectReviewPolicy({ committedEvidence: [], turns: 0, toolCalls: 0, failureCount: 0 }, {}).limits.cooldownMs, 15 * 60 * 1000);
  assert.equal(projectReviewPolicy({ ...state, failure: false, failureCount: 0, turns: 10 }, {}, 1, 0).reason, 'turn_limit');
  assert.equal(projectReviewPolicy({ ...state, failure: false, failureCount: 0, turns: 0 }, {}, 1_800_000, 0).reason, 'duration_limit');
});

test('review policy exposes duration and timeout with the same bounds as governance', () => {
  const state = { committedEvidence: [], turns: 0, toolCalls: 0, failureCount: 0 };
  const config = { maxDurationMs: 90_000, reviewTimeoutMs: 1234, cooldownMs: 0 };
  const policy = projectReviewPolicy(state, config, 90_000, 0);
  assert.equal(policy.reason, 'duration_limit');
  assert.equal(policy.limits.reviewTimeoutMs, 1234);
  assert.equal(projectReviewPolicy(state).limits.reviewTimeoutMs, 300_000);
  assert.throws(() => projectReviewPolicy(state, { reviewTimeoutMs: 0 }), /invalid_reviewTimeoutMs/);
  assert.throws(() => projectReviewPolicy(state, { maxDurationMs: 604_800_001 }), /invalid_maxDurationMs/);
});

test('reviewer output is strict and evidence must be committed', () => {
  const state = automaticReviewProjection(undefined, { seq: 1, type: 'tool/result', data: { ok: true } });
  const packet = buildEvidencePacket(state);
  const result = parseReviewerOutput(JSON.stringify({ decision: 'no_change', reason: 'No reusable change', evidence: [{ seq: 1, kind: 'tool/result' }] }));
  assert.equal(result.decision, 'no_change');
  assert.throws(() => parseReviewerOutput('{"decision":"approve","reason":"x","evidence":[]}'), /reviewer_evidence_required/);
  assert.equal(packet[0].seq, 1);
  const secretState = automaticReviewProjection(undefined, { seq: 2, type: 'tool/call', data: { authorization: 'secret-token', nested: { password: 'pw' }, name: 'fixture' }, text: 'password: hidden' });
  assert.deepEqual(JSON.parse(JSON.stringify(buildEvidencePacket(secretState))), [{ seq: 2, type: 'tool/call', text: 'password: [redacted]', tool: 'fixture' }]);
});

test('SA1 fence decoder accepts a single standalone JSON fence and rejects surrounding prose', () => {
  const verdict = { decision: 'no_change', reason: 'No change', evidence: [{ seq: 101, kind: 'user/message' }] };
  const fenced = '```json\n' + JSON.stringify(verdict) + '\n```';
  assert.deepEqual(parseReviewerOutput(` \r\n${fenced.replace('json', 'JSON').replaceAll('\n', '\r\n')}\n `), verdict);
  assert.deepEqual(parseReviewerOutput(fenced.replace('```json', '```')), verdict);
  for (const value of [`Here is the verdict:\n${fenced}`, `${fenced}\nNo edits needed.`, `${fenced}\n${fenced}`, `${fenced}\n${JSON.stringify(verdict)}`,
    `Example: ${JSON.stringify(verdict)}\n${fenced}`, fenced.replace('\n```', ' {}\n```'),
    fenced.replace('```json', '```python'), `${fenced}\n~~~json\nignored\n~~~`]) {
    assert.throws(() => parseReviewerOutput(value), /reviewer_output_not_json/);
  }
  assert.throws(() => parseReviewerOutput(fenced.replace('101', '-1')), /reviewer_evidence_invalid/);
  assert.throws(() => parseReviewerOutput(fenced.replace('No change', 'x'.repeat(65_536))), /reviewer_output_too_large/);
});

test('minimal no-write verdicts require only a decision', () => {
  for (const decision of ['no_change', 'reject']) {
    assert.deepEqual(parseReviewerOutput(decision), { decision, evidence: [] });
    assert.deepEqual(parseReviewerOutput(JSON.stringify({ decision })), { decision, evidence: [] });
  }
  assert.throws(() => parseReviewerOutput('approve'), /reviewer_output_not_json/);
  assert.throws(() => parseReviewerOutput('{"decision":"approve"}'), /reviewer_evidence_required/);
});

test('DSH adapter uses zero-tool ctx.llm.stream contract', async () => {
  let request;
  const adapter = createDshReviewAdapter({
    provider: 'fixture-provider', model: 'fixture-model', sessionId: 's1',
    llm: { stream: async options => { request = options; return (async function* () { yield { type: 'text-delta', text: JSON.stringify({ decision: 'approve', reason: 'ok', evidence: [{ seq: 1, kind: 'x' }] }) }; })(); } },
  });
  const output = await adapter({ packet: [{ seq: 1, type: 'x' }], workflow: { signal: { repeated: true, successCount: 3 } }, signal: new AbortController().signal });
  assert.match(output, /approve/);
  assert.match(request.messages[0].content[0].text, /"repeated":true/);
  assert.equal(request.temperature, 0);
  assert.equal(request.tools, undefined);
  assert.equal(request.purpose, 'automatic-review');
});

test('review parses valid JSON from a mixed DSH response stream', async () => {
  const verdict = { decision: 'no_change', reason: 'Nothing to learn', evidence: [{ seq: 1, kind: 'user/message' }] };
  const text = JSON.stringify(verdict);
  const chunks = [
    { type: 'reasoning-delta', text: 'Evaluating evidence' },
    { type: 'text-delta', text: text.slice(0, 20) },
    { type: 'reasoning-delta', text: 'Still evaluating' },
    { type: 'text-delta', text: text.slice(20) },
    { type: 'block-end', block: { type: 'text', text } },
    { type: 'finish', reason: { kind: 'stop' } },
  ];
  const observed = [];
  const adapter = createDshReviewAdapter({ provider: 'fixture', model: 'fixture', sessionId: 'test',
    llm: { async *stream() { yield* chunks; } } });
  const output = await adapter({ packet: [], onChunk: chunk => observed.push(chunk.type) });
  assert.deepEqual(parseReviewerOutput(output), verdict);
  assert.deepEqual(observed, chunks.map(chunk => chunk.type));
});

test('review retains upstream stream errors even after receiving valid JSON', async () => {
  const adapter = createDshReviewAdapter({ provider: 'fixture', model: 'fixture', sessionId: 'test',
    llm: { async *stream() { yield { type: 'text-delta', text: '{}' }; yield { type: 'finish', reason: { kind: 'error' } }; } } });
  await assert.rejects(adapter({ packet: [] }), /reviewer_stream_failed/);
});

test('DSH terminal finish preserves upstream failure code and rejects truncated JSON', async () => {
  const adapter = reason => createDshReviewAdapter({ provider: 'p', model: 'm', sessionId: 's', llm: {
    async *stream() {
      yield { type: 'text-delta', text: '{"decision":"no_change","reason":"no durable evidence","evidence":[]}' };
      yield { type: 'finish', reason };
    },
  } });
  await assert.rejects(adapter({ kind: 'error', failure: { code: 'RATE_LIMITED' } })({ packet: [] }), { code: 'RATE_LIMITED' });
  await assert.rejects(adapter({ kind: 'max-tokens' })({ packet: [] }), /reviewer_output_truncated/);
});

test('proposal conversion preserves review shape and hashes without proposalId', () => {
  const proposal = reviewerOperationToProposal({ action: 'patch', uri: 'viking://user/u/skills/s/SKILL.md', baseSha256: 'a', reason: 'r', diff: 'd' }, { evidence: { sessionId: 's', readResultSeq: 2 } });
  assert.equal(proposal.action, 'patch');
  assert.match(proposal.proposalId, /^[a-f0-9]{64}$/);
  assert.equal(Object.keys(proposal).includes('proposalId'), true);
});
