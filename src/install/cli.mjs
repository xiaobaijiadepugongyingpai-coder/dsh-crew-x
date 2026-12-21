#!/usr/bin/env node
// @ts-check
// Usage: node src/install/cli.mjs <claude|codex|agy|grok|all|hud|uninstall-*> [--statusline] [--project] [--agy-permissions=none|safe|all|dispatch] [--skip-cli]

import {
  installClaudeCode, installCodex, installAgy, installGrok,
  uninstallClaudeCode, uninstallCodex, uninstallAgy, uninstallGrok, installHudSegment,
  migrateLegacyConfigDir,
} from './install.mjs';

const cmd = process.argv[2];
const args = process.argv.slice(3);
const flags = new Set(args);
const permArg = args.find((a) => a.startsWith('--agy-permissions=') || a.startsWith('--permissions='));
const agyPermissions = permArg ? permArg.slice(permArg.indexOf('=') + 1) : undefined;
const opts = {
  statusline: flags.has('--statusline'),
  scope: flags.has('--project') ? 'project' : 'user',
  skipCli: flags.has('--skip-cli'),
  ...(agyPermissions !== undefined ? { agyPermissions } : {}),
};

/** @type {Record<string, () => Array<any>>} */
const handlers = {
  claude: () => [installClaudeCode(opts)],
  codex: () => [installCodex(opts)],
  agy: () => [installAgy(opts)],
  grok: () => [installGrok(opts)],
  all: () => [installClaudeCode(opts), installHudSegment(opts), installCodex(opts), installAgy(opts), installGrok(opts)],
  'uninstall-claude': () => [uninstallClaudeCode(opts)],
  'uninstall-codex': () => [uninstallCodex(opts)],
  'uninstall-agy': () => [uninstallAgy(opts)],
  'uninstall-grok': () => [uninstallGrok(opts)],
  hud: () => [installHudSegment(opts)],
};

const run = typeof cmd === 'string' && Object.hasOwn(handlers, cmd) ? handlers[cmd] : undefined;

if (!run) {
  console.error('usage: cli.mjs <claude|codex|agy|grok|all|hud|uninstall-claude|uninstall-codex|uninstall-agy|uninstall-grok> [--statusline] [--project] [--agy-permissions=none|safe|all|dispatch] [--skip-cli]');
  process.exit(1);
}
migrateLegacyConfigDir();
let failed = false;
try {
  for (const p of run()) {
    const r = await p;
    if (!r || r.ok === false) failed = true;
    for (const a of r?.actions ?? []) console.log('•', a);
  }
} catch (err) {
  console.error('error:', err instanceof Error ? err.message : String(err));
  process.exit(1);
}
if (failed) {
  process.exitCode = 1;
} else {
  console.log('done.');
}
