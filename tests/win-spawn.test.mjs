import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { resolveExecutable, unwrapCmdShim, prepareSpawnSpec, findUsableBash } from '../src/win-spawn.mjs';

test('resolveExecutable respects PATHEXT order and ignores matching directories', () => {
  const work = mkdtempSync(join(tmpdir(), 'win-spawn-pathext-'));
  try {
    const dir = join(work, 'bin');
    mkdirSync(dir, { recursive: true });
    // Directory named like the command must be skipped.
    mkdirSync(join(dir, 'mytool.exe'), { recursive: true });
    writeFileSync(join(dir, 'mytool.cmd'), '@echo off\r\n');
    writeFileSync(join(dir, 'prefer.exe'), 'MZ');
    writeFileSync(join(dir, 'prefer.cmd'), '@echo off\r\n');

    const env = { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
    assert.equal(resolveExecutable('mytool', { env, platform: 'win32' }), join(dir, 'mytool.cmd'));
    assert.equal(resolveExecutable('prefer', { env, platform: 'win32' }), join(dir, 'prefer.exe'));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('unwrapCmdShim extracts node script from npm/pnpm .cmd shims and resolves %~dp0 / %dp0%', () => {
  const work = mkdtempSync(join(tmpdir(), 'win-spawn-shim-'));
  try {
    const binDir = join(work, 'node_modules', '.bin');
    const pkgDir = join(work, 'node_modules', 'demo-pkg', 'lib');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(pkgDir, { recursive: true });
    const targetScript = join(pkgDir, 'cli.mjs');
    writeFileSync(targetScript, 'console.log("ok");\n');

    const npmShim = join(binDir, 'demo-npm.cmd');
    writeFileSync(
      npmShim,
      '@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\..\\demo-pkg\\lib\\cli.mjs" %*\r\n',
    );
    const r1 = unwrapCmdShim(npmShim);
    assert.ok(r1);
    assert.equal(r1.script, targetScript);
    assert.deepEqual(r1.extraArgs, []);

    const pnpmShim = join(binDir, 'demo-pnpm.cmd');
    writeFileSync(
      pnpmShim,
      '@SETLOCAL\r\n"%dp0%\\..\\demo-pkg\\lib\\cli.mjs" %*\r\n',
    );
    const r2 = unwrapCmdShim(pnpmShim);
    assert.ok(r2);
    assert.equal(r2.script, targetScript);

    const missingShim = join(binDir, 'missing.cmd');
    writeFileSync(missingShim, '"%~dp0\\..\\demo-pkg\\lib\\nope.js" %*\r\n');
    assert.equal(unwrapCmdShim(missingShim), null);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('prepareSpawnSpec unwraps .cmd shims to node and safely quotes custom .cmd/.bat fallback', () => {
  const work = mkdtempSync(join(tmpdir(), 'win-spawn-spec-'));
  try {
    const dir = join(work, 'space dir');
    mkdirSync(dir, { recursive: true });
    const js = join(dir, 'real.js');
    writeFileSync(js, 'console.log("hi");\n');
    const shim = join(dir, 'shim.cmd');
    writeFileSync(shim, '"%~dp0\\real.js" %*\r\n');

    const unwrapped = prepareSpawnSpec(shim, ['a b', 'x&calc'], {}, { platform: 'win32', env: { PATH: dir } });
    assert.equal(unwrapped.command, process.execPath);
    assert.deepEqual(unwrapped.args, [js, 'a b', 'x&calc']);
    assert.equal(unwrapped.options.windowsHide, true);

    const customBat = join(dir, 'custom.bat');
    writeFileSync(customBat, '@echo off\r\necho %1\r\n');
    const fallback = prepareSpawnSpec(
      customBat,
      ['hello world', 'a&b|c<d>e^f%VAR%!BANG!\nline2'],
      { windowsHide: false },
      { platform: 'win32', env: { PATH: dir, ComSpec: 'C:\\Windows\\System32\\cmd.exe' } },
    );
    assert.equal(fallback.command, 'C:\\Windows\\System32\\cmd.exe');
    assert.equal(fallback.options.windowsVerbatimArguments, true);
    assert.equal(fallback.options.windowsHide, false);
    assert.equal(fallback.args[0], '/d');
    assert.equal(fallback.args[1], '/s');
    assert.equal(fallback.args[2], '/c');
    const cmdLine = fallback.args[3];
    // Double-caret-escaped metacharacters and stripped newlines prevent command injection
    // across both cmd /c and batch %* re-parse.
    assert.ok(cmdLine.includes('^^^&'));
    assert.ok(cmdLine.includes('^^^|'));
    assert.ok(cmdLine.includes('^^^<'));
    assert.ok(cmdLine.includes('^^^>'));
    assert.ok(cmdLine.includes('^^^^'));
    assert.ok(cmdLine.includes('^^^%VAR^^^%'));
    assert.ok(cmdLine.includes('^^^!BANG^^^!'));
    assert.ok(!/[\r\n]/.test(cmdLine));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('resolveExecutable probes PATHEXT for dotted names not in PATHEXT (L-22)', () => {
  const work = mkdtempSync(join(tmpdir(), 'win-spawn-dotted-'));
  try {
    const dir = join(work, 'bin');
    mkdirSync(dir, { recursive: true });
    const pyExe = join(dir, 'python3.12.exe');
    const literalDotted = join(dir, 'tool.custom');
    writeFileSync(pyExe, 'MZ');
    writeFileSync(literalDotted, 'bin');
    const env = { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
    assert.equal(resolveExecutable('python3.12', { env, platform: 'win32' }), pyExe);
    assert.equal(resolveExecutable('tool.custom', { env, platform: 'win32' }), literalDotted);
    // Known PATHEXT extension must NOT append another PATHEXT extension.
    writeFileSync(join(dir, 'only.exe.cmd'), '@echo off\r\n');
    assert.equal(resolveExecutable('only.exe', { env, platform: 'win32' }), null);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('unwrapCmdShim preserves static extraArgs and falls back safely for NODE_PATH or dynamic args (L-22)', () => {
  const work = mkdtempSync(join(tmpdir(), 'win-spawn-pnpm-'));
  try {
    const binDir = join(work, 'bin');
    mkdirSync(binDir, { recursive: true });
    const script = join(work, 'cli.mjs');
    writeFileSync(script, 'console.log("ok");\n');

    const extraShim = join(binDir, 'extra.cmd');
    writeFileSync(extraShim, '@echo off\r\n"%~dp0\\node.exe" "%~dp0\\..\\cli.mjs" --flag "hello world" %*\r\n');
    assert.deepEqual(unwrapCmdShim(extraShim), { script, extraArgs: ['--flag', 'hello world'] });

    const dynamicShim = join(binDir, 'dyn.cmd');
    writeFileSync(dynamicShim, '@echo off\r\n"%~dp0\\node.exe" "%~dp0\\..\\cli.mjs" "%CUSTOM_ARG%" %*\r\n');
    assert.equal(unwrapCmdShim(dynamicShim), null);

    const pnpmShim = join(binDir, 'pnpm-style.cmd');
    writeFileSync(
      pnpmShim,
      '@SETLOCAL\r\n@SET "NODE_PATH=%~dp0\\..\\node_modules"\r\n"%~dp0\\..\\cli.mjs" %*\r\n# cmd-shim-target=../cli.mjs\r\n',
    );
    assert.equal(unwrapCmdShim(pnpmShim), null);

    const pnpmIfShim = join(binDir, 'pnpm-if.cmd');
    writeFileSync(
      pnpmIfShim,
      '@SETLOCAL\r\nIF NOT DEFINED NODE_PATH (SET "NODE_PATH=%dp0%\\node_modules")\r\n"%~dp0\\..\\cli.mjs" %*\r\n',
    );
    assert.equal(unwrapCmdShim(pnpmIfShim), null);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('real cmd.exe execution of .cmd fallback prevents RCE and preserves metacharacters verbatim (C-02)', { skip: process.platform !== 'win32' }, () => {
  const work = mkdtempSync(join(tmpdir(), 'win-spawn-real-cmd-'));
  try {
    const outFile = join(work, 'argv.json');
    const pwnFile = join(work, 'pwn.txt');
    const js = join(work, 'echo.mjs');
    writeFileSync(
      js,
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(outFile)}, JSON.stringify(process.argv.slice(2)));\n`,
    );
    // Intentionally NOT unwrappable (no %~dp0 script token) so prepareSpawnSpec uses cmd.exe fallback.
    const shimDir = join(work, 'dir & space');
    mkdirSync(shimDir, { recursive: true });
    const shim = join(shimDir, 'custom wrapper.cmd');
    writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${js}" %*\r\n`);

    const payloads = [
      'hello" & echo VERIFY_EDGE_RCE & "end',
      'a && echo VERIFY_EDGE_RCE',
      'a | echo VERIFY_EDGE_RCE',
      `a > ${pwnFile}`,
      '\\"& echo VERIFY_EDGE_RCE',
      'a&b|c^d%USERNAME%!x!',
      'a<b',
      'trailing\\',
      '',
      '""',
      'a;b,c=d',
      'foo "bar" baz',
    ];
    for (const payload of payloads) {
      if (existsSync(outFile)) unlinkSync(outFile);
      if (existsSync(pwnFile)) unlinkSync(pwnFile);
      const spec = prepareSpawnSpec(shim, [payload], {}, { platform: 'win32', env: process.env });
      assert.equal(spec.options.windowsVerbatimArguments, true);
      const r = spawnSync(spec.command, spec.args, { ...spec.options, encoding: 'utf8' });
      assert.equal(r.status, 0, `payload ${JSON.stringify(payload)} failed: ${r.stderr}`);
      assert.equal(r.stdout.includes('VERIFY_EDGE_RCE'), false, `RCE detected for ${JSON.stringify(payload)}: ${r.stdout}`);
      assert.equal(existsSync(pwnFile), false, `redirect created file for ${JSON.stringify(payload)}`);
      const got = JSON.parse(readFileSync(outFile, 'utf8'));
      assert.deepEqual(got, [payload], `payload corrupted: ${JSON.stringify(payload)} -> ${JSON.stringify(got)}`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('findUsableBash excludes System32/SysWOW64 WSL bash.exe placeholders on Windows', () => {
  const work = mkdtempSync(join(tmpdir(), 'win-spawn-bash-'));
  try {
    const sys32 = join(work, 'Windows', 'System32');
    const syswow = join(work, 'Windows', 'SysWOW64');
    const gitBin = join(work, 'Git', 'bin');
    mkdirSync(sys32, { recursive: true });
    mkdirSync(syswow, { recursive: true });
    mkdirSync(gitBin, { recursive: true });
    writeFileSync(join(sys32, 'bash.exe'), 'wsl-stub');
    writeFileSync(join(syswow, 'bash.exe'), 'wsl-stub');
    const realBash = join(gitBin, 'bash.exe');
    writeFileSync(realBash, 'real-bash');

    const onlyWsl = findUsableBash({
      platform: 'win32',
      env: { PATH: `${sys32}${delimiter}${syswow}`, DSH_CREW_BASH: join(sys32, 'bash.exe'), SystemDrive: '' },
    });
    assert.equal(onlyWsl, null);

    const withReal = findUsableBash({
      platform: 'win32',
      env: { PATH: `${sys32}${delimiter}${gitBin}`, SystemDrive: '' },
    });
    assert.equal(withReal, realBash);

    // Git upward search: git.exe lives in <root>\cmd, bash in <root>\bin.
    const gitRoot = join(work, 'CustomGit');
    const gitCmdDir = join(gitRoot, 'cmd');
    const gitRootBin = join(gitRoot, 'bin');
    mkdirSync(gitCmdDir, { recursive: true });
    mkdirSync(gitRootBin, { recursive: true });
    writeFileSync(join(gitCmdDir, 'git.exe'), 'fake-git');
    const walkedBash = join(gitRootBin, 'bash.exe');
    writeFileSync(walkedBash, 'git-walked-bash');
    assert.equal(
      findUsableBash({ platform: 'win32', env: { PATH: gitCmdDir, SystemDrive: '' } }),
      walkedBash,
    );

    // MSYS2 discovery via SystemDrive without skipping the branch.
    const fakeDrive = join(work, 'drive');
    const msysBash = join(fakeDrive, 'msys64', 'usr', 'bin', 'bash.exe');
    mkdirSync(join(fakeDrive, 'msys64', 'usr', 'bin'), { recursive: true });
    writeFileSync(msysBash, 'msys2-bash');
    assert.equal(
      findUsableBash({ platform: 'win32', env: { PATH: sys32, SystemDrive: fakeDrive } }),
      msysBash,
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
