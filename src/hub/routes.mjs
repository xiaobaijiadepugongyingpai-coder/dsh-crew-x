// @ts-check
// Loopback HTTP route registration coordinator for the dsh-crew hub (Hub realm).
//
// REALM RULE (absolute): this file is loaded into the profile realm together
// with ./index.mjs, so it imports NOTHING but Node built-ins and sibling
// relative modules.

import { statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readGlobalConfig, writeGlobalConfig } from '../config-store.mjs';
import { listProviderCatalog } from '../provider-catalog.mjs';
import {
  ConfigValidationError,
  describeBindings,
  describeCustomTiers,
} from '../tier-binding.mjs';
import { HubRequestError } from './persistent-sessions.mjs';
import {
  ROUTE_BASE,
  isLoopbackRequest,
  requireJsonContentType,
  sendJson,
  adoptLang,
  readJsonObjectBody,
} from './http-helpers.mjs';
import { mountJobRoutes } from './routes-jobs.mjs';
import { mountSessionRoutes } from './routes-sessions.mjs';
import { mountAdminRoutes } from './routes-admin.mjs';

const INSTALL_DIR = fileURLToPath(new URL('../install/', import.meta.url));
export const INSTALL_SUBMODULES = Object.freeze([
  'install.mjs',
  'claude.mjs',
  'codex.mjs',
  'agy.mjs',
  'grok.mjs',
  'shared.mjs',
]);

let installModuleTag;
let installModuleQuery = '';

/**
 * Compute a combined cache-busting tag from max mtime (and total byte size)
 * across all installer modules under `dir` (M-23).
 *
 * @param {string} [dir]
 * @returns {{ maxMtimeMs: number, totalSize: number, tag: string } | null}
 */
export function computeInstallModuleCacheTag(dir = INSTALL_DIR) {
  let maxMtimeMs = -1;
  let totalSize = 0;
  let found = 0;
  for (const name of INSTALL_SUBMODULES) {
    try {
      const st = statSync(join(dir, name));
      found += 1;
      if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
      totalSize += Number.isFinite(st.size) ? st.size : 0;
    } catch {
      // Missing optional submodule does not block cache-tag computation.
    }
  }
  if (found === 0 || maxMtimeMs < 0) return null;
  return { maxMtimeMs, totalSize, tag: `${maxMtimeMs}-${totalSize}` };
}

/**
 * Import the installer facade, cache-busting when ANY `src/install/*.mjs`
 * mtime or size changes. Preserves `?mtime=<int>` prefix alongside `&v=<tag>`
 * for compatibility with both M-23 submodule invalidation and existing tests.
 */
function loadInstallModule() {
  const info = computeInstallModuleCacheTag(INSTALL_DIR);
  if (info === null) {
    return import('../install/install.mjs');
  }
  if (info.tag !== installModuleTag) {
    installModuleTag = info.tag;
    installModuleQuery = `?mtime=${Math.trunc(info.maxMtimeMs)}&v=${encodeURIComponent(info.tag)}`;
  }
  return import(`../install/install.mjs${installModuleQuery}`);
}

/**
 * Mount all loopback hub HTTP routes onto `webServer` and return their disposers.
 *
 * Auth table (preserved exactly):
 * - 5 `auth: 'anonymous'`: `/worker-probe`, `/ping`, `/jobs`, `/sessions`, `/providers`
 * - 8 host-required (default): `/proc-alive`, `/proc-kill`, `/config`, `/presets`,
 *   `/vision-models`, `/provider-test`, `/install/status`, `/install`
 */
export function mountHubRoutes({
  ctx,
  webServer,
  hub,
  lifecycle,
  getPublishedHubUrl,
  captureRequestUrl,
}) {
  const disposers = [];
  const PING_ROUTE = `${ROUTE_BASE}/ping`;

  const register = (spec) => webServer.register({
    ...spec,
    handler: async (...args) => {
      const req = args[0];
      const isPing = spec.path === PING_ROUTE;
      // L-14: verify loopback BEFORE recording URL or touching activity clock.
      if (isLoopbackRequest(req)) {
        captureRequestUrl(req);
        // Any real request means the hub is being used, so the idle clock
        // restarts. `/ping` is excluded so liveness probes never defeat idle exit.
        if (!isPing) lifecycle.touchActivity();
      }
      // M-19: track in-flight HTTP requests so managed idle shutdown never
      // exits mid-request (e.g. during /worker-probe, /provider-test, /install).
      if (!isPing && typeof lifecycle.enterRequest === 'function') {
        lifecycle.enterRequest();
        try {
          return await spec.handler(...args);
        } finally {
          lifecycle.leaveRequest();
        }
      }
      return spec.handler(...args);
    },
  });

  disposers.push(...mountAdminRoutes({ ctx, register, hub, lifecycle, loadInstallModule }));
  disposers.push(...mountJobRoutes({ register, hub, lifecycle }));
  disposers.push(...mountSessionRoutes({ register, hub, lifecycle }));

  disposers.push(register({
    kind: 'exact', path: `${ROUTE_BASE}/config`,
    handler: async (req, res) => {
      if (!isLoopbackRequest(req)) return sendJson(res, 403, { ok: false, error: 'loopback only' });
      try {
        if (req.method === 'GET') {
          adoptLang(new URL(req.url, 'http://localhost').searchParams.get('lang'));
          return sendJson(res, 200, { ok: true, config: readGlobalConfig(), hubUrl: getPublishedHubUrl() ?? null });
        }
        if (req.method === 'POST') {
          if (requireJsonContentType(res, req)) return undefined;
          return sendJson(res, 200, { ok: true, config: writeGlobalConfig(await readJsonObjectBody(req)) });
        }
        return sendJson(res, 405, { ok: false, error: 'GET or POST' }, { allow: 'GET, POST' });
      } catch (err) {
        if (err instanceof HubRequestError) {
          return sendJson(res, err.status, { ok: false, error: err.message, ...(err.code ? { code: err.code } : {}) });
        }
        if (err instanceof ConfigValidationError || err?.code === 'INVALID_CONFIG') {
          return sendJson(res, 400, { ok: false, error: err?.message ?? String(err), code: 'INVALID_CONFIG' });
        }
        return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
      }
    },
  }));

  disposers.push(register({
    kind: 'exact', path: `${ROUTE_BASE}/providers`, auth: 'anonymous',
    handler: async (req, res) => {
      if (!isLoopbackRequest(req)) return sendJson(res, 403, { ok: false, error: 'loopback only' });
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'GET only' }, { allow: 'GET' });
      try {
        const providers = await listProviderCatalog(ctx.llm);
        const cfg = readGlobalConfig();
        return sendJson(res, 200, {
          ok: true,
          providers,
          bindings: describeBindings(cfg),
          custom_tiers: describeCustomTiers(cfg),
        });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
      }
    },
  }));

  return disposers;
}
