import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

test('basenameOf and abbrevPath handle Windows backslashes, drive roots, and case-insensitive drive home', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'jobs-view-win-'));
  try {
    await build({
      entryPoints: [join(ROOT, 'src', 'client', 'jobs-view.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      outfile: join(tmp, 'jobs-view.mjs'),
      logLevel: 'silent',
    });
    const { basenameOf, abbrevPath } = await import(pathToFileURL(join(tmp, 'jobs-view.mjs')).href);

    assert.equal(basenameOf('/'), '/');
    assert.equal(basenameOf('/a/b/c/'), 'c');
    assert.equal(basenameOf('D:\\'), 'D:\\');
    assert.equal(basenameOf('D:/'), 'D:\\');
    assert.equal(basenameOf('D:'), 'D:\\');
    assert.equal(basenameOf('D:\\workspace\\project\\crew\\'), 'crew');
    assert.equal(basenameOf('D:\\workspace\\project\\crew'), 'crew');

    assert.equal(abbrevPath('D:\\Users\\a', 'D:\\Users\\a'), '~');
    assert.equal(abbrevPath('d:\\Users\\a', 'D:\\Users\\a\\'), '~');
    assert.equal(abbrevPath('d:\\Users\\a\\repo', 'D:\\Users\\a'), '~\\repo');
    assert.equal(abbrevPath('D:\\Users\\a\\repo', 'd:\\Users\\a\\'), '~\\repo');
    assert.equal(abbrevPath('/home/u/repo', '/home/u'), '~/repo');
    assert.equal(abbrevPath('/home/u2/repo', '/home/u'), '/home/u2/repo');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
