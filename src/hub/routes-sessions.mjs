// @ts-check
// Persistent-session HTTP routes (`/sessions`, `/sessions/:id/turns`, `/sessions/:id/close`).
// Extracted from routes.mjs to reduce handler fan-out (L-28).
//
// REALM RULE (absolute): only Node built-ins and sibling relative modules.

import { HubRequestError } from './persistent-sessions.mjs';
import {
  ROUTE_BASE,
  isLoopbackRequest,
  requireJsonContentType,
  sendShuttingDown,
  sendJson,
  adoptLang,
  readJsonObjectBody,
  decodePathSegment,
} from './http-helpers.mjs';

/**
 * Mount the `/sessions` prefix route (`auth: 'anonymous'`).
 */
export function mountSessionRoutes({ register, hub, lifecycle }) {
  return [
    register({
      kind: 'prefix', path: `${ROUTE_BASE}/sessions`, auth: 'anonymous',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) return sendJson(res, 403, { ok: false, error: 'loopback only' });
        try {
          const url = new URL(req.url, 'http://localhost');
          const parts = url.pathname.slice(`${ROUTE_BASE}/sessions`.length).split('/').filter(Boolean);
          if (req.method === 'GET' && parts.length === 0) {
            return sendJson(res, 200, { ok: true, sessions: hub.listPersistentSessions() });
          }
          if (req.method === 'POST' && parts.length === 2 && parts[1] === 'turns') {
            if (lifecycle.isDraining()) return sendShuttingDown(res);
            if (requireJsonContentType(res, req)) return undefined;
            const sessionId = decodePathSegment(parts[0]);
            const body = await readJsonObjectBody(req);
            if (lifecycle.isDraining()) return sendShuttingDown(res);
            adoptLang(body?.lang);
            // L-15: strip test-only worktreeBaseDir from public HTTP payloads.
            const { worktreeBaseDir: _drop1, worktree_base_dir: _drop2, ...turnBody } = body;
            const job = await hub.spawnPersistentTurn({ ...turnBody, sessionId });
            return sendJson(res, 200, { ok: true, session_id: job.sessionId, turn_index: job.turnIndex, job: hub.view(job, true) });
          }
          if (req.method === 'POST' && parts.length === 2 && parts[1] === 'close') {
            if (requireJsonContentType(res, req)) return undefined;
            const sessionId = decodePathSegment(parts[0]);
            const body = await readJsonObjectBody(req);
            adoptLang(body?.lang);
            // M-22: do not record tombstones for non-existent/forged session IDs.
            const result = await hub.closePersistentSession(sessionId, { reason: body?.reason, onlyIfKnown: true });
            return sendJson(res, 200, { ok: true, ...result });
          }
          return sendJson(res, 404, { ok: false, error: 'unknown sessions endpoint' });
        } catch (err) {
          if (err instanceof HubRequestError) {
            return sendJson(res, err.status, { ok: false, error: err.message, code: err.code });
          }
          if (err?.name === 'PermissionError') {
            return sendJson(res, 400, { ok: false, error: err.message, code: err.code ?? 'INVALID_PERMISSION' });
          }
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }),
  ];
}
