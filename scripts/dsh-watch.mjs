#!/usr/bin/env node
// dsh-watch — wait quietly for one or more DSH Hub jobs (hub-*) to reach a
// terminal state, then print exactly ONE compact JSON line on stdout.
//
//   node scripts/dsh-watch.mjs --job <id1[,id2...]> [--deadline <sec>] [--poll <sec>] [--mode any|all]
//
// Zero third-party dependencies: node: builtins plus ../src/hub-client.mjs.
// Nothing is printed while polling — stdout receives the final line and
// nothing else — so an orchestrator can pipe/parse it without noise. Every
// emitted line is guaranteed shorter than 150 characters (formatCompactLine
// degrades the record array to a statistical summary before that can break).
//
// Exit codes: 0 = settled, 2 = deadline (still running / not all settled),
// 1 = bad CLI arguments or the hub stayed unreachable (4 consecutive rounds).
//
// The hub client (`hub.get(id, 0)`) is the same one the MCP server uses; a
// 404 or an error mentioning "no such job" means the job is gone from a live
// hub's registry, which is reported as the terminal pseudo-state "missing"
// rather than folding into "unreachable" (a vanished job must not look like a
// dead hub, or every typo'd id would trip the unreachable circuit breaker).

import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { hub } from '../src/hub-client.mjs';

/** Exit-code contract, exported so tests and callers share one source. */
export const EXIT_CODES = Object.freeze({ settled: 0, unreachable: 1, badArgs: 1, deadline: 2 });

/** Hard ceiling for one emitted line (spec: strictly < 150 characters). */
export const MAX_LINE_CHARS = 150;

const DEFAULT_DEADLINE_SEC = 900;
const DEFAULT_POLL_SEC = 4;
const MIN_POLL_SEC = 1;
const MAX_POLL_SEC = 30;
// "整轮不可达" must persist across rounds before giving up: one flaky probe
// (a hub restart, a transient ECONNREFUSED) should not abort a long watch.
const MAX_UNREACHABLE_ROUNDS = 3;
const POLL_ENV = 'DSH_WATCH_POLL_MS';
const DEFAULT_MAX_LEN = 148;

// ---------------------------------------------------------------------------
// argv parsing
// ---------------------------------------------------------------------------

/**
 * Parse the watch CLI.
 *
 * @param {string[]} argv  arguments WITHOUT the node/script prefix
 * @param {Record<string,string|undefined>} [env]  defaults to process.env
 * @returns {{ok:true,jobs:string[],mode:'any'|'all',deadlineSec:number,pollSec:number,pollMs:number}
 *          |{ok:false,error:string,jobs:string[],mode:'any'|'all',deadlineSec:number,pollSec:number,pollMs:number}}
 *
 * `--job` accepts a comma-separated list and may repeat; ids are trimmed,
 * de-duplicated (order preserved) and empty entries dropped. `--poll` is
 * clamped to 1..30 s. `DSH_WATCH_POLL_MS` (positive integer milliseconds)
 * overrides the interval so unit tests can run a whole watch in tens of ms.
 */
export function parseWatchArgs(argv = [], env = process.env) {
  const list = Array.isArray(argv) ? argv : [];
  const rawJobs = [];
  let deadlineRaw;
  let pollRaw;
  let modeRaw;
  let error = null;
  const setError = (message) => { if (error === null) error = message; };

  for (let i = 0; i < list.length; i += 1) {
    const token = list[i];
    if (typeof token !== 'string' || token === '') continue;
    if (!token.startsWith('--')) continue; // stray positionals are ignored
    const eq = token.indexOf('=');
    const name = eq === -1 ? token : token.slice(0, eq);
    let value = eq === -1 ? undefined : token.slice(eq + 1);
    if (name !== '--job' && name !== '--deadline' && name !== '--poll' && name !== '--mode') {
      setError(`unknown option ${name}`);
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
    if (name === '--job') rawJobs.push(value);
    else if (name === '--deadline') deadlineRaw = value;
    else if (name === '--poll') pollRaw = value;
    else modeRaw = value;
  }

  const jobs = dedupe(
    rawJobs
      .flatMap((value) => String(value).split(','))
      .map((id) => id.trim())
      .filter((id) => id !== ''),
  );

  let deadlineSec = DEFAULT_DEADLINE_SEC;
  if (deadlineRaw !== undefined) {
    const text = String(deadlineRaw).trim();
    const n = Number(text);
    if (text === '' || !Number.isFinite(n) || n <= 0) setError('invalid --deadline');
    else deadlineSec = n;
  }

  let pollSec = DEFAULT_POLL_SEC;
  if (pollRaw !== undefined) {
    // `--poll` has no invalid form by design: the spec calls for a clamp, so a
    // value outside 1..30 s (or one that is not a number at all) is pulled back
    // into range rather than rejected — a bad cadence must never abort a watch.
    const n = Number(String(pollRaw).trim());
    if (Number.isFinite(n)) pollSec = clamp(n, MIN_POLL_SEC, MAX_POLL_SEC);
  }

  let mode = 'all';
  if (modeRaw !== undefined) {
    const text = String(modeRaw).trim().toLowerCase();
    if (text === 'any' || text === 'all') mode = text;
    else setError('invalid --mode');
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

  const base = { jobs, mode, deadlineSec, pollSec, pollMs };
  if (error !== null) return withAliases({ ok: false, r: 'bad_args', error, ...base });
  return withAliases({ ok: true, ...base });
}

// ---------------------------------------------------------------------------
// watch loop
// ---------------------------------------------------------------------------

/**
 * Poll the hub until the settle condition (mode any/all) or a stop condition
 * (deadline, hub unreachable) holds. Never writes to stdout.
 *
 * Injected for tests: `hub` (any `{ get }`, or a full `createHubClient()`
 * result), `sleep(ms)`, `now()`, `pollMs`, `deadlineMs`.
 *
 * @returns {Promise<{ok:boolean,r:'settled'|'deadline'|'hub_unreachable'|'bad_args',j?:object[],e?:string}>}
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

  const mode = normalizeMode(opts.mode);
  const client = resolveClient(opts.hub);
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : (ms) => delay(ms);
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const deadlineMs = resolveDeadlineMs(opts);
  const intervalMs = resolveIntervalMs(opts);
  // A frozen/injected clock must never turn this into an unbounded loop, so the
  // deadline is ALSO enforced as a round budget derived from the same two
  // numbers. The floor of 8 rounds keeps a tiny/degenerate interval from
  // cutting a legitimately slow-settling job short.
  const roundCap = Math.max(8, Math.ceil(deadlineMs / Math.max(1, intervalMs)) + 4);

  // Every watched id owns one record for the whole run: a job that settles
  // keeps its last known state instead of being re-queried, which is what
  // makes the final snapshot a real timeline rather than a last-round slice.
  const records = new Map();
  for (const id of ids) records.set(id, { id, st: 'running', sr: null, s: 0 });
  const settledIds = new Set();

  const startedAt = now();
  let unreachableStreak = 0;
  let round = 0;

  for (;;) {
    round += 1;
    const pending = ids.filter((id) => !settledIds.has(id));
    if (pending.length > 0) {
      const outcomes = await Promise.all(pending.map((id) => queryOne(client, id)));
      let answeredHits = 0;
      let unreachableHits = 0;
      for (const outcome of outcomes) {
        if (outcome.kind === 'ok' || outcome.kind === 'missing') {
          answeredHits += 1;
          // Key by the id we ASKED for, not by whatever id the hub echoed, so
          // the final snapshot always covers every requested job in order.
          records.set(outcome.key, outcome.rec);
          if (outcome.terminal) settledIds.add(outcome.key);
        } else if (outcome.kind === 'error') {
          // The hub answered with a 4xx for that id: it is alive, the job is
          // simply not readable yet. Counts as reachable, never as terminal.
          answeredHits += 1;
        } else {
          unreachableHits += 1;
        }
      }
      // One answered request proves the hub is up again, so the streak resets;
      // only a round where EVERY query failed to connect keeps counting.
      if (answeredHits > 0) unreachableStreak = 0;
      else if (unreachableHits > 0 && unreachableHits === outcomes.length) unreachableStreak += 1;
    }

    const snapshot = ids.map((id) => records.get(id));
    const settledEnough = mode === 'any' ? settledIds.size > 0 : settledIds.size === ids.length;
    if (settledEnough) return { ok: true, r: 'settled', j: snapshot };
    const deadlineReached = now() - startedAt >= deadlineMs || round >= roundCap;
    // An unreachable hub is reported AS unreachable, not as a deadline: at the
    // deadline the `deadline` verdict would claim we merely ran out of time
    // while every single query was actually failing to connect. So the
    // unreachable verdict wins over the clock (and over the round cap).
    if (unreachableStreak > MAX_UNREACHABLE_ROUNDS || (deadlineReached && unreachableStreak > 0)) {
      return { ok: false, r: 'hub_unreachable', j: snapshot };
    }
    if (deadlineReached) return { ok: false, r: 'deadline', j: snapshot };
    await sleep(intervalMs);
  }
}

/** Query one job; classify the answer instead of throwing at the caller. */
async function queryOne(client, key) {
  try {
    const job = await client.get(key, 0);
    if (!job || typeof job !== 'object') {
      return { kind: 'missing', key, rec: missingRecord(key), terminal: true };
    }
    return { kind: 'ok', key, rec: recordFromJob(key, job), terminal: job.status !== 'running' };
  } catch (err) {
    if (isMissingJobError(err)) return { kind: 'missing', key, rec: missingRecord(key), terminal: true };
    // Any HTTP status means the hub ANSWERED: a refusal is not an outage.
    if (hasHttpStatus(err)) return { kind: 'error', key, error: err };
    return { kind: 'unreachable', key, error: err };
  }
}

/** 404 / "no such job" ⇒ the hub is alive but the id is gone. */
function isMissingJobError(err) {
  if (!err) return false;
  const status = statusOf(err);
  if (status === 404) return true;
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

function recordFromJob(id, job) {
  const rec = {
    id: String(job.id ?? id),
    st: typeof job.status === 'string' && job.status !== '' ? job.status : 'unknown',
    sr: job.stopReason ?? null,
    s: toStep(job.step),
  };
  if (job.dispose_timed_out === true) rec.dto = 1;
  return rec;
}

function missingRecord(id) {
  return { id: String(id), st: 'missing', sr: 'not_found', s: 0 };
}

// ---------------------------------------------------------------------------
// one-line compact output
// ---------------------------------------------------------------------------

/**
 * Render the payload as ONE line, guaranteed shorter than `maxLen` (default
 * 148, so the line is strictly under 150 characters).
 *
 * Degradation ladder:
 *   1. full records        {"ok":true,"r":"settled","j":[{"id","st","sr","s"}]}
 *   2. full ids, `sr` dropped
 *   3. ids cut to 12 chars, `sr` dropped
 *   4. statistical summary {"ok","r","done","fail","run","first"}
 *   5. extreme fallback (still valid JSON, still under the cap)
 */
export function formatCompactLine(payload, maxLen = DEFAULT_MAX_LEN) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const ok = p.ok === true;
  const reason = typeof p.r === 'string' && p.r !== '' ? p.r : (ok ? 'settled' : 'deadline');
  const records = Array.isArray(p.j) ? p.j.filter((rec) => rec && typeof rec === 'object') : [];
  const extra = typeof p.e === 'string' && p.e !== '' ? { e: p.e } : null;
  const limit = Number.isFinite(maxLen) && maxLen > 0
    ? Math.min(Math.floor(maxLen), MAX_LINE_CHARS - 1)
    : DEFAULT_MAX_LEN;

  const full = buildLine(ok, reason, records, { extra });
  if (full.length < limit) return full;

  // Drop stopReason first while preserving full job IDs so callers can pass
  // every returned id directly to dsh_worker_result without 404s.
  const noSr = buildLine(ok, reason, records, { idLen: 0, withSr: false, extra });
  if (noSr.length < limit) return noSr;

  const short = buildLine(ok, reason, records, { idLen: 12, withSr: false, extra });
  if (short.length < limit) return short;

  const summary = summarize(ok, reason, records);
  const summaryLine = JSON.stringify(summary);
  if (summaryLine.length < limit) return summaryLine;

  return extremeLine(summary, limit);
}

function buildLine(ok, reason, records, { idLen = 0, withSr = true, extra = null } = {}) {
  const out = { ok: !!ok, r: String(reason) };
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (value !== undefined) out[key] = value;
    }
  }
  // An argument-error line carries only the message: an empty `"j":[]` there
  // would spend bytes on a run that never started.
  if (records.length > 0 || out.e === undefined) {
    out.j = records.map((rec) => compactRecord(rec, idLen, withSr));
  }
  return JSON.stringify(out);
}

function compactRecord(rec, idLen, withSr) {
  const id = String(rec.id ?? '');
  const out = { id: idLen > 0 ? id.slice(0, idLen) : id, st: String(rec.st ?? 'unknown') };
  if (withSr && rec.sr !== null && rec.sr !== undefined && rec.sr !== '') out.sr = rec.sr;
  out.s = toStep(rec.s);
  if (rec.dto === 1 || rec.dto === true) out.dto = 1;
  return out;
}

function summarize(ok, reason, records) {
  let done = 0;
  let fail = 0;
  let run = 0;
  for (const rec of records) {
    const st = String(rec?.st ?? 'running');
    if (st === 'done') done += 1;
    else if (st === 'running') run += 1;
    else fail += 1; // failed / cancelled / missing / needs_input: not done, not running
  }
  return {
    ok: !!ok,
    r: String(reason),
    done,
    fail,
    run,
    first: records.length > 0 ? String(records[0].id ?? '').slice(0, 16) : '',
  };
}

function extremeLine(summary, limit) {
  const ladder = [
    { ok: summary.ok, r: summary.r, done: summary.done, fail: summary.fail, run: summary.run, first: summary.first.slice(0, 8) },
    { ok: summary.ok, r: summary.r, done: summary.done, fail: summary.fail, run: summary.run },
    { ok: summary.ok, r: summary.r },
  ].map((candidate) => JSON.stringify(candidate));
  for (const line of ladder) {
    if (line.length < limit) return line;
  }
  // Still too long: shrink the reason one character at a time. This only runs
  // when the caller asked for a very small budget; the reason degrades, the
  // JSON never stops being parseable.
  const minimal = { ok: summary.ok, r: String(summary.r) };
  let line = JSON.stringify(minimal);
  while (line.length >= limit && minimal.r.length > 0) {
    minimal.r = minimal.r.slice(0, -1);
    line = JSON.stringify(minimal);
  }
  if (line.length < MAX_LINE_CHARS) return line;
  // Absolute floor: `{"ok":true}` / `{"ok":false}` — valid JSON, 11–12 chars.
  return JSON.stringify({ ok: summary.ok });
}

// ---------------------------------------------------------------------------
// CLI entry
// ---------------------------------------------------------------------------

async function main() {
  const parsed = parseWatchArgs(process.argv.slice(2));
  if (!parsed.ok) {
    // One line on stdout even for a usage error, so a caller that only parses
    // stdout still gets a well-formed verdict next to the exit code.
    await writeLine(formatCompactLine({ ok: false, r: parsed.r ?? 'bad_args', e: clipText(parsed.error, 60) }));
    process.exit(EXIT_CODES.badArgs);
  }

  const payload = await runWatch({
    jobs: parsed.jobs,
    mode: parsed.mode,
    deadlineSec: parsed.deadlineSec,
    pollMs: parsed.pollMs,
  });

  await writeLine(formatCompactLine(payload));
  if (payload.ok) process.exit(EXIT_CODES.settled);
  process.exit(payload.r === 'deadline' ? EXIT_CODES.deadline : EXIT_CODES.unreachable);
}

/** Write one line and resolve once the stream accepted it (no truncated pipe). */
function writeLine(line) {
  return new Promise((done) => {
    process.stdout.write(line + '\n', () => done());
  });
}

function clipText(value, max) {
  const text = String(value ?? '');
  return text.length > max ? text.slice(0, max) : text;
}

/**
 * True only when this file is the process entry point:
 * `process.argv[1] && import.meta.url === pathToFileURL(resolve(argv[1])).href`.
 * `import`ing the pure helpers from tests must never reach `main()`/`process.exit`.
 *
 * Windows fallback: `node d:\dir\x.mjs` and the URL Node synthesizes for
 * `import.meta.url` can disagree on the drive-letter case (`d:` vs `D:`), which
 * would silently skip `main()`. The comparison is therefore repeated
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
      await writeLine(formatCompactLine({ ok: false, r: 'error', e: clipText(message, 60) }));
    } catch {
      // stdout is gone; the exit code is the only remaining signal
    }
    process.exit(EXIT_CODES.badArgs);
  });
}

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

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

function resolveClient(injected) {
  if (!injected) return hub;
  if (typeof injected.get === 'function') return injected;
  if (injected.hub && typeof injected.hub.get === 'function') return injected.hub;
  return hub;
}

function resolveDeadlineMs(opts) {
  if (typeof opts.deadlineMs === 'number' && Number.isFinite(opts.deadlineMs) && opts.deadlineMs >= 0) {
    return opts.deadlineMs;
  }
  const raw = opts.deadlineSec ?? opts.deadline;
  const sec = Number(raw);
  if (raw !== undefined && Number.isFinite(sec) && sec >= 0) return sec * 1000;
  return DEFAULT_DEADLINE_SEC * 1000;
}

function resolveIntervalMs(opts) {
  let raw = opts.pollMs;
  if (raw === undefined && opts.pollSec !== undefined) raw = Number(opts.pollSec) * 1000;
  if (raw === undefined && opts.poll !== undefined) raw = Number(opts.poll) * 1000;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_POLL_SEC * 1000;
  return Math.floor(n);
}

/** Non-enumerable aliases (`deadline`, `poll`, `jobIds`) for caller comfort. */
function withAliases(result) {
  Object.defineProperty(result, 'deadline', { value: result.deadlineSec, enumerable: false });
  Object.defineProperty(result, 'poll', { value: result.pollSec, enumerable: false });
  Object.defineProperty(result, 'jobIds', { value: result.jobs, enumerable: false });
  return result;
}
