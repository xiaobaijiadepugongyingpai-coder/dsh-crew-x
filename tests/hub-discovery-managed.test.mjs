import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DEFAULT_HUB_BOOT_LOCK_FILE,
  DEFAULT_MANAGED_DISCOVERY_FILE,
  DEFAULT_MANAGED_HUB_LOG_FILE,
  acquireBootLock,
  readHubDiscovery,
  readManagedHubDiscovery,
  releaseBootLock,
  removeManagedHubDiscoveryIfOwned,
  writeHubDiscovery,
  writeManagedHubDiscovery,
} from '../src/hub-discovery.mjs';

const DEAD_PID = 999999999;

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'dsh-managed-disc-'));
}

test('managed default paths live beside hub.json under ~/.config/dsh-crew', () => {
  assert.match(DEFAULT_MANAGED_DISCOVERY_FILE, /\.config[/\\]dsh-crew[/\\]managed-hub\.json$/);
  assert.match(DEFAULT_HUB_BOOT_LOCK_FILE, /\.config[/\\]dsh-crew[/\\]hub-boot\.lock$/);
  assert.match(DEFAULT_MANAGED_HUB_LOG_FILE, /\.config[/\\]dsh-crew[/\\]managed-hub\.log$/);
});

test('managed-hub.json round-trips, validates input, and honors owner-safe removal', () => {
  const dir = tempDir();
  const file = join(dir, 'managed-hub.json');
  try {
    assert.equal(readManagedHubDiscovery({ file }), null);

    // Invalid URLs and PIDs are rejected exactly like the Desktop record.
    assert.throws(() => writeManagedHubDiscovery({ url: 'http://evil.example:3080', pid: process.pid, file }));
    assert.throws(() => writeManagedHubDiscovery({ url: 'http://127.0.0.1:51234', pid: 0, file }));

    const written = writeManagedHubDiscovery({ url: 'http://0.0.0.0:51234/', pid: process.pid, file });
    assert.equal(written.url, 'http://127.0.0.1:51234');
    assert.equal(written.pid, process.pid);
    assert.equal(written.profile, 'web');
    assert.equal(written.kind, 'web-managed');
    assert.equal(written.managed, true);

    const read = readManagedHubDiscovery({ file });
    assert.equal(read?.url, 'http://127.0.0.1:51234');
    assert.equal(read?.pid, process.pid);
    assert.equal(read?.profile, 'web');
    assert.equal(read?.kind, 'web-managed');
    assert.equal(read?.managed, true);
    assert.equal(typeof read?.updatedAt, 'string');

    // A custom profile/kind is preserved verbatim.
    writeManagedHubDiscovery({ url: 'http://127.0.0.1:51234', pid: process.pid, profile: 'pro', kind: 'web-managed-custom', file });
    assert.equal(readManagedHubDiscovery({ file })?.profile, 'pro');
    assert.equal(readManagedHubDiscovery({ file })?.kind, 'web-managed-custom');

    // Ownership: a different PID, a mismatched URL, or a bogus URL never deletes.
    assert.equal(removeManagedHubDiscoveryIfOwned({ pid: process.pid + 1, file }), false);
    assert.equal(removeManagedHubDiscoveryIfOwned({ pid: process.pid, url: 'http://127.0.0.1:59999', file }), false);
    assert.equal(removeManagedHubDiscoveryIfOwned({ pid: process.pid, url: 'not-a-url', file }), false);
    assert.notEqual(readManagedHubDiscovery({ file }), null);

    // Corrupt / non-loopback records are rejected on read.
    writeFileSync(file, JSON.stringify({ url: 'https://evil.example:3080', pid: process.pid }));
    assert.equal(readManagedHubDiscovery({ file }), null);
    writeFileSync(file, '{not-valid-json');
    assert.equal(readManagedHubDiscovery({ file }), null);

    // Matching PID + URL removes cleanly.
    writeManagedHubDiscovery({ url: 'http://127.0.0.1:51234', pid: process.pid, file });
    assert.equal(removeManagedHubDiscoveryIfOwned({ pid: process.pid, url: 'http://127.0.0.1:51234', file }), true);
    assert.equal(readManagedHubDiscovery({ file }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('acquireBootLock is mutually exclusive and releaseBootLock checks token or pid', () => {
  const dir = tempDir();
  const file = join(dir, 'hub-boot.lock');
  try {
    assert.throws(() => acquireBootLock({ file, pid: 0 }), /positive integer/);
    assert.throws(() => acquireBootLock({ file, pid: -5 }), /positive integer/);

    const first = acquireBootLock({ file });
    assert.equal(first.acquired, true);
    assert.equal(first.file, file);
    assert.equal(first.pid, process.pid);
    assert.match(first.token, /^[0-9a-f]{24}$/);

    const stored = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(stored.pid, process.pid);
    assert.equal(stored.token, first.token);
    assert.equal(typeof stored.createdAtMs, 'number');
    assert.equal(stored.startedAt, new Date(stored.createdAtMs).toISOString());

    // A second contender sees a live, fresh holder and refuses to take over.
    const second = acquireBootLock({ file });
    assert.equal(second.acquired, false);
    assert.equal(second.holder?.token, first.token);
    assert.equal(second.holder?.pid, process.pid);

    // Releasing with the wrong token must not steal the lock.
    assert.equal(releaseBootLock({ file, token: 'not-the-token' }), false);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).token, first.token);

    // releaseBootLock never throws on junk input or missing ownership fields.
    assert.equal(releaseBootLock(null), false);
    assert.equal(releaseBootLock(undefined), false);
    assert.equal(releaseBootLock('nope'), false);
    assert.equal(releaseBootLock({}), false);
    assert.equal(releaseBootLock({ file }), false);
    assert.equal(releaseBootLock({ file: 42 }), false);
    assert.equal(releaseBootLock({ file: join(dir, 'missing.lock') }), false);

    // PID-only release path (no token) works when the PID matches.
    assert.equal(releaseBootLock({ file, pid: process.pid }), true);
    assert.equal(existsSync(file), false);
    assert.equal(releaseBootLock({ file, pid: process.pid }), false);

    // The lock helper returned by a successful acquire releases only its own lock.
    const third = acquireBootLock({ file });
    assert.equal(third.acquired, true);
    assert.equal(third.release(), true);
    assert.equal(third.release(), false);

    // A pid-only release against someone else's live lock is refused.
    const fourth = acquireBootLock({ file });
    assert.equal(fourth.acquired, true);
    const otherPid = process.pid + 12345;
    assert.equal(releaseBootLock({ file, pid: otherPid }), false);
    assert.equal(releaseBootLock({ file, token: fourth.token }), true);
    assert.equal(existsSync(file), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('acquireBootLock self-heals a dead holder PID', () => {
  const dir = tempDir();
  const file = join(dir, 'hub-boot.lock');
  try {
    writeFileSync(file, JSON.stringify({
      pid: DEAD_PID,
      startedAt: new Date().toISOString(),
      createdAtMs: Date.now(),
      token: 'dead-holder',
    }, null, 2) + '\n');

    const lock = acquireBootLock({ file, staleMs: 30_000 });
    assert.equal(lock.acquired, true);
    assert.notEqual(lock.token, 'dead-holder');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, process.pid);
    assert.equal(lock.release(), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('acquireBootLock self-heals a stale lock even when the holder PID is alive', () => {
  const dir = tempDir();
  const file = join(dir, 'hub-boot.lock');
  try {
    const createdAtMs = Date.now() - 120_000;
    writeFileSync(file, JSON.stringify({
      pid: process.pid,
      startedAt: new Date(createdAtMs).toISOString(),
      createdAtMs,
      token: 'stale-holder',
    }, null, 2) + '\n');

    const lock = acquireBootLock({ file, staleMs: 30_000 });
    assert.equal(lock.acquired, true);
    assert.notEqual(lock.token, 'stale-holder');
    assert.equal(lock.release(), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('acquireBootLock self-heals a corrupt or incomplete lock file', () => {
  const dir = tempDir();
  try {
    for (const corrupt of ['{not-json', 'null', '[]', JSON.stringify({ createdAtMs: Date.now() }), JSON.stringify({ pid: 0, createdAtMs: Date.now() })]) {
      const file = join(dir, 'hub-boot.lock');
      writeFileSync(file, corrupt);
      const lock = acquireBootLock({ file });
      assert.equal(lock.acquired, true, `expected self-heal for lock payload ${corrupt}`);
      assert.equal(lock.release(), true);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('acquireBootLock creates the lock directory recursively', () => {
  const dir = tempDir();
  const file = join(dir, 'nested', 'deeper', 'hub-boot.lock');
  try {
    const lock = acquireBootLock({ file });
    assert.equal(lock.acquired, true);
    assert.equal(lock.release(), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readHubDiscovery / writeHubDiscovery stay byte-compatible for standard entries', () => {
  const dir = tempDir();
  const file = join(dir, 'hub.json');
  try {
    // A standard write must not leak the optional v0.4.0 fields.
    const written = writeHubDiscovery({
      url: 'http://127.0.0.1:51234',
      pid: process.pid,
      startedAt: '2026-01-01T00:00:00.000Z',
      file,
    });
    assert.deepEqual(Object.keys(written).sort(), ['pid', 'startedAt', 'updatedAt', 'url']);

    const onDisk = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(Object.keys(onDisk).sort(), ['pid', 'startedAt', 'updatedAt', 'url']);

    const read = readHubDiscovery({ file });
    assert.deepEqual(Object.keys(read ?? {}).sort(), ['pid', 'startedAt', 'updatedAt', 'url']);
    assert.equal(read?.startedAt, '2026-01-01T00:00:00.000Z');
    assert.equal(read?.url, 'http://127.0.0.1:51234');
    assert.equal(read?.pid, process.pid);

    // Optional fields appear only when explicitly provided.
    const withOptionals = writeHubDiscovery({
      url: 'http://127.0.0.1:51234',
      pid: process.pid,
      kind: 'web-managed',
      profile: 'web',
      managed: true,
      file,
    });
    assert.deepEqual(
      Object.keys(withOptionals).sort(),
      ['kind', 'managed', 'pid', 'profile', 'startedAt', 'updatedAt', 'url'],
    );
    const readOptionals = readHubDiscovery({ file });
    assert.equal(readOptionals?.kind, 'web-managed');
    assert.equal(readOptionals?.profile, 'web');
    assert.equal(readOptionals?.managed, true);

    // Empty strings / non-boolean `managed` are not optional "fields present".
    writeFileSync(file, JSON.stringify({
      url: 'http://127.0.0.1:51234',
      pid: process.pid,
      startedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      kind: '',
      profile: '',
      managed: 'yes',
    }));
    const readInvalid = readHubDiscovery({ file });
    assert.deepEqual(Object.keys(readInvalid ?? {}).sort(), ['pid', 'startedAt', 'updatedAt', 'url']);

    // A pre-existing record with only the four standard keys still reads fine.
    writeFileSync(file, JSON.stringify({
      url: 'http://127.0.0.1:51234',
      pid: process.pid,
      startedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }));
    assert.deepEqual(Object.keys(readHubDiscovery({ file }) ?? {}).sort(), ['pid', 'startedAt', 'updatedAt', 'url']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
