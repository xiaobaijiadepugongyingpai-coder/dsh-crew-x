// Client for the in-host workers-hub jobs API. When a DSH web instance with the
// dsh-crew bundle is running, jobs run inside it (sessions visible in the
// Web UI); otherwise the MCP server falls back to standalone runtimes.

import { GLOBAL_CONFIG_DEFAULTS, readGlobalConfig } from './install/install.mjs';
import { pluginEnv } from './plugin-env.mjs';
import { isPidAlive, normalizeLoopbackHubUrl, readHubDiscovery } from './hub-discovery.mjs';

const POSITIVE_PROBE_TTL_MS = 10_000;
// A negative probe is only trusted for a moment. The hub can appear at any time
// (Desktop opens, the user installs the plugin, a restart moves the port), and a
// long negative cache turns "the hub is up now" into a dispatch that silently
// falls back to standalone for the rest of the TTL window.
const NEGATIVE_PROBE_TTL_MS = 1_000;

// `ping` budget. 800ms was shorter than a Windows loopback SYN round trip under
// load, which produced phantom "hub unavailable" verdicts; 2s covers it without
// making a genuinely absent hub feel slow (a closed port answers at once).
const PING_TIMEOUT_MS = 2_000;
const PING_RETRY_DELAY_MS = 250;

// Bounded backoff for an IDEMPOTENT GET that hit a transient transport error.
const GET_RETRY_DELAYS_MS = [250, 750, 1_500];

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function stripTrailingSlash(url) {
  return typeof url === 'string' ? url.trim().replace(/\/+$/, '') : '';
}

const DEFAULT_HUB_URL = stripTrailingSlash(GLOBAL_CONFIG_DEFAULTS?.hub_url ?? '') || 'http://127.0.0.1:3080';

/**
 * Strip credentials, query string, and hash fragment before surfacing a hub URL.
 */
export function redactHubUrl(url) {
  if (typeof url !== 'string' || url.trim() === '') return null;
  try {
    const parsed = new URL(url.trim());
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    const formatted = parsed.pathname === '/' ? parsed.origin : `${parsed.origin}${parsed.pathname}`;
    return stripTrailingSlash(formatted) || null;
  } catch {
    return null;
  }
}

function isConnRefused(err) {
  if (!err) return false;
  if (err.code === 'ECONNREFUSED' || err.cause?.code === 'ECONNREFUSED') return true;
  const agg = err.cause?.errors;
  return Array.isArray(agg) && agg.length > 0 && agg.every((e) => e?.code === 'ECONNREFUSED');
}

/**
 * True for an error that says "the connection blipped", not "the hub is gone".
 *
 * These are the errors a busy or momentarily-restarted hub produces: a timeout
 * (undici's TimeoutError), a reset socket, a closed stream mid-response. They
 * are worth retrying because the SAME base is very likely to answer a moment
 * later. `ECONNREFUSED` is deliberately NOT transient in the same sense — the
 * port is closed, so retrying the same base only burns the caller's deadline —
 * and is handled by the re-discovery path instead.
 */
function isTransientTransportError(err) {
  if (!err) return false;
  const codes = new Set();
  if (typeof err.code === 'string') codes.add(err.code);
  if (typeof err.cause?.code === 'string') codes.add(err.cause.code);
  if (err.cause?.name === 'TimeoutError' || err.name === 'TimeoutError') codes.add('TimeoutError');
  if (Array.isArray(err.cause?.errors)) {
    for (const inner of err.cause.errors) {
      if (typeof inner?.code === 'string') codes.add(inner.code);
      if (inner?.name === 'TimeoutError') codes.add('TimeoutError');
    }
  }
  return codes.has('TimeoutError')
    || codes.has('ECONNRESET')
    || codes.has('UND_ERR_SOCKET')
    || codes.has('EPIPE');
}

/**
 * True when an aborted request was aborted by our OWN `AbortSignal.timeout`
 * rather than by the caller's signal.
 *
 * The distinction matters: a per-request timeout is retryable (the hub may
 * simply be slow this once), while a caller that aborted wants out NOW and must
 * not be held for another backoff ladder.
 */
function isOwnTimeoutAbort(err, callerSignal) {
  if (!err) return false;
  if (callerSignal?.aborted) return false;
  if (err.name === 'AbortError' || err.code === 'ABORT_ERR') return true;
  if (err.cause?.name === 'AbortError' || err.cause?.code === 'ABORT_ERR') return true;
  // undici wraps a timeout abort in its own TimeoutError type.
  return err.name === 'TimeoutError' || err.cause?.name === 'TimeoutError';
}

/** Idempotent verbs may be retried; a POST may not (it may already have landed). */
function isIdempotentMethod(method) {
  if (method === undefined || method === null) return true; // fetch defaults to GET
  return String(method).toUpperCase() === 'GET';
}

/**
 * Resolve ordered candidate hub base URLs for the current lookup.
 * - Explicit `DSHPLUGIN_CREW_HUB` (or legacy `DSH_CREW_HUB`) wins exclusively.
 * - Custom `config.hub_url` (anything other than default `:3080`) is tried
 *   before a live discovery file, with the discovery file as fallback.
 * - Default `:3080` prefers a live `~/.config/dsh-crew/hub.json` entry first so
 *   ephemeral Desktop ports connect immediately without waiting for `:3080` to
 *   timeout. Users running multiple instances who need to pin one specific hub
 *   can set a custom `hub_url` or `DSHPLUGIN_CREW_HUB`.
 */
export function resolveHubCandidates({ env, config, discovery } = {}) {
  const envRaw = pluginEnv('CREW_HUB', env ? { env } : undefined);
  if (typeof envRaw === 'string' && envRaw.trim() !== '') {
    const cleaned = stripTrailingSlash(envRaw);
    return cleaned ? [cleaned] : [];
  }

  let cfg = config;
  if (cfg === undefined) {
    try { cfg = readGlobalConfig(); } catch { cfg = null; }
  }
  const configUrl = stripTrailingSlash(cfg?.hub_url ?? '');

  let disc = discovery;
  if (disc === undefined) {
    try { disc = readHubDiscovery(); } catch { disc = null; }
  }
  let pidAlive = false;
  if (disc) {
    try { pidAlive = isPidAlive(disc.pid) !== false; } catch { pidAlive = false; }
  }
  const discUrl = pidAlive ? stripTrailingSlash(normalizeLoopbackHubUrl(disc.url) ?? '') : null;

  const rawList = configUrl !== '' && configUrl !== DEFAULT_HUB_URL
    ? [configUrl, discUrl]
    : [discUrl, configUrl || DEFAULT_HUB_URL];

  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

/**
 * Create a dynamic hub client (used as a singleton in production and directly
 * instantiated with injected readers in tests).
 */
export function createHubClient({
  readConfig = readGlobalConfig,
  readDiscovery = readHubDiscovery,
  env,
  fetchImpl = fetch,
} = {}) {
  let activeBase = null;
  let lastProbe = { at: 0, ok: false, base: null, candidatesKey: null };
  let inFlightProbe = null;
  let stateEpoch = 0;
  let probeSeq = 0;

  const safeRead = (fn) => {
    try { return fn(); } catch { return null; }
  };

  const getCandidates = () => resolveHubCandidates({
    env,
    config: safeRead(readConfig),
    discovery: safeRead(readDiscovery),
  });

  async function pingBase(base) {
    // One retry, and ONLY for a transient failure. A refused connection means
    // the port is closed and answers instantly (or, on Windows, after the TCP
    // SYN retry) — retrying it would double the cost of every offline probe and
    // push `mode: "auto"` users past their patience before the standalone
    // fallback even starts.
    const ping = async () => {
      const res = await fetchImpl(`${base}/_dsh/dsh-crew/ping`, { signal: AbortSignal.timeout(PING_TIMEOUT_MS) });
      const body = await res.json();
      return res.ok && body?.service === 'dsh-crew-hub';
    };
    try {
      return await ping();
    } catch (err) {
      if (isConnRefused(err) || !isTransientTransportError(err)) return false;
      await sleep(PING_RETRY_DELAY_MS);
      try {
        return await ping();
      } catch {
        return false;
      }
    }
  }

  async function hubAvailable({ force = false } = {}) {
    const now = Date.now();
    const candidates = getCandidates();
    const candidatesKey = candidates.join('|');

    if (!force) {
      if (
        lastProbe.ok &&
        activeBase &&
        lastProbe.base === activeBase &&
        candidatesKey === lastProbe.candidatesKey &&
        now - lastProbe.at < POSITIVE_PROBE_TTL_MS
      ) {
        return true;
      }
      if (
        !lastProbe.ok &&
        candidatesKey === lastProbe.candidatesKey &&
        now - lastProbe.at < NEGATIVE_PROBE_TTL_MS
      ) {
        return false;
      }
    }

    if (
      inFlightProbe &&
      inFlightProbe.candidatesKey === candidatesKey &&
      inFlightProbe.startedEpoch === stateEpoch
    ) {
      return inFlightProbe.promise;
    }

    const epochAtStart = stateEpoch;
    const seqAtStart = ++probeSeq;
    const entry = { candidatesKey, startedEpoch: epochAtStart, promise: null };

    const runProbe = async () => {
      for (const candidate of candidates) {
        if (await pingBase(candidate)) {
          if (stateEpoch === epochAtStart && probeSeq === seqAtStart) {
            activeBase = candidate;
            lastProbe = { at: Date.now(), ok: true, base: candidate, candidatesKey };
          }
          return true;
        }
      }
      if (stateEpoch === epochAtStart && probeSeq === seqAtStart) {
        activeBase = null;
        lastProbe = { at: Date.now(), ok: false, base: null, candidatesKey };
      }
      return false;
    };

    entry.promise = runProbe().finally(() => {
      if (inFlightProbe === entry) inFlightProbe = null;
    });
    inFlightProbe = entry;
    return entry.promise;
  }

  async function call(path, init) {
    const { timeoutMs = 30_000, ...restInit } = init ?? {};
    const makeFetchInit = () => {
      const timeoutSignal = Number.isFinite(timeoutMs) && timeoutMs > 0
        ? AbortSignal.timeout(timeoutMs)
        : null;
      const signal = restInit.signal && timeoutSignal && typeof AbortSignal.any === 'function'
        ? AbortSignal.any([restInit.signal, timeoutSignal])
        : (restInit.signal ?? timeoutSignal ?? undefined);
      return signal ? { ...restInit, signal } : { ...restInit };
    };

    const candidates = getCandidates();
    if (!activeBase || candidates.join('|') !== lastProbe.candidatesKey) {
      await hubAvailable();
    }
    let base = activeBase ?? candidates[0];
    if (!base) throw new Error('DSH hub URL is not configured');

    const callerSignal = restInit.signal;
    const retryable = isIdempotentMethod(restInit.method);

    /**
     * Fetch ONE attempt against `targetBase`, retrying transient blips on that
     * SAME base.
     *
     * Two error families are treated differently, because they mean different
     * things:
     *
     * - A transient failure (`TimeoutError`, `ECONNRESET`, `UND_ERR_SOCKET`,
     *   an internal timeout abort) says the hub was busy or the socket blipped.
     *   The first retries stay on `base`: a single slow response from a healthy
     *   hub must not be read as "the hub moved". Doing that used to bump
     *   `stateEpoch`, drop `activeBase` and force a full re-discovery — turning
     *   a one-off timeout into a multi-second detour and, with several callers
     *   in flight, into a probe storm.
     * - `ECONNREFUSED` says the PORT is closed: the hub restarted on a new port
     *   or died. Retrying the same dead port only burns the caller's deadline,
     *   so it propagates at once and the caller re-discovers (which is exactly
     *   the switch the situation needs, and what keeps `mode: "auto"` offline
     *   fallback fast).
     */
    const attemptAgainst = async (targetBase) => {
      let lastErr = null;
      for (let attempt = 0; attempt <= GET_RETRY_DELAYS_MS.length; attempt += 1) {
        if (callerSignal?.aborted) throw lastErr ?? new Error('request aborted by caller');
        try {
          return await fetchImpl(`${targetBase}/_dsh/dsh-crew${path}`, makeFetchInit());
        } catch (err) {
          lastErr = err;
          const transient = !isConnRefused(err)
            && (isTransientTransportError(err) || isOwnTimeoutAbort(err, callerSignal));
          // POSTs are never retried (the request may already have landed); a
          // caller-initiated abort is final; a closed port is final here.
          if (!retryable || !transient) throw err;
          if (attempt === GET_RETRY_DELAYS_MS.length) throw err;
          await sleep(GET_RETRY_DELAYS_MS[attempt]);
        }
      }
      throw lastErr ?? new Error('hub request failed');
    };

    const attempted = base;
    let res;
    try {
      res = await attemptAgainst(base);
    } catch (err) {
      // Re-discovery is the LAST resort, not the first response to a hiccup:
      // only an exhausted same-base ladder (or an outright refusal) gets here.
      // A CAS check keeps a stale caller from clobbering a base another request
      // already moved on to.
      if (activeBase === attempted) {
        stateEpoch += 1;
        activeBase = null;
        lastProbe = { at: 0, ok: false, base: null, candidatesKey: null };
      }
      const callerAborted = Boolean(callerSignal?.aborted);
      // A refused TCP port means the request never reached any server, so even
      // a non-idempotent POST can safely re-discover a restarted hub port.
      const safeToRetry = retryable || isConnRefused(err);
      if (!callerAborted && safeToRetry && (await hubAvailable({ force: true })) && activeBase) {
        base = activeBase;
        res = await attemptAgainst(base);
      } else {
        throw err;
      }
    }

    const raw = await res.text();
    let body = null;
    if (raw !== '') {
      try {
        body = JSON.parse(raw);
      } catch (parseErr) {
        const err = new Error(`hub returned non-JSON response (${res.status})`, { cause: parseErr });
        err.status = res.status;
        throw err;
      }
    }
    if (!res.ok || !body || typeof body !== 'object' || body.ok === false) {
      const err = new Error(body?.error ?? `hub request failed (${res.status})`);
      err.status = res.status;
      // A refusal carries a stable machine-readable code next to its prose
      // (SESSION_BUSY / SESSION_CLOSED / SESSION_CWD_MISMATCH /
      // SESSION_PRESET_MISMATCH / SESSION_RESUME_FAILED / INVALID_PERSISTENT_ARGS
      // / PERSISTENT_SESSIONS_DISABLED ...), so callers can branch on the reason
      // instead of matching English. Only attached when the hub actually sent
      // one: `err.code` is otherwise undefined, never a stale/guessed value.
      const code = body && typeof body === 'object' ? body.code : undefined;
      if (code !== undefined) err.code = code;
      throw err;
    }
    return body;
  }

  /**
   * One long-poll may never outlive the runtime's request timeouts. Node's
   * fetch (undici) aborts a request whose response headers have not arrived
   * within 300 s, and the hub sends nothing until the job settles — so a
   * `?wait=2700` poll dies at five minutes with a bare "fetch failed" while the
   * job keeps running server-side. Measured on 2026-08-19: dispatches of 2 s and
   * 4 m 03 s returned normally; 14 m, 22 m, 35 m and 41 m all failed that way.
   * Slicing the wait keeps every individual request short enough that no
   * runtime, proxy or load balancer can cut it.
   */
  const MAX_POLL_SLICE_SECONDS = 60;

  const hub = {
    probe: (binding) => call('/worker-probe', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(binding) }).then(b => b.result),
    spawn: (spec) => {
      const payload = {
        ...spec,
        ...(spec?.permission !== undefined ? { permission: spec.permission } : {}),
        ...(spec?.preset !== undefined ? { preset: spec.preset } : {}),
      };
      return call('/jobs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }).then((b) => b.job);
    },
    list: () => call('/jobs').then((b) => b.jobs),
    /**
     * Event-driven multi-job wait (`GET /jobs/wait`).
     *
     * ONE request covers every job the caller is tracking: the hub parks it on
     * the jobs' own `waiters` and answers the moment the requested condition
     * holds. That is the whole point of the route — the alternative (one poll
     * per job, every few seconds) is what used to cost a fork per watcher.
     *
     * `timeoutMs` is derived from the requested window plus a margin so a
     * slow-but-live hub is not mistaken for a dead one; client-side slicing is
     * the route's business now, not the caller's.
     */
    waitJobs: ({ ids, mode = 'all', wait = 0, coalesceMs = 0, signal } = {}) => {
      const params = new URLSearchParams();
      const list = Array.isArray(ids) ? ids : [];
      params.set('ids', list.join(','));
      params.set('mode', mode);
      params.set('wait', String(wait));
      params.set('coalesce_ms', String(coalesceMs));
      return call(`/jobs/wait?${params.toString()}`, {
        timeoutMs: Math.max(30_000, wait * 1000 + 15_000),
        ...(signal === undefined ? {} : { signal }),
      });
    },
    /**
     * Enqueue a whole batch in ONE request (`POST /jobs/batch`).
     *
     * The hub validates every item before starting any, so a bad item refuses
     * the batch with nothing left running — which is what makes a fan-out of
     * 8–10 workers safe to hand over at once.
     */
    spawnBatch: (jobs) => call('/jobs/batch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobs }),
      timeoutMs: 60_000,
    }).then((b) => b.jobs),
    // The LLM routes the HOST has configured. Only the hub can answer this: the
    // MCP server is a separate process with no ctx.llm. Returns [] rather than
    // throwing when the hub is too old to serve the route, so a stale hub
    // degrades to "cannot enumerate" instead of breaking the config tool.
    providers: () => call('/providers').then((b) => ({
      providers: b.providers ?? [],
      bindings: b.bindings ?? null,
    })).catch(() => ({ providers: [], bindings: null })),
    // `waitSeconds = 0` keeps the plain "read it now" semantics; anything longer
    // is served by repeated short waits until the job settles or the budget ends.
    get: async (id, waitSeconds = 0) => {
      const deadline = Date.now() + waitSeconds * 1000;
      for (;;) {
        const remaining = Math.ceil((deadline - Date.now()) / 1000);
        const slice = waitSeconds <= 0 ? 0 : Math.max(1, Math.min(MAX_POLL_SLICE_SECONDS, remaining));
        const job = await call(`/jobs/${id}?wait=${slice}`, { timeoutMs: (slice + 30) * 1000 }).then((b) => b.job);
        if (job.status !== 'running' || waitSeconds <= 0 || Date.now() >= deadline) return job;
      }
    },
    // The hub's state-mutating POST guard (src/hub/index.mjs,
    // requireJsonContentType) refuses any POST that does not declare
    // `content-type: application/json` with a 415 UNSUPPORTED_MEDIA_TYPE. That
    // guard is the cross-origin-simple-request defence and is CORRECT, so this
    // call must declare the type and carry a body like every sibling here
    // (spawn / sessionTurn / closeSession / probe). Sending neither made every
    // MCP `dsh_worker_cancel` fail with 415 — a client-side regression, not a
    // guard bug.
    cancel: (id) => call(`/jobs/${id}/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }).then((b) => b.job),
    // ---------- persistent sessions (opt-in) ----------
    // The hub owns the session pool; these three calls are the whole MCP-side
    // surface. `sessionTurn` starts ONE more turn on an existing session and
    // returns immediately with the job view (the turn itself runs in the hub),
    // so the caller waits through the ordinary `get(id, waitSeconds)` path.
    // The session id is path-encoded: it is opaque hub data, not a slug.
    sessionTurn: (sessionId, spec) => call(`/sessions/${encodeURIComponent(sessionId)}/turns`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(spec ?? {}),
    }).then((b) => b.job),
    listSessions: () => call('/sessions').then((b) => b.sessions ?? []),
    closeSession: (sessionId) => call(`/sessions/${encodeURIComponent(sessionId)}/close`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }).then(({ ok, ...rest }) => rest),
  };

  const getActiveHubUrl = () => activeBase;
  const resetHubClientState = () => {
    stateEpoch += 1;
    probeSeq += 1;
    activeBase = null;
    lastProbe = { at: 0, ok: false, base: null, candidatesKey: null };
    inFlightProbe = null;
  };

  return { hubAvailable, hub, getActiveHubUrl, resetHubClientState };
}

const defaultClient = createHubClient();
export const { hubAvailable, hub, getActiveHubUrl, resetHubClientState } = defaultClient;
