// Unit tests for scripts/dsh-watch.mjs — CLI contract + exported pure helpers.
//
// Every CLI scenario runs the REAL script in a CHILD PROCESS against a local
// stub HTTP hub, so no test ever touches a real DSH hub:
//   GET /_dsh/dsh-crew/ping                     -> {"service":"dsh-crew-hub"}
//   GET /_dsh/dsh-crew/jobs/wait?ids=&mode=&wait=&coalesce_ms=
//        -> {"ok":true,"settled":[view...],"running":[id...],"missing":[id...]}
//        or 404 {"ok":false,"error":"no such job"} for a LEGACY hub (no route)
//   GET /_dsh/dsh-crew/jobs/<id>?wait=0         -> {"ok":true,"job":{...}} | 404
//
// The child is spawned ASYNCHRONOUSLY on purpose: spawnSync would block this
// process's event loop and the in-process stub hub could never answer the
// child's requests (guaranteed deadlock). `DSH_WATCH_POLL_MS: '30'` keeps a
// legacy-fallback watch in tens of milliseconds; the event-driven path parks
// on the stub's waiters and is released by the test on purpose.

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  EXIT_CODES,
  MAX_UNREACHABLE_STREAK,
  MAX_WAIT_SLICE_SEC,
  MIN_LINE_CHARS,
  formatCompactLine,
  parseWatchArgs,
  resolveMaxLineChars,
  runWatch,
} from '../scripts/dsh-watch.mjs';

const WATCH_SCRIPT = fileURLToPath(new URL('../scripts/dsh-watch.mjs', import.meta.url));
const POLL_MS = '30';
const CLI_TIMEOUT_MS = 20_000;
const CREW = '/_dsh/dsh-crew';

// Realistic hub ids: `hub-<n>-<10-char base36>` — the exact shape the watcher
// must NEVER shorten.
const LONG_IDS_5 = ['hub-128-mx32ehgk9z', 'hub-129-mx32ehgk9a', 'hub-130-mx32ehgk9b', 'hub-131-mx32ehgk9c', 'hub-132-mx32ehgk9d'];
const LONG_IDS_20 = Array.from({ length: 20 }, (_, index) => `hub-${140 + index}-mx32ehg${String(index).padStart(2, '0')}z`);
for (const id of LONG_IDS_20) assert.equal(id.length, 18);

// ---------------------------------------------------------------------------
// stub hub
// ---------------------------------------------------------------------------

/** Servers still open, closed by the global `after` hook no matter what. */
const openServers = new Set();

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

function settledView(id, overrides = {}) {
  return {
    id,
    status: 'done',
    stopReason: 'completed',
    step: 5,
    summary: `summary of ${id}`,
    report_path: `D:\\reports\\${id}.md`,
    report_index: [{ heading: 'Result', start_line: 1, end_line: 3 }],
    ...overrides,
  };
}

/**
 * Start a stub hub.
 *
 * `jobs` maps job id -> an ARRAY of successive job bodies. Call N of the same
 * id returns element N; the LAST element repeats forever, so "always running"
 * is simply `[{ status: 'running' }]`. Unknown ids answer 404 "no such job".
 *
 * `legacy: true` makes `/jobs/wait` answer 404 (an old hub without the route).
 * `dropWaits: n` destroys the connection of the FIRST n `/jobs/wait` requests
 * (a transient network blip) before the route answers normally.
 */
function startStubHub({ jobs = {}, legacy = false, dropWaits = 0 } = {}) {
  const counts = new Map();
  const requests = [];
  const state = { jobs, legacy, dropped: 0, dropWaits };
  const waiters = new Set(); // pending `/jobs/wait` responses, released by the test

  /**
   * Re-evaluate a parked wait exactly like the hub's `waitMany.evaluate(woken)`:
   *   - nothing running, or mode any with something settled/missing and NO
   *     coalescing budget → answer now
   *   - mode any with something to report, jobs still running and a
   *     `coalesce_ms` → open the FIXED window once (never slides) and answer
   *     when it expires or everything settles inside it
   *   - `force` (the wait timer) answers with whatever is there
   */
  const finishWait = (entry, { force = false } = {}) => {
    const snap = snapshotOf(entry.ids, entry.mode) ?? { ok: true, settled: [], running: entry.ids, missing: [] };
    const somethingToReport = snap.settled.length + snap.missing.length > 0;
    const stillRunning = snap.running.length > 0;
    if (!force) {
      if (!stillRunning) { /* answer */ }
      else if (entry.mode === 'any' && somethingToReport) {
        if (entry.coalesceMs <= 0) { /* answer */ }
        else {
          if (entry.window === null) {
            entry.window = Date.now() + entry.coalesceMs;
            clearTimeout(entry.timer);
            entry.timer = setTimeout(() => finishWait(entry, { force: true }), entry.coalesceMs);
            entry.timer.unref?.();
          }
          return; // parked until the fixed window expires
        }
      } else {
        return; // nothing to report yet: stay parked
      }
    }
    waiters.delete(entry);
    clearTimeout(entry.timer);
    if (entry.res.writableEnded) return;
    sendJson(entry.res, 200, snap);
  };

  const snapshotOf = (ids, mode) => {
    const settled = [];
    const running = [];
    const missing = [];
    for (const id of ids) {
      const script = state.jobs[id];
      if (!Array.isArray(script) || script.length === 0) {
        missing.push(id);
        continue;
      }
      const body = script[script.length - 1];
      if (body.status === 'running') running.push(id);
      else settled.push(settledView(id, body));
    }
    if (mode === 'any' && settled.length + missing.length === 0 && running.length > 0) return null;
    if (mode === 'all' && running.length > 0) return null;
    return { ok: true, settled, running, missing, maxSettleSeq: settled.length };
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    requests.push({ method: req.method, pathname: url.pathname, search: url.search });

    if (url.pathname === `${CREW}/ping`) {
      sendJson(res, 200, { ok: true, service: 'dsh-crew-hub' });
      return;
    }

    // ----- /jobs/wait (must be matched before the :id wildcard, like the hub) -----
    if (url.pathname === `${CREW}/jobs/wait`) {
      if (state.legacy) {
        sendJson(res, 404, { ok: false, error: 'no such job' });
        return;
      }
      if (state.dropped < state.dropWaits) {
        state.dropped += 1;
        req.socket.destroy();
        return;
      }
      const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
      const mode = url.searchParams.get('mode') ?? 'all';
      const waitSec = Number(url.searchParams.get('wait')) || 0;
      const coalesceMs = Number(url.searchParams.get('coalesce_ms')) || 0;
      const now = snapshotOf(ids, mode);
      if (now !== null) {
        sendJson(res, 200, now);
        return;
      }
      // Park the request like the real hub does: until a settlement opens a
      // coalescing window, the test releases it, or `wait` seconds elapse.
      const entry = { res, ids, mode, coalesceMs, window: null };
      waiters.add(entry);
      entry.timer = setTimeout(() => finishWait(entry, { force: true }), Math.max(20, waitSec * 1000));
      entry.timer.unref?.();
      res.on('close', () => {
        waiters.delete(entry);
        clearTimeout(entry.timer);
      });
      return;
    }

    const match = /^\/_dsh\/dsh-crew\/jobs\/([^/]+)$/.exec(url.pathname);
    if (!match) {
      sendJson(res, 404, { ok: false, error: 'not found' });
      return;
    }

    const id = decodeURIComponent(match[1]);
    const script = state.jobs[id];
    if (!Array.isArray(script) || script.length === 0) {
      sendJson(res, 404, { ok: false, error: 'no such job' });
      return;
    }
    const seen = counts.get(id) ?? 0;
    counts.set(id, seen + 1);
    const body = script[Math.min(seen, script.length - 1)];
    sendJson(res, 200, { ok: true, job: { ...settledView(id), ...body, id } });
  });

  const entry = {
    server,
    counts,
    requests,
    state,
    url: null,
    /** Rewrite the jobs table (a job "settles"). */
    setJobs: (jobs) => { state.jobs = jobs; },
    /** A settlement woke every parked wait: re-evaluate like the hub would. */
    releaseWaits: () => {
      for (const parked of [...waiters]) finishWait(parked);
    },
    close: () => closeStub(entry),
  };
  openServers.add(entry);

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      entry.url = `http://127.0.0.1:${address.port}`;
      resolve(entry);
    });
  });
}

/** Close a stub hub and resolve once the listening socket is truly gone. */
function closeStub(entry) {
  openServers.delete(entry);
  return new Promise((resolve) => {
    if (!entry.server.listening) {
      resolve();
      return;
    }
    // A pending keep-alive socket from an earlier fetch would otherwise keep
    // `close()` pending forever; the timer is a belt-and-braces unblock.
    const guard = setTimeout(resolve, 2_000);
    guard.unref?.();
    entry.server.close(() => {
      clearTimeout(guard);
      resolve();
    });
    entry.server.closeAllConnections?.();
  });
}

after(async () => {
  for (const entry of [...openServers]) await closeStub(entry);
});

// ---------------------------------------------------------------------------
// CLI runner
// ---------------------------------------------------------------------------

/** Run the watcher as a child process; never leaves a child or timer behind. */
function runCli(args, extraEnv = {}, { timeoutMs = CLI_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WATCH_SCRIPT, ...args], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { ...process.env, DSH_WATCH_POLL_MS: POLL_MS, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(
        `dsh-watch CLI did not exit within ${timeoutMs}ms `
        + `(args=${JSON.stringify(args)} stdout=${JSON.stringify(stdout)} stderr=${JSON.stringify(stderr)})`,
      ));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/**
 * The stdout contract shared by every scenario: exactly ONE line (terminated by
 * `\n`), nothing else, parseable JSON.
 */
function parseSingleLine(stdout) {
  assert.equal(stdout.endsWith('\n'), true, `stdout must end with a newline, got ${JSON.stringify(stdout)}`);
  const body = stdout.slice(0, -1);
  assert.equal(body.includes('\n'), false, `stdout must be exactly one line, got ${JSON.stringify(stdout)}`);
  const parsed = JSON.parse(body);
  assert.equal(typeof parsed, 'object');
  assert.notEqual(parsed, null);
  return parsed;
}

/** Every id in `ids` must appear VERBATIM somewhere in the line. */
function assertIdsIntact(line, ids) {
  for (const id of ids) {
    assert.equal(line.includes(`"${id}"`), true, `full id ${id} must be present verbatim in ${line}`);
  }
}

const waitRequests = (stub) => stub.requests.filter((req) => req.pathname === `${CREW}/jobs/wait`);

// ---------------------------------------------------------------------------
// 1. single job settles through /jobs/wait (event-driven, zero polling)
// ---------------------------------------------------------------------------

test('single job: parked on /jobs/wait, released on settle, exit 0 with one JSON line', { timeout: 20_000 }, async () => {
  const stub = await startStubHub({ jobs: { 'hub-solo': [{ status: 'running', step: 2 }] } });

  try {
    const run = runCli(['--job', 'hub-solo'], { DSHPLUGIN_CREW_HUB: stub.url });
    // Give the child time to probe + park, then settle the job and release.
    await waitFor(() => waitRequests(stub).length >= 1);
    stub.setJobs({ 'hub-solo': [{ status: 'done', stopReason: 'completed', step: 5, summary: 'ok', report_path: 'D:\\r.md' }] });
    stub.releaseWaits();

    const out = await run;
    assert.equal(out.code, EXIT_CODES.settled);
    assert.equal(out.code, 0);

    const line = parseSingleLine(out.stdout);
    assert.equal(line.ok, true);
    assert.equal(line.r, 'settled');
    assert.equal(line.settled.length, 1);
    assert.equal(line.settled[0].id, 'hub-solo');
    assert.equal(line.settled[0].st, 'done');
    assert.equal(line.settled[0].sr, 'completed');
    assert.equal(line.settled[0].s, 5);
    assert.equal(line.settled[0].summary, 'ok');
    assert.equal(line.settled[0].report_path, 'D:\\r.md');
    assert.equal('run' in line, false, 'no `run` key when nothing is left');
    assert.equal('next_watch_cmd' in line, false);

    assert.ok(stub.requests.some((req) => req.pathname === `${CREW}/ping`), 'hub ping probe requested');
    assert.equal(stub.requests.some((req) => /^\/_dsh\/dsh-crew\/jobs\/hub-solo$/.test(req.pathname)), false,
      'event-driven path must never poll /jobs/:id');
  } finally {
    await stub.close();
  }
});

// ---------------------------------------------------------------------------
// 2. --mode any
// ---------------------------------------------------------------------------

test('mode any: exits on the first settlement while the other still runs, with next_watch_cmd', { timeout: 20_000 }, async () => {
  const stub = await startStubHub({
    jobs: {
      'hub-fast': [{ status: 'running' }],
      'hub-slow': [{ status: 'running' }],
    },
  });

  try {
    const run = runCli(['--job', 'hub-fast,hub-slow', '--mode', 'any'], { DSHPLUGIN_CREW_HUB: stub.url });
    await waitFor(() => waitRequests(stub).length >= 1);
    stub.setJobs({
      'hub-fast': [{ status: 'done', stopReason: 'completed', step: 3 }],
      'hub-slow': [{ status: 'running', step: 1 }],
    });
    stub.releaseWaits();

    const out = await run;
    assert.equal(out.code, EXIT_CODES.settled);
    const line = parseSingleLine(out.stdout);
    assert.equal(line.ok, true);
    assert.equal(line.r, 'settled');
    assert.equal(line.settled.length, 1);
    assert.equal(line.settled[0].id, 'hub-fast');
    assert.deepEqual(line.run, ['hub-slow']);
    assert.equal(typeof line.next_watch_cmd, 'string');
    assert.ok(line.next_watch_cmd.includes('--job hub-slow'), line.next_watch_cmd);
    assert.ok(line.next_watch_cmd.includes('--mode any'), line.next_watch_cmd);
    assert.ok(line.next_watch_cmd.endsWith(WATCH_SCRIPT + ' --job hub-slow --mode any --coalesce 0 --deadline 0'), line.next_watch_cmd);
  } finally {
    await stub.close();
  }
});

// ---------------------------------------------------------------------------
// 3. --mode all keeps waiting across slices
// ---------------------------------------------------------------------------

test('mode all: waits until every job is terminal (done + failed) then exits 0', { timeout: 20_000 }, async () => {
  const stub = await startStubHub({
    jobs: { 'hub-a': [{ status: 'running' }], 'hub-b': [{ status: 'running' }] },
  });

  try {
    const run = runCli(['--job', 'hub-a,hub-b', '--mode', 'all'], { DSHPLUGIN_CREW_HUB: stub.url });
    await waitFor(() => waitRequests(stub).length >= 1);
    // `mode all` stays parked while anything runs: a settling does NOT end
    // the slice (exactly like the hub), so the release below keeps it parked.
    stub.setJobs({ 'hub-a': [{ status: 'done', stopReason: 'completed', step: 4 }], 'hub-b': [{ status: 'running', step: 1 }] });
    stub.releaseWaits();
    await delay(50);
    assert.equal(waitRequests(stub).length, 1, 'mode all must stay parked after the first settlement');
    // Now b settles too: the parked slice answers at once with both.
    stub.setJobs({ 'hub-a': [{ status: 'done', stopReason: 'completed', step: 4 }], 'hub-b': [{ status: 'failed', stopReason: 'stalled', step: 2 }] });
    stub.releaseWaits();

    const out = await run;
    assert.equal(out.code, EXIT_CODES.settled);
    const line = parseSingleLine(out.stdout);
    assert.equal(line.ok, true);
    assert.equal(line.r, 'settled');
    assert.equal(line.settled.length, 2);
    const a = line.settled.find((rec) => rec.id === 'hub-a');
    const b = line.settled.find((rec) => rec.id === 'hub-b');
    assert.equal(a.st, 'done');
    assert.equal(a.sr, 'completed');
    assert.equal(b.st, 'failed');
    assert.equal(b.sr, 'stalled');
    assert.equal(b.s, 2);
    assert.equal('run' in line, false);
    assert.equal('next_watch_cmd' in line, false);
    assert.equal(waitRequests(stub).length, 1, 'one slice covered both settlements');
  } finally {
    await stub.close();
  }
});

// ---------------------------------------------------------------------------
// 4. --mode any --coalesce relay loop (T1 first, T2 inside the window, T3 still running)
// ---------------------------------------------------------------------------

test('mode any + coalesce: T1 and T2 come back together with summaries, T3 rides in next_watch_cmd', { timeout: 20_000 }, async () => {
  const stub = await startStubHub({
    jobs: { t1: [{ status: 'running' }], t2: [{ status: 'running' }], t3: [{ status: 'running' }] },
  });

  try {
    const run = runCli(['--job', 't1,t2,t3', '--mode', 'any', '--coalesce', '0.3'], { DSHPLUGIN_CREW_HUB: stub.url });
    await waitFor(() => waitRequests(stub).length >= 1);
    const waitUrl = waitRequests(stub)[0];
    assert.ok(waitUrl.search.includes('coalesce_ms=300'), `coalesce passed through: ${waitUrl.search}`);
    assert.ok(waitUrl.search.includes('mode=any'), waitUrl.search);

    // T1 settles (opens the fixed 300 ms window), then T2 settles ~100 ms
    // later, i.e. INSIDE the window; T3 keeps running.
    const t1Done = { status: 'done', stopReason: 'completed', step: 2, summary: 't1 done', report_path: 'D:\\t1.md' };
    const t2Done = { status: 'done', stopReason: 'completed', step: 4, summary: 't2 done', report_path: 'D:\\t2.md' };
    stub.setJobs({ t1: [t1Done], t2: [{ status: 'running' }], t3: [{ status: 'running' }] });
    stub.releaseWaits(); // window opens, request stays parked
    await delay(100);
    stub.setJobs({ t1: [t1Done], t2: [t2Done], t3: [{ status: 'running' }] });
    stub.releaseWaits(); // still inside the window → still parked; all-but-t3 settled does not end it (t3 runs)

    const out = await run;
    assert.equal(out.code, EXIT_CODES.settled);
    const line = parseSingleLine(out.stdout);
    assert.equal(line.r, 'settled');
    assert.deepEqual(line.settled.map((rec) => rec.id), ['t1', 't2']);
    assert.equal(line.settled[0].summary, 't1 done');
    assert.equal(line.settled[0].report_path, 'D:\\t1.md');
    assert.equal(line.settled[1].summary, 't2 done');
    assert.equal(line.settled[1].report_path, 'D:\\t2.md');
    assert.deepEqual(line.run, ['t3']);
    assert.equal(line.next_watch_cmd, `node ${WATCH_SCRIPT} --job t3 --mode any --coalesce 0.3 --deadline 0`);
  } finally {
    await stub.close();
  }
});

// ---------------------------------------------------------------------------
// 5. --deadline semantics
// ---------------------------------------------------------------------------

test('deadline 0 (default): never times out early across slices, settles with exit 0', { timeout: 20_000 }, async () => {
  // A job that stays running across THREE released (timed-out) slices before
  // it settles. With the old default (900 s → first-round timeout on 0) this
  // would have exited 2 immediately.
  const stub = await startStubHub({ jobs: { 'hub-slowpoke': [{ status: 'running' }] } });
  const sleeps = [];

  try {
    const result = await runWatch({
      jobs: ['hub-slowpoke'],
      hub: {
        waitJobs: async ({ ids, mode, wait, coalesceMs }) => {
          sleeps.push({ ids, mode, wait, coalesceMs });
          assert.equal(wait, MAX_WAIT_SLICE_SEC, 'deadline 0 must use the full 60 s slice');
          if (sleeps.length < 3) return { ok: true, settled: [], running: ids, missing: [] };
          return { ok: true, settled: [settledView(ids[0], { status: 'done' })], running: [], missing: [] };
        },
      },
      deadlineMs: Infinity,
      sleep: async () => {},
    });

    assert.equal(result.ok, true);
    assert.equal(result.r, 'settled');
    assert.equal(sleeps.length, 3, 'crossed multiple 60 s slices without a timeout');
    assert.equal(result.settled[0].id, 'hub-slowpoke');
    assert.deepEqual(result.run, []);
    assert.equal('next_watch_cmd' in result, false);
  } finally {
    await stub.close();
  }
});

test('positive deadline: a job that never settles exits 2 with r === "deadline" and next_watch_cmd', { timeout: 20_000 }, async () => {
  const stub = await startStubHub({ jobs: { 'hub-stuck': [{ status: 'running', step: 1 }] } });

  try {
    const run = runCli(['--job', 'hub-stuck', '--deadline', '0.4'], { DSHPLUGIN_CREW_HUB: stub.url });
    // The child parks with wait=1 (ceil of the remaining budget). The stub
    // answers "still running" when its own 1 s wait expires, but the watch
    // ends on the CLOCK first (0.4 s): the hub never needs to answer at all
    // for the deadline to win. Give the child time to park, then let it.
    await waitFor(() => waitRequests(stub).length >= 1);
    const out = await run;

    assert.equal(out.code, EXIT_CODES.deadline);
    assert.equal(out.code, 2);
    const line = parseSingleLine(out.stdout);
    assert.equal(line.ok, false);
    assert.equal(line.r, 'deadline');
    assert.deepEqual(line.settled, []);
    assert.deepEqual(line.run, ['hub-stuck']);
    assert.equal(line.next_watch_cmd, `node ${WATCH_SCRIPT} --job hub-stuck --mode all --coalesce 0 --deadline 0.4`);
    assert.ok(waitRequests(stub)[0].search.includes('wait=1'), waitRequests(stub)[0].search);
  } finally {
    await stub.close();
  }
});

test('parseWatchArgs: --deadline 0 is valid and is the default; negative is rejected', () => {
  const byDefault = parseWatchArgs(['--job', 'a'], { DSH_WATCH_POLL_MS: '20' });
  assert.equal(byDefault.ok, true);
  assert.equal(byDefault.deadlineSec, 0);

  const explicitZero = parseWatchArgs(['--job', 'a', '--deadline', '0'], { DSH_WATCH_POLL_MS: '20' });
  assert.equal(explicitZero.ok, true);
  assert.equal(explicitZero.deadlineSec, 0);

  const negative = parseWatchArgs(['--job', 'a', '--deadline', '-1'], { DSH_WATCH_POLL_MS: '20' });
  assert.equal(negative.ok, false);
  assert.equal(negative.r, 'bad_args');
  assert.equal(negative.error, 'invalid --deadline');

  const notANumber = parseWatchArgs(['--job', 'a', '--deadline', 'abc'], { DSH_WATCH_POLL_MS: '20' });
  assert.equal(notANumber.ok, false);
});

// ---------------------------------------------------------------------------
// 6. legacy hub: /jobs/wait answers 404 → latch fallback to /jobs/:id polling
// ---------------------------------------------------------------------------

test('legacy hub: /jobs/wait 404 latches the per-job polling fallback and still settles (exit 0)', { timeout: 20_000 }, async () => {
  const stub = await startStubHub({
    legacy: true,
    jobs: {
      'hub-old-a': [{ status: 'running', step: 1 }, { status: 'running', step: 2 }, { status: 'done', stopReason: 'completed', step: 5, summary: 'a', report_path: 'D:\\a.md' }],
      'hub-old-b': [{ status: 'failed', stopReason: 'stalled', step: 1 }],
    },
  });

  try {
    const out = await runCli(['--job', 'hub-old-a,hub-old-b', '--mode', 'all'], { DSHPLUGIN_CREW_HUB: stub.url });

    assert.equal(out.code, EXIT_CODES.settled);
    const line = parseSingleLine(out.stdout);
    assert.equal(line.ok, true);
    assert.equal(line.r, 'settled');
    assert.deepEqual(line.settled.map((rec) => rec.id), ['hub-old-a', 'hub-old-b']);
    assert.equal(line.settled[0].st, 'done');
    assert.equal(line.settled[0].summary, 'a');
    assert.equal(line.settled[0].report_path, 'D:\\a.md');
    assert.equal(line.settled[1].st, 'failed');
    assert.equal(line.settled[1].sr, 'stalled');

    // The fallback is LATCHED: exactly one probe of /jobs/wait, then polling.
    assert.equal(waitRequests(stub).length, 1, 'legacy fallback must be latched after the first 404');
    assert.ok(stub.counts.get('hub-old-a') >= 3, 'legacy path polled /jobs/:id');
    assert.ok(stub.counts.get('hub-old-b') >= 1);
  } finally {
    await stub.close();
  }
});

test('legacy hub + mode any + coalesce: waits one fixed window after the first settlement, then reports', { timeout: 20_000 }, async () => {
  const stub = await startStubHub({
    legacy: true,
    jobs: { l1: [{ status: 'running' }], l2: [{ status: 'running' }], l3: [{ status: 'running' }] },
  });

  try {
    const run = runCli(['--job', 'l1,l2,l3', '--mode', 'any', '--coalesce', '0.2'], { DSHPLUGIN_CREW_HUB: stub.url });
    // l1 settles first; l2 settles ~80 ms later, i.e. INSIDE the 200 ms window.
    await waitFor(() => (stub.counts.get('l1') ?? 0) >= 1);
    stub.setJobs({ l1: [{ status: 'done', stopReason: 'completed', step: 1 }], l2: [{ status: 'running' }], l3: [{ status: 'running' }] });
    await delay(80);
    stub.setJobs({ l1: [{ status: 'done', stopReason: 'completed', step: 1 }], l2: [{ status: 'done', stopReason: 'completed', step: 2 }], l3: [{ status: 'running' }] });

    const out = await run;
    assert.equal(out.code, EXIT_CODES.settled);
    const line = parseSingleLine(out.stdout);
    assert.deepEqual(line.settled.map((rec) => rec.id), ['l1', 'l2'], 'both settlements inside the window come back together');
    assert.deepEqual(line.run, ['l3']);
  } finally {
    await stub.close();
  }
});

test('legacy hub: sleeps pollMs between unfinished rounds (no busy-loop) and skips trailing sleep on settle', async () => {
  const sleeps = [];
  let getCalls = 0;
  const result = await runWatch({
    jobs: ['hub-legacy-sleep'],
    mode: 'all',
    pollMs: 250,
    hub: {
      waitJobs: async () => {
        const err = new Error('no such job');
        err.status = 404;
        throw err;
      },
      get: async (id) => {
        getCalls += 1;
        if (getCalls < 3) return { id, status: 'running', step: getCalls };
        return settledView(id, { status: 'done', step: 3 });
      },
    },
    sleep: async (ms) => { sleeps.push(ms); },
  });
  assert.equal(result.ok, true);
  assert.equal(result.r, 'settled');
  assert.equal(getCalls, 3);
  assert.deepEqual(sleeps, [250, 250], 'must pause pollMs between the 2 unfinished polls and skip trailing sleep on settle');
});

test('legacy hub + mode any + coalesce: bounds sleep to coalesce window and returns settled if deadline cuts window', async () => {
  const sleeps = [];
  let clock = 0;
  const result = await runWatch({
    jobs: ['j1', 'j2'],
    mode: 'any',
    coalesceMs: 200,
    pollMs: 4000,
    deadlineSec: 0.1,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    hub: {
      waitJobs: async () => {
        const err = new Error('no such job');
        err.status = 404;
        throw err;
      },
      get: async (id) => (id === 'j1' ? settledView('j1', { status: 'done' }) : { id, status: 'running' }),
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.r, 'settled');
  assert.deepEqual(result.settled.map((r) => r.id), ['j1']);
  assert.deepEqual(result.run, ['j2']);
  assert.deepEqual(sleeps, [100], 'sleep must be bounded to remaining deadline (100ms) rather than 4000ms pollMs');
});

// ---------------------------------------------------------------------------
// 7. transient outage: two dropped /jobs/wait connections, then recovery
// ---------------------------------------------------------------------------

test('transient outage: two dropped connections do not abort the watch; it settles afterwards', { timeout: 20_000 }, async () => {
  const stub = await startStubHub({
    dropWaits: 2,
    jobs: { 'hub-flaky': [{ status: 'running' }] },
  });

  try {
    const run = runCli(['--job', 'hub-flaky'], { DSHPLUGIN_CREW_HUB: stub.url });
    await waitFor(() => waitRequests(stub).length >= 3);
    stub.setJobs({ 'hub-flaky': [{ status: 'done', stopReason: 'completed', step: 7 }] });
    stub.releaseWaits();

    const out = await run;
    assert.equal(out.code, EXIT_CODES.settled);
    const line = parseSingleLine(out.stdout);
    assert.equal(line.ok, true);
    assert.equal(line.r, 'settled');
    assert.equal(line.settled[0].id, 'hub-flaky');
    assert.equal(line.settled[0].st, 'done');
    assert.equal(line.settled[0].s, 7);
    assert.equal(stub.state.dropped, 2);
  } finally {
    await stub.close();
  }
});

test('unreachable hub: closed port exits 1 with r === "unreachable"', { timeout: 20_000 }, async () => {
  // Bind a real ephemeral port, then close it: nothing listens there now.
  const probe = await startStubHub({});
  const deadUrl = probe.url;
  await probe.close();

  const out = await runCli(['--job', 'hub-gone'], { DSHPLUGIN_CREW_HUB: deadUrl });

  assert.equal(out.code, EXIT_CODES.unreachable);
  assert.equal(out.code, 1);
  const line = parseSingleLine(out.stdout);
  assert.equal(line.ok, false);
  assert.equal(line.r, 'unreachable');
  assert.deepEqual(line.run, ['hub-gone']);
  assert.equal(typeof line.e, 'string');
});

test('runWatch: a streak of transport failures reaches "unreachable" only at the 5th consecutive failure', async () => {
  let calls = 0;
  const result = await runWatch({
    jobs: ['x'],
    hub: { waitJobs: async () => { calls += 1; throw new Error('ECONNRESET'); } },
    sleep: async () => {},
  });
  assert.equal(result.ok, false);
  assert.equal(result.r, 'unreachable');
  assert.equal(calls, MAX_UNREACHABLE_STREAK);
  assert.equal(result.e, 'ECONNRESET');
});

// ---------------------------------------------------------------------------
// 8. missing ids
// ---------------------------------------------------------------------------

test('all ids missing: exit 1 with r === "missing" and the missing list', { timeout: 20_000 }, async () => {
  const stub = await startStubHub({ jobs: {} });
  try {
    const out = await runCli(['--job', 'hub-nope-1,hub-nope-2'], { DSHPLUGIN_CREW_HUB: stub.url });
    assert.equal(out.code, EXIT_CODES.unreachable);
    const line = parseSingleLine(out.stdout);
    assert.equal(line.ok, false);
    assert.equal(line.r, 'missing');
    assert.deepEqual(line.missing, ['hub-nope-1', 'hub-nope-2']);
    assert.deepEqual(line.settled, []);
  } finally {
    await stub.close();
  }
});

test('partial missing + the rest settled with nothing running: exit 0, r === "settled", missing attached', { timeout: 20_000 }, async () => {
  const stub = await startStubHub({ jobs: { 'hub-have': [{ status: 'done', stopReason: 'completed', step: 1 }] } });
  try {
    const out = await runCli(['--job', 'hub-have,hub-gone-1,hub-gone-2'], { DSHPLUGIN_CREW_HUB: stub.url });
    assert.equal(out.code, EXIT_CODES.settled);
    const line = parseSingleLine(out.stdout);
    assert.equal(line.ok, true);
    assert.equal(line.r, 'settled');
    assert.deepEqual(line.settled.map((rec) => rec.id), ['hub-have']);
    assert.deepEqual(line.missing, ['hub-gone-1', 'hub-gone-2']);
    assert.equal('run' in line, false);
    assert.equal('next_watch_cmd' in line, false);
  } finally {
    await stub.close();
  }
});

test('missing --job: exits 1 with one JSON line and no hub traffic', { timeout: 20_000 }, async () => {
  const stub = await startStubHub({});
  try {
    const out = await runCli([], { DSHPLUGIN_CREW_HUB: stub.url });
    assert.equal(out.code, EXIT_CODES.badArgs);
    const line = parseSingleLine(out.stdout);
    assert.equal(line.ok, false);
    assert.equal(line.r, 'bad_args');
    assert.equal(stub.requests.length, 0, 'bad args must not reach the hub');
  } finally {
    await stub.close();
  }
});

// ---------------------------------------------------------------------------
// 9. CLI parsing guards
// ---------------------------------------------------------------------------

test('parseWatchArgs: --job repeats and comma lists dedupe in order; --coalesce bounds; unknown option rejected', () => {
  const parsed = parseWatchArgs(
    ['--job', 'a,b', '--job', 'b,c', '--job', 'd', '--mode', 'any', '--coalesce', '1.5', '--poll', '9'],
    { DSH_WATCH_POLL_MS: '25' },
  );
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.jobs, ['a', 'b', 'c', 'd']);
  assert.equal(parsed.mode, 'any');
  assert.equal(parsed.coalesceSec, 1.5);
  assert.equal(parsed.coalesceMs, 1500);
  assert.equal(parsed.pollMs, 25);
  assert.equal(parsed.pollSec, 0.025);
  assert.equal(parsed.deadlineSec, 0);

  for (const bad of ['-1', '31', 'abc']) {
    const rejected = parseWatchArgs(['--job', 'a', '--coalesce', bad], { DSH_WATCH_POLL_MS: '20' });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error, 'invalid --coalesce');
  }
  assert.equal(parseWatchArgs(['--job', 'a', '--coalesce', '30'], { DSH_WATCH_POLL_MS: '20' }).coalesceMs, 30_000);
  assert.equal(parseWatchArgs(['--job', 'a', '--coalesce', '0'], { DSH_WATCH_POLL_MS: '20' }).coalesceMs, 0);

  const unknown = parseWatchArgs(['--job', 'a', '--bogus', '1'], { DSH_WATCH_POLL_MS: '20' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error, 'unknown option --bogus');

  const badMode = parseWatchArgs(['--job', 'a', '--mode', 'some'], { DSH_WATCH_POLL_MS: '20' });
  assert.equal(badMode.ok, false);
  assert.equal(badMode.error, 'invalid --mode');
});

// ---------------------------------------------------------------------------
// 10. never truncate ids: 5 and 20 real long ids across the ladder
// ---------------------------------------------------------------------------

test('formatCompactLine: 5 real long ids stay intact at Level 1 (full records with summary)', () => {
  const payload = {
    ok: true,
    r: 'settled',
    settled: LONG_IDS_5.map((id) => ({ id, st: 'done', sr: 'completed', s: 3, summary: `sum ${id}`, report_path: `D:\\${id}.md` })),
    run: [],
  };
  assert.ok(resolveMaxLineChars(5) >= MIN_LINE_CHARS);

  const line = formatCompactLine(payload);
  const parsed = JSON.parse(line);
  assertIdsIntact(line, LONG_IDS_5);
  assert.deepEqual(parsed.settled.map((rec) => rec.id), LONG_IDS_5);
  assert.equal(parsed.settled.every((rec) => rec.summary && rec.report_path), true, 'Level 1 keeps summary + report_path');
  assert.equal(line.includes('\n'), false);
});

test('formatCompactLine: 20 real long ids stay intact at Level 1 and at Level 2 (lean), and Level 3 (buckets)', () => {
  // ~250 chars/record → ~5k total, inside the adaptive budget (10240).
  const payload = {
    ok: true,
    r: 'settled',
    settled: LONG_IDS_20.map((id, index) => ({
      id,
      st: index % 2 === 0 ? 'done' : 'failed',
      sr: index % 2 === 0 ? 'completed' : 'stalled',
      s: 2,
      summary: `summary ${id} `.repeat(4),
      report_path: `D:\\reports\\${id}.md`,
      report_index: [{ heading: 'H', start_line: 1, end_line: 2 }],
    })),
    run: [],
  };

  // Level 1: the adaptive budget is 10240 chars; every record stays complete.
  assert.equal(resolveMaxLineChars(20), 10_240);
  const full = formatCompactLine(payload);
  const fullParsed = JSON.parse(full);
  assert.ok(full.length <= 10_240);
  assertIdsIntact(full, LONG_IDS_20);
  assert.equal(fullParsed.settled.length, 20);
  assert.equal(fullParsed.settled.every((rec) => rec.summary && rec.report_index), true);

  // Level 2: a budget that fits the lean shape (~105 chars/record ≈ 2.1k)
  // but not the full one strips summary / index / err, keeps ids / sr /
  // report_path, and does NOT skip straight to the buckets.
  const lean = formatCompactLine(payload, 3000);
  const leanParsed = JSON.parse(lean);
  assertIdsIntact(lean, LONG_IDS_20);
  assert.equal(leanParsed.settled.length, 20);
  assert.equal(leanParsed.settled.every((rec) => rec.summary === undefined && rec.report_index === undefined), true);
  assert.equal(leanParsed.settled.every((rec) => rec.report_path && rec.sr), true);
  assert.ok(lean.length < full.length);
  assert.ok(lean.length <= 3000);

  // Level 3: a budget far below the bucket size degrades to status buckets
  // with FULL ids — and is emitted AS IS even though it exceeds the budget.
  const bucket = formatCompactLine(payload, 200);
  const bucketParsed = JSON.parse(bucket);
  assertIdsIntact(bucket, LONG_IDS_20);
  assert.equal('settled' in bucketParsed, false);
  assert.equal(bucketParsed.done.length, 10);
  assert.equal(bucketParsed.fail.length, 10);
  for (const id of LONG_IDS_20) assert.equal([...bucketParsed.done, ...bucketParsed.fail].includes(id), true);
  assert.ok(bucket.length > 200, `Level 3 is emitted verbatim over the budget (${bucket.length} chars)`);
});

test('formatCompactLine: Level 3 keeps run + missing + next_watch_cmd with full ids', () => {
  const payload = {
    ok: false,
    r: 'deadline',
    settled: LONG_IDS_5.map((id) => ({ id, st: 'done', sr: 'completed', s: 1, summary: 'x'.repeat(400) })),
    run: [LONG_IDS_20[0], LONG_IDS_20[1]],
    missing: [LONG_IDS_20[2]],
    next_watch_cmd: `node "${WATCH_SCRIPT}" --job ${LONG_IDS_20[0]},${LONG_IDS_20[1]} --mode all --coalesce 0 --deadline 900`,
  };
  const line = formatCompactLine(payload, 200);
  const parsed = JSON.parse(line);
  assertIdsIntact(line, [...LONG_IDS_5, LONG_IDS_20[0], LONG_IDS_20[1], LONG_IDS_20[2]]);
  assert.deepEqual(parsed.done, LONG_IDS_5);
  assert.deepEqual(parsed.run, [LONG_IDS_20[0], LONG_IDS_20[1]]);
  assert.deepEqual(parsed.missing, [LONG_IDS_20[2]]);
  assert.equal(parsed.next_watch_cmd, payload.next_watch_cmd);
  assert.equal(line.includes('\n'), false);
});

test('formatCompactLine: error text is flattened and clipped on the full level, absent on lean', () => {
  const payload = {
    ok: true,
    r: 'settled',
    settled: [{ id: 'hub-9-mx32ehgk9z', st: 'failed', sr: 'errored', s: 2, error: `boom\n${'x'.repeat(400)}`, report_path: 'D:\\r.md' }],
    run: [],
  };
  const full = JSON.parse(formatCompactLine(payload));
  assert.equal(full.settled[0].err.startsWith('boom x'), true);
  assert.ok(full.settled[0].err.length <= 121);
  const lean = JSON.parse(formatCompactLine(payload, 120));
  assert.equal('err' in lean.settled[0], false);
  assert.equal(lean.settled[0].report_path, 'D:\\r.md');
});

test('runWatch: next_watch_cmd quotes a script path that contains spaces', async () => {
  const relay = await runWatch({
    jobs: ['a', 'b'],
    mode: 'any',
    hub: { waitJobs: async () => ({ ok: true, settled: [settledView('a')], running: ['b'], missing: [] }) },
    scriptPath: 'D:\\AI Workspace\\crew\\scripts\\dsh-watch.mjs',
  });
  assert.equal(relay.r, 'settled');
  assert.deepEqual(relay.settled.map((rec) => rec.id), ['a']);
  assert.deepEqual(relay.run, ['b']);
  assert.equal(relay.next_watch_cmd, `node "D:\\AI Workspace\\crew\\scripts\\dsh-watch.mjs" --job b --mode any --coalesce 0 --deadline 0`);

  // Without a relay there is no next_watch_cmd at all.
  const done = await runWatch({
    jobs: ['a'],
    mode: 'all',
    hub: { waitJobs: async () => ({ ok: true, settled: [settledView('a')], running: [], missing: [] }) },
    scriptPath: 'D:\\AI Workspace\\crew\\scripts\\dsh-watch.mjs',
  });
  assert.equal('next_watch_cmd' in done, false);
});

// ---------------------------------------------------------------------------
// 11. --hub-url: the watcher is PINNED to the hub that accepted the jobs
// ---------------------------------------------------------------------------

test('parseWatchArgs: --hub-url accepts a loopback URL in both spellings and normalizes it', () => {
  const spaced = parseWatchArgs(['--job', 'a', '--hub-url', 'http://127.0.0.1:4567'], { DSH_WATCH_POLL_MS: '20' });
  assert.equal(spaced.ok, true);
  assert.equal(spaced.hubUrl, 'http://127.0.0.1:4567');

  const equals = parseWatchArgs(['--job', 'a', '--hub-url=http://localhost:4568'], { DSH_WATCH_POLL_MS: '20' });
  assert.equal(equals.ok, true);
  assert.equal(equals.hubUrl, 'http://localhost:4568');

  // Normalization is the hub-discovery rule, so a trailing slash and a
  // wildcard bind host both come back canonical.
  assert.equal(
    parseWatchArgs(['--job', 'a', '--hub-url', 'http://0.0.0.0:4569/'], { DSH_WATCH_POLL_MS: '20' }).hubUrl,
    'http://127.0.0.1:4569',
  );

  // Omitted -> null, never undefined-shaped garbage.
  assert.equal(parseWatchArgs(['--job', 'a'], { DSH_WATCH_POLL_MS: '20' }).hubUrl, null);
});

test('parseWatchArgs: an invalid --hub-url is a bad_args error', () => {
  for (const bad of ['http://evil.example:3080', 'not-a-url', 'http://127.0.0.1', 'ftp://127.0.0.1:3080', '']) {
    const parsed = parseWatchArgs(['--job', 'a', '--hub-url', bad], { DSH_WATCH_POLL_MS: '20' });
    assert.equal(parsed.ok, false, `--hub-url ${JSON.stringify(bad)} must be refused`);
    assert.equal(parsed.r, 'bad_args');
    assert.equal(parsed.error, 'invalid --hub-url');
  }
});

test('runWatch({ hubUrl }) watches through a PINNED client and ignores discovery', async () => {
  const pinned = await startStubHub({ jobs: { 'hub-pinned': [{ status: 'done', stopReason: 'completed', step: 4 }] } });
  // The dynamic client would go here via DSHPLUGIN_CREW_HUB; the pin must win.
  const other = await startStubHub({ jobs: {} });
  const previousHub = process.env.DSHPLUGIN_CREW_HUB;
  process.env.DSHPLUGIN_CREW_HUB = other.url;
  try {
    const result = await runWatch({ jobs: ['hub-pinned'], hubUrl: pinned.url });
    assert.equal(result.ok, true);
    assert.equal(result.r, 'settled');
    assert.equal(result.settled[0].id, 'hub-pinned');
    assert.ok(waitRequests(pinned).length >= 1, 'the pinned hub served the wait');
    assert.equal(waitRequests(other).length, 0, 'the env-configured hub was never contacted');
  } finally {
    if (previousHub === undefined) delete process.env.DSHPLUGIN_CREW_HUB;
    else process.env.DSHPLUGIN_CREW_HUB = previousHub;
    await pinned.close();
    await other.close();
  }
});

test('runWatch: an invalid hubUrl is a bad_args refusal with no hub traffic', async () => {
  const stub = await startStubHub({ jobs: { a: [{ status: 'done' }] } });
  try {
    const result = await runWatch({ jobs: ['a'], hubUrl: 'http://evil.example:3080' });
    assert.equal(result.ok, false);
    assert.equal(result.r, 'bad_args');
    assert.equal(result.e, 'invalid --hub-url');
    assert.equal(stub.requests.length, 0);
  } finally {
    await stub.close();
  }
});

test('runWatch: an injected hub client still wins over hubUrl (test doubles keep working)', async () => {
  let called = 0;
  const result = await runWatch({
    jobs: ['x'],
    hubUrl: 'http://127.0.0.1:4567',
    hub: {
      waitJobs: async ({ ids }) => {
        called += 1;
        return { ok: true, settled: [settledView(ids[0])], running: [], missing: [] };
      },
    },
  });
  assert.equal(result.r, 'settled');
  assert.equal(called, 1, 'the injected client carried the watch');
});

test('runWatch: next_watch_cmd carries --hub-url so the relay stays on the same hub', async () => {
  const relay = await runWatch({
    jobs: ['a', 'b'],
    mode: 'any',
    hubUrl: 'http://127.0.0.1:4567',
    hub: { waitJobs: async () => ({ ok: true, settled: [settledView('a')], running: ['b'], missing: [] }) },
  });
  assert.equal(relay.r, 'settled');
  assert.deepEqual(relay.run, ['b']);
  assert.equal(
    relay.next_watch_cmd,
    `node ${WATCH_SCRIPT} --job b --mode any --coalesce 0 --deadline 0 --hub-url http://127.0.0.1:4567`,
  );

  // Without a pin the command is byte-identical to the pre-v0.4.0 form.
  const unpinned = await runWatch({
    jobs: ['a', 'b'],
    mode: 'any',
    hub: { waitJobs: async () => ({ ok: true, settled: [settledView('a')], running: ['b'], missing: [] }) },
  });
  assert.equal(unpinned.next_watch_cmd, `node ${WATCH_SCRIPT} --job b --mode any --coalesce 0 --deadline 0`);
});

test('CLI: --hub-url is honored end to end and survives into next_watch_cmd', { timeout: 20_000 }, async () => {
  const pinned = await startStubHub({ jobs: { 'hub-p1': [{ status: 'running' }], 'hub-p2': [{ status: 'running' }] } });
  const other = await startStubHub({ jobs: {} });
  try {
    const args = ['--job', 'hub-p1,hub-p2', '--mode', 'any', '--hub-url', pinned.url];
    // The env points somewhere else on purpose: the flag must win.
    const run = runCli(args, { DSHPLUGIN_CREW_HUB: other.url });
    await waitFor(() => waitRequests(pinned).length >= 1);
    pinned.setJobs({
      'hub-p1': [{ status: 'done', stopReason: 'completed', step: 2 }],
      'hub-p2': [{ status: 'running', step: 1 }],
    });
    pinned.releaseWaits();

    const out = await run;
    assert.equal(out.code, EXIT_CODES.settled);
    const line = parseSingleLine(out.stdout);
    assert.equal(line.r, 'settled');
    assert.deepEqual(line.run, ['hub-p2']);
    assert.equal(
      line.next_watch_cmd,
      `node ${WATCH_SCRIPT} --job hub-p2 --mode any --coalesce 0 --deadline 0 --hub-url ${pinned.url}`,
    );
    assert.equal(waitRequests(other).length, 0, 'the env hub was never used');
  } finally {
    await pinned.close();
    await other.close();
  }
});

test('CLI: an invalid --hub-url exits 1 with r === "bad_args"', { timeout: 20_000 }, async () => {
  const stub = await startStubHub({ jobs: { a: [{ status: 'done' }] } });
  try {
    const out = await runCli(['--job', 'a', '--hub-url', 'http://evil.example:3080'], { DSHPLUGIN_CREW_HUB: stub.url });
    assert.equal(out.code, EXIT_CODES.badArgs);
    const line = parseSingleLine(out.stdout);
    assert.equal(line.ok, false);
    assert.equal(line.r, 'bad_args');
    assert.match(line.e, /invalid --hub-url/);
    assert.equal(stub.requests.length, 0, 'bad args must not reach any hub');
  } finally {
    await stub.close();
  }
});

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** Poll `probe()` until it returns true (bounded), so a test never sleeps blindly. */
async function waitFor(probe, { timeoutMs = 10_000, stepMs = 20 } = {}) {
  const startedAt = Date.now();
  for (;;) {
    if (probe()) return;
    if (Date.now() - startedAt > timeoutMs) throw new Error('waitFor timed out');
    await delay(stepMs);
  }
}

function delay(ms) {
  return new Promise((done) => setTimeout(done, ms));
}
