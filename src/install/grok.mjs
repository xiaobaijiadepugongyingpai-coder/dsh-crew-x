// @ts-check
// Grok Build CLI installer (Realm-isolated).

import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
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
  removeFromTomlStringArray,
  removeTomlSection,
  ROOT,
  tomlString,
  writeFileAtomicSync,
} = _shared;

// ---------- grok (Grok Build CLI) ----------
// User MCP config: ~/.grok/config.toml
//   [mcp_servers.<name>]
//   command = "..."   args = [...]   enabled = true
// User agents: ~/.grok/agents/<name>.md (frontmatter: name, description,
//   prompt_mode, model, permission_mode, tools, mcpInheritance, ...).
// User slash commands: ~/.grok/commands/<name>.md (flat files, CC legacy
//   layout — filename stem becomes the command, $ARGUMENTS is substituted).

export function grokStatus({ home = homedir() } = {}) {
  const grokTxt = readText(join(home, '.grok', 'config.toml'));
  const grokInstalled = hasTomlSection(grokTxt, 'mcp_servers.dsh-crew')
    || existsSync(join(home, '.grok', 'commands', 'dsh-playbook.md'));
  return { installed: grokInstalled };
}

/** @param {Record<string, any>} [options] */
export function installGrok({ home = homedir() } = {}) {
  migrateLegacyConfigDir({ home });
  const actions = [];
  const serverPath = join(ROOT, 'lib', 'server.mjs');
  if (!existsSync(serverPath)) {
    actions.push(`warning: ${serverPath} missing — run pnpm build:mcp so the registered server can start`);
  }

  // 1. MCP server section in ~/.grok/config.toml (idempotent: replace the
  //    existing [mcp_servers.dsh-crew] block if present, re-enable if disabled).
  const cfgFile = join(home, '.grok', 'config.toml');
  mkdirSync(dirname(cfgFile), { recursive: true });
  const bak = backup(cfgFile);
  if (bak) actions.push(`backup: ${bak}`);
  let toml = readText(cfgFile);
  const reenabled = removeFromTomlStringArray(toml, 'disabled_mcp_servers', 'dsh-crew');
  if (reenabled !== toml) {
    toml = reenabled;
    actions.push('mcp: removed dsh-crew from disabled_mcp_servers');
  }
  toml = removeTomlSection(toml, 'mcp_servers.dsh-crew').replace(/(?:\r?\n)+$/, '');
  const block = `[mcp_servers.dsh-crew]\ncommand = "node"\nargs = [${tomlString(serverPath)}]\nenabled = true\n`;
  toml = toml ? `${toml}\n\n${block}` : block;
  writeFileAtomicSync(cfgFile, toml);
  actions.push(`mcp: registered dsh-crew (node ${serverPath}) in ${cfgFile}`);

  // 2. Clean up legacy ds-flash / ds-pro agent definitions from older versions.
  cleanupLegacyAgents(join(home, '.grok', 'agents'), ['ds-flash.md', 'ds-pro.md'], actions);

  // 3. Slash commands (/dsh-config, /dsh-status, /dsh-playbook).
  const commandsDir = join(home, '.grok', 'commands');
  mkdirSync(commandsDir, { recursive: true });
  for (const f of ['dsh-config.md', 'dsh-status.md', 'dsh-playbook.md']) {
    const dest = join(commandsDir, f);
    const b = backup(dest);
    if (b) actions.push(`backup: ${b}`);
    writeFileAtomicSync(dest, readFileSync(join(ROOT, 'grok', 'commands', f), 'utf8'));
    actions.push(`command: ${dest}`);
  }
  return { ok: true, actions };
}

/** @param {Record<string, any>} [options] */
export function uninstallGrok({ home = homedir() } = {}) {
  const actions = [];

  const cfgFile = join(home, '.grok', 'config.toml');
  if (existsSync(cfgFile)) {
    const before = readText(cfgFile);
    let after = removeTomlSection(before, 'mcp_servers.dsh-crew');
    // Drop dsh-crew from any disabled_mcp_servers list grok may have written.
    after = removeFromTomlStringArray(after, 'disabled_mcp_servers', 'dsh-crew');
    if (after !== before) {
      backup(cfgFile);
      writeFileAtomicSync(cfgFile, after.replace(/(?:\r?\n){3,}$/, '\n'));
      actions.push(`mcp: removed dsh-crew from ${cfgFile} (backup kept)`);
    }
  }

  cleanupLegacyAgents(join(home, '.grok', 'agents'), ['ds-flash.md', 'ds-pro.md'], actions);

  for (const f of ['dsh-config.md', 'dsh-status.md', 'dsh-playbook.md']) {
    const p = join(home, '.grok', 'commands', f);
    if (existsSync(p)) {
      rmSync(p);
      actions.push(`removed: ${p}`);
    }
  }

  return { ok: true, actions: actions.length ? actions : ['nothing to remove'] };
}
