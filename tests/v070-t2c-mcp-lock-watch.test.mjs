// Wave 2 T2C targeted regression tests covering:
// C-01, H-01..05, M-01..04, M-06..08, M-10..14, M-26, L-01..02, L-04..06, L-08..10, L-19.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ISOLATED_HOME = mkdtempSync(join(tmpdir(), 'dsh-crew-t2c-home-'));
const TMP_BASE = mkdtempSync(join(tmpdir(), 'dsh-crew-t2c-tmp-'));
const ORIG_HOME = process.env.HOME;
const ORIG_USERPROFILE = process.env.USERPROFILE;
const ORIG_MAX_PERM = process.env.DSH_CREW_MAX_PERMISSION;
process.env.HOME = ISOLATED_HOME;
process.env.USERPROFILE = ISOLATED_HOME;

const {
  acquireCwdLock,
  getCwdLocks,
  normalizeCwd,
  releaseCwdLockByJobId,
  updateCwdLockHolder,
} = await import('../src/cwd-lock.mjs');
const { createHubRouter, MAX_ROUTE_ENTRIES } = await import('../src/mcp/hub-router.mjs');
const { createSwarmDispatcher, finalizeWorkerResult } = await import('../src/mcp/swarm-dispatch.mjs');
const {
  buildWatchCommand,
  isValidHubJobId,
  sanitizeInlineMaxChars,
  validateReportDir,
} = await import('../src/mcp/dispatch-helpers.mjs');
const { createHubClient, resolveHubCandidates } = await import('../src/hub-client.mjs');
const { createShardWriter, readMergedStatus, writeShardAtomically } = await import('../src/status-shard.mjs');
const { resolveProfile } = await import('../src/worker-profiles.mjs');
const { parseWorkerSummary } = await import('../src/summary-parser.mjs');
const { buildReportIndex, ensureGitignoreHasReports, offloadWorkerResult } = await import('../src/result-offload.mjs');
const { formatCompactLine, runWatch, MAX_UNREACHABLE_STREAK } = await import('../scripts/dsh-watch.mjs');

const openServers = new Set();

after(async () => {
  for (const s of [...openServers]) {
    s.closeAllConnections?.();
    await new Promise((r) => s.close(() => r()));
  }
  if (ORIG_HOME === undefined) delete process.env.HOME; else process.env.HOME = ORIG_HOME;
  if (ORIG_USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = ORIG_USERPROFILE;
  if (ORIG_MAX_PERM === undefined) delete process.env.DSH_CREW_MAX_PERMISSION; else process.env.DSH_CREW_MAX_PERMISSION = ORIG_MAX_PERM;
  rmSync(ISOLATED_HOME, { recursive: true, force: true });
  rmSync(TMP_BASE, { recursive: true, force: true });
});

function makeDir(name) {
  return mkdtempSync(join(TMP_BASE, `${name}-`));
}

function holderOf(cwd) {
  const key = normalizeCwd(cwd);
  return getCwdLocks().find((e) => e.cwd === key)?.holder ?? null;
}

function writeGlobalConfig(cfg) {
  const dir = join(ISOLATED_HOME, '.config', 'dsh-crew');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg, null, 2), 'utf8');
}

// Under `node --test --test-isolation=none`, later-imported test files overwrite
// process.env.HOME/USERPROFILE at module load before any test() runs. Re-assert
// ISOLATED_HOME dynamically around tests that read/write ~/.config/dsh-crew.
async function withIsolatedHome(fn) {
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  process.env.HOME = ISOLATED_HOME;
  process.env.USERPROFILE = ISOLATED_HOME;
  try {
    return await fn();
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
  }
}

async function startServer(handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  openServers.add(server);
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

function sendJson(res, status, body) {
  const raw = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw) });
  res.end(raw);
}

// ---------- C-01 ----------

test('C-01: updateCwdLockHolder rejects non-owner and blind overwrite; concurrent read-only Hub register preserves writer lock', () => {
  const cwd = makeDir('c01');
  const writerLock = acquireCwdLock({ cwd, jobId: null, backend: 'hub', mode: 'hub', startedAt: 't1' });
  try {
    assert.equal(updateCwdLockHolder({ cwd, jobId: 'hub-writer-1', expectedHolder: writerLock.holder }), true);
    assert.equal(holderOf(cwd)?.jobId, 'hub-writer-1');

    // Blind overwrite (no expectedHolder) must not clobber non-null jobId.
    assert.equal(updateCwdLockHolder({ cwd, jobId: 'hub-evil-2' }), false);
    assert.equal(holderOf(cwd)?.jobId, 'hub-writer-1');

    // Non-owner expectedHolder must not overwrite writer lock.
    const fakeHolder = { jobId: null, backend: 'hub', mode: 'hub', startedAt: 't2', cwd: normalizeCwd(cwd) };
    assert.equal(updateCwdLockHolder({ cwd, jobId: 'hub-evil-3', expectedHolder: fakeHolder }), false);
    assert.equal(holderOf(cwd)?.jobId, 'hub-writer-1');

    // registerHubJob on a concurrent read-only item must leave writer lock untouched.
    const router = createHubRouter({ getConfig: () => ({}) });
    const readerItem = {
      workDir: cwd,
      allowConcurrent: true,
      lock: { holder: null, release() {} },
      origin: { chain: [], depth: 1 },
      perm: { permission: 'read-only', effective_sandbox_mode: 'read-only' },
      effectivePreset: 'default',
    };
    router.registerHubJob(readerItem, { id: 'hub-reader-2', status: 'running' }, { url: 'http://127.0.0.1:3080', kind: 'desktop' });
    assert.equal(holderOf(cwd)?.jobId, 'hub-writer-1');

    // Settling reader must NOT delete writer lock.
    assert.equal(releaseCwdLockByJobId('hub-reader-2'), false);
    assert.equal(holderOf(cwd)?.jobId, 'hub-writer-1');
  } finally {
    writerLock.release();
  }
  assert.equal(holderOf(cwd), null);
});

// ---------- H-01 & L-19 ----------

test('H-01 & L-19: isValidHubJobId blocks traversal; hub-client encodes IDs and sanitizes NaN wait; hub-router guards malformed .job', async () => {
  assert.equal(isValidHubJobId('hub-123_abc.1'), true);
  for (const bad of ['hub-1/../sessions/s1/close#', 'hub-1?wait=600#', 'hub-a\\b', 'hub-a..b', 'cli-1', '']) {
    assert.equal(isValidHubJobId(bad), false, `should reject ${bad}`);
  }

  const seen = [];
  const { url } = await startServer((req, res) => {
    seen.push({ method: req.method, rawUrl: req.url });
    if (req.url === '/_dsh/dsh-crew/ping') return sendJson(res, 200, { ok: true, service: 'dsh-crew-hub' });
    if (req.url.startsWith('/_dsh/dsh-crew/jobs/')) return sendJson(res, 200, { ok: true }); // intentionally omits .job
    return sendJson(res, 404, { ok: false, error: 'not found' });
  });

  const client = createHubClient({ env: { DSHPLUGIN_CREW_HUB: url } }).forBase(url);
  await client.get('hub-1/../x?wait=600#', Number.NaN);
  await client.cancel('hub-1/../../sessions/s1/close#');
  assert.equal(seen[0].rawUrl, '/_dsh/dsh-crew/jobs/hub-1%2F..%2Fx%3Fwait%3D600%23?wait=0');
  assert.equal(seen[1].rawUrl, '/_dsh/dsh-crew/jobs/hub-1%2F..%2F..%2Fsessions%2Fs1%2Fclose%23/cancel');

  // Malformed response (missing .job) must return clean errorPayload, not TypeError.
  const router = createHubRouter({
    getConfig: () => ({ hub_target: 'auto', hub_auto_start: false, hub_profile: 'web', hub_boot_timeout_sec: 5, hub_idle_shutdown_sec: 60 }),
  });
  router.recordJobRoute('hub-malformed', { url, kind: 'desktop' });
  const r1 = await router.getHubJobResult('hub-malformed');
  assert.equal(r1.errorPayload?.code, 'MALFORMED_HUB_RESPONSE');
  const r2 = await router.cancelHubJob('hub-malformed');
  assert.equal(r2.errorPayload?.code, 'MALFORMED_HUB_RESPONSE');
});

// ---------- H-02 (MCP probe no cold start), L-06 (invalid max perm), L-10 (isError) ----------

test('H-02, H-01, M-04, L-06, L-10: real MCP server enforces probe(false), job_id validation, report_dir bounds, and safe invalid max permission', async () => {
  const isoHome = mkdtempSync(join(TMP_BASE, 'mcp-home-'));
  const cfgDir = join(isoHome, '.config', 'dsh-crew');
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({
    mode: 'hub',
    hub_target: 'web',
    hub_auto_start: true,
    hub_url: 'http://127.0.0.1:1',
    flash_provider: 'deepseek-official',
    flash_model: 'deepseek-v4.1-flash',
    pro_provider: 'deepseek-official',
    pro_model: 'deepseek-v4.1-pro',
    custom_tiers: [{ id: 'vip', provider: 'vip-prov', model: 'vip-model', preset: 'default' }],
  }), 'utf8');

  // Place a fake `dsh` binary that creates a marker file if cold-started.
  const fakeBin = join(isoHome, 'bin');
  mkdirSync(fakeBin, { recursive: true });
  const marker = join(isoHome, 'cold-start-called');
  writeFileSync(join(fakeBin, process.platform === 'win32' ? 'dsh.cmd' : 'dsh'), `@echo off\r\necho spawned > "${marker}"\r\n`, 'utf8');

  const child = spawn(process.execPath, [join(ROOT, 'src', 'server.mjs')], {
    env: {
      ...process.env,
      HOME: isoHome,
      USERPROFILE: isoHome,
      PATH: `${fakeBin}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}`,
      DSH_CREW_MAX_PERMISSION: 'not-a-real-permission',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let nextId = 1;
  const pending = new Map();
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  const call = (method, params) => new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const callTool = async (name, args) => {
    const res = await call('tools/call', { name, arguments: args });
    return { isError: res.result?.isError === true, payload: JSON.parse(res.result.content[0].text) };
  };

  try {
    await call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't2c', version: '1.0' } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

    // H-02: dsh_worker_probe must NOT trigger managed Hub cold start.
    const probe = await callTool('dsh_worker_probe', {});
    assert.equal(probe.payload.status, 'hub_unavailable');
    assert.equal(existsSync(marker), false, 'dsh_worker_probe must never cold-start a managed Hub');

    // L-06: invalid DSH_CREW_MAX_PERMISSION must NOT crash dsh_worker_config({}).
    const cfg = await callTool('dsh_worker_config', {});
    assert.equal(cfg.isError, false);
    assert.equal(cfg.payload.max_permission, null);
    assert.match(cfg.payload.max_permission_warning, /not-a-real-permission/);

    // M-03: dsh_worker_config must block binding explicit_opt_in custom tier model onto flash/pro.
    const hijack = await callTool('dsh_worker_config', { flash_provider: 'vip-prov', flash_model: 'vip-model' });
    assert.equal(hijack.isError, true);
    assert.equal(hijack.payload.code, 'MODEL_NOT_ALLOWED');

    // M-04: report_dir traversal rejected cleanly.
    const badDir = await callTool('dsh_worker_config', { report_dir: '../escape' });
    assert.equal(badDir.isError, true);
    assert.equal(badDir.payload.code, 'INVALID_REPORT_DIR');

    // H-01: job_id traversal blocked at MCP boundary.
    const badRes = await callTool('dsh_worker_result', { job_id: 'hub-1/../../sessions/s1/close#' });
    assert.equal(badRes.isError, true);
    assert.equal(badRes.payload.code, 'INVALID_JOB_ID');
    const badCancel = await callTool('dsh_worker_cancel', { job_id: 'hub-1?wait=600#' });
    assert.equal(badCancel.isError, true);
    assert.equal(badCancel.payload.code, 'INVALID_JOB_ID');

    // L-10: INVALID_TIER in dsh_swarm_worker sets isError: true.
    const badTier = await callTool('dsh_swarm_worker', { task: 'x', tier: 'no-such-tier' });
    assert.equal(badTier.isError, true);
    assert.equal(badTier.payload.code, 'INVALID_TIER');
  } finally {
    child.kill();
    await new Promise((r) => child.once('exit', r));
    rmSync(isoHome, { recursive: true, force: true });
  }
});

// ---------- H-03, M-03, M-06, M-08, L-05 ----------

test('H-03, M-03, M-06, M-08, L-05: CLI ceiling, tasks[] override guard, prototype profile, watch_cmd filtering, inline_max_chars sanitize', async () => {
  await withIsolatedHome(async () => {
    const prevMaxPerm = process.env.DSH_CREW_MAX_PERMISSION;
    writeGlobalConfig({
      default_tier: 'flash',
      default_effort: 'off',
      mode: 'hub',
      default_timeout_seconds: 10,
      tier_policy: 'flash-only',
      flash_provider: 'p1',
      flash_model: 'flash-m',
      pro_provider: 'p2',
      pro_model: 'pro-m',
      custom_tiers: [{ id: 'vip', provider: 'p3', model: 'vip-m', preset: 'default' }],
    });

    const sessionCfg = {
      enabled: true,
      default_tier: 'flash',
      default_effort: 'off',
      mode: 'hub',
      default_timeout_seconds: 10,
      tier_policy: 'flash-only',
      escalate_on_failure: false,
      flash_provider: 'p1',
      flash_model: 'flash-m',
      pro_provider: 'p2',
      pro_model: 'pro-m',
      origin_depth_limit: 3,
      hub_target: 'auto',
      hub_auto_start: false,
      hub_profile: 'web',
      hub_boot_timeout_sec: 5,
      hub_idle_shutdown_sec: 60,
      persistent_sessions: false,
      report_dir: '',
      inline_max_chars: 50000,
      custom_tiers: [{ id: 'vip', provider: 'p3', model: 'vip-m', preset: 'default' }],
    };
    let resolveCalls = 0;
    const router = {
      holderIsStale: async () => false,
      hasSessionRoute: () => false,
      resolveDispatchHub: async () => { resolveCalls += 1; return null; },
    };
    const dispatch = createSwarmDispatcher({
      getSessionConfig: () => sessionCfg,
      syncSessionConfig: () => sessionCfg,
      hubRouter: router,
      sharedKeys: ['tier', 'effort', 'worker', 'cwd', 'timeout_seconds', 'allow_concurrent_cwd', 'permission', 'preset', 'inline_limit', 'inline_max_chars', 'full_reply', 'stall_timeout_sec', 'on_approval', 'max_steps', 'max_output_tokens'],
    });
    const cwd = makeDir('dispatch');

    try {
      // H-03: CLI worker blocked under read-only and workspace-write ceiling.
      for (const cap of ['read-only', 'workspace-write']) {
        process.env.DSH_CREW_MAX_PERMISSION = cap;
        const res = await dispatch({ task: 'run agy', worker: 'agy', cwd, wait: false });
        assert.equal(res.isError, true);
        const payload = JSON.parse(res.content[0].text);
        assert.equal(payload.code, 'PERMISSION_CEILING_EXCEEDED');
      }
      delete process.env.DSH_CREW_MAX_PERMISSION;

      // M-06: prototype keys rejected cleanly in resolveProfile and Phase 0.
      for (const bad of ['toString', 'constructor', '__proto__']) {
        assert.throws(() => resolveProfile(bad), /unknown worker profile/);
        const res = await dispatch({ task: 'x', worker: bad, cwd, wait: false });
        assert.equal(res.isError, true);
        assert.equal(JSON.parse(res.content[0].text).code, 'INVALID_WORKER_PROFILE');
      }

      // M-03: tasks[] provider/model override bypassing flash-only / explicit_opt_in rejected.
      const bypass1 = await dispatch({ tasks: [{ task: 'x', cwd, provider: 'p2', model: 'pro-m' }], wait: false });
      assert.equal(bypass1.isError, true);
      assert.equal(JSON.parse(bypass1.content[0].text).code, 'MODEL_NOT_ALLOWED');

      const bypass2 = await dispatch({ tasks: [{ task: 'x', cwd, provider: 'p3', model: 'vip-m' }], wait: false });
      assert.equal(bypass2.isError, true);
      assert.equal(JSON.parse(bypass2.content[0].text).code, 'MODEL_NOT_ALLOWED');

      // L-05: origin-guard blocks before resolveDispatchHub is ever called.
      sessionCfg.origin_depth_limit = 0;
      const originBlocked = await dispatch({ task: 'x', cwd, wait: false });
      assert.equal(originBlocked.isError, true);
      assert.equal(JSON.parse(originBlocked.content[0].text).code, 'origin-depth-exceeded');
      assert.equal(resolveCalls, 0);

      // M-08: buildWatchCommand omits cli-* IDs and keeps --hub-url for Hub IDs.
      assert.equal(buildWatchCommand('scripts/dsh-watch.mjs', ['cli-1', 'cli-2'], 'http://127.0.0.1:3080'), null);
      const mixedCmd = buildWatchCommand('scripts/dsh-watch.mjs', ['cli-1', 'hub-42'], 'http://127.0.0.1:3080');
      assert.ok(mixedCmd.includes('--job hub-42'));
      assert.ok(!mixedCmd.includes('cli-1'));
      assert.ok(mixedCmd.includes('--hub-url http://127.0.0.1:3080'));

      // L-05: sanitizeInlineMaxChars prevents RangeError on corrupted inline_max_chars.
      assert.equal(sanitizeInlineMaxChars(-5), undefined);
      assert.equal(sanitizeInlineMaxChars(1.5), undefined);
      assert.equal(sanitizeInlineMaxChars(100), 100);
      const out = finalizeWorkerResult(
        { id: 'hub-9', status: 'done', result: 'ok', cwd },
        { sessionConfig: { inline_max_chars: -99, report_dir: '' } },
      );
      assert.equal(out.result, 'ok');

      // Rescue summary when an older Hub reported summary_missing: true alongside
      // report_path + inline result containing a short opening preamble.
      const rescued = finalizeWorkerResult(
        {
          id: 'hub-10',
          status: 'done',
          permission: 'read-only',
          report_path: join(cwd, '.dsh-reports', 'fake.md'),
          summary: null,
          summary_missing: true,
          result: '已完成检查，以下是总结：\n\nVERDICT: PASS\nFINDINGS:\n- none',
          cwd,
        },
        { sessionConfig: { inline_max_chars: 50000, report_dir: '' } },
      );
      assert.equal(rescued.summary_missing, false);
      assert.equal(rescued.summary?.verdict, 'PASS');
      assert.deepEqual(rescued.summary?.findings, []);
    } finally {
      if (prevMaxPerm === undefined) delete process.env.DSH_CREW_MAX_PERMISSION;
      else process.env.DSH_CREW_MAX_PERMISSION = prevMaxPerm;
    }
  });
});

// ---------- H-04, M-12, L-08 ----------

test('H-04, M-12, L-08: dsh-watch keeps structured object summaries, handles pollLegacy IDs & 503 streak, quotes --job', async () => {
  const objSummary = { type: 'read-only', verdict: 'PASS', findings: [], raw: 'VERDICT: PASS\nFINDINGS:\n- none' };
  const line = JSON.parse(formatCompactLine({
    ok: true,
    r: 'settled',
    settled: [{ id: 'hub-obj', st: 'done', sr: 'completed', s: 2, summary: objSummary }],
    run: [],
  }));
  assert.deepEqual(line.settled[0].summary, objSummary);

  // pollLegacy: running[] contains string IDs (not objects), then settles with object summary.
  let gets = 0;
  const legacyRes = await runWatch({
    jobs: ['hub-legacy'],
    pollMs: 5,
    hub: {
      waitJobs: async () => { const e = new Error('not found'); e.status = 404; throw e; },
      get: async () => {
        gets += 1;
        return gets === 1
          ? { id: 'hub-legacy', status: 'running', step: 1 }
          : { id: 'hub-legacy', status: 'done', stopReason: 'completed', step: 3, summary: objSummary };
      },
    },
  });
  assert.equal(legacyRes.ok, true);
  assert.deepEqual(legacyRes.settled[0].summary, objSummary);

  // M-12: persistent 503 in pollLegacy must exhaust MAX_UNREACHABLE_STREAK instead of looping forever.
  let errGets = 0;
  const errRes = await runWatch({
    jobs: ['hub-503'],
    pollMs: 1,
    deadlineMs: 0,
    hub: {
      waitJobs: async () => { const e = new Error('not found'); e.status = 404; throw e; },
      get: async () => { errGets += 1; const e = new Error('unavailable'); e.status = 503; throw e; },
    },
  });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.r, 'unreachable');
  assert.equal(errGets, MAX_UNREACHABLE_STREAK);

  // M-12: next_watch_cmd quotes --job values with shell metacharacters.
  const quoted = await runWatch({
    jobs: ['hub-a"b&c'],
    deadlineMs: 1,
    pollMs: 1,
    hub: { waitJobs: async () => ({ settled: [], running: ['hub-a"b&c'], missing: [] }) },
  });
  assert.ok(quoted.next_watch_cmd.includes('--job "hub-a\\"b&c"'), quoted.next_watch_cmd);
});

// ---------- H-05, M-01, M-11, L-04 ----------

test('H-05, M-01, M-11, L-04: status-shard detaches listeners, never resurrects after dispose, expires bad updatedAt', async () => {
  await withIsolatedHome(async () => {
    const beforeSigint = process.listenerCount('SIGINT');
    const beforeSigterm = process.listenerCount('SIGTERM');
    const beforeExit = process.listenerCount('exit');

    const w = createShardWriter('test-h05', { debounceMs: 50 });
    assert.equal(process.listenerCount('SIGINT'), beforeSigint);
    assert.equal(process.listenerCount('SIGTERM'), beforeSigterm);
    assert.equal(process.listenerCount('exit'), beforeExit + 1);
    w.dispose();
    assert.equal(process.listenerCount('exit'), beforeExit);

    // M-11: dispose() while async flush() is in flight must not resurrect shard file.
    const w2 = createShardWriter('test-m11', { debounceMs: 50 });
    w2.publish([{ id: 'hub-1', status: 'running' }]);
    const flushing = w2.flush();
    w2.dispose();
    await flushing;
    assert.equal(existsSync(w2.file), false, 'shard file must never resurrect after dispose()');
    assert.equal(existsSync(w2.tmpFile), false, 'temp file must be cleaned up after dispose()');

    // L-04: missing / non-finite updatedAt shard is ignored as stale.
    const shardDir = join(ISOLATED_HOME, '.config', 'dsh-crew', 'status.d');
    mkdirSync(shardDir, { recursive: true });
    const badShard = join(shardDir, 'hub-9999999.json');
    writeFileSync(badShard, JSON.stringify({ writer: 'hub-9999999', updatedAt: 'not-a-date', jobs: [{ id: 'ghost-bad', status: 'running' }] }), 'utf8');
    const merged = readMergedStatus();
    assert.equal(merged.some((j) => j.id === 'ghost-bad'), false);
  });
});

// ---------- M-02, M-10 ----------

test('M-02 & M-10: hub-router LRU protects active locks, bounds metadata, prefers live Hub over stale shard, heals dead writer locks', async () => {
  const cwd = makeDir('m02');
  const lock = acquireCwdLock({ cwd, jobId: 'hub-locked', backend: 'hub', mode: 'hub', startedAt: 't0' });
  const router = createHubRouter({ getConfig: () => ({}) });
  try {
    router.recordJobRoute('hub-locked', { url: 'http://127.0.0.1:3080', kind: 'desktop' });
    for (let i = 0; i < MAX_ROUTE_ENTRIES + 20; i += 1) {
      router.recordJobRoute(`hub-fill-${i}`, { url: 'http://127.0.0.1:3081', kind: 'desktop' });
    }
    assert.equal(router.getJobRouteUrl('hub-locked'), 'http://127.0.0.1:3080', 'active locked route must not be evicted');

    // Session route LRU: touching sess-0 keeps it alive across overflow.
    router.recordSessionRoute('sess-0', { url: 'http://127.0.0.1:3080', kind: 'desktop' });
    for (let i = 1; i < MAX_ROUTE_ENTRIES; i += 1) {
      router.recordSessionRoute(`sess-${i}`, { url: 'http://127.0.0.1:3080', kind: 'desktop' });
    }
    assert.ok(router.getSessionRoute('sess-0'));
    router.recordSessionRoute('sess-overflow', { url: 'http://127.0.0.1:3080', kind: 'desktop' });
    assert.ok(router.hasSessionRoute('sess-0'), 'recently-touched session must survive LRU eviction');
    assert.equal(router.hasSessionRoute('sess-1'), false, 'least-recently-used session must be evicted');
  } finally {
    lock.release();
  }

  // M-10: originWriterAlive === false immediately releases lock in listAndReconcileStatus.
  await withIsolatedHome(async () => {
    const deadCwd = makeDir('m10-dead');
    acquireCwdLock({ cwd: deadCwd, jobId: 'hub-dead-writer', backend: 'hub', mode: 'hub', startedAt: 't0' });
    const { url } = await startServer((req, res) => {
      if (req.url === '/_dsh/dsh-crew/ping') return sendJson(res, 200, { ok: true, service: 'dsh-crew-hub' });
      if (req.url === '/_dsh/dsh-crew/jobs') {
        return sendJson(res, 200, {
          ok: true,
          jobs: [{ id: 'hub-dead-writer', status: 'running', origin: 'hub-9999999', originWriterAlive: false, originShardUpdatedAt: new Date().toISOString() }],
        });
      }
      return sendJson(res, 404, { ok: false });
    });
    const m10Router = createHubRouter({
      getConfig: () => ({ hub_target: 'auto', hub_auto_start: false, hub_profile: 'web', hub_boot_timeout_sec: 5, hub_idle_shutdown_sec: 60 }),
    });
    m10Router.recordJobRoute('hub-dead-writer', { url, kind: 'desktop' });
    await m10Router.listAndReconcileStatus();
    assert.equal(holderOf(deadCwd), null, 'dead writer lock must self-heal immediately');
  });
});

// ---------- M-04, M-26, L-01, L-02 ----------

test('M-04, M-26, L-01, L-02: reportDir validation, loopback-only candidates, bold-colon summary, gitignore/fence fixes', () => {
  // M-04
  assert.equal(validateReportDir('').ok, true);
  assert.equal(validateReportDir('reports/sub').ok, true);
  assert.equal(validateReportDir('../outside').ok, false);
  assert.equal(validateReportDir('/abs/path').ok, false);
  assert.equal(validateReportDir('bad\u0000dir').ok, false);
  assert.equal(validateReportDir('C:\\Windows\\Temp').ok, false);

  // M-26
  assert.deepEqual(
    resolveHubCandidates({ env: { DSHPLUGIN_CREW_HUB: 'http://user:pass@evil.example:9999' } }),
    [],
  );
  assert.deepEqual(
    resolveHubCandidates({ env: {}, config: { hub_url: 'http://evil.example:9999' }, discovery: null }),
    ['http://127.0.0.1:3080'],
  );

  // L-01
  const bold = parseWorkerSummary('**VERDICT:** PASS\n**FINDINGS:**\n- none', { permission: 'read-only' });
  assert.equal(bold.summary_missing, false);
  assert.equal(bold.summary.verdict, 'PASS');
  assert.deepEqual(bold.summary.findings, []);

  // L-02: non-git dir and read-only permission do not create .gitignore.
  const nonGit = makeDir('l02-nongit');
  assert.equal(ensureGitignoreHasReports(nonGit).updated, false);
  assert.equal(existsSync(join(nonGit, '.gitignore')), false);

  const gitRo = makeDir('l02-git-ro');
  mkdirSync(join(gitRo, '.git'));
  assert.equal(ensureGitignoreHasReports(gitRo, undefined, { permission: 'read-only' }).updated, false);
  assert.equal(existsSync(join(gitRo, '.gitignore')), false);

  // L-02: symlinked .gitignore is not followed (best-effort skip on Windows if symlink denied).
  const gitSym = makeDir('l02-git-sym');
  mkdirSync(join(gitSym, '.git'));
  const targetFile = join(gitSym, 'outside.txt');
  writeFileSync(targetFile, 'untouched\n', 'utf8');
  let symlinkCreated = false;
  try {
    symlinkSync(targetFile, join(gitSym, '.gitignore'));
    symlinkCreated = true;
  } catch {
    // Windows without Developer Mode may disallow symlinks.
  }
  if (symlinkCreated) {
    assert.equal(ensureGitignoreHasReports(gitSym).updated, false);
    assert.equal(existsSync(targetFile), true);
  }

  // L-02: single-line triple-backtick and 4-backtick fences in buildReportIndex.
  const md = [
    '# Real One',
    '```const a = 1;```',
    '# Real Two',
    '````markdown',
    '```',
    '# Inside Four',
    '```',
    '````',
    '# Real Three',
  ].join('\n');
  const idx = buildReportIndex(md, 'r.md');
  assert.deepEqual(idx.headings.map((h) => h.title), ['Real One', 'Real Two', 'Real Three']);

  // M-04: ENOENT fallback works in offloadWorkerResult.
  const fbRoot = makeDir('m04-fb');
  const ws = makeDir('m04-ws');
  const out = offloadWorkerResult(
    { id: 'hub-enoent', status: 'failed', cwd: ws, result: 'boom' },
    {
      fallbackRoot: fbRoot,
      fsOps: {
        existsSync,
        readFileSync: () => '',
        unlinkSync: () => {},
        mkdirSync(dir, opts) {
          if (dir.startsWith(ws)) { const e = new Error('enoent'); e.code = 'ENOENT'; throw e; }
          return mkdirSync(dir, opts);
        },
        writeFileSync(file, data, opts) {
          if (file.startsWith(ws)) { const e = new Error('enoent'); e.code = 'ENOENT'; throw e; }
          return writeFileSync(file, data, opts);
        },
      },
    },
  );
  assert.ok(out.report_path.startsWith(fbRoot));
});

// ---------- Wave 2 Audit Additional Regression Tests ----------

test('Audit H-02: runWithDrainingRetry with allowAutoStart=false never cold-starts a hub on 503 draining', async () => {
  await withIsolatedHome(async () => {
    const { url } = await startServer((req, res) => {
      if (req.url === '/_dsh/dsh-crew/worker-probe') {
        return sendJson(res, 503, { ok: false, error: 'hub shutting down', code: 'HUB_SHUTTING_DOWN' });
      }
      return sendJson(res, 404, { ok: false });
    });
    const router = createHubRouter({
      getConfig: () => ({
        hub_target: 'web',
        hub_auto_start: true,
        hub_profile: 'web',
        hub_boot_timeout_sec: 1,
        hub_idle_shutdown_sec: 60,
      }),
    });
    // Point env at dead port so resolveTarget(false) finds nothing without trying to cold-start.
    const origEnv = process.env.DSHPLUGIN_CREW_HUB;
    process.env.DSHPLUGIN_CREW_HUB = 'http://127.0.0.1:1';
    try {
      await assert.rejects(
        () => router.runWithDrainingRetry(
          { initialHub: { url, kind: 'web-managed', managed: true }, allowAutoStart: false },
          (client) => client.probe({ provider: 'p', model: 'm' }),
        ),
        (err) => err?.code === 'HUB_SHUTTING_DOWN',
      );
    } finally {
      if (origEnv === undefined) delete process.env.DSHPLUGIN_CREW_HUB;
      else process.env.DSHPLUGIN_CREW_HUB = origEnv;
    }
  });
});

test('Audit H-01, H-03, M-04, M-09, M-26, L-01: extra adversarial inputs', async () => {
  // H-01: encoded slash & dot-dot IDs rejected
  assert.equal(isValidHubJobId('hub-1%2f..'), false);
  assert.equal(isValidHubJobId('hub-..'), false);

  // M-04: extra Windows absolute/drive-relative/UNC report_dir inputs rejected
  for (const bad of ['\\foo', '\\\\server\\share', 'C:rel', 'sub\\..\\escape']) {
    assert.equal(validateReportDir(bad).ok, false, `should reject report_dir=${bad}`);
  }

  // M-26: reject credentials, non-loopback, AND wildcard bind hosts 0.0.0.0 / ::
  for (const badUrl of [
    'http://user:pass@127.0.0.1:3080',
    'http://evil.example:3080',
    'http://0.0.0.0:3080',
    'http://[::]:3080',
  ]) {
    assert.deepEqual(resolveHubCandidates({ env: { DSHPLUGIN_CREW_HUB: badUrl } }), [], `should reject env ${badUrl}`);
    assert.deepEqual(
      resolveHubCandidates({ env: {}, config: { hub_url: badUrl }, discovery: null }),
      ['http://127.0.0.1:3080'],
      `should ignore config.hub_url=${badUrl}`,
    );
  }

  // L-01: heading + bold-colon variants
  const h3 = parseWorkerSummary('### VERDICT: FAIL\n### FINDINGS:\n- [high] a.mjs:1 | bug | fix', { permission: 'read-only' });
  assert.equal(h3.summary_missing, false);
  assert.equal(h3.summary.verdict, 'FAIL');
  assert.equal(h3.summary.findings.length, 1);

  // M-09: Windows normalizeCwd drive root, UNC, and multi-level non-existent paths
  if (process.platform === 'win32') {
    assert.equal(normalizeCwd('C:\\'), 'C:\\');
    assert.equal(
      normalizeCwd('\\\\server\\share\\Sub\\Dir'),
      normalizeCwd('\\\\SERVER\\SHARE\\sub\\DIR'),
    );
    const nonExistA = join(TMP_BASE, 'NonExistLevel1', 'SubDir');
    const nonExistB = join(TMP_BASE, 'nonexistlevel1', 'SUBDIR');
    assert.equal(normalizeCwd(nonExistA), normalizeCwd(nonExistB));

    // M-09 mid-flight directory creation: acquiring before mkdirSync and backfilling /
    // re-acquiring after mixed-case directory creation must map to the SAME lock entry.
    const midFlightDir = join(TMP_BASE, 'MidFlightMixedCase');
    const midLock = acquireCwdLock({ cwd: midFlightDir, jobId: null, backend: 'hub', mode: 'hub', startedAt: 't-mid' });
    try {
      mkdirSync(midFlightDir, { recursive: true });
      assert.equal(
        updateCwdLockHolder({ cwd: midFlightDir, jobId: 'hub-mid-1', expectedHolder: midLock.holder }),
        true,
        'updateCwdLockHolder must match the lock after mixed-case directory is created on disk',
      );
      assert.equal(midLock.holder.jobId, 'hub-mid-1');
      assert.throws(
        () => acquireCwdLock({ cwd: midFlightDir, jobId: 'hub-mid-2', backend: 'hub', mode: 'hub', startedAt: 't-mid-2' }),
        /already held/,
        'second concurrent writer must be refused after mid-flight directory creation',
      );
    } finally {
      midLock.release();
    }
    assert.equal(releaseCwdLockByJobId('hub-mid-1'), false, 'mid-flight lock must be fully released');
  }

  // H-03: batch tasks[] with worker: "agy" and "grok" blocked under read-only & workspace-write
  // both when permission is omitted and when explicitly passed.
  await withIsolatedHome(async () => {
    const prevMaxPerm = process.env.DSH_CREW_MAX_PERMISSION;
    writeGlobalConfig({
      default_tier: 'flash',
      default_effort: 'off',
      mode: 'hub',
      default_timeout_seconds: 10,
      tier_policy: 'auto',
      flash_provider: 'p1',
      flash_model: 'm1',
      pro_provider: 'p2',
      pro_model: 'm2',
    });
    const cfg = {
      enabled: true,
      default_tier: 'flash',
      default_effort: 'off',
      mode: 'hub',
      default_timeout_seconds: 10,
      tier_policy: 'auto',
      escalate_on_failure: false,
      flash_provider: 'p1',
      flash_model: 'm1',
      pro_provider: 'p2',
      pro_model: 'm2',
      origin_depth_limit: 3,
      hub_target: 'auto',
      hub_auto_start: false,
      hub_profile: 'web',
      hub_boot_timeout_sec: 5,
      hub_idle_shutdown_sec: 60,
      persistent_sessions: false,
      report_dir: '',
      inline_max_chars: 50000,
      custom_tiers: [],
    };
    const dispatch = createSwarmDispatcher({
      getSessionConfig: () => cfg,
      syncSessionConfig: () => cfg,
      hubRouter: { holderIsStale: async () => false, hasSessionRoute: () => false, resolveDispatchHub: async () => null },
      sharedKeys: ['tier', 'effort', 'worker', 'cwd', 'timeout_seconds', 'allow_concurrent_cwd', 'permission', 'preset', 'inline_limit', 'inline_max_chars', 'full_reply', 'stall_timeout_sec', 'on_approval', 'max_steps', 'max_output_tokens'],
    });
    const cwd = makeDir('h03-batch');
    try {
      for (const cap of ['read-only', 'workspace-write']) {
        process.env.DSH_CREW_MAX_PERMISSION = cap;
        for (const w of ['agy', 'grok']) {
          const omitRes = await dispatch({ tasks: [{ task: 'x', worker: w, cwd }], wait: false });
          assert.equal(omitRes.isError, true, `${w} under ${cap} (omitted perm) must be refused`);
          assert.equal(JSON.parse(omitRes.content[0].text).code, 'PERMISSION_CEILING_EXCEEDED');

          const explicitRes = await dispatch({ tasks: [{ task: 'x', worker: w, cwd, permission: 'read-only' }], wait: false });
          assert.equal(explicitRes.isError, true, `${w} under ${cap} (explicit perm) must be refused`);
        }
      }
    } finally {
      if (prevMaxPerm === undefined) delete process.env.DSH_CREW_MAX_PERMISSION;
      else process.env.DSH_CREW_MAX_PERMISSION = prevMaxPerm;
    }
  });
});

test('Audit L-08 & M-11: dsh-watch preserves --mode any --coalesce across 60s slice boundary; writeShardAtomically honors shouldAbort', async () => {
  // L-08: simulate Hub 60s slice expiring at t=60s while job-1 settled at t=58s with coalesce=10s.
  let clock = 1_700_000_000_000;
  const calls = [];
  const res = await runWatch({
    jobs: ['hub-1', 'hub-2'],
    mode: 'any',
    coalesceMs: 10_000,
    deadlineMs: 0,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    hub: {
      waitJobs: async (params) => {
        calls.push(params);
        if (calls.length === 1) {
          const endedAt = new Date(clock + 58_000).toISOString();
          clock += 60_000; // slice hits 60s ceiling
          return { ok: true, settled: [{ id: 'hub-1', status: 'done', endedAt }], running: ['hub-2'], missing: [] };
        }
        // Slice 2 must be bounded to remaining 8s and mode 'all' to collect job-2!
        clock += 2_000;
        return { ok: true, settled: [{ id: 'hub-2', status: 'done' }], running: [], missing: [] };
      },
    },
  });
  assert.equal(res.ok, true);
  assert.equal(calls.length, 2, 'must continue coalesce window across 60s slice boundary');
  assert.equal(calls[1].mode, 'all');
  assert.equal(calls[1].wait, 8);
  assert.deepEqual(res.settled.map((r) => r.id), ['hub-1', 'hub-2']);

  // M-11: writeShardAtomically aborts during retry backoff when shouldAbort() becomes true.
  let aborted = false;
  let renameAttempts = 0;
  let wroteFallback = false;
  let unlinkedTmp = false;
  const landed = await writeShardAtomically('target.json', 'target.json.tmp', '{"a":1}', {
    retryDelaysMs: [1, 1],
    shouldAbort: () => aborted,
    rename: async () => {
      renameAttempts += 1;
      aborted = true;
      const e = new Error('busy');
      e.code = 'EPERM';
      throw e;
    },
    sleep: async () => {},
    writeFile: async () => { wroteFallback = true; },
    unlink: async () => { unlinkedTmp = true; },
  });
  assert.equal(landed, false);
  assert.equal(renameAttempts, 1);
  assert.equal(wroteFallback, false);
  assert.equal(unlinkedTmp, true);
});
