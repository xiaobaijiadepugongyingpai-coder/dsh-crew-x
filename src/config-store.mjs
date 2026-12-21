// @ts-check
// Persistent global config store (~/.config/dsh-crew/config.json) and JSON
// helpers shared across the MCP server, hub plugin, and installers.
//
// Realm discipline: ONLY node:* builtins and sibling relative modules may be
// imported here. ZERO @deepseek-ai/* or third-party npm imports.
//
// Path discipline: resolve homedir() dynamically inside functions (NEVER freeze
// HOME_DIR or config file paths at module import time) so runtime env changes
// and isolated test homes take effect immediately without module reloading.

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { ConfigValidationError, normalizeCustomTiers, validateCustomTiers } from './tier-binding.mjs';
import { HUB_PROFILE_ERROR, HUB_PROFILE_RE, isValidHubProfile } from './hub-profile.mjs';

export { ConfigValidationError, HUB_PROFILE_ERROR, HUB_PROFILE_RE, isValidHubProfile };

/** @typedef {import('./types.d.ts').GlobalConfig} GlobalConfig */

export function getConfigDir(home = homedir()) {
  return join(home, '.config', 'dsh-crew');
}

export function getGlobalConfigFile(home = homedir()) {
  return join(getConfigDir(home), 'config.json');
}

export function readJson(file, fallback) {
  try {
    // Strip a leading UTF-8 BOM (\uFEFF) that Windows editors/PowerShell may emit.
    const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function readText(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/**
 * One-time migration from the pre-rename config dir (dsh-workers → dsh-crew).
 * Must be called explicitly from install/CLI entrypoints — never on import.
 */
export function migrateLegacyConfigDir({ home = homedir() } = {}) {
  try {
    const oldDir = join(home, '.config', 'dsh-workers');
    const newDir = getConfigDir(home);
    if (existsSync(oldDir) && !existsSync(newDir)) {
      renameSync(oldDir, newDir);
      return true;
    }
  } catch {}
  return false;
}

/** @type {GlobalConfig} */
export const GLOBAL_CONFIG_DEFAULTS = {
  default_tier: 'flash',
  default_effort: 'high',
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
  vision_provider: 'off', // claude-code | codex | grok | agy | <custom id> | off
  vision_model: '', // model passed to the vision CLI; free-form
  imagegen_provider: 'off', // codex | agy | grok | <custom id> | off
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
  // Opt-in custom worker tiers: [{ id, provider, model, preset }].
  custom_tiers: [],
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
  preset_readonly: '',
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
  on_approval: 'abort',
  // Hard execution budgets: null = unlimited.
  max_steps: null,             // positive int | null (unlimited)
  max_output_tokens: null,     // positive int | null (unlimited)
  // Inline result size threshold: >0 = char threshold, 0 = always offload
  // with a heading index, -1 = never offload.
  inline_max_chars: 50000,     // >0 threshold | 0 force offload | -1 force inline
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
  // DSH profile a managed hub boots with (`dsh --profile <hub_profile> --no-open --port 0`).
  hub_profile: 'web',
  // Seconds a managed-hub boot may take before it is reported as timed out.
  hub_boot_timeout_sec: 60,
};

/** @returns {GlobalConfig} */
export function readGlobalConfig() {
  const raw = readJson(getGlobalConfigFile(), {});
  const parsed = isPlainObject(raw) ? raw : {};
  /** @type {GlobalConfig} */
  const merged = { ...GLOBAL_CONFIG_DEFAULTS };
  for (const key of Object.keys(GLOBAL_CONFIG_DEFAULTS)) {
    if (!Object.hasOwn(parsed, key)) continue;
    const rawValue = parsed[key];
    if (key === 'mode') {
      // v0.6.0 retired standalone execution: a legacy config.json still on disk
      // with mode: 'standalone' is normalized to 'auto' so old installs keep working.
      if (String(rawValue) === 'standalone') {
        merged.mode = 'auto';
        continue;
      }
    }
    if (key === 'custom_tiers') {
      merged.custom_tiers = normalizeCustomTiers(rawValue);
      continue;
    }
    try {
      merged[key] = validateConfigValue(key, rawValue);
    } catch {
      merged[key] = GLOBAL_CONFIG_DEFAULTS[key];
    }
  }
  return merged;
}

// ---------- writeGlobalConfig validation (#9) ----------

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F]/u;

/** True for a JSON object: non-null, not an array, not a primitive. */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalid(message) {
  return new ConfigValidationError(message);
}

function assertEnum(key, value, allowed) {
  if (!allowed.includes(value)) {
    throw invalid(`${key} must be one of ${allowed.map((v) => JSON.stringify(v)).join(', ')}`);
  }
}

function assertIntegerInRange(key, value, min, max) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw invalid(`${key} must be an integer in ${min}..${max}`);
  }
}

function assertBoolean(key, value) {
  if (typeof value !== 'boolean') throw invalid(`${key} must be a boolean`);
}

function assertStringNoControl(key, value) {
  if (typeof value !== 'string' || CONTROL_CHARS_RE.test(value)) {
    throw invalid(`${key} must be a string without control characters`);
  }
}

function isStrictLoopbackIpv4(host) {
  const m = /^127\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(host);
  if (!m) return false;
  return Number(m[1]) <= 255 && Number(m[2]) <= 255 && Number(m[3]) <= 255;
}

/**
 * Validate that a non-empty `hub_url` is a credential-free loopback http(s) URL.
 * Allows `localhost`, strict `127.x.x.x`, and `[::1]`; rejects credentials
 * (including empty `@`), wildcard bind hosts (`0.0.0.0`, `[::]`), numeric/hex
 * host encodings, and any non-loopback hostname.
 * @param {string} value
 * @returns {boolean}
 */
function isValidLoopbackHubUrl(value) {
  if (value !== value.trim()) return false;
  if (/[\\?#]/.test(value)) return false;
  const protoMatch = /^https?:\/\//i.exec(value);
  if (!protoMatch) return false;
  const rest = value.slice(protoMatch[0].length);
  const authority = rest.split('/', 1)[0];
  if (!authority || /[\s@\\]/.test(authority)) return false;

  // Reject encoded/non-canonical IP hosts and port 0 by checking the raw authority.
  let rawHost;
  let explicitPort = null;
  if (authority.startsWith('[')) {
    const closeIdx = authority.indexOf(']');
    if (closeIdx === -1) return false;
    rawHost = authority.slice(0, closeIdx + 1).toLowerCase();
    const afterBracket = authority.slice(closeIdx + 1);
    if (afterBracket !== '') {
      const pm = /^:(\d+)$/.exec(afterBracket);
      if (!pm) return false;
      explicitPort = Number(pm[1]);
    }
  } else {
    const hostPortMatch = /^([^:]+)(?::(\d+))?$/.exec(authority);
    if (!hostPortMatch) return false;
    rawHost = hostPortMatch[1].toLowerCase();
    if (hostPortMatch[2] !== undefined) explicitPort = Number(hostPortMatch[2]);
  }
  if (explicitPort !== null && (!Number.isInteger(explicitPort) || explicitPort < 1 || explicitPort > 65535)) {
    return false;
  }
  if (rawHost !== 'localhost' && rawHost !== '[::1]' && !isStrictLoopbackIpv4(rawHost)) {
    return false;
  }

  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (parsed.search !== '' || parsed.hash !== '') return false;
  const host = parsed.hostname.toLowerCase();
  return host === 'localhost' || host === '[::1]' || isStrictLoopbackIpv4(host);
}

/**
 * Validate a single `custom_providers` entry deeply enough that bad field types
 * (e.g. non-array `models`) can never crash multimodal or panel callers.
 * Empty optional fields remain allowed for partial entries.
 * @param {unknown} entry
 * @param {number} index
 */
function validateCustomProvider(entry, index) {
  if (!isPlainObject(entry)) throw invalid(`custom_providers[${index}] must be an object`);
  const obj = /** @type {Record<string, unknown>} */ (entry);
  for (const key of ['id', 'name', 'base_url', 'api_key', 'imagegen_model']) {
    if (obj[key] !== undefined) {
      assertStringNoControl(`custom_providers[${index}].${key}`, obj[key]);
    }
  }
  if (obj.type !== undefined) {
    assertEnum(`custom_providers[${index}].type`, obj.type, ['api', 'cli']);
  }
  if (obj.models !== undefined) {
    if (!Array.isArray(obj.models)) {
      throw invalid(`custom_providers[${index}].models must be an array`);
    }
    for (let j = 0; j < obj.models.length; j += 1) {
      const m = obj.models[j];
      if (typeof m === 'string') {
        if (CONTROL_CHARS_RE.test(m)) {
          throw invalid(`custom_providers[${index}].models[${j}] must not contain control characters`);
        }
      } else if (isPlainObject(m)) {
        const mo = /** @type {Record<string, unknown>} */ (m);
        const hasId = typeof mo.id === 'string' && mo.id.trim() !== '';
        const hasModel = typeof mo.model === 'string' && mo.model.trim() !== '';
        if (!hasId && !hasModel) {
          throw invalid(`custom_providers[${index}].models[${j}] must have a non-empty string id or model`);
        }
        if (mo.id !== undefined) assertStringNoControl(`custom_providers[${index}].models[${j}].id`, mo.id);
        if (mo.model !== undefined) assertStringNoControl(`custom_providers[${index}].models[${j}].model`, mo.model);
        if (mo.name !== undefined) assertStringNoControl(`custom_providers[${index}].models[${j}].name`, mo.name);
      } else {
        throw invalid(`custom_providers[${index}].models[${j}] must be a string or object`);
      }
    }
  }
  for (const cmdKey of ['vision_command', 'imagegen_command']) {
    const cmd = obj[cmdKey];
    if (cmd === undefined) continue;
    if (typeof cmd === 'string') {
      if (CONTROL_CHARS_RE.test(cmd)) {
        throw invalid(`custom_providers[${index}].${cmdKey} must not contain control characters`);
      }
    } else if (Array.isArray(cmd) && cmd.length > 0 && cmd.every((part) => typeof part === 'string' && !CONTROL_CHARS_RE.test(part))) {
      // Valid argv[] form
    } else {
      throw invalid(`custom_providers[${index}].${cmdKey} must be a string or non-empty string array without control characters`);
    }
  }
  if (obj.capabilities !== undefined) {
    if (Array.isArray(obj.capabilities)) {
      if (obj.capabilities.some((c) => typeof c !== 'string' || CONTROL_CHARS_RE.test(c))) {
        throw invalid(`custom_providers[${index}].capabilities must be an array of strings without control characters`);
      }
    } else if (isPlainObject(obj.capabilities)) {
      for (const [ck, cv] of Object.entries(obj.capabilities)) {
        if (CONTROL_CHARS_RE.test(ck) || typeof cv !== 'boolean') {
          throw invalid(`custom_providers[${index}].capabilities[${JSON.stringify(ck)}] must be a boolean`);
        }
      }
    } else {
      throw invalid(`custom_providers[${index}].capabilities must be an array of strings or a boolean map`);
    }
  }
}

/**
 * Validate one known config field and return its normalized value.
 * @param {string} key
 * @param {unknown} value
 * @returns {unknown}
 */
function validateConfigValue(key, value) {
  switch (key) {
    case 'default_tier':
      assertEnum(key, value, ['flash', 'pro']);
      return value;
    case 'default_effort':
      assertEnum(key, value, ['off', 'high', 'max']);
      return value;
    case 'mode':
      assertEnum(key, value, ['auto', 'hub', 'standalone']);
      return value;
    case 'tier_policy':
      assertEnum(key, value, ['auto', 'flash-only', 'pro-only']);
      return value;
    case 'on_approval':
      assertEnum(key, value, ['abort', 'wait', 'deny']);
      return value;
    case 'hub_target':
      assertEnum(key, value, ['auto', 'desktop', 'web']);
      return value;
    case 'default_timeout_seconds':
      assertIntegerInRange(key, value, 1, 7200);
      return value;
    case 'persistent_session_idle_timeout_minutes':
      assertIntegerInRange(key, value, 1, 1440);
      return value;
    case 'stall_timeout_sec':
      assertIntegerInRange(key, value, 0, 7200);
      return value;
    case 'max_steps':
    case 'max_output_tokens':
      if (value !== null && !(typeof value === 'number' && Number.isInteger(value) && value > 0)) {
        throw invalid(`${key} must be null or a positive integer`);
      }
      return value;
    case 'inline_max_chars':
      if (typeof value !== 'number' || !Number.isInteger(value) || value < -1) {
        throw invalid(`${key} must be an integer >= -1`);
      }
      return value;
    case 'hub_idle_shutdown_sec':
      assertIntegerInRange(key, value, 0, 86400);
      return value;
    case 'hub_boot_timeout_sec':
      assertIntegerInRange(key, value, 1, 120);
      return value;
    case 'escalate_on_failure':
    case 'persistent_sessions':
    case 'persistent_session_idle_timeout_enabled':
    case 'hub_auto_start':
      assertBoolean(key, value);
      return value;
    case 'vision_provider':
    case 'vision_model':
    case 'imagegen_provider':
    case 'flash_provider':
    case 'flash_model':
    case 'pro_provider':
    case 'pro_model':
    case 'preset_flash':
    case 'preset_pro':
    case 'preset_readonly':
    case 'report_dir':
      assertStringNoControl(key, value);
      return value;
    case 'hub_url': {
      assertStringNoControl(key, value);
      if (value !== '' && !isValidLoopbackHubUrl(/** @type {string} */ (value))) {
        throw invalid('hub_url must be empty or a credential-free loopback http(s) URL (127.x.x.x, localhost, or [::1])');
      }
      return value;
    }
    case 'custom_providers': {
      if (!Array.isArray(value)) throw invalid('custom_providers must be an array');
      for (let i = 0; i < value.length; i += 1) {
        validateCustomProvider(value[i], i);
      }
      return value;
    }
    case 'extra_models': {
      if (!isPlainObject(value)) throw invalid('extra_models must be an object');
      for (const [provider, models] of Object.entries(value)) {
        if (!Array.isArray(models) || models.some((model) => typeof model !== 'string')) {
          throw invalid(`extra_models[${JSON.stringify(provider)}] must be an array of strings`);
        }
      }
      return value;
    }
    case 'custom_tiers':
      return validateCustomTiers(value);
    case 'hub_profile':
      if (!isValidHubProfile(value)) throw invalid(HUB_PROFILE_ERROR);
      return value;
    default:
      return value;
  }
}

/** Short synchronous sleep without busy-waiting, used only for transient Windows rename locks. */
function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* fallback if SharedArrayBuffer is unavailable */ }
  }
}

let tempFileCounter = 0;

/**
 * Atomically replace `target` with `data`: write a unique sibling temp file,
 * then rename it over the destination. Windows can transiently refuse the
 * replace (EPERM/EBUSY/EACCES) while an indexer or antivirus holds the old
 * file, so those codes get a short bounded retry. The temp file is always
 * cleaned up, and a failed write never truncates the previous file.
 * @param {string} target
 * @param {string} data
 */
export function writeFileAtomicSync(target, data) {
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true });
  tempFileCounter += 1;
  const tempFile = join(
    dir,
    `.${basename(target)}.${process.pid}.${Date.now()}.${tempFileCounter}.tmp`,
  );
  let renamed = false;
  try {
    writeFileSync(tempFile, data, { encoding: 'utf8', flag: 'wx' });
    const retryDelaysMs = [10, 20, 40, 80, 160];
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(tempFile, target);
        renamed = true;
        return;
      } catch (err) {
        const code = err?.code;
        const transient = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
        if (!transient || attempt >= retryDelaysMs.length) throw err;
        sleepSync(retryDelaysMs[attempt]);
      }
    }
  } finally {
    // Always attempt cleanup if rename did not succeed — writeFileSync may have
    // created a partial temp file before throwing (e.g. ENOSPC / disk full).
    if (!renamed) {
      try { unlinkSync(tempFile); } catch { /* best-effort cleanup */ }
    }
  }
}

/**
 * @param {Partial<GlobalConfig>} [patch]
 * @returns {GlobalConfig}
 */
export function writeGlobalConfig(patch) {
  if (patch !== undefined && (patch === null || typeof patch !== 'object' || Array.isArray(patch))) {
    throw invalid('config patch must be an object');
  }
  /** @type {Array<[string, unknown]>} */
  const validated = [];
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (v === undefined || !Object.hasOwn(GLOBAL_CONFIG_DEFAULTS, k)) continue;
    validated.push([k, validateConfigValue(k, v)]);
  }
  mkdirSync(getConfigDir(), { recursive: true });
  const next = { ...readGlobalConfig() };
  for (const [k, v] of validated) next[k] = v;
  // v0.6.0 retired standalone execution: never persist the retired mode.
  if (String(next.mode) === 'standalone') next.mode = 'auto';
  writeFileAtomicSync(getGlobalConfigFile(), JSON.stringify(next, null, 2) + '\n');
  return next;
}
