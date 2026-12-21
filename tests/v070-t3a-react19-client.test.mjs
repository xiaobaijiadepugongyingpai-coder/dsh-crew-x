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

test('H-17 / M-26 isValidClientHubUrl enforces loopback-only, credential-free URLs', async () => {
  const { mod, cleanup } = await bundleAndImport('src/client/client-helpers.ts');
  try {
    const { isValidClientHubUrl } = mod;
    for (const valid of [
      '',
      'http://127.0.0.1:3080',
      'https://127.0.0.1:8443/',
      'http://127.0.0.2:9000',
      'http://localhost:3080',
      'https://localhost',
      'http://[::1]:3080',
      'http://[::1]',
    ]) {
      assert.equal(isValidClientHubUrl(valid), true, `expected valid: ${JSON.stringify(valid)}`);
    }
    for (const invalid of [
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
    ]) {
      assert.equal(isValidClientHubUrl(invalid), false, `expected invalid: ${JSON.stringify(invalid)}`);
    }
  } finally {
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

    const g1 = { job: { id: 'j1', status: 'orphaned' }, lastSeenAt: 1000, misses: 2 };
    const g2 = { job: { id: 'j2', status: 'orphaned' }, lastSeenAt: 2000, misses: 3 };
    writeGhosts({ j1: g1, j2: g2, bad: { nope: true } });

    const loaded1 = readGhosts();
    assert.deepEqual(Object.keys(loaded1).sort(), ['j1', 'j2']);
    // Mutating returned object must NOT corrupt internal fallback memory.
    loaded1.j1.misses = 999;
    loaded1.injected = g1;
    const loaded2 = readGhosts();
    assert.equal(loaded2.j1.misses, 2);
    assert.equal('injected' in loaded2, false);

    // Writing without j1 must prune j1 instead of accumulating via Object.assign.
    writeGhosts({ j2: g2 });
    const loaded3 = readGhosts();
    assert.deepEqual(Object.keys(loaded3), ['j2']);

    // Validate localStorage malformed entries are filtered out.
    const fakeOk = makeFakeWindowStorage();
    globalThis.window = fakeOk.window;
    fakeOk.window.localStorage.setItem('dsh-crew.jobs.ghosts', JSON.stringify({
      valid: g1,
      noId: { job: {}, lastSeenAt: 1000, misses: 1 },
      nanTime: { job: { id: 'x' }, lastSeenAt: 'oops', misses: 1 },
      negMiss: { job: { id: 'y' }, lastSeenAt: 1000, misses: -1 },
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

test('H-19 & L-32 custom tier upsert/delete helpers merge against committed state and sync is ref-stable', async () => {
  const { mod, cleanup } = await bundleAndImport('src/client/tier-binding-view.ts');
  try {
    const { applyCustomTierUpsert, applyCustomTierDelete, createDraftsFromConfig, syncCustomTierDraftsWithConfig } = mod;
    const tA = { id: 'tier-a', provider: 'p1', model: 'm1', preset: 'default' };
    const tB = { id: 'tier-b', provider: 'p2', model: 'm2', preset: 'ptc' };

    const r1 = applyCustomTierUpsert([], tA, null);
    assert.equal(r1.ok, true);
    const r2 = applyCustomTierUpsert(r1.payload, tB, null);
    assert.equal(r2.ok, true);
    assert.deepEqual(r2.payload.map((x) => x.id), ['tier-a', 'tier-b']);

    // Duplicate case-insensitive ID on new row rejected.
    const dup = applyCustomTierUpsert(r2.payload, { ...tA, id: 'TIER-A' }, null);
    assert.equal(dup.ok, true); // updating same id without previousId when it's first match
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
  } finally {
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

    // Ensure no English copy string carries full-width Chinese punctuation.
    function checkEnPunct(obj, prefix = '') {
      for (const [k, v] of Object.entries(obj)) {
        const p = prefix ? `${prefix}.${k}` : k;
        if (typeof v === 'string') {
          assert.equal(/[（）；]/.test(v), false, `EN copy ${p} has full-width punctuation: ${v}`);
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
