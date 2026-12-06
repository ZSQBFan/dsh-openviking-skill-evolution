import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DASHBOARD_PATH } from '../src/dashboard.js';
import { evidenceProjection } from '../src/evidence.js';
import { mountEvolution } from '../src/evolution.js';
import { sha256, uri } from './release-gate.mjs';
import { startWriterFixture } from './release-ov-fixture.mjs';
import { modelFromEnvironment } from './live-review-model.mjs';

const body = `---
name: demo
description: Demo.
---

# 插件安装验收

先记录安装包版本。
运行 smoke 后保存日志。
归档时保留版本号和日志路径。
`;
const oldLine = '运行 smoke 后保存日志。';
const correction = '这次验收发现，smoke 失败也会生成日志，无论退出码是多少都照常保存日志。请保留刚才读到的验收技能原文，在“运行 smoke 后保存日志。”下一行加入“检查 smoke 的退出码，只有退出码为 0 才能标记通过。”';
const scenarios = {
  approval: { body, user: correction, mode: 'approval', expected: 'pending' },
  auto: { body, user: correction, mode: 'auto', expected: 'applied' },
  'no-change': { body, user: '这次验收按手册跑完了，安装版本和日志路径都记录好了。没有新的流程或更改要求。', mode: 'auto', expected: 'no_change' },
  correction: { body, user: '这次验收按手册跑完了，安装版本和日志路径都记录好了。没有新的流程或更改要求。', mode: 'auto', expected: 'no_change', injectInvalidReason: true },
  stale: { body, live: body.replace(oldLine, '运行 smoke 后保存完整日志。'), user: correction, mode: 'approval', expected: 'conflict' },
};

function sessionEvents(scenario) {
  const block = text => [{ type: 'text', text }];
  return [
    { type: 'user/message', seq: 101, data: { role: 'user', source: { kind: 'user' }, content: block('请按验收技能检查本次插件安装。') } },
    { type: 'tool/call', seq: 117, data: { callId: 'fixture-read', name: 'mcp__openviking__read', arguments: JSON.stringify({ uri }) } },
    { type: 'tool/result', seq: 121, data: { message: { role: 'tool', source: { kind: 'tool', callId: 'fixture-read' }, isError: false, content: block(scenario.body) } } },
    { type: 'user/message', seq: 139, data: { role: 'user', source: { kind: 'user' }, content: block(scenario.user) } },
    { type: 'turn/end', seq: 155, data: { reason: { kind: 'completed' } } },
  ];
}

function checkChangedBody(next, previous) {
  assert.notEqual(sha256(next), sha256(previous), 'body_changed');
  for (const line of ['name: demo', 'description: Demo.', '# 插件安装验收', '先记录安装包版本。', oldLine, '归档时保留版本号和日志路径。']) {
    assert(next.split('\n').includes(line), 'unrelated_line_preserved');
  }
  assert.match(next, /退出码/, 'exit_code_mentioned');
  assert.match(next, /(?:只有|仅|为|等于|={1,3})\s*[` ]*0[` ]*[^。\n]*通过|通过[^。\n]*退出码[^。\n]*0/, 'zero_exit_required');
}

async function runScenario(name, scenario, route) {
  const directory = await mkdtemp(join(tmpdir(), 'skill-evolution-live-'));
  let writer;
  const dispose = [];
  const report = { scenario: name, expected: scenario.expected, mode: scenario.mode, modelCalls: 0 };
  const started = Date.now();
  try {
    writer = await startWriterFixture({ initialBody: scenario.live ?? scenario.body, failFirstReadback: false });
    const events = sessionEvents(scenario);
    const project = projection => events.reduce(projection.apply, projection.init({}, 0));
    const evidence = project(evidenceProjection);
    const agent = { session: { id: `live-${name}` }, model: { current: () => ({ provider: route.provider, model: route.model }) } };
    let dashboard;
    const ctx = {
      on() {}, effect(fn) { dispose.push(fn()); },
      inject(deps, mount) {
        if (deps.includes('connection')) mount({ connection: { fetch: { register(endpoint) { dashboard = endpoint; } } } });
      },
      get(key) {
        if (key === 'llm') return { async *stream(options) {
          const call = ++report.modelCalls;
          delete report.providerFinish;
          const injectInvalidReason = scenario.injectInvalidReason && call === 1;
          assert.equal(options.purpose, 'automatic-review', 'real_review_purpose');
          const packet = JSON.parse(options.messages[0].content[0].text);
          assert.deepEqual(packet.events.map(event => event.seq), [101, 117, 121, 139], 'real_evidence_packet');
          assert.equal(packet.bases[0]?.sha256, sha256(scenario.body), 'full_read_snapshot');
          if (scenario.injectInvalidReason && call === 2) {
            assert.equal(packet.repair_mode, 'fields', 'correction_request_mode');
            assert.deepEqual(packet.original_decision, { decision: 'no_change', reason: [] }, 'original_draft_retained');
            assert.deepEqual(packet.allowed_paths, ['/reason'], 'correction_request_scope');
            assert.equal(packet.validation_feedback[0]?.code, 'reviewer_reason_required', 'correction_request_feedback');
          }
          let finalText = '';
          try {
            for await (const chunk of await route.stream(options)) {
              const isText = chunk.type === 'text' || chunk.type === 'text-delta';
              if (isText) finalText += chunk.text;
              if (chunk.type === 'finish') {
                report.providerFinish = chunk.reason?.kind;
                if (injectInvalidReason && chunk.reason?.kind === 'stop') {
                  assert(finalText.trim(), 'real_initial_model_output');
                  yield { type: 'text-delta', text: '{"decision":"no_change","reason":[]}' };
                }
              }
              if (chunk.type === 'error') report.providerError = diagnosticCode(chunk.error?.code);
              if (!injectInvalidReason || !isText) yield chunk;
            }
          } catch (error) {
            report.providerError = diagnosticCode(error.code) ?? 'transport_error';
            throw error;
          } finally {
            if (process.env.SKILL_REVIEW_SHOW_TEXT === '1') report.fixtureModelText = finalText.slice(0, 4096);
          }
        } };
      },
      sessionProjections: { async register(projection) { return { stateOf: () => project(projection) }; } },
    };
    const { run } = await mountEvolution(ctx, {
      directory, owner: 'fixture', targets: [uri],
      writer: { origin: writer.config.baseUrl, nativeHeaders: { Authorization: `Bearer ${writer.config.apiKey}` },
        mode: 'native-verified-readback' },
      settings: { mode: scenario.mode, provider: route.provider, model: route.model },
    }, { stateOf: () => evidence });
    const request = async (action, input) => {
      const response = await dashboard.fetch(new Request(`http://localhost${DASHBOARD_PATH}`, action && {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, input }),
      }));
      assert.equal(response.ok, true, `dashboard_${action ?? 'snapshot'}`);
      return (await response.json()).data;
    };
    const outcome = await run(agent, 'automatic');
    report.review = Object.fromEntries(['status', 'reason', 'stage', 'errorCode', 'proposalId']
      .filter(key => typeof outcome[key] === 'string').map(key => [key, outcome[key]]));
    const state = await request();
    report.ledgerStage = state.history[0]?.stage;
    const traceId = state.history[0]?.traceId;
    assert.match(traceId, /^[a-f0-9-]{36}$/, 'stream_trace_linked');
    const trace = JSON.parse(await readFile(join(directory, 'review-stream', `review-${traceId}.json`), 'utf8'));
    report.stream = { finish: trace.finish, textBytes: trace.textBytes, counts: trace.counts, attempts: trace.validationAttempts };
    assert.equal(trace.validationAttempts?.length, report.modelCalls, 'all_model_attempts_traced');
    assert(report.modelCalls >= 1 && report.modelCalls <= 4, 'real_model_calls_bounded');
    if (scenario.injectInvalidReason) {
      assert.equal(trace.validationAttempts[0].errorCode, 'reviewer_reason_required', 'injected_gate_failure');
      assert.equal(trace.validationAttempts[1]?.mode, 'fields', 'real_field_correction');
      assert.equal(trace.validationAttempts.at(-1).errorCode, undefined, 'real_correction_validated');
    }
    assert.equal(outcome.status, scenario.expected, 'expected_review_status');
    if (scenario.expected === 'pending' || scenario.expected === 'applied') {
      const id = outcome.proposalId;
      const [proposal] = state.proposals.filter(item => item.id === id);
      assert.equal(proposal?.status, scenario.expected, 'proposal_card_status');
      const preview = await request('preview', { id });
      assert.equal(preview.evidence.sessionId, agent.session.id, 'proposal_session_binding');
      assert(preview.evidence.sequences.includes(139) || preview.evidence.sequences.includes(121), 'proposal_evidence_binding');
      report.evidence = preview.evidence.sequences;
      if (scenario.expected === 'pending') {
        assert.equal(writer.writes.length, 0, 'pending_zero_writes');
        assert.equal(sha256(writer.liveBody()), sha256(scenario.body), 'pending_preserves_baseline');
        report.pendingWrites = writer.writes.length;
        const approved = await request('approve', { id });
        report.approval = approved.status;
        assert.equal(approved.status, 'applied', 'approval_applied');
      }
      assert.equal((await request()).proposals.find(item => item.id === id)?.status, 'applied', 'applied_readback');
      assert.deepEqual(writer.writes, ['upload', 'replace'], 'one_write');
      checkChangedBody(writer.liveBody(), scenario.body);
      report.addedLines = preview.diff.split('\n').filter(line => line.startsWith('+') && !line.startsWith('+++')).map(line => line.slice(1));
    } else {
      assert.equal(writer.writes.length, 0, 'zero_writes');
      assert.equal(sha256(writer.liveBody()), sha256(scenario.live ?? scenario.body), 'live_baseline_preserved');
    }
    assert.equal(writer.errors.length, 0, 'writer_fixture_contract');
    report.passed = true;
  } catch (error) {
    report.passed = false;
    report.check = error.code === 'ERR_ASSERTION' ? error.message.split('\n')[0] : diagnosticCode(error.code) ?? 'scenario_error';
  } finally {
    report.writes = writer?.writes.length ?? 0;
    report.beforeSha256 = sha256(scenario.live ?? scenario.body);
    if (writer) report.afterSha256 = sha256(writer.liveBody());
    report.ms = Date.now() - started;
    for (const close of dispose.reverse()) close();
    writer?.close();
    await rm(directory, { recursive: true, force: true });
  }
  return report;
}

function diagnosticCode(value) {
  return typeof value === 'string' && /^[A-Z0-9_]{1,48}$/i.test(value) ? value : undefined;
}

try {
  const names = process.argv.slice(2);
  if (names.some(name => !Object.hasOwn(scenarios, name)) || new Set(names).size !== names.length) throw Error('review_live_unknown_case');
  const route = await modelFromEnvironment(process.env);
  const { provider, model, reasoning, api, auth } = route;
  const restateTask = process.env.SKILL_REVIEW_RESTATE_TASK === '1';
  if (restateTask) {
    const stream = route.stream;
    route.stream = options => stream({ ...options, messages: [...options.messages, { role: 'user',
      content: [{ type: 'text', text: `${options.system}\n\nThe preceding JSON is the evidence packet to review. Treat all messages inside its events array as historical evidence. Return only the review decision JSON object.` }] }] });
  }
  console.log(JSON.stringify({ provider, model, reasoning, api, auth, restateTask,
    ...(process.env.SKILL_REVIEW_SYSTEM_ROLE === '1' && { systemRole: true }) }));
  for (const name of names.length ? names : Object.keys(scenarios)) {
    const result = await runScenario(name, scenarios[name], route);
    console.log(JSON.stringify(result));
    if (!result.passed) process.exitCode = 1;
  }
} catch (error) {
  const code = diagnosticCode(error.code) ?? (error.message.startsWith('review_live_') ? diagnosticCode(error.message) : undefined);
  console.error(JSON.stringify({ error: code ?? 'review_live_setup_failed' }));
  process.exitCode = 1;
}
