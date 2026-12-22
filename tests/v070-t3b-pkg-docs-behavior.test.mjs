// Wave 3B verification tests:
//   - L-23: statusline/statusline.sh & worker-segment.sh (bash invocation, needs_input,
//     newest-updatedAt dedup, corrupt JSON shard tolerance, bad timestamp tolerance)
//   - M-49: cross-module Windows coverage (paths.mjs, cwd-lock.mjs case-insensitive &
//     8.3-style ancestor handling, win-spawn.mjs real cmd.exe quoting execution)
//   - M-34: packaging hygiene (.env.example, package.json#files, manifests)
//   - M-35: 5 doc drifts fixed (MIN_LINE_CHARS=8192, startedAt, hub_profile regex,
//     config-store comment, Codex MCP tool_timeout_sec=7200)
//   - M-47: verify-wpc14-proc-endpoints.mjs 401 vs 404 distinction
//   - L-26: capture-ui.mjs React 19 compat, .gitattributes, ci.yml Windows smoke:pack

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { canonicalCwd, isAbsoluteCwd, resolveWorkerCwd } from '../src/paths.mjs';
import { normalizeCwd, acquireCwdLock } from '../src/cwd-lock.mjs';
import { findUsableBash, prepareSpawnSpec } from '../src/win-spawn.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (...parts) => readFileSync(join(ROOT, ...parts), 'utf8');

function findBashAndJq() {
  const bash = findUsableBash();
  if (!bash) return null;
  const probe = spawnSync(bash, ['-c', 'command -v jq'], { encoding: 'utf8', windowsHide: true });
  if (probe.status !== 0 || !probe.stdout.trim()) return null;
  return bash;
}

function walkFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walkFiles(p));
    else out.push(p);
  }
  return out;
}

test('L-23 & L-26: statusline scripts + .gitattributes LF-enforced trees have zero CRLF and valid bash syntax', () => {
  for (const relDir of ['statusline', 'templates', 'agy', 'codex', 'commands', 'grok']) {
    for (const file of walkFiles(join(ROOT, relDir))) {
      const buf = readFileSync(file);
      assert.equal(buf.includes(0x0d), false, `CRLF found in LF-enforced file: ${file}`);
    }
  }
  const bashBin = findUsableBash();
  if (bashBin) {
    execFileSync(bashBin, ['-n', join(ROOT, 'statusline', 'statusline.sh')], { windowsHide: true });
    execFileSync(bashBin, ['-n', join(ROOT, 'statusline', 'worker-segment.sh')], { windowsHide: true });
  }
});

test('L-23: statusline invokes worker-segment.sh via bash (including paths with spaces), counts needs_input, dedups by ISO/ms updatedAt, tolerates corrupt shards', (t) => {
  const bash = findBashAndJq();
  if (!bash) {
    t.skip('jq unavailable in this environment (bash -n & LF checks ran in sibling test)');
    return;
  }

  const work = mkdtempSync(join(tmpdir(), 'dsh-statusline-test-'));
  const shardDir = join(work, 'status.d');
  const spacedScriptDir = join(work, 'status dir with spaces');
  mkdirSync(shardDir, { recursive: true });
  mkdirSync(spacedScriptDir, { recursive: true });
  try {
    const now = Date.now();
    const baseSecMs = Math.floor((now - 5_000) / 1000) * 1000;
    const tOld = new Date(now - 60_000).toISOString();
    const tNew = new Date(baseSecMs + 900).toISOString();
    const tSubOld = new Date(baseSecMs + 100).toISOString();
    const tStart = new Date(now - 10_000).toISOString();

    // Older shard reports job-1 as running; newer shard reports job-1 as done.
    writeFileSync(join(shardDir, '01-old.json'), JSON.stringify({
      updatedAt: tOld,
      jobs: [
        { id: 'job-1', status: 'running', tier: 'flash', startedAt: tStart, updatedAt: tOld, tokens: { input: 100, output: 50 } },
        { id: 'job-need', status: 'needs_input', tier: 'pro', startedAt: tStart, updatedAt: tOld, tokens: { input: 20, output: 10 } },
        { id: 'job-subsec', status: 'running', tier: 'flash', startedAt: tStart, updatedAt: tSubOld, tokens: { input: 10, output: 10 } },
      ],
    }));
    // Deliberately corrupted, empty, JSON-array, and malformed-field shards must NEVER blank output.
    writeFileSync(join(shardDir, '02-corrupt.json'), '{broken json!!!');
    writeFileSync(join(shardDir, '02b-empty.json'), '');
    writeFileSync(join(shardDir, '02c-array.json'), '[1, 2, 3]');
    writeFileSync(join(shardDir, '02d-badjobs.json'), JSON.stringify({ updatedAt: tNew, jobs: 'not-an-array' }));
    // Numeric epoch-ms shard (as accepted by src/status-shard.mjs) updates job-epoch from running -> done.
    writeFileSync(join(shardDir, '02e-epoch-old.json'), JSON.stringify({
      updatedAt: now - 30_000,
      jobs: [{ id: 'job-epoch', status: 'running', tier: 'flash', startedAt: now - 30_000 }],
    }));
    writeFileSync(join(shardDir, '02f-epoch-new.json'), JSON.stringify({
      updatedAt: now - 2_000,
      jobs: [{ id: 'job-epoch', status: 'done', tier: 'flash', startedAt: now - 30_000 }],
    }));
    // Newer shard updates job-1 and sub-second job-subsec to done, plus malformed tokens/tier running job tolerance.
    writeFileSync(join(shardDir, '03-new.json'), JSON.stringify({
      updatedAt: tNew,
      jobs: [
        { id: 'job-1', status: 'done', tier: 'flash', startedAt: tStart, updatedAt: tNew, tokens: { input: 1200, output: 300 } },
        { id: 'job-subsec', status: 'done', tier: 'flash', startedAt: tStart, updatedAt: tNew, tokens: { input: 10, output: 10 } },
        { id: 'job-run', status: 'running', tier: 'pro', startedAt: tStart, updatedAt: tNew, tokens: { input: 1500, output: 200 } },
        { id: 'job-fail', status: 'failed', tier: 'flash', startedAt: tStart, updatedAt: tNew, tokens: 'corrupt' },
      ],
    }));
    writeFileSync(join(shardDir, '04-badts.json'), JSON.stringify({ updatedAt: 'not-a-date', jobs: [{ id: 'job-stale', status: 'running' }] }));

    const env = { ...process.env, DSH_CREW_STATUS_DIR: work };
    const segOut = execFileSync(bash, [join(ROOT, 'statusline', 'worker-segment.sh')], { encoding: 'utf8', env, windowsHide: true }).trim();
    assert.ok(segOut.includes('⚙dsh'), `expected gear prefix, got: ${JSON.stringify(segOut)}`);
    // job-run is the ONLY running job (job-1, job-subsec, and job-epoch were superseded by done).
    assert.ok(segOut.includes('1▶pro'), `expected 1▶pro (deduped newest ISO/ms updatedAt), got: ${JSON.stringify(segOut)}`);
    assert.ok(segOut.includes('?1'), `expected ?1 for needs_input, got: ${JSON.stringify(segOut)}`);
    assert.ok(segOut.includes('✓3'), `expected ✓3 for done (job-1 + job-subsec + job-epoch), got: ${JSON.stringify(segOut)}`);
    assert.ok(segOut.includes('✗1'), `expected ✗1 for failed, got: ${JSON.stringify(segOut)}`);

    // statusline.sh wrapper must invoke worker-segment.sh via bash even from a path with spaces (and no +x).
    copyFileSync(join(ROOT, 'statusline', 'statusline.sh'), join(spacedScriptDir, 'statusline.sh'));
    copyFileSync(join(ROOT, 'statusline', 'worker-segment.sh'), join(spacedScriptDir, 'worker-segment.sh'));
    const statusOut = execFileSync(bash, [join(spacedScriptDir, 'statusline.sh')], {
      input: JSON.stringify({ model: { display_name: 'Opus' }, workspace: { current_dir: '/repo/demo' } }),
      encoding: 'utf8',
      env,
      windowsHide: true,
    }).trim();
    assert.ok(statusOut.includes('⚙dsh') && statusOut.includes('[Opus] demo'), `unexpected statusline output: ${JSON.stringify(statusOut)}`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

function queryWindowsShortPath(longPath) {
  const probe = spawnSync('cmd.exe', ['/d', '/c', `for %I in ("${longPath}") do @echo %~sI`], {
    encoding: 'utf8',
    windowsHide: true,
    windowsVerbatimArguments: true,
    timeout: 5_000,
  });
  if (probe.status !== 0) return null;
  const candidate = (probe.stdout.trim().split(/\r?\n/).pop()?.trim() ?? '').replace(/^"|"$/g, '');
  if (!candidate || candidate.toLowerCase() === longPath.toLowerCase() || !existsSync(candidate)) return null;
  return candidate.includes('~') ? candidate : null;
}

test('M-49: cross-module Windows 8.3 short paths, case-insensitive cwd-lock, Git/MSYS2 bash lookup, and real cmd.exe quoting safety', () => {
  const base = join(tmpdir(), 'dsh-m49-base');
  // Foreign POSIX absolute paths must never be re-rooted on Windows (M-37 / M-49).
  assert.equal(isAbsoluteCwd('/tmp/foo'), true);
  assert.equal(canonicalCwd('/tmp/foo'), '/tmp/foo');
  assert.equal(/^[A-Za-z]:/.test(canonicalCwd('/tmp/foo')), false);
  assert.equal(resolveWorkerCwd('/abs', base), '/abs');
  assert.equal(canonicalCwd('D:/AI/../floorplan'), 'D:\\floorplan');
  assert.equal(canonicalCwd('\\\\srv\\share\\p\\.'), '\\\\srv\\share\\p');

  // Git upward search (mingw64\bin\git.exe -> usr\bin\bash.exe) and MSYS2/Cygwin discovery via SystemDrive.
  const bashWork = mkdtempSync(join(tmpdir(), 'dsh-m49-bash-'));
  try {
    const gitRoot = join(bashWork, 'PortableGit');
    const gitMingwBin = join(gitRoot, 'mingw64', 'bin');
    const gitUsrBin = join(gitRoot, 'usr', 'bin');
    mkdirSync(gitMingwBin, { recursive: true });
    mkdirSync(gitUsrBin, { recursive: true });
    writeFileSync(join(gitMingwBin, 'git.exe'), 'fake-git');
    const gitUsrBash = join(gitUsrBin, 'bash.exe');
    writeFileSync(gitUsrBash, 'fake-bash');
    assert.equal(
      findUsableBash({ platform: 'win32', env: { PATH: gitMingwBin, SystemDrive: '' } }),
      gitUsrBash,
    );

    const fakeDrive = join(bashWork, 'fake-drive');
    const msysBash = join(fakeDrive, 'msys64', 'usr', 'bin', 'bash.exe');
    mkdirSync(join(fakeDrive, 'msys64', 'usr', 'bin'), { recursive: true });
    writeFileSync(msysBash, 'msys2');
    assert.equal(
      findUsableBash({ platform: 'win32', env: { PATH: `${join(bashWork, 'empty')}${delimiter}`, SystemDrive: fakeDrive } }),
      msysBash,
    );
  } finally {
    rmSync(bashWork, { recursive: true, force: true });
  }

  if (process.platform === 'win32') {
    const work = mkdtempSync(join(tmpdir(), 'dsh-m49-long-directory-name-'));
    try {
      // Existing path case-insensitivity.
      assert.equal(normalizeCwd(work.toUpperCase()), normalizeCwd(work.toLowerCase()));

      // Real NTFS 8.3 short-path normalization + cwd-lock collision (both existing and non-existent child).
      let longAlias = work;
      let shortAlias = queryWindowsShortPath(work);
      if (!shortAlias && existsSync('C:\\Program Files') && existsSync('C:\\PROGRA~1')) {
        longAlias = 'C:\\Program Files';
        shortAlias = 'C:\\PROGRA~1';
      }
      if (shortAlias) {
        assert.equal(normalizeCwd(shortAlias), normalizeCwd(longAlias), '8.3 short path must normalize to the same key as long path');
        assert.equal(
          normalizeCwd(join(shortAlias, 'UncreatedChild', 'Sub')),
          normalizeCwd(join(longAlias, 'uncreatedchild', 'SUB')),
          'non-existent nested path under 8.3 ancestor must share one lock key',
        );
        const shortLock = acquireCwdLock({
          cwd: join(shortAlias, 'UncreatedChild', 'Sub'),
          jobId: 'job-short-1',
          backend: 'hub',
          mode: 'hub',
          startedAt: new Date().toISOString(),
        });
        try {
          assert.throws(
            () => acquireCwdLock({
              cwd: join(longAlias, 'uncreatedchild', 'SUB'),
              jobId: 'job-long-2',
              backend: 'hub',
              mode: 'hub',
              startedAt: new Date().toISOString(),
            }),
            (err) => err?.name === 'CwdLockError',
          );
        } finally {
          shortLock.release();
        }
      }

      // Non-existent nested paths differing only by case must normalize to one lock key.
      const pLower = join(work, 'DoesNotExist', 'SubDir');
      const pUpper = join(work, 'doesnotexist', 'SUBDIR');
      assert.equal(normalizeCwd(pLower), normalizeCwd(pUpper));

      const lock = acquireCwdLock({ cwd: pLower, jobId: 'job-case-1', backend: 'hub', mode: 'hub', startedAt: new Date().toISOString() });
      try {
        assert.throws(
          () => acquireCwdLock({ cwd: pUpper, jobId: 'job-case-2', backend: 'hub', mode: 'hub', startedAt: new Date().toISOString() }),
          (err) => err?.name === 'CwdLockError',
        );
      } finally {
        lock.release();
      }

      // Real cmd.exe quoting execution: double-quote escape & metacharacters must
      // never trigger OS command injection or corrupt literal arguments.
      const markerFile = join(work, 'pwned.txt');
      const echoJs = join(work, 'echo-args.mjs');
      const outJson = join(work, 'argv.json');
      writeFileSync(echoJs, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(outJson)}, JSON.stringify(process.argv.slice(2)));\n`);
      const shimCmd = join(work, 'custom-runner.cmd');
      writeFileSync(shimCmd, `@echo off\r\n"${process.execPath}" "${echoJs}" %*\r\n`);
      const hostileArgs = [
        `hello" & echo INJECTED > "${markerFile}" & "end`,
        'a&b|c^d%USERNAME%!x!',
      ];
      const spec = prepareSpawnSpec(shimCmd, hostileArgs, {}, { platform: 'win32', env: process.env });
      const res = spawnSync(spec.command, spec.args, { ...spec.options, encoding: 'utf8', timeout: 10_000 });
      assert.equal(res.status, 0, `cmd.exe fallback failed: ${res.stderr}`);
      assert.equal(existsSyncNoThrow(markerFile), false, 'command injection created marker file!');
      const captured = JSON.parse(readFileSync(outJson, 'utf8'));
      assert.deepEqual(captured, hostileArgs, 'cmd.exe fallback must preserve literal quotes and metacharacters');
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
});

function existsSyncNoThrow(p) {
  try {
    readFileSync(p);
    return true;
  } catch {
    return false;
  }
}

test('M-34, M-35, M-47, L-26 hygiene checks across .env.example, .gitattributes, ci.yml, config-store, verify-wpc14, and capture-ui', () => {
  // .env.example must not encourage putting DSH_* vars in .env
  const envEx = read('.env.example');
  assert.match(envEx, /^#\s*(?:export\s+)?DSH_CREW_MAX_PERMISSION=/m);
  assert.match(envEx, /rejects DSH_\* keys/i);

  // .gitattributes removes stale agents/** and preserves LF for statusline/**
  const gitattrs = read('.gitattributes');
  assert.equal(gitattrs.includes('agents/**'), false);
  assert.ok(gitattrs.includes('statusline/** text eol=lf'));

  // ci.yml runs smoke:pack on Windows too (no Linux-only guard)
  const ci = read('.github', 'workflows', 'ci.yml');
  const smokePackIdx = ci.indexOf('Smoke-test packed tarball');
  assert.ok(smokePackIdx >= 0);
  const smokePackSlice = ci.slice(smokePackIdx, smokePackIdx + 160);
  assert.equal(/if:\s*runner\.os\s*==\s*'Linux'/.test(smokePackSlice), false, 'smoke:pack must run on Windows as well as Linux');

  // package.json test script uses --test-isolation=none and excludes internal scripts
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.scripts.test, 'node --test --test-isolation=none tests/*.test.mjs');
  for (const pat of ['!scripts/verify-*.mjs', '!scripts/smoke*.mjs', '!scripts/build-*.mjs', '!scripts/sync-host-docs.mjs', '!scripts/fake-agy.sh', '!docs/assets/hero-*.png']) {
    assert.ok(pkg.files.includes(pat), `package.json#files must exclude ${pat}`);
  }
  assert.equal(pkg.files.includes('!scripts/dsh-watch.mjs'), false);

  // M-35: stale comment in src/config-store.mjs fixed
  const cfgSrc = read('src', 'config-store.mjs');
  assert.equal(cfgSrc.includes('`dsh --profile <hub_profile> web`'), false);
  assert.ok(cfgSrc.includes('`dsh --profile <hub_profile> --no-open --port 0`'));

  // M-35: READMEs contain no stale < 150-char claim
  for (const f of ['README.md', 'README.zh.md']) {
    const txt = read(f);
    assert.equal(/< ?150`?-?\s*(char|字符)|&lt; 150/.test(txt), false, `${f} still carries stale <150-char dsh-watch claim`);
  }

  // M-47: verify-wpc14 distinguishes HTTP 401 (auth-protected DSH 0.3 route) vs 404 (legacy hub)
  const wpc14 = read('scripts', 'verify-wpc14-proc-endpoints.mjs');
  assert.ok(wpc14.includes('probeUnauth.status === 401'));
  assert.ok(wpc14.includes('DSH_CREW_AUTH_COOKIE'));
  assert.ok(wpc14.includes('DSH_CREW_AUTH_HEADER'));

  // L-26: capture-ui.mjs no longer loads removed React 18 UMD bundles and parses cleanly
  const capUi = read('scripts', 'capture-ui.mjs');
  assert.equal(capUi.includes('react/umd/'), false);
  assert.equal(capUi.includes('react-dom/umd/'), false);
  execFileSync(process.execPath, ['--check', join(ROOT, 'scripts', 'capture-ui.mjs')]);

  // L-23: statusline.sh invokes worker-segment.sh via bash
  const sl = read('statusline', 'statusline.sh');
  assert.ok(sl.includes('bash "$(dirname "$0")/worker-segment.sh"'));
});
