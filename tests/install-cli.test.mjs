import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = join(REPO_ROOT, 'src', 'install', 'cli.mjs');

let tmpRoot;
let home;
let projectDir;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'dsh-crew-cli-'));
  home = join(tmpRoot, 'home');
  projectDir = join(tmpRoot, 'project');
  mkdirSync(home, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
});

afterEach(() => {
  if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
});

function runCli(args, { cwd = REPO_ROOT, extraEnv = {} } = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      ...extraEnv,
    },
    encoding: 'utf8',
    timeout: 15_000,
  });
}

test('cli rejects missing, unknown, and Object.prototype command names (M-33)', () => {
  for (const args of [[], ['bogus'], ['toString'], ['constructor'], ['__proto__'], ['hasOwnProperty']]) {
    const res = runCli(args);
    assert.equal(res.status, 1, `expected exit 1 for ${JSON.stringify(args)}`);
    assert.match(res.stderr, /usage:/i);
  }
});

test('cli claude skips real claude CLI when HOME/USERPROFILE is overridden (L-21)', () => {
  const res = runCli(['claude']);
  assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
  assert.match(res.stdout, /cli: skipped \(non-default home; test mode\)/);
  assert.equal(existsSync(join(home, '.claude', 'settings.json')), true);
});

test('cli exits non-zero when an installer returns ok: false (M-33)', () => {
  // On an empty home with no settings.json, `hud` returns { ok: false }.
  const res = runCli(['hud']);
  assert.equal(res.status, 1, `expected exit 1 for failing hud, got stdout=${res.stdout}`);
  assert.match(res.stdout, /settings\.json not found/);
  assert.equal(res.stdout.includes('done.'), false);
});

test('cli exits non-zero and preserves corrupt JSON on malformed config (M-27)', () => {
  const mcpFile = join(home, '.gemini', 'config', 'mcp_config.json');
  mkdirSync(dirname(mcpFile), { recursive: true });
  const corrupt = '{\n  "mcpServers": {},\n}\n';
  writeFileSync(mcpFile, corrupt, 'utf8');

  const res = runCli(['agy']);
  assert.equal(res.status, 1, `expected exit 1 on corrupt JSON, got stdout=${res.stdout}`);
  assert.match(res.stderr, /Malformed JSON/i);
  assert.equal(readFileSync(mcpFile, 'utf8'), corrupt);
});

test('cli agy, grok, codex install/uninstall round-trip cleanly in isolated home', () => {
  const agyRes = runCli(['agy', '--agy-permissions=safe']);
  assert.equal(agyRes.status, 0, agyRes.stderr);
  assert.equal(existsSync(join(home, '.gemini', 'config', 'mcp_config.json')), true);
  assert.equal(existsSync(join(home, '.gemini', 'antigravity-cli', 'settings.json')), true);

  const grokRes = runCli(['grok']);
  assert.equal(grokRes.status, 0, grokRes.stderr);
  assert.match(readFileSync(join(home, '.grok', 'config.toml'), 'utf8'), /\[mcp_servers\.dsh-crew\]/);

  const codexRes = runCli(['codex']);
  assert.equal(codexRes.status, 0, codexRes.stderr);
  assert.match(readFileSync(join(home, '.codex', 'config.toml'), 'utf8'), /\[mcp_servers\.dsh-crew\]/);
  assert.equal(existsSync(join(home, '.codex', 'prompts', 'dsh-playbook.md')), true);

  // Project-scope install + uninstall must NOT touch global ~/.codex (M-33).
  const projInstall = runCli(['codex', '--project'], { cwd: projectDir });
  assert.equal(projInstall.status, 0, projInstall.stderr);
  assert.equal(existsSync(join(projectDir, '.codex', 'prompts', 'dsh-playbook.md')), true);
  assert.equal(existsSync(join(projectDir, '.codex', 'config.toml')), true);

  const projUninstall = runCli(['uninstall-codex', '--project'], { cwd: projectDir });
  assert.equal(projUninstall.status, 0, projUninstall.stderr);
  assert.equal(existsSync(join(projectDir, '.codex', 'prompts', 'dsh-playbook.md')), false);
  assert.equal(existsSync(join(home, '.codex', 'prompts', 'dsh-playbook.md')), true, 'global prompt must survive --project uninstall');
  assert.match(readFileSync(join(home, '.codex', 'config.toml'), 'utf8'), /\[mcp_servers\.dsh-crew\]/);

  assert.equal(runCli(['uninstall-codex']).status, 0);
  assert.equal(existsSync(join(home, '.codex', 'prompts', 'dsh-playbook.md')), false);
  assert.equal(runCli(['uninstall-grok']).status, 0);
  assert.equal(runCli(['uninstall-agy']).status, 0);
});
