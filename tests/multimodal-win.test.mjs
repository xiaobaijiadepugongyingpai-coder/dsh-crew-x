import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

const ISOLATED_HOME = mkdtempSync(join(tmpdir(), 'dsh-crew-mm-home-'));
const ORIG_HOME = process.env.HOME;
const ORIG_USERPROFILE = process.env.USERPROFILE;
process.env.HOME = ISOLATED_HOME;
process.env.USERPROFILE = ISOLATED_HOME;

const { createMultimodalTools, testProvider, __customCommandInternals } = await import('../src/multimodal.mjs');

after(() => {
  if (ORIG_HOME === undefined) delete process.env.HOME;
  else process.env.HOME = ORIG_HOME;
  if (ORIG_USERPROFILE === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = ORIG_USERPROFILE;
  rmSync(ISOLATED_HOME, { recursive: true, force: true });
});

test('custom provider argv[] mode passes spaces and single quotes verbatim without shell quoting', async () => {
  const work = mkdtempSync(join(tmpdir(), 'mm-argv-'));
  try {
    const imgDir = join(work, "dir with 'quote' and space");
    mkdirSync(imgDir, { recursive: true });
    const imgPath = join(imgDir, 'sample.png');
    writeFileSync(imgPath, 'fake-png');

    const argvFile = join(work, 'argv.json');
    const script = join(work, 'echo-argv.mjs');
    writeFileSync(
      script,
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));\nconsole.log('seen-ok');\n`,
    );

    const cfg = () => ({
      vision_provider: 'my-custom',
      custom_providers: [
        {
          id: 'my-custom',
          type: 'cli',
          vision_command: [process.execPath, script, '--image', '{image}', '--q', '{question}', '--m', '{model}'],
        },
      ],
    });
    const [describeImage] = createMultimodalTools(cfg);
    const res = await describeImage.execute({
      image_path: imgPath,
      question: "what's in this & image?",
    });
    assert.ok(JSON.stringify(res).includes('seen-ok'));
    const captured = JSON.parse(readFileSync(argvFile, 'utf8'));
    assert.deepEqual(captured, [
      '--image',
      imgPath,
      '--q',
      "what's in this & image?",
      '--m',
      '',
    ]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('testProvider uses resolveExecutable for both argv[] and string templates without bash', async () => {
  const work = mkdtempSync(join(tmpdir(), 'mm-testprov-'));
  const binDir = join(work, 'bin');
  mkdirSync(binDir, { recursive: true });
  const prevPath = process.env.PATH;
  try {
    const exeName = process.platform === 'win32' ? 'custom-vision.cmd' : 'custom-vision';
    const exePath = join(binDir, exeName);
    if (process.platform === 'win32') {
      writeFileSync(exePath, '@echo off\r\necho ok\r\n');
    } else {
      writeFileSync(exePath, '#!/bin/sh\necho ok\n');
      chmodSync(exePath, 0o755);
    }
    process.env.PATH = `${binDir}${delimiter}${prevPath ?? ''}`;

    const entry = {
      id: 'c1',
      type: 'cli',
      vision_command: ['custom-vision', '--image', '{image}', '--q', '{question}'],
      imagegen_command: 'custom-vision --prompt {prompt} --out {output}',
    };
    const r = await testProvider(entry, 'en');
    assert.equal(r.ok, true, `expected testProvider ok, got ${JSON.stringify(r)}`);
    const visionCheck = r.steps.find((s) => /Vision command found/i.test(s.name ?? ''));
    const genCheck = r.steps.find((s) => /Image-gen command found/i.test(s.name ?? ''));
    assert.equal(visionCheck?.ok, true, `expected Vision command found, got ${JSON.stringify(r.steps)}`);
    assert.equal(genCheck?.ok, true, `expected Image-gen command found, got ${JSON.stringify(r.steps)}`);
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    rmSync(work, { recursive: true, force: true });
  }
});

test('Windows PowerShell fallback doubles single quotes and shellRunner selects powershell when bash is absent', () => {
  const { psq, fillTemplate, shellRunner } = __customCommandInternals;
  assert.equal(psq("C:\\Users\\O'Brien\\a b.png"), "'C:\\Users\\O''Brien\\a b.png'");

  const work = mkdtempSync(join(tmpdir(), 'mm-ps-'));
  try {
    const sys32 = join(work, 'Windows', 'System32');
    mkdirSync(sys32, { recursive: true });
    writeFileSync(join(sys32, 'bash.exe'), 'wsl-stub');
    const runner = shellRunner({
      platform: 'win32',
      env: { PATH: sys32, SystemDrive: '' },
    });
    assert.equal(runner.kind, 'powershell');
    assert.equal(runner.command, 'powershell.exe');
    assert.deepEqual(runner.prefix, ['-NoProfile', '-NonInteractive', '-Command']);
    const filled = fillTemplate('tool --img {image}', { image: "D:\\O'Hara\\x.png" }, runner.quote);
    assert.equal(filled, "tool --img 'D:\\O''Hara\\x.png'");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('fillTemplate uses single-pass replacement to block cross-placeholder injection and JS $&/$$ expansion (C-03)', () => {
  const { fillTemplate, shq, psq } = __customCommandInternals;
  const cross = fillTemplate(
    'tool --img {image} --q {question}',
    { image: 'C:\\tmp\\{question}.png', question: "x'; echo VERIFY_EDGE_FT; '" },
    shq,
  );
  assert.equal(cross, "tool --img 'C:\\tmp\\{question}.png' --q 'x'\\''; echo VERIFY_EDGE_FT; '\\'''");
  assert.ok(!cross.includes("'C:\\tmp\\'x'"));

  const dollar = fillTemplate(
    'tool --img {image}',
    { image: 'a$&b$$c' },
    (v) => v,
  );
  assert.equal(dollar, 'tool --img a$&b$$c');

  const psCross = fillTemplate(
    'tool --img {image} --q {question}',
    { image: '{question}', question: "a\u2019; Write-Output PWN; \u2018b" },
    psq,
  );
  assert.equal(psCross, "tool --img '{question}' --q 'a\u2019\u2019; Write-Output PWN; \u2018\u2018b'");
});

test('psq escapes all Unicode curly single quotes and real PowerShell 5.1 prints payload literally (C-04)', { skip: process.platform !== 'win32' }, () => {
  const { psq } = __customCommandInternals;
  const cases = [
    "hello'world",
    'hello\u2019; Write-Output VERIFY_EDGE_PSQ; \u2018world',
    'a\u2018b\u2019c\u201Ad\u201Be',
    "mix'\u2018\u2019\u201A\u201B'end",
  ];
  for (const val of cases) {
    const cmd = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Write-Output ${psq(val)}`;
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8' });
    assert.equal(r.status, 0, `powershell failed: ${r.stderr}`);
    const out = r.stdout.replace(/\r?\n$/, '');
    assert.equal(out, val);
  }
});

test('shellRunner discovers Git Bash via git walk-up and MSYS2 via SystemDrive (M-49)', () => {
  const { shellRunner } = __customCommandInternals;
  const work = mkdtempSync(join(tmpdir(), 'mm-bash-discover-'));
  try {
    const gitRoot = join(work, 'GitHome');
    const gitCmd = join(gitRoot, 'cmd');
    const gitBin = join(gitRoot, 'bin');
    mkdirSync(gitCmd, { recursive: true });
    mkdirSync(gitBin, { recursive: true });
    writeFileSync(join(gitCmd, 'git.exe'), 'fake-git');
    const gitBash = join(gitBin, 'bash.exe');
    writeFileSync(gitBash, 'fake-bash');
    const gitRunner = shellRunner({ platform: 'win32', env: { PATH: gitCmd, SystemDrive: '' } });
    assert.equal(gitRunner.kind, 'bash');
    assert.equal(gitRunner.command, gitBash);

    const drive = join(work, 'drive');
    const msysBash = join(drive, 'msys64', 'usr', 'bin', 'bash.exe');
    mkdirSync(join(drive, 'msys64', 'usr', 'bin'), { recursive: true });
    writeFileSync(msysBash, 'msys2');
    const msysRunner = shellRunner({ platform: 'win32', env: { PATH: '', SystemDrive: drive } });
    assert.equal(msysRunner.kind, 'bash');
    assert.equal(msysRunner.command, msysBash);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
