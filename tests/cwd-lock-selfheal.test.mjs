// cwd advisory lock: self-heal, and the leak paths it exists to close.
//
// The incident behind src/cwd-lock.mjs: two workers writing one repo at once
// left a half-written file behind. The fix REFUSES a second writer instead of
// queueing it — which is correct, but it also means a lock whose holder is
// already dead pins that workspace forever. This file covers the two halves:
//
//   1. the synchronous primitive (`acquireCwdLock`) is UNCHANGED — acquire,
//      conflict, re-acquire after release, and the allowConcurrent no-op;
//   2. `acquireCwdLockWithSelfHeal` evicts a holder that a probe PROVES dead,
//      and is conservative on everything else: a live holder, a failed probe, a
//      throwing probe, and a slot legitimately taken over by a third acquirer
//      during the probe are all refused rather than guessed about;
//   3. end-to-end through the REAL `src/server.mjs` MCP server against a stub
//      HTTP hub: a hub job that settled (or became unreachable) while the local
//      lock was still held must not pin that cwd forever.
//
// Isolation: HOME / USERPROFILE point at a temp dir before anything resolves
// ~/.config/dsh-crew, the lock table's cwds are fresh temp directories (so no
// test can collide with another), and each MCP child is killed in `finally`.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const ISOLATED_HOME = mkdtempSync(join(tmpdir(), 'dsh-crew-cwdlocks-home-'));
const TMP_BASE = mkdtempSync(join(tmpdir(), 'dsh-crew-cwdlocks-cwd-'));
const ORIG_HOME = process.env.HOME;
const ORIG_USERPROFILE = process.env.USERPROFILE;

process.env.HOME = ISOLATED_HOME;
process.env.USERPROFILE = ISOLATED_HOME;

const {
  CwdLockError,
  acquireCwdLock,
  acquireCwdLockWithSelfHeal,
  getCwdLocks,
  normalizeCwd,
  releaseCwdLockByJobId,
  updateCwdLockHolder,
} = await import('../src/cwd-lock.mjs');

const createdDirs = [TMP_BASE];

after(() => {
  if (ORIG_HOME === undefined) delete process.env.HOME;
  else process.env.HOME = ORIG_HOME;
  if (ORIG_USERPROFILE === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = ORIG_USERPROFILE;
  for (const dir of createdDirs.reverse()) rmSync(dir, { recursive: true, force: true });
});

/** A fresh, real, empty directory — one per cwd under test. */
function tempCwd(label) {
  const dir = mkdtempSync(join(TMP_BASE, `${label}-`));
  createdDirs.push(dir);
  return dir;
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** The holder currently recorded for one cwd, or null. */
function holderOf(cwd) {
  const key = normalizeCwd(cwd);
  return getCwdLocks().find((entry) => entry.cwd === key)?.holder ?? null;
}

const isCwdLockError = (err) => err instanceof CwdLockError && err.name === 'CwdLockError';

// ---------- 1. the synchronous primitive: zero regression ----------

test('acquireCwdLock still takes, refuses, re-takes and honours allowConcurrent', () => {
  const cwd = tempCwd('sync');

  // 1. A free cwd is acquired, and the holder records who took it.
  const first = acquireCwdLock({
    cwd, jobId: 'job-a', backend: 'standalone', mode: 'standalone', startedAt: 'start-a',
  });
  assert.notEqual(first.holder, null);
  assert.equal(first.holder.jobId, 'job-a');
  assert.equal(first.holder.backend, 'standalone');
  assert.equal(first.holder.mode, 'standalone');
  assert.equal(first.holder.startedAt, 'start-a');
  assert.equal(first.holder.cwd, normalizeCwd(cwd), 'the holder carries the canonical key');
  assert.deepEqual(holderOf(cwd), first.holder, 'the table holds exactly this holder');

  // 2. A second writer is REFUSED (never queued), with the holder details the
  //    caller needs to decide whether to wait, cancel or retry.
  assert.throws(
    () => acquireCwdLock({ cwd, jobId: 'job-b', backend: 'hub', mode: 'hub', startedAt: 'start-b' }),
    (err) => {
      assert.ok(isCwdLockError(err), `expected a CwdLockError, got ${err?.name}: ${err?.message}`);
      assert.deepEqual(err.holder, {
        jobId: 'job-a', backend: 'standalone', mode: 'standalone', startedAt: 'start-a', cwd: normalizeCwd(cwd),
      });
      assert.match(err.message, /already held by a running worker/);
      assert.match(err.message, /job-a/);
      assert.match(err.message, /allow_concurrent_cwd: true/);
      return true;
    },
  );
  assert.equal(holderOf(cwd).jobId, 'job-a', 'a refused acquire leaves the holder untouched');

  // A differently-spelled but identical path is the same workspace.
  assert.throws(
    () => acquireCwdLock({ cwd: `${cwd}${sep}.`, jobId: 'job-c' }),
    (err) => isCwdLockError(err) && err.holder.jobId === 'job-a',
  );

  // 3. Release is idempotent, and afterwards the cwd can be taken again.
  first.release();
  first.release();
  first.release();
  assert.equal(holderOf(cwd), null, 'the released entry is gone');
  const second = acquireCwdLock({ cwd, jobId: 'job-d', backend: 'standalone', mode: 'standalone', startedAt: 'start-d' });
  assert.equal(holderOf(cwd).jobId, 'job-d');

  // A stale release of the PREVIOUS holder must not free the new one.
  first.release();
  assert.equal(holderOf(cwd).jobId, 'job-d', 'release() only ever removes its own holder');

  // 4. allowConcurrent is a deliberate no-op: it never takes or disturbs the lock.
  const concurrent = acquireCwdLock({ cwd, jobId: 'job-e', allowConcurrent: true });
  assert.equal(concurrent.holder, null);
  assert.equal(typeof concurrent.release, 'function');
  concurrent.release();
  assert.equal(holderOf(cwd).jobId, 'job-d', 'the real holder is untouched by a concurrent dispatch');

  // ...and a concurrent acquire on a FREE cwd takes nothing either.
  second.release();
  const free = tempCwd('sync-free');
  acquireCwdLock({ cwd: free, jobId: 'job-f', allowConcurrent: true }).release();
  assert.equal(holderOf(free), null, 'allowConcurrent never inserts an entry');
  const real = acquireCwdLock({ cwd: free, jobId: 'job-g', backend: 'cli', mode: 'cli', startedAt: 'start-g' });
  assert.equal(holderOf(free).jobId, 'job-g', 'the cwd was still free for a real dispatch');
  real.release();
});

test('updateCwdLockHolder backfills the hub job id and releaseCwdLockByJobId frees that cwd', () => {
  const cwd = tempCwd('backfill');
  const lock = acquireCwdLock({ cwd, jobId: null, backend: 'hub', mode: 'hub', startedAt: 'start-h' });
  assert.equal(holderOf(cwd).jobId, null, 'a hub dispatch learns its job id only after the spawn answers');

  updateCwdLockHolder({ cwd, jobId: 'hub-42' });
  assert.equal(holderOf(cwd).jobId, 'hub-42');
  updateCwdLockHolder({ cwd: tempCwd('backfill-none'), jobId: 'hub-ignored' }); // no entry: a no-op, never a throw

  // Looking a lock up by job id frees it, and reports whether it did.
  assert.equal(releaseCwdLockByJobId('unknown-job'), false);
  assert.equal(releaseCwdLockByJobId('hub-42'), true);
  assert.equal(holderOf(cwd), null);
  assert.equal(releaseCwdLockByJobId('hub-42'), false, 'the second release finds nothing');
  lock.release(); // already gone: still safe
});

// ---------- 2. acquireCwdLockWithSelfHeal ----------

test('a holder the probe proves dead is evicted once and the acquire is retried', async () => {
  const cwd = tempCwd('heal-stale');
  const dead = acquireCwdLock({ cwd, jobId: 'dead-job', backend: 'hub', mode: 'hub', startedAt: 'start-dead' });

  const probed = [];
  const healed = await acquireCwdLockWithSelfHeal({
    cwd,
    jobId: 'new-job',
    backend: 'hub',
    mode: 'hub',
    startedAt: 'start-new',
    async isHolderStale(holder) {
      probed.push({ ...holder });
      return true;
    },
  });

  assert.deepEqual(probed, [{
    jobId: 'dead-job', backend: 'hub', mode: 'hub', startedAt: 'start-dead', cwd: normalizeCwd(cwd),
  }], 'the probe is asked about the holder that actually blocked us');
  assert.equal(healed.holder.jobId, 'new-job');
  assert.equal(holderOf(cwd).jobId, 'new-job', 'the stale entry was replaced, not merely bypassed');
  assert.equal(getCwdLocks().length, 1, 'exactly one entry: the eviction removed the old one');

  // The ironic race: the DEAD holder's lock object is released late. The guard
  // in release() compares identity, so the new holder survives it.
  dead.release();
  assert.equal(holderOf(cwd).jobId, 'new-job', 'a late release of the evicted holder cannnot free the new one');

  healed.release();
  assert.equal(holderOf(cwd), null);
});

test('a probe that says the holder is alive is believed: conservative CwdLockError, lock intact', async () => {
  const cwd = tempCwd('heal-alive');
  const live = acquireCwdLock({ cwd, jobId: 'live-job', backend: 'hub', mode: 'hub', startedAt: 'start-live' });

  let calls = 0;
  await assert.rejects(
    () => acquireCwdLockWithSelfHeal({
      cwd,
      jobId: 'new-job',
      backend: 'hub',
      mode: 'hub',
      startedAt: 'start-new',
      async isHolderStale() { calls += 1; return false; },
    }),
    (err) => {
      assert.ok(isCwdLockError(err), `expected CwdLockError, got ${err?.name}`);
      assert.equal(err.holder.jobId, 'live-job', 'the refusal still names the live holder');
      return true;
    },
  );
  assert.equal(calls, 1, 'exactly one probe, and no retry storm against a live holder');
  assert.deepEqual(holderOf(cwd), live.holder, 'the live lock is left exactly as it was');

  // A 0/undefined-style falsy answer is also "not stale" (BooleanPromise).
  for (const falsy of [0, '', null, undefined, NaN]) {
    await assert.rejects(
      () => acquireCwdLockWithSelfHeal({
        cwd, jobId: 'new-job', backend: 'hub', mode: 'hub', startedAt: 'start-new',
        async isHolderStale() { return falsy; },
      }),
      isCwdLockError,
      `a ${String(falsy)} probe answer must not evict`,
    );
  }
  assert.equal(holderOf(cwd).jobId, 'live-job');
  live.release();
});

test('a probe that fails never evicts: both a rejected and a throwing probe are refused', async () => {
  const cwd = tempCwd('heal-probe-err');
  const live = acquireCwdLock({ cwd, jobId: 'maybe-alive', backend: 'hub', mode: 'hub', startedAt: 'start-x' });

  // 1. The probe rejects (a network cut, a timeout, a hub answering garbage):
  //    BooleanPromise turns it into false and the ORIGINAL CwdLockError is thrown.
  await assert.rejects(
    () => acquireCwdLockWithSelfHeal({
      cwd, jobId: 'new-job', backend: 'hub', mode: 'hub', startedAt: 'start-new',
      async isHolderStale() { throw new Error('ECONNRESET talking to the hub'); },
    }),
    (err) => {
      assert.ok(isCwdLockError(err), `a broken probe must surface the lock refusal, got ${err?.name}: ${err?.message}`);
      assert.equal(err.holder.jobId, 'maybe-alive');
      return true;
    },
  );
  assert.equal(holderOf(cwd).jobId, 'maybe-alive', 'a failed probe NEVER evicts');

  // 2. A probe that throws SYNCHRONOUSLY escapes the wrapper (the call happens
  //    before BooleanPromise can catch it) — but it still evicts nothing, which
  //    is the property that matters: "cannot tell" is never "stale".
  const boom = new Error('probe threw synchronously');
  await assert.rejects(
    () => acquireCwdLockWithSelfHeal({
      cwd, jobId: 'new-job', backend: 'hub', mode: 'hub', startedAt: 'start-new',
      isHolderStale() { throw boom; },
    }),
    (err) => err === boom,
  );
  assert.equal(holderOf(cwd).jobId, 'maybe-alive', 'a sync throw never evicts either');

  // 3. No probe at all: the refusal is immediate, with no retry.
  await assert.rejects(
    () => acquireCwdLockWithSelfHeal({ cwd, jobId: 'new-job', backend: 'hub', mode: 'hub', startedAt: 'start-new' }),
    (err) => isCwdLockError(err) && err.holder.jobId === 'maybe-alive',
  );

  live.release();
  assert.equal(holderOf(cwd), null);
});

test('a slot legitimately taken over during the probe is never deleted under the new holder', async () => {
  // The exact race the eviction guard exists for: our probe is async, so between
  // "ask" and "delete" the old holder can release and a THIRD acquirer can take
  // the freed slot. Deleting by cwd alone would hand a live writer's repo to us.
  const cwd = tempCwd('heal-race');
  const oldHolder = acquireCwdLock({ cwd, jobId: 'old-job', backend: 'hub', mode: 'hub', startedAt: 'start-old' });
  let intruder = null;

  await assert.rejects(
    () => acquireCwdLockWithSelfHeal({
      cwd,
      jobId: 'my-job',
      backend: 'hub',
      mode: 'hub',
      startedAt: 'start-mine',
      async isHolderStale(holder) {
        assert.equal(holder.jobId, 'old-job');
        // The old job settles and releases, and another dispatcher wins the slot.
        oldHolder.release();
        intruder = acquireCwdLock({
          cwd, jobId: 'intruder-job', backend: 'hub', mode: 'hub', startedAt: 'start-intruder',
        });
        // The probe was asked about the OLD holder, and its answer is true — this
        // is precisely why the eviction must re-check the identity.
        return true;
      },
    }),
    (err) => {
      assert.ok(isCwdLockError(err), `expected CwdLockError, got ${err?.name}: ${err?.message}`);
      assert.equal(err.holder.jobId, 'intruder-job', 'the refusal names the NEW holder, not the stale one');
      assert.equal(err.holder.startedAt, 'start-intruder', 'jobId + startedAt identify the real holder');
      return true;
    },
  );

  // The intruder's lock survived: it was not deleted, and it still blocks.
  assert.equal(holderOf(cwd).jobId, 'intruder-job', 'the new holder was NEVER deleted');
  assert.throws(
    () => acquireCwdLock({ cwd, jobId: 'anyone' }),
    (err) => isCwdLockError(err) && err.holder.jobId === 'intruder-job',
  );

  intruder.release();
  assert.equal(holderOf(cwd), null);
});

test('the retry is exactly one: a lock that keeps reappearing cannot livelock the wrapper', async () => {
  const cwd = tempCwd('heal-once');
  const holder = acquireCwdLock({ cwd, jobId: 'zombie', backend: 'hub', mode: 'hub', startedAt: 'start-z' });

  let probes = 0;
  // Track the re-acquired holder so we can release it after the test.
  let reacquiredHolder;
  await assert.rejects(
    () => acquireCwdLockWithSelfHeal({
      cwd, jobId: 'mine', backend: 'hub', mode: 'hub', startedAt: 'start-m',
      async isHolderStale() {
        probes += 1;
        // "Stale" every single time: the probe says the holder is dead, the
        // wrapper evicts it, but the zombie immediately re-takes the slot with
        // a new startedAt.  The eviction's jobId+startedAt guard sees the
        // mismatch and refuses to delete the new holder, so the second
        // acquireCwdLock attempt still collides.  Without the single-retry
        // cap this would spin forever.
        holder.release();
        reacquiredHolder = acquireCwdLock({
          cwd, jobId: 'zombie', backend: 'hub', mode: 'hub', startedAt: 'start-z-revived',
        });
        return true;
      },
    }),
    isCwdLockError,
  );
  assert.equal(probes, 1, 'a second attempt must not probe again');
  assert.equal(holderOf(cwd).jobId, 'zombie');
  reacquiredHolder.release();
});

test('allowConcurrent bypasses the self-heal entirely (no probe, no lock)', async () => {
  const cwd = tempCwd('heal-concurrent');
  const holder = acquireCwdLock({ cwd, jobId: 'busy', backend: 'hub', mode: 'hub', startedAt: 'start-b' });

  let probed = false;
  const result = await acquireCwdLockWithSelfHeal({
    cwd,
    jobId: 'readonly',
    backend: 'hub',
    mode: 'hub',
    startedAt: 'start-r',
    allowConcurrent: true,
    async isHolderStale() { probed = true; return true; },
  });
  assert.equal(result.holder, null);
  assert.equal(probed, false, 'a concurrent dispatch does not even ask');
  assert.equal(holderOf(cwd).jobId, 'busy', 'and it never disturbs the real holder');

  result.release();
  holder.release();
});

// ---------- stub hub + MCP server (scenario 3) ----------

/**
 * A stub hub on loopback, enough for src/server.mjs's dispatch path.
 *
 * `plan` hands out the job view for each successive POST /jobs; anything beyond
 * the plan settles as `done`. `failGet` makes GET /jobs/:id DESTROY the socket,
 * which is how a hub that is gone mid-wait is simulated: server.mjs sees a
 * network failure, not a status code.
 *
 * A GET for a job the stub still reports as `running` honours `?wait=` by
 * actually waiting, so the client's long-poll loop behaves like it would against
 * the real hub instead of hot-spinning.
 */
function makeStubHub() {
  const state = {
    spawns: [], jobs: new Map(), plan: [], gets: [], cancels: [], lists: 0,
    failGet: new Set(), nextId: 0,
  };

  const json = (res, status, body) => {
    const payload = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
    res.end(payload);
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname.replace(/^\/_dsh\/dsh-crew/, '');
    const readBody = async () => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      return raw === '' ? {} : JSON.parse(raw);
    };

    if (path === '/ping') return json(res, 200, { ok: true, service: 'dsh-crew-hub' });
    if (path === '/providers') return json(res, 200, { ok: true, providers: [], bindings: null });

    if (path === '/jobs' && req.method === 'GET') {
      state.lists += 1;
      return json(res, 200, { ok: true, jobs: [...state.jobs.values()] });
    }
    if (path === '/jobs' && req.method === 'POST') {
      const body = await readBody();
      state.spawns.push(body);
      const view = state.plan.length > 0
        ? state.plan.shift()
        : { id: `hub-auto-${(state.nextId += 1)}`, status: 'done', result: 'stub done', tokens: { input: 1, output: 1, reasoning: 0 } };
      state.jobs.set(view.id, view);
      return json(res, 200, { ok: true, job: view });
    }

    const jobMatch = path.match(/^\/jobs\/([^/]+)$/);
    if (jobMatch && req.method === 'GET') {
      const id = decodeURIComponent(jobMatch[1]);
      const wait = Number(url.searchParams.get('wait') ?? '0');
      state.gets.push({ id, wait });
      if (state.failGet.has(id)) {
        // A dead hub: the connection is cut before anything is written.
        res.destroy();
        return undefined;
      }
      const job = state.jobs.get(id);
      if (job === undefined) return json(res, 404, { ok: false, error: 'no such job' });
      if (job.status === 'running' && Number.isFinite(wait) && wait > 0) {
        await sleep(Math.min(wait, 5) * 1000);
      }
      return json(res, 200, { ok: true, job });
    }

    const cancelMatch = path.match(/^\/jobs\/([^/]+)\/cancel$/);
    if (cancelMatch && req.method === 'POST') {
      await readBody();
      const id = decodeURIComponent(cancelMatch[1]);
      state.cancels.push(id);
      const job = state.jobs.get(id);
      const cancelled = { ...(job ?? { id }), status: 'cancelled', error: 'cancelled by request' };
      state.jobs.set(id, cancelled);
      return json(res, 200, { ok: true, job: cancelled });
    }

    if (path === '/sessions' && req.method === 'GET') return json(res, 200, { ok: true, sessions: [] });

    return json(res, 404, { ok: false, error: `stub hub: no route for ${req.method} ${path}` });
  });

  return {
    server,
    state,
    async listen() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();
      this.url = `http://127.0.0.1:${port}`;
      return this.url;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** Spawn the REAL src/server.mjs over stdio, pointed at one stub hub. */
async function startServer(hubUrl) {
  const child = spawn(process.execPath, [join(ROOT, 'src', 'server.mjs')], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOME: ISOLATED_HOME,
      USERPROFILE: ISOLATED_HOME,
      // The explicit hub wins over any config/discovery file.
      DSHPLUGIN_CREW_HUB: hubUrl,
      // An inherited ceiling would make workspace-write dispatches illegal.
      DSH_CREW_MAX_PERMISSION: '',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const pending = new Map();
  let buf = '';
  let nextId = 1;
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString();
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      if (message.id !== undefined && pending.has(message.id)) {
        const waiter = pending.get(message.id);
        pending.delete(message.id);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      }
    }
  });
  child.stderr.on('data', () => {});

  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 30_000);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  await request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'cwd-lock-selfheal-test', version: '0.0.0' },
  });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  const callTool = async (name, args) => {
    const res = await request('tools/call', { name, arguments: args });
    const raw = res.result?.content?.[0]?.text ?? '';
    let payload;
    try { payload = JSON.parse(raw); } catch { payload = raw; }
    return { res, payload, text: raw, isError: res.result?.isError === true };
  };

  return {
    child,
    request,
    callTool,
    async stop() {
      child.kill();
      await new Promise((resolve) => child.once('exit', resolve));
    },
  };
}

// ---------- 3. end-to-end: the leak paths through the real MCP server ----------

test('a hub job that settled while the local lock was still held is evicted on the next dispatch', async () => {
  // The leak: a hub job settles without this process ever hearing about it, so
  // the advisory lock is never released. Before self-heal that cwd was refused
  // forever, and the only way out was a manual dsh_worker_status/cancel.
  const workspace = tempCwd('e2e-settled');
  const stub = makeStubHub();
  // Spawn 1 stays `running` past the caller's (1 s) deadline, which is exactly
  // the case where server.mjs KEEPS the lock. Spawn 2 is the healed dispatch.
  stub.state.plan.push({
    id: 'hub-lock-1', status: 'running', sessionId: 'session-lock-1', tier: 'flash', task: 'predecessor',
    tokens: { input: 1, output: 0, reasoning: 0 },
  });
  stub.state.plan.push({
    id: 'hub-done-2', status: 'done', result: 'second dispatch ok', tokens: { input: 2, output: 3, reasoning: 0 },
  });
  const hubUrl = await stub.listen();
  const mcp = await startServer(hubUrl);
  try {
    await mcp.callTool('dsh_worker_config', { mode: 'hub' });

    // 1. The predecessor exceeds its deadline and stays running on the hub, so
    //    this session keeps its cwd lock (that is correct: the job is live).
    const first = await mcp.callTool('dsh_swarm_worker', {
      task: 'predecessor that outlives the call',
      cwd: workspace,
      timeout_seconds: 1,
      wait: true,
    });
    assert.equal(first.isError, false, first.text);
    assert.equal(first.payload.id, 'hub-lock-1');
    assert.equal(first.payload.status, 'running', first.text);
    assert.equal(stub.state.spawns.length, 1);

    // 2. The lock is really held, under the hub job id, and a second writer is
    //    refused — the guardrail still works while the holder is alive.
    const status = await mcp.callTool('dsh_worker_status', {});
    const locks = (Array.isArray(status.payload) ? status.payload : []).filter((e) => e?.kind === 'cwd-lock');
    assert.equal(locks.length, 1, `expected one cwd lock, got ${JSON.stringify(status.payload)}`);
    assert.equal(locks[0].holder.jobId, 'hub-lock-1');
    assert.equal(locks[0].holder.mode, 'hub');

    const refused = await mcp.callTool('dsh_swarm_worker', { task: 'too early', cwd: workspace, wait: true });
    assert.equal(refused.payload.rejected_by, 'cwd-lock', `a live holder must still be honoured: ${refused.text}`);
    assert.equal(refused.payload.holder?.jobId, 'hub-lock-1');
    assert.equal(stub.state.spawns.length, 1, 'the refused dispatch spawned nothing');

    // 3. The hub settles the predecessor unobserved by this process.
    stub.state.jobs.get('hub-lock-1').status = 'failed';
    stub.state.jobs.get('hub-lock-1').stopReason = 'stalled';
    const probesBefore = stub.state.gets.filter((g) => g.id === 'hub-lock-1' && g.wait === 0).length;

    // 4. The next same-cwd writer must get through: the probe finds the job
    //    settled, the stale entry is evicted, and the acquire is retried.
    const healed = await mcp.callTool('dsh_swarm_worker', { task: 'same cwd, after settle', cwd: workspace, wait: true });
    assert.equal(healed.payload.rejected_by, undefined, `the stale lock must not refuse this dispatch: ${healed.text}`);
    assert.equal(healed.isError, false, healed.text);
    assert.equal(healed.payload.id, 'hub-done-2');
    assert.equal(healed.payload.status, 'done');
    assert.equal(stub.state.spawns.length, 2, 'the healed dispatch really reached the hub');

    const probesAfter = stub.state.gets.filter((g) => g.id === 'hub-lock-1' && g.wait === 0).length;
    assert.equal(probesAfter, probesBefore + 1, 'exactly one staleness probe, and it is what unblocked the dispatch');
  } finally {
    await mcp.stop();
    await stub.close();
  }
});

test('a hub.get network failure does not leave the cwd locked forever', async () => {
  // The leak: runOnce spawns a job, then the hub dies mid-wait. Without the
  // release in its `finally`, the lock would outlive the call with no job behind
  // it and that cwd would be refused until someone noticed.
  const workspace = tempCwd('e2e-network');
  const stub = makeStubHub();
  stub.state.plan.push({
    id: 'hub-net-1', status: 'running', sessionId: 'session-net-1', tier: 'flash', task: 'vanishing job',
    tokens: { input: 0, output: 0, reasoning: 0 },
  });
  stub.state.plan.push({
    id: 'hub-net-2', status: 'done', result: 'after the disconnect', tokens: { input: 1, output: 1, reasoning: 0 },
  });
  // Every read of the first job fails at the transport layer, for the whole test.
  stub.state.failGet.add('hub-net-1');
  const hubUrl = await stub.listen();
  const mcp = await startServer(hubUrl);
  try {
    await mcp.callTool('dsh_worker_config', { mode: 'hub' });

    // 1. The dispatch fails: the hub accepted the spawn, then the connection for
    //    the wait was cut. (A thrown tool error is what an MCP caller sees.)
    const broken = await mcp.callTool('dsh_swarm_worker', { task: 'wait on a dead hub', cwd: workspace, timeout_seconds: 1, wait: true });
    assert.equal(broken.isError, true, `expected the transport failure to surface, got ${broken.text}`);
    assert.equal(stub.state.spawns.length, 1);
    // The failure was a READ failure: the spawn itself had answered.
    assert.ok(
      stub.state.gets.some((g) => g.id === 'hub-net-1'),
      'the wait really was attempted against the job the hub handed back',
    );

    // 2. The lock must be gone even though the job it named still cannot be
    //    probed (its GET keeps failing): the release path, not a lucky probe, is
    //    what frees the cwd. If the lock had leaked, the next acquire would have
    //    probed hub-net-1, that probe would have failed, and the dispatch would
    //    have been refused with rejected_by: 'cwd-lock'.
    const probesAfterFailure = stub.state.gets.filter((g) => g.id === 'hub-net-1').length;
    const next = await mcp.callTool('dsh_swarm_worker', { task: 'same cwd after the disconnect', cwd: workspace, wait: true });
    assert.equal(next.payload.rejected_by, undefined, `a freed cwd must accept the next dispatch: ${next.text}`);
    assert.equal(next.isError, false, next.text);
    assert.equal(next.payload.id, 'hub-net-2');
    assert.equal(next.payload.status, 'done');
    assert.equal(stub.state.spawns.length, 2, 'the follow-up really reached the hub');

    const probesAfterNext = stub.state.gets.filter((g) => g.id === 'hub-net-1').length;
    assert.equal(
      probesAfterNext,
      probesAfterFailure,
      'the leaked job was never probed again, so its lock was already gone — not self-healed by accident',
    );

    // 3. And the cwd is not pinned afterwards either: the settled follow-up
    //    released its own lock, so a third dispatch is admitted.
    const third = await mcp.callTool('dsh_swarm_worker', { task: 'third dispatch', cwd: workspace, wait: true });
    assert.equal(third.payload.rejected_by, undefined, `the cwd must stay usable: ${third.text}`);
    assert.equal(third.payload.status, 'done');
    assert.equal(stub.state.spawns.length, 3);

    const finalStatus = await mcp.callTool('dsh_worker_status', {});
    const remaining = (Array.isArray(finalStatus.payload) ? finalStatus.payload : [])
      .filter((e) => e?.kind === 'cwd-lock');
    assert.deepEqual(remaining, [], 'no lock is left behind after the dispatches settle');
  } finally {
    await mcp.stop();
    await stub.close();
  }
});

test('dsh_worker_status preserves hub cwd-locks when the hub is unreachable', async () => {
  // Regression for server.mjs:854 — when hubAvailable() returned false,
  // `remote` fell back to `[]` instead of `null`, entering `if (remote !== null)`
  // and wiping every live hub cwd-lock while the hub was temporarily down.
  const workspace = tempCwd('e2e-hub-down-status');
  const stub = makeStubHub();
  stub.state.plan.push({
    id: 'hub-down-1', status: 'running', sessionId: 'session-down-1', tier: 'flash', task: 'still running on hub',
    tokens: { input: 1, output: 0, reasoning: 0 },
  });
  const hubUrl = await stub.listen();
  const mcp = await startServer(hubUrl);
  let closed = false;
  try {
    await mcp.callTool('dsh_worker_config', { mode: 'hub' });

    // 1. Spawn a job that remains running past timeout_seconds so the MCP server keeps its cwd-lock.
    const first = await mcp.callTool('dsh_swarm_worker', {
      task: 'long running writer',
      cwd: workspace,
      timeout_seconds: 1,
      wait: true,
    });
    assert.equal(first.isError, false, first.text);
    assert.equal(first.payload.id, 'hub-down-1');
    assert.equal(first.payload.status, 'running', first.text);

    // 2. Take the hub offline. Call dsh_worker_status twice:
    //    - first call invalidates any positive probe cache via hub.list() ECONNREFUSED;
    //    - second call hits the `hubUp === false` branch directly.
    await stub.close();
    closed = true;

    for (const round of ['first', 'second']) {
      const status = await mcp.callTool('dsh_worker_status', {});
      assert.equal(status.isError, false, `${round} status call failed: ${status.text}`);
      const locks = (Array.isArray(status.payload) ? status.payload : []).filter((e) => e?.kind === 'cwd-lock');
      assert.equal(locks.length, 1, `${round} status call must preserve hub cwd-lock while hub is down, got ${JSON.stringify(status.payload)}`);
      assert.equal(locks[0].holder.jobId, 'hub-down-1');
      assert.equal(locks[0].holder.mode, 'hub');
    }
  } finally {
    await mcp.stop();
    if (!closed) await stub.close();
  }
});
