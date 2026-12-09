// One-click installers: register the Claude Code plugin persistently and
// render Codex / agy / grok agent roles with real paths. Called from the CLI
// entry or the DSH settings page. All edits are backed up and idempotent.

import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync, readdirSync, rmSync, rmdirSync } from 'node:fs';
import { dirname, join, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { findUsableBash } from '../win-spawn.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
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

// Tools that existed before v0.3.0 and no longer do. Their allowlist entries
// must be purged on install/reinstall: a stale rule allows nothing (the tool
// is gone) while still reading as "granted" to a user looking at the config.
const LEGACY_MCP_TOOLS = ['dsh_run_worker', 'dsh_spawn_worker'];

function backup(file) {
  if (existsSync(file)) {
    const bak = `${file}.dsh-crew-backup-${Date.now()}`;
    copyFileSync(file, bak);
    return bak;
  }
  return null;
}

function readJson(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; }
}

function readText(file) {
  try { return readFileSync(file, 'utf8'); } catch { return ''; }
}

/**
 * True only when a marketplace entry points at this repository's ROOT.
 * Used to migrate legacy `dsh-crew` entries safely: a same-named marketplace
 * that points somewhere else is a third-party entry and must be left alone.
 */
function marketplaceEntryPointsToRoot(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const p = entry.path ?? entry.source?.path;
  return typeof p === 'string' && resolve(p) === ROOT;
}

/**
 * Remove the [header] section (plus any trailing blank lines) from TOML text.
 * Leaves every other section byte-for-byte intact. Returns input unchanged
 * when the section is absent.
 */
function removeTomlSection(toml, header) {
  const lines = toml.split('\n');
  const start = lines.findIndex((l) => l.trim() === '[' + header + ']');
  if (start === -1) return toml;
  let end = start + 1;
  while (end < lines.length && !/^\s*\[/.test(lines[end])) end++;
  while (end < lines.length && lines[end].trim() === '') end++;
  lines.splice(start, end - start);
  return lines.join('\n');
}

/**
 * Quote a string as a TOML basic string. A raw Windows path between double
 * quotes is not valid TOML: `\U` and `\n` in `C:\Users\...\node_modules`
 * are escape sequences, so the config fails to parse (#12). JSON's escapes
 * are a subset of TOML's, and unlike a '...' literal this survives a quote
 * in the path (a user named O'Brien).
 */
export function tomlString(s) {
  // DEL is the one control character JSON leaves raw and TOML rejects.
  return JSON.stringify(String(s)).replace(/\x7f/g, '\\u007f');
}

// One-time migration from the pre-rename config dir (dsh-workers → dsh-crew).
try {
  const oldDir = join(homedir(), '.config', 'dsh-workers');
  const newDir = join(homedir(), '.config', 'dsh-crew');
  if (existsSync(oldDir) && !existsSync(newDir)) {
    const { renameSync } = await import('node:fs');
    renameSync(oldDir, newDir);
  }
} catch {}

const GLOBAL_CONFIG_FILE = join(CONFIG_DIR_HOME(), 'config.json');
function CONFIG_DIR_HOME() { return join(homedir(), '.config', 'dsh-crew'); }

export const GLOBAL_CONFIG_DEFAULTS = {
  default_tier: 'flash',
  default_effort: 'max',
  mode: 'auto',
  default_timeout_seconds: 1800,
  hub_url: 'http://127.0.0.1:3080',
  // auto = orchestrator picks the tier; flash-only / pro-only clamp every
  // dispatch to one tier at the tool layer regardless of what was requested.
  tier_policy: 'auto',
  // When a blocking flash run fails, retry the same task once on pro.
  escalate_on_failure: false,
  // Multimodal bridge: which subscription CLI lends the text-only DS model
  // eyes (describe_image) and a brush (generate_image).
  vision_provider: 'claude-code', // claude-code | codex | grok | agy | <custom id> | off
  vision_model: 'haiku', // model passed to the vision CLI; free-form
  imagegen_provider: 'codex', // codex | agy | grok | <custom id> | off
  // User-defined providers, each either an OpenAI-compatible HTTP endpoint or a
  // local command. Entry shape:
  //   { id, name, type: 'api' | 'cli', models: [],
  //     api: base_url, api_key, imagegen_model
  //     cli: vision_command, imagegen_command }
  // CLI commands run via bash with shell-quoted placeholders: vision
  // {image} {question} {model} (stdout is the answer), imagegen
  // {prompt} {output} {size} (must write the file to {output}).
  custom_providers: [],
  // User-added model ids per provider, merged into the panel's model list.
  extra_models: {},
  // Which LLM route each worker tier dispatches to. A provider id names a
  // route the HOST already has configured (ctx.llm.listProviders()) — this
  // plugin deliberately does NOT define providers of its own, so a local
  // model (Ollama and friends) is configured once, in DSH, and merely named
  // here. Empty string = the built-in DeepSeek default for that tier.
  flash_provider: '',
  flash_model: '',
  pro_provider: '',
  pro_model: '',
  // Hub-mode agent preset per tier: 'default' follows the DSH roster default.
  preset_flash: 'default',
  preset_pro: 'default',
  // Directory for offloaded large/failed worker reports ('' = <cwd>/.dsh-reports).
  report_dir: '',
  // Opt-in persistent DSH sessions (hub mode + Antigravity only). Off by
  // default: a call passing persistent/session_id errors with
  // PERSISTENT_SESSIONS_DISABLED until this is turned on.
  persistent_sessions: false,
  // Hub reaper for idle persistent sessions, tunable from the settings panel.
  persistent_session_idle_timeout_enabled: true,
  persistent_session_idle_timeout_minutes: 30,
  // Seconds without a session/event before a stalled worker is aborted
  // (0 disables the stall watchdog).
  stall_timeout_sec: 180,
  // What to do when DSH emits approval/asked: 'abort' fails fast with
  // stopReason="approval_required", 'wait' keeps waiting.
  on_approval: 'abort',        // 'abort' | 'wait'
  // Hard execution budgets: null = unlimited.
  max_steps: null,             // positive int | null (unlimited)
  max_output_tokens: null,     // positive int | null (unlimited)
  // Inline result size threshold: >0 = char threshold, 0 = always offload
  // with a heading index, -1 = never offload.
  inline_max_chars: 20000,     // >0 threshold | 0 force offload | -1 force inline
  // Hub discovery / managed-launcher defaults (v0.4.0 Batch 1). These only
  // describe where a caller should look for a hub; nothing here starts one.
  //   hub_target: 'auto' follows the DSH Desktop discovery record first and
  //   falls back to a managed web hub, 'desktop' pins the Desktop record, and
  //   'web' always uses the managed web hub.
  hub_target: 'auto',          // 'auto' | 'desktop' | 'web'
  // Whether a plugin caller may cold-start a managed web hub on its own.
  hub_auto_start: true,
  // Seconds an idle managed hub waits before shutting itself down.
  hub_idle_shutdown_sec: 300,
  // DSH profile a managed hub boots with (`dsh --profile <hub_profile> web`).
  hub_profile: 'web',
  // Seconds a managed-hub boot may take before it is reported as timed out.
  hub_boot_timeout_sec: 25,
};

export function readGlobalConfig() {
  return { ...GLOBAL_CONFIG_DEFAULTS, ...readJson(GLOBAL_CONFIG_FILE, {}) };
}

export function writeGlobalConfig(patch) {
  mkdirSync(CONFIG_DIR_HOME(), { recursive: true });
  const next = { ...readGlobalConfig() };
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (v !== undefined && k in GLOBAL_CONFIG_DEFAULTS) next[k] = v;
  }
  writeFileSync(GLOBAL_CONFIG_FILE, JSON.stringify(next, null, 2) + '\n');
  return next;
}

/** What is currently installed where — drives the settings-page buttons. */
export function installStatus({ home = homedir() } = {}) {
  const settings = readJson(join(home, '.claude', 'settings.json'), {});
  const enabled = settings.enabledPlugins;
  const claudeInstalled = !!(enabled && !Array.isArray(enabled) && enabled[PLUGIN_KEY]);
  const hudWired = typeof settings.statusLine?.command === 'string'
    && settings.statusLine.command.includes('worker-segment.sh');
  const codexInstalled = existsSync(join(home, '.codex', 'agents', 'ds-flash.toml'));
  const agyMcp = readJson(join(home, '.gemini', 'config', 'mcp_config.json'), {});
  const agyInstalled = !!(agyMcp.mcpServers && agyMcp.mcpServers['dsh-crew'])
    || existsSync(join(home, '.gemini', 'config', 'agents', 'ds-flash.md'));
  const agySettings = readJson(join(home, '.gemini', 'antigravity-cli', 'settings.json'), {});
  const agyAllow = Array.isArray(agySettings.permissions?.allow) ? agySettings.permissions.allow : [];
  const agySafeAllowed = AGY_SAFE_PERMISSION_RULES.every((r) => agyAllow.includes(r));
  const agyDispatchAllowed = AGY_DISPATCH_PERMISSION_RULES.every((r) => agyAllow.includes(r));
  const agyDshRules = agyAllow.filter(isDshCrewAgyPermissionRule);
  // A pre-v0.3.0 install left rules for tools that no longer exist. Report them
  // so the panel can offer the migration instead of silently showing "custom".
  const agyLegacyRules = agyAllow.filter(isLegacyDshCrewAgyPermissionRule);
  const agyPermMode = agySafeAllowed && agyDispatchAllowed ? 'all'
    : agySafeAllowed ? 'safe'
    : agyDispatchAllowed ? 'dispatch'
    : agyDshRules.length > 0 ? 'custom'
    : 'none';
  const grokTxt = readText(join(home, '.grok', 'config.toml'));
  const grokInstalled = grokTxt.includes('[mcp_servers.dsh-crew]')
    || existsSync(join(home, '.grok', 'agents', 'ds-flash.md'));
  return {
    claude: { installed: claudeInstalled, hud: hudWired },
    codex: { installed: codexInstalled },
    agy: {
      installed: agyInstalled,
      permissions: {
        mode: agyPermMode,
        allowSafe: agySafeAllowed,
        allowDispatch: agyDispatchAllowed,
        rules: agyDshRules,
        legacyRules: agyLegacyRules,
        migrationPending: agyLegacyRules.length > 0,
      },
    },
    grok: { installed: grokInstalled },
  };
}

export function uninstallCodex({ home = homedir() } = {}) {
  const actions = [];
  for (const f of ['ds-flash.toml', 'ds-pro.toml']) {
    const p = join(home, '.codex', 'agents', f);
    if (existsSync(p)) { backup(p); rmSync(p); actions.push(`removed: ${p} (backup kept)`); }
  }
  for (const f of ['dsh-config.md', 'dsh-status.md', 'dsh-playbook.md']) {
    const p = join(home, '.codex', 'prompts', f);
    if (existsSync(p)) { rmSync(p); actions.push(`removed: ${p}`); }
  }
  return { ok: true, actions: actions.length ? actions : ['nothing to remove'] };
}

export async function installClaudeCode({ home = homedir(), statusline = false, _findBash = findUsableBash, _platform = process.platform } = {}) {
  const actions = [];

  // The repo is its own marketplace: .claude-plugin/marketplace.json lists the
  // plugin with source './'. Pointing at the parent directory instead would
  // need a manifest written into whatever directory the user cloned into.
  const mpDir = ROOT;
  actions.push(`marketplace: ${mpDir} (self-marketplace, source ./)`);

  // 2. settings.json: marketplace + enabledPlugins + permissions allowlist.
  const settingsFile = join(home, '.claude', 'settings.json');
  mkdirSync(dirname(settingsFile), { recursive: true });
  const bak = backup(settingsFile);
  if (bak) actions.push(`backup: ${bak}`);
  const settings = readJson(settingsFile, {});

  // Both fields are records (see json.schemastore.org/claude-code-settings.json).
  // Older versions of this installer wrote arrays, which Claude Code ignores
  // with a warning — migrate those in place.
  const markets = (settings.extraKnownMarketplaces && !Array.isArray(settings.extraKnownMarketplaces)
    && typeof settings.extraKnownMarketplaces === 'object') ? settings.extraKnownMarketplaces : {};
  if (Array.isArray(settings.extraKnownMarketplaces)) actions.push('migrated legacy extraKnownMarketplaces array');
  markets[MARKETPLACE_NAME] = { source: { source: 'directory', path: mpDir } };
  if (markets['dsh-workers']) {
    delete markets['dsh-workers'];
    actions.push('removed pre-rename dsh-workers marketplace entry');
  }
  // Legacy `dsh-crew` marketplace: migrate only when it points at this repo.
  // A same-named marketplace registered from another path is someone else's
  // and must survive untouched.
  let migratedLegacyDshCrew = false;
  if (markets[LEGACY_MARKETPLACE_NAME] && marketplaceEntryPointsToRoot(markets[LEGACY_MARKETPLACE_NAME])) {
    delete markets[LEGACY_MARKETPLACE_NAME];
    migratedLegacyDshCrew = true;
    actions.push(`migrated legacy ${LEGACY_MARKETPLACE_NAME} marketplace entry to ${MARKETPLACE_NAME}`);
  }
  settings.extraKnownMarketplaces = markets;

  const enabled = (settings.enabledPlugins && !Array.isArray(settings.enabledPlugins)
    && typeof settings.enabledPlugins === 'object') ? settings.enabledPlugins : {};
  if (Array.isArray(settings.enabledPlugins)) {
    for (const key of settings.enabledPlugins) if (typeof key === 'string') enabled[key] = true;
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

  settings.permissions = settings.permissions ?? {};
  let allow = Array.isArray(settings.permissions.allow) ? settings.permissions.allow : [];
  const [PRE_RENAME_PERM_PREFIX, LEGACY_DSH_CREW_PERM_PREFIX] = LEGACY_CLAUDE_PERM_PREFIXES;
  const preRename = allow.filter((r) => typeof r === 'string' && r.startsWith(PRE_RENAME_PERM_PREFIX));
  if (preRename.length) {
    allow = allow.filter((r) => !preRename.includes(r));
    actions.push(`removed ${preRename.length} pre-rename permission rules`);
  }
  // Legacy `dsh-crew` rules: drop them once the legacy plugin is gone (either
  // just migrated away from, or already absent). Rules belonging to a
  // third-party `dsh-crew` marketplace that is still enabled are kept.
  if (migratedLegacyDshCrew || !enabled[LEGACY_PLUGIN_KEY]) {
    const legacyDshCrew = allow.filter((r) => typeof r === 'string' && r.startsWith(LEGACY_DSH_CREW_PERM_PREFIX));
    if (legacyDshCrew.length) {
      allow = allow.filter((r) => !(typeof r === 'string' && r.startsWith(LEGACY_DSH_CREW_PERM_PREFIX)));
      actions.push(`removed ${legacyDshCrew.length} legacy dsh-crew permission rules`);
    }
  }
  // v0.3.0 smooth upgrade: the merged dispatch tools no longer exist, so their
  // rules are dead weight — purge them from OUR prefix and from either legacy
  // prefix (a foreign marketplace's rules for its own tools are untouched,
  // because the tool name has to match).
  const legacyToolSuffixes = LEGACY_MCP_TOOLS.map((tool) => `__${tool}`);
  const staleDispatchRules = allow.filter((r) => typeof r === 'string'
    && legacyToolSuffixes.some((s) => r.endsWith(s))
    && (r.startsWith(CLAUDE_PERM_PREFIX) || LEGACY_CLAUDE_PERM_PREFIXES.some((p) => r.startsWith(p))));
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
      const scriptPath = join(ROOT, 'statusline', 'statusline.sh').replace(/\\/g, '/');
      settings.statusLine = { type: 'command', command: `bash ${scriptPath}` };
      actions.push('statusline: installed');
    }
  } else if (statusline) {
    actions.push('statusline: skipped (one already configured)');
  }

  writeFileSync(settingsFile, JSON.stringify(settings, null, 2) + '\n');
  actions.push(`settings: registered ${PLUGIN_KEY} + ${MCP_TOOLS.length} permission rules`);

  // Materialize the install through the claude CLI: registers the marketplace
  // in the plugin cache (settings alone leave a stale/absent cache entry) and
  // pulls the plugin so the next session loads it. Best-effort: settings are
  // already correct, so a missing CLI just means one manual `plugin install`.
  if (home !== homedir()) {
    actions.push('cli: skipped (non-default home; test mode)');
    return { ok: true, actions };
  }
  try {
    const { execSync } = await import('node:child_process');
    const run = (cmd) => execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, windowsHide: true });
    try { run(`claude plugin marketplace add ${JSON.stringify(mpDir)}`); actions.push('cli: marketplace registered'); }
    catch (err) {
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
    try { run(`claude plugin uninstall ${PLUGIN_KEY}`); } catch {}
    run(`claude plugin install ${PLUGIN_KEY} --scope user -y`);
    actions.push(`cli: plugin snapshot refreshed (${PLUGIN_KEY})`);
  } catch (err) {
    actions.push(`cli: plugin install failed — run manually: claude plugin install ${PLUGIN_KEY} -y (${String(err?.message ?? err).slice(0, 120)})`);
  }
  return { ok: true, actions };
}

export function installCodex({ home = homedir(), scope } = {}) {
  const actions = [];
  const agentsDir = scope === 'project' ? join(process.cwd(), '.codex', 'agents') : join(home, '.codex', 'agents');
  mkdirSync(agentsDir, { recursive: true });
  const srcDir = join(ROOT, 'codex', 'agents');
  for (const f of readdirSync(srcDir).filter((f) => f.endsWith('.toml'))) {
    const dest = join(agentsDir, f);
    const bak = backup(dest);
    if (bak) actions.push(`backup: ${bak}`);
    const template = readFileSync(join(srcDir, f), 'utf8');
    const argsPattern = /args\s*=\s*\[[^\n]*server\.mjs"\]/;
    if (!argsPattern.test(template)) {
      throw new Error(`Codex agent template ${f} is missing a replaceable server.mjs args entry`);
    }
    const rendered = template.replace(argsPattern, () => `args = [${tomlString(join(ROOT, 'src', 'server.mjs'))}]`);
    writeFileSync(dest, rendered);
    actions.push(`role: ${dest}`);
  }
  const promptsDir = scope === 'project' ? join(process.cwd(), '.codex', 'prompts') : join(home, '.codex', 'prompts');
  mkdirSync(promptsDir, { recursive: true });
  const promptsSrc = join(ROOT, 'codex', 'prompts');
  for (const f of readdirSync(promptsSrc).filter((f) => f.endsWith('.md'))) {
    writeFileSync(join(promptsDir, f), readFileSync(join(promptsSrc, f), 'utf8'));
    actions.push(`prompt: ${join(promptsDir, f)}`);
  }
  return { ok: true, actions };
}

// ---------- agy (Antigravity CLI) ----------
export const AGY_MCP_TIMEOUT_SECONDS = 7200;
// Global MCP config: ~/.gemini/config/mcp_config.json
//   { "mcpServers": { "<name>": { "command", "args", "disabled", "env"? } } }
// Global agents: ~/.gemini/config/agents/<name>.md (frontmatter: name,
//   description required; model, subagent, tools, ... optional).
// Global skills: ~/.gemini/config/skills/<name>/SKILL.md.
// CLI permissions: ~/.gemini/antigravity-cli/settings.json
//   { "permissions": { "allow": ["mcp(dsh-crew/<tool_name>)"] } }
// After a server runs once, agy keeps tool-schema caches under
// ~/.gemini/{antigravity,antigravity-cli,antigravity-ide}/mcp/<name>/ —
// uninstall removes those too.

export const AGY_SAFE_MCP_TOOLS = Object.freeze([
  'dsh_worker_status',
  'dsh_worker_result',
  'dsh_worker_config',
  'dsh_worker_probe',
]);

export const AGY_DISPATCH_MCP_TOOLS = Object.freeze([
  'dsh_swarm_worker',
  'dsh_worker_cancel',
  'dsh_session_close',
]);

export const AGY_ALL_MCP_TOOLS = Object.freeze([
  ...AGY_SAFE_MCP_TOOLS,
  ...AGY_DISPATCH_MCP_TOOLS,
]);

export function agyMcpPermissionRule(toolName) {
  return `mcp(dsh-crew/${toolName})`;
}

export const AGY_SAFE_PERMISSION_RULES = Object.freeze(AGY_SAFE_MCP_TOOLS.map(agyMcpPermissionRule));
export const AGY_DISPATCH_PERMISSION_RULES = Object.freeze(AGY_DISPATCH_MCP_TOOLS.map(agyMcpPermissionRule));
export const AGY_ALL_PERMISSION_RULES = Object.freeze(AGY_ALL_MCP_TOOLS.map(agyMcpPermissionRule));

export function isDshCrewAgyPermissionRule(rule) {
  if (typeof rule !== 'string') return false;
  const trimmed = rule.trim();
  return trimmed.startsWith('mcp(dsh-crew/') && trimmed.endsWith(')');
}

/**
 * A `mcp(dsh-crew/<tool>)` rule naming a tool this version no longer exposes.
 *
 * Only the two merged dispatch tools qualify: everything else named after this
 * server stays a legitimate (if unmatched) grant. These are the rules a
 * pre-v0.3.0 install wrote, so they must be swept on reinstall instead of
 * accumulating next to the new `dsh_swarm_worker` entry.
 */
export function isLegacyDshCrewAgyPermissionRule(rule) {
  if (!isDshCrewAgyPermissionRule(rule)) return false;
  const tool = rule.trim().slice('mcp(dsh-crew/'.length, -1).trim();
  return LEGACY_MCP_TOOLS.includes(tool);
}

/**
 * Resolve tiered Antigravity MCP permission selection.
 * Default when omitted: 'safe' (allow the 4 low-risk query/config tools while
 * keeping run/spawn/cancel on Ask unless explicitly opted in).
 */
export function resolveAgyPermissionSelection(opts = {}) {
  const {
    agyPermissions,
    permissions,
    allowSafePermissions,
    allowDispatchPermissions,
  } = opts ?? {};

  let allowSafe;
  let allowDispatch;

  if (allowSafePermissions !== undefined || allowDispatchPermissions !== undefined) {
    allowSafe = allowSafePermissions === undefined ? false : Boolean(allowSafePermissions);
    allowDispatch = allowDispatchPermissions === undefined ? false : Boolean(allowDispatchPermissions);
  } else {
    const raw = agyPermissions !== undefined ? agyPermissions : permissions;
    if (raw === undefined || raw === true || raw === 'safe') {
      allowSafe = true;
      allowDispatch = false;
    } else if (raw === false || raw === 'none') {
      allowSafe = false;
      allowDispatch = false;
    } else if (raw === 'all') {
      allowSafe = true;
      allowDispatch = true;
    } else if (raw === 'dispatch') {
      allowSafe = false;
      allowDispatch = true;
    } else {
      throw new Error(`unknown agy permissions preset ${JSON.stringify(raw)} (expected 'none' | false | 'safe' | 'all' | 'dispatch')`);
    }
  }

  const rules = [
    ...(allowSafe ? AGY_SAFE_PERMISSION_RULES : []),
    ...(allowDispatch ? AGY_DISPATCH_PERMISSION_RULES : []),
  ];
  const mode = allowSafe && allowDispatch
    ? 'all'
    : allowSafe
      ? 'safe'
      : allowDispatch
        ? 'dispatch'
        : 'none';

  return { mode, allowSafe, allowDispatch, rules };
}

export function describeAgyPermissions(opts = {}) {
  const sel = resolveAgyPermissionSelection(opts);
  const safeText = AGY_SAFE_PERMISSION_RULES.join('\n');
  const dispatchText = AGY_DISPATCH_PERMISSION_RULES.join('\n');
  const allText = AGY_ALL_PERMISSION_RULES.join('\n');
  const text = sel.rules.join('\n');
  return {
    ...sel,
    text,
    safeRules: [...AGY_SAFE_PERMISSION_RULES],
    dispatchRules: [...AGY_DISPATCH_PERMISSION_RULES],
    allRules: [...AGY_ALL_PERMISSION_RULES],
    safeText,
    dispatchText,
    allText,
  };
}

export function formatAgyDesktopPermissionsText(opts = {}) {
  return describeAgyPermissions(opts).text;
}

export function installAgy(opts = {}) {
  const { home = homedir() } = opts ?? {};
  const permInfo = describeAgyPermissions(opts);
  const actions = [];
  const serverPath = join(ROOT, 'lib', 'server.mjs');
  if (!existsSync(serverPath)) {
    actions.push(`warning: ${serverPath} missing — run pnpm build:mcp so the registered server can start`);
  }

  // 1. MCP server entry (idempotent; existing entry is replaced).
  const mcpFile = join(home, '.gemini', 'config', 'mcp_config.json');
  mkdirSync(dirname(mcpFile), { recursive: true });
  const bak = backup(mcpFile);
  if (bak) actions.push(`backup: ${bak}`);
  const cfg = readJson(mcpFile, {});
  cfg.mcpServers = cfg.mcpServers ?? {};
  const requestedTimeout = opts?.timeoutSeconds;
  const existingTimeout = cfg.mcpServers['dsh-crew']?.timeoutSeconds;
  const validTimeout = (value) => Number.isInteger(value) && value !== 0;
  const timeoutSeconds = validTimeout(requestedTimeout)
    ? requestedTimeout
    : validTimeout(existingTimeout)
      ? existingTimeout
      : AGY_MCP_TIMEOUT_SECONDS;
  cfg.mcpServers['dsh-crew'] = { command: 'node', args: [serverPath], disabled: false, timeoutSeconds };
  writeFileSync(mcpFile, JSON.stringify(cfg, null, 2) + '\n');
  actions.push(`mcp: registered dsh-crew (node ${serverPath}) in ${mcpFile}`);

  // 2. Agent definitions (no path rendering needed — agy reads the global MCP
  //    config itself, so the roles never embed a server path).
  const agentsDir = join(home, '.gemini', 'config', 'agents');
  mkdirSync(agentsDir, { recursive: true });
  for (const f of ['ds-flash.md', 'ds-pro.md']) {
    const dest = join(agentsDir, f);
    const b = backup(dest);
    if (b) actions.push(`backup: ${b}`);
    writeFileSync(dest, readFileSync(join(ROOT, 'agy', 'agents', f), 'utf8'));
    actions.push(`agent: ${dest}`);
  }

  // 3. Skills (agy's command/prompt packaging — /skills in the CLI).
  for (const s of ['dsh-config', 'dsh-status', 'dsh-playbook']) {
    const dest = join(home, '.gemini', 'config', 'skills', s, 'SKILL.md');
    mkdirSync(dirname(dest), { recursive: true });
    const b = backup(dest);
    if (b) actions.push(`backup: ${b}`);
    let skill = readFileSync(join(ROOT, 'agy', 'skills', s, 'SKILL.md'), 'utf8');
    if (s === 'dsh-playbook') {
      const watchPath = join(ROOT, 'scripts', 'dsh-watch.mjs');
      const renderedWatchPath = watchPath.includes(' ') ? `"${watchPath}"` : watchPath;
      skill = skill.replaceAll('<repo>/scripts/dsh-watch.mjs', () => renderedWatchPath);
    }
    writeFileSync(dest, skill);
    actions.push(`skill: ${dest}`);
  }

  // 4. Antigravity CLI permissions allowlist (~/.gemini/antigravity-cli/settings.json).
  const agySettingsFile = join(home, '.gemini', 'antigravity-cli', 'settings.json');
  const agySettingsExisted = existsSync(agySettingsFile);
  const rawAgySettings = agySettingsExisted ? readJson(agySettingsFile, null) : {};
  const existingAllow = Array.isArray(rawAgySettings?.permissions?.allow) ? rawAgySettings.permissions.allow : [];
  const hadDshCrewRules = existingAllow.some(isDshCrewAgyPermissionRule);
  // v0.3.0 smooth upgrade: report how many dead pre-merge rules are being swept
  // so the user (and the panel's action log) can see the migration happened.
  const staleAgyRules = existingAllow.filter(isLegacyDshCrewAgyPermissionRule);
  const staleNote = staleAgyRules.length
    ? `; migrated ${staleAgyRules.length} pre-v0.3.0 rule(s): ${staleAgyRules.map((r) => String(r).trim()).join(', ')}`
    : '';

  if (permInfo.rules.length === 0) {
    if (agySettingsExisted && rawAgySettings && hadDshCrewRules) {
      const b = backup(agySettingsFile);
      if (b) actions.push(`backup: ${b}`);
      const kept = existingAllow.filter((r) => !isDshCrewAgyPermissionRule(r));
      rawAgySettings.permissions = { ...rawAgySettings.permissions, allow: kept };
      writeFileSync(agySettingsFile, JSON.stringify(rawAgySettings, null, 2) + '\n');
      actions.push(`permissions: removed dsh-crew rules from ${agySettingsFile}${staleNote}`);
    } else {
      actions.push(`permissions: skipped (${permInfo.mode}; ${agySettingsFile} unchanged)`);
    }
  } else {
    mkdirSync(dirname(agySettingsFile), { recursive: true });
    const b = backup(agySettingsFile);
    if (b) actions.push(`backup: ${b}`);
    const nextSettings = (rawAgySettings && typeof rawAgySettings === 'object' && !Array.isArray(rawAgySettings))
      ? rawAgySettings
      : {};
    const nextPerms = (nextSettings.permissions && typeof nextSettings.permissions === 'object' && !Array.isArray(nextSettings.permissions))
      ? { ...nextSettings.permissions }
      : {};
    const preserved = Array.isArray(nextPerms.allow)
      ? nextPerms.allow.filter((r) => !isDshCrewAgyPermissionRule(r))
      : [];
    nextPerms.allow = [...preserved, ...permInfo.rules];
    nextSettings.permissions = nextPerms;
    writeFileSync(agySettingsFile, JSON.stringify(nextSettings, null, 2) + '\n');
    actions.push(`permissions: ${permInfo.mode} (${permInfo.rules.length} dsh-crew rules) in ${agySettingsFile}${staleNote}`);
  }

  return {
    ok: true,
    actions,
    permissions: permInfo,
    desktopPermissionsText: permInfo.text,
  };
}

export function uninstallAgy({ home = homedir() } = {}) {
  const actions = [];

  const mcpFile = join(home, '.gemini', 'config', 'mcp_config.json');
  const cfg = readJson(mcpFile, null);
  if (cfg && cfg.mcpServers && cfg.mcpServers['dsh-crew']) {
    backup(mcpFile);
    delete cfg.mcpServers['dsh-crew'];
    writeFileSync(mcpFile, JSON.stringify(cfg, null, 2) + '\n');
    actions.push(`mcp: removed dsh-crew from ${mcpFile} (backup kept)`);
  }

  const agySettingsFile = join(home, '.gemini', 'antigravity-cli', 'settings.json');
  const agySettings = readJson(agySettingsFile, null);
  if (agySettings && Array.isArray(agySettings.permissions?.allow)) {
    const filtered = agySettings.permissions.allow.filter((r) => !isDshCrewAgyPermissionRule(r));
    if (filtered.length !== agySettings.permissions.allow.length) {
      backup(agySettingsFile);
      agySettings.permissions.allow = filtered;
      writeFileSync(agySettingsFile, JSON.stringify(agySettings, null, 2) + '\n');
      actions.push(`permissions: removed dsh-crew rules from ${agySettingsFile} (backup kept)`);
    }
  }

  for (const f of ['ds-flash.md', 'ds-pro.md']) {
    const p = join(home, '.gemini', 'config', 'agents', f);
    if (existsSync(p)) {
      backup(p);
      rmSync(p);
      actions.push(`removed: ${p} (backup kept)`);
    }
  }

  for (const s of ['dsh-config', 'dsh-status', 'dsh-playbook']) {
    const dir = join(home, '.gemini', 'config', 'skills', s);
    const sk = join(dir, 'SKILL.md');
    if (existsSync(sk)) {
      rmSync(sk);
      try { rmdirSync(dir); } catch {}
      actions.push(`removed skill: ${dir}`);
    }
  }

  // Tool-schema caches (regenerable — agy re-creates them on next server use).
  for (const flavour of ['antigravity', 'antigravity-cli', 'antigravity-ide']) {
    const p = join(home, '.gemini', flavour, 'mcp', 'dsh-crew');
    if (existsSync(p)) {
      rmSync(p, { recursive: true, force: true });
      actions.push(`removed mcp cache: ${p}`);
    }
  }

  return { ok: true, actions: actions.length ? actions : ['nothing to remove'] };
}

// ---------- grok (Grok Build CLI) ----------
// User MCP config: ~/.grok/config.toml
//   [mcp_servers.<name>]
//   command = "..."   args = [...]   enabled = true
// User agents: ~/.grok/agents/<name>.md (frontmatter: name, description,
//   prompt_mode, model, permission_mode, tools, mcpInheritance, ...).
// User slash commands: ~/.grok/commands/<name>.md (flat files, CC legacy
//   layout — filename stem becomes the command, $ARGUMENTS is substituted).

export function installGrok({ home = homedir() } = {}) {
  const actions = [];
  const serverPath = join(ROOT, 'lib', 'server.mjs');
  if (!existsSync(serverPath)) {
    actions.push(`warning: ${serverPath} missing — run pnpm build:mcp so the registered server can start`);
  }

  // 1. MCP server section in ~/.grok/config.toml (idempotent: replace the
  //    existing [mcp_servers.dsh-crew] block if present, keep the rest).
  const cfgFile = join(home, '.grok', 'config.toml');
  mkdirSync(dirname(cfgFile), { recursive: true });
  const bak = backup(cfgFile);
  if (bak) actions.push(`backup: ${bak}`);
  let toml = readText(cfgFile);
  toml = removeTomlSection(toml, 'mcp_servers.dsh-crew').replace(/\n+$/, '');
  toml += `\n\n[mcp_servers.dsh-crew]\ncommand = "node"\nargs = [${tomlString(serverPath)}]\nenabled = true\n`;
  writeFileSync(cfgFile, toml);
  actions.push(`mcp: registered dsh-crew (node ${serverPath}) in ${cfgFile}`);

  // 2. Agent definitions.
  const agentsDir = join(home, '.grok', 'agents');
  mkdirSync(agentsDir, { recursive: true });
  for (const f of ['ds-flash.md', 'ds-pro.md']) {
    const dest = join(agentsDir, f);
    const b = backup(dest);
    if (b) actions.push(`backup: ${b}`);
    writeFileSync(dest, readFileSync(join(ROOT, 'grok', 'agents', f), 'utf8'));
    actions.push(`agent: ${dest}`);
  }

  // 3. Slash commands (/dsh-config, /dsh-status, /dsh-playbook).
  const commandsDir = join(home, '.grok', 'commands');
  mkdirSync(commandsDir, { recursive: true });
  for (const f of ['dsh-config.md', 'dsh-status.md', 'dsh-playbook.md']) {
    const dest = join(commandsDir, f);
    const b = backup(dest);
    if (b) actions.push(`backup: ${b}`);
    writeFileSync(dest, readFileSync(join(ROOT, 'grok', 'commands', f), 'utf8'));
    actions.push(`command: ${dest}`);
  }
  return { ok: true, actions };
}

export function uninstallGrok({ home = homedir() } = {}) {
  const actions = [];

  const cfgFile = join(home, '.grok', 'config.toml');
  if (existsSync(cfgFile)) {
    const before = readText(cfgFile);
    let after = removeTomlSection(before, 'mcp_servers.dsh-crew');
    // Drop dsh-crew from any disabled_mcp_servers list grok may have written.
    after = after.split('\n').map((l) => (l.includes('disabled_mcp_servers') && l.includes('dsh-crew')
      ? l.replace(/"dsh-crew"\s*,?\s*/g, '').replace(/,\s*\]/g, ']')
      : l)).join('\n');
    if (after !== before) {
      backup(cfgFile);
      writeFileSync(cfgFile, after.replace(/\n{3,}$/, '\n'));
      actions.push(`mcp: removed dsh-crew from ${cfgFile} (backup kept)`);
    }
  }

  for (const f of ['ds-flash.md', 'ds-pro.md']) {
    const p = join(home, '.grok', 'agents', f);
    if (existsSync(p)) {
      backup(p);
      rmSync(p);
      actions.push(`removed: ${p} (backup kept)`);
    }
  }

  for (const f of ['dsh-config.md', 'dsh-status.md', 'dsh-playbook.md']) {
    const p = join(home, '.grok', 'commands', f);
    if (existsSync(p)) {
      rmSync(p);
      actions.push(`removed: ${p}`);
    }
  }

  return { ok: true, actions: actions.length ? actions : ['nothing to remove'] };
}

/**
 * Wire the DSH worker segment into an existing claude-hud statusline via its
 * --extra-cmd hook (requires CLAUDE_HUD_ALLOW_EXTRA_CMD=1). Idempotent.
 */
export function installHudSegment({ home = homedir(), _findBash = findUsableBash, _platform = process.platform } = {}) {
  const settingsFile = join(home, '.claude', 'settings.json');
  const settings = readJson(settingsFile, null);
  if (!settings) return { ok: false, actions: ['settings.json not found'] };
  const cmd = settings.statusLine?.command;
  if (typeof cmd !== 'string' || !cmd.includes('claude-hud')) {
    return { ok: false, actions: ['statusLine is not claude-hud; use statusline/statusline.sh directly instead'] };
  }
  if (_platform === 'win32' && !_findBash()) {
    return { ok: false, actions: ['statusLine: Windows requires a POSIX bash (e.g. Git Bash) for worker-segment.sh; skipped'] };
  }
  const rawSegment = join(ROOT, 'statusline', 'worker-segment.sh');
  const segment = rawSegment.replace(/\\/g, '/');
  if (cmd.includes(segment) || cmd.includes(rawSegment)) return { ok: true, actions: ['already wired'] };
  if (cmd.includes('worker-segment.sh')) {
    // Wired to a stale copy (e.g. pre-rename path) — repoint the --extra-cmd at the current segment.
    const next = cmd.replace(/--extra-cmd "bash [^"]*worker-segment\.sh"/, `--extra-cmd "bash ${segment}"`);
    if (next === cmd) return { ok: false, actions: ['worker-segment.sh present but path not replaceable; rewire manually'] };
    const bak = backup(settingsFile);
    settings.statusLine.command = next;
    writeFileSync(settingsFile, JSON.stringify(settings, null, 2) + '\n');
    return { ok: true, actions: [...(bak ? [`backup: ${bak}`] : []), `statusLine: repointed worker-segment.sh to ${segment}`] };
  }
  let next = cmd;
  if (!next.includes('CLAUDE_HUD_ALLOW_EXTRA_CMD')) {
    next = next.replace(/exec\s+/, 'exec env CLAUDE_HUD_ALLOW_EXTRA_CMD=1 ');
    if (!next.includes('CLAUDE_HUD_ALLOW_EXTRA_CMD')) return { ok: false, actions: ['could not find exec in statusLine command; wire manually'] };
  }
  const extra = ` --extra-cmd "bash ${segment}"`;
  if (next.endsWith("'")) next = next.slice(0, -1) + extra + "'";
  else next += extra;
  const bak = backup(settingsFile);
  settings.statusLine.command = next;
  writeFileSync(settingsFile, JSON.stringify(settings, null, 2) + '\n');
  return { ok: true, actions: [...(bak ? [`backup: ${bak}`] : []), 'statusLine: claude-hud now runs worker-segment.sh via --extra-cmd'] };
}

/**
 * Array-form extraKnownMarketplaces entries are keyed objects shaped like
 * { "dsh-crew-x": { source: { source: 'directory', path } } } — never arrays
 * of paths. Match any element that names this or a pre-rename marketplace, or
 * whose directory (source.path, or a top-level path for safety) resolves to
 * the repo ROOT this installer registers — that last check covers legacy
 * entries such as { "dsh-crew": { source: { path: ROOT } } }.
 */
function isDshMarketplaceEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (Object.prototype.hasOwnProperty.call(entry, MARKETPLACE_NAME)) return true;
  // Pre-rename name: ours by definition, safe to match by key alone.
  if (Object.prototype.hasOwnProperty.call(entry, 'dsh-workers')) return true;
  // Legacy `dsh-crew` by key ONLY when it points at this repo — a same-named
  // third-party marketplace must not be filtered out here.
  if (marketplaceEntryPointsToRoot(entry)) return true;
  const candidates = [entry, ...Object.values(entry).filter((v) => v && typeof v === 'object')];
  return candidates.some((v) => {
    const p = v.path ?? v.source?.path;
    return typeof p === 'string' && resolve(p) === ROOT;
  });
}

/** An array-form element that names the legacy marketplace from another path. */
function isForeignLegacyMarketplaceEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (!Object.prototype.hasOwnProperty.call(entry, LEGACY_MARKETPLACE_NAME)) return false;
  return !marketplaceEntryPointsToRoot(entry[LEGACY_MARKETPLACE_NAME]);
}

export async function uninstallClaudeCode({ home = homedir() } = {}) {
  const actions = [];
  const settingsFile = join(home, '.claude', 'settings.json');
  const settings = readJson(settingsFile, null);
  if (!settings) return { ok: true, actions: ['settings.json not found'] };
  backup(settingsFile);
  // A legacy `dsh-crew` marketplace pointing somewhere other than this repo
  // belongs to a third party: keep it, and keep its plugin entry and rules.
  let keptForeignLegacyMarketplace = false;
  if (Array.isArray(settings.extraKnownMarketplaces)) {
    keptForeignLegacyMarketplace = settings.extraKnownMarketplaces.some(isForeignLegacyMarketplaceEntry);
    settings.extraKnownMarketplaces = settings.extraKnownMarketplaces.filter((m) => !isDshMarketplaceEntry(m));
  } else if (settings.extraKnownMarketplaces) {
    delete settings.extraKnownMarketplaces[MARKETPLACE_NAME];
    delete settings.extraKnownMarketplaces['dsh-workers'];
    if (Object.prototype.hasOwnProperty.call(settings.extraKnownMarketplaces, LEGACY_MARKETPLACE_NAME)) {
      if (marketplaceEntryPointsToRoot(settings.extraKnownMarketplaces[LEGACY_MARKETPLACE_NAME])) {
        delete settings.extraKnownMarketplaces[LEGACY_MARKETPLACE_NAME];
        actions.push(`removed legacy ${LEGACY_MARKETPLACE_NAME} marketplace entry`);
      } else {
        keptForeignLegacyMarketplace = true;
        actions.push(`kept foreign ${LEGACY_MARKETPLACE_NAME} marketplace entry (points outside this repo)`);
      }
    }
  }
  const dropLegacyPlugin = !keptForeignLegacyMarketplace;
  if (Array.isArray(settings.enabledPlugins)) {
    settings.enabledPlugins = settings.enabledPlugins.filter((p) => p !== PLUGIN_KEY
      && p !== 'dsh-workers@dsh-workers'
      && !(dropLegacyPlugin && p === LEGACY_PLUGIN_KEY));
  } else if (settings.enabledPlugins) {
    delete settings.enabledPlugins[PLUGIN_KEY];
    delete settings.enabledPlugins['dsh-workers@dsh-workers'];
    if (dropLegacyPlugin) delete settings.enabledPlugins[LEGACY_PLUGIN_KEY];
  }
  if (settings.permissions?.allow) {
    settings.permissions.allow = settings.permissions.allow.filter((r) => {
      if (typeof r !== 'string') return true;
      if (r.startsWith(CLAUDE_PERM_PREFIX)) return false;
      if (r.startsWith('mcp__plugin_dsh-workers_')) return false;
      if (dropLegacyPlugin && r.startsWith('mcp__plugin_dsh-crew_')) return false;
      return true;
    });
  }
  writeFileSync(settingsFile, JSON.stringify(settings, null, 2) + '\n');
  actions.push('settings: unregistered from settings.json (backup kept)');

  // Mirror install: the CLI keeps its own plugin state — known_marketplaces
  // and the cache snapshot in ~/.claude/plugins/ — that rewriting settings
  // alone never removes, so `claude plugin list` would still show the plugin
  // as disabled. Best-effort, exactly like install: settings are already
  // clean, so a missing CLI just leaves the two commands below manual.
  if (home !== homedir()) {
    actions.push('cli: skipped (non-default home; test mode)');
    actions.push('unregistered from settings.json (backup kept)');
    return { ok: true, actions };
  }
  const cliErrors = [];
  try {
    const { execSync } = await import('node:child_process');
    const run = (cmd) => execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, windowsHide: true });
    for (const cmd of ['claude plugin uninstall ' + PLUGIN_KEY, 'claude plugin marketplace remove ' + MARKETPLACE_NAME]) {
      try { run(cmd); } catch (err) {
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
