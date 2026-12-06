// The Claude Code installer is the one that touches a user's real config, so
// every test here runs against a throwaway home — never the real one.
//
// Two things keep this suite honest:
//
//  - Isolation. HOME and USERPROFILE are both redirected before
//    src/install/install.mjs is imported, because that module migrates
//    ~/.config at import time and os.homedir() reads USERPROFILE on Windows.
//    Each case then gets its own mkdtemp() home under that root, which also
//    keeps `home !== homedir()` — the installer's own "test mode" switch that
//    skips the real `claude` CLI calls.
//  - Cleanup breadth. The installer registers a marketplace, a plugin and a
//    permission allowlist, and migrates three generations of names
//    (dsh-workers, dsh-crew, dsh-crew-x). Uninstall has to clear all of them
//    while leaving a third-party plugin that merely shares an old name alone.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const PLUGIN_NAME = 'dsh-crew-x';
const MARKETPLACE_NAME = 'dsh-crew-x';
const PLUGIN_KEY = `${PLUGIN_NAME}@${MARKETPLACE_NAME}`;
const MCP_SERVER_NAME = 'dsh-crew'; // matches the .mcp.json mcpServers key
const RULE_PREFIX = `mcp__plugin_${PLUGIN_NAME}_${MCP_SERVER_NAME}__`;

// The two older generations this installer still has to migrate/clean.
const LEGACY_PLUGIN_KEYS = ['dsh-crew@dsh-crew', 'dsh-workers@dsh-workers'];
const PRE_RENAME_MARKETPLACE = 'dsh-workers';
const LEGACY_RULE_PREFIXES = ['mcp__plugin_dsh-crew_', 'mcp__plugin_dsh-workers_'];

// v0.3.0 merged the two single-task dispatch tools into dsh_swarm_worker.
// Their allowlist entries must be swept on install, whichever prefix wrote them.
const REMOVED_TOOLS = ['dsh_run_worker', 'dsh_spawn_worker'];

let baseTmp;
let install;
let savedEnv = { HOME: undefined, USERPROFILE: undefined };

before(async () => {
  savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  baseTmp = mkdtempSync(join(tmpdir(), 'dsh-crew-claude-'));
  // os.homedir() prefers USERPROFILE on Windows, so redirecting HOME alone
  // would leave the real profile exposed to the import-time ~/.config move.
  process.env.HOME = baseTmp;
  process.env.USERPROFILE = baseTmp;
  install = await import('../src/install/install.mjs');
});

function restoreEnv(name, value) {
  // An unset variable must go back to unset, not to the string "undefined".
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

after(() => {
  restoreEnv('HOME', savedEnv.HOME);
  restoreEnv('USERPROFILE', savedEnv.USERPROFILE);
  if (baseTmp) rmSync(baseTmp, { recursive: true, force: true });
});

/** A fresh home per case — always distinct from homedir(), so the CLI is skipped. */
function makeHome() {
  return mkdtempSync(join(baseTmp, 'case-'));
}

function settingsPath(home) {
  return join(home, '.claude', 'settings.json');
}

function readSettings(home) {
  return JSON.parse(readFileSync(settingsPath(home), 'utf8'));
}

/** Pre-seed settings.json exactly as an older install would have left it. */
function seedSettings(home, settings) {
  mkdirSync(dirname(settingsPath(home)), { recursive: true });
  writeFileSync(settingsPath(home), JSON.stringify(settings, null, 2) + '\n');
}

/** The `<tool>` part of every dsh-crew-x MCP rule in an allowlist. */
function installedToolNames(allow) {
  return (allow ?? [])
    .filter((r) => typeof r === 'string' && r.startsWith(RULE_PREFIX))
    .map((r) => r.slice(RULE_PREFIX.length));
}

/** The 7 rules of the current install must all be present, and not duplicated. */
function assertCurrentRegistration(settings) {
  const allow = settings.permissions?.allow ?? [];
  const market = settings.extraKnownMarketplaces?.[MARKETPLACE_NAME];
  assert.ok(market, `missing ${MARKETPLACE_NAME} marketplace entry`);
  assert.equal(
    resolve(market.source?.path ?? market.path ?? '.'),
    REPO_ROOT,
    'marketplace does not point at this repo',
  );
  assert.equal(settings.enabledPlugins?.[PLUGIN_KEY], true, `${PLUGIN_KEY} not enabled`);

  const tools = installedToolNames(allow);
  assert.equal(tools.length, 7, `expected 7 rules, got ${JSON.stringify(tools)}`);
  assert.equal(new Set(tools).size, 7, `duplicate rule in ${JSON.stringify(tools)}`);
  for (const tool of install.AGY_ALL_MCP_TOOLS) {
    assert.ok(allow.includes(`${RULE_PREFIX}${tool}`), `missing rule for ${tool}`);
  }
  assert.ok(allow.includes(`${RULE_PREFIX}dsh_swarm_worker`), 'dsh_swarm_worker rule missing');
}

/**
 * Flatten both supported shapes into [{ name, entry }]:
 * a record keyed by marketplace name, or the legacy array of one-key objects.
 */
function marketplaceEntries(markets) {
  if (!markets || typeof markets !== 'object') return [];
  if (Array.isArray(markets)) {
    return markets.flatMap((m) => ((m && typeof m === 'object' && !Array.isArray(m))
      ? Object.entries(m).map(([name, entry]) => ({ name, entry }))
      : []));
  }
  return Object.entries(markets).map(([name, entry]) => ({ name, entry }));
}

function pointsAtRepo(entry) {
  const p = entry?.source?.path ?? entry?.path;
  return typeof p === 'string' && resolve(p) === REPO_ROOT;
}

/**
 * Only the OLD generations must be gone — the current dsh-crew-x registration
 * is deliberately not asserted here, since this helper is also used right
 * after a successful install.
 */
function assertLegacyGone(settings) {
  const entries = marketplaceEntries(settings.extraKnownMarketplaces);
  const enabled = settings.enabledPlugins ?? {};
  const allow = settings.permissions?.allow ?? [];

  assert.equal(
    entries.some((e) => e.name === PRE_RENAME_MARKETPLACE),
    false,
    'pre-rename dsh-workers marketplace survived',
  );

  // A legacy `dsh-crew` marketplace is only ours when it points here; keeping
  // a foreign one is what the third-party scenarios assert.
  assert.equal(
    entries.some((e) => e.name === 'dsh-crew' && pointsAtRepo(e.entry)),
    false,
    'legacy dsh-crew marketplace still points at this repo',
  );

  const enabledKeys = Array.isArray(enabled) ? enabled : Object.keys(enabled);
  for (const key of LEGACY_PLUGIN_KEYS) {
    assert.equal(enabledKeys.includes(key), false, `${key} plugin entry survived`);
  }

  for (const r of allow) {
    if (typeof r !== 'string') continue;
    for (const prefix of LEGACY_RULE_PREFIXES) {
      assert.equal(r.startsWith(prefix), false, `legacy rule survived: ${r}`);
    }
  }
}

/** No rule may name a tool that v0.3.0 removed, in either rule dialect. */
function assertNoRemovedToolRules(settings) {
  const allow = settings.permissions?.allow ?? [];
  for (const r of allow) {
    if (typeof r !== 'string') continue;
    const trimmed = r.trim();
    for (const tool of REMOVED_TOOLS) {
      assert.equal(trimmed.endsWith(`__${tool}`), false, `removed-tool rule survived: ${r}`);
      assert.equal(trimmed === `mcp(dsh-crew/${tool})`, false, `removed-tool agy rule survived: ${r}`);
    }
  }
}

test('scenario 1: a clean home gets the marketplace, the plugin and 7 permission rules', async () => {
  const home = makeHome();
  // Isolation precondition: the installer only skips the real CLI when the
  // target home differs from the process home.
  assert.notEqual(home, homedir(), 'case home must differ from the process home');

  const result = await install.installClaudeCode({ home });
  assert.equal(result.ok, true);
  assert.ok(
    result.actions.some((a) => a.includes('test mode')),
    `expected the test-mode short circuit, got: ${JSON.stringify(result.actions)}`,
  );

  const settings = readSettings(home);

  // Both fields are records per the Claude Code schema; an array is the legacy
  // shape that Claude Code ignores with a warning.
  assert.equal(Array.isArray(settings.extraKnownMarketplaces), false);
  assert.equal(Array.isArray(settings.enabledPlugins), false);

  assertCurrentRegistration(settings);
  assert.equal(install.installStatus({ home }).claude.installed, true);
});

test('scenario 2a: a same-repo upgrade migrates both old generations and spares third parties', async () => {
  const home = makeHome();
  const foreignMarketplace = join(baseTmp, 'third-party-marketplace');

  seedSettings(home, {
    extraKnownMarketplaces: {
      'dsh-workers': { source: { source: 'directory', path: join(baseTmp, 'old-dsh-workers') } },
      // Ours by path: this is the entry the migration is meant to consume.
      'dsh-crew': { source: { source: 'directory', path: REPO_ROOT } },
      'third-party-marketplace': { source: { source: 'directory', path: foreignMarketplace } },
    },
    enabledPlugins: {
      'dsh-workers@dsh-workers': true,
      'dsh-crew@dsh-crew': true,
      'third-party-plugin@third-party-marketplace': true,
    },
    permissions: {
      allow: [
        'mcp__plugin_dsh-workers_dsh-workers__dsh_run_worker',
        'mcp__plugin_dsh-crew_dsh-crew__dsh_run_worker',
        'Bash(git status)',
        'mcp__plugin_third-party_other__some_tool',
      ],
    },
  });

  await install.installClaudeCode({ home });
  const settings = readSettings(home);

  // 1. Our own old names are gone...
  assertLegacyGone(settings);
  // 2. ...and the current registration is in place.
  assertCurrentRegistration(settings);

  // 3. Unrelated third-party state is intact — the migration must not be a
  //    blunt "delete anything called dsh-crew" sweep.
  assert.equal(settings.enabledPlugins['third-party-plugin@third-party-marketplace'], true);
  assert.equal(
    resolve(settings.extraKnownMarketplaces['third-party-marketplace'].source.path),
    resolve(foreignMarketplace),
  );
  assert.ok(settings.permissions.allow.includes('Bash(git status)'), 'unrelated user rule dropped');
  assert.ok(settings.permissions.allow.includes('mcp__plugin_third-party_other__some_tool'));

  // 4. Re-running must not append the rules a second time.
  const countAfterFirst = settings.permissions.allow.length;
  await install.installClaudeCode({ home });
  const settings2 = readSettings(home);
  assert.equal(settings2.permissions.allow.length, countAfterFirst);
  assert.equal(installedToolNames(settings2.permissions.allow).length, 7);
});

test('scenario 2c: a pre-v0.3.0 install with removed-tool rules migrates to dsh_swarm_worker', async () => {
  const home = makeHome();

  // Exactly what a v0.2.x install left behind: the two merged dispatch tools
  // under our own prefix, plus the same pair hand-copied into Antigravity's
  // `mcp(dsh-crew/...)` dialect for the Desktop App.
  seedSettings(home, {
    extraKnownMarketplaces: { 'dsh-crew-x': { source: { source: 'directory', path: REPO_ROOT } } },
    enabledPlugins: { 'dsh-crew-x@dsh-crew-x': true },
    permissions: {
      allow: [
        'mcp__plugin_dsh-crew-x_dsh-crew__dsh_run_worker',
        'mcp__plugin_dsh-crew-x_dsh-crew__dsh_spawn_worker',
        'mcp__plugin_dsh-crew-x_dsh-crew__dsh_worker_status',
        'mcp(dsh-crew/dsh_run_worker)',
        'mcp(dsh-crew/dsh_spawn_worker)',
        'mcp(dsh-crew/dsh_worker_status)',
        'Bash(git status)',
      ],
    },
  });

  const result = await install.installClaudeCode({ home });
  assert.ok(
    result.actions.some((a) => a.includes('stale pre-v0.3.0 dispatch permission rules')),
    `migration was not reported: ${JSON.stringify(result.actions)}`,
  );

  const settings = readSettings(home);
  assertNoRemovedToolRules(settings);
  assertCurrentRegistration(settings);

  // A grant for a tool that still exists is left alone, whatever dialect it uses.
  assert.ok(settings.permissions.allow.includes('mcp__plugin_dsh-crew-x_dsh-crew__dsh_worker_status'));
  assert.ok(settings.permissions.allow.includes('mcp(dsh-crew/dsh_worker_status)'));
  assert.ok(settings.permissions.allow.includes('Bash(git status)'), 'unrelated user rule dropped');

  // Idempotent: the second run has nothing left to migrate and adds nothing.
  const afterFirst = settings.permissions.allow.length;
  await install.installClaudeCode({ home });
  const settings2 = readSettings(home);
  assert.equal(settings2.permissions.allow.length, afterFirst);
  assert.equal(installedToolNames(settings2.permissions.allow).length, 7);
});

test('scenario 2b: a third-party dsh-crew marketplace is never migrated away', async () => {
  const home = makeHome();
  const foreign = join(baseTmp, 'third-party-dsh-crew');

  seedSettings(home, {
    extraKnownMarketplaces: {
      // Same NAME, different path: someone else's marketplace.
      'dsh-crew': { source: { source: 'directory', path: foreign } },
    },
    enabledPlugins: { 'dsh-crew@dsh-crew': true },
    permissions: { allow: ['mcp__plugin_dsh-crew_foo__bar'] },
  });

  await install.installClaudeCode({ home });
  const settings = readSettings(home);

  assert.ok(settings.extraKnownMarketplaces['dsh-crew'], 'third-party dsh-crew marketplace was deleted');
  assert.equal(resolve(settings.extraKnownMarketplaces['dsh-crew'].source.path), resolve(foreign));
  assert.equal(settings.enabledPlugins['dsh-crew@dsh-crew'], true);
  assert.ok(
    settings.permissions.allow.includes('mcp__plugin_dsh-crew_foo__bar'),
    'third-party dsh-crew permission rule was deleted',
  );

  // Our own install still happened alongside it.
  assertCurrentRegistration(settings);
});

test('scenario 3: uninstall clears every generation and keeps unrelated config (object form)', async () => {
  const home = makeHome();

  seedSettings(home, {
    extraKnownMarketplaces: {
      'dsh-crew-x': { source: { source: 'directory', path: REPO_ROOT } },
      'dsh-workers': { source: { source: 'directory', path: join(baseTmp, 'old-dsh-workers') } },
      'dsh-crew': { source: { source: 'directory', path: REPO_ROOT } },
      'third-party-marketplace': { source: { source: 'directory', path: join(baseTmp, 'third-party') } },
    },
    enabledPlugins: {
      'dsh-crew-x@dsh-crew-x': true,
      'dsh-crew@dsh-crew': true,
      'dsh-workers@dsh-workers': true,
      'third-party-plugin@third-party-marketplace': true,
    },
    permissions: {
      allow: [
        'mcp__plugin_dsh-crew-x_dsh-crew__dsh_run_worker',
        'mcp__plugin_dsh-crew-x_dsh-crew__dsh_worker_status',
        'mcp__plugin_dsh-crew_dsh-crew__dsh_run_worker',
        'mcp__plugin_dsh-workers_dsh-workers__dsh_run_worker',
        'Bash(git status)',
        // Junk a hand-edited file may hold: must not throw, must not be lost.
        null,
        123,
      ],
      deny: ['Bash(rm -rf /)'],
    },
  });

  const result = await install.uninstallClaudeCode({ home });
  assert.equal(result.ok, true);
  assert.ok(
    result.actions.some((a) => a.includes('test mode')),
    `expected the test-mode short circuit, got: ${JSON.stringify(result.actions)}`,
  );

  const settings = readSettings(home);
  assertLegacyGone(settings);

  // The whole current registration is gone as well.
  assert.equal(Object.prototype.hasOwnProperty.call(settings.extraKnownMarketplaces, MARKETPLACE_NAME), false);
  assert.equal(Object.prototype.hasOwnProperty.call(settings.enabledPlugins, PLUGIN_KEY), false);
  assert.equal(
    settings.permissions.allow.filter((r) => typeof r === 'string' && r.startsWith(RULE_PREFIX)).length,
    0,
  );

  // Unrelated state survives, and the non-string elements neither crashed the
  // filter nor got stripped.
  assert.equal(settings.enabledPlugins['third-party-plugin@third-party-marketplace'], true);
  assert.equal(Object.prototype.hasOwnProperty.call(settings.extraKnownMarketplaces, 'third-party-marketplace'), true);
  assert.ok(settings.permissions.allow.includes('Bash(git status)'));
  assert.ok(settings.permissions.allow.includes(null), 'non-string element was dropped');
  assert.ok(settings.permissions.allow.includes(123), 'non-string element was dropped');
  assert.deepEqual(settings.permissions.deny, ['Bash(rm -rf /)']);

  assert.equal(install.installStatus({ home }).claude.installed, false);
});

test('scenario 3b: uninstall also cleans the legacy array form of settings', async () => {
  const home = makeHome();

  seedSettings(home, {
    extraKnownMarketplaces: [
      { 'dsh-crew-x': { source: { source: 'directory', path: REPO_ROOT } } },
      { 'dsh-workers': { source: { source: 'directory', path: join(baseTmp, 'old-dsh-workers') } } },
      { 'dsh-crew': { source: { source: 'directory', path: REPO_ROOT } } },
      { 'third-party-marketplace': { source: { source: 'directory', path: join(baseTmp, 'third-party') } } },
    ],
    enabledPlugins: [
      'dsh-crew-x@dsh-crew-x',
      'dsh-crew@dsh-crew',
      'dsh-workers@dsh-workers',
      'third-party-plugin@third-party-marketplace',
    ],
    permissions: {
      allow: [
        'mcp__plugin_dsh-crew-x_dsh-crew__dsh_run_worker',
        'mcp__plugin_dsh-crew_dsh-crew__dsh_run_worker',
        'mcp__plugin_dsh-workers_dsh-workers__dsh_run_worker',
        'Bash(git status)',
        null,
        123,
      ],
    },
  });

  await install.uninstallClaudeCode({ home });
  const settings = readSettings(home);

  // The array shape is preserved, with our entries filtered out of it.
  assert.equal(Array.isArray(settings.enabledPlugins), true);
  assert.deepEqual(settings.enabledPlugins, ['third-party-plugin@third-party-marketplace']);
  assert.equal(Array.isArray(settings.extraKnownMarketplaces), true);
  assert.equal(settings.extraKnownMarketplaces.length, 1);
  assert.ok(settings.extraKnownMarketplaces[0]['third-party-marketplace']);

  for (const r of settings.permissions.allow) {
    if (typeof r !== 'string') continue;
    assert.equal(r.startsWith(RULE_PREFIX), false, `rule survived: ${r}`);
    for (const prefix of LEGACY_RULE_PREFIXES) {
      assert.equal(r.startsWith(prefix), false, `rule survived: ${r}`);
    }
  }
  assert.ok(settings.permissions.allow.includes('Bash(git status)'));
  assert.ok(settings.permissions.allow.includes(null));
  assert.ok(settings.permissions.allow.includes(123));

  assert.equal(install.installStatus({ home }).claude.installed, false);
});

test('scenario 3c: uninstall keeps a foreign dsh-crew marketplace and its live plugin', async () => {
  const home = makeHome();
  const foreign = join(baseTmp, 'third-party-dsh-crew');

  seedSettings(home, {
    extraKnownMarketplaces: {
      'dsh-crew-x': { source: { source: 'directory', path: REPO_ROOT } },
      'dsh-crew': { source: { source: 'directory', path: foreign } },
    },
    enabledPlugins: {
      'dsh-crew-x@dsh-crew-x': true,
      'dsh-crew@dsh-crew': true,
    },
    permissions: {
      allow: ['mcp__plugin_dsh-crew_foo__bar', 'mcp__plugin_dsh-crew-x_dsh-crew__dsh_run_worker'],
    },
  });

  await install.uninstallClaudeCode({ home });
  const settings = readSettings(home);

  // The foreign marketplace still owns its plugin, so its rules must stay —
  // dropping them would break someone else's working install.
  assert.ok(settings.extraKnownMarketplaces['dsh-crew'], 'foreign dsh-crew marketplace was deleted');
  assert.equal(resolve(settings.extraKnownMarketplaces['dsh-crew'].source.path), resolve(foreign));
  assert.equal(settings.enabledPlugins['dsh-crew@dsh-crew'], true);
  assert.ok(settings.permissions.allow.includes('mcp__plugin_dsh-crew_foo__bar'));

  // Ours is removed regardless.
  assert.equal(Object.prototype.hasOwnProperty.call(settings.enabledPlugins, PLUGIN_KEY), false);
  assert.equal(Object.prototype.hasOwnProperty.call(settings.extraKnownMarketplaces, MARKETPLACE_NAME), false);
  assert.equal(
    settings.permissions.allow.filter((r) => typeof r === 'string' && r.startsWith(RULE_PREFIX)).length,
    0,
  );
  assert.equal(install.installStatus({ home }).claude.installed, false);
});

test('scenario 4: the 7 installed rules match AGY_ALL_MCP_TOOLS exactly', async () => {
  const home = makeHome();
  await install.installClaudeCode({ home });

  const tools = installedToolNames(readSettings(home).permissions.allow);
  const expected = install.AGY_ALL_MCP_TOOLS;

  assert.equal(expected.length, 7, `AGY_ALL_MCP_TOOLS changed size: ${expected.length}`);
  assert.equal(tools.length, 7, `expected 7 rules, got ${JSON.stringify(tools)}`);

  // Both directions: nothing missing, nothing extra. A tool added to one list
  // and forgotten in the other is exactly the drift this is meant to catch.
  for (const tool of expected) assert.ok(tools.includes(tool), `installer omits ${tool}`);
  for (const tool of tools) assert.ok(expected.includes(tool), `installer wrote an unknown tool ${tool}`);

  assert.deepEqual([...tools].sort(), [...expected].sort());
});

test('the installer is idempotent for one home', async () => {
  const home = makeHome();
  assert.equal(existsSync(join(home, '.claude')), false, 'a fresh case home must start empty');

  await install.installClaudeCode({ home });
  const first = readSettings(home);
  await install.installClaudeCode({ home });
  const second = readSettings(home);

  // Same answers on the second run: no double registration, no growing list.
  assert.deepEqual(second.extraKnownMarketplaces, first.extraKnownMarketplaces);
  assert.deepEqual(second.enabledPlugins, first.enabledPlugins);
  assert.deepEqual(second.permissions.allow, first.permissions.allow);
});

test('Windows statusline degrades cleanly without usable bash, and normalizes path slashes when bash exists', async () => {
  const homeNoBash = makeHome();
  const resNoBash = await install.installClaudeCode({
    home: homeNoBash,
    statusline: true,
    _platform: 'win32',
    _findBash: () => null,
  });
  const settingsNoBash = readSettings(homeNoBash);
  assert.equal(settingsNoBash.statusLine, undefined, 'statusLine must be skipped when no usable bash exists on Windows');
  assert.ok(resNoBash.actions.some((a) => /skipped on Windows|Git Bash/i.test(a)));

  const homeWithBash = makeHome();
  await install.installClaudeCode({
    home: homeWithBash,
    statusline: true,
    _platform: 'win32',
    _findBash: () => 'C:\\Program Files\\Git\\bin\\bash.exe',
  });
  const settingsWithBash = readSettings(homeWithBash);
  assert.ok(settingsWithBash.statusLine?.command, 'statusLine must be written when usable bash exists');
  assert.ok(!settingsWithBash.statusLine.command.includes('\\'), `statusLine path must use forward slashes: ${settingsWithBash.statusLine.command}`);
  assert.ok(settingsWithBash.statusLine.command.endsWith('/statusline/statusline.sh'));
});

test('installHudSegment degrades on Windows without bash and uses forward slashes with bash', () => {
  const homeNoBash = makeHome();
  seedSettings(homeNoBash, { statusLine: { type: 'command', command: 'exec node claude-hud.js' } });
  const hudNoBash = install.installHudSegment({
    home: homeNoBash,
    _platform: 'win32',
    _findBash: () => null,
  });
  assert.equal(hudNoBash.ok, false);
  assert.ok(hudNoBash.actions.some((a) => /Git Bash|POSIX bash/i.test(a)));

  const homeWithBash = makeHome();
  seedSettings(homeWithBash, { statusLine: { type: 'command', command: 'exec node claude-hud.js' } });
  const hudWithBash = install.installHudSegment({
    home: homeWithBash,
    _platform: 'win32',
    _findBash: () => 'C:\\Program Files\\Git\\bin\\bash.exe',
  });
  assert.equal(hudWithBash.ok, true);
  const updated = readSettings(homeWithBash).statusLine.command;
  assert.ok(updated.includes('/statusline/worker-segment.sh'));
  assert.ok(!updated.includes('\\'), `worker-segment path must use forward slashes: ${updated}`);
});
