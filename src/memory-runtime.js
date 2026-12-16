import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const PACKAGE = '@openviking/dsh-memory-plugin';
// Cordis 4.2 / DSH 0.3: FiberState is a const enum, absent from JS exports.
const ACTIVE = 2;

async function loadInstalledConfig(entry) {
  const anchor = new URL(entry.ctx.baseUrl);
  if (anchor.protocol !== 'file:') return undefined;
  const manifest = createRequire(anchor).resolve(`${PACKAGE}/package.json`);
  const module = await import(pathToFileURL(join(dirname(manifest), 'config.mjs')).href);
  return module.resolveConfig;
}

/** Read the memory plugin's activation, never mount it or run its flow hooks. */
export function createMemoryRuntimeResolver(ctx, { loadConfig = loadInstalledConfig } = {}) {
  const modules = new WeakMap();
  let generation = 0;
  const activeEntry = () => {
    const entries = ctx.get('configEditor')?.entries?.() ?? [];
    const matches = entries.filter(entry => entry.options?.name === PACKAGE && !entry.disabled && entry.fiber?.state === ACTIVE);
    return matches.length === 1 ? matches[0] : undefined;
  };
  return async function resolveMemoryRuntime(cwd = process.cwd()) {
    const legacy = ctx.get('openvikingMemory');
    if (legacy) return { config: legacy.config, states: legacy.states, readCurrent: () => ctx.get('openvikingMemory') };
    try {
      const entry = activeEntry();
      if (!entry) return undefined;
      const fiber = entry.fiber;
      if (!modules.has(fiber)) {
        const record = { generation: ++generation, pending: Promise.resolve().then(() => loadConfig(entry)) };
        modules.set(fiber, record);
        record.pending.catch(() => modules.delete(fiber));
      }
      const record = modules.get(fiber);
      const resolveConfig = await record.pending;
      if (typeof resolveConfig !== 'function') return undefined;
      const readCurrent = () => {
        if (ctx.get('openvikingMemory') || activeEntry() !== entry || entry.fiber !== fiber) return undefined;
        try {
          const config = resolveConfig(fiber.effectiveConfig ?? {}, process.env, cwd);
          if (!config || typeof config !== 'object' || Array.isArray(config)) return undefined;
          return { config, source: 'shared-config', generation: record.generation, readCurrent };
        } catch { return undefined; }
      };
      return readCurrent();
    } catch {
      return undefined;
    }
  };
}
