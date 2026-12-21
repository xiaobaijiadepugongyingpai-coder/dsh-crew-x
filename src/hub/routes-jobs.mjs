// @ts-check
// Job HTTP routes (`/jobs`, `/jobs/wait`, `/jobs/:id`, `/jobs/batch`, `/jobs/:id/cancel`).
// Extracted from routes.mjs to reduce handler fan-out (L-28).
//
// REALM RULE (absolute): only Node built-ins and sibling relative modules.

import { readMergedStatus } from '../status-shard.mjs';
import { HubRequestError } from './persistent-sessions.mjs';
import {
  ROUTE_BASE,
  MAX_JOBS_WAIT_SECONDS,
  MAX_JOBS_WAIT_COALESCE_MS,
  isLoopbackRequest,
  requireJsonContentType,
  sendShuttingDown,
  sendJson,
  adoptLang,
  parseWaitSeconds,
  parseBoundedInt,
  readBody,
  readJsonObjectBody,
  decodePathSegment,
} from './http-helpers.mjs';

/** Maximum number of job IDs allowed on `GET /jobs/wait` (L-13). */
export const MAX_JOBS_WAIT_IDS = 200;

/** Max request body size for `POST /jobs` (L-14). */
export const MAX_SINGLE_JOB_BODY_BYTES = 256 * 1024;

/** Max request body size for `POST /jobs/batch` (L-14). */
export const MAX_BATCH_JOB_BODY_BYTES = 1024 * 1024;

function bindDisconnectAbort(req, res) {
  const ac = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) ac.abort();
  };
  res.on?.('close', onClose);
  req?.on?.('aborted', onClose);
  const cleanup = () => {
    try { res.removeListener?.('close', onClose); } catch {}
    try { req?.removeListener?.('aborted', onClose); } catch {}
  };
  return { signal: ac.signal, cleanup };
}

/**
 * Mount the `/jobs` prefix route (`auth: 'anonymous'`).
 */
export function mountJobRoutes({ register, hub, lifecycle }) {
  return [
    register({
      kind: 'prefix', path: `${ROUTE_BASE}/jobs`, auth: 'anonymous',
      handler: async (req, res) => {
        if (!isLoopbackRequest(req)) return sendJson(res, 403, { ok: false, error: 'loopback only' });
        try {
          const url = new URL(req.url, 'http://localhost');
          const parts = url.pathname.slice(`${ROUTE_BASE}/jobs`.length).split('/').filter(Boolean);
          if (req.method === 'GET' && parts.length === 0) {
            const own = [...hub.jobs.values()].map((j) => ({ ...hub.view(j), origin: hub.shard.writer }));
            const foreign = readMergedStatus({ excludeWriter: hub.shard.writer });
            return sendJson(res, 200, { ok: true, jobs: [...own, ...foreign] });
          }
          // `/jobs/wait` MUST be matched before the `:id` wildcard below.
          if (req.method === 'GET' && parts.length === 1 && parts[0] === 'wait') {
            return await handleJobsWait(req, res, url, hub, lifecycle);
          }
          if (req.method === 'GET' && parts.length === 1) {
            return await handleJobGet(req, res, url, parts[0], hub, lifecycle);
          }
          if (req.method === 'POST' && parts.length === 1 && parts[0] === 'batch') {
            if (lifecycle.isDraining()) return sendShuttingDown(res);
            if (requireJsonContentType(res, req)) return undefined;
            const payload = await readJsonObjectBody(req, { limit: MAX_BATCH_JOB_BODY_BYTES });
            if (lifecycle.isDraining()) return sendShuttingDown(res);
            adoptLang(payload?.lang);
            const jobs = payload?.jobs;
            const spawned = await hub.spawnBatch(Array.isArray(jobs) ? jobs : []);
            return sendJson(res, 200, { ok: true, jobs: spawned.map((j) => hub.view(j)) });
          }
          if (req.method === 'POST' && parts.length === 0) {
            if (lifecycle.isDraining()) return sendShuttingDown(res);
            if (requireJsonContentType(res, req)) return undefined;
            const payload = await readJsonObjectBody(req, { limit: MAX_SINGLE_JOB_BODY_BYTES });
            if (lifecycle.isDraining()) return sendShuttingDown(res);
            const job = await hub.spawn(payload);
            return sendJson(res, 200, { ok: true, job: hub.view(job) });
          }
          if (req.method === 'POST' && parts.length === 2 && parts[1] === 'cancel') {
            // Unconditional CSRF/content-type guard: a body-less POST cannot
            // skip the application/json requirement anymore.
            if (requireJsonContentType(res, req)) return undefined;
            try { await readBody(req); } catch { /* the body is advisory here */ }
            const job = await hub.cancel(decodePathSegment(parts[0]));
            if (!job) return sendJson(res, 404, { ok: false, error: 'no such job' });
            return sendJson(res, 200, { ok: true, job: hub.view(job, true) });
          }
          return sendJson(res, 404, { ok: false, error: 'unknown jobs endpoint' });
        } catch (err) {
          if (err instanceof HubRequestError) {
            return sendJson(res, err.status, {
              ok: false,
              error: err.message,
              ...(err.code ? { code: err.code } : {}),
            });
          }
          if (err?.name === 'PermissionError') {
            return sendJson(res, 400, { ok: false, error: err.message, code: err.code ?? 'INVALID_PERMISSION' });
          }
          // L-14: unexpected internal errors return 500 (not 400).
          return sendJson(res, 500, { ok: false, error: err?.message ?? String(err) });
        }
      },
    }),
  ];
}

async function handleJobsWait(req, res, url, hub, lifecycle) {
  const idsParam = url.searchParams.get('ids');
  const ids = typeof idsParam === 'string'
    ? idsParam.split(',').map((id) => id.trim()).filter((id) => id !== '' && id !== 'undefined' && id !== 'null')
    : [];
  if (ids.length === 0) {
    return sendJson(res, 400, { ok: false, error: 'ids must be a non-empty comma-separated list of job ids' });
  }
  if (ids.length > MAX_JOBS_WAIT_IDS) {
    return sendJson(res, 400, { ok: false, error: `ids list exceeds maximum length of ${MAX_JOBS_WAIT_IDS}` });
  }
  const modeParam = url.searchParams.get('mode');
  const mode = modeParam === null || modeParam === '' ? 'all' : modeParam;
  if (mode !== 'any' && mode !== 'all') {
    return sendJson(res, 400, { ok: false, error: 'mode must be "any" or "all"' });
  }
  const waitRaw = url.searchParams.get('wait');
  if (waitRaw !== null && waitRaw !== '' && !/^\d+$/.test(waitRaw)) {
    return sendJson(res, 400, { ok: false, error: 'wait must be a non-negative integer number of seconds' });
  }
  // L-13: clamp huge/unsafe integer wait strings to MAX_JOBS_WAIT_SECONDS instead of 0.
  const parsedWait = parseWaitSeconds(waitRaw);
  const wait = parsedWait === null ? MAX_JOBS_WAIT_SECONDS : Math.min(parsedWait, MAX_JOBS_WAIT_SECONDS);
  const coalesceMs = parseBoundedInt(url.searchParams.get('coalesce_ms'), MAX_JOBS_WAIT_COALESCE_MS);
  if (coalesceMs === null) {
    return sendJson(res, 400, { ok: false, error: 'coalesce_ms must be a non-negative integer number of milliseconds' });
  }
  const { signal, cleanup } = bindDisconnectAbort(req, res);
  lifecycle.enterWaiter();
  try {
    const result = await hub.waitMany({
      ids,
      mode,
      timeoutMs: wait * 1000,
      coalesceMs,
      signal,
    });
    if (signal.aborted && !res.writableEnded) return undefined;
    return sendJson(res, 200, result);
  } finally {
    lifecycle.leaveWaiter();
    cleanup();
  }
}

async function handleJobGet(req, res, url, rawId, hub, lifecycle) {
  const jobId = decodePathSegment(rawId);
  const wait = parseWaitSeconds(url.searchParams.get('wait'));
  if (wait === null) return sendJson(res, 400, { ok: false, error: 'wait must be a non-negative integer number of seconds' });
  let job;
  if (wait > 0) {
    const { signal, cleanup } = bindDisconnectAbort(req, res);
    lifecycle.enterWaiter();
    try {
      job = await hub.wait(jobId, Math.min(wait, 600) * 1000, { signal });
      if (signal.aborted && !res.writableEnded) return undefined;
    } finally {
      lifecycle.leaveWaiter();
      cleanup();
    }
  } else {
    job = await hub.wait(jobId, 0);
  }
  if (!job) return sendJson(res, 404, { ok: false, error: 'no such job' });
  return sendJson(res, 200, { ok: true, job: hub.view(job, true) });
}
