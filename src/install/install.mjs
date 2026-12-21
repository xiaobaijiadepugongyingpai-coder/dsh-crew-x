// @ts-check
// One-click installers facade: re-exports host installers and config-store
// helpers for backward compatibility. Called from the CLI entry or the DSH
// settings page. All edits are backed up and idempotent.
//
// Cache-busting query propagation (M-23): when `routes.mjs#loadInstallModule()`
// dynamically imports `install.mjs?mtime=<ts>` (or `?v=<tag>`), propagate that
// query string to every sibling installer module so Node ESM reloads fresh code
// instead of serving stale cached sub-modules. When no query string is present,
// static imports preserve exact module identity across callers.

import { homedir } from 'node:os';
import * as staticConfigStore from '../config-store.mjs';
import * as staticShared from './shared.mjs';
import * as staticClaude from './claude.mjs';
import * as staticCodex from './codex.mjs';
import * as staticAgy from './agy.mjs';
import * as staticGrok from './grok.mjs';

const _q = new URL(import.meta.url).search;
/** @type {typeof staticConfigStore} */
const _configStore = _q ? await import(`../config-store.mjs${_q}`) : staticConfigStore;
/** @type {typeof staticShared} */
const _shared = _q ? await import(`./shared.mjs${_q}`) : staticShared;
/** @type {typeof staticClaude} */
const _claude = _q ? await import(`./claude.mjs${_q}`) : staticClaude;
/** @type {typeof staticCodex} */
const _codex = _q ? await import(`./codex.mjs${_q}`) : staticCodex;
/** @type {typeof staticAgy} */
const _agy = _q ? await import(`./agy.mjs${_q}`) : staticAgy;
/** @type {typeof staticGrok} */
const _grok = _q ? await import(`./grok.mjs${_q}`) : staticGrok;

export const GLOBAL_CONFIG_DEFAULTS = _configStore.GLOBAL_CONFIG_DEFAULTS;
export const readGlobalConfig = _configStore.readGlobalConfig;
export const writeGlobalConfig = _configStore.writeGlobalConfig;
export const migrateLegacyConfigDir = _configStore.migrateLegacyConfigDir;

export const tomlString = _shared.tomlString;

export const installClaudeCode = _claude.installClaudeCode;
export const uninstallClaudeCode = _claude.uninstallClaudeCode;
export const installHudSegment = _claude.installHudSegment;

export const installCodex = _codex.installCodex;
export const uninstallCodex = _codex.uninstallCodex;

export const AGY_MCP_TIMEOUT_SECONDS = _agy.AGY_MCP_TIMEOUT_SECONDS;
export const AGY_SAFE_MCP_TOOLS = _agy.AGY_SAFE_MCP_TOOLS;
export const AGY_DISPATCH_MCP_TOOLS = _agy.AGY_DISPATCH_MCP_TOOLS;
export const AGY_ALL_MCP_TOOLS = _agy.AGY_ALL_MCP_TOOLS;
export const agyMcpPermissionRule = _agy.agyMcpPermissionRule;
export const AGY_SAFE_PERMISSION_RULES = _agy.AGY_SAFE_PERMISSION_RULES;
export const AGY_DISPATCH_PERMISSION_RULES = _agy.AGY_DISPATCH_PERMISSION_RULES;
export const AGY_ALL_PERMISSION_RULES = _agy.AGY_ALL_PERMISSION_RULES;
export const isDshCrewAgyPermissionRule = _agy.isDshCrewAgyPermissionRule;
export const isLegacyDshCrewAgyPermissionRule = _agy.isLegacyDshCrewAgyPermissionRule;
export const resolveAgyPermissionSelection = _agy.resolveAgyPermissionSelection;
export const describeAgyPermissions = _agy.describeAgyPermissions;
export const formatAgyDesktopPermissionsText = _agy.formatAgyDesktopPermissionsText;
export const installAgy = _agy.installAgy;
export const uninstallAgy = _agy.uninstallAgy;

export const installGrok = _grok.installGrok;
export const uninstallGrok = _grok.uninstallGrok;

/** What is currently installed where — drives the settings-page buttons. */
export function installStatus({ home = homedir() } = {}) {
  return {
    claude: _claude.claudeStatus({ home }),
    codex: _codex.codexStatus({ home }),
    agy: _agy.agyStatus({ home }),
    grok: _grok.grokStatus({ home }),
  };
}
