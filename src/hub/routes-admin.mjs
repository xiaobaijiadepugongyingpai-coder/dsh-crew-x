// @ts-check
// Probe, process, preset, vision, and installer HTTP routes.
// Extracted from routes.mjs to reduce handler fan-out (L-28).
//
// REALM RULE (absolute): only Node built-ins and sibling relative modules.

import { readGlobalConfig } from '../config-store.mjs';
import { procAlive, killWorkerProcess, parsePid, ProcKillRefused } from '../proc-kill.mjs';
import { probeProvider } from '../provider-probe.mjs';
import { formatAllowedBindings, isBindingAllowed } from '../tier-binding.mjs';
import { HubRequestError } from './persistent-sessions.mjs';
import {
  ROUTE_BASE,
  isLoopbackRequest,
  requireJsonContentType,
  sendShuttingDown,
  sendJson,
  adoptLang,
  readJsonObjectBody,
} from './http-helpers.mjs';

const AGY_PERMISSION_ERROR_RE = /unknown agy permissions preset|conflicting agy permissions|invalid.*agy.*permission/i;

/**
 * Mount admin/probe/installer routes while keeping exact auth assignments:
 * - anonymous: `/worker-probe`, `/ping`
 * - required (host default): `/proc-alive`, `/proc-kill`, `/presets`,
 *   `/vision-models`, `/provider-test`, `/install/status`, `/install`
 */
export function mountAdminRoutes({ ctx, register, hub, lifecycle, loadInstallModule }) {
  return [
    register({
      kind: 'exact', path: `${ROUTE_BASE}/worker-probe`, auth: 'anonymous',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) return sendJson(res, 403, { ok: false, error: 'loopback only' });
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' }, { allow: 'POST' });
        if (lifecycle.isDraining()) return sendShuttingDown(res);
        if (requireJsonContentType(res, req)) return;
        try {
          const body = await readJsonObjectBody(req);
          if (lifecycle.isDraining()) return sendShuttingDown(res);
          if (typeof body.provider !== 'string' || body.provider.trim() === '' || typeof body.model !== 'string' || body.model.trim() === '') return sendJson(res, 400, { ok: false, error: 'provider and model required' });
          const probeTarget = { provider: body.provider.trim(), model: body.model.trim() };
          const probeCfg = hub.getConfig?.() ?? {};
          if (!isBindingAllowed(probeTarget, probeCfg)) {
            const allowed = formatAllowedBindings(probeCfg);
            return sendJson(res, 403, {
              ok: false,
              error: `model route ${JSON.stringify(`${probeTarget.provider}/${probeTarget.model}`)} is not configured in dsh-crew-x `
                + `(allowed: ${allowed.length > 0 ? allowed.join(', ') : 'none configured'})`,
              code: 'MODEL_NOT_ALLOWED',
            });
          }
          const result = await probeProvider(ctx.llm, probeTarget);
          return sendJson(res, 200, { ok: true, result });
        } catch (err) {
          if (err instanceof HubRequestError) {
            return sendJson(res, err.status, { ok: false, error: err.message, ...(err.code ? { code: err.code } : {}) });
          }
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }),

    register({
      kind: 'exact', path: `${ROUTE_BASE}/ping`, auth: 'anonymous',
      // `/ping` stays a 200 even while draining: it is the liveness/identity
      // probe, and a hub that is closing is still a hub.
      handler: (req, res) => {
        if (!isLoopbackRequest(req)) return sendJson(res, 403, { ok: false, error: 'loopback only' });
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'GET only' }, { allow: 'GET' });
        return sendJson(res, 200, {
          ok: true,
          service: 'dsh-crew-hub',
          managed: lifecycle.isManaged(),
          draining: lifecycle.isDraining(),
          ...(lifecycle.isManaged() ? { kind: 'web-managed', profile: lifecycle.profile } : {}),
        });
      },
    }),

    // WPC14: liveness probe for a ghost job's recorded pid.
    register({
      kind: 'exact', path: `${ROUTE_BASE}/proc-alive`,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) return sendJson(res, 403, { ok: false, error: 'loopback only' });
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'GET only' }, { allow: 'GET' });
        try {
          const url = new URL(req.url, 'http://localhost');
          const pid = parsePid(url.searchParams.get('pid'));
          if (pid === null) return sendJson(res, 400, { ok: false, error: 'pid must be a positive integer' });
          return sendJson(res, 200, { ok: true, alive: procAlive(pid) });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }),

    // WPC14: verified kill of a ghost job's recorded pid.
    register({
      kind: 'exact', path: `${ROUTE_BASE}/proc-kill`,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) return sendJson(res, 403, { ok: false, error: 'loopback only' });
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' }, { allow: 'POST' });
        if (requireJsonContentType(res, req)) return;
        try {
          const body = await readJsonObjectBody(req);
          adoptLang(body?.lang);
          const pid = parsePid(body?.pid);
          if (pid === null) return sendJson(res, 400, { ok: false, error: 'pid must be a positive integer' });
          let pgid = null;
          if (body.pgid !== undefined && body.pgid !== null) {
            pgid = parsePid(body.pgid);
            if (pgid === null) return sendJson(res, 400, { ok: false, error: 'pgid must be a positive integer' });
          }
          const result = await killWorkerProcess({ pid, pgid });
          return sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          if (err instanceof HubRequestError) {
            return sendJson(res, err.status, { ok: false, error: err.message, ...(err.code ? { code: err.code } : {}) });
          }
          if (err instanceof ProcKillRefused) {
            return sendJson(res, 403, { ok: false, error: err.message, code: err.code, pid: err.pid ?? null, command: err.command ?? null });
          }
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }),

    register({
      kind: 'exact', path: `${ROUTE_BASE}/presets`,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) return sendJson(res, 403, { ok: false, error: 'loopback only' });
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'GET only' }, { allow: 'GET' });
        try {
          const presets = ctx.get('agentPresets');
          if (presets === undefined) return sendJson(res, 200, { ok: true, presets: [] });
          const list = await presets.list();
          return sendJson(res, 200, {
            ok: true,
            defaultId: presets.defaultId,
            presets: list.map((p) => ({ id: p.id, name: p.name ?? p.id, trust: p.trust })),
          });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }),

    register({
      kind: 'exact', path: `${ROUTE_BASE}/vision-models`,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) return sendJson(res, 403, { ok: false, error: 'loopback only' });
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'GET only' }, { allow: 'GET' });
        try {
          const url = new URL(req.url, 'http://localhost');
          const provider = url.searchParams.get('provider');
          const force = url.searchParams.get('refresh') === '1';
          const lang = url.searchParams.get('lang');
          adoptLang(lang);
          const { listVisionModels } = await import('../multimodal.mjs');
          return sendJson(res, 200, { ok: true, models: await listVisionModels(provider, force, () => readGlobalConfig(), lang) });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }),

    register({
      kind: 'exact', path: `${ROUTE_BASE}/provider-test`,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) return sendJson(res, 403, { ok: false, error: 'loopback only' });
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' }, { allow: 'POST' });
        if (requireJsonContentType(res, req)) return;
        try {
          // The entry comes from the panel form so unsaved edits can be probed.
          const entry = await readJsonObjectBody(req);
          adoptLang(entry?.lang);
          const { testProvider } = await import('../multimodal.mjs');
          const result = await testProvider(entry, entry?.lang);
          return sendJson(res, 200, { ok: true, result });
        } catch (err) {
          if (err instanceof HubRequestError) {
            return sendJson(res, err.status, { ok: false, error: err.message, ...(err.code ? { code: err.code } : {}) });
          }
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }),

    register({
      kind: 'exact', path: `${ROUTE_BASE}/install/status`,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) return sendJson(res, 403, { ok: false, error: 'loopback only' });
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'GET only' }, { allow: 'GET' });
        try {
          const { installStatus } = await loadInstallModule();
          return sendJson(res, 200, { ok: true, status: installStatus() });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }),

    register({
      kind: 'exact', path: `${ROUTE_BASE}/install`,
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) return sendJson(res, 403, { ok: false, error: 'loopback only' });
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' }, { allow: 'POST' });
        if (requireJsonContentType(res, req)) return;
        let requestedTarget;
        try {
          const {
            target,
            statusline,
            agyPermissions,
            permissions,
            allowSafePermissions,
            allowDispatchPermissions,
          } = await readJsonObjectBody(req);
          requestedTarget = target;
          const {
            installClaudeCode, installCodex, installHudSegment, uninstallClaudeCode, uninstallCodex,
            installAgy, installGrok, uninstallAgy, uninstallGrok,
          } = await loadInstallModule();
          if (target === 'claude') {
            const base = await installClaudeCode({ statusline: !!statusline });
            const hud = installHudSegment({});
            return sendJson(res, 200, {
              ok: base.ok,
              actions: [...base.actions, ...hud.actions.map((a) => `hud: ${a}`)],
            });
          }
          if (target === 'codex') return sendJson(res, 200, installCodex({}));
          if (target === 'agy') {
            return sendJson(res, 200, installAgy({
              ...(agyPermissions !== undefined ? { agyPermissions } : {}),
              ...(permissions !== undefined ? { permissions } : {}),
              ...(allowSafePermissions !== undefined ? { allowSafePermissions } : {}),
              ...(allowDispatchPermissions !== undefined ? { allowDispatchPermissions } : {}),
            }));
          }
          if (target === 'grok') return sendJson(res, 200, installGrok({}));
          if (target === 'claude-uninstall') return sendJson(res, 200, await uninstallClaudeCode({}));
          if (target === 'codex-uninstall') return sendJson(res, 200, uninstallCodex({}));
          if (target === 'agy-uninstall') return sendJson(res, 200, uninstallAgy({}));
          if (target === 'grok-uninstall') return sendJson(res, 200, uninstallGrok({}));
          return sendJson(res, 400, { ok: false, error: 'target must be claude | codex | agy | grok | claude-uninstall | codex-uninstall | agy-uninstall | grok-uninstall' });
        } catch (err) {
          if (err instanceof HubRequestError) {
            return sendJson(res, err.status, { ok: false, error: err.message, ...(err.code ? { code: err.code } : {}) });
          }
          // I-03: invalid agyPermissions is a caller error (400), not 500.
          if (requestedTarget === 'agy' && AGY_PERMISSION_ERROR_RE.test(String(err?.message ?? ''))) {
            return sendJson(res, 400, {
              ok: false,
              error: err?.message ?? String(err),
              code: 'INVALID_AGY_PERMISSIONS',
            });
          }
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }),
  ];
}
