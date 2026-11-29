import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compareWorkflowEvidence,
  extractWorkflowEvidence,
  groupWorkflowEvidence,
  repeatedSignal,
} from '../src/workflow-evidence.js';
import { routeWorkflowSkill } from '../src/workflow-routing.js';

const completed = (attemptId, goal, actions, extra = {}) => ({
  attemptId,
  status: 'completed',
  outcomeEvidence: [{ sessionId: attemptId, seq: 4, type: 'tool/result' }],
  scope: 'current-project',
  representative: {
    goal,
    goalWords: goal.split(/\s+/u),
    actions,
    dependencies: extra.dependencies ?? [],
    deliverable: extra.deliverable ?? 'verification report',
    deliverableWords: (extra.deliverable ?? 'verification report').split(/\s+/u),
    constraints: extra.constraints ?? [],
    toolSequence: extra.toolSequence ?? ['read', 'check'],
  },
});

test('extracts one attempt from real-looking DSH events and preserves outcome evidence', () => {
  const result = extractWorkflowEvidence([
    { seq: 1, type: 'user/message', data: { text: 'verify plugin installation and restart' }, text: 'verify plugin installation and restart' },
    { seq: 2, type: 'tool/call', data: { name: 'shell', arguments: '{}' } },
    { seq: 3, type: 'tool/result', data: { name: 'shell', message: { isError: false, text: 'version 0.3.0-beta.1' } } },
    { seq: 4, type: 'user/message', data: { text: '验收通过' }, text: '验收通过' },
  ], { sessionId: 's-install', attemptId: 'a-install' });
  assert.equal(result.attemptId, 'a-install');
  assert.equal(result.status, 'completed');
  assert.equal(result.outcomeEvidence.length, 1);
  assert.deepEqual(result.representative.toolSequence, ['shell']);
  assert.equal(result.sessionIds[0], 's-install');
});

test('groups equivalent tools and order-independent actions while keeping critical dependencies distinct', () => {
  const first = completed('a1', 'verify plugin installation', ['check version', 'inspect package'], { toolSequence: ['shell', 'read'] });
  const second = completed('a2', 'verify plugin installation', ['inspect package', 'check version'], { toolSequence: ['plugin_manager', 'read'] });
  const migration = completed('a3', 'verify plugin installation', ['migrate existing data', 'rollback and verify'], { dependencies: ['migration must precede rollback'], toolSequence: ['shell', 'read'] });
  assert.equal(compareWorkflowEvidence(first, second).classification, 'same');
  assert.equal(compareWorkflowEvidence(first, migration).classification, 'distinct');
  const groups = groupWorkflowEvidence([first, second, migration]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].signal.successCount, 2);
});

test('keeps missing acceptance evidence unknown and deduplicates retries by attemptId', () => {
  const success = completed('same-attempt', 'verify plugin installation', ['check version']);
  const retry = { ...success, status: 'failed', outcomeEvidence: [] };
  const unknown = { ...completed('unknown', 'verify plugin installation', ['check version']), status: 'unknown', outcomeEvidence: [] };
  const signal = repeatedSignal([retry, success, unknown, success]);
  assert.equal(signal.successCount, 1);
  assert.equal(signal.failureCount, 0);
  assert.equal(signal.unknownCount, 1);
  assert.equal(signal.repeated, false);
});

test('a normal turn end, a negated acceptance, and new work after acceptance do not count as success', () => {
  const initial = [{ seq: 1, type: 'user/message', text: 'Verify the installation report' },
    { seq: 2, type: 'tool/call', data: { name: 'shell' } },
    { seq: 3, type: 'tool/result', data: { message: { isError: false } } },
    { seq: 4, type: 'turn/end', data: { reason: { kind: 'completed' } } }];
  const accepted = { seq: 5, type: 'user/message', text: 'Acceptance passed' };
  const negative = { seq: 6, type: 'user/message', text: '验收未通过' };
  assert.equal(extractWorkflowEvidence(initial).status, 'unknown');
  assert.equal(extractWorkflowEvidence([...initial, accepted]).status, 'completed');
  assert.equal(extractWorkflowEvidence([...initial, accepted, negative]).status, 'failed');
  assert.equal(extractWorkflowEvidence([...initial, accepted, { seq: 6, type: 'tool/call', data: { name: 'shell' } }]).status, 'unknown');
  const a = extractWorkflowEvidence([...initial, accepted], { sessionId: 'a', scope: 'project-a' });
  const b = extractWorkflowEvidence([...initial, accepted], { sessionId: 'b', scope: 'project-b' });
  assert.equal(compareWorkflowEvidence(a, b).classification, 'distinct');
});

test('routes covered, uncertain and novel workflows without creating from incomplete evidence', () => {
  const evidence = completed('a1', 'verify plugin installation', ['check version']);
  const covered = { uri: 'viking://user/alice/skills/release-check/SKILL.md', body: 'installation procedure', evidence };
  assert.equal(routeWorkflowSkill({ evidence, repeated: true, candidates: [{ ...covered, coverage: 'complete' }] }).action, 'no_change');
  assert.equal(routeWorkflowSkill({ evidence, repeated: true, candidates: [{ ...covered, coverage: 'variant' }] }).action, 'patch');
  assert.equal(routeWorkflowSkill({ evidence, repeated: true, candidates: [{ uri: covered.uri, body: covered.body, evidence: completed('b1', 'migrate unrelated data', ['migrate data'], { deliverable: 'migration archive' }) }] }).action, 'create');
  assert.equal(routeWorkflowSkill({ evidence: { ...evidence, outcomeEvidence: [] }, repeated: true }).action, 'needs_review');
  assert.equal(routeWorkflowSkill({ evidence, repeated: false, candidates: [] }).action, 'needs_review');
});
