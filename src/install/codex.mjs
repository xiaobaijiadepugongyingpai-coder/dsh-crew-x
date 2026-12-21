// @ts-check
// Codex CLI MCP + prompt installer (Realm-isolated).

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { migrateLegacyConfigDir, readText } from '../config-store.mjs';
import * as staticShared from './shared.mjs';

const _q = new URL(import.meta.url).search;
/** @type {typeof staticShared} */
const _shared = _q ? await import(`./shared.mjs${_q}`) : staticShared;
const {
  backup,
  cleanupLegacyAgents,
  hasTomlSection,
  removeTomlSection,
  ROOT,
  tomlString,
  writeFileAtomicSync,
} = _shared;

export const CODEX_MCP_TIMEOUT_SECONDS = 7200;

export function codexStatus({ home = homedir() } = {}) {
  const hasPrompts = existsSync(join(home, '.codex', 'prompts', 'dsh-playbook.md'));
  const cfgTxt = readText(join(home, '.codex', 'config.toml'));
  const hasMcp = hasTomlSection(cfgTxt, 'mcp_servers.dsh-crew');
  return { installed: hasPrompts && hasMcp, mcp: hasMcp, prompts: hasPrompts };
}

/** @param {Record<string, any>} [options] */
export function installCodex({ home = homedir(), scope } = {}) {
  migrateLegacyConfigDir({ home });
  const actions = [];
  const baseDir = scope === 'project' ? join(process.cwd(), '.codex') : join(home, '.codex');
  const serverPath = join(ROOT, 'lib', 'server.mjs');
  if (!existsSync(serverPath)) {
    actions.push(`warning: ${serverPath} missing — run pnpm build:mcp so the registered server can start`);
  }

  // 1. Register [mcp_servers.dsh-crew] in config.toml (idempotent; backup first).
  const cfgFile = join(baseDir, 'config.toml');
  mkdirSync(dirname(cfgFile), { recursive: true });
  const bak = backup(cfgFile);
  if (bak) actions.push(`backup: ${bak}`);
  const existing = readText(cfgFile);
  let toml = removeTomlSection(existing, 'mcp_servers.dsh-crew').replace(/(?:\r?\n)+$/, '');
  const block = `[mcp_servers.dsh-crew]\ncommand = "node"\nargs = [${tomlString(serverPath)}]\ntool_timeout_sec = ${CODEX_MCP_TIMEOUT_SECONDS}\n`;
  toml = toml ? `${toml}\n\n${block}` : block;
  writeFileAtomicSync(cfgFile, toml);
  actions.push(`mcp: registered dsh-crew (node ${serverPath}, tool_timeout_sec = ${CODEX_MCP_TIMEOUT_SECONDS}) in ${cfgFile}`);

  // 2. Clean up legacy ds-flash / ds-pro agent definitions from older versions.
  cleanupLegacyAgents(join(baseDir, 'agents'), ['ds-flash.toml', 'ds-pro.toml'], actions);

  // 3. Prompts (/prompts:dsh-*).
  const promptsDir = join(baseDir, 'prompts');
  mkdirSync(promptsDir, { recursive: true });
  const promptsSrc = join(ROOT, 'codex', 'prompts');
  for (const f of readdirSync(promptsSrc).filter((f) => f.endsWith('.md'))) {
    const dest = join(promptsDir, f);
    writeFileAtomicSync(dest, readFileSync(join(promptsSrc, f), 'utf8'));
    actions.push(`prompt: ${dest}`);
  }
  return { ok: true, actions };
}

/** @param {Record<string, any>} [options] */
export function uninstallCodex({ home = homedir(), scope } = {}) {
  const actions = [];
  const baseDir = scope === 'project' ? join(process.cwd(), '.codex') : join(home, '.codex');

  const cfgFile = join(baseDir, 'config.toml');
  if (existsSync(cfgFile)) {
    const before = readText(cfgFile);
    const after = removeTomlSection(before, 'mcp_servers.dsh-crew');
    if (after !== before) {
      backup(cfgFile);
      writeFileAtomicSync(cfgFile, after.replace(/(?:\r?\n){3,}$/, '\n'));
      actions.push(`mcp: removed dsh-crew from ${cfgFile} (backup kept)`);
    }
  }

  cleanupLegacyAgents(join(baseDir, 'agents'), ['ds-flash.toml', 'ds-pro.toml'], actions);
  for (const f of ['dsh-config.md', 'dsh-status.md', 'dsh-playbook.md']) {
    const p = join(baseDir, 'prompts', f);
    if (existsSync(p)) { rmSync(p); actions.push(`removed: ${p}`); }
  }
  return { ok: true, actions: actions.length ? actions : ['nothing to remove'] };
}
