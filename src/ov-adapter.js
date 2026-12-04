import { reviewDiagnosticError } from './review-errors.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { skillArchive, validPackagePath } from './skill-archive.js';

export class SkillSnapshotConflict extends Error {}

export const hasSkillPrivacyReferences = body => /\{\{\s*ov_privacy:/i.test(body ?? '');

const MAX_BYTES = 16 * 1024 * 1024;
const sha256 = data => createHash('sha256').update(data).digest('hex');

const generated = new Set(['.abstract.md', '.overview.md', '.source.json']);

function sameFiles(left, right) {
  const paths = Object.keys(left);
  return paths.length === Object.keys(right).length &&
    paths.every(path => Object.hasOwn(right, path) && left[path] === right[path]);
}

function sameDirectories(left, right) {
  return JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());
}

function storedDescription(value) {
  if (value.startsWith('"')) return JSON.parse(value);
  if (/^'(?:[^'\n]|'')*'$/.test(value)) return value.slice(1, -1).replaceAll("''", "'");
  // OpenViking wraps long plain YAML scalars with indented continuation lines.
  // Fold those lines only, without accepting new fields, blocks or comments.
  const lines = value.split('\n');
  if (/^[-?:](?: |$)|^[!&*#|>\[\]{},%@`"']/.test(lines[0]) ||
      lines.slice(1).some(line => !/^ +[^\s]/.test(line)) ||
      lines.some(line => /\t|(?:^| )#|:(?: |$)| $/.test(line))) return undefined;
  return lines.map(line => line.trimStart()).join(' ');
}

export function createOpenVikingAdapter({ origin, managedUri, mode, apiKey, nativeHeaders = {} }) {
  const base = new URL(origin);
  const loopback = base.protocol === 'http:' && base.hostname === '127.0.0.1' && Boolean(base.port);
  const supported = (mode === 'isolated-single-writer' && loopback) ||
    (mode === 'native-verified-readback' && (base.protocol === 'https:' || loopback));
  if (!supported || base.pathname !== '/' || base.search || base.hash || base.username || base.password) {
    throw Error('Unsupported OpenViking writer endpoint');
  }
  const match = /^(viking:\/\/user\/[A-Za-z0-9_.-]+\/skills)\/([a-zA-Z0-9_-]{1,64})\/SKILL\.md$/.exec(managedUri);
  if (!match) throw Error('Expected one canonical private skill');
  const [, target, skill] = match;
  const packageUri = `${target}/${skill}`;
  const endpoint = `/api/v1/skills/${encodeURIComponent(skill)}`;
  const headers = { ...(apiKey ? { 'X-API-Key': apiKey } : {}), ...nativeHeaders };
  function requireManaged(uri) {
    if (uri !== managedUri) throw Error('Unexpected skill scope');
  }
  async function request(operation, path, options = {}) {
    const response = await fetch(new URL(path, base), {
      ...options, redirect: 'error', headers: { ...headers, ...options.headers }, signal: AbortSignal.timeout(15000),
    }).catch(error => {
      if (error.name === 'TimeoutError') throw Error('ov_request_timeout');
      throw Error('ov_network_error');
    });
    if (!response.ok) {
      const error = Error(`OpenViking request failed (${response.status})`);
      error.status = response.status;
      error.ovRequest = { status: response.status, operation };
      if (response.status === 404) error.code = (await response.json().catch(() => null))?.error?.code;
      throw error;
    }
    return response;
  }
  async function json(operation, path, options) {
    const payload = await (await request(operation, path, options)).json();
    if (payload.status !== 'ok' || !payload.result) throw Error('OpenViking returned an incomplete result');
    return payload.result;
  }
  async function assertNoSkillPrivacy() {
    // Listing returns target names only. Do not fetch or persist secret values.
    const names = await json('privacy_list', '/api/v1/privacy-configs/skill');
    if (!Array.isArray(names) || names.some(value => typeof value !== 'string') || names.includes(skill)) {
      throw Error('Skill privacy settings are present or could not be ruled out');
    }
  }
  async function detailOfSkill(root = target, name = skill) {
    // The detail body can expand privacy references. Request only metadata and verify stored bytes against the manifest.
    const query = new URLSearchParams({ target_uri: root, level: '0', include_content: 'false',
      include_files: 'true', include_integrity: 'true', include_source: 'true' });
    const detail = await json('skill_detail', `/api/v1/skills/${encodeURIComponent(name)}?${query}`);
    if (detail.root_uri !== `${root}/${name}`) throw Error('Unexpected skill package');
    if (!Array.isArray(detail.files) || detail.files.length > 255) throw Error('Incomplete skill package manifest');
    return detail;
  }
  async function readPackage(root, name) {
    const packageUri = `${root}/${name}`;
    const detail = await detailOfSkill(root, name).catch(error => {
      if (error.status === 404 && error.code === 'NOT_FOUND') return null;
      throw error;
    });
    if (detail === null) return null;
    const files = new Map();
    const directories = [];
    let total = 0;
    let body;
    const seen = new Set();
    for (const item of detail.files) {
      const path = item.path;
      if (!validPackagePath(path) || seen.has(path) || item.uri !== `${packageUri}/${path}`) throw Error('Invalid skill file manifest');
      seen.add(path);
      if (generated.has(path.split('/').at(-1))) continue;
      if (item.is_dir === true) {
        directories.push(path);
        continue;
      }
      if (item.is_dir !== false || !Number.isSafeInteger(item.size) || item.size < 0 || (total += item.size) > MAX_BYTES) {
        throw Error('Skill package exceeds supported snapshot limits');
      }
      const query = new URLSearchParams({ uri: item.uri });
      const bytes = Buffer.from(await (await request('file_download', `/api/v1/content/download?${query}`)).arrayBuffer());
      const sizeMatches = bytes.length === item.size;
      if (!sizeMatches || sha256(bytes) !== item.sha256) throw reviewDiagnosticError('Skill changed during the snapshot', {
        operation: 'file_download', fileKind: path === 'SKILL.md' ? 'skill_markdown' : 'attachment',
        expectedBytes: item.size, receivedBytes: bytes.length, issue: sizeMatches ? 'digest_mismatch' : 'size_mismatch',
      });
      if (path === 'SKILL.md') {
        body = bytes.toString('utf8');
        if (!Buffer.from(body, 'utf8').equals(bytes)) throw Error('Skill Markdown is not valid UTF-8');
      } else files.set(path, bytes.toString('base64'));
    }
    if (body === undefined) throw Error('Skill Markdown is absent from the manifest');
    return { body, files: Object.fromEntries(files), metadata: { directories: directories.sort(), source: detail.source ?? null } };
  }

  async function upload(next, signal) {
    if (signal?.aborted) return null;
    const form = new FormData();
    form.append('file', new Blob([skillArchive(next)], { type: 'application/zip' }), `${skill}.zip`);
    const { temp_file_id } = await json('temp_upload', '/api/v1/resources/temp_upload', { method: 'POST', body: form });
    if (typeof temp_file_id !== 'string' || !temp_file_id) throw Error('OpenViking did not accept the temporary archive');
    if (signal?.aborted) return null;
    return JSON.stringify({ target_uri: target, temp_file_id, wait: true,
      ...(next.metadata.source ? { source_metadata: next.metadata.source } : {}) });
  }

  async function findSkills(query, scope, limit) {
    const response = await json('skill_search', '/api/v1/skills/find', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, target_uri: scope, limit, score_threshold: 0 }),
    });
    if (!Array.isArray(response.skills)) throw Error('Unexpected skill index response');
    return response.skills;
  }

  async function indexedSkills(scope) {
    return (await findSkills(skill, scope, 20)).filter(item => [managedUri, packageUri].includes(item.root_uri ?? item.uri));
  }

  return {
    mode,
    read(uri) {
      requireManaged(uri);
      return readPackage(target, skill);
    },
    async searchWorkflow(query, { limit, loaded = [], signal } = {}) {
      const scopes = [target, 'viking://agent/skills'];
      const reads = new Map();
      const candidate = uri => /^(viking:\/\/(?:user\/[A-Za-z0-9_.-]+|agent)\/skills)\/([A-Za-z0-9_-]{1,64})(?:\/SKILL\.md)?$/.exec(uri ?? '');
      function add(uri) {
        const match = candidate(uri);
        if (!match || !scopes.includes(match[1])) return false;
        reads.set(`${match[1]}/${match[2]}/SKILL.md`, match.slice(1));
        return true;
      }
      if (!loaded.every(add)) return { complete: false, candidates: [] };
      for (const scope of scopes) {
        signal?.throwIfAborted();
        const hits = await findSkills(query, scope, limit + 1);
        if (hits.length > limit || !hits.every(hit => add(hit?.skill_md_uri ?? hit?.root_uri ?? hit?.uri))) {
          return { complete: false, candidates: [] };
        }
      }
      if (reads.size > limit) return { complete: false, candidates: [] };
      const candidates = [];
      for (const [uri, [root, name]] of reads) {
        signal?.throwIfAborted();
        const snapshot = await readPackage(root, name);
        if (!snapshot) return { complete: false, candidates: [] };
        candidates.push({ uri, ...snapshot });
      }
      return { complete: true, candidates };
    },
    matchesCreated(uri, expected, live) {
      requireManaged(uri);
      const source = live.metadata.source;
      if (!sameFiles(expected.files, live.files) || !sameDirectories(expected.metadata.directories, live.metadata.directories) ||
          source?.type !== 'skill_evolution' ||
          source.skill_name !== skill || source.tracked !== true || source.metadata_uri !== `${packageUri}/.source.json` ||
          Object.keys(source).length !== 4) return false;
      const parse = body => /^---\nname: ([a-z0-9_-]+)\ndescription: ([^\n]+(?:\n +[^\n]+)*)\n---\n([\s\S]*)$/.exec(body);
      const proposed = parse(expected.body);
      const stored = parse(live.body);
      if (!proposed || !stored || proposed[1] !== skill || stored[1] !== skill || proposed[3].trimEnd() !== stored[3]) return false;
      try {
        const description = JSON.parse(proposed[2]);
        return typeof description === 'string' && description === storedDescription(stored[2]);
      } catch { return false; }
    },
    async create(uri, next, _previous, signal) {
      requireManaged(uri);
      const body = await upload(next, signal);
      if (!body) return false;
      await json('skill_create', '/api/v1/skills', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    },
    async remove(uri, _previous, signal) {
      requireManaged(uri);
      if (signal?.aborted) return false;
      const query = new URLSearchParams({ target_uri: target });
      await json('skill_remove', `${endpoint}?${query}`, { method: 'DELETE' });
    },
    async verifyAbsent(uri) {
      requireManaged(uri);
      return (await indexedSkills(target)).length === 0;
    },
    async preflight(uri, next, previous) {
      requireManaged(uri);
      if (hasSkillPrivacyReferences(next?.body) || hasSkillPrivacyReferences(previous?.body)) {
        throw Error('Skill privacy references are outside write scope');
      }
      await assertNoSkillPrivacy();
    },
    async replace(uri, next, previous, signal) {
      requireManaged(uri);
      const body = await upload(next, signal);
      if (!body) return false;
      if (mode === 'native-verified-readback') {
        const live = await readPackage(target, skill);
        if (!isDeepStrictEqual(live, previous)) throw new SkillSnapshotConflict('Skill changed during archive upload');
        if (signal?.aborted) return false;
      }
      await json('skill_replace', endpoint, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body });
    },
    async verifyIndex(uri, snapshot) {
      requireManaged(uri);
      const detail = await detailOfSkill();
      const definitions = detail.files.filter(item => item?.path === 'SKILL.md');
      if (definitions.length !== 1) return false;
      const [definition] = definitions;
      if (definition.uri !== uri || definition.is_dir !== false ||
          definition.size !== Buffer.byteLength(snapshot.body) || definition.sha256 !== sha256(snapshot.body)) return false;
      return (await indexedSkills(packageUri)).some(item => item.description === detail.description);
    },
  };
}
