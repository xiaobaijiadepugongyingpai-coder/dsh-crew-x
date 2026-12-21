import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as store from '../src/config-store.mjs';
import {
  AGY_ALL_PERMISSION_RULES,
  AGY_DISPATCH_PERMISSION_RULES,
  AGY_SAFE_PERMISSION_RULES,
  agyStatus,
  installAgy,
  uninstallAgy,
} from '../src/install/agy.mjs';
import {
  installClaudeCode,
  installHudSegment,
  uninstallClaudeCode,
} from '../src/install/claude.mjs';
import {
  installCodex,
  uninstallCodex,
} from '../src/install/codex.mjs';
import {
  grokStatus,
  installGrok,
  uninstallGrok,
} from '../src/install/grok.mjs';
import {
  hasTomlSection,
  removeFromTomlStringArray,
  removeTomlSection,
} from '../src/install/shared.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let tmpRoot;
let savedEnv = { HOME: undefined, USERPROFILE: undefined };

function setHome(dir) {
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
}

function makeHome(tag) {
  return mkdtempSync(join(tmpRoot, `${tag}-`));
}

before(() => {
  savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  tmpRoot = mkdtempSync(join(tmpdir(), 'dsh-crew-v070-t2d-'));
});

after(() => {
  if (savedEnv.HOME === undefined) delete process.env.HOME;
  else process.env.HOME = savedEnv.HOME;
  if (savedEnv.USERPROFILE === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = savedEnv.USERPROFILE;
  if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------- M-26 & M-32 & L-25: config-store ----------

test('config-store removes dead writeJson export (L-25)', () => {
  assert.equal('writeJson' in store, false);
});

test('M-26: writeGlobalConfig rejects non-loopback and credentialed hub_url values', () => {
  const home = makeHome('m26');
  setHome(home);
  store.writeGlobalConfig({ hub_url: 'http://127.0.0.1:3080' });
  const before = readFileSync(store.getGlobalConfigFile(), 'utf8');

  const rejected = [
    'http://evil.example:9999',
    'https://evil.example/path',
    'http://user:pass@127.0.0.1:3080',
    'http://user@127.0.0.1:3080',
    'http://:pass@127.0.0.1:3080',
    'http://@127.0.0.1:3080',
    'http://127.0.0.1@evil.example:3080',
    'http://127.0.0.1.evil.com:3080',
    'http://localhost.evil.com:3080',
    'http://localhost.:3080',
    'http://0.0.0.0:3080',
    'http://[::]:3080',
    'http://2130706433:3080',
    'http://0x7f000001:3080',
    'http://127.0.0.01:3080',
    'http://192.168.1.10:3080',
    ' http://127.0.0.1:3080',
    'http://127.0.0.1:3080 ',
  ];
  for (const url of rejected) {
    assert.throws(
      () => store.writeGlobalConfig({ hub_url: url }),
      (err) => err instanceof store.ConfigValidationError && err.code === 'INVALID_CONFIG',
      `expected rejection for hub_url=${JSON.stringify(url)}`,
    );
  }
  assert.equal(readFileSync(store.getGlobalConfigFile(), 'utf8'), before);

  for (const okUrl of [
    '',
    'http://127.0.0.1:3080',
    'http://127.0.0.2:3080',
    'http://localhost:3080',
    'https://localhost:8443',
    'http://[::1]:3080',
    'http://localhost',
  ]) {
    const res = store.writeGlobalConfig({ hub_url: okUrl });
    assert.equal(res.hub_url, okUrl);
  }
});

test('M-32: readGlobalConfig sanitizes corrupt disk fields and prevents propagation on partial write', () => {
  const home = makeHome('m32-read');
  setHome(home);
  mkdirSync(store.getConfigDir(), { recursive: true });
  writeFileSync(store.getGlobalConfigFile(), JSON.stringify({
    default_tier: 'mega',
    default_effort: 123,
    default_timeout_seconds: -50,
    hub_url: 'http://evil.example:9999',
    hub_profile: '../../etc',
    escalate_on_failure: 'yes',
    stall_timeout_sec: 999999,
    inline_max_chars: -99,
    custom_providers: [{ id: 'bad', models: 'not-an-array' }],
    extra_models: { ollama: [123] },
    on_approval: 'yolo',
    unknown_junk: true,
  }), 'utf8');

  const cfg = store.readGlobalConfig();
  assert.equal(cfg.default_tier, store.GLOBAL_CONFIG_DEFAULTS.default_tier);
  assert.equal(cfg.default_effort, store.GLOBAL_CONFIG_DEFAULTS.default_effort);
  assert.equal(cfg.default_timeout_seconds, store.GLOBAL_CONFIG_DEFAULTS.default_timeout_seconds);
  assert.equal(cfg.hub_url, store.GLOBAL_CONFIG_DEFAULTS.hub_url);
  assert.equal(cfg.hub_profile, store.GLOBAL_CONFIG_DEFAULTS.hub_profile);
  assert.equal(cfg.escalate_on_failure, store.GLOBAL_CONFIG_DEFAULTS.escalate_on_failure);
  assert.equal(cfg.stall_timeout_sec, store.GLOBAL_CONFIG_DEFAULTS.stall_timeout_sec);
  assert.equal(cfg.inline_max_chars, store.GLOBAL_CONFIG_DEFAULTS.inline_max_chars);
  assert.deepEqual(cfg.custom_providers, []);
  assert.deepEqual(cfg.extra_models, {});
  assert.equal(cfg.on_approval, store.GLOBAL_CONFIG_DEFAULTS.on_approval);
  assert.equal('unknown_junk' in cfg, false);

  // Partial write must persist sanitized defaults, never the corrupt disk values.
  const written = store.writeGlobalConfig({ default_tier: 'pro' });
  assert.equal(written.hub_url, store.GLOBAL_CONFIG_DEFAULTS.hub_url);
  assert.deepEqual(written.custom_providers, []);
});

test('M-32: writeGlobalConfig deep-validates custom_providers fields', () => {
  const home = makeHome('m32-providers');
  setHome(home);

  const valid = store.writeGlobalConfig({
    custom_providers: [
      {
        id: 'my-api',
        name: 'My API',
        type: 'api',
        base_url: 'http://127.0.0.1:8080/v1',
        models: ['gpt-vision', { id: 'alt-model', name: 'Alt' }],
        capabilities: ['vision'],
      },
      {
        id: 'my-cli',
        name: 'My CLI',
        type: 'cli',
        vision_command: ['node', 'vision.mjs', '{image}'],
        imagegen_command: 'gen {prompt} {output}',
        models: ['default'],
        capabilities: { vision: true, imagegen: true },
      },
    ],
  });
  assert.equal(valid.custom_providers.length, 2);

  const badEntries = [
    { id: 123 },
    { name: null },
    { type: 'grpc' },
    { models: 'not-an-array' },
    { models: [123] },
    { models: [null] },
    { models: [{}] },
    { models: [{ id: 'bad\u0000id' }] },
    { vision_command: [] },
    { vision_command: [123] },
    { imagegen_command: 'bad\ncmd' },
    { capabilities: [123] },
    { capabilities: { vision: 'yes' } },
    { capabilities: 'vision' },
  ];
  for (const entry of badEntries) {
    assert.throws(
      () => store.writeGlobalConfig({ custom_providers: [entry] }),
      (err) => err instanceof store.ConfigValidationError && err.code === 'INVALID_CONFIG',
      `expected ConfigValidationError for ${JSON.stringify(entry)}`,
    );
  }
});

// ---------- H-11, H-16, M-29, L-21: claude.mjs ----------

test('H-11: installClaudeCode and uninstallClaudeCode pass array args without shell interpolation', async () => {
  const home = makeHome('h11');
  setHome(home); // so home === homedir()
  const calls = [];
  const weirdRoot = join(tmpRoot, 'dir $(whoami) `id` $HOME a&b %TEMP%');
  const mockCli = (args) => {
    calls.push(args);
    return '';
  };

  const res = await installClaudeCode({ home, _root: weirdRoot, _runCli: mockCli });
  assert.equal(res.ok, true);
  // If userInfo().homedir differs from temp home, the L-21 guard intentionally skips CLI.
  // Verify the direct array-arg contract on the default-home path OR confirm L-21 safety.
  if (calls.length > 0) {
    assert.deepEqual(calls[0], ['plugin', 'marketplace', 'add', weirdRoot]);
    assert.deepEqual(calls[1], ['plugin', 'uninstall', 'dsh-crew-x@dsh-crew-x']);
    assert.deepEqual(calls[2], ['plugin', 'install', 'dsh-crew-x@dsh-crew-x', '--scope', 'user', '-y']);
    calls.length = 0;
    await uninstallClaudeCode({ home, _root: weirdRoot, _runCli: mockCli });
    assert.deepEqual(calls[0], ['plugin', 'uninstall', 'dsh-crew-x@dsh-crew-x']);
    assert.deepEqual(calls[1], ['plugin', 'marketplace', 'remove', 'dsh-crew-x']);
  } else {
    assert.ok(res.actions.some((a) => a.includes('test mode')));
  }
});

test('H-16: preserves third-party dsh-crew stale rules, array-form marketplaces, win32 case folding, and statusLine cleanup', async () => {
  // 1. Third-party dsh-crew@dsh-crew stale rules survive reinstall.
  const h1 = makeHome('h16-thirdparty');
  const foreignPath = join(tmpRoot, 'foreign-dsh-crew');
  mkdirSync(join(h1, '.claude'), { recursive: true });
  writeFileSync(join(h1, '.claude', 'settings.json'), JSON.stringify({
    extraKnownMarketplaces: {
      'dsh-crew': { source: { source: 'directory', path: foreignPath } },
    },
    enabledPlugins: { 'dsh-crew@dsh-crew': true },
    permissions: {
      allow: [
        'mcp__plugin_dsh-crew_dsh-crew__dsh_run_worker',
        'mcp__plugin_dsh-crew_dsh-crew__dsh_spawn_worker',
        'mcp__plugin_dsh-crew-x_dsh-crew__dsh_run_worker',
      ],
    },
  }, null, 2));
  await installClaudeCode({ home: h1, skipCli: true });
  const s1 = JSON.parse(readFileSync(join(h1, '.claude', 'settings.json'), 'utf8'));
  assert.ok(s1.permissions.allow.includes('mcp__plugin_dsh-crew_dsh-crew__dsh_run_worker'));
  assert.ok(s1.permissions.allow.includes('mcp__plugin_dsh-crew_dsh-crew__dsh_spawn_worker'));
  assert.equal(s1.permissions.allow.includes('mcp__plugin_dsh-crew-x_dsh-crew__dsh_run_worker'), false);

  // 2. Legacy array-form extraKnownMarketplaces preserves third-party entries.
  const h2 = makeHome('h16-array');
  mkdirSync(join(h2, '.claude'), { recursive: true });
  writeFileSync(join(h2, '.claude', 'settings.json'), JSON.stringify({
    extraKnownMarketplaces: [
      { 'dsh-crew': { source: { source: 'directory', path: REPO_ROOT } } },
      { 'third-party': { source: { source: 'directory', path: foreignPath } } },
      { 'dsh-workers': { source: { source: 'directory', path: join(tmpRoot, 'old') } } },
    ],
    enabledPlugins: ['dsh-crew@dsh-crew', 'third-party@third-party'],
  }, null, 2));
  await installClaudeCode({ home: h2, skipCli: true });
  const s2 = JSON.parse(readFileSync(join(h2, '.claude', 'settings.json'), 'utf8'));
  assert.equal(Array.isArray(s2.extraKnownMarketplaces), false);
  assert.ok(s2.extraKnownMarketplaces['third-party'], 'third-party marketplace must survive array migration');
  assert.equal(s2.extraKnownMarketplaces['dsh-crew'], undefined, 'our own legacy dsh-crew migrated');
  assert.equal(s2.extraKnownMarketplaces['dsh-workers'], undefined);
  assert.equal(s2.enabledPlugins['dsh-crew@dsh-crew'], undefined);
  assert.equal(s2.enabledPlugins['third-party@third-party'], true);

  // 3. Windows case-insensitive path comparison (d:\ vs D:\).
  if (process.platform === 'win32') {
    const h3 = makeHome('h16-win-case');
    const swapped = REPO_ROOT[0] === REPO_ROOT[0].toLowerCase()
      ? REPO_ROOT[0].toUpperCase() + REPO_ROOT.slice(1)
      : REPO_ROOT[0].toLowerCase() + REPO_ROOT.slice(1);
    mkdirSync(join(h3, '.claude'), { recursive: true });
    writeFileSync(join(h3, '.claude', 'settings.json'), JSON.stringify({
      extraKnownMarketplaces: {
        'dsh-crew': { source: { source: 'directory', path: swapped } },
      },
      enabledPlugins: { 'dsh-crew@dsh-crew': true },
    }, null, 2));
    await installClaudeCode({ home: h3, skipCli: true, _platform: 'win32' });
    const s3 = JSON.parse(readFileSync(join(h3, '.claude', 'settings.json'), 'utf8'));
    assert.equal(s3.extraKnownMarketplaces['dsh-crew'], undefined, 'case-differing own repo root must migrate on win32');
    assert.equal(s3.enabledPlugins['dsh-crew@dsh-crew'], undefined);
  }

  // 4. Uninstall cleans our statusLine (not foreign), and keeps third-party plugin lacking a marketplace entry.
  const h4 = makeHome('h16-uninstall');
  mkdirSync(join(h4, '.claude'), { recursive: true });
  const ourScript = join(REPO_ROOT, 'statusline', 'statusline.sh').replace(/\\/g, '/');
  writeFileSync(join(h4, '.claude', 'settings.json'), JSON.stringify({
    extraKnownMarketplaces: {
      'dsh-crew-x': { source: { source: 'directory', path: REPO_ROOT } },
    },
    enabledPlugins: {
      'dsh-crew-x@dsh-crew-x': true,
      'dsh-crew@dsh-crew': true, // no marketplace entry -> must NOT be deleted
    },
    permissions: {
      allow: [
        'mcp__plugin_dsh-crew-x_dsh-crew__dsh_worker_status',
        'mcp__plugin_dsh-crew_dsh-crew__custom_tool',
      ],
    },
    statusLine: { type: 'command', command: `bash '${ourScript}'` },
  }, null, 2));
  await uninstallClaudeCode({ home: h4, skipCli: true });
  const s4 = JSON.parse(readFileSync(join(h4, '.claude', 'settings.json'), 'utf8'));
  assert.equal(s4.statusLine, undefined, 'our statusLine must be removed on uninstall');
  assert.equal(s4.enabledPlugins['dsh-crew@dsh-crew'], true, 'third-party plugin without marketplace entry must survive');
  assert.ok(s4.permissions.allow.includes('mcp__plugin_dsh-crew_dsh-crew__custom_tool'));
  assert.equal(s4.permissions.allow.includes('mcp__plugin_dsh-crew-x_dsh-crew__dsh_worker_status'), false);
});

test('M-29: statusLine.command and installHudSegment quote paths containing spaces', async () => {
  const home = makeHome('m29');
  const spacedRoot = join(tmpRoot, 'Users Jane Doe', 'dsh-crew-x');
  await installClaudeCode({
    home,
    statusline: true,
    skipCli: true,
    _root: spacedRoot,
    _platform: 'win32',
    _findBash: () => 'C:\\Program Files\\Git\\bin\\bash.exe',
  });
  const s = JSON.parse(readFileSync(join(home, '.claude', 'settings.json'), 'utf8'));
  assert.match(s.statusLine.command, /^bash '.*Users Jane Doe\/dsh-crew-x\/statusline\/statusline\.sh'$/);

  const hHud = makeHome('m29-hud');
  mkdirSync(join(hHud, '.claude'), { recursive: true });
  writeFileSync(join(hHud, '.claude', 'settings.json'), JSON.stringify({
    statusLine: { type: 'command', command: 'exec node claude-hud.js' },
  }));
  const hudRes = installHudSegment({
    home: hHud,
    _root: spacedRoot,
    _platform: 'win32',
    _findBash: () => 'C:\\Program Files\\Git\\bin\\bash.exe',
  });
  assert.equal(hudRes.ok, true);
  const hudCmd = JSON.parse(readFileSync(join(hHud, '.claude', 'settings.json'), 'utf8')).statusLine.command;
  assert.ok(hudCmd.includes(`--extra-cmd "bash '${spacedRoot.replace(/\\/g, '/')}/statusline/worker-segment.sh'"`), hudCmd);

  // Repointing a stale quoted segment also works cleanly.
  const newRoot = join(tmpRoot, 'Another User Space', 'dsh-crew-x');
  const repoint = installHudSegment({
    home: hHud,
    _root: newRoot,
    _platform: 'win32',
    _findBash: () => 'C:\\Program Files\\Git\\bin\\bash.exe',
  });
  assert.equal(repoint.ok, true);
  const repointCmd = JSON.parse(readFileSync(join(hHud, '.claude', 'settings.json'), 'utf8')).statusLine.command;
  assert.ok(repointCmd.includes(`--extra-cmd "bash '${newRoot.replace(/\\/g, '/')}/statusline/worker-segment.sh'"`), repointCmd);
});

// ---------- M-23 (T2D half): cache-busting query propagation ----------

test('M-23: importing install.mjs with distinct ?v= queries loads fresh sibling modules', async () => {
  const baseUrl = pathToFileURL(join(REPO_ROOT, 'src', 'install', 'install.mjs')).href;
  const plain = await import(baseUrl);
  assert.equal(plain.readGlobalConfig, store.readGlobalConfig);

  const v1 = await import(`${baseUrl}?v=t2d-1`);
  const v2 = await import(`${baseUrl}?v=t2d-2`);
  assert.notEqual(v1.installClaudeCode, v2.installClaudeCode);
  assert.notEqual(v1.installCodex, v2.installCodex);
  assert.notEqual(v1.installAgy, v2.installAgy);
  assert.notEqual(v1.installGrok, v2.installGrok);
  assert.notEqual(v1.tomlString, v2.tomlString);
  assert.notEqual(v1.installStatus, v2.installStatus);
  assert.notEqual(v1.readGlobalConfig, v2.readGlobalConfig);
});

// ---------- M-27: malformed JSON, non-object roots, atomic writes, Codex backup ----------

test('M-27: installers refuse to overwrite malformed JSON or non-object roots and leave files untouched', async () => {
  const cases = [
    '{ "bad": true, }', // trailing comma
    '{ /* comment */ "a": 1 }', // JSON comment
    'null',
    '[1, 2, 3]',
    '"just a string"',
    '42',
  ];

  for (const content of cases) {
    const h = makeHome('m27');
    const claudeFile = join(h, '.claude', 'settings.json');
    const agyMcp = join(h, '.gemini', 'config', 'mcp_config.json');
    const agySettings = join(h, '.gemini', 'antigravity-cli', 'settings.json');
    mkdirSync(dirname(claudeFile), { recursive: true });
    mkdirSync(dirname(agyMcp), { recursive: true });
    mkdirSync(dirname(agySettings), { recursive: true });
    writeFileSync(claudeFile, content, 'utf8');
    writeFileSync(agyMcp, content, 'utf8');
    writeFileSync(agySettings, content, 'utf8');

    await assert.rejects(() => installClaudeCode({ home: h, skipCli: true }), /Malformed JSON|Expected a JSON object/);
    await assert.rejects(() => uninstallClaudeCode({ home: h, skipCli: true }), /Malformed JSON|Expected a JSON object/);
    assert.throws(() => installAgy({ home: h }), /Malformed JSON|Expected a JSON object/);
    assert.throws(() => uninstallAgy({ home: h }), /Malformed JSON|Expected a JSON object/);

    assert.equal(readFileSync(claudeFile, 'utf8'), content);
    assert.equal(readFileSync(agyMcp, 'utf8'), content);
    assert.equal(readFileSync(agySettings, 'utf8'), content);
    // No backups created when parse failed up front.
    assert.deepEqual(readdirSync(dirname(claudeFile)), ['settings.json']);
    assert.deepEqual(readdirSync(dirname(agyMcp)), ['mcp_config.json']);
    assert.deepEqual(readdirSync(dirname(agySettings)), ['settings.json']);
  }

  // installCodex backs up existing config.toml before modifying.
  const hCodex = makeHome('m27-codex');
  const codexCfg = join(hCodex, '.codex', 'config.toml');
  mkdirSync(dirname(codexCfg), { recursive: true });
  writeFileSync(codexCfg, 'model = "o3"\n', 'utf8');
  installCodex({ home: hCodex });
  const codexFiles = readdirSync(dirname(codexCfg));
  assert.ok(codexFiles.some((f) => f.startsWith('config.toml.dsh-crew-backup-')), `expected backup in ${JSON.stringify(codexFiles)}`);
});

// ---------- M-28: TOML hardening + Grok disabled_mcp_servers ----------

test('M-28: removeTomlSection handles subtables, quoted keys, comments, and multiline strings', () => {
  const toml = [
    '[other]',
    'desc = """',
    '[mcp_servers.dsh-crew]',
    'not_a_header = true',
    '"""',
    '',
    '[mcp_servers."dsh-crew"] # trailing comment',
    'command = "node"',
    'note = \'\'\'',
    '[after_inside_ml]',
    '\'\'\'',
    '',
    '[mcp_servers.dsh-crew.env]',
    'FOO = "bar"',
    '',
    '[[mcp_servers.\'dsh-crew\'.tools]]',
    'name = "x"',
    '',
    '[mcp_servers.dsh-crew-other]',
    'command = "other"',
    '',
    '[keep]',
    'val = 1',
    '',
  ].join('\n');

  assert.equal(hasTomlSection(toml, 'mcp_servers.dsh-crew'), true);
  assert.equal(hasTomlSection('[other]\ndesc = """\n[mcp_servers.dsh-crew]\n"""\n', 'mcp_servers.dsh-crew'), false);
  assert.equal(hasTomlSection('# [mcp_servers.dsh-crew]\n', 'mcp_servers.dsh-crew'), false);

  const out = removeTomlSection(toml, 'mcp_servers.dsh-crew');
  assert.equal(hasTomlSection(out, 'mcp_servers.dsh-crew'), false);
  assert.ok(out.includes('not_a_header = true'), 'multiline string inside [other] must stay intact');
  assert.equal(out.includes('FOO = "bar"'), false, 'subtable [mcp_servers.dsh-crew.env] must be removed');
  assert.equal(out.includes('name = "x"'), false, 'array subtable must be removed');
  assert.ok(out.includes('[mcp_servers.dsh-crew-other]'), 'sibling table must stay intact');
  assert.ok(out.includes('[keep]\nval = 1'), 'later sections must stay intact');
});

test('M-28: installGrok removes dsh-crew from disabled_mcp_servers without touching siblings', () => {
  const sample = 'disabled_mcp_servers = ["other", "dsh-crew", "dsh-crew-extra"] # keep comment\n';
  assert.equal(
    removeFromTomlStringArray(sample, 'disabled_mcp_servers', 'dsh-crew'),
    'disabled_mcp_servers = ["other", "dsh-crew-extra"] # keep comment\n',
  );

  const home = makeHome('m28-grok');
  const cfgFile = join(home, '.grok', 'config.toml');
  mkdirSync(dirname(cfgFile), { recursive: true });
  writeFileSync(cfgFile, 'disabled_mcp_servers = ["other", \'dsh-crew\']\n\n[mcp_servers.dsh-crew]\ncommand = "old"\n', 'utf8');

  const res = installGrok({ home });
  assert.equal(res.ok, true);
  assert.equal(grokStatus({ home }).installed, true);
  const after = readFileSync(cfgFile, 'utf8');
  assert.ok(after.includes('disabled_mcp_servers = ["other"]'), after);
  assert.equal(after.includes('dsh-crew"'), false);

  uninstallGrok({ home });
  assert.equal(grokStatus({ home }).installed, false);
});

// ---------- M-33: agyStatus exact permission mode + uninstallCodex --project ----------

test('M-33: agyStatus accurately distinguishes safe, dispatch, all, custom, and none', () => {
  const setAllow = (h, allow) => {
    const f = join(h, '.gemini', 'antigravity-cli', 'settings.json');
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, JSON.stringify({ permissions: { allow } }), 'utf8');
  };

  const h = makeHome('m33-agy');
  setAllow(h, []);
  assert.equal(agyStatus({ home: h }).permissions.mode, 'none');

  setAllow(h, [...AGY_SAFE_PERMISSION_RULES]);
  assert.equal(agyStatus({ home: h }).permissions.mode, 'safe');

  setAllow(h, [...AGY_DISPATCH_PERMISSION_RULES]);
  assert.equal(agyStatus({ home: h }).permissions.mode, 'dispatch');

  setAllow(h, [...AGY_ALL_PERMISSION_RULES]);
  assert.equal(agyStatus({ home: h }).permissions.mode, 'all');

  // 4 safe + 1 dispatch must be 'custom', NOT 'safe'!
  setAllow(h, [...AGY_SAFE_PERMISSION_RULES, AGY_DISPATCH_PERMISSION_RULES[0]]);
  const partial = agyStatus({ home: h }).permissions;
  assert.equal(partial.mode, 'custom');
  assert.equal(partial.allowSafe, true);
  assert.equal(partial.allowDispatch, false);

  // 4 safe + 1 extra rule must also be 'custom'.
  setAllow(h, [...AGY_SAFE_PERMISSION_RULES, 'mcp(dsh-crew/dsh_run_worker)']);
  assert.equal(agyStatus({ home: h }).permissions.mode, 'custom');
  assert.equal(agyStatus({ home: h }).permissions.migrationPending, true);
});

test('M-33: uninstallCodex respects scope=project and never deletes global prompts/config', () => {
  const home = makeHome('m33-codex-home');
  const proj = makeHome('m33-codex-proj');
  const savedCwd = process.cwd();
  try {
    installCodex({ home });
    process.chdir(proj);
    installCodex({ home, scope: 'project' });
    assert.equal(existsSync(join(proj, '.codex', 'prompts', 'dsh-playbook.md')), true);
    assert.equal(existsSync(join(proj, '.codex', 'config.toml')), true);

    uninstallCodex({ home, scope: 'project' });
    assert.equal(existsSync(join(proj, '.codex', 'prompts', 'dsh-playbook.md')), false);
    assert.equal(hasTomlSection(readFileSync(join(proj, '.codex', 'config.toml'), 'utf8'), 'mcp_servers.dsh-crew'), false);

    // Global install remains completely untouched.
    assert.equal(existsSync(join(home, '.codex', 'prompts', 'dsh-playbook.md')), true);
    assert.equal(hasTomlSection(readFileSync(join(home, '.codex', 'config.toml'), 'utf8'), 'mcp_servers.dsh-crew'), true);
  } finally {
    process.chdir(savedCwd);
  }
});

// ---------- Wave 2 Adversarial Audit Regression Tests ----------

test('audit M-28: removeFromTomlStringArray handles multiline arrays, comments, single-element, and ] in strings', () => {
  // Multiline array with comments and trailing comma.
  const multiline = [
    'disabled_mcp_servers = [',
    '  # keep this comment',
    '  "foo",',
    '  "dsh-crew", # temp disabled',
    '  "bar",',
    ']',
    '',
    '[mcp_servers.foo]',
    'command = "npx"',
    '',
  ].join('\n');
  const afterMulti = removeFromTomlStringArray(multiline, 'disabled_mcp_servers', 'dsh-crew');
  assert.equal(afterMulti.includes('"dsh-crew"'), false, afterMulti);
  assert.ok(afterMulti.includes('# keep this comment'), afterMulti);
  assert.ok(afterMulti.includes('"foo",'), afterMulti);
  assert.ok(afterMulti.includes('"bar",'), afterMulti);
  assert.ok(afterMulti.includes('[mcp_servers.foo]\ncommand = "npx"\n'), afterMulti);

  // Multiline single-element array collapses cleanly to [].
  const singleMulti = 'disabled_mcp_servers = [\n  "dsh-crew",\n]\n';
  assert.equal(
    removeFromTomlStringArray(singleMulti, 'disabled_mcp_servers', 'dsh-crew'),
    'disabled_mcp_servers = []\n',
  );

  // Single-line array containing `]` inside another quoted element.
  const bracketInStr = 'disabled_mcp_servers = ["a]b", "dsh-crew", "c"] # trailing\n';
  assert.equal(
    removeFromTomlStringArray(bracketInStr, 'disabled_mcp_servers', 'dsh-crew'),
    'disabled_mcp_servers = ["a]b", "c"] # trailing\n',
  );

  // Must not mutate inside multiline triple-quoted string.
  const insideMl = 'note = """\ndisabled_mcp_servers = ["dsh-crew"]\n"""\n';
  assert.equal(removeFromTomlStringArray(insideMl, 'disabled_mcp_servers', 'dsh-crew'), insideMl);
});

test('audit M-28: removeTomlSection preserves unrelated multiline newlines, CRLF, escaped quotes, and EOF without newline', () => {
  // Unrelated section with 3+ consecutive newlines inside """ and escaped \" inside """.
  const tricky = [
    '[other]',
    'desc = """',
    'line1',
    '',
    '',
    'escaped \\" [mcp_servers.dsh-crew]',
    '"""',
    '',
    '[mcp_servers.dsh-crew]',
    'command = "node"',
  ].join('\n'); // intentionally NO trailing newline
  const cleaned = removeTomlSection(tricky, 'mcp_servers.dsh-crew');
  assert.equal(hasTomlSection(cleaned, 'mcp_servers.dsh-crew'), false);
  assert.ok(cleaned.includes('line1\n\n\nescaped \\" [mcp_servers.dsh-crew]\n"""'), cleaned);
  assert.equal(cleaned.endsWith('"""'), true, `unexpected trailing whitespace: ${JSON.stringify(cleaned)}`);

  // CRLF line endings + EOF without trailing newline.
  const crlf = '[keep]\r\na = 1\r\n\r\n[mcp_servers.dsh-crew]\r\ncommand = "node"';
  const cleanedCrlf = removeTomlSection(crlf, 'mcp_servers.dsh-crew');
  assert.equal(cleanedCrlf, '[keep]\r\na = 1');

  // Trailing-dot invalid header is not matched.
  const badHeader = '[mcp_servers.dsh-crew.]\ncommand = "node"\n';
  assert.equal(hasTomlSection(badHeader, 'mcp_servers.dsh-crew'), false);
});

test('audit H-16 & M-29: single-quote and $ paths survive statusLine uninstall and installHudSegment idempotence/repoint', async () => {
  const quoteRoot = join(tmpRoot, "O'Brien $HOME", 'dsh-crew-x');
  const home = makeHome('audit-quote-root');

  await installClaudeCode({
    home,
    statusline: true,
    skipCli: true,
    _root: quoteRoot,
    _platform: 'win32',
    _findBash: () => 'C:\\Program Files\\Git\\bin\\bash.exe',
  });
  const s1 = JSON.parse(readFileSync(join(home, '.claude', 'settings.json'), 'utf8'));
  assert.ok(s1.statusLine.command.includes("'\\''"), `expected POSIX single-quote escape: ${s1.statusLine.command}`);

  // Uninstall MUST recognize and remove our single-quote-escaped statusLine.
  await uninstallClaudeCode({ home, skipCli: true, _root: quoteRoot, _platform: 'win32' });
  const s2 = JSON.parse(readFileSync(join(home, '.claude', 'settings.json'), 'utf8'));
  assert.equal(s2.statusLine, undefined, 'uninstall must remove our own statusLine even with single quote in path');

  // installHudSegment: idempotence and repoint with `'` and `$&` in path.
  const hHud = makeHome('audit-hud-special');
  mkdirSync(join(hHud, '.claude'), { recursive: true });
  writeFileSync(join(hHud, '.claude', 'settings.json'), JSON.stringify({
    statusLine: { type: 'command', command: 'exec node claude-hud.js' },
  }));
  const r1 = installHudSegment({
    home: hHud,
    _root: quoteRoot,
    _platform: 'win32',
    _findBash: () => 'C:\\Program Files\\Git\\bin\\bash.exe',
  });
  assert.equal(r1.ok, true);
  // Second call must detect already wired (idempotent).
  const r2 = installHudSegment({
    home: hHud,
    _root: quoteRoot,
    _platform: 'win32',
    _findBash: () => 'C:\\Program Files\\Git\\bin\\bash.exe',
  });
  assert.deepEqual(r2, { ok: true, actions: ['already wired'] });

  // Repoint to a path containing `$&` must NOT expand JS replace special tokens.
  const dollarRoot = join(tmpRoot, 'dir $& test', 'dsh-crew-x');
  const r3 = installHudSegment({
    home: hHud,
    _root: dollarRoot,
    _platform: 'win32',
    _findBash: () => 'C:\\Program Files\\Git\\bin\\bash.exe',
  });
  assert.equal(r3.ok, true, JSON.stringify(r3));
  const hudCmd = JSON.parse(readFileSync(join(hHud, '.claude', 'settings.json'), 'utf8')).statusLine.command;
  assert.ok(hudCmd.includes('dir $& test/dsh-crew-x/statusline/worker-segment.sh'), hudCmd);
});

test('audit M-26: hub_url rejects port 0, backslashes, query strings, and fragments', () => {
  setHome(makeHome('audit-m26'));
  for (const badUrl of [
    'http://127.0.0.1:0',
    'http://[::1]:0',
    'http://127.0.0.1:3080?token=abc',
    'http://127.0.0.1:3080#frag',
    'http://127.0.0.1:3080\\@evil.com',
  ]) {
    assert.throws(
      () => store.writeGlobalConfig({ hub_url: badUrl }),
      (err) => err instanceof store.ConfigValidationError,
      `expected hub_url=${JSON.stringify(badUrl)} to be rejected`,
    );
  }
});
