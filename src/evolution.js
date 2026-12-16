import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod/v4';
import { skillManageTool } from './skill-tool.js';
import { automaticReviewProjection, buildEvidencePacket, createDshReviewAdapter, decodeReviewerOutput, projectReviewPolicy, reviewerOperationToProposal, validateReviewerOutput } from './automatic-review.js';
import { createCurator } from './curator.js';
import { normalizeOvRequest, reviewDiagnosticDetail, reviewStreamErrorCode } from './review-errors.js';
import { applyReviewCorrection, MAX_REVIEW_CORRECTIONS, reviewAttemptSummary, reviewCorrection, reviewIssue, reviewPath, reviewValidationError } from './review-correction.js';
import { createReviewStreamLog, createReviewStreamTrace } from './review-stream-log.js';
import { applicableAttempt, canAutomaticallyRetry, consumesReviewEvidence, isFailureOutcome, matchingFailureTimes, MAX_AUTOMATIC_RETRIES, retryReviewDecision } from './review-retry.js';
import { mountDashboard } from './dashboard.js';
import { isSkillUri } from './evidence.js';
import { createGovernance } from './governance.js';
import { createNativeConnectionResolver } from './native-identity.js';
import { memoryConnectionStatus, memoryLinkProjection, memoryLinkStatus } from './memory-link.js';
import { createMemoryRuntimeResolver } from './memory-runtime.js';
import { applyCreateDiff, applySkillDiff, buildCreateDiff, buildReplacementDiff, listReviewCandidates, review } from './review.js';
import { extractWorkflowEvidence, groupWorkflowEvidence, workflowOrigin } from './workflow-evidence.js';
import { createOpenVikingAdapter } from './ov-adapter.js';
import { resolveWorkflowCoverage, validateWorkflowCoverage } from './workflow-routing.js';

const digest = value => createHash('sha256').update(value).digest('hex');
const sessionKey = session => String(session.id);
const eligible = session => session?.header?.origin !== 'subagent';
const eventSeq = z.int().nonnegative();
const eventLimit = 1024;
const automaticEvidence = {
  key: 'openviking-skill-evolution/automatic-evidence', stateVersion: 2,
  stateSchema: z.strictObject({
    inheritedEventCount: eventSeq,
    origin: z.strictObject({ fingerprint: z.string(), goal: z.string(), seq: eventSeq }).optional(),
    // Preserve DSH-owned event fields, including surface operations and source sequences.
    events: z.array(z.looseObject({ type: z.string(), seq: eventSeq, time: z.number(), data: z.looseObject({}) })).max(eventLimit),
  }),
  init: (_header, inheritedEventCount) => ({ inheritedEventCount, events: [] }),
  apply(state, event) {
    if (!state.origin) {
      const origin = workflowOrigin(event);
      if (origin) state = { ...state, origin };
    }
    if (event.seq < state.inheritedEventCount || !/^(user\/message|assistant\/message|turn\/|tool\/|interruption|session\/interrupted|abort|error|failure)/.test(event.type)) return state;
    if (event.type === 'turn/end' && event.data?.reason?.kind === 'forked') return state;
    return { ...state, events: [...state.events, event].slice(-eventLimit) };
  },
};

function latestRead(state, uri) {
  return state.evidence.findLast(event => event.type === 'tool/result' &&
    (event.uri === uri || event.requestedUris?.includes(uri) ||
     event.requestedUris?.includes(uri.replace(/^viking:\/\/user\/[^/]+/, 'viking://~'))));
}

function reviewBases(state) {
  const bases = [];
  let remaining = 8 * 1024 - 2;
  for (const item of state.evidence.filter(event => event.uri).slice(-8).reverse()) {
    if (latestRead(state, item.uri) !== item) continue;
    const body = item.body.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
    const base = { uri: item.uri, seq: item.seq, sha256: digest(item.body), bodyExcerpt: '', truncated: true };
    let size = Buffer.byteLength(JSON.stringify(base)) + Number(bases.length > 0) + 1;
    for (const line of body.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
      const lineSize = Buffer.byteLength(JSON.stringify(line)) - 2;
      if (size + lineSize > Math.min(remaining, 4096)) break;
      size += lineSize;
      base.bodyExcerpt += line;
    }
    if (!base.bodyExcerpt) continue;
    base.truncated = base.bodyExcerpt.length !== body.length;
    remaining -= size;
    bases.push(base);
  }
  return bases;
}

function workflowBases(candidates) {
  let remaining = 16 * 1024;
  return candidates.map(({ uri, body, files }) => {
    const base = { uri, sha256: digest(body), bodyExcerpt: '', truncated: false, support: [], supportIncomplete: false };
    // Reserve space for each candidate, even when a preceding package has large attachments.
    const budget = Math.min(4096, Math.floor(remaining / candidates.length));
    let used = 0;
    const take = (text, limit) => {
      let result = '';
      for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
        const bytes = Buffer.byteLength(JSON.stringify(line));
        if (used + bytes > limit) break;
        result += line;
        used += bytes;
      }
      return result;
    };
    const definition = body.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
    base.bodyExcerpt = take(definition, budget);
    base.truncated = base.bodyExcerpt.length !== definition.length;
    for (const [path, encoded] of Object.entries(files)) {
      const bytes = Buffer.from(encoded, 'base64');
      if (bytes.length > budget || used + path.length > budget || base.support.length >= 8) {
        base.supportIncomplete = true;
        continue;
      }
      let text;
      try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
      catch { base.supportIncomplete = true; continue; }
      if (text.includes('\0')) { base.supportIncomplete = true; continue; }
      used += path.length;
      const excerpt = take(text, budget);
      if (excerpt.length !== text.length) base.supportIncomplete = true;
      if (excerpt) base.support.push({ path, sha256: digest(bytes), excerpt });
    }
    remaining -= used;
    return base;
  });
}

function staleBase(operation, base) {
  const uriMatches = base?.uri === operation.uri;
  return reviewValidationError('reviewer_stale_base', [reviewIssue(uriMatches ? '/proposal/baseSha256' : '/proposal',
    uriMatches ? operation.baseSha256 : { uri: operation.uri, baseSha256: operation.baseSha256 },
    uriMatches ? `The observed SHA-256 ${digest(base.body)} for this URI.` : 'A proposal targeting an observed base.',
    uriMatches ? 'Copy sha256 from the listed base for this URI.' : 'Select a listed base and update its uri, baseSha256, and replacement together.')]);
}

function compileReviewOperation(operation, state) {
  if (!isSkillUri(operation.uri)) throw reviewValidationError('reviewer_proposal_invalid', [reviewIssue('/proposal/uri', operation.uri,
    'A canonical OpenViking skill URI ending in /SKILL.md.', 'Copy the exact URI for a listed base, or use the canonical private URI for a create.')]);
  if (operation.action === 'create') return { ...operation, diff: buildCreateDiff(operation.uri, operation) };
  if (!Object.hasOwn(operation, 'replacement')) return operation;
  const base = latestRead(state, operation.uri);
  if (base?.uri !== operation.uri || digest(base.body) !== operation.baseSha256) throw staleBase(operation, base);
  try {
    return { ...operation, diff: buildReplacementDiff(base.body, operation.uri, operation.replacement) };
  } catch (error) {
    if (error.message !== 'reviewer_replacement_not_unique') throw error;
    const detail = reviewDiagnosticDetail(error);
    throw reviewValidationError(error.message, [reviewIssue('/proposal/replacement/before', operation.replacement.before,
      `Exactly one match in the base body (found ${detail.matchCount}).`,
      'Copy consecutive complete lines verbatim from bodyExcerpt. Include adjacent lines to identify one occurrence if needed.')], { detail });
  }
}

function validateProposal(proposal, raw, state, belongs) {
  if ((proposal.diff?.length ?? 0) > 24000) {
    const key = proposal.action === 'create' ? 'body' : 'replacement';
    throw reviewValidationError('reviewer_proposal_invalid', [reviewIssue(reviewPath('proposal', key), raw[key],
      'A change that compiles into a diff of at most 24000 characters.', 'Use a smaller supported change.')]);
  }
  if (proposal.action === 'create') {
    if (!belongs(proposal.uri)) throw reviewValidationError('reviewer_create_scope', [reviewIssue('/proposal/uri', proposal.uri,
      'A canonical private skill URI in the supplied owner scope.', 'Use the supplied owner in the URI and target a managed skill.')]);
    applyCreateDiff(proposal.diff, proposal.uri);
    return proposal;
  }
  const latest = latestRead(state, proposal.uri);
  if (latest?.uri !== proposal.uri || digest(latest.body) !== proposal.baseSha256) throw staleBase(proposal, latest);
  if (proposal.diff) {
    try { applySkillDiff(latest.body, proposal.diff, proposal.uri); }
    catch (error) {
      if (!['invalid_skill_diff', 'skill_diff_base_mismatch'].includes(error.message)) throw error;
      throw reviewValidationError(error.message, [reviewIssue('/proposal/replacement', raw.replacement,
        'An exact line replacement that changes the base body and preserves frontmatter.',
        'Use unchanged base lines for before and supply a supported change in after.')]);
    }
  }
  return proposal;
}

function bindProposal(parsed, raw, packet, state, sessionId, belongs, checkpoint) {
  if (parsed.decision !== 'approve') return null;
  checkpoint('bind_evidence');
  const seen = new Map(packet.map(event => [event.seq, event.type]));
  const mismatches = parsed.evidence.flatMap(({ seq, kind }, index) => !seen.has(seq) || (kind !== undefined && seen.get(seq) !== kind)
    ? [{ seq, index, issue: seen.has(seq) ? 'kind_mismatch' : 'not_in_packet' }] : []);
  if (mismatches.length) throw reviewValidationError('reviewer_evidence_uncommitted', mismatches.map(({ seq, index, issue }) =>
    issue === 'kind_mismatch' ? reviewIssue(reviewPath('evidence', index, 'kind'), raw.evidence[index].kind,
      `The type ${JSON.stringify(seen.get(seq))} for seq ${seq}.`, 'Copy the exact type from the referenced event.') :
      reviewIssue(reviewPath('evidence', index), raw.evidence[index], 'A sequence number from events, and its exact type if kind is supplied.',
        'Copy a relevant seq from events; do not invent a reference.')),
  { detail: { references: mismatches.map(({ seq, issue }) => ({ seq, issue })) } });
  const sequences = parsed.evidence.map(item => item.seq);
  if (!sequences.some(seq => ['user/message', 'tool/result'].includes(seen.get(seq)))) throw reviewValidationError('reviewer_learning_evidence_required',
    [reviewIssue('/evidence', raw.evidence, 'At least one reference to a user/message or tool/result supporting the proposal.',
      'Cite a relevant user message or tool result from events.')]);
  checkpoint('compile_proposal');
  const operation = compileReviewOperation(parsed.proposal, state);
  checkpoint('convert_proposal');
  const proposal = reviewerOperationToProposal(operation, { evidence: { sessionId, sequences } });
  checkpoint('validate_proposal');
  return validateProposal(proposal, raw.proposal, state, belongs);
}

export async function mountEvolution(ctx, options, evidence) {
  const resolveMemoryRuntime = createMemoryRuntimeResolver(ctx);
  const resolveConnection = options.owner === null
    ? createNativeConnectionResolver(resolveMemoryRuntime, options.directory) : undefined;
  const governance = await createGovernance({ ...options, resolveConnection });
  const profileCurator = await createCurator(options);
  const streamLog = createReviewStreamLog(options.directory);
  const logWarning = () => { ctx.logger?.warn('Skill evolution: review stream log unavailable'); };
  await streamLog.prune().catch(logWarning);
  const curators = new Map();
  async function getCurator(active) {
    if (!active?.owner || !resolveConnection) return profileCurator;
    if (!curators.has(active.versions)) {
      const pending = createCurator({ directory: active.versions, owner: active.owner });
      curators.set(active.versions, pending);
      pending.catch(() => curators.delete(active.versions));
    }
    return curators.get(active.versions);
  }
  const memory = await ctx.sessionProjections.register(memoryLinkProjection);
  const automatic = await ctx.sessionProjections.register(automaticEvidence);
  const agentById = new Map();
  const scope = new AbortController();
  const timers = new Set();
  let selected;
  let running;
  let queueTimer;
  let draining = false;
  const seen = new Map();
  const queued = new Map();
  const attempts = new Map();
  const rememberRun = item => {
    if (consumesReviewEvidence(item)) seen.set(item.sessionId, item);
    if (isFailureOutcome(item) || consumesReviewEvidence(item) || item.status === 'review_model_unavailable' || item.status === 'conflict') attempts.set(item.sessionId, item);
  };
  for (const item of governance.durableHistory().reverse()) rememberRun(item);

  const background = operation => {
    if (scope.signal.aborted) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      void Promise.resolve().then(operation).catch(error => ctx.logger?.warn('Skill evolution: %s', error.name));
    }, 0);
    timers.add(timer);
    timer.unref?.();
  };

  function track(agent) {
    const session = agent?.session;
    if (!session || !eligible(session)) return;
    selected = sessionKey(session);
    if (agentById.has(selected)) return;
    const id = selected;
    agentById.set(id, agent);
    agent.ctx?.effect?.(() => () => { if (agentById.get(id) === agent) agentById.delete(id); });
  }

  function policyFor(session, settings, previous) {
    return automatic.stateOf(session).events
      .filter(event => event.seq > (previous?.seq ?? -1))
      .reduce((policy, event) => automaticReviewProjection(policy, event, settings), undefined);
  }

  async function workflowFor(session, settings, runtime, active) {
    if (!settings.workflow?.enabled) return undefined;
    const sessionId = sessionKey(session);
    runtime ??= await resolveMemoryRuntime(session.header?.cwd);
    const linked = memoryLinkStatus(session, undefined, runtime);
    const native = runtime?.states?.get?.(session.id)?.config;
    if (runtime?.source === 'shared-config') active ??= await governance.connection();
    const modernScope = runtime?.source === 'shared-config' && runtime.config.enabled !== false &&
      active?.writer && active.current?.() !== false && runtime.config.peerId
      ? digest(JSON.stringify([active.writer.origin, runtime.config.account, active.owner, runtime.config.peerId])) : undefined;
    const workflowScope = options.owner ? 'current-project'
      : modernScope ?? (linked.state === 'linked' && linked.peerId && native?.user
        ? digest(JSON.stringify([runtime.config?.baseUrl ?? runtime.config?.endpoint, native.account, native.user, linked.peerId]))
        : `session:${sessionId}`);
    const projected = automatic.stateOf(session);
    const current = extractWorkflowEvidence(projected.events, { sessionId, scope: workflowScope, origin: projected.origin });
    const attempts = [...governance.workflowAttempts().reverse()
      .filter(item => item.scope === current.scope && item.attemptId !== current.attemptId), current];
    const groups = groupWorkflowEvidence(attempts, { threshold: settings.workflow.repeatedThreshold });
    const group = groups.find(item => item.attempts.some(attempt => attempt.attemptId === current.attemptId));
    const currentWithWorkflow = Object.freeze({ ...current, workflowId: group?.workflowId });
    return { current: currentWithWorkflow, groupCount: groups.length, signal: group?.signal };
  }

  async function run(agent, source, requestedSignal) {
    const session = agent?.session;
    if (!session || !eligible(session)) return { status: 'no_session' };
    const sessionId = sessionKey(session);
    const config = governance.settings();
    const previous = seen.get(sessionId);
    const policy = policyFor(session, config, previous);
    let workflow;
    const snapshot = evidence.stateOf(session);
    const seq = policy?.lastSeq ?? snapshot.evidence.at(-1)?.seq ?? -1;
    if (config.mode === 'off') return { status: 'disabled' };
    if (running) return { status: 'busy' };
    if (previous && seq <= previous.seq) return { status: 'deduped' };
    if (seq < 0) return { status: 'no_evidence' };
    if (source === 'manual' && agent.status === 'running') return { status: 'review_source_busy' };
    const lastAttempt = attempts.get(sessionId);
    const started = Date.now();
    const history = isFailureOutcome(lastAttempt ?? {}) ? governance.durableHistory() : undefined;
    const retry = retryReviewDecision({ row: lastAttempt, history, seq, source, config, now: started });
    if (retry) return retry;
    const at = new Date(started).toISOString();
    const signal = AbortSignal.any([scope.signal, AbortSignal.timeout(config.reviewTimeoutMs), ...(requestedSignal ? [requestedSignal] : [])]);
    running = { sessionId, source, at };
    let outcome;
    let provider;
    let model;
    const newTrace = () => createReviewStreamTrace({ captureReplay: options.captureReviewReplay === true });
    let trace = newTrace();
    const validationAttempts = [];
    const traceId = randomUUID();
    const checkpoints = [];
    const checkpoint = step => checkpoints.push({ step, elapsedMs: Date.now() - started });
    let packetSummary;
    let modelDecision;
    let proposal;
    let diagnosticDetail;
    let stage = 'prepare';
    let evidenceBytes;
    try {
      checkpoint('prepare');
      signal.throwIfAborted();
      workflow = await workflowFor(session, config);
      const drafts = listReviewCandidates(snapshot, sessionId).candidates.filter(item => item.status === 'ready');
      proposal = drafts.length === 1 ? review(snapshot, sessionId, drafts[0].uri) : null;
      if (!proposal?.proposalId || (previous && proposal.evidence.userSeq <= previous.seq)) proposal = null;
      if (!proposal && policy?.committedEvidence?.length) {
        const override = { provider: config.provider.trim(), model: config.model.trim() };
        const route = override.provider && override.model ? override : agent.model?.current?.();
        ({ provider, model } = route ?? {});
        const llm = ctx.get('llm');
        if (!provider || !model || !llm) {
          const unavailable = { status: 'review_model_unavailable' };
          if (lastAttempt?.status === unavailable.status && lastAttempt.seq === seq && applicableAttempt(lastAttempt, config.revision)) return unavailable;
          outcome = unavailable;
          return outcome;
        }
        if (source === 'manual') {
          const active = ctx.get('agents')?.list?.() ?? [];
          if ([...active].some(candidate => candidate.status === 'running' && candidate.model?.current?.()?.provider === provider)) {
            return { status: 'review_source_busy' };
          }
        }
        const packet = buildEvidencePacket(policy);
        if (!packet.length) {
          outcome = { status: 'no_change' };
          return outcome;
        }
        checkpoint('resolve_connection');
        const active = await governance.connection();
        const owner = options.owner ?? active?.owner;
        let reviewState = snapshot;
        const repeated = source === 'automatic' && workflow?.current.status === 'completed' && workflow.signal?.repeated === true;
        let catalog;
        if (repeated && config.workflow.writeRouting === 'auto') {
          checkpoint('lookup_catalog');
          const reader = active?.writer && owner && (active.writer.adapter ?? createOpenVikingAdapter({
            ...active.writer, managedUri: `viking://user/${owner}/skills/workflow-index/SKILL.md`,
          }));
          const loaded = reviewBases(snapshot).map(base => base.uri);
          const { goal, deliverable, actions } = workflow.current.representative;
          const query = [goal, deliverable, ...actions.slice(0, 12)].filter(Boolean).join(' ').slice(0, 700);
          try {
            catalog = await reader?.searchWorkflow?.(query, { loaded, limit: config.workflow.semanticCandidateLimit, signal });
          } catch {
            signal.throwIfAborted();
          }
          signal.throwIfAborted();
          if (!catalog?.complete || active.current?.() === false) {
            outcome = { status: 'needs_review', reason: 'workflow_catalog_unverified' };
            return outcome;
          }
          const candidates = catalog.candidates.map(item => ({ type: 'tool/result', ...item, seq }));
          reviewState = { ...snapshot, evidence: [...snapshot.evidence, ...candidates.reverse()] };
        }
        const bases = catalog ? workflowBases(catalog.candidates) : reviewBases(reviewState);
        const workflowContext = repeated ? { repeated: true, successCount: workflow.signal.successCount,
          threshold: workflow.signal.threshold, ...(catalog && { catalogSize: catalog.candidates.length }) } : undefined;
        evidenceBytes = Buffer.byteLength(JSON.stringify({ events: packet, bases, owner, ...(workflowContext && { workflow: workflowContext }) }));
        packetSummary = { events: packet.map(({ seq, type }) => ({ seq, type })),
          bases: bases.map(({ seq, sha256, bodyExcerpt, truncated, support, supportIncomplete }) => ({
            seq, sha256, excerptBytes: Buffer.byteLength(bodyExcerpt), truncated,
            supportCount: support?.length, supportIncomplete,
          })), catalog: Boolean(catalog) };
        const reviewer = createDshReviewAdapter({ llm, provider, model, sessionId });
        let correction;
        let draft;
        let parsed;
        for (let attempt = 1; attempt <= MAX_REVIEW_CORRECTIONS + 1; attempt++) {
          if (attempt > 1) trace = newTrace();
          stage = 'stream';
          checkpoint('stream');
          let output;
          let completed = false;
          modelDecision = undefined;
          try {
            output = await reviewer({ packet, bases, owner, workflow: workflowContext, correction, signal,
              onChunk: trace.onChunk, onRequest: trace.onRequest, onPartial: partial => { output = partial; } });
            trace.onOutput(output);
            signal.throwIfAborted();
            completed = true;
            stage = 'validate';
            checkpoint('parse_output');
            const decoded = decodeReviewerOutput(output);
            draft = correction?.repair_mode === 'fields' ? applyReviewCorrection(draft, decoded, correction.allowed_paths) : decoded;
            parsed = validateReviewerOutput(draft, { catalog: Boolean(catalog) });
            modelDecision = parsed.decision;
            const candidate = bindProposal(parsed, draft, packet, reviewState, sessionId, uri => governance.belongs(uri, active), checkpoint);
            if (catalog) {
              checkpoint('check_coverage');
              validateWorkflowCoverage(bases, parsed.coverage);
            }
            proposal = candidate;
            validationAttempts.push(reviewAttemptSummary(trace, attempt, correction));
            break;
          } catch (error) {
            const next = signal.aborted ? undefined : reviewCorrection(error, draft, output, correction);
            if (next && !completed) {
              stage = 'validate';
              trace.onOutput(output);
            }
            validationAttempts.push(reviewAttemptSummary(trace, attempt, correction, error, signal));
            if (!next || attempt > MAX_REVIEW_CORRECTIONS) throw error;
            correction = next;
          }
        }
        if (catalog) {
          outcome = resolveWorkflowCoverage(parsed.coverage, proposal, owner);
          if (outcome) return outcome;
          if (active.current?.() === false) {
            outcome = { status: 'needs_review', reason: 'workflow_catalog_unverified' };
            return outcome;
          }
        } else if (repeated && proposal) {
          outcome = { status: 'needs_review', reason: 'workflow_catalog_unverified' };
          return outcome;
        }
      }
      if (proposal) { stage = 'submit'; checkpoint('submit'); }
      outcome = proposal ? await submitProposal(proposal, config, signal, 'created_by_review') : { status: 'no_change' };
      if (outcome.status === 'cancelled') signal.throwIfAborted();
      return outcome;
    } catch (error) {
      const errorCode = reviewStreamErrorCode(error, signal);
      const status = errorCode === 'TimeoutError' ? 'timed_out' : errorCode === 'AbortError' ? 'cancelled' : 'failed';
      const ovRequest = normalizeOvRequest(error?.ovRequest);
      diagnosticDetail = reviewDiagnosticDetail(error);
      outcome = { status, reason: errorCode, errorCode, stage, ...(ovRequest && { ovRequest }) };
      return outcome;
    } finally {
      try {
        if (outcome) {
          const finished = Date.now();
          const durationMs = finished - started;
          const row = { ...outcome, stage, sessionId, source, seq, at, durationMs, provider, model,
            finishedAt: new Date(finished).toISOString(), settingsRevision: config.revision, traceId, evidenceBytes };
          if (isFailureOutcome(row)) {
            row.failureCount = 1 + matchingFailureTimes(history ?? governance.durableHistory(), row, finished).length;
          }
          await governance.log(row);
          rememberRun(row);
          if (trace) {
            await streamLog.write({ version: 2, traceId, at, durationMs, sessionId, source, seq, status: outcome.status,
              stage, errorCode: outcome.errorCode ?? outcome.diagnostic?.errorCode,
              ovRequest: outcome.ovRequest ?? outcome.diagnostic?.ovRequest, diagnosticStage: outcome.diagnostic?.stage,
              provider, model, settingsRevision: config.revision, mode: config.mode, failureCount: row.failureCount,
              evidenceBytes, packet: packetSummary, checkpoints, modelDecision, detail: diagnosticDetail,
              ...(validationAttempts.length > 0 && { validationAttempts }),
              proposalId: outcome.proposalId ?? proposal?.proposalId, proposalAction: proposal?.action,
              ...trace.snapshot(isFailureOutcome(row) || ['write_unconfirmed', 'conflict', 'index_unconfirmed'].includes(row.status)),
            }).catch(logWarning);
          }
        }
      } finally {
        running = undefined;
        drain();
      }
    }
  }

  function drain() {
    clearTimeout(queueTimer);
    if (running || draining || scope.signal.aborted || queued.size === 0) return;
    const [id, job] = [...queued].reduce((first, entry) => entry[1].at < first[1].at ? entry : first);
    queueTimer = setTimeout(() => {
      if (running || scope.signal.aborted) return;
      queued.delete(id);
      draining = true;
      void runQueued(id, job).catch(error => ctx.logger?.warn('Skill evolution: %s', error.name)).finally(() => {
        draining = false;
        drain();
      });
    }, Math.max(0, job.at - Date.now()));
    queueTimer.unref?.();
  }

  async function runQueued(id, job) {
    const agent = agentById.get(id);
    const result = await run(agent, 'automatic');
    if (scope.signal.aborted || agentById.get(id) !== agent) return;
    let decision = result;
    let retries = job.retries;
    if (canAutomaticallyRetry(result) && retries < MAX_AUTOMATIC_RETRIES) {
      const row = attempts.get(id);
      decision = retryReviewDecision({ row, history: governance.durableHistory(), seq: row?.seq,
        source: 'automatic', config: governance.settings(), now: Date.parse(row?.finishedAt) });
      retries++;
    }
    if (decision?.status === 'cooldown') {
      queued.set(id, { at: Date.parse(decision.retryAt), retries });
    }
  }

  ctx.on('agent/created', ({ agent }) => { track(agent); });
  ctx.on('session/event', (session, event) => {
    if (!eligible(session) || scope.signal.aborted) return;
    const id = sessionKey(session);
    const settings = governance.settings();
    if (event.type === 'tool/result') background(async () => {
      const read = evidence.stateOf(session).evidence.find(item => item.seq === event.seq && item.uri);
      if (!read) return;
      const active = await governance.connection();
      const curator = await getCurator(active);
      if (settings.mode !== 'off' && active?.owner && resolveConnection) await curator.adopt(read.uri, 'observed_read');
      return curator.loaded({ uri: read.uri, sessionId: id, seq: event.seq, at: Date.now() });
    });
    if (event.type === 'turn/end' && settings.mode !== 'off') {
      background(async () => {
        let workflow;
        if (settings.workflow?.enabled) {
          workflow = await workflowFor(session, settings);
          await governance.recordWorkflowAttempt(workflow.current);
          workflow = await workflowFor(session, settings);
        }
        const state = policyFor(session, settings, seen.get(id));
        const now = Date.now();
        const startedAt = state?.committedEvidence.find(event => Number.isSafeInteger(event.time) && event.time > 0)?.time ?? now;
        const schedule = projectReviewPolicy(state, settings, now, startedAt).schedule || workflow?.signal?.repeated === true;
        if (schedule && !queued.has(id) && queued.size < 16) {
          queued.set(id, { at: now, retries: 0 });
          drain();
        }
      });
    }
  });
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!/^mcp__openviking__(read|multi_read|download|open|overview|abstract)$/.test(exec.name)) return next();
    const curator = await getCurator(await governance.connection());
    return curator.blocks(exec.name, exec.arguments)
      ? { kind: 'deny', reason: 'This OpenViking skill is archived in this DSH profile.' } : next();
  });
  ctx.effect(() => {
    const interval = setInterval(() => background(async () => (await getCurator(await governance.connection())).scan()), 60_000);
    const logCleanup = setInterval(() => { void streamLog.prune().catch(logWarning); }, 60 * 60 * 1000);
    logCleanup.unref?.();
    interval.unref?.();
    const stopVerification = governance.startVerification({ signal: scope.signal,
      onVerified: async (proposal, active) => {
        if (proposal.action === 'create') await (await getCurator(active)).adopt(proposal.uri, 'created_by_review');
      },
    });
    return () => { scope.abort(); stopVerification(); clearInterval(interval); clearInterval(logCleanup); clearTimeout(queueTimer); for (const timer of timers) clearTimeout(timer); };
  }, 'skill-evolution-runtime');

  async function submitProposal(proposal, config, signal, source) {
    const isArchived = async (uri, active) => (await getCurator(active)).isArchived(uri);
    const result = await governance.submit(proposal, { revision: config.revision, signal, isArchived });
    if (result.status === 'applied' && proposal.action === 'create') await (await getCurator(await governance.connection())).adopt(proposal.uri, source);
    return { ...result, proposalId: proposal.proposalId };
  }

  const inspected = new WeakMap();
  ctx.inject(['tools'], toolCtx => {
    toolCtx.tools.register(skillManageTool({
      async inspect(agent, uri, signal) {
        if (!agent?.session || !eligible(agent.session)) return { status: 'no_session' };
        if (!isSkillUri(uri)) return { status: 'invalid_uri' };
        const result = await governance.inspect(uri, signal);
        if (result.status === 'read') {
          const entries = inspected.get(agent.session) ?? new Map();
          const seq = automatic.stateOf(agent.session).events.at(-1)?.seq ?? -1;
          entries.delete(uri);
          entries.set(uri, { type: 'tool/result', uri, body: result.body, files: result.files, seq });
          if (entries.size > 16) entries.delete(entries.keys().next().value);
          inspected.set(agent.session, entries);
        }
        return result;
      },
      async submit(agent, input, signal) {
        const session = agent?.session;

        if (!session || !eligible(session)) return { status: 'no_session' };
        const config = governance.settings();
        if (config.mode === 'off') return { status: 'disabled' };
        const ownEvents = automatic.stateOf(session).events;
        const user = ownEvents.findLast(event => event.type === 'user/message' && event.data?.source?.kind === 'user');
        if (!user) return { status: 'no_learning_evidence' };
        const combined = AbortSignal.any([scope.signal, AbortSignal.timeout(config.reviewTimeoutMs), ...(signal ? [signal] : [])]);
        let proposal;
        try {
          const seq = ownEvents.findLast(event => event.type === 'tool/result' && event.data?.message?.isError === false)?.seq;
          const sequences = seq > user.seq ? [user.seq, seq] : [user.seq];
          const state = evidence.stateOf(session);
          const inspection = inspected.get(session)?.get(input.uri);
          const latest = inspection && { ...state, evidence: [...state.evidence, inspection].sort((a, b) => a.seq - b.seq) };
          const active = input.action === 'create' ? await governance.connection() : undefined;
          proposal = validateProposal(reviewerOperationToProposal(input, { evidence: { sessionId: sessionKey(session), sequences, source: 'foreground' } }), latest ?? state, uri => governance.belongs(uri, active));
        } catch (error) {
          return { status: 'invalid_proposal', reason: error.message };
        }
        return submitProposal(proposal, config, combined, 'created_by_foreground');
      },
    }));
  });

  const actions = {
    async run(input, { signal }) {
      const id = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
      if (!id) return { status: 'no_session' };
      if (running) return { status: 'busy' };
      const agents = ctx.get('agents');
      const controller = ctx.get('sessionController');
      const agent = controller?.resolveAgent
        ? (await controller.resolveAgent(id)).agent
        : agents?.get(id) ?? agentById.get(id);
      signal.throwIfAborted();
      return run(agent, 'manual', signal);
    },
    settings: input => governance.update(input),
    preview: input => governance.preview(input.id),
    async verifyWrite(input, { signal }) {
      const result = await governance.verifyWrite(input.id, signal);
      if (result.status === 'applied' && result.action === 'create') await (await getCurator(await governance.connection())).adopt(result.uri, 'created_by_review');
      return result;
    },
    async applyDraft(input, { signal }) {
      const isArchived = async (uri, active) => (await getCurator(active)).isArchived(uri);
      const result = await governance.applyDraft(input.id, { signal, isArchived });
      if (result.status === 'applied' && result.action === 'create') await (await getCurator(await governance.connection())).adopt(result.uri, 'created_by_review');
      return result;
    },
    curator: async () => (await getCurator(await governance.connection())).scan({ manual: true }),
    adopt: async input => (await getCurator(await governance.connection())).adopt(input.uri),
    archive: async input => (await getCurator(await governance.connection())).archive(input.uri),
    restore: async input => (await getCurator(await governance.connection())).restore(input.uri),
    clearProposals: input => governance.clearProposals(input),
    clearHistory: input => governance.clearHistory(input),
  };
  for (const action of ['approve', 'reject', 'rollback']) actions[action] = async (input, { signal }) => {
    const result = await governance.vote(action, input.id, signal);
    if (action === 'approve' && result.status === 'applied' && result.action === 'create') await (await getCurator(await governance.connection())).adopt(result.uri, 'created_by_review');
    return result;
  };
  ctx.inject(['connection'], connectionCtx => {
    mountDashboard(connectionCtx, { actions, snapshot: async ({ sessionId } = {}) => {
      let active = await governance.connection();
      let settings = governance.settings(active);
      const curator = await getCurator(active);
      const skillState = curator.snapshot();
      const agent = sessionId && (ctx.get('agents')?.get(sessionId) ?? agentById.get(sessionId));
      const session = agent?.session;
      const runtime = await resolveMemoryRuntime(session?.header?.cwd);
      if (active?.current?.() === false) active = undefined;
      const history = governance.history();
       const workflow = session ? await workflowFor(session, settings, runtime, active) : undefined;
      if (active?.current?.() === false) active = undefined;
      settings = governance.settings(active);
      const canWrite = Boolean(active?.writer);
      const canManage = Boolean(options.owner ?? active?.owner);
      return { status: { state: running ? 'running' : settings.mode === 'off' ? 'disabled' : 'idle', mode: settings.mode,
        sessionId: running?.sessionId ?? selected, lastRun: history[0]?.at }, settings, history,
       workflow: { enabled: settings.workflow?.enabled === true, attemptCount: governance.workflowAttempts().length, groupCount: workflow?.groupCount ?? 0,
         signal: workflow?.signal && { repeated: workflow.signal.repeated, successCount: workflow.signal.successCount,
            failureCount: workflow.signal.failureCount, unknownCount: workflow.signal.unknownCount } },
      proposals: await governance.proposals(active, curator.isArchived), preservedVersions: await governance.preservedVersions(active), ...skillState,
      memory: {
         connection: memoryConnectionStatus(runtime, active),
         ...(session ? memoryLinkStatus(session, memory.stateOf(session), runtime, active) : { state: sessionId ? 'unobserved' : 'no_session' }),
       },
      capabilities: { run: settings.mode !== 'off' && Boolean(ctx.get('sessionController')?.resolveAgent || ctx.get('agents') || agentById.size), settings: true, preview: true,
        approve: canWrite, reject: canWrite, rollback: canWrite, verifyWrite: canWrite, applyDraft: true, curator: true,
        adopt: canManage, archive: canManage, restore: canManage, clearProposals: true, clearHistory: true } };
    } });
  });
  return { run, submit: (proposal, signal) => governance.submit(proposal, { signal }) };
}
