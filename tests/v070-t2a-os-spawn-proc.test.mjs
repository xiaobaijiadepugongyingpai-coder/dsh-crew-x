import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'dsh-crew-t2a-home-'));
const ORIG_HOME = process.env.HOME;
const ORIG_USERPROFILE = process.env.USERPROFILE;
process.env.HOME = TEST_HOME;
process.env.USERPROFILE = TEST_HOME;

const winSpawn = await import('../src/win-spawn.mjs');
const multimodal = await import('../src/multimodal.mjs');
const { MAX_LOCAL_JOBS, registerJob, listJobs, waitJob, cancelJob, getJob } = await import('../src/jobs.mjs');
const { startCliJob } = await import('../src/cli-workers.mjs');

after(() => {
  if (ORIG_HOME === undefined) delete process.env.HOME;
  else process.env.HOME = ORIG_HOME;
  if (ORIG_USERPROFILE === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = ORIG_USERPROFILE;
  rmSync(TEST_HOME, { recursive: true, force: true });
});

// Under `node --test --test-isolation=none`, later-imported test files overwrite
// process.env.HOME/USERPROFILE at module load before any test() runs. Re-assert
// TEST_HOME dynamically around tests that read/write ~/.config/dsh-crew.
async function withTestHome(fn) {
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  process.env.HOME = TEST_HOME;
  process.env.USERPROFILE = TEST_HOME;
  try {
    return await fn();
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
  }
}

function writeFakeCli(dir, baseName, jsBody) {
  const script = join(dir, `${baseName}.mjs`);
  writeFileSync(script, `#!/usr/bin/env node\n${jsBody}\n`, 'utf8');
  if (process.platform === 'win32') {
    const shim = join(dir, `${baseName}.cmd`);
    writeFileSync(shim, `@echo off\r\n"${process.execPath}" "%~dp0${baseName}.mjs" %*\r\n# cmd-shim-target=${baseName}.mjs\r\n`, 'utf8');
    return shim;
  }
  chmodSync(script, 0o755);
  const wrapper = join(dir, baseName);
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, 'utf8');
  chmodSync(wrapper, 0o755);
  return wrapper;
}

test('L-25: dead exports __internals and describeFile are removed', () => {
  assert.equal('__internals' in winSpawn, false);
  assert.equal('describeFile' in multimodal, false);
});

test('H-15: describeViaClaude omits --model for empty or "default" vision_model and passes it otherwise', async () => {
  await withTestHome(async () => {
    const work = mkdtempSync(join(tmpdir(), 't2a-claude-model-'));
    const binDir = join(work, 'bin');
    mkdirSync(binDir, { recursive: true });
    const img = join(work, 'pic.png');
    writeFileSync(img, 'png');
    const argvFile = join(work, 'argv.json');
    writeFakeCli(binDir, 'claude', `
      import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));
      console.log('claude-answer');
    `);
    const prevPath = process.env.PATH;
    const prevKey = process.env.DEEPSEEK_API_KEY;
    process.env.PATH = `${binDir}${delimiter}${prevPath ?? ''}`;
    delete process.env.DEEPSEEK_API_KEY;
    try {
      for (const model of ['', 'default']) {
        const r = await multimodal.describeFileWithProvenance(
          () => ({ vision_provider: 'claude-code', vision_model: model }),
          img,
          `q-${model || 'empty'}`,
        );
        assert.equal(r.text, 'claude-answer');
        const args = JSON.parse(readFileSync(argvFile, 'utf8'));
        assert.equal(args.includes('--model'), false, `model=${JSON.stringify(model)} should omit --model: ${JSON.stringify(args)}`);
      }
      const r2 = await multimodal.describeFileWithProvenance(
        () => ({ vision_provider: 'claude-code', vision_model: 'sonnet' }),
        img,
        'q-sonnet',
      );
      assert.equal(r2.text, 'claude-answer');
      const args2 = JSON.parse(readFileSync(argvFile, 'utf8'));
      const idx = args2.indexOf('--model');
      assert.ok(idx >= 0 && args2[idx + 1] === 'sonnet', `expected --model sonnet, got ${JSON.stringify(args2)}`);
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevKey;
      rmSync(work, { recursive: true, force: true });
    }
  });
});

test('M-31: tomlBasicString escapes quotes, backslashes, and control characters', () => {
  const { tomlBasicString } = multimodal.__customCommandInternals;
  assert.equal(tomlBasicString('gpt-5'), '"gpt-5"');
  assert.equal(tomlBasicString('a"b\\c\nd\u0007'), '"a\\"b\\\\c\\nd\\u0007"');
});

test('M-31: downloadGeneratedImage enforces scheme, size cap, and timeout', async () => {
  const { downloadGeneratedImage } = multimodal.__customCommandInternals;
  await assert.rejects(() => downloadGeneratedImage('file:///etc/passwd'), /http\/https/i);
  await assert.rejects(() => downloadGeneratedImage('data:image/png;base64,AA=='), /http\/https/i);
  await assert.rejects(() => downloadGeneratedImage('http://169.254.169.254/latest/meta-data/'), /link-local|metadata/i);
  await assert.rejects(() => downloadGeneratedImage('not a url'), /Invalid/i);

  const server = http.createServer((req, res) => {
    if (req.url === '/ok') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(Buffer.from('PNG-DATA'));
    } else if (req.url === '/redir-ok') {
      res.writeHead(302, { location: '/ok' });
      res.end();
    } else if (req.url === '/redir-file') {
      res.writeHead(302, { location: 'file:///etc/passwd' });
      res.end();
    } else if (req.url === '/redir-meta') {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
    } else if (req.url === '/redir-loop') {
      res.writeHead(302, { location: '/redir-loop' });
      res.end();
    } else if (req.url === '/big-header') {
      res.writeHead(200, { 'content-length': '1024' });
      res.end(Buffer.alloc(1024));
    } else if (req.url === '/big-stream') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.write(Buffer.alloc(200));
      setTimeout(() => res.end(Buffer.alloc(200)), 10);
    } else if (req.url === '/slow') {
      setTimeout(() => {
        res.writeHead(200);
        res.end('late');
      }, 500);
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    const base = `http://127.0.0.1:${port}`;
    const okBuf = await downloadGeneratedImage(`${base}/ok`, { maxBytes: 100, timeoutMs: 2_000 });
    assert.equal(okBuf.toString(), 'PNG-DATA');
    const redirBuf = await downloadGeneratedImage(`${base}/redir-ok`, { maxBytes: 100, timeoutMs: 2_000 });
    assert.equal(redirBuf.toString(), 'PNG-DATA');
    await assert.rejects(() => downloadGeneratedImage(`${base}/redir-file`, { maxBytes: 100, timeoutMs: 2_000 }), /http\/https/i);
    await assert.rejects(() => downloadGeneratedImage(`${base}/redir-meta`, { maxBytes: 100, timeoutMs: 2_000 }), /link-local|metadata/i);
    await assert.rejects(() => downloadGeneratedImage(`${base}/redir-loop`, { maxBytes: 100, timeoutMs: 2_000 }), /redirects/i);
    await assert.rejects(() => downloadGeneratedImage(`${base}/big-header`, { maxBytes: 100, timeoutMs: 2_000 }), /large|cap/i);
    await assert.rejects(() => downloadGeneratedImage(`${base}/big-stream`, { maxBytes: 100, timeoutMs: 2_000 }), /cap/i);
    await assert.rejects(() => downloadGeneratedImage(`${base}/slow`, { maxBytes: 100, timeoutMs: 80 }), /timed out/i);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('M-31: testProvider keeps abort timer active until /models response body finishes', async () => {
  await withTestHome(async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'vl-1' }] }));
      } else if (req.url === '/chat/completions') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'red' } }] }));
      }
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
      const res = await multimodal.testProvider({
        id: 't1',
        type: 'api',
        base_url: `http://127.0.0.1:${port}`,
        models: ['vl-1'],
      }, 'en');
      assert.equal(res.ok, true, JSON.stringify(res));
      // L-15: testProvider must never leave a shared test-image.png behind.
      assert.equal(existsSync(join(TEST_HOME, '.config', 'dsh-crew', 'test-image.png')), false);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

test('L-15: concurrent testProvider calls use unique temp image paths and clean them up in finally', async () => {
  await withTestHome(async () => {
    const work = mkdtempSync(join(tmpdir(), 't2a-l15-img-'));
    try {
      const cli = writeFakeCli(work, 'echo-img', `
        import { existsSync } from 'node:fs';
        import { basename } from 'node:path';
        const img = process.argv[2];
        if (!existsSync(img)) process.exit(2);
        setTimeout(() => console.log(basename(img)), 40);
      `);
      const entry = { id: 'cli-l15', type: 'cli', vision_command: [cli, '{image}'] };
      const [r1, r2] = await Promise.all([
        multimodal.testProvider(entry, 'en'),
        multimodal.testProvider(entry, 'en'),
      ]);
      assert.equal(r1.ok, true, JSON.stringify(r1));
      assert.equal(r2.ok, true, JSON.stringify(r2));
      const p1 = r1.steps.find((s) => s.name === 'Vision call')?.detail ?? '';
      const p2 = r2.steps.find((s) => s.name === 'Vision call')?.detail ?? '';
      assert.notEqual(p1, p2, 'concurrent testProvider calls must use distinct temp image files');
      assert.equal(p1.includes('test-image.png'), false);
      const leftover = readdirSync(join(TEST_HOME, '.config', 'dsh-crew')).filter((f) => f.startsWith('test-image'));
      assert.deepEqual(leftover, [], 'all per-request test-image temp files must be cleaned up in finally');
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});

test('M-31: loadDotEnv refreshes when .env mtime changes and respects runtime USERPROFILE/HOME', async () => {
  const homeA = mkdtempSync(join(tmpdir(), 't2a-env-a-'));
  const cfgA = join(homeA, '.config', 'dsh-crew');
  mkdirSync(cfgA, { recursive: true });
  const envFile = join(cfgA, '.env');
  const img = join(homeA, 'img.png');
  writeFileSync(img, 'png');
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevKey = process.env.DEEPSEEK_API_KEY;
  const prevBase = process.env.DEEPSEEK_BASE_URL;
  const seenAuth = [];
  const server = http.createServer((req, res) => {
    seenAuth.push(req.headers.authorization ?? '');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    process.env.HOME = homeA;
    process.env.USERPROFILE = homeA;
    delete process.env.DEEPSEEK_API_KEY;
    process.env.DEEPSEEK_BASE_URL = `http://127.0.0.1:${port}`;

    writeFileSync(envFile, 'DEEPSEEK_API_KEY=key-one\n');
    const r1 = await multimodal.describeFileWithProvenance(() => ({ vision_provider: 'native' }), img, 'q1');
    assert.ok(r1.provider.startsWith('native'));
    assert.equal(seenAuth.at(-1), 'Bearer key-one');

    // Update .env with bumped mtime so cache MUST refresh.
    writeFileSync(envFile, 'DEEPSEEK_API_KEY=key-two\n');
    const future = new Date(Date.now() + 5_000);
    utimesSync(envFile, future, future);
    const r2 = await multimodal.describeFileWithProvenance(() => ({ vision_provider: 'native' }), img, 'q2');
    assert.ok(r2.provider.startsWith('native'));
    assert.equal(seenAuth.at(-1), 'Bearer key-two');
  } finally {
    await new Promise((r) => server.close(r));
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = prevKey;
    if (prevBase === undefined) delete process.env.DEEPSEEK_BASE_URL;
    else process.env.DEEPSEEK_BASE_URL = prevBase;
    rmSync(homeA, { recursive: true, force: true });
  }
});

test('M-30: jobs Map is bounded by MAX_LOCAL_JOBS and waitJob cleans up waiters on timeout', async () => {
  await withTestHome(async () => {
    const mkJob = (id, status) => ({
      id, tier: 't', model: 'm', provider: 'p', effort: null, status, source: 'test',
      task: 'task', cwd: TEST_HOME, turn: 0, step: 0, toolCalls: 0, currentTool: null,
      tokens: { input: 0, output: 0, reasoning: 0 }, waiters: [], startedAt: new Date().toISOString(), endedAt: null,
    });
    const running = mkJob('t2a-running-keep', 'running');
    registerJob(running);
    for (let i = 0; i < MAX_LOCAL_JOBS + 25; i++) {
      registerJob(mkJob(`t2a-done-${i}`, 'done'));
    }
    assert.ok(listJobs().length <= MAX_LOCAL_JOBS, `expected <= ${MAX_LOCAL_JOBS} jobs, got ${listJobs().length}`);
    assert.ok(getJob('t2a-running-keep'), 'running job must never be evicted');

    // waitJob timeout must not leave dangling waiter closures.
    await waitJob('t2a-running-keep', 25);
    assert.equal(running.waiters.length, 0);
    running.status = 'done';
  });
});

test('M-30 & L-24: cancelJob settles cleanly even when grandchild inherits stdio; handleGrokLine guards non-string delta text', async () => {
  await withTestHome(async () => {
    const work = mkdtempSync(join(tmpdir(), 't2a-cli-'));
    try {
      const cli = writeFakeCli(work, 'grok-text-guard', `
        import { writeSync } from 'node:fs';
        const emit = (ev) => writeSync(1, JSON.stringify(ev) + '\\n');
        emit({ type: 'stream_event', event: { type: 'message_start' } });
        emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hello' } } });
        emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta' } } });
        emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 123 } } });
        emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '!' } } });
      `);
      const job = await startCliJob({
        worker: { name: 'grok', backend: 'grok', cli, model: 'grok-4.5', effort: null, effortMap: null },
        task: 'text guard',
        cwd: work,
        timeoutMs: 10_000,
      });
      assert.ok(job._stallTimer, '_stallTimer must be armed immediately at spawn');
      await waitJob(job.id, 10_000);
      assert.equal(job.status, 'done');
      assert.equal(job.result, 'hello!');

      // Hanging child that spawns a grandchild holding stdout open.
      const hangCli = writeFakeCli(work, 'grok-hang', `
        import { spawn } from 'node:child_process';
        spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
        setTimeout(() => process.exit(0), 50);
      `);
      const job2 = await startCliJob({
        worker: { name: 'grok', backend: 'grok', cli: hangCli, model: 'grok-4.5', effort: null, effortMap: null },
        task: 'hang grandchild',
        cwd: work,
        timeoutMs: 15_000,
      });
      const t0 = Date.now();
      await cancelJob(job2.id);
      assert.equal(job2.status, 'cancelled');
      assert.equal(job2._settled, true, 'cancelJob must settle so cwd-lock releases');
      assert.ok(Date.now() - t0 < 8_000, 'cancelJob must not hang waiting for inherited pipe');
    } finally {
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
