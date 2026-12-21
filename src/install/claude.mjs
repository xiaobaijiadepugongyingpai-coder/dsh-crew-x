// @ts-check
// Claude Code plugin + statusline HUD installer (Realm-isolated).

import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import * as os from 'node:os';
const { homedir } = os;
import { dirname, join } from 'node:path';
import { migrateLegacyConfigDir, readJson } from '../config-store.mjs';
import { findUsableBash, prepareSpawnSpec } from '../win-spawn.mjs';
import * as staticAgy from './agy.mjs';
import * as staticShared from './shared.mjs';

const _q = new URL(import.meta.url).search;
/** @type {typeof staticAgy} */
const _agy = _q ? await import(`./agy.mjs${_q}`) : staticAgy;
/** @type {typeof staticShared} */
const _shared = _q ? await import(`./shared.mjs${_q}`) : staticShared;

const { agyMcpPermissionRule } = _agy;
const {
  backup,
  cleanupLegacyAgents,
  isPlainJsonObject,
  LEGACY_MCP_TOOLS,
  pathsEqual,
  readJsonObjectStrict,
  ROOT,
  writeFileAtomicSync,
} = _shared;

const PLUGIN_NAME = 'dsh-crew-x';
const MARKETPLACE_NAME = 'dsh-crew-x';
const PLUGIN_KEY = `${PLUGIN_NAME}@${MARKETPLACE_NAME}`;
const MCP_SERVER_NAME = 'dsh-crew'; // matches .mcp.json mcpServers key
const CLAUDE_PERM_PREFIX = `mcp__plugin_${PLUGIN_NAME}_`;
const LEGACY_CLAUDE_PERM_PREFIXES = ['mcp__plugin_dsh-workers_', 'mcp__plugin_dsh-crew_'];
const LEGACY_MARKETPLACE_NAME = 'dsh-crew';
const LEGACY_PLUGIN_KEY = 'dsh-crew@dsh-crew';
// v0.3.0 unified surface: the former single-task dispatch tools were merged
// into `dsh_swarm_worker` (task / tasks[] × wait), so the roster is 7 tools.
const MCP_TOOLS = [
  'dsh_swarm_worker',
  'dsh_worker_status',
  'dsh_worker_result',
  'dsh_worker_cancel',
  'dsh_worker_config',
  'dsh_worker_probe',
  'dsh_session_close',
];

/**
 * Quote a POSIX bash path argument when it contains whitespace or shell
 * metacharacters, preserving bare paths unchanged when already safe.
 * @param {string} p
 * @returns {string}
 */
function quotePosixShellPath(p) {
  if (/[^A-Za-z0-9_./:@%+=,-]/.test(p)) {
    return `'${p.replace(/'/g, `'\\''`)}'`;
  }
  return p;
}

/**
 * True when a `statusLine.command` points at this repo's `statusline/statusline.sh`.
 * @param {unknown} cmd
 * @param {string} rootDir
 * @param {string} platform
 */
function isOurStatuslineCommand(cmd, rootDir = ROOT, platform = process.platform) {
  if (typeof cmd !== 'string') return false;
  const target = join(rootDir, 'statusline', 'statusline.sh').replace(/\\/g, '/');
  const quotedTarget = quotePosixShellPath(target);
  const normalizedCmd = cmd.replace(/\\/g, '/');
  if (platform === 'win32') {
    const lowCmd = cmd.toLowerCase();
    const lowNorm = normalizedCmd.toLowerCase();
    return lowNorm.includes(target.toLowerCase()) || lowCmd.includes(quotedTarget.toLowerCase());
  }
  return normalizedCmd.includes(target) || cmd.includes(quotedTarget);
}

/**
 * True when running against an isolated/non-default home or when CLI skipping
 * is explicitly requested — prevents tests that override HOME/USERPROFILE from
 * accidentally mutating the real system `claude` plugin registry (L-21).
 * @param {string} home
 * @param {{ skipCli?: boolean, _platform?: string }} [opts]
 */
function shouldSkipClaudeCli(home, { skipCli = false, _platform = process.platform } = {}) {
  if (skipCli || process.env.DSH_CREW_SKIP_CLAUDE_CLI === '1') return true;
  if (!pathsEqual(home, homedir(), _platform)) return true;
  try {
    const osHome = /** @type {any} */ (os).userInfo?.().homedir;
    if (typeof osHome === 'string' && osHome && !pathsEqual(home, osHome, _platform)) return true;
  } catch {
    // Some minimal containers have no passwd entry for the current uid.
  }
  return false;
}

/**
 * Execute `claude <args...>` safely via `prepareSpawnSpec` + `spawnSync`
 * without any shell string interpolation (H-11).
 * @param {string[]} args
 * @returns {string}
 */
function defaultRunClaudeCli(args) {
  const spec = prepareSpawnSpec('claude', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120_000,
    windowsHide: true,
  });
  const res = spawnSync(spec.command, spec.args, spec.options);
  if (res.error) throw res.error;
  if (res.status !== 0) {
    const err = new Error(String(res.stderr || res.stdout || `claude exited with code ${res.status}`));
    /** @type {any} */ (err).stdout = res.stdout;
    /** @type {any} */ (err).stderr = res.stderr;
    /** @type {any} */ (err).status = res.status;
    throw err;
  }
  return String(res.stdout ?? '');
}

/**
 * True only when a marketplace entry points at this repository's ROOT.
 * Used to migrate legacy `dsh-crew` entries safely: a same-named marketplace
 * that points somewhere else is a third-party entry and must be left alone.
 */
function marketplaceEntryPointsToRoot(entry, platform = process.platform, rootDir = ROOT) {
  if (!entry || typeof entry !== 'object') return false;
  const p = entry.path ?? entry.source?.path;
  return typeof p === 'string' && pathsEqual(p, rootDir, platform);
}

/**
 * Array-form extraKnownMarketplaces entries are keyed objects shaped like
 * { "dsh-crew-x": { source: { source: 'directory', path } } } — never arrays
 * of paths. Match any element that names this or a pre-rename marketplace, or
 * whose directory (source.path, or a top-level path for safety) resolves to
 * the repo ROOT this installer registers — that last check covers legacy
 * entries such as { "dsh-crew": { source: { path: ROOT } } }.
 */
function isDshMarketplaceEntry(entry, platform = process.platform, rootDir = ROOT) {
  if (!entry || typeof entry !== 'object') return false;
  if (Object.prototype.hasOwnProperty.call(entry, MARKETPLACE_NAME)) return true;
  // Pre-rename name: ours by definition, safe to match by key alone.
  if (Object.prototype.hasOwnProperty.call(entry, 'dsh-workers')) return true;
  // Legacy `dsh-crew` by key ONLY when it points at this repo — a same-named
  // third-party marketplace must not be filtered out here.
  if (marketplaceEntryPointsToRoot(entry, platform, rootDir)) return true;
  const candidates = [entry, ...Object.values(entry).filter((v) => v && typeof v === 'object')];
  return candidates.some((v) => {
    const p = v.path ?? v.source?.path;
    return typeof p === 'string' && pathsEqual(p, rootDir, platform);
  });
}

/** An array-form element that names our legacy `dsh-crew` marketplace at ROOT. */
function isOwnLegacyMarketplaceEntry(entry, platform = process.platform, rootDir = ROOT) {
  if (!entry || typeof entry !== 'object') return false;
  if (!Object.prototype.hasOwnProperty.call(entry, LEGACY_MARKETPLACE_NAME)) return false;
  return marketplaceEntryPointsToRoot(entry[LEGACY_MARKETPLACE_NAME], platform, rootDir);
}

export function claudeStatus({ home = homedir() } = {}) {
  const raw = readJson(join(home, '.claude', 'settings.json'), {});
  const settings = isPlainJsonObject(raw) ? raw : {};
  const enabled = settings.enabledPlugins;
  const claudeInstalled = !!(enabled && !Array.isArray(enabled) && typeof enabled === 'object' && enabled[PLUGIN_KEY]);
  const hudWired = typeof settings.statusLine?.command === 'string'
    && settings.statusLine.command.includes('worker-segment.sh');
  return { installed: claudeInstalled, hud: hudWired };
}

/** @param {Record<string, any>} [options] */
export async function installClaudeCode({
  home = homedir(),
  statusline = false,
  skipCli = false,
  _findBash = findUsableBash,
  _platform = process.platform,
  _root = ROOT,
  _runCli = defaultRunClaudeCli,
} = {}) {
  // Parse settings.json strictly BEFORE making backups or mutating anything
  // so malformed user JSON is never silently overwritten with `{}` (M-27).
  const settingsFile = join(home, '.claude', 'settings.json');
  const settings = /** @type {Record<string, any>} */ (readJsonObjectStrict(settingsFile, {}));

  migrateLegacyConfigDir({ home });
  const actions = [];

  // The repo is its own marketplace: .claude-plugin/marketplace.json lists the
  // plugin with source './'. Pointing at the parent directory instead would
  // need a manifest written into whatever directory the user cloned into.
  const mpDir = _root;
  actions.push(`marketplace: ${mpDir} (self-marketplace, source ./)`);

  // Clean up any legacy ds-flash / ds-pro user agent files left by older versions.
  cleanupLegacyAgents(join(home, '.claude', 'agents'), ['ds-flash.md', 'ds-pro.md'], actions);

  // 2. settings.json: marketplace + enabledPlugins + permissions allowlist.
  mkdirSync(dirname(settingsFile), { recursive: true });
  const bak = backup(settingsFile);
  if (bak) actions.push(`backup: ${bak}`);

  // Both fields are records (see json.schemastore.org/claude-code-settings.json).
  // Older versions of this installer wrote arrays, which Claude Code ignores
  // with a warning — migrate those in place while preserving third-party entries (H-16).
  /** @type {Record<string, any>} */
  const markets = isPlainJsonObject(settings.extraKnownMarketplaces)
    ? settings.extraKnownMarketplaces
    : {};
  let migratedLegacyDshCrew = false;
  if (Array.isArray(settings.extraKnownMarketplaces)) {
    for (const item of settings.extraKnownMarketplaces) {
      if (!isPlainJsonObject(item)) continue;
      for (const [key, val] of Object.entries(item)) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        if (key === 'dsh-workers') {
          actions.push('removed pre-rename dsh-workers marketplace entry');
          continue;
        }
        if (key === MARKETPLACE_NAME) continue;
        if (key === LEGACY_MARKETPLACE_NAME && marketplaceEntryPointsToRoot(val, _platform, _root)) {
          migratedLegacyDshCrew = true;
          actions.push(`migrated legacy ${LEGACY_MARKETPLACE_NAME} marketplace entry to ${MARKETPLACE_NAME}`);
          continue;
        }
        markets[key] = val;
      }
    }
    actions.push('migrated legacy extraKnownMarketplaces array');
  }
  markets[MARKETPLACE_NAME] = { source: { source: 'directory', path: mpDir } };
  if (markets['dsh-workers']) {
    delete markets['dsh-workers'];
    actions.push('removed pre-rename dsh-workers marketplace entry');
  }
  // Legacy `dsh-crew` marketplace: migrate only when it points at this repo.
  // A same-named marketplace registered from another path is someone else's
  // and must survive untouched.
  if (markets[LEGACY_MARKETPLACE_NAME] && marketplaceEntryPointsToRoot(markets[LEGACY_MARKETPLACE_NAME], _platform, _root)) {
    delete markets[LEGACY_MARKETPLACE_NAME];
    migratedLegacyDshCrew = true;
    actions.push(`migrated legacy ${LEGACY_MARKETPLACE_NAME} marketplace entry to ${MARKETPLACE_NAME}`);
  }
  settings.extraKnownMarketplaces = markets;

  /** @type {Record<string, any>} */
  const enabled = isPlainJsonObject(settings.enabledPlugins)
    ? settings.enabledPlugins
    : {};
  if (Array.isArray(settings.enabledPlugins)) {
    for (const key of settings.enabledPlugins) {
      if (typeof key === 'string' && key !== '__proto__' && key !== 'constructor' && key !== 'prototype') {
        enabled[key] = true;
      }
    }
    actions.push('migrated legacy enabledPlugins array');
  }
  enabled[PLUGIN_KEY] = true;
  if (enabled['dsh-workers@dsh-workers']) {
    delete enabled['dsh-workers@dsh-workers'];
    actions.push('removed pre-rename dsh-workers plugin entry');
  }
  if (migratedLegacyDshCrew && enabled[LEGACY_PLUGIN_KEY]) {
    delete enabled[LEGACY_PLUGIN_KEY];
    actions.push(`removed legacy ${LEGACY_PLUGIN_KEY} plugin entry`);
  }
  settings.enabledPlugins = enabled;

  settings.permissions = isPlainJsonObject(settings.permissions) ? settings.permissions : {};
  let allow = Array.isArray(settings.permissions.allow) ? settings.permissions.allow : [];
  const [PRE_RENAME_PERM_PREFIX, LEGACY_DSH_CREW_PERM_PREFIX] = LEGACY_CLAUDE_PERM_PREFIXES;
  const preRename = allow.filter((r) => typeof r === 'string' && r.startsWith(PRE_RENAME_PERM_PREFIX));
  if (preRename.length) {
    allow = allow.filter((r) => !preRename.includes(r));
    actions.push(`removed ${preRename.length} pre-rename permission rules`);
  }
  // Legacy `dsh-crew` rules: drop them ONLY when we migrated our own legacy
  // marketplace away, or when no third-party `dsh-crew@dsh-crew` plugin is enabled.
  const thirdPartyLegacyActive = !migratedLegacyDshCrew
    && (Boolean(enabled[LEGACY_PLUGIN_KEY]) || Boolean(markets[LEGACY_MARKETPLACE_NAME]));
  if (!thirdPartyLegacyActive) {
    const legacyDshCrew = allow.filter((r) => typeof r === 'string' && r.startsWith(LEGACY_DSH_CREW_PERM_PREFIX));
    if (legacyDshCrew.length) {
      allow = allow.filter((r) => !(typeof r === 'string' && r.startsWith(LEGACY_DSH_CREW_PERM_PREFIX)));
      actions.push(`removed ${legacyDshCrew.length} legacy dsh-crew permission rules`);
    }
  }
  // v0.3.0 smooth upgrade: the merged dispatch tools no longer exist, so their
  // rules are dead weight — purge them from OUR prefix, the pre-rename prefix,
  // and (ONLY when not owned by a third-party dsh-crew plugin) the legacy prefix (H-16).
  const stalePrefixes = thirdPartyLegacyActive
    ? [CLAUDE_PERM_PREFIX, PRE_RENAME_PERM_PREFIX]
    : [CLAUDE_PERM_PREFIX, ...LEGACY_CLAUDE_PERM_PREFIXES];
  const legacyToolSuffixes = LEGACY_MCP_TOOLS.map((tool) => `__${tool}`);
  const staleDispatchRules = allow.filter((r) => typeof r === 'string'
    && legacyToolSuffixes.some((s) => r.endsWith(s))
    && stalePrefixes.some((p) => r.startsWith(p)));
  if (staleDispatchRules.length) {
    allow = allow.filter((r) => !staleDispatchRules.includes(r));
    actions.push(`removed ${staleDispatchRules.length} stale pre-v0.3.0 dispatch permission rules (${LEGACY_MCP_TOOLS.join(' / ')})`);
  }
  // Same sweep for the AgY-style `mcp(dsh-crew/<tool>)` form, which a user may
  // have copied into Global Permissions by hand.
  const staleAgyRules = allow.filter((r) => typeof r === 'string'
    && LEGACY_MCP_TOOLS.some((tool) => r.trim() === agyMcpPermissionRule(tool)));
  if (staleAgyRules.length) {
    allow = allow.filter((r) => !staleAgyRules.includes(r));
    actions.push(`removed ${staleAgyRules.length} stale pre-v0.3.0 mcp(dsh-crew/...) dispatch rules`);
  }
  for (const tool of MCP_TOOLS) {
    const rule = `mcp__plugin_${PLUGIN_NAME}_${MCP_SERVER_NAME}__${tool}`;
    if (!allow.includes(rule)) allow.push(rule);
  }
  settings.permissions.allow = allow;

  if (statusline && !settings.statusLine) {
    const usableBash = _platform === 'win32' ? _findBash() : '/bin/bash';
    if (_platform === 'win32' && !usableBash) {
      actions.push('statusline: skipped on Windows (no usable POSIX bash found; install Git Bash to enable)');
    } else {
      const scriptPath = join(_root, 'statusline', 'statusline.sh').replace(/\\/g, '/');
      settings.statusLine = { type: 'command', command: `bash ${quotePosixShellPath(scriptPath)}` };
      actions.push('statusline: installed');
    }
  } else if (statusline) {
    actions.push('statusline: skipped (one already configured)');
  }

  writeFileAtomicSync(settingsFile, JSON.stringify(settings, null, 2) + '\n');
  actions.push(`settings: registered ${PLUGIN_KEY} + ${MCP_TOOLS.length} permission rules`);

  // Materialize the install through the claude CLI: registers the marketplace
  // in the plugin cache (settings alone leave a stale/absent cache entry) and
  // pulls the plugin so the next session loads it. Best-effort: settings are
  // already correct, so a missing CLI just means one manual `plugin install`.
  if (shouldSkipClaudeCli(home, { skipCli, _platform })) {
    actions.push('cli: skipped (non-default home; test mode)');
    return { ok: true, actions };
  }
  try {
    try {
      _runCli(['plugin', 'marketplace', 'add', mpDir]);
      actions.push('cli: marketplace registered');
    } catch (err) {
      // Re-adding an existing marketplace is the expected no-op; anything else
      // is a real failure (a missing or invalid manifest, say) and must be said
      // out loud — reporting it as "already registered" hides the cause of the
      // `plugin install` error that follows.
      const msg = String(err?.stdout ?? '') + String(err?.stderr ?? '') + String(err?.message ?? err);
      if (/already/i.test(msg)) actions.push('cli: marketplace add skipped (already registered)');
      else actions.push(`cli: marketplace add failed — ${msg.replace(/\s+/g, ' ').trim().slice(0, 160)}`);
    }
    // `plugin install` on an already-installed plugin is a no-op and leaves a
    // stale snapshot in ~/.claude/plugins/cache — uninstall first so an update
    // always re-copies the current code.
    try { _runCli(['plugin', 'uninstall', PLUGIN_KEY]); } catch {}
    _runCli(['plugin', 'install', PLUGIN_KEY, '--scope', 'user', '-y']);
    actions.push(`cli: plugin snapshot refreshed (${PLUGIN_KEY})`);
  } catch (err) {
    actions.push(`cli: plugin install failed — run manually: claude plugin install ${PLUGIN_KEY} -y (${String(err?.message ?? err).slice(0, 120)})`);
  }
  return { ok: true, actions };
}

/**
 * Wire the DSH worker segment into an existing claude-hud statusline via its
 * --extra-cmd hook (requires CLAUDE_HUD_ALLOW_EXTRA_CMD=1). Idempotent.
 */
/** @param {Record<string, any>} [options] */
export function installHudSegment({
  home = homedir(),
  _findBash = findUsableBash,
  _platform = process.platform,
  _root = ROOT,
} = {}) {
  const settingsFile = join(home, '.claude', 'settings.json');
  const settings = readJsonObjectStrict(settingsFile, null);
  if (!settings) return { ok: false, actions: ['settings.json not found'] };
  const cmd = settings.statusLine?.command;
  if (typeof cmd !== 'string' || !cmd.includes('claude-hud')) {
    return { ok: false, actions: ['statusLine is not claude-hud; use statusline/statusline.sh directly instead'] };
  }
  if (_platform === 'win32' && !_findBash()) {
    return { ok: false, actions: ['statusLine: Windows requires a POSIX bash (e.g. Git Bash) for worker-segment.sh; skipped'] };
  }
  const rawSegment = join(_root, 'statusline', 'worker-segment.sh');
  const segment = rawSegment.replace(/\\/g, '/');
  const quotedSegment = quotePosixShellPath(segment);
  if (cmd.includes(segment) || cmd.includes(rawSegment) || cmd.includes(quotedSegment)) return { ok: true, actions: ['already wired'] };
  if (cmd.includes('worker-segment.sh')) {
    // Wired to a stale copy (e.g. pre-rename path) — repoint the --extra-cmd at the current segment.
    const next = cmd.replace(
      /--extra-cmd "bash (?:'(?:[^']|'\\'')*'|[^"]*?)worker-segment\.sh'?"/,
      () => `--extra-cmd "bash ${quotedSegment}"`,
    );
    if (next === cmd) return { ok: false, actions: ['worker-segment.sh present but path not replaceable; rewire manually'] };
    const bak = backup(settingsFile);
    settings.statusLine.command = next;
    writeFileAtomicSync(settingsFile, JSON.stringify(settings, null, 2) + '\n');
    return { ok: true, actions: [...(bak ? [`backup: ${bak}`] : []), `statusLine: repointed worker-segment.sh to ${segment}`] };
  }
  let next = cmd;
  if (!next.includes('CLAUDE_HUD_ALLOW_EXTRA_CMD')) {
    next = next.replace(/exec\s+/, 'exec env CLAUDE_HUD_ALLOW_EXTRA_CMD=1 ');
    if (!next.includes('CLAUDE_HUD_ALLOW_EXTRA_CMD')) return { ok: false, actions: ['could not find exec in statusLine command; wire manually'] };
  }
  const extra = ` --extra-cmd "bash ${quotedSegment}"`;
  if (next.endsWith("'")) next = next.slice(0, -1) + extra + "'";
  else next += extra;
  const bak = backup(settingsFile);
  settings.statusLine.command = next;
  writeFileAtomicSync(settingsFile, JSON.stringify(settings, null, 2) + '\n');
  return { ok: true, actions: [...(bak ? [`backup: ${bak}`] : []), 'statusLine: claude-hud now runs worker-segment.sh via --extra-cmd'] };
}

/** @param {Record<string, any>} [options] */
export async function uninstallClaudeCode({
  home = homedir(),
  skipCli = false,
  _platform = process.platform,
  _root = ROOT,
  _runCli = defaultRunClaudeCli,
} = {}) {
  // Parse settings.json strictly BEFORE mutating anything (M-27).
  const settingsFile = join(home, '.claude', 'settings.json');
  const settings = readJsonObjectStrict(settingsFile, null);

  const actions = [];
  cleanupLegacyAgents(join(home, '.claude', 'agents'), ['ds-flash.md', 'ds-pro.md'], actions);
  if (!settings) return { ok: true, actions: actions.length ? actions : ['settings.json not found'] };
  backup(settingsFile);
  // A legacy `dsh-crew` plugin is only removed when we find and remove a
  // matching legacy `dsh-crew` marketplace entry pointing at this repo.
  // Third-party plugins (whether pointing elsewhere or lacking a marketplace
  // entry here) are left untouched (H-16).
  let removedOwnLegacyMarketplace = false;
  if (Array.isArray(settings.extraKnownMarketplaces)) {
    removedOwnLegacyMarketplace = settings.extraKnownMarketplaces.some((m) => isOwnLegacyMarketplaceEntry(m, _platform, _root));
    settings.extraKnownMarketplaces = settings.extraKnownMarketplaces.filter((m) => !isDshMarketplaceEntry(m, _platform, _root));
  } else if (isPlainJsonObject(settings.extraKnownMarketplaces)) {
    delete settings.extraKnownMarketplaces[MARKETPLACE_NAME];
    delete settings.extraKnownMarketplaces['dsh-workers'];
    if (Object.prototype.hasOwnProperty.call(settings.extraKnownMarketplaces, LEGACY_MARKETPLACE_NAME)) {
      if (marketplaceEntryPointsToRoot(settings.extraKnownMarketplaces[LEGACY_MARKETPLACE_NAME], _platform, _root)) {
        delete settings.extraKnownMarketplaces[LEGACY_MARKETPLACE_NAME];
        removedOwnLegacyMarketplace = true;
        actions.push(`removed legacy ${LEGACY_MARKETPLACE_NAME} marketplace entry`);
      } else {
        actions.push(`kept foreign ${LEGACY_MARKETPLACE_NAME} marketplace entry (points outside this repo)`);
      }
    }
  }
  const dropLegacyPlugin = removedOwnLegacyMarketplace;
  if (Array.isArray(settings.enabledPlugins)) {
    settings.enabledPlugins = settings.enabledPlugins.filter((p) => p !== PLUGIN_KEY
      && p !== 'dsh-workers@dsh-workers'
      && !(dropLegacyPlugin && p === LEGACY_PLUGIN_KEY));
  } else if (isPlainJsonObject(settings.enabledPlugins)) {
    delete settings.enabledPlugins[PLUGIN_KEY];
    delete settings.enabledPlugins['dsh-workers@dsh-workers'];
    if (dropLegacyPlugin) delete settings.enabledPlugins[LEGACY_PLUGIN_KEY];
  }
  if (isPlainJsonObject(settings.permissions) && Array.isArray(settings.permissions.allow)) {
    settings.permissions.allow = settings.permissions.allow.filter((r) => {
      if (typeof r !== 'string') return true;
      if (r.startsWith(CLAUDE_PERM_PREFIX)) return false;
      if (r.startsWith('mcp__plugin_dsh-workers_')) return false;
      if (dropLegacyPlugin && r.startsWith('mcp__plugin_dsh-crew_')) return false;
      return true;
    });
  }
  // Remove settings.statusLine ONLY when it points to our statusline script (H-16).
  if (isPlainJsonObject(settings.statusLine) && isOurStatuslineCommand(settings.statusLine.command, _root, _platform)) {
    delete settings.statusLine;
    actions.push('statusline: removed dsh-crew-x statusLine entry');
  }
  writeFileAtomicSync(settingsFile, JSON.stringify(settings, null, 2) + '\n');
  actions.push('settings: unregistered from settings.json (backup kept)');

  // Mirror install: the CLI keeps its own plugin state — known_marketplaces
  // and the cache snapshot in ~/.claude/plugins/ — that rewriting settings
  // alone never removes, so `claude plugin list` would still show the plugin
  // as disabled. Best-effort, exactly like install: settings are already
  // clean, so a missing CLI just leaves the two commands below manual.
  if (shouldSkipClaudeCli(home, { skipCli, _platform })) {
    actions.push('cli: skipped (non-default home; test mode)');
    actions.push('unregistered from settings.json (backup kept)');
    return { ok: true, actions };
  }
  const cliErrors = [];
  try {
    for (const args of [['plugin', 'uninstall', PLUGIN_KEY], ['plugin', 'marketplace', 'remove', MARKETPLACE_NAME]]) {
      try { _runCli(args); } catch (err) {
        const msg = String(err?.stdout ?? '') + String(err?.stderr ?? '') + String(err?.message ?? err);
        cliErrors.push(msg.replace(/\s+/g, ' ').trim().slice(0, 160));
      }
    }
  } catch (err) {
    cliErrors.push(String(err?.message ?? err).slice(0, 120));
  }
  if (cliErrors.length) {
    actions.push('cli: cleanup failed — run manually: claude plugin uninstall ' + PLUGIN_KEY + '; claude plugin marketplace remove ' + MARKETPLACE_NAME + ' (' + cliErrors.join(' | ') + ')');
    actions.push('settings.json was cleaned (backup kept) but the Claude Code CLI cleanup failed — run the commands above manually');
    return { ok: true, actions };
  }
  actions.push('cli: uninstalled ' + PLUGIN_KEY + ' and removed marketplace ' + MARKETPLACE_NAME);
  actions.push('uninstalled from Claude Code CLI and unregistered from settings.json (backup kept)');
  return { ok: true, actions };
}
