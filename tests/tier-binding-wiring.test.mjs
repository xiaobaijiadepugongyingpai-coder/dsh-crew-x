// Behavioral + invariant tests proving tier bindings reach both dispatch backends
// (MCP swarm dispatcher -> real loopback HTTP Hub payloads, and Hub apply(ctx)
// -> agents.create / agent.model.select), replacing brittle source-substring
// matching (M-50).
//
// Essential static guardrails retained:
//   - Realm isolation: zero @deepseek-ai/* imports in src/jobs.mjs
//   - No startJob / resolveRuntimeLaunch export or reference in MCP dispatch path
//   - No TIER_MODELS hard-coded table in src/hub/*

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createSwarmDispatcher } from '../src/mcp/swarm-dispatch.mjs';
import { buildHubPayload } from '../src/mcp/dispatch-helpers.mjs';
import { isBindingAllowed, resolveTierBinding } from '../src/tier-binding.mjs';
import { readGlobalConfig } from '../src/config-store.mjs';
import { getCwdLocks, releaseCwdLockByJobId } from '../src/cwd-lock.mjs';
import { apply } from '../src/hub/index.mjs';
import { hub } from '../src/hub-client.mjs';
import * as jobsMod from '../src/jobs.mjs';

const TEST_GLOBAL_CONFIG = {
  mode: 'hub',
  default_tier: 'flash',
  default_effort: 'high',
  flash_provider: 'deepseek-official',
  flash_model: 'deepseek-chat',
  pro_provider: 'workbuddy',
  pro_model: 'glm-5.4',
  custom_tiers: [
    { id: 'coder', provider: 'custom-gw', model: 'coder-v2', preset: 'standard' },
  ],
};

/**
 * Per-test HOME/USERPROFILE/XDG_CONFIG_HOME isolation in try/finally so
 * sibling test files under `--test-isolation=none` never observe mutated env
 * state during module import or across tests.
 */
async function withIsolatedHome(fn) {
  const origHome = process.env.HOME;
  const origUserProfile = process.env.USERPROFILE;
  const origXdg = process.env.XDG_CONFIG_HOME;
  const tmpHome = mkdtempSync(join(tmpdir(), 'dsh-crew-tbw-home-'));
  const configDir = join(tmpHome, '.config', 'dsh-crew');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'config.json'), JSON.stringify(TEST_GLOBAL_CONFIG, null, 2), 'utf8');
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  delete process.env.XDG_CONFIG_HOME;
  try {
    return await fn(tmpHome);
  } finally {
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    if (origUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = origUserProfile;
    if (origXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = origXdg;
    rmSync(tmpHome, { recursive: true, force: true });
  }
}

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (p) => readFileSync(join(root, p), 'utf8');

function makeSessionConfig() {
  const g = readGlobalConfig();
  return { ...g, enabled: true, mode: 'hub', hub_auto_start: false, report_dir: '' };
}

function makeMockRouter(hubInfo) {
  const registered = [];
  return {
    registered,
    hasSessionRoute() { return false; },
    async resolveDispatchHub() { return hubInfo; },
    async resolveTarget() { return hubInfo; },
    async runWithDrainingRetry({ initialHub }, fn) {
      if (!initialHub) {
        const err = new Error('no hub');
        err.code = 'HUB_UNAVAILABLE';
        throw err;
      }
      return fn(hub.forBase(initialHub.url), initialHub);
    },
    holderIsStale: async () => false,
    releaseLocksForNoJobId() {},
    getJobRouteUrl() { return hubInfo?.url; },
    registerHubJob(item, view, info) { registered.push({ item, view, info }); return view; },
    recordSessionRoute() {},
    attachOrigin(view) { return view; },
    pinHubInfo(info) { return info; },
  };
}

function parseToolText(res) {
  return JSON.parse(res.content[0].text);
}

async function startFakeHubServer() {
  const spawnPayloads = [];
  const batchPayloads = [];
  let seq = 0;
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = bodyStr ? JSON.parse(bodyStr) : null; } catch {}
      res.setHeader('content-type', 'application/json');
      if (req.method === 'POST' && req.url === '/_dsh/dsh-crew/jobs') {
        spawnPayloads.push(json);
        res.end(JSON.stringify({ ok: true, job: { id: `hub-tbw-${++seq}`, status: 'running', cwd: json?.cwd } }));
        return;
      }
      if (req.method === 'POST' && req.url === '/_dsh/dsh-crew/jobs/batch') {
        batchPayloads.push(json?.jobs ?? []);
        const jobs = (json?.jobs ?? []).map((p) => ({ id: `hub-tbw-${++seq}`, status: 'running', cwd: p?.cwd }));
        res.end(JSON.stringify({ ok: true, jobs }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: 'not found' }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  return {
    url: `http://127.0.0.1:${port}`,
    spawnPayloads,
    batchPayloads,
    close: () => new Promise((r) => srv.close(r)),
  };
}

const SHARED_KEYS = [
  'tier',
  'effort',
  'worker',
  'cwd',
  'timeout_seconds',
  'allow_concurrent_cwd',
  'permission',
  'preset',
  'inline_limit',
  'full_reply',
  'stall_timeout_sec',
  'on_approval',
  'max_steps',
  'max_output_tokens',
  'inline_max_chars',
];

test('createSwarmDispatcher sends validated flash/pro/custom_tiers bindings over HTTP to Hub spawn and spawnBatch', async () => {
  await withIsolatedHome(async (tmpHome) => {
    const fakeHub = await startFakeHubServer();
    const locksBefore = getCwdLocks().length;
    const router = makeMockRouter({ url: fakeHub.url, kind: 'desktop' });
    const dispatchedIds = [];
    try {
      const dispatch = createSwarmDispatcher({
        getSessionConfig: makeSessionConfig,
        syncSessionConfig: makeSessionConfig,
        hubRouter: router,
        sharedKeys: SHARED_KEYS,
      });

      // Single dispatch with custom tier binding.
      const singleRes = await dispatch({ task: 'implement X', tier: 'coder', cwd: tmpHome, wait: false });
      assert.equal(Boolean(singleRes.isError), false, singleRes.content[0].text);
      dispatchedIds.push(...(parseToolText(singleRes).job_ids ?? []));
      assert.equal(fakeHub.spawnPayloads.length, 1);
      assert.equal(fakeHub.spawnPayloads[0].tier, 'coder');
      assert.equal(fakeHub.spawnPayloads[0].provider, 'custom-gw');
      assert.equal(fakeHub.spawnPayloads[0].model, 'coder-v2');

      // Batch dispatch carrying both flash and pro bindings.
      const batchRes = await dispatch({
        tasks: [
          { task: 'a', tier: 'flash', cwd: join(tmpHome, 'a') },
          { task: 'b', tier: 'pro', cwd: join(tmpHome, 'b') },
        ],
        wait: false,
      });
      assert.equal(Boolean(batchRes.isError), false, batchRes.content[0].text);
      dispatchedIds.push(...(parseToolText(batchRes).job_ids ?? []));
      assert.equal(fakeHub.batchPayloads.length, 1);
      assert.equal(fakeHub.batchPayloads[0][0].provider, 'deepseek-official');
      assert.equal(fakeHub.batchPayloads[0][0].model, 'deepseek-chat');
      assert.equal(fakeHub.batchPayloads[0][1].provider, 'workbuddy');
      assert.equal(fakeHub.batchPayloads[0][1].model, 'glm-5.4');

      // buildHubPayload preserves resolved binding fields verbatim.
      const g = readGlobalConfig();
      const binding = resolveTierBinding('coder', g);
      assert.equal(isBindingAllowed(binding, g), true);
      const built = buildHubPayload(
        {
          taskWithContract: 't',
          tier: 'coder',
          effort: 'high',
          workDir: tmpHome,
          timeout: 60,
          binding,
          perm: { permission: 'read-only', sandboxMode: 'read-only', allowConcurrent: false },
          merged: { stallTimeoutSec: 180, onApproval: 'abort', maxSteps: null, maxOutputTokens: null, inlineMaxChars: 50000 },
          presetExplicit: null,
          effectivePreset: 'standard',
          origin: { chain: [], depth: 0 },
        },
        { orchestrator: 'test', cfg: g, persistent: false },
      );
      assert.equal(built.provider, 'custom-gw');
      assert.equal(built.model, 'coder-v2');
    } finally {
      for (const entry of router.registered) {
        entry.item?.lock?.release?.();
        if (entry.view?.id) releaseCwdLockByJobId(entry.view.id);
      }
      for (const id of dispatchedIds) releaseCwdLockByJobId(id);
      await fakeHub.close();
    }
    assert.equal(getCwdLocks().length, locksBefore, 'test must not leak cwd-lock entries under --test-isolation=none');
  });
});

test('createSwarmDispatcher fails closed on unknown tier and unreachable Hub (no startJob fallback)', async () => {
  await withIsolatedHome(async (tmpHome) => {
    const router = makeMockRouter(null);
    const dispatch = createSwarmDispatcher({
      getSessionConfig: makeSessionConfig,
      syncSessionConfig: makeSessionConfig,
      hubRouter: router,
      sharedKeys: SHARED_KEYS,
    });

    const badTier = await dispatch({ task: 'hi', tier: 'nonexistent-tier', cwd: tmpHome, wait: false });
    assert.equal(badTier.isError, true);
    assert.equal(parseToolText(badTier).code, 'INVALID_TIER');

    const noHub = await dispatch({ task: 'hi', tier: 'flash', cwd: tmpHome, wait: false });
    assert.equal(noHub.isError, true);
    const body = parseToolText(noHub);
    assert.equal(body.code, 'HUB_UNAVAILABLE');
    assert.match(body.error, /no DSH hub is reachable/i);
  });
});

test('Hub apply(ctx) validates tier bindings and forwards resolved provider/model/reasoningEffort to agents.create & model.select', async () => {
  await withIsolatedHome(async (tmpHome) => {
    const handlers = new Map();
    const createCalls = [];
    const selectCalls = [];
    const followupCalls = [];
    let resolveFollowup;
    const followupDone = new Promise((r) => { resolveFollowup = r; });
    const mockWebServer = { register: (spec) => { handlers.set(spec.path, spec.handler); return () => {}; } };
    const fakeSession = {
      id: 'sess-tbw-1',
      append() {},
      snapshotEvents() { return []; },
    };
    const fakeAgent = {
      session: fakeSession,
      model: {
        async select(sel) { selectCalls.push(sel); },
        current() { return selectCalls[selectCalls.length - 1]; },
      },
      async followup(msg) {
        followupCalls.push(msg);
        resolveFollowup();
        return undefined;
      },
      async whenIdle() {},
      async cancel() {},
    };
    const fakeCtx = {
      inject: (deps, cb) => { if (deps?.includes?.('webServer')) cb({ webServer: mockWebServer }); },
      get: () => undefined,
      settings: { get: () => undefined },
      logger: { info: () => {}, warn: () => {} },
      agents: {
        async create(opts) {
          createCalls.push(opts);
          return {
            agent: fakeAgent,
            session: fakeSession,
            async dispose() {},
          };
        },
      },
      sessions: {
        async create() { return fakeSession; },
        async flush() {},
      },
      agentDefaultModel: { current: () => null },
    };

    const dispose = await apply(fakeCtx);
    try {
      const jobsHandler = handlers.get('/_dsh/dsh-crew/jobs');
      assert.equal(typeof jobsHandler, 'function');

      const postJson = async (bodyObj) => {
        const body = JSON.stringify(bodyObj);
        const req = {
          method: 'POST',
          url: '/_dsh/dsh-crew/jobs',
          socket: { remoteAddress: '127.0.0.1' },
          headers: { host: '127.0.0.1:3080', 'content-type': 'application/json' },
          async *[Symbol.asyncIterator]() { yield Buffer.from(body); },
        };
        const res = { out: null, writableEnded: false };
        res.writeHead = (status, hdrs) => { res.out = { status, hdrs, body: '' }; };
        res.end = (data) => { res.out.body = String(data); res.writableEnded = true; };
        await jobsHandler(req, res);
        return { status: res.out.status, json: JSON.parse(res.out.body) };
      };

      // Unconfigured route pair must be rejected before agents.create.
      const rejected = await postJson({
        task: 'bad route',
        tier: 'flash',
        provider: 'deepseek-official',
        model: 'glm-5.4',
        cwd: tmpHome,
      });
      assert.equal(rejected.status, 403);
      assert.equal(rejected.json.code, 'MODEL_NOT_ALLOWED');
      assert.equal(createCalls.length, 0);

      // Unknown custom tier must be rejected before agents.create.
      const unknownTier = await postJson({ task: 'bad tier', tier: 'missing-tier', cwd: tmpHome });
      assert.equal(unknownTier.status, 400);
      assert.equal(createCalls.length, 0);

      // Valid custom tier reaches agents.create (agentOptions), agent.model.select, and followup with exact route.
      const ok = await postJson({ task: 'valid route', tier: 'coder', effort: 'high', cwd: tmpHome });
      assert.equal(ok.status, 200, JSON.stringify(ok.json));
      await Promise.race([
        followupDone,
        new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for fakeAgent.followup')), 3000)),
      ]);
      assert.equal(createCalls.length, 1);
      assert.equal(createCalls[0].agentOptions?.provider, 'custom-gw');
      assert.equal(createCalls[0].agentOptions?.model, 'coder-v2');
      assert.equal(createCalls[0].agentOptions?.reasoningEffort, 'high');
      assert.equal(selectCalls.length, 1, 'one-shot runner must call agent.model.select with the resolved tier binding');
      assert.equal(selectCalls[0].provider, 'custom-gw');
      assert.equal(selectCalls[0].model, 'coder-v2');
      assert.equal(selectCalls[0].reasoningEffort, 'high');
      assert.equal(followupCalls.length, 1);
    } finally {
      await dispose().catch(() => {});
    }
  });
});

test('static guardrails: strict Realm isolation in src/jobs.mjs, no startJob export/ref, no TIER_MODELS in Hub', () => {
  assert.equal(jobsMod.startJob, undefined, 'src/jobs.mjs must not export startJob');
  assert.equal(jobsMod.resolveRuntimeLaunch, undefined, 'src/jobs.mjs must not export resolveRuntimeLaunch');

  const jobs = read('src/jobs.mjs');
  const staticImports = [...jobs.matchAll(/^\s*import\s+(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  const dynamicImports = [...jobs.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
  for (const spec of [...staticImports, ...dynamicImports]) {
    assert.equal(spec.startsWith('@deepseek-ai/'), false, `src/jobs.mjs must not import ${spec}`);
    assert.ok(
      spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../'),
      `src/jobs.mjs has non-builtin, non-relative import: ${spec}`,
    );
  }
  for (const banned of ['resolveRuntimeLaunch', 'loadDotEnv', 'RUNTIME_BIN', 'CORDIS', 'DeepSeekHarness', 'worker.cordis.yml', 'dsh-jsonrpc-agent']) {
    assert.equal(jobs.includes(banned), false, `src/jobs.mjs must not contain standalone runtime symbol ${banned}`);
  }
  assert.equal(/\bexport\s+(?:async\s+)?function\s+startJob\b/.test(jobs), false, 'src/jobs.mjs must not export startJob');

  const mcpFiles = [
    'src/server.mjs',
    'src/mcp/swarm-dispatch.mjs',
    'src/mcp/dispatch-helpers.mjs',
    'src/mcp/dispatch-validate.mjs',
    'src/mcp/dispatch-runners.mjs',
    'src/mcp/hub-router.mjs',
  ].map(read).join('\n');
  assert.equal(/\bstartJob\b/.test(mcpFiles), false, 'src/server.mjs and src/mcp/* must not reference startJob');

  const hubFiles = [
    'src/hub/index.mjs',
    'src/hub/one-shot-runner.mjs',
    'src/hub/persistent-runner.mjs',
    'src/hub/routes.mjs',
    'src/hub/routes-jobs.mjs',
    'src/hub/routes-sessions.mjs',
    'src/hub/routes-admin.mjs',
    'src/hub/watchdogs.mjs',
    'src/hub/http-helpers.mjs',
  ].map(read).join('\n');
  assert.equal(hubFiles.includes('TIER_MODELS'), false, 'src/hub/* must not keep a hard-coded TIER_MODELS table');
});
