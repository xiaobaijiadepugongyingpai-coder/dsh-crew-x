import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { isAbsoluteCwd, resolveWorkerCwd, canonicalCwd } from '../src/paths.mjs';

test('isAbsoluteCwd accepts POSIX, Windows drive, and UNC paths and rejects relative or invalid values', () => {
  assert.equal(isAbsoluteCwd('/tmp/foo'), true);
  assert.equal(isAbsoluteCwd('/'), true);
  assert.equal(isAbsoluteCwd('D:\\work\\repo'), true);
  assert.equal(isAbsoluteCwd('C:/work/repo'), true);
  assert.equal(isAbsoluteCwd('\\\\server\\share\\dir'), true);
  assert.equal(isAbsoluteCwd('//server/share/dir'), true);

  assert.equal(isAbsoluteCwd(''), false);
  assert.equal(isAbsoluteCwd('.'), false);
  assert.equal(isAbsoluteCwd('relative/dir'), false);
  assert.equal(isAbsoluteCwd('foo\\bar'), false);
  assert.equal(isAbsoluteCwd(null), false);
  assert.equal(isAbsoluteCwd(undefined), false);
  assert.equal(isAbsoluteCwd(42), false);
});

test('canonicalCwd does not re-root POSIX leading-slash paths on Windows (M-37)', () => {
  if (process.platform === 'win32') {
    assert.equal(canonicalCwd('/tmp/foo'), '/tmp/foo');
    assert.equal(canonicalCwd('/tmp/a/../b/'), '/tmp/b/');
    assert.equal(canonicalCwd('D:/work/sub/../repo'), resolve('D:\\work\\repo'));
    assert.equal(canonicalCwd('D:\\work\\repo'), resolve('D:\\work\\repo'));
    assert.equal(canonicalCwd('\\\\server\\share\\a\\..\\b'), '\\\\server\\share\\b');
    assert.equal(canonicalCwd('//server/share/a/../b'), '\\\\server\\share\\b');
  } else {
    assert.equal(canonicalCwd('/tmp/a/../b'), '/tmp/b');
    assert.equal(canonicalCwd('D:\\work\\a\\..\\b'), 'D:\\work\\b');
  }
});

test('resolveWorkerCwd handles default sentinels, relative paths, and cross-platform absolutes', () => {
  const base = process.platform === 'win32' ? 'D:\\base\\ws' : '/base/ws';
  for (const sentinel of [undefined, null, '', '.', 'current']) {
    assert.equal(resolveWorkerCwd(sentinel, base), resolve(base));
  }
  assert.equal(resolveWorkerCwd('sub/dir', base), resolve(base, 'sub/dir'));
  if (process.platform === 'win32') {
    assert.equal(resolveWorkerCwd('/tmp/foreign', base), '/tmp/foreign');
    assert.equal(resolveWorkerCwd('C:/a/b', base), 'C:\\a\\b');
  } else {
    assert.equal(resolveWorkerCwd('/tmp/native', base), '/tmp/native');
    assert.equal(resolveWorkerCwd('C:\\a\\b', base), 'C:\\a\\b');
  }
});
