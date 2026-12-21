import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

function resolveToFileUrlPlugin() {
  const map = new Map([
    ['react', pathToFileURL(require.resolve('react')).href],
    ['react/jsx-runtime', pathToFileURL(require.resolve('react/jsx-runtime')).href],
    ['react-dom', pathToFileURL(require.resolve('react-dom')).href],
  ]);
  return {
    name: 'resolve-react-to-repo',
    setup(b) {
      b.onResolve({ filter: /^(react|react\/jsx-runtime|react-dom)$/ }, (args) => {
        const target = map.get(args.path);
        if (!target) return null;
        return { path: target, external: true };
      });
    },
  };
}

async function bundleAndImport(entryRelPath, opts = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-t3a-'));
  const outfile = join(tmp, 'bundle.mjs');
  const buildOpts = {
    entryPoints: [join(ROOT, entryRelPath)],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile,
    logLevel: 'silent',
    jsx: 'automatic',
    external: [...(opts.external ?? [])],
    plugins: [...(opts.plugins ?? []), resolveToFileUrlPlugin()],
  };
  await build(buildOpts);
  const mod = await import(pathToFileURL(outfile).href + `?t=${Date.now()}-${Math.random()}`);
  return { mod, cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
}

function makeFakeWindowStorage({ throwOnGet = false, throwOnSet = false } = {}) {
  const store = new Map();
  return {
    store,
    window: {
      localStorage: {
        getItem(k) {
          if (throwOnGet) throw new Error('storage read blocked');
          return store.has(k) ? store.get(k) : null;
        },
        setItem(k, v) {
          if (throwOnSet) throw new Error('quota exceeded');
          store.set(k, String(v));
        },
        removeItem(k) { store.delete(k); },
      },
    },
  };
}

/**
 * Minimal React hooks runtime so we can exercise `useCrewConfig` directly in
 * Node with zero extra dependencies (real state, refs, memoized callbacks,
 * effect cleanup).
 */
function createHookHarness(hookFn, initialArgs) {
  const states = [];
  const refs = [];
  const callbacks = [];
  const effects = [];
  let sIdx = 0;
  let rIdx = 0;
  let cIdx = 0;
  let eIdx = 0;
  let latest = null;
  let args = initialArgs;

  const fakeReact = {
    useState(init) {
      const i = sIdx++;
      if (!(i in states)) {
        states[i] = typeof init === 'function' ? init() : init;
      }
      const setState = (updater) => {
        states[i] = typeof updater === 'function' ? updater(states[i]) : updater;
      };
      return [states[i], setState];
    },
    useRef(init) {
      const i = rIdx++;
      if (!(i in refs)) refs[i] = { current: init };
      return refs[i];
    },
    useCallback(fn, deps) {
      const i = cIdx++;
      const prev = callbacks[i];
      if (!prev || !deps || deps.some((d, idx) => !Object.is(d, prev.deps[idx]))) {
        callbacks[i] = { fn, deps };
      }
      return callbacks[i].fn;
    },
    useEffect(fn, deps) {
      const i = eIdx++;
      const prev = effects[i];
      const changed = !prev || !deps || deps.some((d, idx) => !Object.is(d, prev.deps[idx]));
      if (changed) {
        if (prev?.cleanup) prev.cleanup();
        const cleanup = fn();
        effects[i] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : null };
      }
    },
    useId() {
      return ':t3a-id:';
    },
  };

  function render(nextArgs) {
    if (nextArgs !== undefined) args = nextArgs;
    sIdx = 0; rIdx = 0; cIdx = 0; eIdx = 0;
    latest = hookFn(args);
    return latest;
  }

  function unmount() {
    for (const ef of effects) {
      if (ef?.cleanup) ef.cleanup();
    }
  }

  return { fakeReact, render, get: () => latest, unmount };
}

function collectFiles(dir, ext) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...collectFiles(full, ext));
    else if (full.endsWith(ext)) out.push(full);
  }
  return out;
}

const SAMPLE_CONFIG = {
  default_tier: 'flash',
  default_effort: 'high',
  mode: 'auto',
  default_timeout_seconds: 1800,
  hub_url: '',
  tier_policy: 'auto',
  escalate_on_failure: false,
  vision_provider: 'claude-code',
  vision_model: 'haiku',
  imagegen_provider: 'codex',
  custom_providers: [],
  extra_models: {},
  custom_tiers: [],
  flash_provider: '',
  flash_model: '',
  pro_provider: '',
  pro_model: '',
  preset_flash: 'default',
  preset_pro: 'default',
  persistent_sessions: false,
  persistent_session_idle_timeout_enabled: true,
  persistent_session_idle_timeout_minutes: 30,
  hub_target: 'auto',
  hub_auto_start: true,
  hub_idle_shutdown_sec: 300,
  hub_profile: 'web',
  hub_boot_timeout_sec: 60,
};

test('H-18 readJsonResponse preserves HTTP status/ok and rejects non-2xx JSON', async () => {
  const { mod, cleanup } = await bundleAndImport('src/client/client-helpers.ts');
  try {
    const { readJsonResponse, HttpResponseError, isAuthStatus } = mod;
    const copy = {
      staleHub: 'stale hub',
      emptyResponse: (p, s) => `empty ${p} ${s}`,
      badJson: (p, b) => `bad ${p} ${b}`,
    };

    const okRes = new Response(JSON.stringify({ ok: true, value: 42 }), { status: 200 });
    const parsed = await readJsonResponse(okRes, '/config', copy);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.status, 200);
    assert.equal(parsed.data.value, 42);

    // HTTP 401 with JSON body `{ message: "Unauthorized" }` MUST throw with status 401.
    await assert.rejects(
      () => readJsonResponse(new Response(JSON.stringify({ message: 'Unauthorized' }), { status: 401 }), '/install', copy),
      (err) => {
        assert.ok(err instanceof HttpResponseError);
        assert.equal(err.status, 401);
        assert.equal(isAuthStatus(err.status), true);
        assert.match(err.message, /401/);
        assert.match(err.message, /Unauthorized/);
        return true;
      },
    );

    // HTTP 403 with JSON error envelope.
    await assert.rejects(
      () => readJsonResponse(new Response(JSON.stringify({ ok: false, error: 'loopback only' }), { status: 403 }), '/config', copy),
      (err) => err instanceof HttpResponseError && err.status === 403 && err.message.includes('loopback only'),
    );

    // HTTP 404 empty body reports staleHub with ASCII parens.
    await assert.rejects(
      () => readJsonResponse(new Response('', { status: 404 }), '/sessions', copy),
      (err) => err instanceof HttpResponseError && err.status === 404 && err.message.includes('stale hub') && !err.message.includes('（'),
    );

    // Non-JSON body throws badJson with status preserved.
    await assert.rejects(
      () => readJsonResponse(new Response('<html>oops</html>', { status: 502 }), '/jobs', copy),
      (err) => err instanceof HttpResponseError && err.status === 502 && err.message.includes('bad /jobs'),
    );
  } finally {
    cleanup();
  }
});

test('H-17 / M-26 isValidClientHubUrl enforces loopback-only, credential-free, control-char-free URLs matching backend config-store', async () => {
  const { mod, cleanup } = await bundleAndImport('src/client/client-helpers.ts');
  const { writeGlobalConfig } = await import('../src/config-store.mjs');
  const { isValidHubProfile } = await import('../src/hub-profile.mjs');
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const tmpHome = mkdtempSync(join(tmpdir(), 'dsh-t3a-huburl-'));
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  try {
    const { isValidClientHubUrl } = mod;
    const validUrls = [
      '',
      'http://127.0.0.1:3080',
      'https://127.0.0.1:8443/',
      'http://127.0.0.2:9000',
      'http://localhost:3080',
      'https://localhost',
      'http://[::1]:3080',
      'http://[::1]',
    ];
    for (const valid of validUrls) {
      assert.equal(isValidClientHubUrl(valid), true, `expected valid: ${JSON.stringify(valid)}`);
      assert.doesNotThrow(() => writeGlobalConfig({ hub_url: valid }), `backend must accept: ${JSON.stringify(valid)}`);
    }
    const invalidUrls = [
      'http://0.0.0.0:3080',
      'http://[::]:3080',
      'http://evil.example:3080',
      'http://user:pass@127.0.0.1:3080',
      'http://@127.0.0.1:3080',
      'http://127.0.0.1:0',
      'http://127.0.0.1:99999',
      'http://127.0.0.1:3080?x=1',
      'http://127.0.0.1:3080#frag',
      'http://127.0.0.1\\@evil.com',
      'ftp://127.0.0.1:3080',
      'http://127.0.0.1.evil.com:3080',
      'http://2130706433:3080',
      'http://0x7f000001:3080',
      ' http://127.0.0.1:3080 ',
      'http://127.0.0.1:3080/bad\x00path',
      'http://127.0.0.1:3080/bad\tpath',
      'http://127.0.0.1:3080/bad\x7fpath',
    ];
    for (const invalid of invalidUrls) {
      assert.equal(isValidClientHubUrl(invalid), false, `expected invalid: ${JSON.stringify(invalid)}`);
      assert.throws(() => writeGlobalConfig({ hub_url: invalid }), `backend must reject: ${JSON.stringify(invalid)}`);
    }

    // Verify hub-profile SSOT rules (leading underscore allowed, '..' rejected).
    assert.equal(isValidHubProfile('_custom_profile.1-a'), true);
    assert.equal(isValidHubProfile('web'), true);
    assert.equal(isValidHubProfile('a..b'), false);
    assert.equal(isValidHubProfile('-leading-dash'), false);
    assert.equal(isValidHubProfile('.hidden'), false);
    assert.equal(isValidHubProfile('a'.repeat(65)), false);
  } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    rmSync(tmpHome, { recursive: true, force: true });
    cleanup();
  }
});

test('M-41 command helpers support both string templates and argv[] arrays without corruption', async () => {
  const { mod, cleanup } = await bundleAndImport('src/client/client-helpers.ts');
  try {
    const { hasCommand, formatCommandForInput, parseCommandFromInput } = mod;
    const argv = ['mycli', '--flag,with,comma', 'path with space/{image}', '{question}'];
    assert.equal(hasCommand(argv), true);
    assert.equal(hasCommand([]), false);
    assert.equal(hasCommand(['']), false);
    assert.equal(hasCommand('  '), false);
    assert.equal(hasCommand('mycli {image}'), true);

    const formatted = formatCommandForInput(argv);
    assert.equal(formatted, JSON.stringify(argv));
    const parsed = parseCommandFromInput(formatted);
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.value, argv);

    assert.equal(parseCommandFromInput('["broken"').ok, false);
    assert.equal(parseCommandFromInput('[]').ok, false);
    assert.equal(parseCommandFromInput('[123]').ok, false);
    assert.equal(parseCommandFromInput('["mycli","bad\\u0000arg"]').ok, false);
    assert.equal(parseCommandFromInput('mycli\x00see {image}').ok, false);
    assert.deepEqual(parseCommandFromInput('   '), { ok: true, value: undefined });
    assert.deepEqual(parseCommandFromInput('mycli see {image}'), { ok: true, value: 'mycli see {image}' });
  } finally {
    cleanup();
  }
});

test('M-39 & L-31 styles.ts ghost fallback prunes deleted keys, returns defensive copies, and elapsed guards NaN', async () => {
  const { mod, cleanup } = await bundleAndImport('src/client/styles.ts');
  const prevWindow = globalThis.window;
  try {
    const { readGhosts, writeGhosts, elapsed } = mod;
    const fake = makeFakeWindowStorage({ throwOnGet: true, throwOnSet: true });
    globalThis.window = fake.window;

    const g1 = {
      job: { id: 'j1', status: 'orphaned', orphan: { kind: 'vanished', origin: 'hub-1', lastSeenAt: 1000 }, tokens: { input: 10, output: 20 } },
      lastSeenAt: 1000,
      misses: 2,
    };
    const g2 = { job: { id: 'j2', status: 'orphaned' }, lastSeenAt: 2000, misses: 3 };
    writeGhosts({ j1: g1, j2: g2, bad: { nope: true } });

    const loaded1 = readGhosts();
    assert.deepEqual(Object.keys(loaded1).sort(), ['j1', 'j2']);
    // Mutating returned object (including nested job.orphan/tokens) must NOT corrupt internal fallback memory.
    loaded1.j1.misses = 999;
    loaded1.j1.job.orphan.kind = 'mutated';
    loaded1.j1.job.tokens.input = 999999;
    loaded1.injected = g1;
    const loaded2 = readGhosts();
    assert.equal(loaded2.j1.misses, 2);
    assert.equal(loaded2.j1.job.orphan.kind, 'vanished');
    assert.equal(loaded2.j1.job.tokens.input, 10);
    assert.equal('injected' in loaded2, false);

    // Writing without j1 must prune j1 instead of accumulating via Object.assign.
    writeGhosts({ j2: g2 });
    const loaded3 = readGhosts();
    assert.deepEqual(Object.keys(loaded3), ['j2']);

    // M-39 QuotaExceededError: getItem succeeds (returns null or stale snapshot) while setItem throws.
    const fakeQuota = makeFakeWindowStorage({ throwOnGet: false, throwOnSet: true });
    fakeQuota.store.set('dsh-crew.jobs.ghosts', JSON.stringify({ stale: g1 }));
    globalThis.window = fakeQuota.window;
    writeGhosts({ j2: g2 });
    assert.deepEqual(Object.keys(readGhosts()), ['j2']);
    writeGhosts({});
    assert.deepEqual(Object.keys(readGhosts()), []);

    // Validate localStorage malformed entries and prototype keys are filtered out.
    const fakeOk = makeFakeWindowStorage();
    globalThis.window = fakeOk.window;
    fakeOk.window.localStorage.setItem('dsh-crew.jobs.ghosts', JSON.stringify({
      valid: g1,
      noId: { job: { status: 'orphaned' }, lastSeenAt: 1000, misses: 1 },
      noStatus: { job: { id: 'z' }, lastSeenAt: 1000, misses: 1 },
      nanTime: { job: { id: 'x', status: 'orphaned' }, lastSeenAt: 'oops', misses: 1 },
      negMiss: { job: { id: 'y', status: 'orphaned' }, lastSeenAt: 1000, misses: -1 },
      constructor: g1,
    }));
    assert.deepEqual(Object.keys(readGhosts()), ['valid']);

    // L-31 elapsed() never outputs "NaNs".
    assert.equal(elapsed(undefined), '-');
    assert.equal(elapsed(null), '-');
    assert.equal(elapsed(''), '-');
    assert.equal(elapsed('not-a-date'), '-');
    assert.equal(elapsed(NaN), '-');
    assert.equal(elapsed(1000, 'bad-end'), '-');
    assert.equal(elapsed(0, 65_000), '1m5s');
    assert.equal(elapsed(10_000, 15_000), '5s');
  } finally {
    globalThis.window = prevWindow;
    cleanup();
  }
});

test('M-42 reconcileGhosts is structurally stable when unchanged', async () => {
  const { mod, cleanup } = await bundleAndImport('src/client/jobs-view.ts');
  try {
    const { reconcileGhosts } = mod;
    const empty = {};
    assert.equal(reconcileGhosts([], empty, 10_000), empty);

    const orphan = {
      j1: {
        job: { id: 'j1', status: 'orphaned', orphan: { kind: 'vanished', origin: null, lastSeenAt: 1000 } },
        lastSeenAt: 1000,
        misses: 2,
      },
    };
    const next = reconcileGhosts([], orphan, 20_000);
    assert.equal(next, orphan);
  } finally {
    cleanup();
  }
});

test('H-19 & L-32 custom tier upsert/delete helpers merge against committed state, reject new-row duplicates, prevent scheduling dupes, and sync is ref-stable', async () => {
  const { mod, cleanup } = await bundleAndImport('src/client/tier-binding-view.ts');
  const { mod: copyMod, cleanup: cCopy } = await bundleAndImport('src/client/copy.ts');
  try {
    const {
      applyCustomTierUpsert,
      applyCustomTierDelete,
      createDraftsFromConfig,
      markCustomTierDraftSaved,
      syncCustomTierDraftsWithConfig,
    } = mod;
    const tA = { id: 'tier-a', provider: 'p1', model: 'm1', preset: 'default' };
    const tB = { id: 'tier-b', provider: 'p2', model: 'm2', preset: 'ptc' };

    const r1 = applyCustomTierUpsert([], tA, null);
    assert.equal(r1.ok, true);
    const r2 = applyCustomTierUpsert(r1.payload, tB, null);
    assert.equal(r2.ok, true);
    assert.deepEqual(r2.payload.map((x) => x.id), ['tier-a', 'tier-b']);

    // Duplicate case-insensitive ID on NEW row (previousId: null) MUST be rejected (never overwrite!).
    const dupNew = applyCustomTierUpsert(r2.payload, { ...tA, id: 'TIER-A' }, null, copyMod.COPY.zh);
    assert.equal(dupNew.ok, false);
    assert.match(dupNew.error, /已存在/);

    // Case-only rename of the SAME row (previousId: 'tier-a') is allowed in place.
    const caseRename = applyCustomTierUpsert(r2.payload, { ...tA, id: 'TIER-A' }, 'tier-a');
    assert.equal(caseRename.ok, true);
    assert.deepEqual(caseRename.payload.map((x) => x.id), ['TIER-A', 'tier-b']);

    // Rename colliding with another row is rejected.
    const dupRename = applyCustomTierUpsert(r2.payload, { ...tB, id: 'TIER-A' }, 'tier-b');
    assert.equal(dupRename.ok, false);

    // Rename in place preserves slot.
    const renamed = applyCustomTierUpsert(r2.payload, { ...tA, id: 'tier-a2' }, 'tier-a');
    assert.equal(renamed.ok, true);
    assert.deepEqual(renamed.payload.map((x) => x.id), ['tier-a2', 'tier-b']);

    // Delete only removes target row.
    const afterDel = applyCustomTierDelete(renamed.payload, 'tier-a2');
    assert.deepEqual(afterDel.map((x) => x.id), ['tier-b']);

    // syncCustomTierDraftsWithConfig returns same ref when unchanged.
    const drafts = createDraftsFromConfig([tA]);
    assert.equal(syncCustomTierDraftsWithConfig(drafts, [{ ...tA }]), drafts);
    const emptyDrafts = createDraftsFromConfig([]);
    assert.equal(syncCustomTierDraftsWithConfig(emptyDrafts, undefined), emptyDrafts);

    // React 19 scheduling defense: syncCustomTierDraftsWithConfig running BEFORE
    // markCustomTierDraftSaved must never produce duplicate rows (new row AND rename).
    const newRowDraft = [{
      rowKey: 'new-k1', id: 'tier-new', provider: 'p1', model: 'm1', preset: 'default',
      idLocked: false, isNew: true, savedSnapshot: null,
    }];
    const tNew = { id: 'tier-new', provider: 'p1', model: 'm1', preset: 'default' };
    const syncedWithPending = syncCustomTierDraftsWithConfig(newRowDraft, [tNew], undefined, new Map([['new-k1', 'tier-new']]));
    assert.equal(syncedWithPending.length, 1);
    assert.equal(syncedWithPending[0].rowKey, 'new-k1');
    assert.equal(syncedWithPending[0].isNew, false);

    // Even without pending map, markCustomTierDraftSaved deduplicates any synthesized row.
    const syncedNoPending = syncCustomTierDraftsWithConfig(newRowDraft, [tNew]);
    const dedupedNew = markCustomTierDraftSaved(syncedNoPending, 'new-k1', tNew);
    assert.equal(dedupedNew.length, 1);
    assert.equal(dedupedNew[0].rowKey, 'new-k1');

    // Rename scheduling order: sync before markCustomTierDraftSaved.
    const renameDraft = [{
      rowKey: 'ren-k1', id: 'tier-renamed', provider: 'p1', model: 'm1', preset: 'default',
      idLocked: true, isNew: false, savedSnapshot: tA,
    }];
    const tRen = { ...tA, id: 'tier-renamed' };
    const syncedRename = syncCustomTierDraftsWithConfig(renameDraft, [tRen], undefined, new Map([['ren-k1', 'tier-renamed']]));
    assert.equal(syncedRename.length, 1);
    assert.equal(syncedRename[0].rowKey, 'ren-k1');
    assert.equal(syncedRename[0].savedSnapshot?.id, 'tier-renamed');
    const dedupedRename = markCustomTierDraftSaved(syncCustomTierDraftsWithConfig(renameDraft, [tRen]), 'ren-k1', tRen);
    assert.equal(dedupedRename.length, 1);
    assert.equal(dedupedRename[0].rowKey, 'ren-k1');
  } finally {
    cCopy();
    cleanup();
  }
});

test('L-35 & I-04 copy.ts EN/ZH symmetry, no unused multimodal key, 25s timeout, PowerShell/argv[] hint, no full-width EN punctuation', async () => {
  const { mod, cleanup } = await bundleAndImport('src/client/copy.ts');
  try {
    const { COPY } = mod;
    assert.equal('multimodal' in COPY.zh, false);
    assert.equal('multimodal' in COPY.en, false);

    function assertKeysMatch(a, b, prefix = '') {
      const ka = Object.keys(a).sort();
      const kb = Object.keys(b).sort();
      assert.deepEqual(ka, kb, `key mismatch at ${prefix || 'root'}`);
      for (const k of ka) {
        const va = a[k];
        const vb = b[k];
        if (va && typeof va === 'object' && !Array.isArray(va)) {
          assertKeysMatch(va, vb, prefix ? `${prefix}.${k}` : k);
        }
      }
    }
    assertKeysMatch(COPY.zh, COPY.en);

    assert.match(COPY.zh.probeTimeout, /25s/);
    assert.match(COPY.en.probeTimeout, /25s/);
    assert.match(COPY.zh.cliFormHint, /PowerShell/i);
    assert.match(COPY.zh.cliFormHint, /argv\[\]/);
    assert.match(COPY.en.cliFormHint, /PowerShell/i);
    assert.match(COPY.en.cliFormHint, /argv\[\]/);

    // Ensure no English copy string OR function return carries full-width CJK punctuation.
    const FULLWIDTH_RE = /[\uFF01-\uFF5E\u3001-\u3011]/;
    const fnSamples = {
      confirmRestore: ['Codex'],
      timeoutInvalid: [60, 7200],
      loadPartialError: ['/config'],
      saveFailed: ['err'],
      probeSaveFailed: ['err'],
      cmdInvalidJson: ['vision', 'bad'],
      countParens: [3],
      emptyResponse: ['/config', 500],
      badJson: ['/jobs', 'html'],
      presetDefault: ['standard'],
      progressTip: ['5s', 1, 2, 3],
      confirmDeleteProvider: ['my-prov'],
      tierModelDefault: ['deepseek-v4-flash'],
      providersLoadFailed: ['err'],
      probeFailed: ['err'],
      customTiersLimitHint: [64],
      customTierConfirmDelete: ['tier-a'],
      customTierIdTooLong: [128],
      customTierIdDuplicate: ['tier-a'],
      customTierMaxExceeded: [64],
      hubDiscoveryHint: ['http://127.0.0.1:3080'],
      statusTitle: ['running'],
      orphanWriterGone: ['hub-1'],
      orphanVanished: ['5s'],
      procAliveBadgeTip: [1234],
      procKillTip: [1234],
      lockBadgeTip: [{ cwd: '/w', jobId: 'j1', backend: 'hub', startedAt: '2026-01-01' }],
      shardStale: [6],
      stalledTip: ['2m'],
      agyMigrationBadge: [2],
      agyMigrationHint: [['mcp(dsh-crew/dsh_run_worker)']],
      persistentIdleInvalid: [1, 1440],
      sessionsLoadFailed: ['err'],
      sessionTurns: [2],
      sessionWorktreeTip: ['/tmp/wt', '/repo'],
      sessionCloseConfirm: ['session-1'],
      sessionCloseDone: ['session-1'],
      sessionCloseFailed: ['err'],
      sessionTagTip: ['session-1', 1],
      sessionGroupTurns: [2],
      hubIdleInvalid: [0, 86400],
      hubBootInvalid: [1, 120],
    };
    function checkEnPunct(obj, prefix = '') {
      for (const [k, v] of Object.entries(obj)) {
        const p = prefix ? `${prefix}.${k}` : k;
        if (typeof v === 'string') {
          assert.equal(FULLWIDTH_RE.test(v), false, `EN copy ${p} has full-width punctuation: ${v}`);
        } else if (typeof v === 'function') {
          const sample = v(...(fnSamples[k] ?? ['x']));
          assert.equal(FULLWIDTH_RE.test(sample), false, `EN copy fn ${p}() has full-width punctuation: ${sample}`);
        } else if (v && typeof v === 'object' && !Array.isArray(v)) {
          checkEnPunct(v, p);
        }
      }
    }
    checkEnPunct(COPY.en);
  } finally {
    cleanup();
  }
});

test('H-17 / L-30 / M-45 / I-04 useCrewConfig validates drafts before clearing, rolls back only failed fields, removes fieldLocal, and manages notice timers', async () => {
  const { mod: copyMod, cleanup: c1 } = await bundleAndImport('src/client/copy.ts');
  let harness;
  const mockReactPlugin = {
    name: 'mock-react',
    setup(b) {
      b.onResolve({ filter: /^react$/ }, () => ({ path: 'mock-react', namespace: 'mock-react' }));
      b.onLoad({ filter: /.*/, namespace: 'mock-react' }, () => ({
        contents: `
          export const useState = (...a) => globalThis.__t3aHookHarness.fakeReact.useState(...a);
          export const useRef = (...a) => globalThis.__t3aHookHarness.fakeReact.useRef(...a);
          export const useCallback = (...a) => globalThis.__t3aHookHarness.fakeReact.useCallback(...a);
          export const useEffect = (...a) => globalThis.__t3aHookHarness.fakeReact.useEffect(...a);
        `,
        loader: 'js',
      }));
    },
  };
  const { mod: hookMod, cleanup: c2 } = await bundleAndImport('src/client/hooks/useCrewConfig.ts', {
    plugins: [mockReactPlugin],
  });
  try {
    const notices = [];
    const postQueue = [];
    const post = async (_path, body) => {
      const next = postQueue.shift();
      return next(body);
    };
    const setNotice = (msg) => notices.push(msg);
    harness = createHookHarness(hookMod.useCrewConfig, { copy: copyMod.COPY.en, post, setNotice });
    globalThis.__t3aHookHarness = harness;

    let api = harness.render();
    assert.equal('fieldLocal' in api, false, 'I-04: fieldLocal must be removed');
    api.setCommittedConfig({ ...SAMPLE_CONFIG });
    api = harness.render();

    // L-30: invalid drafts keep user input and show error for ALL 5+1 commit* handlers.
    api.setTimeoutDraft('99999');
    api = harness.render();
    api.commitTimeout();
    api = harness.render();
    assert.equal(api.timeoutDraft, '99999');
    assert.ok(api.timeoutError !== '');

    api.setIdleMinutesDraft('0');
    api = harness.render();
    api.commitIdleMinutes();
    api = harness.render();
    assert.equal(api.idleMinutesDraft, '0');
    assert.ok(api.idleMinutesError !== '');

    api.setHubIdleDraft('-5');
    api = harness.render();
    api.commitHubIdle();
    api = harness.render();
    assert.equal(api.hubIdleDraft, '-5');
    assert.ok(api.hubIdleError !== '');

    api.setHubBootDraft('999');
    api = harness.render();
    api.commitHubBoot();
    api = harness.render();
    assert.equal(api.hubBootDraft, '999');
    assert.ok(api.hubBootError !== '');

    api.setHubProfileDraft('../bad profile');
    api = harness.render();
    api.commitHubProfile();
    api = harness.render();
    assert.equal(api.hubProfileDraft, '../bad profile');
    assert.ok(api.hubProfileError !== '');

    api.setHubUrlDraft('http://evil.example:3080');
    api = harness.render();
    api.commitHubUrl();
    api = harness.render();
    assert.equal(api.hubUrlDraft, 'http://evil.example:3080');
    assert.ok(api.hubUrlError !== '');

    // H-17: rollback failed patch WITHOUT clobbering a concurrent newer field edit.
    let resolveFirst;
    let resolveSecond;
    postQueue.push(
      () => new Promise((_, rej) => { resolveFirst = () => rej(new Error('HTTP 400: bad profile')); }),
      (body) => new Promise((res) => { resolveSecond = () => res({ ok: true, config: { ...SAMPLE_CONFIG, ...body } }); }),
    );
    api.field('hub_profile', 'bad-val');
    api.field('mode', 'hub');
    api = harness.render();
    assert.equal(api.config.hub_profile, 'bad-val');
    assert.equal(api.config.mode, 'hub');

    await Promise.resolve();
    resolveFirst();
    await new Promise((r) => setTimeout(r, 15));
    api = harness.render();
    assert.equal(api.config.hub_profile, 'web', 'failed field must roll back');
    assert.equal(api.config.mode, 'hub', 'newer concurrent field edit must NOT be clobbered');
    assert.match(notices.at(-1) ?? '', /bad profile/);
    assert.equal(api.getFieldSaveError(['hub_profile']), 'HTTP 400: bad profile');

    await Promise.resolve();
    resolveSecond();
    await api.configSaveChainRef.current;
    api = harness.render();
    assert.equal(api.config.mode, 'hub');
    assert.equal(api.committedConfigRef.current.mode, 'hub');

    // H-17: commitHubProfile accepts leading underscore (matching src/hub-profile.mjs SSOT)
    // and rejects '..' without clearing the user's draft.
    postQueue.push(async (body) => ({ ok: true, config: { ...api.committedConfigRef.current, ...body } }));
    api.setHubProfileDraft('_valid_prof.1');
    api = harness.render();
    api.commitHubProfile();
    await api.configSaveChainRef.current;
    api = harness.render();
    assert.equal(api.hubProfileError, '');
    assert.equal(api.config.hub_profile, '_valid_prof.1');

    // H-17 same-field sequence: Patch A succeeds ('pro'), then Patch B fails ('flash')
    // -> rolls back to Patch A's committed value ('pro'), NOT original 'flash'!
    let resA;
    let rejB;
    postQueue.push(
      (body) => new Promise((res) => { resA = () => res({ ok: true, config: { ...api.committedConfigRef.current, ...body } }); }),
      () => new Promise((_, rej) => { rejB = () => rej(new Error('HTTP 500: boom')); }),
    );
    api.field('default_tier', 'pro');
    api.field('default_tier', 'flash');
    api = harness.render();
    assert.equal(api.config.default_tier, 'flash', 'optimistic value reflects latest patch B');
    const pendingBeforeSettle = api.getPendingFieldSeqs(['default_tier']);
    assert.ok(typeof pendingBeforeSettle.default_tier === 'number');

    await Promise.resolve();
    resA();
    await new Promise((r) => setTimeout(r, 15));
    api = harness.render();
    assert.equal(api.committedConfigRef.current.default_tier, 'pro');
    assert.equal(api.config.default_tier, 'flash', 'pending patch B stays visible until settled');

    await Promise.resolve();
    rejB();
    await api.configSaveChainRef.current;
    api = harness.render();
    assert.equal(api.config.default_tier, 'pro', 'patch B failure rolls back to patch A committed value');
    assert.equal(api.getFailedFieldErrorForSeqs(pendingBeforeSettle), 'HTTP 500: boom');
    assert.deepEqual(api.getPendingFieldSeqs(['default_tier']), {});

    // H-17 same-field sequence: Patch A fails, Patch B succeeds -> Patch A failure must NOT revert Patch B!
    let rejSameA;
    let resSameB;
    postQueue.push(
      () => new Promise((_, rej) => { rejSameA = () => rej(new Error('HTTP 400: rejected A')); }),
      (body) => new Promise((res) => { resSameB = () => res({ ok: true, config: { ...api.committedConfigRef.current, ...body } }); }),
    );
    api.field('default_effort', 'off');
    api.field('default_effort', 'max');
    api = harness.render();
    await Promise.resolve();
    rejSameA();
    await new Promise((r) => setTimeout(r, 15));
    api = harness.render();
    assert.equal(api.config.default_effort, 'max', 'superseded patch A failure must not revert patch B');
    assert.equal(api.getFieldSaveError(['default_effort']), null);
    await Promise.resolve();
    resSameB();
    await api.configSaveChainRef.current;
    api = harness.render();
    assert.equal(api.config.default_effort, 'max');

    // M-45: unmount clears pending saved notice timer cleanly.
    harness.unmount();
  } finally {
    delete globalThis.__t3aHookHarness;
    c1();
    c2();
  }
});

test('L-25 agyPermissionMode dead export is removed from agy-permissions-view.ts', async () => {
  const { mod, cleanup } = await bundleAndImport('src/client/agy-permissions-view.ts');
  try {
    assert.equal('agyPermissionMode' in mod, false);
    assert.equal(typeof mod.agyPermissionRulesFor, 'function');
  } finally {
    cleanup();
  }
});

test('SSR checks: CustomSelect (M-44), IntegrationsSection (H-18/L-33/M-46), MultimodalCard (M-41/M-46), ActiveSessionsPanel & PersistentSessionsCard (L-34), JobsBoard (L-31), WorkspaceGroup (M-40)', async () => {
  const { mod: copyMod, cleanup: cCopy } = await bundleAndImport('src/client/copy.ts');
  const { mod: selectMod, cleanup: cSel } = await bundleAndImport('src/client/components/CustomSelect.tsx');
  const { mod: intMod, cleanup: cInt } = await bundleAndImport('src/client/components/IntegrationsSection.tsx');
  const { mod: mmMod, cleanup: cMm } = await bundleAndImport('src/client/components/MultimodalCard.tsx');
  const { mod: sessMod, cleanup: cSess } = await bundleAndImport('src/client/components/ActiveSessionsPanel.tsx');
  const { mod: psMod, cleanup: cPs } = await bundleAndImport('src/client/components/PersistentSessionsCard.tsx');
  const { mod: jbMod, cleanup: cJb } = await bundleAndImport('src/client/components/JobsBoard.tsx');
  const { mod: wgMod, cleanup: cWg } = await bundleAndImport('src/client/components/WorkspaceGroup.tsx');
  const { mod: rhMod, cleanup: cRh } = await bundleAndImport('src/client/components/RuntimeHubCard.tsx');
  const { mod: ctMod, cleanup: cCt } = await bundleAndImport('src/client/components/CustomTiersSection.tsx');

  try {
    const copy = copyMod.COPY.en;

    // CustomSelect ARIA + disabled.
    const selHtml = renderToStaticMarkup(React.createElement(selectMod.CustomSelect, {
      value: 'a',
      options: [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }],
      onChange: () => {},
      disabled: true,
    }));
    assert.match(selHtml, /role="combobox"/);
    assert.match(selHtml, /aria-haspopup="listbox"/);
    assert.match(selHtml, /aria-expanded="false"/);
    assert.match(selHtml, /aria-disabled="true"/);
    assert.match(selHtml, /disabled=""/);
    assert.match(selHtml, /type="button"/);

    // IntegrationsSection: null status must NOT claim "not installed" (H-18).
    const nullStatusHtml = renderToStaticMarkup(React.createElement(intMod.IntegrationsSection, {
      copy, status: null, busy: false, act: async () => {},
      agyAllowSafe: true, setAgyAllowSafe: () => {},
      agyAllowDispatch: false, setAgyAllowDispatch: () => {},
      agyCopyState: null, copyAgyRules: async () => {},
    }));
    assert.equal(nullStatusHtml.includes(copy.notInstalled), false);

    // IntegrationsSection: migrationPending + busy disables checkboxes (L-33).
    const migHtml = renderToStaticMarkup(React.createElement(intMod.IntegrationsSection, {
      copy,
      status: {
        claude: { installed: true, hud: false },
        codex: { installed: false },
        grok: { installed: false },
        agy: {
          installed: true,
          permissions: {
            mode: 'custom',
            allowSafe: true,
            allowDispatch: false,
            legacyRules: ['mcp(dsh-crew/dsh_run_worker)'],
            migrationPending: true,
          },
        },
      },
      busy: true,
      act: async () => {},
      agyAllowSafe: true, setAgyAllowSafe: () => {},
      agyAllowDispatch: false, setAgyAllowDispatch: () => {},
      agyCopyState: null, copyAgyRules: async () => {},
    }));
    assert.match(migHtml, /legacy rules \(1\)/);
    assert.match(migHtml, /dsh_run_worker/);
    assert.match(migHtml, /type="checkbox"[^>]*disabled=""/);

    // MultimodalCard: argv[] command must render cleanly with vision+image-gen chips (M-41).
    const mmCfg = {
      config: {
        ...SAMPLE_CONFIG,
        custom_providers: [{
          id: 'argv-cli',
          name: 'Argv CLI',
          type: 'cli',
          vision_command: ['mycli', 'see', '{image}'],
          imagegen_command: ['mycli', 'gen', '{prompt}', '{output}'],
        }],
      },
      setConfig: () => {},
      applyPatch: async () => ({ ok: true }),
      field: () => {},
    };
    const mmHtml = renderToStaticMarkup(React.createElement(mmMod.MultimodalCard, {
      copy, cfg: mmCfg, busy: false, setBusy: () => {}, setNotice: () => {},
      get: async () => ({ ok: true }), post: async () => ({ ok: true }),
    }));
    assert.match(mmHtml, /Argv CLI/);
    assert.match(mmHtml, />vision</);
    assert.match(mmHtml, />image-gen</);

    // ActiveSessionsPanel: colgroup + disabled refresh while loading (L-34).
    const sessHtml = renderToStaticMarkup(React.createElement(sessMod.ActiveSessionsPanel, {
      copy,
      sessions: [{ session_id: 'session-12345678-aaaa', cwd: '/w/a', status: 'idle', turns: 2 }],
      sessionsLoaded: true,
      sessionsLoading: true,
      sessionsError: '',
      sessionCloseError: '',
      setSessionCloseError: () => {},
      closingSessions: {},
      refreshSessions: async () => {},
      closeSession: async () => {},
    }));
    assert.match(sessHtml, /<colgroup>/);
    assert.match(sessHtml, /<button[^>]*disabled=""[^>]*title="Refresh the session list"/);

    // PersistentSessionsCard: child controls disabled when persistent_sessions=false (L-34).
    const psHtml = renderToStaticMarkup(React.createElement(psMod.PersistentSessionsCard, {
      copy,
      cfg: {
        config: { ...SAMPLE_CONFIG, persistent_sessions: false },
        field: () => {},
        idleMinutesDraft: null, setIdleMinutesDraft: () => {},
        idleMinutesError: '', setIdleMinutesError: () => {},
        idleMinutesSaved: 30, commitIdleMinutes: () => {},
      },
    }));
    assert.equal((psHtml.match(/disabled=""/g) ?? []).length >= 2, true);

    // JobsBoard: missing turn/step + invalid startedAt never prints NaNs (L-31).
    const jbHtml = renderToStaticMarkup(React.createElement(jbMod.JobsBoard, {
      copy,
      jobs: [{ id: 'job-1-x', status: 'running', startedAt: 'bad-date', cwd: '/w/a', task: 'hello' }],
      jobsLoaded: true,
      ghosts: {},
      procProbe: {},
      killing: {},
      dismissGhost: () => {},
      killGhostProc: async () => {},
    }));
    assert.equal(jbHtml.includes('NaNs'), false);
    assert.match(jbHtml, /-\s+-\.-\s+-t/);

    // WorkspaceGroup: renders active + finished turns of same session without duplicate keys (M-40).
    const prevWin = globalThis.window;
    const fakeWs = makeFakeWindowStorage();
    globalThis.window = fakeWs.window;
    try {
      const sid = 'session-same-1111';
      // Compute the real workspaceKey for /w/a so finished section starts expanded.
      const { mod: jvMod, cleanup: cJv } = await bundleAndImport('src/client/jobs-view.ts');
      try {
        fakeWs.window.localStorage.setItem(`dsh-crew.settings.collapse.finished-jobs.${jvMod.workspaceKey('/w/a')}`, '0');
      } finally {
        cJv();
      }
      const wgHtml = renderToStaticMarkup(React.createElement(
        'table',
        null,
        React.createElement(
          'tbody',
          null,
          React.createElement(wgMod.WorkspaceGroup, {
            group: {
              cwd: '/w/a',
              jobs: [
                { id: 't1', status: 'running', persistent: true, sessionId: sid, turnIndex: 1, cwd: '/w/a' },
                { id: 't2', status: 'done', persistent: true, sessionId: sid, turnIndex: 2, cwd: '/w/a' },
              ],
            },
            locks: [],
            copy,
            renderRow: (j) => React.createElement('tr', { key: j.id }, React.createElement('td', null, j.id)),
          }),
        ),
      ));
      assert.match(wgHtml, /\(2\)/);
      assert.equal(wgHtml.includes('（'), false);
      assert.match(wgHtml, /<td>t1<\/td>/);
      assert.match(wgHtml, /<td>t2<\/td>/);
    } finally {
      globalThis.window = prevWin;
    }

    // CustomTiersSection: 0-model provider renders placeholder instead of blank select (L-32).
    const ctHtml = renderToStaticMarkup(React.createElement(ctMod.CustomTiersSection, {
      copy,
      customTiers: [{ id: 'empty-tier', provider: 'empty-prov', model: '', preset: 'default' }],
      presetOptions: [{ value: 'default', label: 'default' }],
      providerCatalog: [{ id: 'empty-prov', name: 'Empty', models: [] }],
      tierProbe: {},
      saveCustomTiers: async () => ({ ok: true }),
      runCustomTierProbe: () => {},
      clearCustomTierProbe: () => {},
    }));
    assert.match(ctHtml, /No models available/);

    // RuntimeHubCard: renders inline hubUrlError (H-17).
    const rhHtml = renderToStaticMarkup(React.createElement(rhMod.RuntimeHubCard, {
      copy,
      cfg: {
        config: { ...SAMPLE_CONFIG, hub_url: 'http://127.0.0.1:4099' },
        hubUrl: 'http://127.0.0.1:3080',
        field: () => {},
        hubIdleDraft: null, setHubIdleDraft: () => {}, hubIdleError: '', setHubIdleError: () => {}, hubIdleSaved: 300, commitHubIdle: () => {},
        hubProfileDraft: null, setHubProfileDraft: () => {}, hubProfileError: '', setHubProfileError: () => {}, hubProfileSaved: 'web', commitHubProfile: () => {},
        hubBootDraft: null, setHubBootDraft: () => {}, hubBootError: '', setHubBootError: () => {}, hubBootSaved: 60, commitHubBoot: () => {},
        hubUrlDraft: 'http://evil.com', setHubUrlDraft: () => {}, hubUrlError: copy.hubUrlInvalid, setHubUrlError: () => {}, hubUrlSaved: 'http://127.0.0.1:4099', commitHubUrl: () => {},
      },
    }));
    assert.match(rhHtml, /loopback http\(s\) URL/);
  } finally {
    cCopy(); cSel(); cInt(); cMm(); cSess(); cPs(); cJb(); cWg(); cRh(); cCt();
  }
});

test('Static invariants: explicit type="button" (M-46), no <button> inside <label> (L-34), relative same-origin fetches (I-07), distinct session-head slice keys (M-40)', () => {
  const tsxFiles = collectFiles(join(ROOT, 'src', 'client'), '.tsx');
  for (const file of tsxFiles) {
    const src = readFileSync(file, 'utf8');
    // Every <button> must declare explicit type="button".
    const buttons = src.match(/<button\b[^>]*>/gs) ?? [];
    for (const tag of buttons) {
      assert.match(tag, /type="button"/, `${file} has <button> missing type="button": ${tag}`);
    }
    // No <button> nested inside <label>...</label>.
    const labels = src.match(/<label\b[\s\S]*?<\/label>/g) ?? [];
    for (const block of labels) {
      assert.equal(/<button\b/.test(block), false, `${file} nests <button> inside <label>`);
    }
  }

  // I-07: every fetch in src/client stays on relative API / withLang with credentials: 'same-origin'.
  const indexSrc = readFileSync(join(ROOT, 'src', 'client', 'index.tsx'), 'utf8');
  assert.match(indexSrc, /dsh-app:\/\/app/);
  assert.equal(/fetch\(\s*hubUrl/.test(indexSrc), false);
  const wgSrc = readFileSync(join(ROOT, 'src', 'client', 'components', 'WorkspaceGroup.tsx'), 'utf8');
  assert.match(wgSrc, /session-head:\$\{sliceKey\}:\$\{sid\}/);
});

test('M-38 & M-44 CustomSelect real capture-phase Escape blocks row revert, trigger/label toggle has no bounce, keyboard nav, scroll/resize close, and disabled', async () => {
  const mockReactPlugin = {
    name: 'mock-react-select',
    setup(b) {
      b.onResolve({ filter: /^react$/ }, () => ({ path: 'mock-react-select', namespace: 'mock-react-select' }));
      b.onLoad({ filter: /.*/, namespace: 'mock-react-select' }, () => ({
        contents: `
          export const useState = (...a) => globalThis.__t3aSelectHarness.fakeReact.useState(...a);
          export const useRef = (...a) => globalThis.__t3aSelectHarness.fakeReact.useRef(...a);
          export const useCallback = (...a) => globalThis.__t3aSelectHarness.fakeReact.useCallback(...a);
          export const useEffect = (...a) => globalThis.__t3aSelectHarness.fakeReact.useEffect(...a);
          export const useId = (...a) => globalThis.__t3aSelectHarness.fakeReact.useId(...a);
        `,
        loader: 'js',
      }));
      b.onResolve({ filter: /^react-dom$/ }, () => ({ path: 'mock-react-dom-select', namespace: 'mock-react-dom-select' }));
      b.onLoad({ filter: /.*/, namespace: 'mock-react-dom-select' }, () => ({
        contents: `
          export const createPortal = (node) => ({ __portal: true, children: node });
        `,
        loader: 'js',
      }));
    },
  };
  const { mod, cleanup } = await bundleAndImport('src/client/components/CustomSelect.tsx', {
    plugins: [mockReactPlugin],
  });

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  try {
    const winListeners = { capture: new Map(), bubble: new Map() };
    const docListeners = { capture: new Map(), bubble: new Map() };
    const addL = (bucket, type, fn, cap) => {
      const m = cap ? bucket.capture : bucket.bubble;
      if (!m.has(type)) m.set(type, new Set());
      m.get(type).add(fn);
    };
    const remL = (bucket, type, fn, cap) => {
      const m = cap ? bucket.capture : bucket.bubble;
      m.get(type)?.delete(fn);
    };

    let triggerFocused = false;
    const labelTextNode = { kind: 'label-text' };
    const labelEl = { contains: (n) => n === labelTextNode || n === triggerEl };
    const outsideNode = { kind: 'outside' };
    const optionNode = { kind: 'option' };
    const menuEl = { contains: (n) => n === menuEl || n === optionNode };
    const triggerEl = {
      contains: (n) => n === triggerEl,
      closest: (sel) => (sel === 'label' ? labelEl : null),
      labels: [labelEl],
      getBoundingClientRect: () => ({ left: 100, top: 200, bottom: 230, width: 160 }),
      focus: () => { triggerFocused = true; },
    };

    globalThis.window = {
      innerWidth: 1024,
      innerHeight: 768,
      addEventListener: (t, fn, cap) => addL(winListeners, t, fn, Boolean(cap)),
      removeEventListener: (t, fn, cap) => remL(winListeners, t, fn, Boolean(cap)),
    };
    globalThis.document = {
      body: { kind: 'body' },
      addEventListener: (t, fn, cap) => addL(docListeners, t, fn, Boolean(cap)),
      removeEventListener: (t, fn, cap) => remL(docListeners, t, fn, Boolean(cap)),
    };

    const changes = [];
    const options = [
      { value: 'a', label: 'Alpha' },
      { value: 'b', label: 'Beta' },
      { value: 'c', label: 'Gamma' },
    ];
    let currentProps = { value: 'a', options, onChange: (v) => changes.push(v), disabled: false };
    const harness = createHookHarness((p) => mod.CustomSelect(p), currentProps);
    globalThis.__t3aSelectHarness = harness;

    const getParts = (tree) => {
      const kids = tree.props.children;
      const btn = kids[0];
      const portal = kids[1] || null;
      const btnRef = btn?.props?.ref;
      const menuRef = portal?.children?.props?.ref;
      if (btnRef && typeof btnRef === 'object') btnRef.current = triggerEl;
      if (menuRef && typeof menuRef === 'object') menuRef.current = menuEl;
      return { btn, portal };
    };

    // 1. Open menu via trigger click.
    let tree = harness.render(currentProps);
    let { btn, portal } = getParts(tree);
    assert.equal(portal, null);
    btn.props.onClick();
    tree = harness.render(currentProps);
    ({ btn, portal } = getParts(tree));
    assert.ok(portal !== null, 'menu should open on trigger click');
    assert.equal(btn.props['aria-expanded'], true);

    // 2. M-38 CRITICAL: real DOM capture Escape on window stops propagation BEFORE row onKeyDown revert!
    let rowReverted = false;
    let escStopped = false;
    let escPrevented = false;
    const escEvent = {
      key: 'Escape',
      preventDefault: () => { escPrevented = true; },
      stopPropagation: () => { escStopped = true; },
    };
    for (const fn of [...(winListeners.capture.get('keydown') ?? [])]) fn(escEvent);
    if (!escStopped) {
      // Simulates React root -> CustomTiersSection row onKeyDown bubble phase
      rowReverted = true;
    }
    tree = harness.render(currentProps);
    ({ btn, portal } = getParts(tree));
    assert.equal(escPrevented, true);
    assert.equal(escStopped, true);
    assert.equal(rowReverted, false, 'Escape inside open CustomSelect must NEVER trigger CustomTiersSection row revert');
    assert.equal(portal, null, 'menu must close on Escape');
    assert.equal(triggerFocused, true, 'Escape must refocus trigger');

    // 3. M-44 trigger re-click toggles closed without bounce (mousedown + click).
    btn.props.onClick(); // open
    tree = harness.render(currentProps);
    ({ btn, portal } = getParts(tree));
    assert.ok(portal !== null);
    for (const fn of [...(docListeners.bubble.get('mousedown') ?? [])]) fn({ target: triggerEl });
    btn.props.onClick();
    tree = harness.render(currentProps);
    ({ btn, portal } = getParts(tree));
    assert.equal(portal, null, 'clicking trigger while open must toggle closed with zero bounce');

    // 4. M-44 wrapping <label> click also toggles closed without bounce!
    btn.props.onClick(); // open
    tree = harness.render(currentProps);
    ({ btn, portal } = getParts(tree));
    assert.ok(portal !== null);
    for (const fn of [...(docListeners.bubble.get('mousedown') ?? [])]) fn({ target: labelTextNode });
    btn.props.onClick(); // native <label> click forwards to trigger <button>
    tree = harness.render(currentProps);
    ({ btn, portal } = getParts(tree));
    assert.equal(portal, null, 'clicking wrapping <label> while open must toggle closed without bounce');

    // 5. M-44 keyboard navigation: ArrowDown opens, ArrowDown/End/Home/ArrowUp move activeIndex, Enter selects.
    const mkKey = (key) => {
      let stopped = false;
      let prevented = false;
      return {
        key,
        preventDefault: () => { prevented = true; },
        stopPropagation: () => { stopped = true; },
        get stopped() { return stopped; },
        get prevented() { return prevented; },
      };
    };
    btn.props.onKeyDown(mkKey('ArrowDown'));
    tree = harness.render(currentProps);
    ({ btn, portal } = getParts(tree));
    assert.ok(portal !== null, 'ArrowDown opens closed menu');
    assert.match(btn.props['aria-activedescendant'], /-opt-0$/);

    btn.props.onKeyDown(mkKey('ArrowDown'));
    tree = harness.render(currentProps);
    ({ btn } = getParts(tree));
    assert.match(btn.props['aria-activedescendant'], /-opt-1$/);

    btn.props.onKeyDown(mkKey('End'));
    tree = harness.render(currentProps);
    ({ btn } = getParts(tree));
    assert.match(btn.props['aria-activedescendant'], /-opt-2$/);

    btn.props.onKeyDown(mkKey('Home'));
    tree = harness.render(currentProps);
    ({ btn } = getParts(tree));
    assert.match(btn.props['aria-activedescendant'], /-opt-0$/);

    btn.props.onKeyDown(mkKey('ArrowUp'));
    tree = harness.render(currentProps);
    ({ btn } = getParts(tree));
    assert.match(btn.props['aria-activedescendant'], /-opt-2$/);

    btn.props.onKeyDown(mkKey('Enter'));
    tree = harness.render(currentProps);
    ({ btn, portal } = getParts(tree));
    assert.deepEqual(changes, ['c']);
    assert.equal(portal, null);

    // 6. Scroll inside menu keeps menu open; external scroll & resize close it.
    btn.props.onClick();
    tree = harness.render(currentProps);
    ({ btn, portal } = getParts(tree));
    assert.ok(portal !== null);
    for (const fn of [...(winListeners.capture.get('scroll') ?? [])]) fn({ target: optionNode });
    tree = harness.render(currentProps);
    ({ portal } = getParts(tree));
    assert.ok(portal !== null, 'scrolling inside listbox must keep menu open');

    for (const fn of [...(winListeners.capture.get('scroll') ?? [])]) fn({ target: outsideNode });
    tree = harness.render(currentProps);
    ({ btn, portal } = getParts(tree));
    assert.equal(portal, null, 'scrolling outside listbox must close menu');

    btn.props.onClick();
    tree = harness.render(currentProps);
    ({ portal } = getParts(tree));
    assert.ok(portal !== null);
    for (const fn of [...(winListeners.bubble.get('resize') ?? [])]) fn();
    tree = harness.render(currentProps);
    ({ btn, portal } = getParts(tree));
    assert.equal(portal, null, 'window resize must close menu');

    // 7. Disabled closes open menu and blocks reopening.
    btn.props.onClick();
    tree = harness.render(currentProps);
    ({ portal } = getParts(tree));
    assert.ok(portal !== null);
    currentProps = { ...currentProps, disabled: true };
    tree = harness.render(currentProps);
    tree = harness.render(currentProps);
    ({ btn, portal } = getParts(tree));
    assert.equal(portal, null, 'switching to disabled must close open menu');
    btn.props.onClick();
    tree = harness.render(currentProps);
    ({ portal } = getParts(tree));
    assert.equal(portal, null, 'disabled select must not open');

    harness.unmount();
  } finally {
    delete globalThis.__t3aSelectHarness;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    cleanup();
  }
});

test('M-43 apply(ctx) guards post-dispose fetch (zero zombie slot) and defers badge re-registration while WorkersPanel is mounted', async () => {
  const { mod, cleanup } = await bundleAndImport('src/client/index.tsx');
  const prevFetch = globalThis.fetch;
  const prevDocument = globalThis.document;
  try {
    globalThis.document = { visibilityState: 'visible' };

    // Case 1: in-flight fetch settles AFTER plugin teardown -> NEVER re-registers zombie slot.
    let resolveLateFetch;
    let abortedSignal = null;
    globalThis.fetch = (_url, init) => {
      abortedSignal = init?.signal ?? null;
      return new Promise((res) => {
        resolveLateFetch = () => res(new Response(JSON.stringify({
          ok: true,
          jobs: [{ id: 'j1', status: 'running', originWriterAlive: true }],
        }), { status: 200 }));
      });
    };

    let registerCalls = 0;
    let disposeCalls = 0;
    let slotCleanup = null;
    const mockCtx1 = {
      on: () => () => {},
      locale: { getLocale: () => ({ active: 'en' }) },
      slots: {
        inject: (_name, cb) => { slotCleanup = cb(); },
        register: () => {
          registerCalls += 1;
          return () => { disposeCalls += 1; };
        },
      },
    };
    mod.apply(mockCtx1);
    assert.equal(registerCalls, 1);
    slotCleanup(); // plugin teardown while fetch is still in flight
    assert.equal(disposeCalls, 1);
    assert.equal(abortedSignal?.aborted, true, 'teardown must abort in-flight badge poll');
    resolveLateFetch();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(registerCalls, 1, 'late fetch after teardown must NEVER register a zombie slot');

    // Case 2: live badge update when panel is NOT mounted vs deferred while panel IS mounted.
    let fetchCount = 0;
    globalThis.fetch = async () => {
      fetchCount += 1;
      return new Response(JSON.stringify({
        ok: true,
        jobs: [
          { id: 'j1', status: 'running', originWriterAlive: true },
          { id: 'j2', status: 'running', originWriterAlive: true },
          { id: 'j3', status: 'running', originWriterAlive: false }, // orphan: excluded
        ],
      }), { status: 200 });
    };
    let latestSpec = null;
    let latestRender = null;
    let reg2 = 0;
    let disp2 = 0;
    let cleanup2 = null;
    const mockCtx2 = {
      on: () => () => {},
      locale: { getLocale: () => ({ active: 'en' }) },
      slots: {
        inject: (_name, cb) => { cleanup2 = cb(); },
        register: (spec, render) => {
          reg2 += 1;
          latestSpec = spec;
          latestRender = render;
          return () => { disp2 += 1; };
        },
      },
    };
    mod.apply(mockCtx2);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fetchCount, 1);
    assert.equal(reg2, 2, 'when panel is unmounted, runningCount change updates sidebar badge');
    assert.equal(disp2, 1);
    assert.equal(latestSpec.label(), 'DSH Crew X ❷');

    // Simulate WorkersPanel mounted -> runningCount changes MUST NOT trigger dispose()/register() mid-edit!
    const el = latestRender();
    const badgeBridge = el.props.badgeBridge;
    assert.ok(badgeBridge, 'WorkersPanel receives badgeBridge');
    const detach = badgeBridge.onPanelMount();
    badgeBridge.reportRunningCount(3);
    assert.equal(reg2, 2, 'slot must NOT re-register while WorkersPanel is mounted');
    assert.equal(disp2, 1);

    // Once WorkersPanel unmounts, deferred badge sync flushes via microtask.
    detach();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(reg2, 3, 'deferred badge sync flushes cleanly after WorkersPanel unmounts');
    assert.equal(latestSpec.label(), 'DSH Crew X ❸');

    cleanup2();
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.document = prevDocument;
    cleanup();
  }
});

test('H-19 & H-17 concurrent custom_tiers rollback + probeBinding commit-aware gating', async () => {
  const { mod: copyMod, cleanup: c1 } = await bundleAndImport('src/client/copy.ts');
  const { mod: tbMod, cleanup: c2 } = await bundleAndImport('src/client/tier-binding-view.ts');
  const mockReactPlugin = {
    name: 'mock-react-h19',
    setup(b) {
      b.onResolve({ filter: /^react$/ }, () => ({ path: 'mock-react-h19', namespace: 'mock-react-h19' }));
      b.onLoad({ filter: /.*/, namespace: 'mock-react-h19' }, () => ({
        contents: `
          export const useState = (...a) => globalThis.__t3aH19Harness.fakeReact.useState(...a);
          export const useRef = (...a) => globalThis.__t3aH19Harness.fakeReact.useRef(...a);
          export const useCallback = (...a) => globalThis.__t3aH19Harness.fakeReact.useCallback(...a);
          export const useEffect = (...a) => globalThis.__t3aH19Harness.fakeReact.useEffect(...a);
        `,
        loader: 'js',
      }));
    },
  };
  const { mod: hookMod, cleanup: c3 } = await bundleAndImport('src/client/hooks/useCrewConfig.ts', {
    plugins: [mockReactPlugin],
  });
  try {
    const postQueue = [];
    const post = async (_path, body) => postQueue.shift()(body);
    const harness = createHookHarness(hookMod.useCrewConfig, {
      copy: copyMod.COPY.en,
      post,
      setNotice: () => {},
    });
    globalThis.__t3aH19Harness = harness;
    let api = harness.render();
    api.setCommittedConfig({ ...SAMPLE_CONFIG, custom_tiers: [] });
    api = harness.render();

    // Simulate concurrent saveCustomTiers (Call 1 succeeds saving tierA; Call 2 fails HTTP 500):
    // config.custom_tiers MUST reconcile to [tierA] (committedConfigRef), never stay stuck at [].
    const tierA = { id: 'tier-a', provider: 'p1', model: 'm1', preset: 'default' };
    const tierB = { id: 'tier-b', provider: 'p2', model: 'm2', preset: 'default' };
    let resolveCall1;
    let rejectCall2;
    postQueue.push(
      (body) => new Promise((res) => { resolveCall1 = () => res({ ok: true, config: { ...api.committedConfigRef.current, ...body } }); }),
      () => new Promise((_, rej) => { rejectCall2 = () => rej(new Error('HTTP 500: disk full')); }),
    );

    const runSerializedCustomTier = (builder) => {
      const seq = ++api.patchSeqRef.current;
      api.fieldSeqRef.current.custom_tiers = seq;
      api.inFlightSeqsRef.current.add(seq);
      const run = api.configSaveChainRef.current.then(async () => {
        try {
          const built = builder(api.committedConfigRef.current?.custom_tiers ?? []);
          if (!built.ok) {
            if (api.fieldSeqRef.current.custom_tiers === seq) {
              api.failedFieldErrorsRef.current.custom_tiers = { seq, error: built.error };
            }
            api.rollbackFields({ custom_tiers: [] }, seq);
            return;
          }
          const r = await post('/config', { custom_tiers: built.payload });
          if (r.ok && r.config) {
            if (api.fieldSeqRef.current.custom_tiers === seq) {
              delete api.failedFieldErrorsRef.current.custom_tiers;
            }
            api.setCommittedConfig(r.config, seq);
          }
        } catch (e) {
          if (api.fieldSeqRef.current.custom_tiers === seq) {
            api.failedFieldErrorsRef.current.custom_tiers = { seq, error: e.message };
          }
          api.rollbackFields({ custom_tiers: [] }, seq);
        } finally {
          api.inFlightSeqsRef.current.delete(seq);
        }
      });
      api.configSaveChainRef.current = run;
      return run;
    };

    const p1 = runSerializedCustomTier((c) => tbMod.applyCustomTierUpsert(c, tierA, null));
    const p2 = runSerializedCustomTier((c) => tbMod.applyCustomTierUpsert(c, tierB, null));
    await Promise.resolve();
    resolveCall1();
    await p1;
    api = harness.render();
    assert.deepEqual(api.committedConfigRef.current.custom_tiers, [tierA]);

    await Promise.resolve();
    rejectCall2();
    await p2;
    api = harness.render();
    assert.deepEqual(api.committedConfigRef.current.custom_tiers, [tierA]);
    assert.deepEqual(api.config.custom_tiers, [tierA], 'failed concurrent Call 2 must reconcile config.custom_tiers to Call 1 committed state');

    // H-17 probe gating: after Call 2 failed, no save is in flight (getPendingFieldSeqs === {}).
    // Tier A IS in committedConfig -> probing Tier A is allowed; Tier B is NOT in committedConfig -> blocked!
    assert.deepEqual(api.getPendingFieldSeqs(['custom_tiers']), {});
    assert.equal(api.getFieldSaveError(['custom_tiers']), 'HTTP 500: disk full');
    assert.equal(api.committedConfigRef.current.custom_tiers.some((t) => t.provider === 'p1' && t.model === 'm1'), true);
    assert.equal(api.committedConfigRef.current.custom_tiers.some((t) => t.provider === 'p2' && t.model === 'm2'), false);

    harness.unmount();
  } finally {
    delete globalThis.__t3aH19Harness;
    c1();
    c2();
    c3();
  }
});

test('M-41 & M-46 MultimodalCard argv[] edit/save preserves spaces & commas, reconciles orphaned vision_provider, and keeps refresh local without touching global busy', async () => {
  const { mod: copyMod, cleanup: c1 } = await bundleAndImport('src/client/copy.ts');
  const mockReactPlugin = {
    name: 'mock-react-mm',
    setup(b) {
      b.onResolve({ filter: /^react$/ }, () => ({ path: 'mock-react-mm', namespace: 'mock-react-mm' }));
      b.onLoad({ filter: /.*/, namespace: 'mock-react-mm' }, () => ({
        contents: `
          export const useState = (...a) => globalThis.__t3aMmHarness.fakeReact.useState(...a);
          export const useRef = (...a) => globalThis.__t3aMmHarness.fakeReact.useRef(...a);
          export const useCallback = (...a) => globalThis.__t3aMmHarness.fakeReact.useCallback(...a);
          export const useEffect = (...a) => globalThis.__t3aMmHarness.fakeReact.useEffect(...a);
          export const useId = (...a) => globalThis.__t3aMmHarness.fakeReact.useId(...a);
        `,
        loader: 'js',
      }));
      b.onResolve({ filter: /^react-dom$/ }, () => ({ path: 'mock-react-dom-mm', namespace: 'mock-react-dom-mm' }));
      b.onLoad({ filter: /.*/, namespace: 'mock-react-dom-mm' }, () => ({
        contents: 'export const createPortal = (node) => node;',
        loader: 'js',
      }));
    },
  };
  const { mod: mmMod, cleanup: c2 } = await bundleAndImport('src/client/components/MultimodalCard.tsx', {
    plugins: [mockReactPlugin],
  });

  function findButtons(node, out = []) {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) {
      for (const n of node) findButtons(n, out);
      return out;
    }
    if (node.type === 'button') out.push(node);
    if (node.props?.children) findButtons(node.props.children, out);
    if (node.props?.fields) findButtons(node.props.fields, out);
    return out;
  }

  function findInputs(node, out = []) {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) {
      for (const n of node) findInputs(n, out);
      return out;
    }
    if (node.type === 'input') out.push(node);
    if (node.props?.children) findInputs(node.props.children, out);
    if (node.props?.fields) findInputs(node.props.fields, out);
    return out;
  }

  try {
    const argvVision = ['C:\\Program Files\\my cli\\see.exe', '--tags,a,b', '{image}', '{question}'];
    const argvImg = ['my cli', '--out,png', '{prompt}', '{output}'];
    let configState = {
      ...SAMPLE_CONFIG,
      vision_provider: 'argv-cli',
      vision_model: 'm1',
      imagegen_provider: 'argv-cli',
      custom_providers: [{
        id: 'argv-cli',
        name: 'Argv CLI',
        type: 'cli',
        models: ['m1'],
        vision_command: argvVision,
        imagegen_command: argvImg,
      }],
    };
    const patches = [];
    let globalSetBusyCalls = 0;
    const cfg = {
      get config() { return configState; },
      setConfig: (updater) => { configState = typeof updater === 'function' ? updater(configState) : updater; },
      applyPatch: async (p) => { patches.push(p); return { ok: true, config: configState }; },
      field: () => {},
    };

    const props = {
      copy: copyMod.COPY.en,
      cfg,
      busy: false,
      setBusy: () => { globalSetBusyCalls += 1; },
      setNotice: () => {},
      get: async () => ({ ok: true, models: [{ value: 'grok-v1' }] }),
      post: async () => ({ ok: true, result: { ok: true, steps: [] } }),
    };
    const harness = createHookHarness((p) => mmMod.MultimodalCard(p), props);
    globalThis.__t3aMmHarness = harness;

    // 1. Open Edit on argv-cli -> inputs preserve exact JSON argv[] without lossy comma join!
    let tree = harness.render(props);
    let buttons = findButtons(tree);
    const editBtn = buttons.find((b) => b.props.children === copyMod.COPY.en.edit);
    assert.ok(editBtn);
    editBtn.props.onClick();
    tree = harness.render(props);

    let inputs = findInputs(tree);
    const visionInput = inputs.find((i) => i.props.value === JSON.stringify(argvVision));
    const imgInput = inputs.find((i) => i.props.value === JSON.stringify(argvImg));
    assert.ok(visionInput, 'Edit must populate vision_command as JSON argv[]');
    assert.ok(imgInput, 'Edit must populate imagegen_command as JSON argv[]');

    // 2. Remove vision_command while keeping argv[] imagegen_command -> Save reconciles vision_provider to 'off'!
    visionInput.props.onChange({ target: { value: '' } });
    tree = harness.render(props);
    buttons = findButtons(tree);
    const saveBtn = buttons.find((b) => b.props.children === copyMod.COPY.en.saveProvider);
    assert.ok(saveBtn);
    saveBtn.props.onClick();
    tree = harness.render(props);

    assert.equal(patches.length, 1);
    assert.equal(patches[0].vision_provider, 'off', 'removing vision capability must reconcile active vision_provider');
    assert.equal(patches[0].vision_model, '');
    assert.deepEqual(patches[0].custom_providers[0].imagegen_command, argvImg, 'argv[] imagegen_command preserved intact with spaces and commas');

    // 3. Switch to grok and click Refresh (↻) -> must NEVER touch global setBusy!
    configState = { ...configState, vision_provider: 'grok', vision_model: 'default' };
    tree = harness.render(props);
    buttons = findButtons(tree);
    const refreshBtn = buttons.find((b) => b.props.children === '↻');
    assert.ok(refreshBtn);
    refreshBtn.props.onClick();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(globalSetBusyCalls, 0, 'MultimodalCard model refresh must use local state and never touch global busy');

    harness.unmount();
  } finally {
    delete globalThis.__t3aMmHarness;
    c1();
    c2();
  }
});
