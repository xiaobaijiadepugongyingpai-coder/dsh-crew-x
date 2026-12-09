// Batch 3: unified swarm surface, atomic cwd-lock reservation, Hub-settled
// report reuse, and the issue #1 model allow-list on every MCP entry point.
//
// Everything here drives the REAL src/server.mjs over stdio. Hub behaviour is a
// loopback HTTP double that records each request, so "zero hub model requests"
// is a wire-level observation, not an inference from a returned error.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ISOLATED_HOME = mkdtempSync(join(tmpdir(), 'dsh-crew-swarm-home-'));
const ORIG_HOME = process.env.HOME;
const ORIG_USERPROFILE = process.env.USERPROFILE;
process.env.HOME = ISOLATED_HOME;
process.env.USERPROFILE = ISOLATED_HOME;

after(() => {
  if (ORIG_HOME === undefined) delete process.env.HOME; else process.env.HOME = ORIG_HOME;
  if (ORIG_USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = ORIG_USERPROFILE;
  rmSync(ISOLATED_HOME, { recursive: true, force: true });
});

const CONFIG_DIR = join(ISOLATED_HOME, '.config', 'dsh-crew');
const CONFIG_PATH = join(CONFIG_DIR, 'config.json');

function writeConfig(config) {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
}

/** Only the flash route is configured: codex/gpt-6.2-astra must never be used. */
function writeFlashOnlyConfig(extra = {}) {
  writeConfig({
    mode: 'hub',
    flash_provider: 'deepseek-official',
    flash_model: 'deepseek-v4.1-flash',
    pro_provider: 'deepseek-official',
    pro_model: 'deepseek-v4.1-flash',
    ...extra,
  });
}

/** A hub double that can settle jobs, serve batch/wait, and count model routes. */
function makeHub({ plan = [], settleDelayMs = 0 } = {}) {
  const state = {
    spawns: [],
    batches: [],
    waits: [],
    probes: [],
    jobs: new Map(),
    nextId: 0,
    plan: [...plan],
    failWait: false,
  };

  const send = (res, status, body) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
    res.end(text);
  };
  const view = (job, withResult = true) => {
    const out = { ...job };
    if (!withResult) delete out.result;
    return out;
  };
  const makeJob = (spec) => {
    const id = `hub-${(state.nextId += 1)}-swarm`;
    const planned = state.plan.shift();
    const reportDir = join(spec.cwd, 'hub-reports');
    const reportPath = join(reportDir, `hub-report-${id}.md`);
    mkdirSync(reportDir, { recursive: true });
    writeFileSync(reportPath, '# Hub report\n\nVERDICT: PASS\nFINDINGS:\n- swarm ok\n');
    const job = planned
      ? { id, ...planned }
      : {
          id,
          status: 'done',
          stopReason: 'completed',
          tier: spec.tier,
          cwd: spec.cwd,
          mode: 'hub',
          permission: spec.permission,
          tokens: { input: 5, output: 7, reasoning: 0 },
          result: 'VERDICT: PASS\nFINDINGS:\n- swarm ok',
          // A real Hub writes this at settlement and returns the parsed summary.
          report_path: reportPath,
          report_index: { path: reportPath, total_lines: 5, headings: [] },
          summary: { verdict: 'PASS', findings: ['swarm ok'] },
          summary_missing: false,
        };
    job.id = id;
    if (job.report_path === undefined) {
      job.report_path = reportPath;
      job.summary = { verdict: 'PASS', findings: ['swarm ok'] };
      job.summary_missing = false;
    }
    state.jobs.set(id, job);
    if (job.status === 'running' && settleDelayMs <= 0) {
      // A later GET observes the settlement, exactly like a real short job.
      setTimeout(() => { job.status = 'done'; job.endedAt = new Date().toISOString(); }, 0);
    }
    return job;
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname.replace(/^\/_dsh\/dsh-crew/, '');
    const body = async () => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      return raw === '' ? {} : JSON.parse(raw);
    };

    if (path === '/ping') return send(res, 200, { ok: true, service: 'dsh-crew-hub' });
    if (path === '/providers') return send(res, 200, { ok: true, providers: [], bindings: null });
    if (path === '/jobs' && req.method === 'GET') return send(res, 200, { ok: true, jobs: [...state.jobs.values()] });

    if (path === '/jobs' && req.method === 'POST') {
      const spec = await body();
      state.spawns.push(spec);
      return send(res, 200, { ok: true, job: view(makeJob(spec), false) });
    }
    if (path === '/jobs/batch' && req.method === 'POST') {
      const payload = await body();
      state.batches.push(payload);
      const jobs = (payload.jobs ?? []).map((spec) => {
        state.spawns.push(spec);
        return view(makeJob(spec), false);
      });
      return send(res, 200, { ok: true, jobs });
    }
    if (path === '/jobs/wait' && req.method === 'GET') {
      const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
      state.waits.push({ ids, mode: url.searchParams.get('mode'), wait: url.searchParams.get('wait') });
      if (state.failWait) { res.destroy(); return undefined; }
      for (const id of ids) {
        const job = state.jobs.get(id);
        // The real hub wakes this request when a job settles; settle it here so
        // the client's event-wait path (not a per-job poll) is what completes.
        if (job && job.status === 'running') {
          job.status = 'done';
          job.endedAt = new Date().toISOString();
        }
      }
      const settled = [];
      const running = [];
      const missing = [];
      for (const id of ids) {
        const job = state.jobs.get(id);
        if (!job) { missing.push(id); continue; }
        if (job.status === 'running') running.push(id);
        else settled.push(view(job, false));
      }
      return send(res, 200, { ok: true, settled, running, missing, maxSettleSeq: settled.length });
    }
    if (path === '/worker-probe' && req.method === 'POST') {
      state.probes.push(await body());
      return send(res, 200, { ok: true, result: { tool_call_verified: true } });
    }

    const jobMatch = path.match(/^\/jobs\/([^/]+)$/);
    if (jobMatch && req.method === 'GET') {
      const job = state.jobs.get(decodeURIComponent(jobMatch[1]));
      if (!job) return send(res, 404, { ok: false, error: 'no such job' });
      return send(res, 200, { ok: true, job: view(job) });
    }
    const cancelMatch = path.match(/^\/jobs\/([^/]+)\/cancel$/);
    if (cancelMatch && req.method === 'POST') {
      const job = state.jobs.get(decodeURIComponent(cancelMatch[1]));
      if (!job) return send(res, 404, { ok: false, error: 'no such job' });
      job.status = 'cancelled';
      return send(res, 200, { ok: true, job: view(job) });
    }
    return send(res, 404, { ok: false, error: `stub hub: no route for ${req.method} ${path}` });
  });

  return {
    state,
    server,
    async listen() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      this.url = `http://127.0.0.1:${server.address().port}`;
      return this.url;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function startMcp(hubUrl) {
  const child = spawn(process.execPath, [join(ROOT, 'src', 'server.mjs')], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOME: ISOLATED_HOME,
      USERPROFILE: ISOLATED_HOME,
      ...(hubUrl ? { DSHPLUGIN_CREW_HUB: hubUrl } : { DSHPLUGIN_CREW_HUB: 'http://127.0.0.1:9' }),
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
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const waiter = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(waiter.timer);
        waiter.resolve(msg);
      }
    }
  });
  child.stderr.on('data', () => {});

  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 25_000);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  await request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'swarm-batch3-test', version: '0.0.0' },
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
    callTool,
    request,
    async stop() {
      child.kill();
      await new Promise((resolve) => child.once('exit', resolve));
    },
  };
}

async function withStack(options, fn) {
  const hub = makeHub(options);
  const url = hub.listen ? await hub.listen() : null;
  const mcp = await startMcp(url);
  try {
    return await fn({ hub, mcp });
  } finally {
    await mcp.stop();
    await hub.close();
  }
}

const codeOf = (payload) => (payload && typeof payload === 'object' ? payload.code ?? null : null);

// ---------- 1. task/tasks x wait x persistent matrix ----------

test('INVALID_SWARM_ARGS for both or neither of task/tasks', async () => {
  writeFlashOnlyConfig();
  await withStack({}, async ({ mcp }) => {
    for (const [args, label] of [
      [{}, 'neither'],
      [{ task: 'x', tasks: [{ task: 'y' }] }, 'both'],
      [{ tasks: [] }, 'empty tasks'],
    ]) {
      const r = await mcp.callTool('dsh_swarm_worker', args);
      assert.equal(codeOf(r.payload), 'INVALID_SWARM_ARGS', `${label}: ${r.text}`);
      assert.equal(r.payload.id, undefined, `${label}: a refusal is not a job view`);
    }
  });
});

test('PERSISTENT_BATCH_UNSUPPORTED for persistent arguments on a batch or item', async () => {
  writeFlashOnlyConfig({ persistent_sessions: true });
  await withStack({}, async ({ mcp }) => {
    const cases = [
      { tasks: [{ task: 'a' }], persistent: true },
      { tasks: [{ task: 'a' }], session_id: 's-1' },
      { tasks: [{ task: 'a', persistent: false }] },
      { tasks: [{ task: 'a', session_id: '' }] },
    ];
    for (const args of cases) {
      const r = await mcp.callTool('dsh_swarm_worker', args);
      assert.equal(codeOf(r.payload), 'PERSISTENT_BATCH_UNSUPPORTED', r.text);
    }
  });
});

test('PERSISTENT_ASYNC_UNSUPPORTED when wait:false carries persistent/session_id by presence', async () => {
  writeFlashOnlyConfig({ persistent_sessions: true });
  await withStack({}, async ({ mcp }) => {
    for (const extra of [{ persistent: true }, { persistent: false }, { session_id: 's' }, { session_id: '' }]) {
      const r = await mcp.callTool('dsh_swarm_worker', { task: 'x', wait: false, ...extra });
      assert.equal(codeOf(r.payload), 'PERSISTENT_ASYNC_UNSUPPORTED', `${JSON.stringify(extra)}: ${r.text}`);
    }
  });
});

test('persistent/session_id default to blocking and reject contradictory args', async () => {
  writeFlashOnlyConfig({ persistent_sessions: true });
  await withStack({}, async ({ mcp }) => {
    const both = await mcp.callTool('dsh_swarm_worker', { task: 'x', persistent: true, session_id: 's' });
    assert.equal(codeOf(both.payload), 'INVALID_PERSISTENT_ARGS', both.text);

    const blank = await mcp.callTool('dsh_swarm_worker', { task: 'x', session_id: '' });
    assert.equal(codeOf(blank.payload), 'INVALID_PERSISTENT_ARGS', blank.text);
  });
});

// ---------- 2. atomic batch lock reservation ----------

test('a batch with two writers on one cwd is refused whole and leaves no lock behind', async () => {
  writeFlashOnlyConfig();
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-crew-swarm-lock-'));
  try {
    await withStack({}, async ({ hub, mcp }) => {
      const first = await mcp.callTool('dsh_swarm_worker', {
        tasks: [
          { task: 'writer one', cwd },
          { task: 'writer two', cwd },
        ],
      });
      assert.equal(first.payload.rejected_by, 'cwd-lock', first.text);
      assert.equal(hub.state.batches.length, 0, 'nothing may be enqueued when the batch is refused');
      assert.equal(hub.state.spawns.length, 0);

      // The first item's reservation was rolled back, so an ordinary dispatch
      // to that same cwd is admitted instead of being pinned by a half-batch.
      const second = await mcp.callTool('dsh_swarm_worker', { task: 'after rollback', cwd, wait: true });
      assert.equal(second.payload.error, undefined, second.text);
      assert.equal(second.payload.status, 'done', second.text);
      assert.equal(hub.state.spawns.length, 1, 'the follow-up reached the hub');
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('a read-only batch may overlap one cwd and one HTTP batch is used', async () => {
  writeFlashOnlyConfig();
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-crew-swarm-ro-'));
  try {
    await withStack({}, async ({ hub, mcp }) => {
      const r = await mcp.callTool('dsh_swarm_worker', {
        permission: 'read-only',
        allow_concurrent_cwd: true,
        tasks: [
          { task: 'read one', cwd },
          { task: 'read two', cwd },
        ],
      });
      assert.equal(r.payload.ok, true, r.text);
      assert.equal(r.payload.job_ids.length, 2);
      assert.equal(hub.state.batches.length, 1, 'the batch must travel as ONE POST /jobs/batch');
      assert.equal(hub.state.spawns.length, 2);
      for (const spec of hub.state.spawns) {
        assert.equal(spec.permission, 'read-only');
        assert.match(spec.cwd, /swarm-ro/);
      }
      // v0.4.0: an all-hub batch pins the watcher to the hub that accepted it,
      // so `watch_cmd` carries a trailing `--hub-url <hub>`.
      assert.match(
        r.payload.watch_cmd,
        /dsh-watch\.mjs --job hub-1-swarm,hub-2-swarm --mode any --coalesce 0 --deadline 0 --hub-url http:\/\/127\.0\.0\.1:\d+$/,
      );
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

// ---------- 3. Hub-settled reports are never written twice ----------

test('dsh_worker_result reuses the Hub report: no second file, full_reply still returns the body', async () => {
  writeFlashOnlyConfig();
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-crew-swarm-report-'));
  try {
    await withStack({}, async ({ hub, mcp }) => {
      const r = await mcp.callTool('dsh_swarm_worker', { task: 'report reuse', cwd, wait: true });
      const payload = r.payload;
      assert.equal(payload.status, 'done', r.text);
      assert.equal(payload.summary.verdict, 'PASS');
      const reportPath = payload.report_path;
      assert.ok(typeof reportPath === 'string' && existsSync(reportPath), `hub report must exist: ${r.text}`);

      const dir = dirname(reportPath);
      const before = readdirSync(dir).filter((f) => f.endsWith('.md')).length;
      await new Promise((resolve) => setTimeout(resolve, 1100));

      const again = await mcp.callTool('dsh_worker_result', { job_id: payload.id });
      assert.equal(again.payload.report_path, reportPath, 'the same Hub report must be reused');
      const after = readdirSync(dir).filter((f) => f.endsWith('.md')).length;
      assert.equal(after, before, 'reading a result must not mint a second report file');

      const full = await mcp.callTool('dsh_worker_result', { job_id: payload.id, full_reply: true });
      assert.match(full.payload.result, /VERDICT: PASS/);
      assert.equal(readdirSync(dir).filter((f) => f.endsWith('.md')).length, before, 'full_reply must not write either');
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('a batch wait settles through GET /jobs/wait and returns per-job results', async () => {
  writeFlashOnlyConfig();
  const cwdA = mkdtempSync(join(tmpdir(), 'dsh-crew-swarm-wa-'));
  const cwdB = mkdtempSync(join(tmpdir(), 'dsh-crew-swarm-wb-'));
  try {
    const runningPlan = [
      { status: 'running', stopReason: null, result: 'VERDICT: PASS\nFINDINGS:\n- batch a' },
      { status: 'running', stopReason: null, result: 'VERDICT: PASS\nFINDINGS:\n- batch b' },
    ];
    await withStack({ plan: runningPlan }, async ({ hub, mcp }) => {
      const r = await mcp.callTool('dsh_swarm_worker', {
        wait: true,
        tasks: [
          { task: 'batch a', cwd: cwdA },
          { task: 'batch b', cwd: cwdB },
        ],
      });
      assert.equal(r.payload.ok, true, r.text);
      assert.equal(r.payload.results.length, 2);
      assert.equal(r.payload.job_ids.length, 2);
      assert.ok(r.payload.results.every((v) => v.status === 'done'), JSON.stringify(r.payload.results));
      assert.ok(r.payload.results.every((v) => v.summary?.verdict === 'PASS'));
      assert.ok(hub.state.waits.length >= 1, 'the blocking batch must use the event wait route');
      assert.equal(hub.state.waits[0].mode, 'all');
      assert.ok(Number(hub.state.waits[0].wait) <= 60, 'each wait slice is capped at 60 s');
    });
  } finally {
    rmSync(cwdA, { recursive: true, force: true });
    rmSync(cwdB, { recursive: true, force: true });
  }
});

// ---------- 4. issue #1: model allow-list at every MCP entry point ----------

test('issue #1: flash-only config refuses every unconfigured route with zero hub model traffic', async () => {
  writeFlashOnlyConfig();
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-crew-swarm-allow-'));
  try {
    await withStack({}, async ({ hub, mcp }) => {
      const probeCases = [
        [{ provider: 'codex', model: 'gpt-6.2-astra' }, 'both', 'codex'],
        [{ provider: 'codex' }, 'provider only', 'codex'],
        [{ model: 'gpt-6.2-astra' }, 'model only', 'deepseek-official'],
      ];
      for (const [args, label, expectedProvider] of probeCases) {
        const r = await mcp.callTool('dsh_worker_probe', args);
        assert.equal(codeOf(r.payload), 'MODEL_NOT_ALLOWED', `${label}: ${r.text}`);
        assert.equal(r.payload.tool_call_verified, false);
        assert.equal(r.payload.requested.provider, expectedProvider, `${label}: the resolved pair is named`);
      }
      assert.equal(hub.state.probes.length, 0, 'a refused probe must send no hub request');

      const configCases = [
        [{ flash_provider: 'codex', flash_model: 'gpt-6.2-astra' }, 'rewrite both'],
        [{ flash_provider: 'codex' }, 'provider mix'],
        [{ pro_model: 'gpt-6.2-astra' }, 'model mix'],
        [{ pro_model: '' }, 'blank clears into the built-in default'],
        [{ reset: true, flash_provider: 'codex' }, 'reset plus override'],
      ];
      for (const [patch, label] of configCases) {
        const r = await mcp.callTool('dsh_worker_config', patch);
        assert.equal(codeOf(r.payload), 'MODEL_NOT_ALLOWED', `${label}: ${r.text}`);
        const reread = await mcp.callTool('dsh_worker_config', {});
        assert.deepEqual(
          reread.payload.allowed_bindings,
          [{ provider: 'deepseek-official', model: 'deepseek-v4.1-flash' }],
          `${label}: the rejected patch must not change session bindings`,
        );
        assert.equal(reread.payload.bindings.flash.model, 'deepseek-v4.1-flash');
      }

      // A drifted session override is repaired by the global allow list: first
      // pin the session onto a route while the panel still configures it...
      writeConfig({
        mode: 'hub',
        flash_provider: 'deepseek-official',
        flash_model: 'deepseek-v4.1-flash',
        pro_provider: 'codex',
        pro_model: 'gpt-6.2-astra',
        escalate_on_failure: true,
      });
      const pinned = await mcp.callTool('dsh_worker_config', {
        pro_provider: 'codex',
        pro_model: 'gpt-6.2-astra',
      });
      assert.equal(codeOf(pinned.payload), null, pinned.text);

      // ...then remove it from the panel, leaving the session override stale.
      writeFlashOnlyConfig({ escalate_on_failure: true });
      const dispatch = await mcp.callTool('dsh_swarm_worker', { task: 'drift check', cwd, tier: 'pro', wait: true });
      assert.equal(codeOf(dispatch.payload), 'MODEL_NOT_ALLOWED', dispatch.text);
      assert.equal(hub.state.spawns.length, 0, 'a refused dispatch must create no hub job');
      assert.equal(hub.state.batches.length, 0);
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('issue #1: escalate_on_failure suppresses pro escalation when drifted session override is no longer allowed', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-crew-swarm-escalate-'));
  try {
    writeConfig({
      mode: 'hub',
      flash_provider: 'deepseek-official',
      flash_model: 'deepseek-v4.1-flash',
      pro_provider: 'codex',
      pro_model: 'gpt-6.2-astra',
      escalate_on_failure: true,
    });
    await withStack({
      plan: [{ status: 'failed', stopReason: 'error', error: 'flash failed', cwd, mode: 'hub', result: 'VERDICT: FAIL\nFINDINGS:\n- boom' }],
    }, async ({ hub, mcp }) => {
      const pinned = await mcp.callTool('dsh_worker_config', {
        pro_provider: 'codex',
        pro_model: 'gpt-6.2-astra',
      });
      assert.equal(codeOf(pinned.payload), null, pinned.text);

      writeFlashOnlyConfig({ escalate_on_failure: true });
      const res = await mcp.callTool('dsh_swarm_worker', { task: 'flash fails then tries pro', cwd, tier: 'flash', wait: true });
      assert.equal(codeOf(res.payload), 'MODEL_NOT_ALLOWED', res.text);
      assert.equal(res.payload.tier, 'pro');
      assert.equal(res.payload.escalation_suppressed, true);
      assert.equal(res.payload.first_result?.status, 'failed');
      assert.equal(hub.state.spawns.length, 1, 'pro escalation must be refused before spawning');
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('dsh_worker_result releases cwd-lock even when a settled hub view omits result', async () => {
  writeFlashOnlyConfig();
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-crew-swarm-nores-'));
  try {
    await withStack({
      plan: [{ status: 'running', stopReason: null, cwd, mode: 'hub' }],
    }, async ({ hub, mcp }) => {
      const spawned = await mcp.callTool('dsh_swarm_worker', { task: 'async no-result view', cwd });
      const jobId = spawned.payload.id;
      assert.ok(jobId);

      // Settle the job on the hub without adding a `result` property.
      const job = hub.state.jobs.get(jobId);
      delete job.result;
      job.status = 'done';
      job.stopReason = 'completed';

      const fetched = await mcp.callTool('dsh_worker_result', { job_id: jobId });
      assert.equal(fetched.payload.status, 'done', fetched.text);

      // The lock must have been released on settled read even without `result`.
      const next = await mcp.callTool('dsh_swarm_worker', { task: 'after settled read', cwd });
      assert.equal(next.payload.rejected_by, undefined, next.text);
      assert.equal(next.payload.ok, true, next.text);
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('issue #1: two configured models can be switched in-session and reset cleanly', async () => {
  writeConfig({
    mode: 'hub',
    flash_provider: 'deepseek-official',
    flash_model: 'deepseek-v4.1-flash',
    pro_provider: 'codex',
    pro_model: 'gpt-6.2-astra',
  });
  await withStack({}, async ({ mcp }) => {
    const initially = await mcp.callTool('dsh_worker_config', {});
    assert.deepEqual(initially.payload.allowed_bindings, [
      { provider: 'deepseek-official', model: 'deepseek-v4.1-flash' },
      { provider: 'codex', model: 'gpt-6.2-astra' },
    ]);

    // Switching flash onto the OTHER configured pair is legitimate.
    const switched = await mcp.callTool('dsh_worker_config', {
      flash_provider: 'codex',
      flash_model: 'gpt-6.2-astra',
    });
    assert.equal(codeOf(switched.payload), null, switched.text);
    assert.equal(switched.payload.bindings.flash.provider, 'codex');

    // ...and reset returns the session to the global pair with no error.
    const reset = await mcp.callTool('dsh_worker_config', { reset: true });
    assert.equal(codeOf(reset.payload), null, reset.text);
    assert.equal(reset.payload.bindings.flash.provider, 'deepseek-official');
    assert.deepEqual(reset.payload.allowed_bindings.map((b) => `${b.provider}/${b.model}`), [
      'deepseek-official/deepseek-v4.1-flash',
      'codex/gpt-6.2-astra',
    ]);
  });
});
