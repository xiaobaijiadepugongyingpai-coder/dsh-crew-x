// Unit tests for scripts/dsh-watch.mjs — CLI contract + exported pure helpers.
//
// Every CLI scenario runs the REAL script in a CHILD PROCESS against a local
// stub HTTP hub, so no test ever touches a real DSH hub:
//   GET /_dsh/dsh-crew/ping            -> {"service":"dsh-crew-hub"}
//   GET /_dsh/dsh-crew/jobs/<id>?wait=0 -> {"ok":true,"job":{...}} | 404 {"ok":false,"error":"no such job"}
//
// The child is spawned ASYNCHRONOUSLY on purpose: spawnSync would block this
// process's event loop and the in-process stub hub could never answer the
// child's requests (guaranteed deadlock). `DSH_WATCH_POLL_MS: '30'` keeps a
// whole watch in tens of milliseconds.

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  EXIT_CODES,
  MAX_LINE_CHARS,
  formatCompactLine,
  parseWatchArgs,
  runWatch,
} from '../scripts/dsh-watch.mjs';

const WATCH_SCRIPT = fileURLToPath(new URL('../scripts/dsh-watch.mjs', import.meta.url));
const POLL_MS = '30';
const CLI_TIMEOUT_MS = 20_000;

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

/**
 * Start a stub hub.
 *
 * `jobs` maps job id -> an ARRAY of successive job bodies. Call N of the same
 * id returns element N; the LAST element repeats forever, so "always running"
 * is simply `[{ status: 'running' }]`. Unknown ids answer 404 "no such job".
 */
function startStubHub({ jobs = {} } = {}) {
  const counts = new Map();
  const requests = [];

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    requests.push({ method: req.method, pathname: url.pathname, search: url.search });

    if (url.pathname === '/_dsh/dsh-crew/ping') {
      sendJson(res, 200, { ok: true, service: 'dsh-crew-hub' });
      return;
    }

    const match = /^\/_dsh\/dsh-crew\/jobs\/([^/]+)$/.exec(url.pathname);
    if (!match) {
      sendJson(res, 404, { ok: false, error: 'not found' });
      return;
    }

    const id = decodeURIComponent(match[1]);
    const script = jobs[id];
    if (!Array.isArray(script) || script.length === 0) {
      sendJson(res, 404, { ok: false, error: 'no such job' });
      return;
    }
    const seen = counts.get(id) ?? 0;
    counts.set(id, seen + 1);
    const body = script[Math.min(seen, script.length - 1)];
    sendJson(res, 200, { ok: true, job: { ...body, id } });
  });

  const entry = { server, counts, requests, url: null, close: () => closeStub(entry) };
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
 * The stdout contract shared by every scenario: exactly one line, strictly
 * shorter than 150 characters, and parseable JSON.
 */
function parseSingleLine(stdout) {
  const lines = stdout.trim().split('\n');
  assert.equal(lines.length, 1, `stdout must be exactly one line, got ${JSON.stringify(stdout)}`);
  const line = lines[0];
  assert.ok(line.length < MAX_LINE_CHARS, `line must be < ${MAX_LINE_CHARS} chars, got ${line.length}`);
  const parsed = JSON.parse(line);
  assert.equal(typeof parsed, 'object');
  assert.notEqual(parsed, null);
  return parsed;
}

// ---------------------------------------------------------------------------
// 1. single job settles
// ---------------------------------------------------------------------------

test('single job: running then done settles with exit 0 and one compact JSON line', { timeout: 20_000 }, async () => {
  const stub = await startStubHub({
    jobs: {
      'hub-solo': [
        { status: 'running', step: 2 },
        { status: 'done', stopReason: 'completed', step: 5 },
      ],
    },
  });

  try {
    const out = await runCli(['--job', 'hub-solo'], { DSHPLUGIN_CREW_HUB: stub.url });

    assert.equal(out.code, EXIT_CODES.settled);
    assert.equal(out.code, 0);

    const line = parseSingleLine(out.stdout);
    assert.equal(line.ok, true);
    assert.equal(line.r, 'settled');
    assert.equal(Array.isArray(line.j), true);
    assert.equal(line.j.length, 1);
    assert.equal(line.j[0].id, 'hub-solo');
    assert.equal(line.j[0].st, 'done');
    assert.equal(line.j[0].sr, 'completed');
    assert.equal(line.j[0].s, 5);

    // The hub contract really was exercised: protocol probe, then the job read.
    assert.ok(
      stub.requests.some((req) => req.pathname === '/_dsh/dsh-crew/ping'),
      'expected the hub ping probe to be requested',
    );
    assert.ok(
      stub.requests.some((req) => req.pathname === '/_dsh/dsh-crew/jobs/hub-solo'),
      'expected the job endpoint to be requested',
    );
    assert.ok(stub.counts.get('hub-solo') >= 2, 'expected at least two job polls');
  } finally {
    await stub.close();
  }
});

// ---------------------------------------------------------------------------
// 2. --mode any
// ---------------------------------------------------------------------------

test('mode any: exits as soon as the first job settles while the other still runs', { timeout: 20_000 }, async () => {
  const stub = await startStubHub({
    jobs: {
      'hub-fast': [{ status: 'done', stopReason: 'completed', step: 3 }],
      'hub-slow': [{ status: 'running', step: 1 }],
    },
  });

  try {
    const startedAt = Date.now();
    const out = await runCli(
      ['--job', 'hub-fast,hub-slow', '--mode', 'any'],
      { DSHPLUGIN_CREW_HUB: stub.url },
    );
    const elapsed = Date.now() - startedAt;

    assert.equal(out.code, EXIT_CODES.settled);
    const line = parseSingleLine(out.stdout);
    assert.equal(line.ok, true);
    assert.equal(line.r, 'settled');
    assert.equal(line.j.length, 2);
    assert.equal(line.j.find((rec) => rec.id === 'hub-fast').st, 'done');
    assert.equal(line.j.find((rec) => rec.id === 'hub-slow').st, 'running');

    // Settle condition was the FIRST terminal job, not the deadline.
    assert.ok(elapsed < 8_000, `mode any should exit promptly, took ${elapsed}ms`);
  } finally {
    await stub.close();
  }
});

// ---------------------------------------------------------------------------
// 3. --mode all
// ---------------------------------------------------------------------------

test('mode all: waits until every job is terminal (done + failed) then exits 0', { timeout: 20_000 }, async () => {
  const stub = await startStubHub({
    jobs: {
      'hub-a': [{ status: 'done', stopReason: 'completed', step: 4 }],
      'hub-b': [
        { status: 'running', step: 1 },
        { status: 'running', step: 1 },
        { status: 'failed', stopReason: 'stalled', step: 2 },
      ],
    },
  });

  try {
    const out = await runCli(
      ['--job', 'hub-a,hub-b', '--mode', 'all'],
      { DSHPLUGIN_CREW_HUB: stub.url },
    );

    assert.equal(out.code, EXIT_CODES.settled);
    const line = parseSingleLine(out.stdout);
    assert.equal(line.ok, true);
    assert.equal(line.r, 'settled');
    assert.equal(line.j.length, 2);

    const a = line.j.find((rec) => rec.id === 'hub-a');
    const b = line.j.find((rec) => rec.id === 'hub-b');
    assert.equal(a.st, 'done');
    assert.equal(a.sr, 'completed');
    assert.equal(b.st, 'failed');
    assert.equal(b.sr, 'stalled');
    assert.equal(b.s, 2);

    // `all` kept polling B past A's terminal state.
    assert.ok(stub.counts.get('hub-b') >= 3, 'expected mode all to keep polling the pending job');
  } finally {
    await stub.close();
  }
});

// ---------------------------------------------------------------------------
// 4. deadline
// ---------------------------------------------------------------------------

test('deadline: a job that never settles exits 2 with r === "deadline"', { timeout: 20_000 }, async () => {
  const stub = await startStubHub({
    jobs: { 'hub-stuck': [{ status: 'running', step: 1 }] },
  });

  try {
    const out = await runCli(
      ['--job', 'hub-stuck', '--deadline', '0.25'],
      { DSHPLUGIN_CREW_HUB: stub.url },
    );

    assert.equal(out.code, EXIT_CODES.deadline);
    assert.equal(out.code, 2);

    const line = parseSingleLine(out.stdout);
    assert.equal(line.ok, false);
    assert.equal(line.r, 'deadline');
    assert.equal(line.j.length, 1);
    assert.equal(line.j[0].st, 'running');
  } finally {
    await stub.close();
  }
});

// ---------------------------------------------------------------------------
// 5. unreachable hub + missing --job
// ---------------------------------------------------------------------------

test('unreachable hub: closed port exits 1 with r === "hub_unreachable"', { timeout: 20_000 }, async () => {
  // Bind a real ephemeral port, then close it: nothing listens there now.
  const probe = await startStubHub({});
  const deadUrl = probe.url;
  await probe.close();

  const out = await runCli(['--job', 'hub-gone'], { DSHPLUGIN_CREW_HUB: deadUrl });

  assert.equal(out.code, EXIT_CODES.unreachable);
  assert.equal(out.code, 1);

  const line = parseSingleLine(out.stdout);
  assert.equal(line.ok, false);
  assert.equal(line.r, 'hub_unreachable');
});

test('missing --job: exits 1 with one compact JSON line and no hub traffic', { timeout: 20_000 }, async () => {
  const stub = await startStubHub({});
  try {
    const out = await runCli([], { DSHPLUGIN_CREW_HUB: stub.url });

    assert.equal(out.code, EXIT_CODES.badArgs);
    assert.equal(out.code, 1);

    const line = parseSingleLine(out.stdout);
    assert.equal(line.ok, false);
    assert.equal(line.r, 'bad_args');

    // Argument validation happens before any hub contact.
    assert.equal(stub.requests.length, 0, 'bad args must not reach the hub');
  } finally {
    await stub.close();
  }
});

// ---------------------------------------------------------------------------
// 6. formatCompactLine stress
// ---------------------------------------------------------------------------

test('formatCompactLine: 15 very long ids + dispose_timed_out still fits under 150 chars', () => {
  const ids = Array.from({ length: 15 }, (_, index) => `${index}:`.padEnd(64, 'q'));
  for (const id of ids) assert.equal(id.length, 64);

  const payload = {
    ok: true,
    r: 'settled',
    j: ids.map((id) => ({ id, st: 'done', sr: 'dispose_timed_out', s: 5, dto: 1 })),
  };

  const line = formatCompactLine(payload);

  assert.equal(typeof line, 'string');
  assert.ok(line.length < MAX_LINE_CHARS, `line must be < ${MAX_LINE_CHARS} chars, got ${line.length}`);
  assert.equal(line.includes('\n'), false, 'the compact line must be a single line');

  const parsed = JSON.parse(line);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.r, 'settled');

  // 15 full records cannot fit, so the ladder must have degraded to the
  // statistical summary — still valid JSON, still complete in aggregate.
  assert.equal(parsed.done, 15);
  assert.equal(parsed.fail, 0);
  assert.equal(parsed.run, 0);
});

// ---------------------------------------------------------------------------
// guards for the helpers the CLI is built on (cheap, no child process)
// ---------------------------------------------------------------------------

test('parseWatchArgs: DSH_WATCH_POLL_MS overrides --poll for fast watches', () => {
  const parsed = parseWatchArgs(['--job', 'a,b', '--mode', 'any', '--poll', '9'], { DSH_WATCH_POLL_MS: '25' });

  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.jobs, ['a', 'b']);
  assert.equal(parsed.mode, 'any');
  assert.equal(parsed.pollMs, 25);
  assert.equal(parsed.pollSec, 0.025);
});

test('runWatch: injected client settles in "any" mode without any real hub', async () => {
  const seen = [];
  const client = {
    get: async (id) => {
      seen.push(id);
      return id === 'x' ? { id, status: 'done', stopReason: 'completed', step: 1 } : { id, status: 'running' };
    },
  };

  const result = await runWatch({
    jobs: ['x', 'y'],
    mode: 'any',
    hub: client,
    pollMs: 1,
    sleep: async () => {},
    deadlineMs: 5_000,
  });

  assert.equal(result.ok, true);
  assert.equal(result.r, 'settled');
  assert.deepEqual(seen, ['x', 'y']);
});

test('formatCompactLine drops sr before truncating job_id on dual completed jobs under 150 chars', () => {
  const payload = {
    ok: true,
    r: 'settled',
    j: [
      { id: 'hub-4-mx47onqc', st: 'done', sr: 'completed', s: 1 },
      { id: 'hub-5-mx47opo6', st: 'done', sr: 'completed', s: 3 },
    ],
  };

  const line = formatCompactLine(payload);

  assert.equal(typeof line, 'string');
  assert.ok(line.length < MAX_LINE_CHARS, `line must be < ${MAX_LINE_CHARS} chars, got ${line.length}`);
  assert.equal(line.includes('\n'), false);

  const parsed = JSON.parse(line);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.r, 'settled');
  assert.deepEqual(parsed.j.map((x) => x.id), ['hub-4-mx47onqc', 'hub-5-mx47opo6']);
  assert.equal(parsed.j.every((x) => !('sr' in x)), true);
});
