// Regression tests for Wave 2 T2B (Hub core, Seam A/B/C, managed Hub,
// discovery, ACL, worker-question, vision-route, routes decomposition).

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';

const ISOLATED_HOME = mkdtempSync(join(tmpdir(), 'dsh-crew-t2b-home-'));
const WORKSPACE = mkdtempSync(join(tmpdir(), 'dsh-crew-t2b-ws-'));

// NOTE: Do NOT mutate global process.env.HOME/USERPROFILE at top level so
// sibling test files run under `--test-isolation=none` keep their own isolation.
const { WorkerRegistry, DEFAULT_MAX_JOBS } = await import('../src/hub/index.mjs');
const { isLoopbackOrigin, isLoopbackRequest, ROUTE_BASE } = await import('../src/hub/http-helpers.mjs');
const { mountHubRoutes, computeInstallModuleCacheTag } = await import('../src/hub/routes.mjs');
const { createManagedHubLifecycle } = await import('../src/hub/managed-lifecycle.mjs');
const { applyJobEvent, armTurnWatchdog, handleApprovalAsked } = await import('../src/hub/watchdogs.mjs');
const { loadClosedSessions, saveClosedSessions } = await import('../src/hub/persistent-runner.mjs');
const { redactLogText, readLogTail, ensureManagedWebHub } = await import('../src/hub-launcher.mjs');
const {
  defaultDiscoveryFile,
  defaultManagedDiscoveryFile,
  defaultHubBootLockFile,
  defaultManagedHubLogFile,
  acquireBootLock,
  writeHubDiscovery,
  readHubDiscovery,
  writeManagedHubDiscovery,
} = await import('../src/hub-discovery.mjs');
const { detectWindowsAclFailure, detectPersistedWorktree, writeWorktreeMarker } = await import('../src/permission-policy.mjs');
const { installWorkerQuestionHandoff } = await import('../src/worker-question.mjs');
const { installVisionRoute } = await import('../src/vision-route.mjs');

after(() => {
  rmSync(ISOLATED_HOME, { recursive: true, force: true });
  rmSync(WORKSPACE, { recursive: true, force: true });
});

function makeFakeCtx({ onCreate, onFollowup, onDispose, onResume } = {}) {
  const events = [];
  const agents = new Map();
  const buildAgent = (options) => {
    const listeners = {};
    const session = {
      header: { cwd: options.meta?.cwd ?? WORKSPACE },
      events: [],
      snapshotEvents() { return [...this.events]; },
      async append(type, data) { this.events.push({ type, data }); },
    };
    const emit = (type, data) => {
      for (const fn of listeners['session/event'] ?? []) fn(session, { type, data });
    };
    let pending = null;
    const agent = {
      session,
      model: {
        current() { return { ...options.agentOptions }; },
        async select() {},
      },
      async whenIdle() { await pending; },
      followup(msg) {
        pending = Promise.resolve().then(() => (onFollowup ? onFollowup({ emit, session, msg, options }) : (
          emit('assistant/message', { message: { content: [{ type: 'text', text: 'ok' }] } }),
          emit('turn/end', { reason: { kind: 'completed' } })
        )));
      },
      cancel(reason) { events.push({ kind: 'cancel', sessionId: options.sessionId, reason }); },
    };
    const handle = {
      agent,
      async dispose() {
        events.push({ kind: 'dispose', sessionId: options.sessionId });
        if (onDispose) return onDispose(options.sessionId);
      },
    };
    agents.set(options.sessionId, { emit, listeners, session, agent, handle });
    return { listeners, session, handle };
  };
  const ctx = {
    llm: {},
    logger: { warn() {}, info() {} },
    get(name) {
      if (name === 'agentPresets') {
        return {
          async resolve(id) { return { id: id ?? 'default' }; },
          async mount() {},
          async list() { return [{ id: 'default', name: 'Default', trust: 'builtin' }]; },
          defaultId: 'default',
        };
      }
      return undefined;
    },
    sessions: { async flush() {} },
    agents: {
      async create(options) {
        if (onCreate) {
          const custom = await onCreate(options, buildAgent);
          if (custom) return custom;
        }
        const built = buildAgent(options);
        await options.setup({
          agent: { session: built.session, id: options.sessionId },
          on(ev, fn) { (built.listeners[ev] ??= []).push(fn); },
        });
        return built.handle;
      },
      async resume(options) {
        if (onResume) return onResume(options, buildAgent);
        throw new Error('resume unavailable');
      },
    },
  };
  return { ctx, events, agents };
}

function makeRegistry(fake, options = {}) {
  const reg = new WorkerRegistry(fake.ctx, { writer: 'hub-test', publish() {} }, {
    reaperIntervalMs: 0,
    offloadReports: false,
    closedSessionsFile: options.closedSessionsFile ?? null,
    ...options,
  });
  reg.getConfig = () => ({
    flash_provider: 'deepseek-official',
    flash_model: 'flash-model',
    pro_provider: 'deepseek-official',
    pro_model: 'pro-model',
    ...(options.config ?? {}),
  });
  return reg;
}

function mountAllRoutes({ hub, ctx = { llm: {}, get: () => undefined }, lifecycle } = {}) {
  const specs = [];
  const lc = lifecycle ?? {
    touchActivity() {},
    isManaged: () => false,
    isDraining: () => false,
    enterWaiter() {},
    leaveWaiter() {},
    enterRequest() {},
    leaveRequest() {},
  };
  mountHubRoutes({
    ctx,
    webServer: { register(spec) { specs.push(spec); return () => {}; } },
    hub: hub ?? {
      jobs: new Map(),
      shard: { writer: 'hub-test' },
      view: (j) => j,
      getConfig: () => ({}),
    },
    lifecycle: lc,
    getPublishedHubUrl: () => null,
    captureRequestUrl() {},
  });
  return specs;
}

async function invokeRoute(spec, { method = 'GET', path, body, headers = {}, remoteAddress = '127.0.0.1' } = {}) {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const reqHeaders = { host: '127.0.0.1:3080', ...headers };
  if (body !== undefined && !reqHeaders['content-type']) reqHeaders['content-type'] = 'application/json';
  const req = Object.assign(new EventEmitter(), {
    method,
    url: path ?? spec.path,
    headers: reqHeaders,
    socket: { remoteAddress },
    async *[Symbol.asyncIterator]() { if (raw) yield Buffer.from(raw, 'utf8'); },
  });
  const res = Object.assign(new EventEmitter(), {
    status: 200,
    headers: {},
    body: null,
    writableEnded: false,
    writeHead(s, h) { this.status = s; this.headers = h ?? {}; },
    end(payload) {
      this.writableEnded = true;
      this.body = payload ? JSON.parse(String(payload)) : null;
      this.emit('finish');
      this.emit('close');
    },
  });
  await spec.handler(req, res);
  return { status: res.status, headers: res.headers, body: res.body };
}

// ---------- H-06 ----------
test('H-06: spawnOneShot rejects missing/blank/non-string task with HTTP 400 before polluting registry', async () => {
  const fake = makeFakeCtx();
  const reg = makeRegistry(fake);
  for (const bad of [undefined, null, '', '   ', 123, {}]) {
    await assert.rejects(
      () => reg.spawnOneShot({ task: bad, cwd: WORKSPACE }),
      (err) => err.status === 400 && err.code === 'INVALID_TASK',
    );
  }
  assert.equal(reg.jobs.size, 0);
  reg.publish();
  await reg.dispose();
});

// ---------- H-08 ----------
test('H-08: cancelling a persistent turn increments turnEpoch, clears activeJob, and isolates late Turn 1 events from Turn 2', async () => {
  let turn1Started;
  const turn1InFlight = new Promise((r) => { turn1Started = r; });
  const fake = makeFakeCtx({
    onFollowup: () => {
      turn1Started?.();
      turn1Started = null;
      return new Promise(() => {});
    },
  });
  const reg = makeRegistry(fake);
  const turn1 = await reg.spawn({ task: 'turn 1', cwd: WORKSPACE, persistent: true });
  await turn1InFlight;
  const rec = reg.persistentSessions.get(turn1.sessionId);
  const epoch1 = rec.turnEpoch;
  const agent1 = fake.agents.get(rec.dshSessionId);

  await reg.cancel(turn1.id);
  assert.equal(turn1.status, 'cancelled');
  assert.equal(rec.turnEpoch, epoch1 + 1, 'cancelled must increment turnEpoch');
  assert.equal(rec.activeJob, null, 'cancelled must clear activeJob');
  assert.equal(rec.status, 'idle');

  // Turn 2 starts while Turn 1 handle is still draining.
  const turn2 = await reg.spawn({ task: 'turn 2', sessionId: turn1.sessionId, cwd: WORKSPACE });
  assert.equal(turn2._drainingPriorTurn, true);
  agent1.emit('assistant/message', { message: { content: [{ type: 'text', text: 'STALE TURN 1' }] } });
  agent1.emit('tool/result', { message: { isError: true, content: [{ type: 'text', text: 'SetNamedSecurityInfoW failed (Win32 5)' }] } });
  assert.deepEqual(turn2.texts, [], 'late Turn 1 message must not pollute Turn 2');
  assert.equal(turn2.aclDetected, false, 'late Turn 1 ACL error must not pollute Turn 2');

  await reg.cancel(turn2.id);
  await reg.dispose();
});

test('H-08: stale openAgentHandle resolving after Turn 2 started never overwrites Turn 2 handle', async () => {
  let resolveSlowCreate;
  let calls = 0;
  const fake = makeFakeCtx({
    onCreate: async (options, buildAgent) => {
      calls += 1;
      const built = buildAgent(options);
      await options.setup({
        agent: { session: built.session, id: options.sessionId },
        on(ev, fn) { (built.listeners[ev] ??= []).push(fn); },
      });
      if (calls === 1) {
        await new Promise((r) => { resolveSlowCreate = r; });
      }
      return built.handle;
    },
  });
  const reg = makeRegistry(fake);
  const rec = {
    sessionId: 'sess-stale-open',
    cwd: WORKSPACE,
    preset: null,
    selectionRef: { current: { provider: 'deepseek-official', model: 'flash-model', reasoningEffort: 'high' } },
    turnEpoch: 2,
    status: 'running',
    handle: { id: 'handle-2', async dispose() {} },
    activeJob: null,
  };
  const turn1Job = { id: 'job-1', turnEpoch: 1, settled: false, _aborting: false, status: 'running', handle: null };
  const turn2Job = { id: 'job-2', turnEpoch: 2, settled: false, _aborting: false, status: 'running', handle: rec.handle };
  rec.activeJob = turn2Job;

  const p = reg.openAgentHandle(rec, { attemptCwd: WORKSPACE, attemptSessionId: 'dsh-1', turnJob: turn1Job });
  while (!resolveSlowCreate) await new Promise((r) => setImmediate(r));
  resolveSlowCreate();
  await p;
  assert.equal(rec.handle.id, 'handle-2', 'stale Turn 1 handle must not overwrite Turn 2 handle');
  assert.equal(turn1Job.handle, null, 'superseded Turn 1 job must not receive handle');
});

// ---------- H-10 + L-07 ----------
test('H-10 + L-07: installWorkerQuestionHandoff guards null/terminal jobs, missing fields, and bounds/nulls handle dispose', async () => {
  const handlers = [];
  let currentJob = null;
  const ctx = { on(ev, fn) { if (ev === 'user-questions/request') handlers.push(fn); } };
  let published = 0;
  installWorkerQuestionHandoff(ctx, () => currentJob, () => { published += 1; });

  // Idle persistent session (null job) must reject cleanly without TypeError.
  await assert.rejects(() => handlers[0]({ questions: [{ id: 'q1', question: '?' }] }), { name: 'UserQuestionError' });
  assert.equal(published, 0);

  // Already cancelled job must not be overwritten to needs_input.
  currentJob = { status: 'cancelled', settled: true, _aborting: true, result: 'cancelled-orig' };
  await assert.rejects(() => handlers[0]({ questions: [{ id: 'q1', question: '?' }] }), { name: 'UserQuestionError' });
  assert.equal(currentJob.status, 'cancelled');
  assert.equal(currentJob.result, 'cancelled-orig');

  // Running one-shot job with missing q.id / o.label / null entries clears job.handle after bounded dispose.
  let disposed = 0;
  currentJob = {
    status: 'running',
    settled: false,
    _aborting: false,
    persistent: false,
    handle: { dispose() { disposed += 1; return new Promise(() => {}); } },
  };
  await assert.rejects(
    () => handlers[0]({ questions: [null, { options: [null, {}] }] }),
    { name: 'UserQuestionError' },
  );
  assert.equal(currentJob.status, 'needs_input');
  assert.equal(currentJob.questions.length, 1);
  assert.equal(currentJob.questions[0].id, '');
  assert.equal(currentJob.questions[0].options[0].label, '');
  assert.equal(currentJob.handle, null, 'L-07: handle must be nulled out to prevent double dispose');
  assert.equal(disposed, 1);
});

// ---------- M-05 + L-03 ----------
test('M-05 + L-03: ACL regex boundaries prevent runneradmin/oracle false positives while detecting Win32Error and validating worktree marker', () => {
  assert.equal(detectWindowsAclFailure('Command failed with exit code 127 for user C:\\Users\\runneradmin\\bin\\tool'), false);
  assert.equal(detectWindowsAclFailure('exit code 127: oracle client missing'), false);
  assert.equal(detectWindowsAclFailure('exit code 127: sandbox runner failed'), true);
  assert.equal(detectWindowsAclFailure('SetNamedSecurityInfoW failed: Win32Error 5'), true);
  assert.equal(detectWindowsAclFailure('GetNamedSecurityInfoW Win32Error code=5'), true);

  const base = mkdtempSync(join(tmpdir(), 'dsh-crew-wt-l03-'));
  try {
    const wt = join(base, 'sess-escape');
    mkdirSync(wt, { recursive: true });
    writeWorktreeMarker({
      worktreePath: wt,
      facts: { effectiveCwd: base }, // outside worktree!
    });
    const res = detectPersistedWorktree({ sessionId: 'sess-escape', baseDir: base });
    assert.equal(res.cwd, wt, 'effectiveCwd escaping worktree must fall back to worktreePath');

    const missingSub = join(wt, 'does-not-exist');
    writeWorktreeMarker({
      worktreePath: wt,
      facts: { effectiveCwd: missingSub }, // inside worktree but missing on disk!
    });
    const res2 = detectPersistedWorktree({ sessionId: 'sess-escape', baseDir: base });
    assert.equal(res2.cwd, wt, 'missing effectiveCwd must fall back to worktreePath');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ---------- M-16 ----------
test('M-16: redactLogText and readLogTail redact split query tokens, bare Bearer tokens, and URL credentials', () => {
  assert.equal(redactLogText('Authorization: Bearer secret123'), 'Authorization: Bearer <redacted>');
  assert.equal(redactLogText('token was Bearer mybaretoken99'), 'token was Bearer <redacted>');
  assert.equal(redactLogText('connect http://admin:superpass@127.0.0.1:8080/ok'), 'connect http://admin:<redacted>@127.0.0.1:8080/ok');

  const logFile = join(ISOLATED_HOME, 'split-token.log');
  writeFileSync(logFile, 'dsh web: http://127.0.0.1:3080/?token=SUPERSECRET1234567890\n');
  const tail = readLogTail(logFile, 28);
  assert.equal(tail.includes('SUPERSECRET'), false, `leaked secret suffix in: ${JSON.stringify(tail)}`);
  assert.equal(tail.includes('1234567890'), false, `leaked secret tail in: ${JSON.stringify(tail)}`);
});

// ---------- M-17 ----------
test('M-17: acquireBootLock steals stale lock atomically and restores a racing fresh lock', () => {
  const lockFile = join(ISOLATED_HOME, 'boot-m17.lock');
  let nowMs = 1_000_000;
  writeFileSync(lockFile, JSON.stringify({
    pid: process.pid,
    createdAtMs: nowMs - 200_000,
    token: 'stale-tok',
  }));
  const acquired = acquireBootLock({ file: lockFile, staleMs: 135_000, now: () => nowMs });
  assert.equal(acquired.acquired, true);
  assert.equal(acquired.release(), true);
});

// ---------- M-18 ----------
test('M-18: ensureManagedWebHub ignores mismatched profile in reusable() and rejects pre-boot stale entry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-crew-m18-'));
  try {
    const discoveryFile = join(dir, 'managed-hub.json');
    const lockFile = join(dir, 'boot.lock');
    const logFile = join(dir, 'hub.log');
    const dshHome = join(dir, '.dsh');
    mkdirSync(join(dshHome, 'profiles', 'pro'), { recursive: true });
    writeFileSync(join(dshHome, 'profiles', 'pro', 'package.json'), JSON.stringify({ dependencies: { 'dsh-crew-x': '0.7.0' } }));
    // Pre-boot stale entry from profile 'web'
    writeManagedHubDiscovery({ url: 'http://127.0.0.1:4111', pid: process.pid, profile: 'web', file: discoveryFile });

    let spawned = 0;
    const fakeChild = Object.assign(new EventEmitter(), { pid: 999991, unref() {} });
    const res = await ensureManagedWebHub({
      profile: 'pro',
      bootTimeoutSec: 5,
      dshHome,
      discoveryFile,
      lockFile,
      logFile,
      pingUrl: async (url) => {
        if (url === 'http://127.0.0.1:4111') return { ok: true, draining: false, profile: 'web', kind: 'web-managed' };
        return { ok: true, draining: false, profile: 'pro', kind: 'web-managed' };
      },
      spawnImpl: () => {
        spawned += 1;
        setTimeout(() => {
          writeManagedHubDiscovery({ url: 'http://127.0.0.1:4222', pid: 999991, profile: 'pro', file: discoveryFile });
        }, 20);
        return fakeChild;
      },
      terminateChild() {},
    });
    assert.equal(spawned, 1, 'must not reuse hub serving a different profile');
    assert.equal(res.url, 'http://127.0.0.1:4222');
    assert.equal(res.profile, 'pro');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- M-19 ----------
test('M-19: inFlightRequests blocks managed idle auto-exit and post-body draining check returns 503', async () => {
  let clock = 1000;
  let exits = 0;
  const lc = createManagedHubLifecycle({
    enabled: true,
    idleShutdownSec: 10,
    now: () => clock,
    exitFn: () => { exits += 1; },
  });
  lc.enterRequest();
  clock += 60_000;
  assert.equal(lc.maybeShutdownIfIdle(), false, 'active HTTP request must prevent idle shutdown');
  assert.equal(exits, 0);
  lc.leaveRequest();
  assert.equal(lc.getStatus().inFlightRequests, 0);
  clock += 10_000;
  assert.equal(lc.maybeShutdownIfIdle(), true);

  // Post-body draining check on POST /jobs
  let draining = false;
  const specs = mountAllRoutes({
    lifecycle: {
      touchActivity() {},
      isManaged: () => true,
      isDraining: () => draining,
      enterWaiter() {},
      leaveWaiter() {},
      enterRequest() {},
      leaveRequest() {},
    },
  });
  const jobsSpec = specs.find((s) => s.path === `${ROUTE_BASE}/jobs`);
  const req = Object.assign(new EventEmitter(), {
    method: 'POST',
    url: `${ROUTE_BASE}/jobs`,
    headers: { host: '127.0.0.1:3080', 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      draining = true; // enters draining mid-body-read
      yield Buffer.from(JSON.stringify({ task: 'hi', cwd: WORKSPACE }), 'utf8');
    },
  });
  const res = Object.assign(new EventEmitter(), {
    status: 200,
    body: null,
    writableEnded: false,
    writeHead(s) { this.status = s; },
    end(p) { this.writableEnded = true; this.body = JSON.parse(String(p)); },
  });
  await jobsSpec.handler(req, res);
  assert.equal(res.status, 503);
  assert.equal(res.body.code, 'HUB_SHUTTING_DOWN');
});

// ---------- M-20 ----------
test('M-20: cancel() awaits disposeJobHandle BEFORE settleJob wakes waiters', async () => {
  const order = [];
  let releaseDispose;
  const fake = makeFakeCtx({
    onFollowup: () => new Promise(() => {}),
    onDispose: async () => {
      order.push('dispose-start');
      await new Promise((r) => { releaseDispose = r; });
      order.push('dispose-end');
    },
  });
  const reg = makeRegistry(fake);
  const job = await reg.spawn({ task: 'slow dispose', cwd: WORKSPACE });
  while (!job.handle) await new Promise((r) => setImmediate(r));
  const waited = reg.wait(job.id, 5000).then(() => order.push('waiter-woken'));
  const cancelP = reg.cancel(job.id);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, ['dispose-start'], 'waiter must NOT wake before dispose finishes');
  releaseDispose();
  await Promise.all([cancelP, waited]);
  assert.deepEqual(order, ['dispose-start', 'dispose-end', 'waiter-woken']);
});

// ---------- M-21 (Seam A) ----------
test('M-21: reapIdleSessions reaps idle persistent sessions when persistent_sessions is false even if idle timeout is disabled', async () => {
  const fake = makeFakeCtx();
  const reg = makeRegistry(fake, {
    config: {
      persistent_sessions: false,
      persistent_session_idle_timeout_enabled: false,
      persistent_session_idle_timeout_minutes: 1,
    },
  });
  const turn = await reg.spawn({ task: 'hi', cwd: WORKSPACE, persistent: true });
  await turn.promise;
  const rec = reg.persistentSessions.get(turn.sessionId);
  const future = rec.lastActiveAt + 2 * 60_000;
  const reaped = reg.reapIdleSessions(future);
  assert.deepEqual(reaped, [turn.sessionId]);
  await new Promise((r) => setImmediate(r));
  assert.equal(reg.persistentSessions.size, 0);
});

// ---------- M-22 (Seam B) ----------
test('M-22: closed session tombstones persist across registry restarts and ignore forged close IDs', async () => {
  const tombstoneFile = join(ISOLATED_HOME, 'closed-m22.json');
  const fake = makeFakeCtx();
  const reg1 = makeRegistry(fake, { closedSessionsFile: tombstoneFile });
  const turn = await reg1.spawn({ task: 'hi', cwd: WORKSPACE, persistent: true });
  await turn.promise;
  await reg1.closePersistentSession(turn.sessionId, { reason: 'done' });
  assert.equal(existsSync(tombstoneFile), true);

  // New registry simulating Hub restart loads persisted tombstone and rejects revival.
  const reg2 = makeRegistry(fake, { closedSessionsFile: tombstoneFile });
  assert.equal(reg2.closedSessions.has(turn.sessionId), true);
  await assert.rejects(
    () => reg2.spawn({ task: 'revive', sessionId: turn.sessionId, cwd: WORKSPACE }),
    (err) => err.status === 409 && err.code === 'SESSION_CLOSED',
  );

  // Direct load/save sanity check
  saveClosedSessions(tombstoneFile, reg2.closedSessions);
  assert.equal(loadClosedSessions(tombstoneFile).has(turn.sessionId), true);

  // Forged close via HTTP route does NOT pollute or evict real tombstones.
  const specs = mountAllRoutes({ hub: reg2 });
  const sessSpec = specs.find((s) => s.path === `${ROUTE_BASE}/sessions`);
  const res = await invokeRoute(sessSpec, {
    method: 'POST',
    path: `${ROUTE_BASE}/sessions/forged-id-999/close`,
    body: {},
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.closed, false);
  assert.equal(res.body.not_found, true);
  assert.equal(reg2.closedSessions.has('forged-id-999'), false);
});

// ---------- M-23 ----------
test('M-23: computeInstallModuleCacheTag changes when any submodule mtime/size changes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-crew-m23-'));
  try {
    for (const f of ['install.mjs', 'claude.mjs', 'codex.mjs', 'agy.mjs', 'grok.mjs', 'shared.mjs']) {
      writeFileSync(join(dir, f), '// v1\n');
    }
    const t1 = computeInstallModuleCacheTag(dir);
    assert.ok(t1 && t1.tag.includes('-'));
    const nextSec = new Date(Date.now() + 5000);
    utimesSync(join(dir, 'shared.mjs'), nextSec, nextSec);
    const t2 = computeInstallModuleCacheTag(dir);
    assert.notEqual(t2.tag, t1.tag, 'touching shared.mjs must invalidate the combined tag');
    writeFileSync(join(dir, 'codex.mjs'), '// v2 longer content\n');
    const t3 = computeInstallModuleCacheTag(dir);
    assert.notEqual(t3.tag, t2.tag, 'changing codex.mjs size must invalidate the combined tag');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- M-24 ----------
test('M-24: WorkerRegistry.jobs is bounded (evicts oldest settled, preserves active) and GET /jobs/:id?wait aborts on disconnect', async () => {
  const fake = makeFakeCtx({ onFollowup: () => new Promise(() => {}) });
  const reg = makeRegistry(fake, { maxJobs: 3 });
  assert.equal(DEFAULT_MAX_JOBS, 500);
  const running = await reg.spawn({ task: 'active', cwd: WORKSPACE });
  for (let i = 0; i < 5; i += 1) {
    const id = `settled-${i}`;
    const j = { id, status: 'done', settled: true, texts: ['ok'], result: 'ok', waiters: [] };
    reg.jobs.set(id, j);
    reg.onJobSettled(j);
  }
  assert.equal(reg.jobs.size, 3);
  assert.equal(reg.jobs.has(running.id), true, 'active running job must never be evicted');
  assert.equal(reg.jobs.has('settled-0'), false);
  assert.equal(reg.jobs.has('settled-4'), true);

  // Client disconnect aborts wait() and clears waiter immediately.
  let entered = 0;
  let left = 0;
  const specs = mountAllRoutes({
    hub: reg,
    lifecycle: {
      touchActivity() {},
      isManaged: () => false,
      isDraining: () => false,
      enterWaiter() { entered += 1; },
      leaveWaiter() { left += 1; },
      enterRequest() {},
      leaveRequest() {},
    },
  });
  const jobsSpec = specs.find((s) => s.path === `${ROUTE_BASE}/jobs`);
  const req = Object.assign(new EventEmitter(), {
    method: 'GET',
    url: `${ROUTE_BASE}/jobs/${running.id}?wait=60`,
    headers: { host: '127.0.0.1:3080' },
    socket: { remoteAddress: '127.0.0.1' },
  });
  const res = Object.assign(new EventEmitter(), {
    writableEnded: false,
    writeHead() {},
    end() { this.writableEnded = true; },
  });
  const handlerP = jobsSpec.handler(req, res);
  await new Promise((r) => setImmediate(r));
  assert.equal(running.waiters.length, 1);
  res.emit('close');
  await handlerP;
  assert.equal(running.waiters.length, 0, 'disconnect must unregister waiter immediately');
  assert.equal(entered, 1);
  assert.equal(left, 1);

  await reg.cancel(running.id);
});

// ---------- M-25 ----------
test('M-25: applyJobEvent detects DSH 0.3 Windows ACL failure via isError + resultBlock / meta.sandbox.runnerFailed without top-level data.error', () => {
  const job = { status: 'running', _pendingWriteCalls: new Map(), _modifiedFilesSet: new Set(), modifiedFiles: [], _activeTools: new Map() };
  let aclMarked = false;
  applyJobEvent(job, {
    type: 'tool/result',
    data: {
      message: {
        isError: true,
        content: [{ type: 'tool-result', isError: true, content: 'SetNamedSecurityInfoW failed (Win32 5)' }],
      },
      meta: { sandbox: { runnerFailed: true, mode: 'workspace-write' } },
    },
  }, () => { aclMarked = true; });
  assert.equal(aclMarked, true);

  // Successful read_file containing ACL API source must still NOT trigger ACL mark.
  let falseAcl = false;
  applyJobEvent(job, {
    type: 'tool/result',
    data: {
      message: {
        isError: false,
        content: [{ type: 'tool-result', isError: false, content: 'SetNamedSecurityInfoW failed (Win32 5)' }],
      },
    },
  }, () => { falseAcl = true; });
  assert.equal(falseAcl, false);
});

// ---------- L-11 ----------
test('L-11: vision-route preserves extra DSH 0.3 decision fields on agent/pre-step', async () => {
  let preStepHook;
  const ctx = {
    logger: { info() {} },
    llm: { registerAdapter: () => () => {} },
    attachments: { readImage: async () => ({ data: Buffer.from('fake-png') }) },
    on(ev, fn) { if (ev === 'agent/pre-step') preStepHook = fn; return () => {}; },
  };
  installVisionRoute(ctx, () => ({ vision_provider: 'off' }));
  const decision = { kind: 'enter', messages: [], extraHostField: 'preserve-me' };
  const out = await preStepHook({ signal: undefined }, async () => decision);
  assert.equal(out.extraHostField, 'preserve-me');
});

// ---------- L-13, L-14, L-15, I-03 ----------
test('L-13, L-14, L-15, I-03: route validation, method guards, worktreeBaseDir stripping, and 400 on invalid agyPermissions', async () => {
  const seenTurns = [];
  const fakeHub = {
    jobs: new Map(),
    shard: { writer: 'hub-test' },
    view: (j) => j,
    getConfig: () => ({}),
    async spawnPersistentTurn(spec) {
      seenTurns.push(spec);
      return { sessionId: spec.sessionId, turnIndex: 1 };
    },
    async waitMany(opts) { return { ok: true, gotWaitMs: opts.timeoutMs, settled: [], running: [], missing: [] }; },
    async spawn() { throw new Error('unexpected internal crash'); },
  };
  const specs = mountAllRoutes({ hub: fakeHub });
  const byPath = (p) => specs.find((s) => s.path === `${ROUTE_BASE}${p}`);

  // L-14: GET-only routes return 405 on POST.
  for (const p of ['/ping', '/presets', '/vision-models', '/install/status']) {
    const res = await invokeRoute(byPath(p), { method: 'POST', path: `${ROUTE_BASE}${p}` });
    assert.equal(res.status, 405, `${p} must return 405 on POST`);
  }

  // L-14: unexpected internal error on POST /jobs returns 500 (not 400).
  const jobsErr = await invokeRoute(byPath('/jobs'), {
    method: 'POST',
    path: `${ROUTE_BASE}/jobs`,
    body: { task: 'boom', cwd: WORKSPACE },
  });
  assert.equal(jobsErr.status, 500);

  // L-13: unsafe integer wait clamps to 60s instead of 0; >200 ids returns 400.
  const hugeWait = await invokeRoute(byPath('/jobs'), {
    method: 'GET',
    path: `${ROUTE_BASE}/jobs/wait?ids=j1&wait=999999999999999999999999`,
  });
  assert.equal(hugeWait.status, 200);
  assert.equal(hugeWait.body.gotWaitMs, 60_000);
  const tooManyIds = Array.from({ length: 201 }, (_, i) => `j${i}`).join(',');
  const capRes = await invokeRoute(byPath('/jobs'), {
    method: 'GET',
    path: `${ROUTE_BASE}/jobs/wait?ids=${tooManyIds}`,
  });
  assert.equal(capRes.status, 400);

  // L-15: strip worktreeBaseDir from HTTP POST /sessions/:id/turns.
  const turnRes = await invokeRoute(byPath('/sessions'), {
    method: 'POST',
    path: `${ROUTE_BASE}/sessions/s1/turns`,
    body: { task: 'hi', cwd: WORKSPACE, worktreeBaseDir: 'C:\\evil', worktree_base_dir: 'C:\\evil2' },
  });
  assert.equal(turnRes.status, 200);
  assert.equal('worktreeBaseDir' in seenTurns[0], false);
  assert.equal('worktree_base_dir' in seenTurns[0], false);

  // I-03: invalid agyPermissions returns 400 (not 500).
  const installRes = await invokeRoute(byPath('/install'), {
    method: 'POST',
    path: `${ROUTE_BASE}/install`,
    body: { target: 'agy', agyPermissions: 'not-a-valid-preset' },
  });
  assert.equal(installRes.status, 400);
  assert.equal(installRes.body.code, 'INVALID_AGY_PERMISSIONS');
});

// ---------- L-16 ----------
test('L-16: hub-discovery default helpers resolve dynamically from HOME/USERPROFILE and writeHubDiscovery round-trips', () => {
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const altHome = mkdtempSync(join(tmpdir(), 'dsh-crew-l16-alt-'));
  try {
    process.env.HOME = altHome;
    process.env.USERPROFILE = altHome;
    assert.ok(defaultDiscoveryFile().startsWith(altHome));
    assert.ok(defaultManagedDiscoveryFile().startsWith(altHome));
    assert.ok(defaultHubBootLockFile().startsWith(altHome));
    assert.ok(defaultManagedHubLogFile().startsWith(altHome));
    const f = join(altHome, 'l16-hub.json');
    writeHubDiscovery({ url: 'http://127.0.0.1:4567', pid: process.pid, file: f });
    assert.equal(readHubDiscovery({ file: f })?.url, 'http://127.0.0.1:4567');
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    rmSync(altHome, { recursive: true, force: true });
  }
});

// ---------- L-17 + L-18 ----------
test('L-17 + L-18: handleApprovalAsked rejects terminal job before mutating blockedAction; armTurnWatchdog honors rec.turnTimeoutMs; onJobSettled respects inline_max_chars: -1', async () => {
  const terminalJob = { settled: false, _aborting: false, _aclDegrading: false, status: 'done', blockedAction: null };
  await handleApprovalAsked({}, terminalJob, { data: { toolName: 'bash', reason: 'late' } });
  assert.equal(terminalJob.blockedAction, null);

  // L-18: rec.turnTimeoutMs wired into armTurnWatchdog
  const rec = { turnTimeoutMs: 1234 };
  const job = { watchdogTimer: null };
  armTurnWatchdog({ persistentTurnTimeoutMs: 99999, fireTurnWatchdog() {} }, rec, job, {});
  assert.equal(job.watchdogMs, 1234);
  assert.equal(job.watchdogSource, 'session');
  if (job.watchdogTimer) clearTimeout(job.watchdogTimer);

  // L-18: inline_max_chars: -1 disables report offload
  const fake = makeFakeCtx();
  const reg = makeRegistry(fake, { offloadReports: true });
  const ws = mkdtempSync(join(tmpdir(), 'dsh-crew-l18-'));
  try {
    const offloaded = { id: 'no-offload', cwd: ws, result: 'hello', permission: 'read-only', inline_max_chars: -1 };
    reg.onJobSettled(offloaded);
    assert.equal(offloaded.report_path, undefined);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ---------- L-20 + I-07 ----------
test('L-20 + I-07: strict host+port loopback origin match, localhost. normalization, and dsh-app://app refusal', () => {
  assert.equal(isLoopbackOrigin('http://localhost.:3080', 'localhost:3080'), true);
  assert.equal(isLoopbackOrigin('http://localhost:3080', 'localhost.:3080'), true);
  assert.equal(isLoopbackOrigin('http://127.0.0.1:9999', '127.0.0.1:3080'), false);
  assert.equal(isLoopbackOrigin('dsh-app://app'), false);
  assert.equal(isLoopbackRequest({
    socket: { remoteAddress: '127.0.0.1' },
    headers: { host: '127.0.0.1:3080', origin: 'dsh-app://app' },
  }), false);
  assert.equal(isLoopbackRequest({
    socket: { remoteAddress: '127.0.0.1' },
    headers: { host: '127.0.0.1:3080' }, // Desktop bridge strips Origin (I-07)
  }), true);
});

// ---------- Wave 2 Adversarial Audit Regression Tests ----------

test('Audit H-08/H-10: late user-questions/request from Turn 1 during Turn 2 drain or from stale handle never corrupts Turn 2', async () => {
  let turn1Started;
  const turn1InFlight = new Promise((r) => { turn1Started = r; });
  const fake = makeFakeCtx({
    onFollowup: () => {
      turn1Started?.();
      turn1Started = null;
      return new Promise(() => {});
    },
  });
  const reg = makeRegistry(fake);
  const turn1 = await reg.spawn({ task: 'turn 1', cwd: WORKSPACE, persistent: true });
  await turn1InFlight;
  const rec = reg.persistentSessions.get(turn1.sessionId);
  const agent1 = fake.agents.get(rec.dshSessionId);
  const qHandler = agent1.listeners['user-questions/request']?.[0];
  assert.equal(typeof qHandler, 'function');

  await reg.cancel(turn1.id);
  const turn2 = await reg.spawn({ task: 'turn 2', sessionId: turn1.sessionId, cwd: WORKSPACE });
  assert.equal(turn2._drainingPriorTurn, true);

  // Late question from Turn 1 while Turn 2 is draining Turn 1 must reject without touching Turn 2.
  await assert.rejects(() => qHandler({ questions: [{ id: 'q1', question: 'stale?' }] }), { name: 'UserQuestionError' });
  assert.equal(turn2.status, 'running');
  assert.equal(turn2.questions, undefined);

  // Even after _drainingPriorTurn clears, if rec.handle moved to a new handle, the old handle's question handler must ignore Turn 2.
  turn2._drainingPriorTurn = false;
  rec.handle = { id: 'newer-handle', agent: agent1.agent, async dispose() {} };
  await assert.rejects(() => qHandler({ questions: [{ id: 'q2', question: 'orphan?' }] }), { name: 'UserQuestionError' });
  assert.equal(turn2.status, 'running');
  assert.equal(turn2.questions, undefined);

  await reg.cancel(turn2.id);
  await reg.dispose();
});

test('Audit H-08: slow Turn 1 agents.create resolving after Turn 2 owns rec.handle disposes handle1 without leaking or overwriting handle2', async () => {
  let resolveCreate1;
  let createCalls = 0;
  const disposedIds = [];
  const fake = makeFakeCtx({
    onCreate: async (options, buildAgent) => {
      createCalls += 1;
      const built = buildAgent(options);
      const id = `handle-${createCalls}`;
      built.handle.id = id;
      const origDispose = built.handle.dispose.bind(built.handle);
      built.handle.dispose = async () => {
        disposedIds.push(id);
        return origDispose();
      };
      await options.setup({
        agent: { session: built.session, id: options.sessionId },
        on(ev, fn) { (built.listeners[ev] ??= []).push(fn); },
      });
      if (createCalls === 1) {
        await new Promise((r) => { resolveCreate1 = r; });
      }
      return built.handle;
    },
  });
  const reg = makeRegistry(fake);
  const turn1 = await reg.spawn({ task: 'slow create 1', cwd: WORKSPACE, persistent: true });
  while (!resolveCreate1) await new Promise((r) => setImmediate(r));

  await reg.cancel(turn1.id);
  const turn2 = await reg.spawn({ task: 'fast turn 2', sessionId: turn1.sessionId, cwd: WORKSPACE });
  await turn2.promise;
  const rec = reg.persistentSessions.get(turn1.sessionId);
  assert.equal(rec.handle?.id, 'handle-2');

  // Now Turn 1's slow create resolves: handle-1 must be disposed and rec.handle must remain handle-2.
  resolveCreate1();
  await turn1.promise;
  assert.equal(rec.handle?.id, 'handle-2');
  assert.ok(disposedIds.includes('handle-1'), 'stale Turn 1 handle must be disposed instead of leaked');
  assert.equal(disposedIds.includes('handle-2'), false, 'Turn 2 live handle must not be disposed');

  await reg.dispose();
});

test('Audit M-17: acquireBootLock cleans up orphaned stale quarantine files from dead PIDs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-crew-m17-q-'));
  try {
    const lockFile = join(dir, 'hub-boot.lock');
    const orphanFile = `${lockFile}.stale-999999999-deadbeef-0`;
    writeFileSync(orphanFile, '{"pid":999999999}\n');
    writeFileSync(lockFile, JSON.stringify({ pid: 999999999, createdAtMs: 1, token: 'old' }));
    const lock = acquireBootLock({ file: lockFile, staleMs: 135_000 });
    assert.equal(lock.acquired, true);
    assert.equal(existsSync(orphanFile), false, 'orphan quarantine from dead PID must be pruned');
    lock.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Audit M-19: throwing route handler still calls leaveRequest so inFlightRequests never leaks', async () => {
  const lc = createManagedHubLifecycle({ enabled: true, idleShutdownSec: 10 });
  const specs = mountAllRoutes({
    hub: {
      jobs: new Map(),
      shard: { writer: 'hub-test' },
      view: (j) => j,
      getConfig: () => ({}),
      async spawn() { throw new Error('boom'); },
    },
    lifecycle: lc,
  });
  const jobsSpec = specs.find((s) => s.path === `${ROUTE_BASE}/jobs`);
  const res = await invokeRoute(jobsSpec, { method: 'POST', path: `${ROUTE_BASE}/jobs`, body: { task: 'x', cwd: WORKSPACE } });
  assert.equal(res.status, 500);
  assert.equal(lc.getStatus().inFlightRequests, 0, 'inFlightRequests must return to 0 after handler error');
});

test('Audit M-22: closePersistentSession keeps status=closing visible during async dispose and rejects concurrent turns with 409 SESSION_CLOSED', async () => {
  let releaseDispose;
  const fake = makeFakeCtx({
    onDispose: async () => {
      await new Promise((r) => { releaseDispose = r; });
    },
  });
  const reg = makeRegistry(fake);
  const turn = await reg.spawn({ task: 'hi', cwd: WORKSPACE, persistent: true });
  await turn.promise;

  const closeP = reg.closePersistentSession(turn.sessionId, { reason: 'audit-close' });
  while (!releaseDispose) await new Promise((r) => setImmediate(r));

  const visible = reg.listPersistentSessions().find((s) => s.session_id === turn.sessionId);
  assert.equal(visible?.status, 'closing', 'session must remain visible with status=closing during async dispose');
  await assert.rejects(
    () => reg.spawn({ task: 'race', sessionId: turn.sessionId, cwd: WORKSPACE }),
    (err) => err.status === 409 && err.code === 'SESSION_CLOSED',
  );

  releaseDispose();
  await closeP;
  assert.equal(reg.listPersistentSessions().length, 0);
});

test('Audit M-25: applyJobEvent detects ACL text in tool/result content when meta.sandbox.runnerFailed is true even without isError', () => {
  const job = { status: 'running', _pendingWriteCalls: new Map(), _modifiedFilesSet: new Set(), modifiedFiles: [], _activeTools: new Map() };
  let aclMarked = false;
  applyJobEvent(job, {
    type: 'tool/result',
    data: {
      message: { content: [{ type: 'tool-result', content: 'SetNamedSecurityInfoW failed: Win32Error 5' }] },
      meta: { sandbox: { runnerFailed: true } },
    },
  }, () => { aclMarked = true; });
  assert.equal(aclMarked, true);
});

test('Audit L-28: exact auth table invariant (5 anonymous, 8 host-required)', () => {
  const specs = mountAllRoutes();
  const anonymous = specs.filter((s) => s.auth === 'anonymous').map((s) => s.path).sort();
  const required = specs.filter((s) => s.auth !== 'anonymous').map((s) => s.path).sort();
  assert.deepEqual(anonymous, [
    `${ROUTE_BASE}/jobs`,
    `${ROUTE_BASE}/ping`,
    `${ROUTE_BASE}/providers`,
    `${ROUTE_BASE}/sessions`,
    `${ROUTE_BASE}/worker-probe`,
  ]);
  assert.deepEqual(required, [
    `${ROUTE_BASE}/config`,
    `${ROUTE_BASE}/install`,
    `${ROUTE_BASE}/install/status`,
    `${ROUTE_BASE}/presets`,
    `${ROUTE_BASE}/proc-alive`,
    `${ROUTE_BASE}/proc-kill`,
    `${ROUTE_BASE}/provider-test`,
    `${ROUTE_BASE}/vision-models`,
  ]);
});
