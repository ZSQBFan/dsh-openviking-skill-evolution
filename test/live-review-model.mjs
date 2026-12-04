import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const testKeyRef = 'SKILL_REVIEW_TEST_API_KEY';

export async function modelFromEnvironment(env) {
  const provider = env.SKILL_REVIEW_PROVIDER;
  const model = env.SKILL_REVIEW_MODEL;
  const reasoning = env.SKILL_REVIEW_REASONING || 'low';
  if (!provider || !model) throw Error('review_live_route_required');
  if (env.SKILL_REVIEW_AUTH !== 'dsh' && env.SKILL_REVIEW_AUTH !== 'env') throw Error('review_live_auth_required');
  const require = createRequire(import.meta.url);
  const search = env.DSH_INSTALL_DIR ? { paths: [env.DSH_INSTALL_DIR] } : undefined;
  const { apply, Config } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-llm-pi-ai', search)).href);
  let profile;
  let key;
  if (env.SKILL_REVIEW_AUTH === 'dsh') {
    if (env.SKILL_REVIEW_API || env.SKILL_REVIEW_BASE_URL) throw Error('review_live_dsh_route_override');
    if (!env.DSH_PROFILE_DIR || !env.DSH_HOME) throw Error('review_live_dsh_profile_required');
    const yaml = require(require.resolve('js-yaml', search));
    const rows = yaml.load(await readFile(join(env.DSH_PROFILE_DIR, 'cordis.patch.yml'), 'utf8'));
    const providers = rows.find(row => row.id === 'llm-pi-ai')?.config?.providers;
    if (!providers || !Object.hasOwn(providers, provider)) throw Error('review_live_dsh_provider_missing');
    profile = providers[provider];
    if (!profile.models?.some(item => item.id === model) || !profile.apiKeyEnv || !profile.baseURL || !profile.api) {
      throw Error('review_live_dsh_model_missing');
    }
    const store = yaml.load(await readFile(join(env.DSH_HOME, '.credentials.yaml'), 'utf8'));
    key = store.refs?.[profile.apiKeyEnv];
  } else {
    if (!env.SKILL_REVIEW_API || !env.SKILL_REVIEW_BASE_URL) throw Error('review_live_endpoint_required');
    profile = { api: env.SKILL_REVIEW_API, baseURL: env.SKILL_REVIEW_BASE_URL, apiKeyEnv: testKeyRef,
      models: [{ id: model, reasoningEfforts: reasoning === 'off' ? false : { [reasoning]: reasoning } }] };
    key = env[testKeyRef];
  }
  const url = new URL(profile.baseURL);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) throw Error('review_live_invalid_endpoint');
  if (typeof key !== 'string' || !key.trim()) throw Error('review_live_key_missing');

  let adapter;
  const credentials = {
    async resolve(ref) { if (ref === profile.apiKeyEnv) return { value: key, source: 'stored' }; },
    async readRecord() {},
  };
  const ctx = {
    fiber: {}, inject() {}, on() {},
    get(name) { if (name === 'credentials') return credentials; },
    waterfall(_name, _request, _headers, next) { return next(); },
    llm: {
      registerConfigurableProviders() {}, registerModelDiscovery() {},
      registerAdapter(routes, value) {
        if (routes.length !== 1 || routes[0] !== provider) throw Error('review_live_unexpected_route');
        adapter = value;
      },
    },
  };
  if (env.SKILL_REVIEW_SYSTEM_ROLE === '1') {
    profile = { ...profile, compat: { ...profile.compat, supportsDeveloperRole: false } };
  }
  apply(ctx, Config({ providers: { [provider]: profile } }));
  const resolved = await adapter.resolveModel(provider, model);
  if (!resolved.reasoning?.efforts.some(effort => effort.id === reasoning) &&
      !(reasoning === 'off' && !resolved.reasoning)) throw Error('review_live_unsupported_reasoning');
  return { provider, model, reasoning, api: profile.api, auth: env.SKILL_REVIEW_AUTH,
    stream(options) {
      return adapter.stream({ ...options,
        ...(resolved.reasoning && { reasoningEffort: reasoning }), maxTokens: 4096, store: false });
    } };
}
