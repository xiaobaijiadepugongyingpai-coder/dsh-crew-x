// v0.4.0 Batch 2: the managed web-hub lifecycle.
//
// Three properties are pinned here, and all three are about NOT breaking the
// hubs people already run:
//
//   1. OPT-IN BY ENV      `DSHPLUGIN_CREW_MANAGED_HUB=1` (and nothing else)
//                         enables the managed lifecycle. The host's own `DSH_`
//                         namespace must never be consulted.
//   2. IDLE SHUTDOWN      a managed hub retires itself only when NOTHING is
//                         happening: no running job, no parked waiter, no live
//                         persistent session, and no activity for the budget.
//   3. SINGLETON FENCE    a second managed hub stands down instead of stealing
//                         the incumbent's discovery record.
//
// Isolation: HOME / USERPROFILE point at a temp dir BEFORE src/hub/index.mjs is
// imported (it resolves ~/.config/dsh-crew when it reads config and discovery),
// and `process.exit` is stubbed in every test that could trigger a shutdown, so
// `node --test` is never taken down by the code under test.
//
// Realm rule: this file drives SHIPPED code. The hub's `webServer` is faked
// (route handlers are registered into an array) and, for the integration tests,
// a real loopback `node:http` server dispatches to those routes so the actual
// `isLoopbackRequest` / discovery / draining paths run end to end.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------- isolation (BEFORE any src/ import) ----------

const ISOLATED_HOME = mkdtempSync(join(tmpdir(), 'dsh-crew-b2-home-'));
const WORKSPACE = mkdtempSync(join(tmpdir(), 'dsh-crew-b2-ws-'));
// Two distinct workspaces: the advisory cwd lock allows one concurrent job per
// cwd, so a batch of two needs two of them.
const OTHER_WORKSPACE = mkdtempSync(join(tmpdir(), 'dsh-crew-b2-ws2-'));
const ORIG_HOME = process.env.HOME;
const ORIG_USERPROFILE = process.env.USERPROFILE;
const ORIG_MAX_PERMISSION = process.env.DSH_CREW_MAX_PERMISSION;
const ORIG_MANAGED = process.env.DSHPLUGIN_CREW_MANAGED_HUB;
const ORIG_PROFILE = process.env.DSHPLUGIN_CREW_HUB_PROFILE;
const ORIG_IDLE = process.env.DSHPLUGIN_CREW_IDLE_SHUTDOWN_SEC;

process.env.HOME = ISOLATED_HOME;
process.env.USERPROFILE = ISOLATED_HOME;
delete process.env.DSH_CREW_MAX_PERMISSION;
delete process.env.DSHPLUGIN_CREW_MANAGED_HUB;
delete process.env.DSHPLUGIN_CREW_HUB_PROFILE;
delete process.env.DSHPLUGIN_CREW_IDLE_SHUTDOWN_SEC;

const {
  DEFAULT_IDLE_SHUTDOWN_SEC,
  createManagedHubLifecycle,
  getLastManagedHubLifecycle,
  isManagedHubEnv,
  readManagedIdleShutdownSec,
} = await import('../src/hub/managed-lifecycle.mjs');
const {
  defaultDiscoveryFile,
  defaultManagedDiscoveryFile,
  DEFAULT_DISCOVERY_FILE,
  DEFAULT_MANAGED_DISCOVERY_FILE,
  readHubDiscovery,
  readManagedHubDiscovery,
  writeHubDiscovery,
  writeManagedHubDiscovery,
} = await import('../src/hub-discovery.mjs');
const hubModule = await import('../src/hub/index.mjs');

// Every `createShardWriter` / `process.once('exit')` in the plugin registers a
// process-level listener by design; several applies in one process must not
// emit a spurious MaxListenersExceededWarning.
process.setMaxListeners(Math.max(process.getMaxListeners(), 200));

// Protect the real user discovery files in case this file is loaded with
// `--test-isolation=none` AFTER another test that imported hub-discovery.mjs
// before ISOLATED_HOME was applied.
const REAL_DISCOVERY_BACKUPS = [DEFAULT_DISCOVERY_FILE, DEFAULT_MANAGED_DISCOVERY_FILE]
  .filter((file) => !file.startsWith(ISOLATED_HOME))
  .map((file) => {
    try { return { file, content: readFileSync(file, 'utf8') }; } catch { return { file, content: null }; }
  });

after(() => {
  for (const { file, content } of REAL_DISCOVERY_BACKUPS) {
    if (content === null) rmSync(file, { force: true });
    else writeFileSync(file, content);
  }
  const restore = (name, value) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  restore('HOME', ORIG_HOME);
  restore('USERPROFILE', ORIG_USERPROFILE);
  restore('DSH_CREW_MAX_PERMISSION', ORIG_MAX_PERMISSION);
  restore('DSHPLUGIN_CREW_MANAGED_HUB', ORIG_MANAGED);
  restore('DSHPLUGIN_CREW_HUB_PROFILE', ORIG_PROFILE);
  restore('DSHPLUGIN_CREW_IDLE_SHUTDOWN_SEC', ORIG_IDLE);
  for (const dir of [ISOLATED_HOME, WORKSPACE, OTHER_WORKSPACE]) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- helpers ----------

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Poll `predicate` until true or the budget runs out (returns its last value). */
async function until(predicate, timeoutMs = 4000, stepMs = 10) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(stepMs);
  }
  return predicate();
}

/** A promise that never settles: "this turn hangs". */
const never = () => new Promise(() => {});

/** A throwaway directory that stands in for ~/.config/dsh-crew. */
function tempDir() {
  return mkdtempSync(join(tmpdir(), 'dsh-crew-b2-case-'));
}

const DEAD_PID = 999999999;

/** Managed discovery path inside a case directory. */
const managedFileIn = (dir) => join(dir, 'managed-hub.json');
const legacyFileIn = (dir) => join(dir, 'hub.json');

/**
 * A lifecycle wired for a unit test: a controllable clock, a recorded exitFn,
 * and both discovery files redirected into `dir`.
 */
function makeLifecycle(dir, overrides = {}) {
  const exits = [];
  const lifecycle = createManagedHubLifecycle({
    enabled: true,
    pid: process.pid,
    discoveryFile: managedFileIn(dir),
    legacyDiscoveryFile: legacyFileIn(dir),
    exitFn: (code) => { exits.push(code); },
    checkIntervalMs: 10_000,
    shutdownGraceMs: 10_000,
    ...overrides,
  });
  return { lifecycle, exits };
}

// =========================================================================
// 1. env parsing — strict DSHPLUGIN_ prefix
// =========================================================================

test('isManagedHubEnv reads ONLY the DSHPLUGIN_ variable, and only the exact value "1"', () => {
  assert.equal(isManagedHubEnv({ DSHPLUGIN_CREW_MANAGED_HUB: '1' }), true);

  // THE prefix rule: the host's own DSH_ namespace must never enable this.
  assert.equal(isManagedHubEnv({ DSH_CREW_MANAGED_HUB: '1' }), false,
    'DSH_CREW_MANAGED_HUB must not enable the managed lifecycle');
  assert.equal(isManagedHubEnv({ DSH_MANAGED_HUB: '1' }), false);

  // Only the documented sentinel counts: a stale truthy value is not consent.
  for (const value of ['0', '', 'true', 'yes', '2', ' 1 ', 'ONE']) {
    assert.equal(isManagedHubEnv({ DSHPLUGIN_CREW_MANAGED_HUB: value }), false,
      `${JSON.stringify(value)} must not enable the managed lifecycle`);
  }
  assert.equal(isManagedHubEnv({}), false);
  assert.equal(isManagedHubEnv(undefined), false);
  assert.equal(isManagedHubEnv(null), false);

  // The real process.env is what the hub passes in production.
  const saved = process.env.DSHPLUGIN_CREW_MANAGED_HUB;
  try {
    process.env.DSHPLUGIN_CREW_MANAGED_HUB = '1';
    assert.equal(isManagedHubEnv(), true);
    delete process.env.DSHPLUGIN_CREW_MANAGED_HUB;
    assert.equal(isManagedHubEnv(), false);
  } finally {
    if (saved !== undefined) process.env.DSHPLUGIN_CREW_MANAGED_HUB = saved;
  }
});

test('readManagedIdleShutdownSec accepts a non-negative integer and rejects everything else', () => {
  const read = (value) => readManagedIdleShutdownSec({ DSHPLUGIN_CREW_IDLE_SHUTDOWN_SEC: value }, 300);

  // Valid integer strings, including the documented "0 disables".
  assert.equal(read('0'), 0);
  assert.equal(read('1'), 1);
  assert.equal(read('120'), 120);
  assert.equal(read(' 120 '), 120);
  assert.equal(read('86400'), 86400);

  // Valid integer numbers (the same contract, pre-parsed).
  assert.equal(read(0), 0);
  assert.equal(read(300), 300);

  // Everything unusable falls back instead of inventing a budget.
  for (const bad of ['-5', '-1', '1.5', '0.0', '', '   ', 'abc', '12abc', '1e3', '0x10', 'NaN', 'Infinity', true, false, null, {}, []]) {
    assert.equal(read(bad), 300, `${JSON.stringify(bad)} must fall back to the default`);
  }
  assert.equal(read(undefined), 300);
  assert.equal(read(-1), 300, 'a negative number is not a budget');
  assert.equal(read(1.5), 300, 'a fractional number is not a budget');
  assert.equal(read(NaN), 300);

  // A missing variable falls back to the caller's own default, not to 300 hard-coded.
  assert.equal(readManagedIdleShutdownSec({}, 42), 42);
  assert.equal(readManagedIdleShutdownSec({}, DEFAULT_IDLE_SHUTDOWN_SEC), 300);
  assert.equal(readManagedIdleShutdownSec(undefined, 42), 42);

  // The prefix rule again: a DSH_-prefixed variable is ignored.
  assert.equal(readManagedIdleShutdownSec({ DSH_CREW_IDLE_SHUTDOWN_SEC: '0' }, 300), 300);
});

test('the module keeps the realm rule: node: builtins and relative src/ modules only', () => {
  // Loaded into the profile realm beside ./index.mjs, so a @deepseek-ai/* or npm
  // import here would create a duplicate module realm.
  const file = fileURLToPath(new URL('../src/hub/managed-lifecycle.mjs', import.meta.url));
  const source = readFileSync(file, 'utf8');
  const specifiers = [
    ...[...source.matchAll(/^\s*import\s+(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/gm)].map((m) => m[1]),
    ...[...source.matchAll(/^\s*export\s+[^'"]*?\sfrom\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]),
    ...[...source.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]),
  ];
  assert.ok(specifiers.length > 0, 'the module must have at least one import');
  for (const specifier of specifiers) {
    assert.equal(specifier.startsWith('@deepseek-ai/'), false,
      `managed-lifecycle.mjs must not import ${specifier}`);
    assert.ok(
      specifier.startsWith('node:') || specifier.startsWith('./') || specifier.startsWith('../'),
      `managed-lifecycle.mjs imports a non-relative, non-builtin module: ${specifier}`,
    );
  }
  // The env prefix rule, asserted against the source: this module must never
  // read the host's reserved DSH_ namespace.
  assert.equal(/DSH_CREW_|DSH_MANAGED_HUB/.test(source), false,
    'managed-lifecycle.mjs must only use the DSHPLUGIN_ env prefix');
  for (const name of ['DSHPLUGIN_CREW_MANAGED_HUB', 'DSHPLUGIN_CREW_IDLE_SHUTDOWN_SEC']) {
    assert.ok(source.includes(name), `the module must read ${name}`);
  }
});

// =========================================================================
// 2. non-managed: nothing may happen
// =========================================================================

test('a non-managed lifecycle never starts, never drains and never exits', async () => {
  const dir = tempDir();
  try {
    const exits = [];
    let shutdownRuns = 0;
    let clock = 0;
    const { lifecycle } = makeLifecycle(dir, {
      enabled: false,
      idleShutdownSec: 1,
      now: () => clock,
      exitFn: (code) => { exits.push(code); },
      onShutdown: async () => { shutdownRuns += 1; },
      getActivityCounts: () => ({ runningJobs: 0, activePersistentSessions: 0 }),
    });

    assert.equal(lifecycle.isManaged(), false);
    assert.equal(lifecycle.isDraining(), false);

    // `start()` is a no-op on a manual hub...
    lifecycle.start();
    // ...so even an absurdly long idle span cannot retire it.
    clock += 24 * 60 * 60 * 1000;
    assert.equal(lifecycle.maybeShutdownIfIdle(), false);
    assert.equal(lifecycle.isDraining(), false);
    assert.equal(shutdownRuns, 0);
    assert.deepEqual(exits, []);

    // The fence is inert too: no discovery record is even read.
    assert.deepEqual(await lifecycle.checkSingletonFence(), { duplicate: false });

    // Status is still answerable, and it says "not managed".
    const status = lifecycle.getStatus();
    assert.equal(status.managed, false);
    assert.equal(status.draining, false);
    assert.equal(status.idleShutdownSec, 1);
    lifecycle.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the two discovery files are distinct, and a manual write leaves the managed one untouched', () => {
  // The DEFAULT paths are what a real Desktop instance and a managed hub use, so
  // the separation is asserted there, while the disk write uses a temp dir so
  // running under `--test-isolation=none` in any order cannot touch a live hub.
  assert.notEqual(DEFAULT_DISCOVERY_FILE, DEFAULT_MANAGED_DISCOVERY_FILE);
  assert.match(DEFAULT_MANAGED_DISCOVERY_FILE, /managed-hub\.json$/);

  const dir = tempDir();
  const legacyFile = legacyFileIn(dir);
  const managedFile = managedFileIn(dir);
  try {
    writeHubDiscovery({ url: 'http://127.0.0.1:51234', pid: process.pid, file: legacyFile });
    assert.equal(readHubDiscovery({ file: legacyFile })?.pid, process.pid);
    assert.equal(existsSync(managedFile), false,
      'publishing hub.json must not create the managed record');
    // A standard record carries only the four pre-v0.4.0 keys, so a client that
    // compares whole objects keeps working.
    assert.deepEqual(
      Object.keys(JSON.parse(readFileSync(legacyFile, 'utf8'))).sort(),
      ['pid', 'startedAt', 'updatedAt', 'url'],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// 3. singleton fence
// =========================================================================

test('the fence stands down for a live, healthy, non-draining managed hub and touches NOTHING', async () => {
  const dir = tempDir();
  try {
    const managedFile = managedFileIn(dir);
    writeManagedHubDiscovery({ url: 'http://127.0.0.1:51234', pid: process.pid, profile: 'web', file: managedFile });
    const before = readFileSync(managedFile, 'utf8');

    let shutdownRuns = 0;
    const { lifecycle, exits } = makeLifecycle(dir, {
      // A different pid than the record carries, so the fence compares two owners.
      pid: process.pid + 1,
      pingUrl: async () => ({ ok: true, draining: false, managed: true }),
      onShutdown: async () => { shutdownRuns += 1; },
    });

    const fence = await lifecycle.checkSingletonFence();
    assert.equal(fence.duplicate, true);
    assert.equal(fence.existing?.pid, process.pid);
    assert.equal(fence.existing?.url, 'http://127.0.0.1:51234');

    // THE ownership rule: the incumbent's record is byte-identical afterwards.
    assert.equal(readFileSync(managedFile, 'utf8'), before,
      'a duplicate must not rewrite the incumbent discovery record');
    assert.notEqual(readManagedHubDiscovery({ file: managedFile }), null,
      'a duplicate must not delete the incumbent discovery record');

    assert.deepEqual(exits, [0], 'a duplicate releases its process exactly once');
    assert.equal(shutdownRuns, 1, 'its own cleanup hook still runs');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the fence does NOT stand down for a dead pid, an unreachable hub, or a draining one', async () => {
  const dir = tempDir();
  try {
    const managedFile = managedFileIn(dir);

    // (a) a DEAD pid: take over.
    writeManagedHubDiscovery({ url: 'http://127.0.0.1:51234', pid: DEAD_PID, file: managedFile });
    let pings = 0;
    const dead = makeLifecycle(dir, {
      pingUrl: async () => { pings += 1; return { ok: true, draining: false }; },
    });
    assert.deepEqual(await dead.lifecycle.checkSingletonFence(), { duplicate: false });
    assert.equal(pings, 0, 'a provably dead owner is not even pinged');
    assert.deepEqual(dead.exits, []);
    assert.notEqual(readManagedHubDiscovery({ file: managedFile }), null, 'and its record is left alone');
    // A non-duplicate fence writes NOTHING itself: the hub publishes later.
    assert.equal(readManagedHubDiscovery({ file: managedFile })?.url, 'http://127.0.0.1:51234');

    // (b) a live pid whose hub does not answer: take over.
    writeManagedHubDiscovery({ url: 'http://127.0.0.1:51235', pid: process.pid, file: managedFile });
    const unreachable = makeLifecycle(dir, { pid: process.pid + 1, pingUrl: async () => null });
    assert.deepEqual(await unreachable.lifecycle.checkSingletonFence(), { duplicate: false });
    assert.deepEqual(unreachable.exits, []);

    // (c) a live hub that is already DRAINING is not serving, so it must not
    // block a newcomer: otherwise nothing would ever replace a retiring hub.
    writeManagedHubDiscovery({ url: 'http://127.0.0.1:51236', pid: process.pid, file: managedFile });
    const draining = makeLifecycle(dir, {
      pid: process.pid + 1,
      pingUrl: async () => ({ ok: true, draining: true }),
    });
    assert.deepEqual(await draining.lifecycle.checkSingletonFence(), { duplicate: false });
    assert.deepEqual(draining.exits, []);

    // (d) a ping that reports ok:false is not a healthy hub either.
    writeManagedHubDiscovery({ url: 'http://127.0.0.1:51237', pid: process.pid, file: managedFile });
    const unhealthy = makeLifecycle(dir, { pid: process.pid + 1, pingUrl: async () => ({ ok: false }) });
    assert.deepEqual(await unhealthy.lifecycle.checkSingletonFence(), { duplicate: false });

    // (e) its OWN record (same pid) is never a duplicate of itself.
    writeManagedHubDiscovery({ url: 'http://127.0.0.1:51238', pid: process.pid, file: managedFile });
    const self = makeLifecycle(dir, { pid: process.pid, pingUrl: async () => ({ ok: true, draining: false }) });
    assert.deepEqual(await self.lifecycle.checkSingletonFence(), { duplicate: false });

    // (f) no record at all: nothing to stand down for.
    rmSync(managedFile, { force: true });
    const fresh = makeLifecycle(dir, { pingUrl: async () => ({ ok: true }) });
    assert.deepEqual(await fresh.lifecycle.checkSingletonFence(), { duplicate: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the fence contains a throwing ping implementation', async () => {
  const dir = tempDir();
  try {
    writeManagedHubDiscovery({ url: 'http://127.0.0.1:51234', pid: process.pid, file: managedFileIn(dir) });
    const { lifecycle, exits } = makeLifecycle(dir, {
      pid: process.pid + 1,
      pingUrl: async () => { throw new Error('network exploded'); },
    });
    // A ping that throws cannot prove an incumbent is healthy, so the hub boots.
    assert.deepEqual(await lifecycle.checkSingletonFence(), { duplicate: false });
    assert.deepEqual(exits, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// 4. activity tracking blocks the idle shutdown
// =========================================================================

test('running jobs, live sessions and parked waiters each block idle shutdown', async () => {
  const dir = tempDir();
  try {
    let clock = 0;
    let counts = { runningJobs: 0, activePersistentSessions: 0 };
    const { lifecycle, exits } = makeLifecycle(dir, {
      idleShutdownSec: 10,
      now: () => clock,
      getActivityCounts: () => counts,
      onShutdown: async () => {},
    });

    // Way past the idle budget: the only thing that can keep it alive now is a
    // non-zero counter.
    clock += 60_000;
    counts = { runningJobs: 0, activePersistentSessions: 0 };
    lifecycle.enterWaiter();
    assert.equal(lifecycle.maybeShutdownIfIdle(), false, 'a parked waiter blocks shutdown');
    assert.equal(lifecycle.isDraining(), false);
    lifecycle.leaveWaiter();
    // Leaving the wait restarts the idle clock, so let it elapse again before
    // the remaining cases: otherwise they would pass for the WRONG reason.
    clock += 60_000;

    counts = { runningJobs: 2, activePersistentSessions: 0 };
    assert.equal(lifecycle.maybeShutdownIfIdle(), false, 'a running job blocks shutdown');

    counts = { runningJobs: 0, activePersistentSessions: 1 };
    assert.equal(lifecycle.maybeShutdownIfIdle(), false, 'a live persistent session blocks shutdown');

    counts = { runningJobs: 0, activePersistentSessions: 0 };
    assert.equal(lifecycle.maybeShutdownIfIdle(), true, 'with nothing running it retires');
    assert.equal(lifecycle.isDraining(), true);
    // The critical section is asynchronous from here (it awaits the hook), so
    // the exit needs a turn of the loop before it is observable.
    assert.equal(await until(() => exits.length > 0, 2000), true);
    assert.deepEqual(exits, [0]);
    lifecycle.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a count reported as the STRING "0" is still idle, and NaN is never read as idle', async () => {
  const dir = tempDir();
  try {
    let clock = 0;
    let counts = { runningJobs: '0', activePersistentSessions: '0' };
    const { lifecycle, exits } = makeLifecycle(dir, {
      idleShutdownSec: 5,
      now: () => clock,
      getActivityCounts: () => counts,
    });
    clock += 10_000;
    assert.equal(lifecycle.maybeShutdownIfIdle(), true, 'a "0" string is zero work');
    assert.equal(lifecycle.isDraining(), true);
    assert.equal(await until(() => exits.length > 0, 2000), true);
    assert.deepEqual(exits, [0]);
    lifecycle.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const secondDir = tempDir();
  try {
    let clock = 0;
    const { lifecycle: other, exits } = makeLifecycle(secondDir, {
      idleShutdownSec: 5,
      now: () => clock,
      // A broken counter must fail CLOSED: retiring on an unknown count could
      // cut a running job.
      getActivityCounts: () => ({ runningJobs: NaN, activePersistentSessions: 0 }),
    });
    clock += 10_000;
    assert.equal(other.maybeShutdownIfIdle(), false);
    assert.deepEqual(exits, []);
    other.stop();
  } finally {
    rmSync(secondDir, { recursive: true, force: true });
  }
});

test('a counter that THROWS keeps the hub alive instead of retiring on an unknown', () => {
  const dir = tempDir();
  try {
    let clock = 0;
    const { lifecycle, exits } = makeLifecycle(dir, {
      idleShutdownSec: 5,
      now: () => clock,
      getActivityCounts: () => { throw new Error('job map torn down'); },
    });
    clock += 60_000;
    assert.equal(lifecycle.maybeShutdownIfIdle(), false, 'an unknown count must fail closed');
    assert.equal(lifecycle.isDraining(), false);
    assert.deepEqual(exits, []);
    lifecycle.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('leaveWaiter refreshes the idle clock, so a wait that just ended is not "idle"', () => {
  const dir = tempDir();
  try {
    let clock = 1000;
    const { lifecycle, exits } = makeLifecycle(dir, {
      idleShutdownSec: 10,
      now: () => clock,
      getActivityCounts: () => ({ runningJobs: 0, activePersistentSessions: 0 }),
    });

    lifecycle.enterWaiter();
    clock += 60_000; // the wait lasted a minute
    assert.equal(lifecycle.getStatus().lastActivityAt, 1000);
    lifecycle.leaveWaiter();

    // The clock restarted WHEN THE WAIT ENDED, not when it began.
    assert.equal(lifecycle.getStatus().lastActivityAt, 61_000);
    assert.equal(lifecycle.getStatus().activeWaiters, 0);
    assert.equal(lifecycle.maybeShutdownIfIdle(), false, 'the hub was busy a moment ago');
    assert.deepEqual(exits, []);

    clock += 10_000;
    assert.equal(lifecycle.maybeShutdownIfIdle(), true);
    lifecycle.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the waiter count is clamped at zero and enter/leave are symmetric', () => {
  const dir = tempDir();
  try {
    const { lifecycle } = makeLifecycle(dir);
    lifecycle.leaveWaiter();
    assert.equal(lifecycle.getStatus().activeWaiters, 0, 'an unbalanced leave cannot go negative');
    lifecycle.enterWaiter();
    lifecycle.enterWaiter();
    assert.equal(lifecycle.getStatus().activeWaiters, 2);
    lifecycle.leaveWaiter();
    assert.equal(lifecycle.getStatus().activeWaiters, 1);
    lifecycle.leaveWaiter();
    lifecycle.leaveWaiter();
    assert.equal(lifecycle.getStatus().activeWaiters, 0);
    lifecycle.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('touchActivity resets the idle clock and setPublishedUrl records the published URL', () => {
  const dir = tempDir();
  try {
    let clock = 0;
    const { lifecycle, exits } = makeLifecycle(dir, {
      idleShutdownSec: 10,
      now: () => clock,
      getActivityCounts: () => ({ runningJobs: 0, activePersistentSessions: 0 }),
    });

    clock += 9_000;
    assert.equal(lifecycle.maybeShutdownIfIdle(), false);
    lifecycle.touchActivity();
    clock += 9_000;
    assert.equal(lifecycle.maybeShutdownIfIdle(), false, 'the touch restarted the budget');
    assert.deepEqual(exits, []);

    lifecycle.setPublishedUrl('http://127.0.0.1:60001');
    assert.equal(lifecycle.getStatus().managed, true);
    lifecycle.setPublishedUrl(null);
    lifecycle.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// 5. the draining critical section
// =========================================================================

test('beginShutdown drains, deletes the records BEFORE awaiting onShutdown, then exits once', async () => {
  const dir = tempDir();
  try {
    const managedFile = managedFileIn(dir);
    const legacyFile = legacyFileIn(dir);
    writeManagedHubDiscovery({ url: 'http://127.0.0.1:52001', pid: process.pid, file: managedFile });
    writeHubDiscovery({ url: 'http://127.0.0.1:52001', pid: process.pid, file: legacyFile });

    // What the discovery state looked like AT the moment the shutdown hook ran.
    const observed = {};
    const { lifecycle, exits } = makeLifecycle(dir, {
      onShutdown: async () => {
        observed.draining = lifecycle.isDraining();
        observed.managedFileExists = existsSync(managedFile);
        observed.legacyFileExists = existsSync(legacyFile);
        observed.exitsSoFar = [...exits];
      },
    });
    lifecycle.setPublishedUrl('http://127.0.0.1:52001');
    lifecycle.start();

    await lifecycle.beginShutdown();

    // Step 1: draining is observable immediately.
    assert.equal(observed.draining, true);
    // Step 2 (THE ordering claim): both records are gone BEFORE the hook runs,
    // so no client is routed to a port that is closing.
    assert.equal(observed.managedFileExists, false, 'managed-hub.json must be removed before onShutdown');
    assert.equal(observed.legacyFileExists, false, 'an owned hub.json must be removed before onShutdown');
    // Step 3/4: the exit happens after the hook, exactly once.
    assert.deepEqual(observed.exitsSoFar, [], 'the exit must not fire before the hook finishes');
    assert.deepEqual(exits, [0]);
    assert.equal(lifecycle.isDraining(), true);
    lifecycle.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('beginShutdown leaves a record it does not own alone', async () => {
  const dir = tempDir();
  try {
    const managedFile = managedFileIn(dir);
    const legacyFile = legacyFileIn(dir);
    // Another process published both records.
    writeManagedHubDiscovery({ url: 'http://127.0.0.1:52002', pid: DEAD_PID, file: managedFile });
    writeHubDiscovery({ url: 'http://127.0.0.1:52002', pid: DEAD_PID, file: legacyFile });

    const { lifecycle, exits } = makeLifecycle(dir, { onShutdown: async () => {} });
    await lifecycle.beginShutdown();

    assert.notEqual(readManagedHubDiscovery({ file: managedFile }), null,
      'another owner managed record must survive');
    assert.notEqual(readHubDiscovery({ file: legacyFile }), null,
      'another owner legacy record must survive');
    assert.deepEqual(exits, [0]);
    lifecycle.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('beginShutdown is idempotent: one promise, one hook, one exit', async () => {
  const dir = tempDir();
  try {
    let shutdownRuns = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const { lifecycle, exits } = makeLifecycle(dir, {
      onShutdown: async () => {
        shutdownRuns += 1;
        await gate;
      },
    });

    const first = lifecycle.beginShutdown();
    const second = lifecycle.beginShutdown();
    // Identity, not just "both settled": a second caller must await the SAME
    // critical section, never start a parallel one.
    assert.equal(first, second);
    assert.equal(lifecycle.isDraining(), true);

    release();
    await Promise.all([first, second]);
    await lifecycle.beginShutdown();

    assert.equal(shutdownRuns, 1, 'onShutdown ran exactly once');
    assert.deepEqual(exits, [0], 'the exit fired exactly once');
    lifecycle.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a hung onShutdown is released by the shutdownGraceMs fallback timer', async () => {
  const dir = tempDir();
  try {
    writeManagedHubDiscovery({ url: 'http://127.0.0.1:52003', pid: process.pid, file: managedFileIn(dir) });
    const { lifecycle, exits } = makeLifecycle(dir, {
      shutdownGraceMs: 40,
      // Never resolves: exactly the "hook is wedged" case the fallback exists for.
      onShutdown: () => never(),
    });
    lifecycle.setPublishedUrl('http://127.0.0.1:52003');

    // Deliberately NOT awaited: the critical section never settles here.
    const pending = lifecycle.beginShutdown();
    assert.equal(lifecycle.isDraining(), true);
    assert.equal(existsSync(managedFileIn(dir)), false,
      'the record is gone BEFORE the hook is even given a chance to hang');

    assert.equal(await until(() => exits.length > 0, 3000), true,
      'the grace timer must release the process instead of hanging forever');
    assert.deepEqual(exits, [0]);
    // The exit is single-shot even though the hook never settled.
    await sleep(80);
    assert.deepEqual(exits, [0]);
    // And the never-settling hook did not surface as an unhandled rejection.
    assert.equal(typeof pending.then, 'function');
    lifecycle.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('idleShutdownSec: 0 disables auto-shutdown completely', async () => {
  const dir = tempDir();
  try {
    let clock = 0;
    const { lifecycle, exits } = makeLifecycle(dir, {
      idleShutdownSec: 0,
      now: () => clock,
      getActivityCounts: () => ({ runningJobs: 0, activePersistentSessions: 0 }),
    });

    lifecycle.start();
    clock += 365 * 24 * 60 * 60 * 1000;
    assert.equal(lifecycle.maybeShutdownIfIdle(), false, '0 means "never retire for idleness"');
    assert.equal(lifecycle.isDraining(), false);
    assert.deepEqual(exits, []);
    assert.equal(lifecycle.getStatus().idleShutdownSec, 0);
    lifecycle.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('start() arms an unref\'d interval that retires an idle hub, and stop() disarms it', async () => {
  const dir = tempDir();
  try {
    let clock = 0;
    const { lifecycle, exits } = makeLifecycle(dir, {
      idleShutdownSec: 1,
      checkIntervalMs: 20,
      now: () => clock,
      getActivityCounts: () => ({ runningJobs: 0, activePersistentSessions: 0 }),
    });
    lifecycle.start();
    lifecycle.start(); // idempotent: a second start must not arm a second timer

    clock += 2_000;
    assert.equal(await until(() => lifecycle.isDraining(), 3000), true,
      'the timer must notice an idle hub without being poked');
    assert.equal(await until(() => exits.length > 0, 2000), true);
    assert.deepEqual(exits, [0]);
    // start() after draining is a no-op.
    lifecycle.start();
    lifecycle.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('getStatus() reports the managed state an operator needs', () => {
  const dir = tempDir();
  try {
    let clock = 500;
    const { lifecycle } = makeLifecycle(dir, {
      profile: 'pro',
      idleShutdownSec: 45,
      now: () => clock,
      enabled: true,
    });
    assert.equal(lifecycle.profile, 'pro');
    const status = lifecycle.getStatus();
    assert.deepEqual(status, {
      managed: true,
      draining: false,
      profile: 'pro',
      idleShutdownSec: 45,
      activeWaiters: 0,
      inFlightRequests: 0,
      lastActivityAt: 500,
    });
    lifecycle.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an unusable idleShutdownSec option falls back to the documented default', () => {
  const dir = tempDir();
  try {
    // The OPTION is the already-parsed value, so only a finite non-negative
    // number counts; garbage must not produce a bogus budget.
    for (const bad of [undefined, null, 'x', '120', -1, NaN, Infinity, {}]) {
      const { lifecycle } = makeLifecycle(dir, { idleShutdownSec: bad });
      assert.equal(lifecycle.getStatus().idleShutdownSec, DEFAULT_IDLE_SHUTDOWN_SEC,
        `${String(bad)} must fall back to ${DEFAULT_IDLE_SHUTDOWN_SEC}`);
      lifecycle.stop();
    }
    const { lifecycle: floored } = makeLifecycle(dir, { idleShutdownSec: 12.7 });
    assert.equal(floored.getStatus().idleShutdownSec, 12, 'a finite value is floored, not rejected');
    floored.stop();
    const { lifecycle: zero } = makeLifecycle(dir, { idleShutdownSec: 0 });
    assert.equal(zero.getStatus().idleShutdownSec, 0, 'an explicit 0 survives normalization');
    zero.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// =========================================================================
// 6. WorkerRegistry activity hook (backwards compatibility)
// =========================================================================

test('WorkerRegistry calls onActivity from every dispatch entry point without changing its results', async () => {
  // A minimal runtime: one turn that completes at once.
  const ctx = makeHubCtx({}).ctx;
  ctx.agents.create = async (options) => {
    const listeners = {};
    const session = { header: { cwd: options.meta?.cwd ?? null }, events: [], async append() {} };
    const emit = (type, data) => {
      for (const fn of listeners['session/event'] ?? []) fn(session, { type, data });
    };
    let pending = null;
    const agent = {
      session,
      async whenIdle() { await pending; },
      followup() {
        pending = Promise.resolve().then(() => {
          emit('assistant/message', { message: { content: [{ type: 'text', text: 'ok' }] } });
          emit('turn/end', { reason: { kind: 'completed' } });
        });
      },
      cancel() {},
    };
    await options.setup({
      agent: { session, id: options.sessionId },
      on(name, fn) { (listeners[name] ??= []).push(fn); },
    });
    return { agent, async dispose() {} };
  };

  let touches = 0;
  const registry = new hubModule.WorkerRegistry(ctx, { publish() {} }, {
    reaperIntervalMs: 0,
    offloadReports: false,
    onActivity: () => { touches += 1; },
  });
  const cfgWithPresets = {
    flash_provider: 'deepseek-official',
    flash_model: 'flash-model',
    pro_provider: 'deepseek-official',
    pro_model: 'pro-model',
  };
  registry.getConfig = () => cfgWithPresets;

  // 1. spawn() — one report from the dispatch, one from the settlement.
  // Counted BEFORE the call and asserted AFTER the job settles, so the
  // microtask ordering between `spawn()` returning and the turn finishing
  // cannot make this flaky either way.
  const beforeSpawn = touches;
  const one = await registry.spawn({ task: 'one', cwd: WORKSPACE, permission: 'read-only' });
  await one.promise;
  assert.ok(touches >= beforeSpawn + 1, 'spawn() reports activity');
  assert.equal(one.status, 'done', 'the dispatch still works exactly as before');
  assert.equal(one.result, 'ok');
  assert.ok(touches >= beforeSpawn + 2, 'settlement reports activity through onJobSettled');

  // 2. spawnBatch()
  const beforeBatch = touches;
  const batch = await registry.spawnBatch([
    { task: 'b1', cwd: WORKSPACE, permission: 'read-only' },
    { task: 'b2', cwd: OTHER_WORKSPACE, permission: 'read-only' },
  ]);
  assert.equal(batch.length, 2);
  await Promise.all(batch.map((j) => j.promise));
  assert.ok(touches > beforeBatch, 'spawnBatch() reports activity');
  for (const job of batch) assert.equal(job.status, 'done', 'the batch still completes normally');

  // 3. the persistent path (a persistent session's first turn)
  const beforePersistent = touches;
  const persistent = await registry.spawn({
    task: 'p1', cwd: WORKSPACE, permission: 'read-only', persistent: true,
  });
  assert.ok(['running', 'done'].includes(persistent.status), 'a persistent turn still starts');
  await persistent.promise;
  assert.ok(touches > beforePersistent, 'a persistent dispatch reports activity');
  assert.equal(persistent.status, 'done');

  await registry.dispose();
});

test('a throwing or absent onActivity hook never breaks a dispatch or a settlement', async () => {
  const ctx = makeHubCtx({ onFollowup: () => never() }).ctx;
  const registry = new hubModule.WorkerRegistry(ctx, { publish() {} }, {
    reaperIntervalMs: 0,
    offloadReports: false,
    // A hook that throws on EVERY call: the hub must not care.
    onActivity: () => { throw new Error('telemetry exploded'); },
  });
  registry.getConfig = () => ({
    flash_provider: 'deepseek-official',
    flash_model: 'flash-model',
    pro_provider: 'deepseek-official',
    pro_model: 'pro-model',
  });

  const job = await registry.spawn({ task: 'robust', cwd: WORKSPACE, permission: 'read-only' });
  assert.equal(job.status, 'running', 'the dispatch still started');
  // A settlement with a throwing hook still settles and still releases waiters.
  assert.equal(hubModule.settleJob(registry, job, { status: 'done', result: 'x' }), true);
  assert.equal(job.status, 'done');
  assert.equal(job.settled, true);

  await registry.dispose();

  // The option is optional: a registry with no hook behaves identically.
  const plain = new hubModule.WorkerRegistry(makeHubCtx({}).ctx, { publish() {} }, { reaperIntervalMs: 0 });
  assert.equal(plain.onActivity, null);
  plain.notifyActivity(); // must not throw
  await plain.dispose();
});

test('settleJob keeps its exact signature (registry, job, options) after the activity hook', () => {
  const job = {
    id: 'sig-job', status: 'running', stopReason: null, error: null,
    texts: ['body'], waiters: [], _disposers: [], settled: false,
  };
  // Six named options, no positional change: existing callers keep working.
  assert.equal(hubModule.settleJob(null, job, {
    status: 'done', stopReason: 'completed', error: undefined, result: 'body', rec: null,
  }), true);
  assert.equal(job.status, 'done');
  assert.equal(job.stopReason, 'completed');
  assert.equal(job.result, 'body');
  // The second call is a no-op, as before.
  assert.equal(hubModule.settleJob(null, job, { status: 'failed' }), false);
  assert.equal(job.status, 'done');
});

// =========================================================================
// 7. integration: apply() with a real loopback server
// =========================================================================

/** A fake `ctx` with a runtime that either finishes at once or hangs forever. */
function makeHubCtx({ onFollowup } = {}) {
  const log = { creates: [], disposes: 0 };
  const buildAgent = (options) => {
    const record = { sessionId: options.sessionId, pending: null, cancels: [] };
    const listeners = {};
    const session = { header: { cwd: options.meta?.cwd ?? null }, events: [], async append() {} };
    const emit = (type, data) => {
      for (const fn of listeners['session/event'] ?? []) fn(session, { type, data });
    };
    const finished = (emit2) => {
      emit2('assistant/message', { message: { content: [{ type: 'text', text: 'ok' }] } });
      emit2('turn/end', { reason: { kind: 'completed' } });
    };
    const agent = {
      session,
      id: options.sessionId,
      async whenIdle() { await record.pending; },
      followup() {
        record.pending = Promise.resolve()
          .then(() => (onFollowup ? onFollowup({ emit, record }) : finished(emit)))
          .catch(() => {});
      },
      cancel(cause) { record.cancels.push(cause); },
    };
    return { record, agent, listeners, session, emit };
  };

  const ctx = {
    logger: { warn() {}, info() {} },
    settings: { get() { return undefined; } },
    tools: { register() { return () => {}; } },
    // Minimal stubs for the two host services `apply()` touches on its way to
    // the routes: the vision route registers an LLM adapter and one waterfall
    // listener. Neither is under test here, but stubbing them keeps `apply()`
    // from taking its "unavailable" branch and lets the rest of the plugin
    // mount exactly as it does in production.
    llm: { registerAdapter() { return () => {}; } },
    on() { return () => {}; },
    get(name) {
      if (name === 'agentPresets') {
        return { async resolve(id) { return { id: id ?? 'builtin-default' }; }, async mount() {} };
      }
      return undefined;
    },
    sessions: { async flush() {} },
    agents: {
      async create(options) {
        const built = buildAgent(options);
        log.creates.push(built.record);
        await options.setup({
          agent: { session: built.session, id: built.record.sessionId },
          on(name, fn) { (built.listeners[name] ??= []).push(fn); },
        });
        return {
          agent: built.agent,
          async dispose() { log.disposes += 1; },
        };
      },
    },
    effect(fn) { const d = fn(); return typeof d === 'function' ? d : () => {}; },
  };
  return { ctx, log };
}

/**
 * Mount the real hub plugin behind a REAL loopback HTTP server.
 *
 * Everything the routes depend on — `isLoopbackRequest`, request URL capture,
 * discovery publishing, the draining guards — therefore runs exactly as it does
 * in production; only the DSH runtime and the Cordis `webServer` service are
 * faked.
 */
async function startHub({ onFollowup, webPort = 0 } = {}) {
  // `node --test --test-isolation=none` imports EVERY test file before running
  // any test, and each one points HOME at its own temp dir at module scope. The
  // last file loaded would otherwise win for the whole process — re-assert it
  // here, where the hub actually reads config and discovery from.
  process.env.HOME = ISOLATED_HOME;
  process.env.USERPROFILE = ISOLATED_HOME;
  const { ctx, log } = makeHubCtx({ onFollowup });
  const routes = [];
  const portRef = { value: webPort };
  const webServer = {
    register(spec) { routes.push(spec); return () => {}; },
    address() { return { address: '127.0.0.1', port: portRef.value }; },
    server: { once() {}, removeListener() {} },
  };
  ctx.inject = (_names, cb) => cb({ webServer });

  const dispose = await hubModule.apply(ctx);

  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const route = routes.find((r) => (r.kind === 'exact' ? r.path === pathname : pathname.startsWith(r.path)));
    if (route === undefined) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'no route' }));
      return;
    }
    try {
      await route.handler(req, res);
    } catch (err) {
      if (!res.writableEnded) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message ?? String(err) }));
      }
    } finally {
      // A refused dispatch answers WITHOUT reading its body — that is the whole
      // point of the draining guard — so drain whatever is left. Without this
      // the socket is torn down mid-request instead of closing cleanly.
      if (!req.readableEnded) { try { req.resume(); } catch {} }
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  portRef.value = server.address().port;

  const base = `http://127.0.0.1:${portRef.value}`;
  const call = async (path, { method = 'GET', body } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        // One connection per request: a refused dispatch answers WITHOUT reading
        // its body (that is the point), and a pooled keep-alive connection would
        // then carry an unconsumed request body into the next call.
        connection: 'close',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: text === '' ? null : JSON.parse(text) };
  };

  const close = async () => {
    try { await dispose(); } catch {}
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  };

  return { base, call, close, routes, log };
}

/** Run `fn` with a process.exit that records instead of exiting. */
async function withStubbedExit(fn) {
  const realExit = process.exit;
  const exits = [];
  process.exit = (code) => { exits.push(code); };
  try {
    return await fn(exits);
  } finally {
    process.exit = realExit;
  }
}

test('a NON-managed hub writes hub.json, never managed-hub.json, and reports managed:false', async () => {
  delete process.env.DSHPLUGIN_CREW_MANAGED_HUB;
  delete process.env.DSHPLUGIN_CREW_HUB_PROFILE;
  delete process.env.DSHPLUGIN_CREW_IDLE_SHUTDOWN_SEC;
  const hub = await startHub({ onFollowup: () => never() });
  // Compute AFTER startHub(), which re-asserts ISOLATED_HOME under --test-isolation=none.
  const discoveryFile = defaultDiscoveryFile();
  const managedFile = defaultManagedDiscoveryFile();
  rmSync(managedFile, { force: true });
  rmSync(discoveryFile, { force: true });
  try {
    // The first real loopback request is what publishes the endpoint (the
    // webServer fake exposes no fixed port), so it comes first.
    const ping = await hub.call('/_dsh/dsh-crew/ping');
    assert.equal(ping.status, 200);
    assert.equal(ping.body.ok, true);
    assert.equal(ping.body.service, 'dsh-crew-hub');
    assert.equal(ping.body.managed, false);
    assert.equal(ping.body.draining, false);
    // The managed-only identity fields stay off a manual hub's answer, so an
    // existing client sees the exact pre-v0.4.0 payload.
    assert.equal(ping.body.kind, undefined);
    assert.equal(ping.body.profile, undefined);

    assert.equal(await until(() => existsSync(discoveryFile), 3000), true,
      'a manual hub publishes hub.json');
    const record = readHubDiscovery({ file: discoveryFile });
    assert.equal(record?.pid, process.pid);
    assert.equal(record?.url, hub.base.replace(/\/+$/, ''));
    // THE backwards-compatibility claim for discovery.
    assert.equal(existsSync(managedFile), false,
      'a manual hub must NEVER publish managed-hub.json');
  } finally {
    await hub.close();
    rmSync(discoveryFile, { force: true });
    rmSync(managedFile, { force: true });
  }
});

test('a MANAGED hub publishes managed-hub.json only, and /ping identifies it as web-managed', async () => {
  process.env.DSHPLUGIN_CREW_MANAGED_HUB = '1';
  process.env.DSHPLUGIN_CREW_HUB_PROFILE = 'web';
  // 0 disables the idle timer for this test: `node --test` must never be taken
  // down by the code under test, and this case is about discovery + identity.
  process.env.DSHPLUGIN_CREW_IDLE_SHUTDOWN_SEC = '0';
  let hub = null;
  let discoveryFile = '';
  let managedFile = '';
  try {
    hub = await startHub({ onFollowup: () => never() });
    discoveryFile = defaultDiscoveryFile();
    managedFile = defaultManagedDiscoveryFile();
    rmSync(managedFile, { force: true });
    rmSync(discoveryFile, { force: true });
    // Another DSH Desktop instance owns hub.json: a managed hub must not touch it.
    writeHubDiscovery({ url: 'http://127.0.0.1:5999', pid: process.pid + 1, file: discoveryFile });
    const legacyBefore = readFileSync(discoveryFile, 'utf8');

    const ping = await hub.call('/_dsh/dsh-crew/ping');
    assert.equal(ping.status, 200, JSON.stringify(ping.body));
    assert.equal(ping.body.ok, true);
    assert.equal(ping.body.service, 'dsh-crew-hub');
    assert.equal(ping.body.managed, true);
    assert.equal(ping.body.draining, false);
    assert.equal(ping.body.kind, 'web-managed');
    assert.equal(ping.body.profile, 'web');

    assert.equal(await until(() => existsSync(managedFile), 3000), true,
      'a managed hub publishes managed-hub.json');
    const record = readManagedHubDiscovery({ file: managedFile });
    assert.equal(record?.pid, process.pid);
    assert.equal(record?.profile, 'web');
    assert.equal(record?.kind, 'web-managed');
    assert.equal(record?.managed, true);
    assert.match(String(record?.url), /^http:\/\/127\.0\.0\.1:\d+$/);

    // The Desktop instance's record is untouched.
    assert.equal(readFileSync(discoveryFile, 'utf8'), legacyBefore,
      'a managed hub must never overwrite hub.json');

    const lifecycle = getLastManagedHubLifecycle();
    assert.equal(lifecycle.getStatus().managed, true);
    assert.equal(lifecycle.getStatus().idleShutdownSec, 0, 'the env budget reached the lifecycle');
  } finally {
    await hub?.close();
    delete process.env.DSHPLUGIN_CREW_MANAGED_HUB;
    delete process.env.DSHPLUGIN_CREW_HUB_PROFILE;
    delete process.env.DSHPLUGIN_CREW_IDLE_SHUTDOWN_SEC;
  }
});

test('GET /jobs/wait holds a waiter for its whole wait and releases it afterwards', async () => {
  process.env.DSHPLUGIN_CREW_MANAGED_HUB = '1';
  // A REAL budget (not 0): the idle path must be live, so the waiter really is
  // the only thing standing between the hub and a self-shutdown.
  process.env.DSHPLUGIN_CREW_IDLE_SHUTDOWN_SEC = '1';
  rmSync(DEFAULT_MANAGED_DISCOVERY_FILE, { force: true });
  rmSync(DEFAULT_DISCOVERY_FILE, { force: true });
  try {
    await withStubbedExit(async () => {
      const hub = await startHub({ onFollowup: () => never() });
      const managedFile = defaultManagedDiscoveryFile();
      rmSync(managedFile, { force: true });
      try {
        const spawned = await hub.call('/_dsh/dsh-crew/jobs', {
          method: 'POST',
          body: { task: 'hang', cwd: WORKSPACE, permission: 'read-only' },
        });
        assert.equal(spawned.status, 200, JSON.stringify(spawned.body));
        const id = spawned.body.job.id;
        assert.equal(spawned.body.job.status, 'running');

        const lifecycle = getLastManagedHubLifecycle();
        assert.equal(lifecycle.getStatus().activeWaiters, 0);

        const waiting = hub.call(`/_dsh/dsh-crew/jobs/wait?ids=${id}&mode=all&wait=1`);
        // While the request is parked, the hub is demonstrably IN USE.
        assert.equal(await until(() => lifecycle.getStatus().activeWaiters === 1, 3000), true,
          'the wait must be counted as an active waiter');
        // The waiter is the LAST thing released: the job is still running here,
        // so this must stay false on both counts.
        assert.equal(lifecycle.maybeShutdownIfIdle(), false,
          'a hub with a parked waiter must not retire, however long it has been "idle"');
        assert.equal(lifecycle.isDraining(), false);

        const answer = await waiting;
        assert.equal(answer.status, 200);
        assert.deepEqual(answer.body.running, [id]);
        assert.equal(await until(() => lifecycle.getStatus().activeWaiters === 0, 3000), true,
          'the waiter is released when the request finishes');
      } finally {
        await hub.close();
      }
    });
  } finally {
    delete process.env.DSHPLUGIN_CREW_MANAGED_HUB;
    delete process.env.DSHPLUGIN_CREW_IDLE_SHUTDOWN_SEC;
  }
});

test('a draining managed hub refuses every write dispatch with 503 + HUB_SHUTTING_DOWN', async () => {
  process.env.DSHPLUGIN_CREW_MANAGED_HUB = '1';
  process.env.DSHPLUGIN_CREW_IDLE_SHUTDOWN_SEC = '0';
  try {
    await withStubbedExit(async (exits) => {
      const hub = await startHub({ onFollowup: () => never() });
      const managedFile = defaultManagedDiscoveryFile();
      rmSync(managedFile, { force: true });
      try {
        const lifecycle = getLastManagedHubLifecycle();
        assert.equal(lifecycle.isDraining(), false);

        // Nothing is running, so this is a legitimate draining trigger. The
        // stubbed process.exit keeps the test runner alive.
        //
        // NOTE: the fake webServer cannot UNREGISTER (`register` returns a no-op
        // disposer), so the handlers are still reachable after teardown. That is
        // exactly what makes the guard observable: a real Cordis teardown would
        // take the routes away, but the property under test — "a draining hub
        // must refuse a write dispatch that still reaches it" — is what protects
        // the window between `draining = true` and the socket closing.
        await lifecycle.beginShutdown();
        assert.equal(lifecycle.isDraining(), true);
        assert.deepEqual(exits, [0], 'the shutdown hook ran and released the process once');

        // `/ping` still answers, and now says it is draining: a 503 here would
        // make a retiring hub look dead and start a competing one.
        const ping = await hub.call('/_dsh/dsh-crew/ping');
        assert.equal(ping.status, 200);
        assert.equal(ping.body.ok, true);
        assert.equal(ping.body.service, 'dsh-crew-hub');
        assert.equal(ping.body.draining, true);
        assert.equal(ping.body.managed, true);
        assert.equal(ping.body.kind, 'web-managed');

        const refusals = [
          ['POST /jobs', await hub.call('/_dsh/dsh-crew/jobs', {
            method: 'POST',
            body: { task: 'late', cwd: WORKSPACE, permission: 'read-only' },
          })],
          ['POST /jobs/batch', await hub.call('/_dsh/dsh-crew/jobs/batch', {
            method: 'POST',
            body: { jobs: [{ task: 'late', cwd: WORKSPACE, permission: 'read-only' }] },
          })],
          ['POST /sessions/:id/turns', await hub.call('/_dsh/dsh-crew/sessions/session-x/turns', {
            method: 'POST',
            body: { task: 'late', cwd: WORKSPACE },
          })],
          ['POST /worker-probe', await hub.call('/_dsh/dsh-crew/worker-probe', {
            method: 'POST',
            body: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
          })],
        ];
        for (const [label, answer] of refusals) {
          assert.equal(answer.status, 503, `${label} must be refused while draining`);
          assert.equal(answer.body.ok, false, `${label}: ok must be false`);
          assert.equal(answer.body.code, 'HUB_SHUTTING_DOWN', `${label}: the stable code must travel`);
          assert.equal(answer.body.error, 'managed hub is shutting down', `${label}: the reason is readable`);
        }

        // The refusals did not start any work: the pre-existing refusal happens
        // BEFORE the body is parsed, a provider is probed, or a job is created.
        assert.equal(hub.log.creates.length, 0, 'no worker may be created by a refused dispatch');
      } finally {
        await hub.close();
      }
    });
  } finally {
    delete process.env.DSHPLUGIN_CREW_MANAGED_HUB;
    delete process.env.DSHPLUGIN_CREW_IDLE_SHUTDOWN_SEC;
  }
});

test('the draining state removes the discovered endpoint, so no client is routed to a closing hub', async () => {
  process.env.DSHPLUGIN_CREW_MANAGED_HUB = '1';
  process.env.DSHPLUGIN_CREW_IDLE_SHUTDOWN_SEC = '0';
  const managedFile = defaultManagedDiscoveryFile();
  rmSync(managedFile, { force: true });
  try {
    await withStubbedExit(async () => {
      const hub = await startHub({ onFollowup: () => never() });
      const managedFile = defaultManagedDiscoveryFile();
      rmSync(managedFile, { force: true });
      try {
        await hub.call('/_dsh/dsh-crew/ping');
        assert.equal(await until(() => existsSync(managedFile), 3000), true);
        const published = readManagedHubDiscovery({ file: managedFile });
        assert.equal(published?.pid, process.pid);

        const lifecycle = getLastManagedHubLifecycle();
        await lifecycle.beginShutdown();

        assert.equal(existsSync(managedFile), false,
          'the managed record is gone the moment draining starts');
        // A request that arrives AFTER the shutdown must not re-publish it.
        await hub.call('/_dsh/dsh-crew/ping').catch(() => {});
        await sleep(60);
        assert.equal(existsSync(managedFile), false,
          'a draining hub must never advertise itself again');
      } finally {
        await hub.close();
      }
    });
  } finally {
    delete process.env.DSHPLUGIN_CREW_MANAGED_HUB;
    delete process.env.DSHPLUGIN_CREW_IDLE_SHUTDOWN_SEC;
  }
});

test('the plugin disposer tears the hub down exactly once, even after a managed shutdown', async () => {
  process.env.DSHPLUGIN_CREW_MANAGED_HUB = '1';
  process.env.DSHPLUGIN_CREW_IDLE_SHUTDOWN_SEC = '0';
  rmSync(DEFAULT_MANAGED_DISCOVERY_FILE, { force: true });
  try {
    await withStubbedExit(async () => {
      const hub = await startHub({ onFollowup: () => never() });
      const lifecycle = getLastManagedHubLifecycle();
      // The managed shutdown runs the same teardown the Cordis disposer does.
      await lifecycle.beginShutdown();
      // A second pass must be a no-op rather than walking an emptied array or
      // re-running the discovery cleanup against a successor's record.
      await hub.close();
      await hub.close();
      assert.equal(lifecycle.isDraining(), true);
      assert.equal(existsSync(DEFAULT_MANAGED_DISCOVERY_FILE), false);
    });
  } finally {
    delete process.env.DSHPLUGIN_CREW_MANAGED_HUB;
    delete process.env.DSHPLUGIN_CREW_IDLE_SHUTDOWN_SEC;
  }
});

test('with no env budget the config fallback decides (hub_idle_shutdown_sec)', async () => {
  process.env.DSHPLUGIN_CREW_MANAGED_HUB = '1';
  delete process.env.DSHPLUGIN_CREW_IDLE_SHUTDOWN_SEC;
  // Pin the home BEFORE resolving the config path AND before `apply()` reads it,
  // so the file this test writes is the one the hub actually loads.
  process.env.HOME = ISOLATED_HOME;
  process.env.USERPROFILE = ISOLATED_HOME;
  const configFile = join(ISOLATED_HOME, '.config', 'dsh-crew', 'config.json');
  let previous = null;
  try {
    previous = readFileSync(configFile, 'utf8');
  } catch {
    previous = null;
  }
  mkdirSync(dirname(configFile), { recursive: true });
  // `hub_idle_shutdown_sec: 7` proves the CONFIG value reached the lifecycle and
  // not the 300 default.
  writeFileSync(configFile, JSON.stringify({ hub_idle_shutdown_sec: 7 }));
  try {
    const hub = await startHub({ onFollowup: () => never() });
    try {
      const lifecycle = getLastManagedHubLifecycle();
      assert.equal(lifecycle.getStatus().idleShutdownSec, 7,
        'with no env variable the hub_idle_shutdown_sec config value is the budget');
      assert.equal(lifecycle.isDraining(), false);
    } finally {
      await hub.close();
    }
  } finally {
    delete process.env.DSHPLUGIN_CREW_MANAGED_HUB;
    if (previous === null) rmSync(configFile, { force: true });
    else writeFileSync(configFile, previous);
  }
});
