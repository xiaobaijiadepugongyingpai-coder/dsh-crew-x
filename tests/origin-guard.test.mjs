// M-48: Unit tests for src/origin-guard.mjs (recursive worker self-amplification guard).

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import {
  ORIGIN_CHAIN_ENV,
  ORIGIN_DEPTH_ENV,
  DEFAULT_ORIGIN_DEPTH_LIMIT,
  readInheritedOrigin,
  formatChain,
  extendOrigin,
} from '../src/origin-guard.mjs';
import { normalizeCwd } from '../src/cwd-lock.mjs';

const TMP = mkdtempSync(join(tmpdir(), 'dsh-crew-origin-guard-'));
after(() => {
  try { rmSync(TMP, { recursive: true, force: true }); } catch {}
});

function makeDir(name) {
  return mkdtempSync(join(TMP, `${name}-`));
}

test('readInheritedOrigin returns empty chain on missing, invalid, or non-array env', () => {
  assert.deepEqual(readInheritedOrigin({}), { chain: [], depth: 0 });
  assert.deepEqual(readInheritedOrigin({ [ORIGIN_CHAIN_ENV]: '' }), { chain: [], depth: 0 });
  assert.deepEqual(readInheritedOrigin({ [ORIGIN_CHAIN_ENV]: 'not json' }), { chain: [], depth: 0 });
  assert.deepEqual(readInheritedOrigin({ [ORIGIN_CHAIN_ENV]: '{"backend":"hub"}' }), { chain: [], depth: 0 });
});

test('readInheritedOrigin sanitizes hops, normalizes cwd, and ignores untrusted DSH_CREW_DEPTH', () => {
  const cwdA = makeDir('a');
  const raw = JSON.stringify([
    null,
    { backend: '', cwd: cwdA },
    { backend: 'hub', cwd: '' },
    { backend: 'hub', cwd: `${cwdA}${sep}.`, source: 'claude-code' },
    { backend: 'agy', cwd: cwdA, source: 123 },
  ]);
  const res = readInheritedOrigin({ [ORIGIN_CHAIN_ENV]: raw, [ORIGIN_DEPTH_ENV]: '999' });
  assert.equal(res.depth, 2);
  assert.deepEqual(res.chain, [
    { backend: 'hub', cwd: normalizeCwd(cwdA), source: 'claude-code' },
    { backend: 'agy', cwd: normalizeCwd(cwdA), source: null },
  ]);
});

test('formatChain renders numbered hops with unknown-host fallback', () => {
  const formatted = formatChain([
    { backend: 'hub', cwd: '/repo', source: 'claude-code' },
    { backend: 'grok', cwd: '/other', source: null },
  ]);
  assert.match(formatted, /1\. claude-code → hub @ \/repo/);
  assert.match(formatted, /2\. unknown-host → grok @ \/other/);
});

test('extendOrigin permits distinct hops up to depthLimit and refuses deeper nesting', () => {
  const cwd1 = makeDir('d1');
  const cwd2 = makeDir('d2');
  const cwd3 = makeDir('d3');
  const cwd4 = makeDir('d4');

  assert.equal(DEFAULT_ORIGIN_DEPTH_LIMIT, 3);
  let state = { chain: [], depth: 0 };

  for (const [idx, dir] of [cwd1, cwd2, cwd3].entries()) {
    const step = extendOrigin({ inherited: state, backend: 'hub', cwd: dir, source: `s${idx + 1}` });
    assert.equal(step.ok, true);
    assert.equal(step.origin.depth, idx + 1);
    state = { chain: step.origin.chain, depth: step.origin.depth };
  }

  const tooDeep = extendOrigin({ inherited: state, backend: 'hub', cwd: cwd4, source: 's4' });
  assert.equal(tooDeep.ok, false);
  assert.equal(tooDeep.error.code, 'origin-depth-exceeded');
  assert.equal(tooDeep.error.depth, 4);
  assert.equal(tooDeep.error.limit, 3);
  assert.match(tooDeep.error.message, /exceeds the configured limit of 3/);

  const raised = extendOrigin({ inherited: state, backend: 'hub', cwd: cwd4, source: 's4', depthLimit: 4 });
  assert.equal(raised.ok, true);
  assert.equal(raised.origin.depth, 4);
});

test('extendOrigin detects (backend, cwd) loops while permitting different backend on same cwd', () => {
  const cwd = makeDir('loop');
  const first = extendOrigin({ inherited: { chain: [], depth: 0 }, backend: 'hub', cwd, source: 'claude-code' });
  assert.equal(first.ok, true);

  // Same cwd, different backend -> allowed.
  const crossBackend = extendOrigin({
    inherited: { chain: first.origin.chain, depth: first.origin.depth },
    backend: 'agy',
    cwd,
    source: 'hub',
  });
  assert.equal(crossBackend.ok, true);

  // Repeat (hub, cwd) with equivalent non-canonical spelling -> blocked.
  const looped = extendOrigin({
    inherited: { chain: crossBackend.origin.chain, depth: crossBackend.origin.depth },
    backend: 'hub',
    cwd: `${cwd}${sep}.`,
    source: 'agy',
  });
  assert.equal(looped.ok, false);
  assert.equal(looped.error.code, 'origin-loop');
  assert.match(looped.error.message, /self-dispatch loop detected/i);
  assert.match(looped.error.message, /claude-code → hub/);
});
