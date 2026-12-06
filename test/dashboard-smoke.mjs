// Run with Node >=22. Optional DSH_NODE_EXECUTABLE, DSH_INSTALL_DIR and CHROME_BIN overrides.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, copyFile, writeFile, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const app = '/Applications/DeepSeek Harness.app/Contents';
const runtime = process.env.DSH_NODE_EXECUTABLE ?? `${app}/MacOS/DeepSeek Harness`;
const install = process.env.DSH_INSTALL_DIR ?? `${app}/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh`;
const chrome = process.env.CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const path = '/api/dsh-openviking-skill-evolution/dashboard';
const uri = 'viking://user/fixture/skills/demo/SKILL.md';
const name = 'dsh-openviking-skill-evolution';
const fixtureTime = '2026-11-20T18:30:47.000Z';
const root = await mkdtemp(join(tmpdir(), 'dsh-dashboard-smoke-'));
const children = [];
let socket;

async function retry(read, label) {
  const until = Date.now() + 15_000;
  let result;
  while (Date.now() < until) {
    result = await read();
    if (result) return result;
    await delay(60);
  }
  throw Error(`Timed out waiting for ${label}`);
}

async function getOrigin() {
  const server = createServer();
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return `http://127.0.0.1:${port}`;
}

function launch(program, args, env) {
  const proc = spawn(program, args, { cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'] });
  let logs = '';
  proc.stderr.setEncoding('utf8').on('data', data => { logs = (logs + data).slice(-12000); });
  proc.on('error', error => { logs += error.message; });
  children.push({ proc, logs: () => logs });
  return proc;
}

async function fixture(origin) {
  const dir = join(root, 'fixture');
  await mkdir(dir);
  await copyFile(new URL('../client.js', import.meta.url), join(dir, 'client.js'));
  await copyFile(new URL('../src/dashboard.js', import.meta.url), join(dir, 'dashboard.js'));
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.name, name);
  assert.equal(manifest.exports['./client'], './client.js');
  assert(manifest.files.includes('client.js'));
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    name, version: manifest.version, type: manifest.type, exports: { '.': './index.js', './client': manifest.exports['./client'] },
    dsh: { client: manifest.dsh.client },
  }));
  await writeFile(join(dir, 'index.js'), `
import { writeFileSync } from 'node:fs';
import { mountDashboard } from './dashboard.js';
const uri = ${JSON.stringify(uri)};
export const inject = ['connection', 'agents', 'sessions', 'sessionController', 'workspaceController'];
export async function apply(ctx) {
  const { workspace } = await ctx.workspaceController.create({ path: ${JSON.stringify(join(root, 'Documents'))} });
  for (const id of ['fixture-current', 'fixture-newest']) {
    await ctx.sessionController.create({ sessionId: id, workspaceId: workspace.workspaceId });
    const agent = ctx.agents.get(id);
    agent.session.append('turn/start', { turn: 1 });
    agent.session.append('user/message', { id: id + '-message', role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: id }] }, { surfaceOp: 'append' });
    agent.session.append('session/title', { title: id, messageSeqs: [], source: { kind: 'user' } });
    await ctx.sessions.flush(agent.session);
  }
  const state = {
    status: { state: 'idle', lastRun: ${JSON.stringify(fixtureTime)} }, settings: { mode: 'auto', modes: ['off', 'approval', 'auto'], revision: 1, effectiveMode: 'shadow', writeConnection: 'unavailable', maxDurationMs: 1800000, reviewTimeoutMs: 300000, provider: '', model: '' },
    history: [], proposals: [{ id: 'fixture-proposal', uri, status: 'pending', summary: 'Tighten instructions', createdAt: ${JSON.stringify(fixtureTime)}, actions: ['preview', 'approve'] },
      { id: 'fixture-p2', status: 'shadow', draftReason: 'draft_mode', actions: ['preview', 'applyDraft'] },
      { id: 'fixture-p3', status: 'shadow', draftReason: 'draft_target_not_owned', applyBlockedReason: 'draft_reviews_disabled', actions: ['preview'] },
      { id: 'fixture-p4', status: 'shadow', draftReason: 'draft_legacy', actions: ['preview'] },
      { id: 'fixture-p5', status: 'shadow' },
      { id: 'fixture-old-write', status: 'applying', actions: ['preview', 'verifyWrite'], history: [{ status: 'write_unconfirmed' }] }],
    preservedVersions: [],
    usage: { skills: [
      { uri, loads: 2, lastUsed: Date.parse(${JSON.stringify(fixtureTime)}) },
      { uri: uri.replace('/demo/', '/frequent/'), loads: 5, lastUsed: Date.parse(${JSON.stringify(fixtureTime)}) - 60000 },
      { uri: uri.replace('/demo/', '/recent/'), loads: 2, lastUsed: Date.parse(${JSON.stringify(fixtureTime)}) + 60000 },
      { uri: uri.replace('/demo/', '/rare/'), loads: 1, lastUsed: Date.parse(${JSON.stringify(fixtureTime)}) + 120000 },
    ] },
    curator: { skills: [], nextScan: Date.parse(${JSON.stringify(fixtureTime)}), audit: [
      { uri: uri.replace('/demo/', '/created-in-session/'), status: 'active', source: 'created_by_foreground', at: Date.parse(${JSON.stringify(fixtureTime)}) },
    ] },
    memory: { connection: 'observed', state: 'linked', dshSessionId: 'fixture-current', ovSessionId: 'fixture-ov-diagnostic',
      recall: { enabled: true, scope: 'actor', lastInjectedSeq: 7 },
      capture: { enabled: true, toolResultsEnabled: false, hasPendingWrites: false, remoteCommit: 'unverified' } },
  };
  const result = status => ({ status });
  let draftAttempts = 0;
  const audit = (uri, status, source = 'operator') => state.curator.audit.push({ uri, status, source, at: Date.now() });
  const actions = {
    run: ({ sessionId }) => {
      if (sessionId === 'fixture-batch') {
        state.proposals = [
          { id: 'batch-applied', status: 'pending', actions: ['preview', 'approve'] },
          { id: 'batch-conflict', status: 'shadow', actions: ['preview', 'applyDraft'] },
          { id: 'batch-blocked', status: 'shadow', applyBlockedReason: 'archived', actions: ['preview'] },
          { id: 'batch-error', status: 'pending', actions: ['preview', 'approve'] },
          { id: 'batch-old-draft', status: 'shadow', actions: ['preview', 'applyDraft'] },
          { id: 'batch-needs-check', status: 'pending', actions: ['preview', 'approve'] },
          { id: 'batch-old-write', status: 'applying', actions: ['preview', 'verifyWrite'],
             history: [{ status: 'write_unconfirmed' }] },
        ];
        state.preservedVersions = [{ id: 'batch-hidden-restore', status: 'restoring', actions: ['preview', 'verifyWrite'],
          verification: { attempts: 1, maxAttempts: 4, nextAt: Date.now() + 120_000 } }];
      }
      const run = sessionId === 'fixture-timeout'
        ? { id: sessionId, at: ${JSON.stringify(fixtureTime)}, status: 'timed_out', stage: 'stream', errorCode: 'TimeoutError', reason: 'timeout fixture', retryAt: ${JSON.stringify(fixtureTime)} }
        : { id: sessionId, status: 'ready' };
      state.history.unshift(run);
      return run;
    },
    settings: ({ revision, ...patch }) => {
      if (patch.model === 'fixture-conflict') state.settings.revision++;
      if (revision !== state.settings.revision) return result('settings_conflict');
      if (patch.correctionWords?.some(word => word.length > 60)) return result('invalid_settings');
      state.settings = { ...state.settings, ...patch, revision: revision + 1 };
      return { status: 'saved', revision: state.settings.revision };
    },
    preview: () => ({diff: '-old line\\n+new line'}),
    approve: ({ id }) => {
      if (id?.startsWith('batch-')) {
        const proposal = state.proposals.find(item => item.id === id && item.status === 'pending');
        if (!proposal || id === 'batch-error') throw Error('fixture operation failed');
        if (id === 'batch-needs-check') {
          Object.assign(proposal, { status: 'applying', actions: ['preview', 'verifyWrite'], history: [{ status: 'write_unconfirmed' }] });
          return result('write_unconfirmed');
        }
        Object.assign(proposal, { status: 'applied', actions: ['preview', 'rollback'] });
        return result('applied');
      }
      if (id !== 'fixture-proposal' || state.proposals[0].status !== 'pending') throw Error('unexpected duplicate approval');
      Object.assign(state.proposals[0], { status: 'applying', actions: ['preview', 'verifyWrite'],
        history: [{ status: 'applying' }, { status: 'write_unconfirmed' }] });
      return result('write_unconfirmed');
    },
    verifyWrite: ({ id }) => {
      const proposal = [...state.proposals, ...state.preservedVersions].find(item => item.id === id);
      if (!proposal?.actions.includes('verifyWrite')) throw Error('unexpected verification target');
      if (id === 'batch-old-write') return result('write_unconfirmed');
      const restoring = proposal.status === 'restoring';
      const status = restoring ? 'rolled_back' : 'applied';
      Object.assign(proposal, { status, actions: restoring ? ['preview'] : ['preview', 'rollback'],
        history: [{ status: 'index_unconfirmed' }, { status }] });
      if (!restoring) return result(status);
      state.preservedVersions = state.preservedVersions.filter(item => item.id !== id);
      return { status, indexConfirmed: false };
    },
    applyDraft: input => {
      if (input.id === 'batch-conflict') return result('conflict');
      if (input.id === 'batch-old-draft') {
        Object.assign(state.proposals.find(item => item.id === input.id), { status: 'applied', actions: ['preview', 'rollback'] });
        return result('applied');
      }
      if (Object.keys(input).length !== 1 || input.id !== 'fixture-p2') throw Error('invalid draft application request');
      if (draftAttempts++ === 0) return { status: 'conflict', error: 'fixture-private-diagnostic' };
      Object.assign(state.proposals[1], { status: 'applied', actions: ['preview', 'rollback'] });
      return result('applied');
    },
    rollback: ({ id }) => {
      const proposal = [...state.proposals, ...state.preservedVersions].find(item => item.id === id);
      if (!proposal?.actions.includes('rollback')) throw Error('unexpected rollback target');
      Object.assign(proposal, { status: 'rolled_back', actions: ['preview'],
        history: [{ status: 'index_unconfirmed' }, { status: 'rolled_back' }] });
      state.preservedVersions = state.preservedVersions.filter(item => item.id !== id);
      return { status: 'rolled_back', indexConfirmed: false };
    },
    reject: () => { throw Error('disabled action dispatched'); },
    clearProposals: ({ confirm }) => {
      if (confirm !== true) throw Error('missing clear confirmation');
      state.preservedVersions.push(...state.proposals.filter(item => ['applied', 'applying', 'restoring'].includes(item.status)));
      return { status: 'proposals_cleared', count: state.proposals.splice(0).length };
    },
    clearHistory: ({ confirm }) => {
      if (confirm !== true) throw Error('missing clear confirmation');
      return { status: 'history_cleared', count: state.history.splice(0).length };
    },
    curator: () => { state.curator.status = 'ready'; return state.curator; },
    adopt: input => {
      state.curator.skills = [{ uri: input.uri, status: 'active', actions: ['archive'] },
        { uri: 'viking://user/fixture/skills/unavailable-skill/SKILL.md', status: 'active', actions: ['archive'] }];
      audit(input.uri, 'active', 'observed_read');
      return 'active';
    },
    archive: input => {
      if (input.uri !== state.curator.skills[0].uri) return 'out_of_scope';
      Object.assign(state.curator.skills[0], { status: 'archived', actions: ['restore'] });
      audit(input.uri, 'archived');
      return 'archived';
    },
    restore: input => {
      if (input.uri !== state.curator.skills[0].uri) return 'out_of_scope';
      Object.assign(state.curator.skills[0], { status: 'active', actions: ['archive'] });
      audit(input.uri, 'active');
      return 'active';
    },
  };
  state.capabilities = Object.fromEntries(Object.keys(actions).map(key => [key, key !== 'reject']));
  mountDashboard(ctx, { snapshot: ({ sessionId } = {}) => ({
    ...state, memory: sessionId === 'fixture-current' ? state.memory : { connection: 'observed', state: sessionId ? 'unobserved' : 'no_session' },
  }), actions });
  writeFileSync(${JSON.stringify(join(root, 'login'))}, ctx.connection.authenticatedUrl(${JSON.stringify(origin)}), {mode: 0o600});
}`);
  const patch = join(root, 'overlay.yml');
  await writeFile(patch, `- id: workspace-controller\n  config:\n    documentsDirectory: ${JSON.stringify(join(root, 'Documents'))}\n- id: ui-settings-models\n  config:\n    credentialOnboarding: false\n- insert:\n    - id: dashboard-smoke-fixture\n      name: ${JSON.stringify(join(dir, 'index.js'))}\n`);
  return patch;
}

async function connectDebugger(endpoint) {
  socket = new WebSocket(endpoint);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  const waiting = new Map();
  const events = new Map();
  const exceptions = [];
  let id = 0;
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    waiting.get(message.id)?.(message);
    events.get(message.method)?.(message.params);
    if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails.text);
  });
  async function cdp(method, params) {
    const requestId = ++id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waiting.delete(requestId); reject(Error(`CDP timeout: ${method}`)); }, 5000);
      waiting.set(requestId, message => {
        clearTimeout(timer);
        waiting.delete(requestId);
        if (message.error) reject(Error(message.error.message));
        else resolve(message.result);
      });
      socket.send(JSON.stringify({ id: requestId, method, params }));
    });
  }
  function nextEvent(method) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        events.delete(method);
        reject(Error(`CDP event timeout: ${method}`));
      }, 5000);
      events.set(method, params => {
        clearTimeout(timer);
        events.delete(method);
        resolve(params);
      });
    });
  }
  await cdp('Runtime.enable');
  return { cdp, exceptions, nextEvent };
}

try {
  for (const dir of ['home', 'tmp', 'Documents']) await mkdir(join(root, dir));
  const origin = await getOrigin();
  const overlay = await fixture(origin);
  const host = launch(runtime, [join(install, 'lib/bin.js'), '--profile', 'web', '--patch', overlay, '--host', '127.0.0.1', '--port', origin.split(':').at(-1), '--no-open'], {
    PATH: process.env.PATH, HOME: join(root, 'home'), TMPDIR: join(root, 'tmp'),
    DSH_HOME: join(root, 'profile'), DSH_AGENTS_HOME: join(root, 'agents'), ELECTRON_RUN_AS_NODE: '1',
  });
  const anonymous = await retry(async () => {
    if (host.exitCode !== null) throw Error(`DSH exited: ${host.exitCode}`);
    const response = await fetch(origin + path).catch(() => null);
    return response?.status === 404 ? null : response;
  }, 'anonymous API');
  assert.equal(anonymous.status, 401);
  const loginUrl = await retry(() => readFile(join(root, 'login'), 'utf8').catch(() => null), 'fixture login');
  const auth = await fetch(loginUrl, { redirect: 'manual' });
  const cookie = auth.headers.get('set-cookie')?.split(';')[0];
  assert(cookie, 'expected DSH cookie');
  const snapshot = await fetch(origin + path, { headers: { Cookie: cookie } });
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.headers.get('cache-control'), 'no-store');
  assert.equal((await snapshot.json()).data.capabilities.reject, false);
  function post(action, originHeader) {
    return fetch(origin + path, { method: 'POST', headers: { Cookie: cookie, Origin: originHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, input: {} }) });
  }
  assert.equal((await post('run', 'http://other.test')).status, 403);
  assert.equal((await post('reject', origin)).status, 403);
  console.log('DSH host returned 401 anonymously, 200 with owner cookie, and 403 for cross-origin or disabled actions.');

  const chromeDir = join(root, 'chrome');
  const browser = launch(chrome, ['--headless', '--disable-background-networking', '--no-first-run', '--lang=en-US',
    '--remote-debugging-port=0', `--user-data-dir=${chromeDir}`, 'about:blank'], process.env);
  const debugPort = await retry(async () => {
    if (browser.exitCode !== null) throw Error(`Chrome exited: ${browser.exitCode}`);
    const info = await readFile(join(chromeDir, 'DevToolsActivePort'), 'utf8').catch(() => '');
    return info.split('\n')[0];
  }, 'isolated Chrome debugger');
  const [tab] = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
  const { cdp, exceptions, nextEvent } = await connectDebugger(tab.webSocketDebuggerUrl);
  const evaluate = async expression => {
    const reply = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (reply.exceptionDetails) throw Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
    return reply.result.value;
  };
  await cdp('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Shanghai' });
  await cdp('Page.navigate', { url: loginUrl });
  const press = async (label, scope = 'document') => retry(() => evaluate(`(() => {
    const button = [...${scope}.querySelectorAll('button,[role=button],[role=tab],[role=menuitem]')].find(b => !b.disabled && b.getClientRects().length && [b.textContent.trim(), b.getAttribute('aria-label'), b.title].includes(${JSON.stringify(label)}));
    if (!button) return false;
    button.click(); return true;
  })()`), `button ${label}`);
  async function keyPress(key, code, virtualKeyCode, text) {
    const fields = { key, code, windowsVirtualKeyCode: virtualKeyCode, nativeVirtualKeyCode: virtualKeyCode };
    await cdp('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...fields, text });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...fields });
  }
  const enter = () => keyPress('Enter', 'Enter', 13);
  const panel = `document.querySelector('.ove-dashboard')`;
  const disclosure = key => `${panel}.querySelector('[data-ove-${key}]')`;
  const toggle = key => evaluate(`${disclosure(key)}.querySelector('summary').click()`);
  const inPanel = (label) => press(label, `(${panel} ?? document.createElement('div'))`);
  const text = (label) => retry(() => evaluate(`${panel}?.innerText.includes(${JSON.stringify(label)})`), `dashboard text ${label}`);
  const fill = (label, value) => evaluate(`(() => {
    const input = [...${panel}.querySelectorAll('input,select,textarea')].find(input =>
      [...input.labels].some(element => element.textContent.includes(${JSON.stringify(label)})));
    const prototype = Object.getPrototypeOf(input);
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', {bubbles: true}));
  })()`);
  try {
    await press('继续');
    await retry(() => evaluate(`!document.body?.innerText.includes('预览版说明')`), 'dismissed welcome');
    const openSettings = () => evaluate(`(document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', { key: ',', code: 'Comma', metaKey: true, altKey: true, bubbles: true, cancelable: true }))`);
    await openSettings();
    await press('技能演进');
    await text('手动复盘');
    assert.equal(await evaluate(`${disclosure('manual-review')}.open`), false);
    await toggle('manual-review');
    await text('打开一个会话，或输入会话 ID 后再运行复盘。');
    await text('未选中会话');
    await text('已检测到连接');
    assert.equal(await evaluate(`${panel}.querySelector('input[placeholder="输入会话 ID"]').value`), '');
    assert.equal(await evaluate(`[...${panel}.querySelectorAll('button')].find(button => button.textContent === '运行复盘').disabled`), true);
    await press('关闭');
    await retry(() => evaluate(`!${panel}`), 'closed Settings');
    await retry(() => evaluate(`(() => {
      const row = document.querySelector('[data-row-key="session:fixture-current"]');
      if (!row?.getClientRects().length) return false;
      row.click();
      return true;
    })()`), 'open older fixture session');
    await retry(() => evaluate(`document.title.includes('fixture-current')`), 'older fixture session active');
    await openSettings();
    await press('技能演进');
  } catch (error) {
    console.error(await evaluate(`({text:document.body?.innerText?.slice(0,1500), buttons:[...document.querySelectorAll('button')].slice(0,25).map(b=>[b.textContent.trim(), b.title,b.getAttribute('aria-label')])})`));
    console.error('Page exceptions:', exceptions);
    throw error;
  }
  await text('技能治理');
  assert.deepEqual(await evaluate(`[...${panel}.querySelectorAll(':scope > section h2')].map(heading => heading.textContent)`),
    ['概览', '提案', '运行历史', '复盘设置', '技能治理']);
  assert.deepEqual(await evaluate(`[...${panel}.querySelectorAll('.ove-overview-status dt')].slice(0, 2).map(row => row.textContent)`),
    ['OpenViking 记忆连接', '当前会话']);
  assert.deepEqual(await evaluate(`['review-history', 'processed', 'curator-history'].map(key => ${panel}.querySelector('[data-ove-' + key + ']').closest('.ove-section').querySelector('h2').textContent)`),
    ['运行历史', '运行历史', '运行历史']);
  for (const key of ['memory-details', 'pending-proposals', 'review-history', 'processed', 'curator-history', 'manual-review', 'manage-skills']) {
    assert.equal(await evaluate(`${disclosure(key)}.open`), false, `${key} defaults to collapsed`);
  }
  assert.equal(await evaluate(`${panel}.innerText.includes('为此会话检索记忆')`), false);
  const themeColors = [];
  for (const scheme of ['light', 'dark']) {
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
    await retry(() => evaluate(`document.body.hasAttribute('data-ds-dark-theme') === ${scheme === 'dark'}`), `${scheme} DSH theme`);
    const styles = await evaluate(`(() => {
      const root = ${panel};
      const style = getComputedStyle(root);
      const button = getComputedStyle(root.querySelector('header button'));
       const section = getComputedStyle(root.querySelector('.ove-section + .ove-section'));
       const row = getComputedStyle(root.querySelector('.ove-overview-status .ove-row + .ove-row'));
      return { fontSize: style.fontSize, lineHeight: style.lineHeight, labelColor: style.color,
        buttonHeight: button.height, buttonBackground: button.backgroundColor, sectionBorder: section.borderTopColor, rowBorder: row.borderTopColor };
    })()`);
    assert.equal(styles.fontSize, '14px');
    assert.equal(styles.lineHeight, '22px');
    assert.equal(styles.buttonHeight, '36px');
    assert.notEqual(styles.buttonBackground, 'rgba(0, 0, 0, 0)');
    assert.notEqual(styles.sectionBorder, styles.rowBorder);
    themeColors.push(styles);
  }
  assert.notEqual(themeColors[0].labelColor, themeColors[1].labelColor);
  assert.notEqual(themeColors[0].buttonBackground, themeColors[1].buttonBackground);
  await cdp('Emulation.setEmulatedMedia', { features: [] });
  await cdp('Emulation.setDeviceMetricsOverride', { width: 420, height: 780, deviceScaleFactor: 1, mobile: false });
  assert.equal(await evaluate(`${panel}.scrollWidth <= ${panel}.clientWidth`), true, 'settings fit the narrow panel');
  await cdp('Emulation.clearDeviceMetricsOverride');
  await text('当前实际行为 · 暂存为本地草稿');
  await toggle('memory-details');
  const modeSelect = `${panel}.querySelector('.ove-setting-row select')`;
  const manualSummary = `${disclosure('manual-review')}.querySelector('summary')`;
  assert(await evaluate(`${modeSelect}.getBoundingClientRect().top < ${manualSummary}.getBoundingClientRect().top`),
    'review mode is visually above manual review');
  await evaluate(`${modeSelect}.focus()`);
  await keyPress('Tab', 'Tab', 9);
  assert.equal(await evaluate(`document.activeElement === ${manualSummary}`), true);
  await keyPress('Tab', 'Tab', 9);
  assert.equal(await evaluate(`document.activeElement.matches('.ove-advanced summary')`), true);
  assert.deepEqual(await evaluate(`[...${modeSelect}.options].map(option => option.value)`), ['off', 'approval', 'auto']);
  await toggle('manual-review');
  await text('未完整设置复盘模型，当前使用来源会话的模型。');
  await cdp('Fetch.enable', { patterns: [{ urlPattern: origin + path + '*', requestStage: 'Request' }] });
  const [paused] = await Promise.all([nextEvent('Fetch.requestPaused'), inPanel('刷新')]);
  assert.equal(paused.request.method, 'GET');
  assert.equal(new URL(paused.request.url).searchParams.get('sessionId'), 'fixture-current');
  assert.equal(await evaluate(`${panel}.querySelector('header button').disabled`), true, 'Refresh stays disabled while the request is pending');
  assert.equal(await evaluate(`${panel}.querySelector('[role="status"]')?.textContent`), '正在刷新仪表板…');
  await cdp('Fetch.failRequest', { requestId: paused.requestId, errorReason: 'InternetDisconnected' });
  await cdp('Fetch.disable');
  await text('与主机的连接中断。');
  await inPanel('刷新');
  await retry(() => evaluate(`!${panel}.querySelector('[role="alert"]') && !${panel}.querySelector('header button').disabled`), 'dashboard recovered after refresh');
  for (const copy of ['技能使用情况', '已检测到连接', '已关联', '为此会话检索记忆', '当前代理', '将会话写入记忆', '没有待写入项目']) await text(copy);
  assert.equal(await evaluate(`${panel}.innerText.includes('fixture-ov-diagnostic')`), false);
  await evaluate(`[...${panel}.querySelectorAll('summary')].find(item => item.textContent === '技术详情').click()`);
  await text('fixture-ov-diagnostic');
  await inPanel('运行复盘');
  const getHistory = async () => (await (await fetch(origin + path, { headers: { Cookie: cookie } })).json()).data.history;
  await retry(async () => (await getHistory()).length === 1, 'recorded dashboard run');
  assert.deepEqual(await getHistory(), [{ id: 'fixture-current', status: 'ready' }]);
  await fill('会话 ID', '  fixture-newest  ');
  await inPanel('运行复盘');
  await text('fixture-newest');
  assert.deepEqual((await getHistory()).map(item => item.id), ['fixture-newest', 'fixture-current']);
  const latestRows = kind => `${panel}.querySelector('[data-ove-list="${kind}"]')`;
  const proposalRow = id => `[...${panel}.querySelectorAll('[data-ove-list=proposals] > li, [data-ove-list=processed-proposals] > li')].find(row => row.querySelector('strong')?.textContent === ${JSON.stringify(id)})`;
  const processed = disclosure('processed');
  await toggle('pending-proposals');
  assert.match(await evaluate(`${processed}.querySelector('summary').innerText`), /待核验 \(1\)/);
  assert.equal(await evaluate(`${processed}.open`), false);
  assert.equal(await evaluate(`${proposalRow('fixture-old-write')}.getClientRects().length`), 0);
  assert.match(await evaluate(`${proposalRow('fixture-p2')}.innerText`), /由旧版的只保存草稿模式生成/);
  const blockedDraft = await evaluate(`${proposalRow('fixture-p3')}.innerText`);
  assert.match(blockedDraft, /目标技能不属于当前 OpenViking 账号/);
  assert.match(blockedDraft, /复盘已关闭/);
  assert.doesNotMatch(blockedDraft, /draft_target_not_owned|draft_reviews_disabled|批准并应用/);
  await press('批准并应用', proposalRow('fixture-p2'));
  const draftNotice = `${panel}.querySelector('div.ove-message[role="status"]')`;
  const conflictNotice = await retry(() => evaluate(`${draftNotice}?.innerText`), 'draft conflict notice');
  assert.match(conflictNotice, /目标技能已变更，草稿未应用/);
  assert.doesNotMatch(conflictNotice, /conflict|fixture-private-diagnostic/);
  assert.match(await evaluate(`${proposalRow('fixture-p2')}.innerText`), /本地草稿/);
  await press('批准并应用', proposalRow('fixture-p2'));
  await retry(() => evaluate(`${proposalRow('fixture-p2')}?.querySelector('.ove-status').textContent === '已应用'`), 'draft applied and refreshed after one click');
  assert.equal(await evaluate(`${panel}.innerText.includes('将此提案应用到技能？')`), false);
  assert.match(await evaluate(`${draftNotice}.innerText`), /已应用/);
  assert.doesNotMatch(await evaluate(`${proposalRow('fixture-p2')}.innerText`), /本地草稿|批准并应用/);
  const visible = node => evaluate(`[...${node}.querySelectorAll('li')].filter(item => item.getClientRects().length).length`);
  assert.equal(await visible(latestRows('proposals')), 4);
  assert.equal(await evaluate(`${proposalRow('fixture-p2')}.getClientRects().length`), 0);
  assert.equal(await evaluate(`${proposalRow('fixture-p5')}.getClientRects().length > 0`), true);
  for (const id of ['fixture-p4', 'fixture-p5']) {
    const legacyDraft = await evaluate(`${proposalRow(id)}.innerText`);
    assert.match(legacyDraft, /保存此草稿时未记录原因/);
    assert.doesNotMatch(legacyDraft, /draft_legacy|批准并应用/);
  }
  for (const sessionId of ['fixture-run-3', 'fixture-run-4', 'fixture-timeout']) {
    await fill('会话 ID', sessionId);
    await inPanel('运行复盘');
    await retry(async () => (await getHistory())[0]?.id === sessionId, `recorded ${sessionId}`);
  }
  await text('复盘超时');
  await text('TimeoutError');
  await toggle('review-history');
  const localTime = await evaluate(`new Date(${JSON.stringify(fixtureTime)}).toLocaleString()`);
  const firstRun = `${latestRows('history')}.querySelector('li')`;
  await retry(() => evaluate(`${firstRun}.querySelector('summary').innerText.includes(${JSON.stringify(localTime)})`), 'local time in the latest run summary');
  await evaluate(`${firstRun}.querySelector('summary').click()`);
  for (const value of ['复盘超时', '错误代码', 'TimeoutError', '阶段', 'stream', 'timeout fixture', '最早重试时间']) {
    assert.equal(await evaluate(`${firstRun}.innerText.includes(${JSON.stringify(value)})`), true);
  }
  assert.equal(await evaluate(`${panel}.innerText.includes(${JSON.stringify(fixtureTime)})`), false);
  assert.equal(await visible(latestRows('history')), 5, 'one disclosure shows every recorded review');
  assert.equal((await getHistory())[0].at, fixtureTime);
  await evaluate(`[...${panel}.querySelectorAll('button')].find(button => button.textContent === '预览').focus()`);
  assert.equal(await evaluate(`document.activeElement.textContent`), '预览');
  await enter();
  await text('+new line');
  await inPanel('关闭');
  await evaluate(`(() => {
    const button = [...${panel}.querySelectorAll('button')].find(button => button.textContent === '预览');
    button.dataset.activationCount = 0;
    button.addEventListener('click', () => { button.dataset.activationCount = Number(button.dataset.activationCount) + 1; });
    button.focus();
  })()`);
  await keyPress('Enter', 'Enter', 13, '\r');
  await text('+new line');
  assert.equal(await evaluate(`[...${panel}.querySelectorAll('button')].find(button => button.textContent === '预览').dataset.activationCount`), '1');
  await inPanel('批准');
  await inPanel('取消');
  await inPanel('批准');
  const skillRow = proposalRow(uri);
  async function confirmAndCheckApproval(progressStatus, expectedStatus, action) {
    await cdp('Fetch.enable', { patterns: [{ urlPattern: origin + path + '*', requestStage: 'Request' }] });
    try {
      const [approval] = await Promise.all([nextEvent('Fetch.requestPaused'), inPanel('确认')]);
      assert.equal(approval.request.method, 'POST');
      assert.deepEqual(JSON.parse(approval.request.postData), { action, input: { id: 'fixture-proposal' } });
      await retry(() => evaluate(`${processed}?.querySelector('summary').innerText.includes(${JSON.stringify(progressStatus)})`), 'live approval progress before POST');
      assert.equal(await evaluate(`${processed}.open`), false);
      assert.equal(await evaluate(`document.activeElement === ${processed}.querySelector('summary')`), true);
      assert.equal(await evaluate(`${skillRow}.getClientRects().length`), 0);
      const [snapshot] = await Promise.all([nextEvent('Fetch.requestPaused'), cdp('Fetch.continueRequest', { requestId: approval.requestId })]);
      assert.equal(snapshot.request.method, 'GET');
      await retry(() => evaluate(`${processed}.querySelector('summary').innerText.includes(${JSON.stringify(expectedStatus)})`), 'POST status before dashboard GET');
      assert.equal(await evaluate(`${processed}.open`), false);
      await cdp('Fetch.continueRequest', { requestId: snapshot.requestId });
    } finally {
      await cdp('Fetch.disable');
    }
    await retry(() => evaluate(`!${panel}.querySelector('header button').disabled`), 'dashboard GET applied');
    assert.match(await evaluate(`${processed}.querySelector('summary').innerText`), new RegExp(expectedStatus));
    await evaluate(`${processed}.querySelector('summary').click()`);
  }
  await confirmAndCheckApproval('应用中', '写入待核验', 'approve');
  assert.match(await evaluate(`${skillRow}.innerText`), /写入待核验/);
  assert.match(await evaluate(`${proposalRow('fixture-old-write')}.innerText`), /写入待核验|核验写入/);
  await press('核验写入', skillRow);
  await text('核验上一次写入的结果？');
  await confirmAndCheckApproval('核验中', '已应用', 'verifyWrite');
  await text('技能版本已核验，搜索索引尚未确认。');
  await press('回滚', skillRow);
  await inPanel('确认');
  await text('已回滚');
  await text('已核验技能移除，搜索索引尚未确认。');
  assert.equal(await evaluate(`${panel}.innerText.includes('技能版本已核验，搜索索引尚未确认。')`), false);
  await evaluate(`${processed}.querySelector('summary').click()`);
  assert.equal(await evaluate(`${panel}.querySelector('.ove-advanced').open`), false);
  assert.equal(await evaluate(`${panel}.querySelector('.ove-advanced input').getClientRects().length`), 0);
  await fill('复盘模式', 'approval');
  await evaluate(`${panel}.querySelector('.ove-advanced summary').focus()`);
  await enter();
  await retry(() => evaluate(`${panel}.querySelector('.ove-advanced').open`), 'advanced settings opened by Enter');
  await keyPress(' ', 'Space', 32, ' ');
  assert.equal(await evaluate(`${panel}.querySelector('.ove-advanced').open`), false, 'native Space still closes the focused disclosure');
  await keyPress('Enter', 'Enter', 13, '\r');
  assert.equal(await evaluate(`${panel}.querySelector('.ove-advanced').open`), true, 'full Enter sequence toggles the disclosure once');
  await keyPress('Tab', 'Tab', 9);
  assert.equal(await evaluate(`document.activeElement === ${panel}.querySelector('.ove-advanced input')`), true);
  await text('任一项达到设定值');
  await fill('会话达到多少轮后触发复盘', '12');
  await fill('会话调用工具多少次后触发复盘', '15');
  await fill('会话出现多少次错误后触发复盘', '4');
  await fill('自动复盘最短间隔（分钟）', '2.5');
  assert.equal(await evaluate(`[...${panel}.querySelectorAll('.ove-advanced input')].find(input => input.parentElement.textContent.includes('复盘触发时长（分钟）')).value`), '30');
  assert.equal(await evaluate(`[...${panel}.querySelectorAll('.ove-advanced input')].find(input => input.parentElement.textContent.includes('模型复盘超时（秒）')).value`), '300');
  await fill('复盘触发时长（分钟）', '1.5');
  await fill('模型复盘超时（秒）', '45.5');
  await fill('复盘提供商 ID', 'fixture-provider');
  await fill('复盘模型 ID', 'fixture-model');
  const advanced = `${panel}.querySelector('.ove-advanced')`;
  await fill('会话达到多少轮后触发复盘', '0');
  await evaluate(`${advanced}.open = false`);
  await inPanel('保存设置');
  assert.equal(await evaluate(`${advanced}.open`), true, 'reveal a hidden invalid field');
  await fill('会话达到多少轮后触发复盘', '12');
  const invalidPhrase = 'a'.repeat(61);
  await fill('纠正短语（每行一个）', invalidPhrase);
  await inPanel('保存设置');
  await text('请检查设置值后重新保存。');
  assert.equal(await evaluate(`${advanced}.querySelector('textarea').value`), invalidPhrase);
  await fill('纠正短语（每行一个）', 'before\nafter');
  await inPanel('保存设置');
  await text('设置已保存。');
  await toggle('manage-skills');
  await inPanel('运行治理');
  await text('技能检查已完成。');
  await fill('私有技能 URI', uri);
  await inPanel('纳管');
  const managed = `${panel}.querySelector('details[data-ove-managed-skills]')`;
  await retry(() => evaluate(`!${panel}.querySelector('header button').disabled`), 'managed skills loaded');
  const initiallyCollapsed = await evaluate(`${managed}?.open === false`);
  if (initiallyCollapsed) {
    await text('已纳管技能 (2)');
    assert.equal(await evaluate(`${managed}.querySelector('li').getClientRects().length`), 0);
    await evaluate(`${managed}.querySelector('summary').focus()`);
    await enter();
  }
  const curatorCard = `([...${panel}.querySelectorAll('h2')].find(heading => heading.textContent === '技能治理').closest('section'))`;
  const curatorHistory = disclosure('curator-history');
  const managedRow = name => `([...${curatorCard}.querySelectorAll('li')].find(row => row.querySelector('strong')?.textContent === ${JSON.stringify(name)}))`;
  const currentSkill = managedRow(uri);
  const focusSkillButton = label => evaluate(`([...${currentSkill}.querySelectorAll('button')].find(button => button.textContent === ${JSON.stringify(label)})).focus()`);
  const activeLabel = () => evaluate('document.activeElement.textContent');
  await focusSkillButton('归档');
  await enter();
  await retry(() => evaluate(`${currentSkill}?.innerText.includes('在当前 DSH 配置中归档这项技能？')`), 'archive confirmation beside the skill');
  assert(initiallyCollapsed, 'managed skills default to collapsed');
  assert.equal(await activeLabel(), '取消');
  await enter();
  assert.equal(await activeLabel(), '归档', 'cancelling returns focus to the originating action');
  assert.equal(await evaluate(`${currentSkill}.querySelector('.ove-status').textContent`), '活跃');
  await enter();
  await cdp('Fetch.enable', { patterns: [{ urlPattern: origin + path + '*', requestStage: 'Request' }] });
  try {
    await focusSkillButton('确认');
    const [write] = await Promise.all([nextEvent('Fetch.requestPaused'), enter()]);
    assert.equal(write.request.method, 'POST');
    assert.deepEqual(JSON.parse(write.request.postData), { action: 'archive', input: { uri } });
    await retry(() => evaluate(`${currentSkill}?.querySelector('[role="status"]')?.innerText === '正在归档…'`), 'archive feedback before POST');
    assert.equal(await evaluate(`document.activeElement === ${currentSkill}`), true, 'pending archive keeps focus on the skill row');
    await evaluate(`${managed}.querySelector('summary').focus()`);
    await enter();
    await retry(() => evaluate(`!${managed}.open && ${curatorCard}.innerText.includes('正在归档…')`), 'collapsed list still shows progress');
    const [snapshot] = await Promise.all([nextEvent('Fetch.requestPaused'), cdp('Fetch.continueRequest', { requestId: write.requestId })]);
    assert.equal(snapshot.request.method, 'GET');
    await retry(() => evaluate(`!${managed}.open && ${curatorCard}.innerText.includes('技能已归档。')`), 'collapsed list shows the archive result before refresh');
    await cdp('Fetch.continueRequest', { requestId: snapshot.requestId });
    await retry(() => evaluate(`${currentSkill}.querySelector('button:enabled')?.textContent === '恢复'`), 'archive refresh finished');
    assert.equal(await evaluate(`document.activeElement === ${managed}.querySelector('summary')`), true);
    await enter();
    assert.equal(await evaluate(`${currentSkill}.querySelector('.ove-status').textContent`), '已归档');
  } finally {
    await cdp('Fetch.disable');
  }
  await focusSkillButton('恢复');
  await enter();
  await focusSkillButton('确认');
  await enter();
  await retry(() => evaluate(`${currentSkill}?.querySelector('.ove-status')?.textContent === '活跃' && ${currentSkill}.innerText.includes('技能已恢复。')`), 'restore confirmation and status');
  await retry(async () => (await activeLabel()) === '归档', 'completed restore focuses the new archive action');
  const unavailableSkill = managedRow('viking://user/fixture/skills/unavailable-skill/SKILL.md');
  await press('归档', unavailableSkill);
  await press('确认', unavailableSkill);
  await retry(() => evaluate(`${unavailableSkill}?.querySelector('[role="alert"]')?.innerText.includes('此技能已不在当前纳管范围内')`), 'archive failure beside the skill');
  assert.equal(await evaluate(`${unavailableSkill}.querySelector('.ove-status').textContent`), '活跃');
  await evaluate(`${curatorHistory}.querySelector('summary').click()`);
  assert.deepEqual(await evaluate(`[...${curatorHistory}.querySelectorAll('li .ove-status')].map(item => item.textContent)`), ['活跃', '已归档', '活跃', '活跃']);
  assert(await evaluate(`${curatorHistory}.innerText.includes('手动操作') && ${curatorHistory}.innerText.includes('加载后自动纳管')`));
  assert(await evaluate(`${curatorHistory}.innerText.includes('会话中创建后纳管')`));
  assert.equal(await evaluate(`${curatorHistory}.querySelector('pre')`), null);
  assert.deepEqual(await evaluate(`[...${panel}.querySelectorAll('[data-ove-list="usage"] li strong')].map(item => item.textContent)`), ['frequent', 'recent', 'demo', 'rare']);
  const usage = `${latestRows('usage')}.closest('details')`;
  assert.equal(await visible(latestRows('usage')), 0);
  await evaluate(`${usage}.querySelector('summary').click()`);
  assert.equal(await visible(latestRows('usage')), 4);
  await text('加载次数 · 2');
  await text('最近使用');
  assert.equal(await evaluate(`${managed}.open`), true);
  await evaluate(`${managed}.querySelector('summary').click()`);
  assert.equal(await evaluate(`${managed}.open`), false);
  assert.equal(await evaluate(`${panel}.querySelector('select').value`), 'approval');
  const persisted = await (await fetch(origin + path, { headers: { Cookie: cookie } })).json();
  assert.deepEqual(persisted.data.settings, {
    mode: 'approval', modes: ['off', 'approval', 'auto'], revision: 2, effectiveMode: 'shadow', writeConnection: 'unavailable',
    maxTurns: 12, maxToolCalls: 15, maxFailures: 4, cooldownMs: 150000, maxDurationMs: 90_000, reviewTimeoutMs: 45_500,
    provider: 'fixture-provider', model: 'fixture-model', correctionWords: ['before', 'after'],
  });
  await inPanel('清空复盘记录');
  await text('清空显示的复盘记录？');
  await inPanel('取消');
  assert.equal((await getHistory()).length, 5);
  await inPanel('清空复盘记录');
  await inPanel('确认');
  await text('暂无复盘记录。');
  assert.deepEqual(await getHistory(), []);
  assert.equal(await visible(latestRows('proposals')), 3);
  await inPanel('清空提案');
  await text('清空待处理提案、本地草稿和已处理提案历史？');
  await inPanel('确认');
  await text('暂无待处理提案或草稿。');
  const versions = disclosure('versions');
  assert.equal(await evaluate(`${versions}.open`), false);
  await evaluate(`${versions}.querySelector('summary').click()`);
  assert.deepEqual(await evaluate(`[...${latestRows('versions')}.querySelectorAll('strong')].map(node => node.textContent)`).then(ids => ids.sort()),
    ['fixture-old-write', 'fixture-p2']);
  const clearedSnapshot = (await (await fetch(origin + path, { headers: { Cookie: cookie } })).json()).data;
  assert.deepEqual(clearedSnapshot.proposals, []);
  assert.deepEqual(clearedSnapshot.preservedVersions.filter(item => item.actions.includes('verifyWrite')).map(item => item.id), ['fixture-old-write']);
  assert.match(await evaluate(`${versions}.querySelector('summary').innerText`), /待核验 \(1\)/);
  await evaluate(`${versions}.querySelector('summary').click()`);
  const proposalControls = () => evaluate(`[...${panel}.querySelectorAll('button')].map(b => b.textContent.trim()).filter(label => ['一键核验写入', '一键批准所有提案', '清空提案'].includes(label))`);
  assert.deepEqual(await proposalControls(), ['一键核验写入'], 'Only batch verification remains when all visible proposals were cleared');
  await inPanel('一键核验写入');
  await text('已核验 1 项');
  await retry(() => evaluate(`!${panel}.querySelector('header button').disabled`), 'preserved-only verification dashboard refreshed');
  const recoveredSnapshot = (await (await fetch(origin + path, { headers: { Cookie: cookie } })).json()).data;
  assert.deepEqual(recoveredSnapshot.proposals, []);
  assert.equal(recoveredSnapshot.preservedVersions.find(item => item.id === 'fixture-old-write').status, 'applied');
  assert.deepEqual(await proposalControls(), []);
  await toggle('versions');
  for (const id of ['fixture-p2', 'fixture-old-write']) {
    const row = `[...${latestRows('versions')}.querySelectorAll('li')].find(row => row.querySelector('strong')?.textContent === '${id}')`;
    await press('回滚', row);
    await inPanel('确认');
    await retry(() => evaluate(`!${panel}.querySelector('header button').disabled`), 'saved version rollback refreshed');
  }
  assert.equal(await evaluate(`${panel}.querySelector('[data-ove-list=versions]')`), null);
  assert.match(await evaluate(`${versions}.innerText`), /fixture-old-write · 已回滚/);
  assert.match(await evaluate(`${versions}.querySelector('summary').innerText`), /已核验技能移除，搜索索引尚未确认。/);
  assert.equal(await evaluate(`document.activeElement === ${versions}.querySelector('summary')`), true);
  await fill('会话 ID', 'fixture-batch');
  await inPanel('运行复盘');
  await retry(() => evaluate(`!!${disclosure('pending-proposals')}`), 'new pending proposals loaded');
  await toggle('pending-proposals');
  await text('batch-applied');
  const batchButton = '一键批准所有提案';
  await text(batchButton);
  const batchRequests = [
    ['approve', 'batch-applied'], ['applyDraft', 'batch-conflict'], ['approve', 'batch-error'],
    ['applyDraft', 'batch-old-draft'], ['approve', 'batch-needs-check'],
  ];
  assert.equal(await evaluate(`${proposalRow('batch-old-draft')}.getClientRects().length > 0`), true);
  await cdp('Fetch.enable', { patterns: [{ urlPattern: origin + path + '*', requestStage: 'Request' }] });
  try {
    let [paused] = await Promise.all([nextEvent('Fetch.requestPaused'), inPanel(batchButton)]);
    for (const [index, [action, id]] of batchRequests.entries()) {
      assert.equal(paused.request.method, 'POST');
      assert.deepEqual(JSON.parse(paused.request.postData), { action, input: { id } });
      await text(`已处理 ${index} / 5 项`);
      if (index === 0) {
        await text('应用中');
        assert.equal(await evaluate(`${processed}.open`), false);
        assert.equal(await evaluate(`${proposalRow(id)}.getClientRects().length`), 0);
        assert.equal(await evaluate(`[...${panel}.querySelectorAll('button')].find(b => b.textContent === ${JSON.stringify(batchButton)}).disabled`), true);
      }
      if (index === 1) await text('已应用 1 项');
      [paused] = await Promise.all([nextEvent('Fetch.requestPaused'), cdp('Fetch.continueRequest', { requestId: paused.requestId })]);
    }
    assert.equal(paused.request.method, 'GET');
    for (const copy of ['已处理 5 / 5 项', '已应用 2 项', '待核验 1 项', '未确认应用 2 项']) await text(copy);
    await cdp('Fetch.continueRequest', { requestId: paused.requestId });
  } finally {
    await cdp('Fetch.disable');
  }
  await retry(() => evaluate(`!${panel}.querySelector('header button').disabled`), 'batch dashboard refreshed');
  assert.match(await evaluate(`${proposalRow('batch-conflict')}.innerText`), /本地草稿/);
  assert.match(await evaluate(`${proposalRow('batch-error')}.innerText`), /待处理/);
  assert.match(await evaluate(`${proposalRow('batch-blocked')}.innerText`), /目标技能已归档/);
  assert.match(await evaluate(`${processed}.querySelector('summary').innerText`), /待核验 \(2\)/);
  const batchDetails = `[...${panel}.querySelectorAll('details')].find(item => item.querySelector('summary')?.textContent === '查看每项结果')`;
  await evaluate(`${batchDetails}.querySelector('summary').click()`);
  const perItem = await evaluate(`[...${batchDetails}.querySelectorAll('li')].map(item => item.textContent)`);
  assert.deepEqual(perItem.map(item => item.split(' · ')[0]), batchRequests.map(([, id]) => id));
  assert.match(perItem[1], /目标技能已变更/);
  assert.match(perItem[4], /写入待核验/);
  if (!await evaluate(`${versions}.open`)) await evaluate(`${versions}.querySelector('summary').click()`);
  await text('正在自动核验');
  await evaluate(`${versions}.querySelector('summary').click()`);
  assert.equal(await evaluate(`${versions}.open`), false);
  const writeVerificationTargets = ['batch-needs-check', 'batch-old-write', 'batch-hidden-restore'];
  await cdp('Fetch.enable', { patterns: [{ urlPattern: origin + path + '*', requestStage: 'Request' }] });
  try {
    let [paused] = await Promise.all([nextEvent('Fetch.requestPaused'), inPanel('一键核验写入')]);
    const verifiedIds = [];
    for (const _ of writeVerificationTargets) {
      assert.equal(paused.request.method, 'POST');
      const body = JSON.parse(paused.request.postData);
      assert.deepEqual(body, { action: 'verifyWrite', input: { id: body.input.id } });
      verifiedIds.push(body.input.id);
      [paused] = await Promise.all([nextEvent('Fetch.requestPaused'), cdp('Fetch.continueRequest', { requestId: paused.requestId })]);
    }
    assert.deepEqual(verifiedIds.sort(), writeVerificationTargets.sort());
    assert.equal(paused.request.method, 'GET');
    await cdp('Fetch.continueRequest', { requestId: paused.requestId });
  } finally {
    await cdp('Fetch.disable');
  }
  await retry(() => evaluate(`!${panel}.querySelector('header button').disabled`), 'verification dashboard refreshed');
  await text('已核验 2 项');
  const verified = (await (await fetch(origin + path, { headers: { Cookie: cookie } })).json()).data;
  assert.equal(verified.proposals.find(item => item.id === 'batch-needs-check').status, 'applied');
  assert.equal(verified.proposals.find(item => item.id === 'batch-old-write').status, 'applying');
  assert.equal(verified.proposals.find(item => item.id === 'batch-error').status, 'pending');
  assert.deepEqual(verified.preservedVersions, []);
  await evaluate(`${batchDetails}.querySelector('summary').click()`);
  await text('已核验技能移除，搜索索引尚未确认。');
  await fill('复盘模型 ID', 'fixture-conflict');
  await inPanel('保存设置');
  await text('设置已在别处修改。');
  assert.equal(await evaluate(`[...${advanced}.querySelectorAll('input')].some(input => input.value === 'fixture-conflict')`), true);
  await inPanel('载入最新设置');
  assert.equal(await evaluate(`[...${advanced}.querySelectorAll('input')].some(input => input.value === 'fixture-conflict')`), false);
  await fill('复盘模式', 'off');
  await inPanel('保存设置');
  await inPanel('前往复盘设置');
  assert.equal(await evaluate(`document.activeElement === ${panel}.querySelector('select')`), true);
  assert.deepEqual(exceptions, []);
  console.log('Native React Settings exercised selective batch approval and live results, draft reasons and one-click apply, review, history, approval and rollback, thresholds, curator, usage, memory and both clear actions.');
} catch (error) {
  // DSH may emit a connect URL during startup. Never dump it to test logs.
  for (const child of children) console.error(child.logs().replace(/https?:\/\/[^\s\x1b]+/g, '[url]'));
  throw error;
} finally {
  socket?.close();
  await Promise.all(children.map(async ({ proc }) => {
    if (proc.exitCode !== null || !proc.pid) return;
    proc.kill('SIGTERM');
    const until = Date.now() + 3000;
    while (proc.exitCode === null && proc.signalCode === null && Date.now() < until) await delay(25);
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
  }));
  await rm(root, { recursive: true, force: true });
}
