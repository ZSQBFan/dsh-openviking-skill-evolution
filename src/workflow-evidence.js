import { createHash } from 'node:crypto';
import { excerpt } from './automatic-review.js';

export const WORKFLOW_DEFAULTS = Object.freeze({
  enabled: true,
  repeatedThreshold: 3,
  semanticCandidateLimit: 8,
  maxAttemptsPerReview: 8,
  writeRouting: 'auto',
  uncertainPolicy: 'hold',
});

const TOOL_EVENT_TYPES = new Set(['tool/call', 'tool/ptc-dispatch-start']);
const MAX_EVENTS = 160;
const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'from', 'then', 'this', 'that', 'a', 'an', 'to', 'of', 'in', 'on', '与', '和', '的', '了', '后', '再', '并']);
const hash = value => createHash('sha256').update(value).digest('hex');
const asText = value => typeof value === 'string' ? value : '';
const words = value => [...new Set(asText(value).toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, ' ').split(/\s+/u).filter(word => word && !STOP_WORDS.has(word)))];
const overlap = (left, right) => {
  const a = new Set(left);
  const b = new Set(right);
  if (!a.size || !b.size) return 0;
  let common = 0;
  for (const item of a) if (b.has(item)) common++;
  return common / new Set([...a, ...b]).size;
};

function eventText(event) {
  if (typeof event?.text === 'string') return event.text;
  const data = event?.data ?? {};
  if (typeof data.text === 'string') return data.text;
  const message = data.message ?? data;
  if (typeof message.text === 'string') return message.text;
  return Array.isArray(message.content)
    ? message.content.filter(block => block?.type === 'text').map(block => block.text).join('\n') : '';
}

function eventTool(event) {
  return event?.data?.name ?? event?.data?.message?.source?.name ?? event?.tool ?? '';
}

function eventAttemptId(event, sessionId) {
  const data = event?.data ?? {};
  return data.attemptId ?? data.workflow?.attemptId ?? data.taskId ?? event?.attemptId ?? `session:${sessionId}`;
}

function eventOutcome(event) {
  if (event?.type === 'error' || event?.type === 'failure') return 'failed';
  if (event?.type === 'tool/result' && (event.data?.error || event.data?.message?.isError === true)) return 'failed';
  if (event?.type === 'user/message' && (!event.data?.source || event.data.source.kind === 'user')) {
    const text = eventText(event).trim();
    if (/^(?:验收通过|(?:acceptance|verification) passed)[.!。！]?$/iu.test(text)) return 'completed';
    if (/^(?:验收未通过|验收失败|(?:acceptance|verification) failed)[.!。！]?$/iu.test(text)) return 'failed';
  }
  return undefined;
}

export function workflowOrigin(event) {
  if (event?.type !== 'user/message' || event.data?.source?.kind !== 'user' ||
      !Number.isSafeInteger(event.seq) || !Number.isSafeInteger(event.time) || event.time <= 0 || eventOutcome(event)) return undefined;
  const text = eventText(event);
  if (!text.trim()) return undefined;
  return { fingerprint: hash(JSON.stringify([event.seq, event.time, text])), goal: excerpt(text, 500), seq: event.seq };
}

function normalizeAction(text) {
  return words(text).slice(0, 40);
}

export function normalizeToolSequence(sequence = []) {
  return [...sequence].filter(item => typeof item === 'string' && item.trim()).map(item => item.trim().toLowerCase());
}

export function extractWorkflowEvidence(events = [], { sessionId = 'unknown', attemptId, scope = 'current-project', origin } = {}) {
  const window = Array.isArray(events) ? events.filter(event => event && Number.isSafeInteger(event.seq)).slice(-MAX_EVENTS) : [];
  const fallbackId = `session:${sessionId}`;
  const explicitId = attemptId ?? window.map(event => eventAttemptId(event, sessionId)).findLast(value => typeof value === 'string' && value !== fallbackId);
  const start = explicitId ? window.findIndex(event => eventAttemptId(event, sessionId) === explicitId) : -1;
  const source = window.slice(Math.max(0, start)).filter(event => {
    const id = eventAttemptId(event, sessionId);
    return id === fallbackId || id === explicitId;
  });
  const id = explicitId ?? (origin ? `attempt:${hash(JSON.stringify([scope, origin.fingerprint]))}` : fallbackId);
  const toolSequence = normalizeToolSequence(source.filter(event => TOOL_EVENT_TYPES.has(event.type)).map(eventTool))
    .filter(tool => /^[\w.:-]{1,120}$/.test(tool)).slice(-64);
  const goals = source.filter(event => event.type === 'user/message' && !eventOutcome(event) &&
    (!event.data?.source || event.data.source.kind === 'user')).slice(0, 8)
    .map(event => excerpt(eventText(event), 500)).filter(Boolean);
  const outcomeEvents = source.map(event => ({ event, outcome: eventOutcome(event) })).filter(item => item.outcome);
  const final = outcomeEvents.at(-1);
  const lastCall = source.findLast(event => TOOL_EVENT_TYPES.has(event.type));
  const goal = (!explicitId && origin?.goal) || goals[0] || '';
  const status = !source.length ? 'in_progress' : !final || (lastCall && lastCall.seq > final.event.seq) ? 'unknown'
    : final.outcome === 'failed' ? 'failed' : goal && toolSequence.length ? 'completed' : 'unknown';
  const taskText = [goal, ...goals];
  const deliverable = taskText.find(item => /(?:报告|文档|包|技能|结果|report|package|skill|result)/iu.test(item)) ?? '';
  const constraints = taskText.filter(item => /(?:必须|需要|只|不得|private|shared|rollback|回滚|only|must)/iu.test(item));
  const actions = [...toolSequence, ...source.filter(event => event.type === 'assistant/message').slice(-4)
    .map(event => excerpt(eventText(event), 300)).filter(Boolean)];
  const dependencies = constraints.filter(item => /(?:先|后|before|after|依赖|depend)/iu.test(item));
  const result = {
    attemptId: id ?? `attempt:${hash(source.map(event => event.seq).join(','))}`,
    workflowId: undefined,
    scope,
    sessionIds: [sessionId],
    eventRefs: source.map(event => ({ sessionId, seq: event.seq, type: event.type })),
    status,
    outcomeEvidence: ['completed', 'failed'].includes(status)
      ? [{ sessionId, seq: final.event.seq, type: final.event.type }] : [],
    representative: {
      goal, goalWords: words(goal),
      actions: actions.flatMap(normalizeAction),
      dependencies: dependencies.map(text => normalizeAction(text).join(' ')),
      deliverable, deliverableWords: words(deliverable),
      constraints: constraints.flatMap(normalizeAction),
      toolSequence,
    },
  };
  result.workflowKey = hash(JSON.stringify({ scope: result.scope, goal: result.representative.goalWords, deliverable: result.representative.deliverableWords }));
  return Object.freeze(result);
}

export function compareWorkflowEvidence(left, right) {
  if (!left || !right) return { classification: 'uncertain', confidence: 0, reason: 'missing_evidence' };
  const a = left.representative ?? left;
  const b = right.representative ?? right;
  const goal = overlap(a.goalWords ?? words(a.goal), b.goalWords ?? words(b.goal));
  const deliverable = overlap(a.deliverableWords ?? words(a.deliverable), b.deliverableWords ?? words(b.deliverable));
  const actions = overlap(a.actions ?? [], b.actions ?? []);
  const constraints = overlap(a.constraints ?? [], b.constraints ?? []);
  const dependencyWords = overlap(a.dependencies ?? [], b.dependencies ?? []);
  const scopeSame = left.scope === right.scope;
  if (!scopeSame) return { classification: 'distinct', confidence: 1, reason: 'scope_differs' };
  if (!a.goal || !b.goal || !a.deliverable || !b.deliverable) {
    return { classification: 'uncertain', confidence: 0, reason: 'missing_comparable_evidence' };
  }
  if (!goal || !deliverable) {
    return { classification: 'distinct', confidence: 1 - Math.max(goal, deliverable), reason: 'goal_or_deliverable_differs' };
  }
  if ((a.dependencies?.length || b.dependencies?.length) && dependencyWords < 0.5) {
    return { classification: 'distinct', confidence: 0.85, reason: 'critical_dependencies_differ' };
  }
  if ((a.constraints?.length || b.constraints?.length) && constraints < 0.35) {
    return { classification: 'distinct', confidence: 0.8, reason: 'constraints_differ' };
  }
  const confidence = Math.min(1, goal * 0.4 + deliverable * 0.25 + actions * 0.25 + (scopeSame ? 0.1 : 0));
  if (confidence >= 0.5) return { classification: 'same', confidence, reason: 'goal_actions_and_deliverable_are_compatible' };
  return { classification: 'uncertain', confidence, reason: 'evidence_is_insufficient' };
}

export function repeatedSignal(attempts = [], { threshold = WORKFLOW_DEFAULTS.repeatedThreshold } = {}) {
  const independent = new Map();
  const rank = attempt => attempt?.status === 'completed' && attempt.outcomeEvidence?.length ? 3
    : attempt?.status === 'failed' ? 2 : 1;
  for (const attempt of attempts) {
    if (!attempt?.attemptId) continue;
    const previous = independent.get(attempt.attemptId);
    if (!previous || rank(attempt) >= rank(previous)) independent.set(attempt.attemptId, attempt);
  }
  const values = [...independent.values()];
  const successCount = values.filter(attempt => attempt.status === 'completed' && attempt.outcomeEvidence?.length).length;
  const failureCount = values.filter(attempt => attempt.status === 'failed').length;
  const unknownCount = values.filter(attempt => attempt.status === 'unknown').length;
  const sequenceCounts = new Map();
  for (const attempt of values) {
    const key = (attempt.representative?.toolSequence ?? []).join('→');
    if (key) sequenceCounts.set(key, (sequenceCounts.get(key) ?? 0) + 1);
  }
  return Object.freeze({ repeated: successCount >= threshold, threshold, successCount, failureCount, unknownCount,
    sequenceCounts: Object.fromEntries(sequenceCounts), attemptIds: values.map(attempt => attempt.attemptId) });
}

export function groupWorkflowEvidence(attempts = [], { threshold = WORKFLOW_DEFAULTS.repeatedThreshold } = {}) {
  const groups = [];
  for (const attempt of attempts) {
    let selected;
    for (const group of groups) {
      const comparison = compareWorkflowEvidence(group.representative, attempt);
      if (comparison.classification === 'same') { selected = { group, comparison }; break; }
    }
    if (!selected) {
      groups.push({ workflowId: `workflow:${hash(attempt.attemptId).slice(0, 16)}`, representative: attempt, attempts: [attempt], comparisons: [] });
    } else {
      selected.group.attempts.push(attempt);
      selected.group.comparisons.push({ attemptId: attempt.attemptId, ...selected.comparison });
    }
  }
  return groups.map(group => ({ ...group, signal: repeatedSignal(group.attempts, { threshold }) }));
}
