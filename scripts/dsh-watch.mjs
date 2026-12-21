#!/usr/bin/env node
// dsh-watch — wait quietly for one or more DSH Hub jobs (hub-*) to reach a
// terminal state, then print exactly ONE JSON line on stdout.
//
//   node scripts/dsh-watch.mjs --job <id1[,id2...]> [--mode all|any] [--coalesce <sec>]
//                               [--deadline <sec>] [--poll <sec>]
//
// Zero third-party dependencies: node: builtins plus ../src/hub-client.mjs.
// Nothing is printed while watching — stdout receives the final line and
// nothing else — so an orchestrator can pipe/parse it without noise. The line
// is compact but NEVER at the price of a job id: every id is always printed in
// full (see formatCompactLine's three-level ladder).
//
// Transport (v0.3.0): the watcher is EVENT-DRIVEN. It consumes the hub's
// multi-job long-poll `GET /_dsh/dsh-crew/jobs/wait` in ≤60 s slices, so the
// hub answers the moment a job settles instead of on a poll cadence. A hub
// too old to serve that route answers 404, and the watcher latches a fallback
// to per-job `GET /jobs/:id?wait=0` polling at the `--poll` cadence.
//
// `--deadline 0` (the default) means NO wall-clock deadline: the watcher waits
// until the jobs really settle (a stuck worker is the hub's stall_timeout_sec
// business, not this process's). A positive deadline bounds the wait by the
// clock and exits 2 with the current snapshot and a ready-to-run
// `next_watch_cmd` when it expires.
//
// Exit codes: 0 = settled (or partially settled + missing), 2 = deadline,
// 1 = bad CLI arguments / every requested id missing / hub unreachable.
//
// Transport (v0.4.0): `--hub-url <url>` PINS the watcher to the hub that
// accepted the jobs. Discovery keeps moving while a batch runs (DSH Desktop
// opens and publishes an ephemeral port, a managed hub drains and a new one
// starts), so an unpinned watcher can read another hub's job list and report
// perfectly healthy jobs as "missing". The orchestrator therefore stamps
// `--hub-url` into every watch_cmd and into `next_watch_cmd`, and the value is
// validated with the same loopback rule the hub discovery file uses.
//
// The hub client (`hub.waitJobs` / `hub.get(id, 0)`) is the same one the MCP
// server uses. A 404 from `/jobs/wait` means "old hub" and latches the legacy
// fallback; a 404 from `/jobs/:id` means "no such job", reported as the
// terminal pseudo-state "missing".

import { pathToFileURL, fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { hub } from '../src/hub-client.mjs';
import { normalizeLoopbackHubUrl } from '../src/hub-discovery.mjs';

/** Exit-code contract, exported so tests and callers share one source. */
export const EXIT_CODES = Object.freeze({ settled: 0, unreachable: 1, badArgs: 1, deadline: 2 });

/** Longest single `/jobs/wait` slice (the hub clamps to the same ceiling). */
export const MAX_WAIT_SLICE_SEC = 60;

/** Consecutive whole-slice transport failures before "unreachable". */
export const MAX_UNREACHABLE_STREAK = 5;

/** Floor of the adaptive one-line budget: `max(8192, jobs * 512)`. */
export const MIN_LINE_CHARS = 8192;
const LINE_CHARS_PER_JOB = 512;

const DEFAULT_DEADLINE_SEC = 0;
const DEFAULT_POLL_SEC = 4;
const MIN_POLL_SEC = 1;
const MAX_POLL_SEC = 30;
const MIN_COALESCE_SEC = 0;
const MAX_COALESCE_SEC = 30;
const POLL_ENV = 'DSH_WATCH_POLL_MS';
const ERROR_CLIP_CHARS = 120;

// ---------------------------------------------------------------------------
// argv parsing
// ---------------------------------------------------------------------------

/**
 * Parse the watch CLI.
 *
 * @param {string[]} argv  arguments WITHOUT the node/script prefix
 * @param {Record<string,string|undefined>} [env]  defaults to process.env
 * @returns {{ok:true,jobs:string[],mode:'any'|'all',coalesceSec:number,coalesceMs:number,
 *            deadlineSec:number,pollSec:number,pollMs:number,scriptPath:string}
 *          |{ok:false,error:string,r:'bad_args',jobs:string[],mode:'any'|'all',coalesceSec:number,
 *            coalesceMs:number,deadlineSec:number,pollSec:number,pollMs:number,scriptPath:string}}
 *
 * `--job` accepts a comma-separated list and may repeat; ids are trimmed,
 * de-duplicated (order preserved) and empty entries dropped.
 * `--deadline` accepts `n >= 0` and DEFAULTS TO 0 (no deadline); `--coalesce`
 * accepts `0 <= sec <= 30`; `--poll` is clamped to 1..30 s. `DSH_WATCH_POLL_MS`
 * (positive integer milliseconds) overrides the interval so unit tests can run
 * a whole watch in tens of ms.
 * `--hub-url` pins the watch to one hub base URL; it must survive
 * `normalizeLoopbackHubUrl` (loopback http(s) with an explicit port), else the
 * whole invocation is `bad_args`. Omitted means "use dynamic discovery".
 */
export function parseWatchArgs(argv = [], env = process.env) {
  const list = Array.isArray(argv) ? argv : [];
  const rawJobs = [];
  const values = new Map(); // option name -> raw string
  let error = null;
  const setError = (message) => { if (error === null) error = message; };

  for (let i = 0; i < list.length; i += 1) {
    const token = list[i];
    if (typeof token !== 'string' || token === '') continue;
    if (!token.startsWith('--')) continue; // stray positionals are ignored
    const eq = token.indexOf('=');
    const name = eq === -1 ? token : token.slice(0, eq);
    let value = eq === -1 ? undefined : token.slice(eq + 1);
    if (!KNOWN_OPTIONS.has(name)) {
      setError(`unknown option ${name}`);
      continue;
    }
    if (name === '--job') {
      if (value === undefined) {
        const next = list[i + 1];
        if (next === undefined || (typeof next === 'string' && next.startsWith('--'))) {
          setError(`missing value for ${name}`);
          continue;
        }
        value = next;
        i += 1;
      }
      rawJobs.push(value);
      continue;
    }
    if (value === undefined) {
      const next = list[i + 1];
      if (next === undefined || (typeof next === 'string' && next.startsWith('--'))) {
        setError(`missing value for ${name}`);
        continue;
      }
      value = next;
      i += 1;
    }
    values.set(name, value);
  }

  const jobs = dedupe(
    rawJobs
      .flatMap((value) => String(value).split(','))
      .map((id) => id.trim())
      .filter((id) => id !== ''),
  );

  let deadlineSec = DEFAULT_DEADLINE_SEC;
  if (values.has('--deadline')) {
    const text = String(values.get('--deadline')).trim();
    const n = Number(text);
    if (text === '' || !Number.isFinite(n) || n < 0) setError('invalid --deadline');
    else deadlineSec = n;
  }

  let coalesceSec = MIN_COALESCE_SEC;
  if (values.has('--coalesce')) {
    const text = String(values.get('--coalesce')).trim();
    const n = Number(text);
    if (text === '' || !Number.isFinite(n) || n < MIN_COALESCE_SEC || n > MAX_COALESCE_SEC) {
      setError('invalid --coalesce');
    } else {
      coalesceSec = n;
    }
  }

  let pollSec = DEFAULT_POLL_SEC;
  if (values.has('--poll')) {
    // `--poll` has no invalid form by design: the spec calls for a clamp, so a
    // value outside 1..30 s (or one that is not a number at all) is pulled back
    // into range rather than rejected — a bad cadence must never abort a watch.
    const n = Number(String(values.get('--poll')).trim());
    if (Number.isFinite(n)) pollSec = clamp(n, MIN_POLL_SEC, MAX_POLL_SEC);
  }

  let mode = 'all';
  if (values.has('--mode')) {
    const text = String(values.get('--mode')).trim().toLowerCase();
    if (text === 'any' || text === 'all') mode = text;
    else setError('invalid --mode');
  }

  // A pinned hub must be a loopback http(s) base: the value ends up in a shell
  // command line (`next_watch_cmd`) and in an outbound request, so garbage is
  // refused here rather than surfacing as a confusing "unreachable" later.
  let hubUrl = null;
  if (values.has('--hub-url')) {
    const normalized = normalizeLoopbackHubUrl(String(values.get('--hub-url')));
    if (normalized === null) setError('invalid --hub-url');
    else hubUrl = normalized;
  }

  let pollMs = Math.round(pollSec * 1000);
  // `DSH_WATCH_POLL_MS` (positive integer milliseconds) takes priority over
  // `--poll` so unit tests can drive a whole watch at a 10–20 ms cadence
  // without tripping the 1 s floor. Both interval fields report the value that
  // is actually used, so no reader has to know about the override.
  const envRaw = env?.[POLL_ENV];
  if (envRaw !== undefined && envRaw !== null && String(envRaw).trim() !== '') {
    const ms = Number(String(envRaw).trim());
    if (Number.isInteger(ms) && ms > 0) {
      pollMs = ms;
      pollSec = ms / 1000;
    }
  }

  if (jobs.length === 0) setError('missing --job');

  const base = {
    jobs,
    mode,
    coalesceSec,
    coalesceMs: Math.round(coalesceSec * 1000),
    deadlineSec,
    pollSec,
    pollMs,
    hubUrl,
    scriptPath: scriptPathForCli(),
  };
  if (error !== null) return withAliases({ ok: false, r: 'bad_args', error, ...base });
  return withAliases({ ok: true, ...base });
}

const KNOWN_OPTIONS = new Set(['--job', '--deadline', '--poll', '--mode', '--coalesce', '--hub-url']);

/** The absolute path of THIS script, as `node <path>` would re-invoke it. */
function scriptPathForCli() {
  const own = fileURLToPath(import.meta.url);
  const entry = process.argv[1];
  if (typeof entry !== 'string' || entry === '') return own;
  try {
    if (pathToFileURL(resolve(entry)).href === import.meta.url) return resolve(entry);
    if (process.platform === 'win32'
      && pathToFileURL(resolve(entry)).href.toLowerCase() === import.meta.url.toLowerCase()) {
      return resolve(entry);
    }
  } catch {
    // fall through to the module's own path
  }
  return own;
}

// ---------------------------------------------------------------------------
// watch loop
// ---------------------------------------------------------------------------

/**
 * Wait until the settle condition (mode any/all) or a stop condition (deadline,
 * every id missing, hub unreachable) holds. Never writes to stdout.
 *
 * Injected for tests: `hub` (an object exposing `waitJobs` and/or `get`), `hubUrl`
 * (pin to one hub base), `sleep`, `now`, `pollMs`, `coalesceMs`, `deadlineMs`,
 * `scriptPath`.
 *
 * @returns {Promise<{ok:boolean,
 *   r:'settled'|'deadline'|'missing'|'unreachable'|'bad_args',
 *   settled?:object[], run?:string[], missing?:string[], next_watch_cmd?:string, e?:string}>}
 */
export async function runWatch(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const ids = dedupe(
    toStringList(opts.jobs ?? opts.jobIds ?? opts.job)
      .flatMap((value) => String(value).split(','))
      .map((id) => id.trim())
      .filter((id) => id !== ''),
  );
  if (ids.length === 0) return { ok: false, r: 'bad_args', e: 'missing --job' };

  // A bad pin is an argument error, like a missing --job: the caller asked for
  // something this watcher cannot do, so it must not quietly watch a hub the
  // caller did not name.
  const wantHubUrl = opts.hubUrl !== undefined && opts.hubUrl !== null && String(opts.hubUrl).trim() !== '';
  const normalizedHubUrl = wantHubUrl ? normalizeLoopbackHubUrl(String(opts.hubUrl)) : null;
  if (wantHubUrl && normalizedHubUrl === null) return { ok: false, r: 'bad_args', e: 'invalid --hub-url' };

  const mode = normalizeMode(opts.mode);
  const client = resolveClient(opts.hub, normalizedHubUrl);
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : (ms) => delay(ms);
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const deadlineMs = resolveDeadlineMs(opts);
  const coalesceMs = resolveCoalesceMs(opts);
  const pollMs = resolveIntervalMs(opts);
  const scriptPath = typeof opts.scriptPath === 'string' && opts.scriptPath !== ''
    ? opts.scriptPath
    : fileURLToPath(import.meta.url);

  // The wall clock only bounds the wait when the caller asked for one. With
  // `--deadline 0` there is no outer deadline at all and no round cap either,
  // so a legitimately slow job is never cut short (the hub's stall_timeout_sec
  // is the only backstop).
  const startedAt = now();
  const deadlineReached = () => Number.isFinite(deadlineMs) && now() - startedAt >= deadlineMs;
  const remainingMs = () => (Number.isFinite(deadlineMs) ? Math.max(0, deadlineMs - (now() - startedAt)) : Infinity);

  let unreachableStreak = 0;
  let legacyFallback = false;
  // L-08: coalescing window preserved across both legacy polls and 60s wait slices.
  let coalesceUntil = null;

  // Every watched id owns one record for the whole run: a job that settles
  // keeps its last known state instead of being re-queried, which is what
  // makes the final snapshot a real timeline rather than a last-round slice.
  const records = new Map();
  for (const id of ids) records.set(id, { id, st: 'running', sr: null, s: 0 });
  const settledIds = new Set();
  const missingIds = new Set();

  const snapshotResult = (ok, r) => {
    const settled = ids.filter((id) => settledIds.has(id)).map((id) => records.get(id));
    const run = ids.filter((id) => !settledIds.has(id) && !missingIds.has(id));
    const missing = ids.filter((id) => missingIds.has(id));
    const out = { ok, r, settled, run };
    if (missing.length > 0) out.missing = missing;
    if (run.length > 0) {
      // `Infinity` (no deadline) is spelled `0` on the command line, exactly
      // like the argument that produced it.
      out.next_watch_cmd = buildNextWatchCmd({
        ids: run,
        mode,
        coalesceSec: coalesceMs / 1000,
        deadlineSec: Number.isFinite(deadlineMs) ? deadlineMs / 1000 : 0,
        hubUrl: normalizedHubUrl,
        scriptPath,
      });
    }
    return out;
  };

  for (;;) {
    const pending = ids.filter((id) => !settledIds.has(id) && !missingIds.has(id));
    if (coalesceUntil !== null) {
      // Legacy coalescing window is open: it overrides the `any` early exit
      // until it expires (or the outer deadline cuts it short, since at least
      // one job has already settled) — or everything settles early.
      if (pending.length === 0 || now() >= coalesceUntil || deadlineReached()) {
        return snapshotResult(true, 'settled');
      }
    } else {
      // Initial condition (and the condition after every wake): does the
      // tracked set already satisfy `mode`? Only the still-running, known ids
      // are re-asked; a settled or missing id is never queried again.
      if (pending.length === 0 || satisfiesMode(mode, settledIds.size, ids.length, missingIds.size)) {
        return verdict(ids, settledIds, missingIds, snapshotResult);
      }
      if (deadlineReached()) return snapshotResult(false, 'deadline');
    }

    let snap;
    const sliceStart = now();
    const inCoalesceWindow = coalesceUntil !== null;
    const sliceBudgetMs = inCoalesceWindow
      ? Math.min(remainingMs(), Math.max(0, coalesceUntil - sliceStart))
      : remainingMs();
    const sliceSec = sliceSeconds(sliceBudgetMs);
    try {
      const waitCoalesceMs = inCoalesceWindow ? 0 : coalesceMs;
      const waitMode = inCoalesceWindow ? 'all' : mode;
      snap = legacyFallback
        ? await pollLegacy(client, pending)
        : await waitSlice(client, { ids: pending, mode: waitMode, coalesceMs: waitCoalesceMs, waitSec: sliceSec });
    } catch (err) {
      if (!legacyFallback && statusOf(err) === 404) {
        // An old hub has no `/jobs/wait` route: its `GET /jobs/:id` wildcard
        // answered "no such job" for the id "wait". Latch the fallback and
        // keep going on the per-job polling path from now on.
        legacyFallback = true;
        unreachableStreak = 0;
        continue;
      }
      unreachableStreak += 1;
      // A positive deadline that expires during an outage is reported as the
      // deadline (with the snapshot); only a streak of whole failures with no
      // end in sight is "unreachable".
      if (deadlineReached()) return snapshotResult(false, 'deadline');
      if (unreachableStreak >= MAX_UNREACHABLE_STREAK) {
        return { ...snapshotResult(false, 'unreachable'), e: clipError(err) };
      }
      const backoffMs = Math.min(pollMs, remainingMs());
      if (backoffMs > 0) await sleep(backoffMs);
      continue;
    }
    // M-12: do NOT reset unreachableStreak on persistent 5xx/503/403 from pollLegacy.
    if (snap && snap._allHttpErrors === true) {
      unreachableStreak += 1;
      if (deadlineReached()) return snapshotResult(false, 'deadline');
      if (unreachableStreak >= MAX_UNREACHABLE_STREAK) {
        return { ...snapshotResult(false, 'unreachable'), e: clipError(snap._lastError ?? 'hub returned HTTP errors') };
      }
      const backoffMs = Math.min(pollMs, remainingMs());
      if (backoffMs > 0) await sleep(backoffMs);
      continue;
    }
    unreachableStreak = 0;
    const before = settledIds.size;
    applySnapshot(snap, { records, settledIds, missingIds, ids });

    // Coalescing window (legacy fallback has no hub-side coalescing; on the
    // waitJobs path, preserve the fixed window across 60s slice boundaries when
    // the hub reported a partial `coalescing` slice or the slice hit its
    // `waitSec` ceiling while still-running jobs remain).
    if (mode === 'any' && coalesceMs > 0 && coalesceUntil === null) {
      const stillRunning = ids.some((id) => !settledIds.has(id) && !missingIds.has(id));
      if (settledIds.size > before && stillRunning) {
        const nowMs = now();
        const hitSliceCeiling = !legacyFallback && (nowMs - sliceStart) >= (sliceSec * 1000 - 250);
        if (legacyFallback || snap?.coalescing === true) {
          coalesceUntil = nowMs + coalesceMs;
        } else if (hitSliceCeiling) {
          const earliestSettledMs = earliestEndedAtMs(snap?.settled);
          const remainingCoalesce = Number.isFinite(earliestSettledMs) && earliestSettledMs >= sliceStart && earliestSettledMs <= nowMs
            ? Math.min(coalesceMs, Math.max(0, earliestSettledMs + coalesceMs - nowMs))
            : coalesceMs;
          if (remainingCoalesce > 0) coalesceUntil = nowMs + remainingCoalesce;
        }
      }
    }
    if (legacyFallback) {
      const nextPending = ids.filter((id) => !settledIds.has(id) && !missingIds.has(id));
      const willContinue = coalesceUntil !== null
        ? (nextPending.length > 0 && now() < coalesceUntil && !deadlineReached())
        : (nextPending.length > 0 && !satisfiesMode(mode, settledIds.size, ids.length, missingIds.size) && !deadlineReached());
      if (willContinue) {
        const coalesceRem = coalesceUntil !== null ? Math.max(0, coalesceUntil - now()) : Infinity;
        const pauseMs = Math.min(pollMs, remainingMs(), coalesceRem);
        if (pauseMs > 0) await sleep(pauseMs);
      }
    }
  }
}

/** Decide the terminal verdict for the current tracked state. */
function verdict(ids, settledIds, missingIds, snapshotResult) {
  if (missingIds.size > 0 && settledIds.size === 0 && missingIds.size === ids.length) {
    return snapshotResult(false, 'missing');
  }
  return snapshotResult(true, 'settled');
}

/** `mode any` stops at the first settlement; `mode all` when nothing runs. */
function satisfiesMode(mode, settledCount, total, missingCount) {
  if (mode === 'any') return settledCount + missingCount > 0;
  return settledCount + missingCount === total;
}

/**
 * One `/jobs/wait` slice. The slice length follows the remaining budget so
 * a positive deadline is never overshot by more than the request margin;
 * without a deadline it is the full 60 s ceiling.
 */
function sliceSeconds(remainingMs) {
  if (!Number.isFinite(remainingMs)) return MAX_WAIT_SLICE_SEC;
  return Math.min(MAX_WAIT_SLICE_SEC, Math.max(1, Math.ceil(remainingMs / 1000)));
}

async function waitSlice(client, { ids, mode, coalesceMs, waitSec }) {
  if (typeof client.waitJobs !== 'function') {
    const err = new Error('hub client has no waitJobs');
    err.status = 404;
    throw err;
  }
  return client.waitJobs({ ids, mode, wait: waitSec, coalesceMs });
}

/**
 * Legacy fallback: one `GET /jobs/:id?wait=0` per pending id, then a pause.
 * Returns a `{ settled, running, missing }` shape so the caller applies it
 * exactly like a `/jobs/wait` answer.
 */
async function pollLegacy(client, pending) {
  const outcomes = await Promise.all(pending.map((id) => queryOne(client, id)));
  const settled = [];
  const running = [];
  const missing = [];
  let okCount = 0;
  let errorCount = 0;
  let lastError = null;
  for (const outcome of outcomes) {
    if (outcome.kind === 'missing') {
      okCount += 1;
      missing.push(outcome.key);
      continue;
    }
    if (outcome.kind === 'ok') {
      okCount += 1;
      // M-12: push string id for running[] (matches keyForId), view object for settled[].
      if (outcome.terminal) settled.push(outcome.view);
      else running.push(outcome.key);
      continue;
    }
    if (outcome.kind === 'error') {
      errorCount += 1;
      lastError = outcome.error;
      // M-12: persistent 5xx/503/403/401 must NOT reset unreachableStreak forever.
      const st = statusOf(outcome.error);
      if (st !== 401 && st !== 403 && st !== 503 && !(st >= 500)) okCount += 1;
      running.push(outcome.key);
      continue;
    }
    throw outcome.error;
  }
  const _allHttpErrors = errorCount > 0 && okCount === 0;
  return { ok: true, settled, running, missing, _allHttpErrors, _lastError: lastError };
}

/** Query one job; classify the answer instead of throwing at the caller. */
async function queryOne(client, key) {
  try {
    const job = await client.get(key, 0);
    if (!job || typeof job !== 'object') {
      return { kind: 'missing', key, view: { id: String(key), st: 'missing' } };
    }
    const terminal = job.status !== 'running';
    // The raw job body is passed through: `applySnapshot` → `recordFromView`
    // reads `status` / `stopReason` / `step` / `summary` / `report_path` from
    // it exactly as it does from a `/jobs/wait` settled view.
    return { kind: 'ok', key, terminal, view: job };
  } catch (err) {
    if (isMissingJobError(err)) return { kind: 'missing', key, view: { id: String(key), st: 'missing' } };
    // Any HTTP status means the hub ANSWERED: a refusal is not an outage.
    if (hasHttpStatus(err)) return { kind: 'error', key, error: err };
    return { kind: 'unreachable', key, error: err };
  }
}

/** Fold one hub answer (`settled` / `running` / `missing`) into the records. */
function applySnapshot(snap, ctx) {
  for (const view of Array.isArray(snap?.settled) ? snap.settled : []) {
    const key = keyForId(view?.id, ctx);
    if (key === null) continue;
    ctx.records.set(key, recordFromView(key, view));
    ctx.settledIds.add(key);
  }
  for (const id of Array.isArray(snap?.running) ? snap.running : []) {
    const key = keyForId(id, ctx);
    if (key === null || ctx.settledIds.has(key)) continue;
    const prev = ctx.records.get(key);
    ctx.records.set(key, { id: key, st: 'running', sr: prev?.sr ?? null, s: prev?.s ?? 0 });
    ctx.missingIds.delete(key);
  }
  for (const id of Array.isArray(snap?.missing) ? snap.missing : []) {
    const key = keyForId(id, ctx);
    if (key === null || ctx.settledIds.has(key)) continue;
    ctx.missingIds.add(key);
    ctx.records.set(key, { id: key, st: 'missing', sr: 'not_found', s: 0 });
  }
}

/**
 * Map an id echoed by the hub back to the id we ASKED for, so the final
 * snapshot always covers every requested job in its original spelling.
 */
function keyForId(value, ctx) {
  if (typeof value !== 'string' || value === '') return null;
  if (ctx.records.has(value)) return value;
  return null;
}

function hasSummary(summary) {
  if (typeof summary === 'string') return summary !== '';
  return Boolean(summary && typeof summary === 'object' && !Array.isArray(summary));
}

/** Shape a settled job view for the output (`sr`, `s`, summary, report, error). */
function recordFromView(id, view) {
  const rec = {
    id,
    st: typeof view.status === 'string' && view.status !== '' ? view.status : 'unknown',
    sr: view.stopReason ?? view.sr ?? null,
    s: toStep(view.step ?? view.s),
  };
  // H-04: accept both structured object summaries (production Hub output) and strings.
  if (hasSummary(view.summary)) rec.summary = view.summary;
  if (typeof view.report_path === 'string' && view.report_path !== '') rec.report_path = view.report_path;
  if (view.report_index !== undefined && view.report_index !== null) rec.report_index = view.report_index;
  if (view.dispose_timed_out === true) rec.dto = 1;
  const errText = errorTextOf(view);
  if (errText) rec.error = errText;
  return rec;
}

function errorTextOf(view) {
  const raw = view.error ?? view.err;
  if (raw === undefined || raw === null || raw === '') return null;
  const text = typeof raw === 'string' ? raw : (raw.message ? String(raw.message) : JSON.stringify(raw));
  return text === '' ? null : text;
}

// ---------------------------------------------------------------------------
// one-line output
// ---------------------------------------------------------------------------

/**
 * Adaptive budget for one emitted line: at least 8192 chars, growing with the
 * number of tracked jobs so a normal run never needs to degrade at all.
 */
export function resolveMaxLineChars(totalJobs, injected) {
  if (Number.isFinite(injected) && injected > 0) return Math.floor(injected);
  return Math.max(MIN_LINE_CHARS, Math.max(0, Number(totalJobs) || 0) * LINE_CHARS_PER_JOB);
}

/**
 * Render the payload as ONE line of valid JSON. Job ids are NEVER truncated.
 *
 * Degradation ladder (each level only when the previous one exceeds the budget):
 *   1. full   { ok, r, settled:[{id,st,sr,s,summary?,report_path?,report_index?,err?}], run, missing?, next_watch_cmd? }
 *   2. lean   settled stripped to { id, st, sr?, report_path? } (no summary / index / err)
 *   3. buckets { ok, r, done:[ids], fail:[ids], run:[ids], missing?, next_watch_cmd? }
 *              — emitted as is even if it exceeds the budget; an id is never cut.
 *
 * @param {object} payload  `{ ok, r, settled, run, missing?, next_watch_cmd?, e? }`
 * @param {number} [maxLen]  budget override (tests); defaults to the adaptive value
 */
export function formatCompactLine(payload, maxLen) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const ok = p.ok === true;
  const reason = typeof p.r === 'string' && p.r !== '' ? p.r : (ok ? 'settled' : 'deadline');
  const settled = Array.isArray(p.settled) ? p.settled.filter((rec) => rec && typeof rec === 'object') : [];
  const run = stringList(p.run);
  const missing = stringList(p.missing);
  const extra = typeof p.e === 'string' && p.e !== '' ? { e: p.e } : null;
  const next = typeof p.next_watch_cmd === 'string' && p.next_watch_cmd !== '' ? p.next_watch_cmd : null;
  const limit = resolveMaxLineChars(settled.length + run.length + missing.length, maxLen);

  const base = { ok, r: reason, ...(extra ?? {}) };
  const tail = {
    ...(missing.length > 0 ? { missing } : {}),
    ...(next ? { next_watch_cmd: next } : {}),
  };

  const full = JSON.stringify({ ...base, settled: settled.map(fullRecord), ...(run.length > 0 ? { run } : {}), ...tail });
  if (full.length <= limit) return full;

  const lean = JSON.stringify({ ...base, settled: settled.map(leanRecord), ...(run.length > 0 ? { run } : {}), ...tail });
  if (lean.length <= limit) return lean;

  const done = [];
  const fail = [];
  for (const rec of settled) {
    (rec.st === 'done' ? done : fail).push(String(rec.id ?? ''));
  }
  return JSON.stringify({ ...base, done, fail, ...(run.length > 0 ? { run } : {}), ...tail });
}

function fullRecord(rec) {
  const out = { id: String(rec.id ?? ''), st: String(rec.st ?? 'unknown'), sr: rec.sr ?? null, s: toStep(rec.s) };
  if (hasSummary(rec.summary)) out.summary = rec.summary;
  if (typeof rec.report_path === 'string' && rec.report_path !== '') out.report_path = rec.report_path;
  if (rec.report_index !== undefined && rec.report_index !== null) out.report_index = rec.report_index;
  if (rec.dto === 1 || rec.dto === true) out.dto = 1;
  const err = errorTextOf(rec);
  if (err) out.err = clipError(err);
  return out;
}

function leanRecord(rec) {
  const out = { id: String(rec.id ?? ''), st: String(rec.st ?? 'unknown') };
  if (rec.sr !== null && rec.sr !== undefined && rec.sr !== '') out.sr = rec.sr;
  if (typeof rec.report_path === 'string' && rec.report_path !== '') out.report_path = rec.report_path;
  return out;
}

/** The ready-to-run command that continues watching exactly `ids`. */
function buildNextWatchCmd({ ids, mode, coalesceSec, deadlineSec, hubUrl, scriptPath }) {
  const parts = [
    'node',
    quoteForShell(scriptPath),
    '--job', quoteForShell(ids.join(',')),
    '--mode', mode,
    '--coalesce', String(coalesceSec),
    '--deadline', String(deadlineSec),
  ];
  // Carry the pin forward: the relayed watch must stay on the SAME hub, or it
  // would read another hub's job list and report live jobs as missing.
  if (typeof hubUrl === 'string' && hubUrl !== '') parts.push('--hub-url', quoteForShell(hubUrl));
  return parts.join(' ');
}

/** Double-quote a token when it contains whitespace, quotes, or shell metacharacters. */
function quoteForShell(text) {
  const value = String(text ?? '');
  return /[\s"'`$&|;<>()^%]/.test(value)
    ? `"${value.replace(/(["$`])/g, '\\$1')}"`
    : value;
}

// ---------------------------------------------------------------------------
// CLI entry
// ---------------------------------------------------------------------------

async function main() {
  const parsed = parseWatchArgs(process.argv.slice(2));
  if (!parsed.ok) {
    // One line on stdout even for a usage error, so a caller that only parses
    // stdout still gets a well-formed verdict next to the exit code.
    await writeLine(formatCompactLine({ ok: false, r: parsed.r ?? 'bad_args', e: clipText(parsed.error, 120) }));
    process.exit(EXIT_CODES.badArgs);
  }

  const payload = await runWatch({
    jobs: parsed.jobs,
    mode: parsed.mode,
    coalesceMs: parsed.coalesceMs,
    deadlineSec: parsed.deadlineSec,
    pollMs: parsed.pollMs,
    hubUrl: parsed.hubUrl,
    scriptPath: parsed.scriptPath,
  });

  await writeLine(formatCompactLine(payload));
  if (payload.ok) process.exit(EXIT_CODES.settled);
  process.exit(payload.r === 'deadline' ? EXIT_CODES.deadline : EXIT_CODES.unreachable);
}

/** Write one line and resolve once the stream accepted it (no truncated pipe). */
function writeLine(line) {
  return new Promise((done) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      process.stdout.off('error', onError);
      done();
    };
    const onError = (err) => {
      // L-08: tolerate EPIPE (and closed stdout) cleanly when caller closed pipe early.
      if (err?.code === 'EPIPE' || err) finish();
    };
    process.stdout.once('error', onError);
    process.stdout.write(line + '\n', () => finish());
  });
}

function earliestEndedAtMs(settledViews) {
  if (!Array.isArray(settledViews)) return NaN;
  let earliest = Infinity;
  for (const view of settledViews) {
    const raw = view?.endedAt;
    if (typeof raw !== 'string' && typeof raw !== 'number') continue;
    const ms = typeof raw === 'number' ? raw : Date.parse(raw);
    if (Number.isFinite(ms) && ms < earliest) earliest = ms;
  }
  return Number.isFinite(earliest) ? earliest : NaN;
}

function clipText(value, max) {
  const text = String(value ?? '');
  return text.length > max ? text.slice(0, max) : text;
}

function clipError(value) {
  const text = typeof value === 'string' ? value : (value?.message ? String(value.message) : String(value ?? ''));
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > ERROR_CLIP_CHARS ? `${flat.slice(0, ERROR_CLIP_CHARS)}…` : flat;
}

/**
 * True only when this file is the process entry point:
 * `import.meta.url === pathToFileURL(resolve(process.argv[1])).href`.
 * `import`ing the pure helpers from tests must never reach `main()`/`process.exit`.
 *
 * Windows fallback: `node d:\dir\x.mjs` and the URL Node synthesizes for
 * `import.meta.url` can disagree on the drive-letter case (`d:` vs `D:`),
 * which would silently skip `main()`. The comparison is therefore repeated
 * case-insensitively on win32 only.
 */
function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const invoked = pathToFileURL(resolve(entry)).href;
    if (import.meta.url === invoked) return true;
    if (process.platform !== 'win32') return false;
    // Case-insensitive FULL-URL compare only — never a filename-only match, so
    // an unrelated module that merely shares the name can never trigger main().
    return import.meta.url.toLowerCase() === invoked.toLowerCase();
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main().catch(async (err) => {
    const message = err && err.message ? err.message : String(err);
    try {
      await writeLine(formatCompactLine({ ok: false, r: 'error', e: clipText(message, 120) }));
    } catch {
      // stdout is gone; the exit code is the only remaining signal
    }
    process.exit(EXIT_CODES.badArgs);
  });
}

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

/** 404 / "no such job" ⇒ the hub is alive but the id is gone. */
function isMissingJobError(err) {
  if (!err) return false;
  if (statusOf(err) === 404) return true;
  return /no such job/i.test(String(err?.message ?? err));
}

/**
 * Any HTTP status means the hub responded and only the request failed. A
 * network failure (ECONNREFUSED, DNS, abort) carries no status and is the only
 * shape that counts toward the unreachable streak.
 */
function hasHttpStatus(err) {
  return Number.isFinite(statusOf(err));
}

function statusOf(err) {
  const raw = err?.status ?? err?.statusCode ?? err?.response?.status;
  return raw === undefined || raw === null ? NaN : Number(raw);
}

function stringList(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((id) => typeof id === 'string' && id !== '');
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function dedupe(values) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    const text = String(value);
    if (seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

function toStringList(value) {
  if (value === undefined || value === null || value === '') return [];
  return Array.isArray(value) ? value : [value];
}

function toStep(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function normalizeMode(mode) {
  return String(mode ?? '').trim().toLowerCase() === 'any' ? 'any' : 'all';
}

/**
 * Which client should carry the watch?
 *
 * Order matters, and is the documented contract:
 *   1. An injected client wins outright (tests pass a double, and a caller that
 *      already holds a client knows better than a URL string does).
 *   2. Otherwise an explicit `--hub-url` PINS the watch through
 *      `hub.forBase(url)` — no discovery, no candidate probing, no failover.
 *   3. Otherwise the shared dynamic client follows discovery as it always has.
 */
function resolveClient(injected, pinnedUrl) {
  if (injected) {
    if (typeof injected.get === 'function' || typeof injected.waitJobs === 'function') return injected;
    if (injected.hub && (typeof injected.hub.get === 'function' || typeof injected.hub.waitJobs === 'function')) return injected.hub;
  }
  if (typeof pinnedUrl === 'string' && pinnedUrl !== '' && typeof hub.forBase === 'function') {
    return hub.forBase(pinnedUrl);
  }
  return hub;
}

function resolveDeadlineMs(opts) {
  // `deadlineMs: 0` / `deadlineSec: 0` mean NO deadline: mapped to Infinity
  // so neither the clock check nor a round cap can fire on the first round.
  if (typeof opts.deadlineMs === 'number' && Number.isFinite(opts.deadlineMs) && opts.deadlineMs >= 0) {
    return opts.deadlineMs === 0 ? Infinity : opts.deadlineMs;
  }
  if (opts.deadlineMs === Infinity) return Infinity;
  const raw = opts.deadlineSec ?? opts.deadline;
  if (raw === undefined) return Infinity;
  const sec = Number(raw);
  if (Number.isNaN(sec) || sec < 0) return Infinity;
  return sec === 0 ? Infinity : sec * 1000;
}

function resolveCoalesceMs(opts) {
  const raw = opts.coalesceMs ?? (opts.coalesceSec !== undefined ? Number(opts.coalesceSec) * 1000 : undefined);
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(Math.min(n, MAX_COALESCE_SEC * 1000));
}

function resolveIntervalMs(opts) {
  let raw = opts.pollMs;
  if (raw === undefined && opts.pollSec !== undefined) raw = Number(opts.pollSec) * 1000;
  if (raw === undefined && opts.poll !== undefined) raw = Number(opts.poll) * 1000;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_POLL_SEC * 1000;
  return Math.floor(n);
}

/** Non-enumerable aliases (`deadline`, `poll`, `jobIds`, `coalesce`) for caller comfort. */
function withAliases(result) {
  Object.defineProperty(result, 'deadline', { value: result.deadlineSec, enumerable: false });
  Object.defineProperty(result, 'poll', { value: result.pollSec, enumerable: false });
  Object.defineProperty(result, 'jobIds', { value: result.jobs, enumerable: false });
  Object.defineProperty(result, 'coalesce', { value: result.coalesceSec, enumerable: false });
  return result;
}
