// @ts-check
// Shared Realm-isolated helpers for host installers (node:* builtins only).

import { copyFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileAtomicSync } from '../config-store.mjs';

export { writeFileAtomicSync };

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Compare two filesystem paths, case-insensitively on Windows (`win32`).
 * @param {string} a
 * @param {string} b
 * @param {string} [platform]
 */
export function pathsEqual(a, b, platform = process.platform) {
  const ra = resolve(a);
  const rb = resolve(b);
  return platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

/**
 * True for a plain JSON object (non-null, not an array, not a primitive).
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
export function isPlainJsonObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Read a JSON file strictly: returns `fallback` only when the file does not
 * exist (ENOENT). Throws a clear Error on malformed JSON or non-object roots so
 * installers never silently overwrite corrupt user configs with `{}`.
 * @param {string} file
 * @param {Record<string, any> | null} fallback
 * @returns {Record<string, any> | null}
 */
export function readJsonObjectStrict(file, fallback) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      return fallback;
    }
    throw new Error(`Failed to read JSON file ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Malformed JSON in ${file}: ${err instanceof Error ? err.message : String(err)} (refusing to overwrite)`);
  }
  if (!isPlainJsonObject(parsed)) {
    const kind = parsed === null ? 'null' : Array.isArray(parsed) ? 'array' : typeof parsed;
    throw new Error(`Expected a JSON object in ${file} (got ${kind}); refusing to overwrite`);
  }
  return parsed;
}

// Tools that existed before v0.3.0 and no longer do. Their allowlist entries
// must be purged on install/reinstall: a stale rule allows nothing (the tool
// is gone) while still reading as "granted" to a user looking at the config.
export const LEGACY_MCP_TOOLS = ['dsh_run_worker', 'dsh_spawn_worker'];

let backupSeq = 0;

export function backup(file) {
  if (existsSync(file)) {
    const stamp = Date.now();
    let bak = `${file}.dsh-crew-backup-${stamp}`;
    while (existsSync(bak)) {
      backupSeq += 1;
      bak = `${file}.dsh-crew-backup-${stamp}-${backupSeq}`;
    }
    copyFileSync(file, bak);
    return bak;
  }
  return null;
}

/**
 * Parse a dotted TOML key path inside a `[header]` or `[[header]]` line.
 * Returns null if the line is not a valid TOML table header.
 * @param {string} line
 * @returns {string[] | null}
 */
function parseTomlHeaderKeys(line) {
  const trimmed = line.replace(/\r$/, '').trim();
  if (!trimmed.startsWith('[')) return null;
  const isArrayTable = trimmed.startsWith('[[');
  const closeDelim = isArrayTable ? ']]' : ']';
  let i = isArrayTable ? 2 : 1;
  /** @type {string[]} */
  const keys = [];
  let expectKey = true;
  while (i < trimmed.length) {
    while (i < trimmed.length && (trimmed[i] === ' ' || trimmed[i] === '\t')) i += 1;
    if (trimmed.startsWith(closeDelim, i)) {
      const rest = trimmed.slice(i + closeDelim.length).trim();
      if (!expectKey && keys.length > 0 && (rest === '' || rest.startsWith('#'))) {
        return keys;
      }
      return null;
    }
    if (!expectKey) return null;
    if (trimmed[i] === '"') {
      let j = i + 1;
      let raw = '';
      let closed = false;
      while (j < trimmed.length) {
        const ch = trimmed[j];
        if (ch === '\\') {
          if (j + 1 >= trimmed.length) return null;
          raw += ch + trimmed[j + 1];
          j += 2;
          continue;
        }
        if (ch === '"') {
          closed = true;
          j += 1;
          break;
        }
        raw += ch;
        j += 1;
      }
      if (!closed) return null;
      try {
        keys.push(JSON.parse(`"${raw}"`));
      } catch {
        return null;
      }
      i = j;
    } else if (trimmed[i] === "'") {
      const end = trimmed.indexOf("'", i + 1);
      if (end === -1) return null;
      keys.push(trimmed.slice(i + 1, end));
      i = end + 1;
    } else {
      const start = i;
      while (i < trimmed.length && /[A-Za-z0-9_-]/.test(trimmed[i])) i += 1;
      if (i === start) return null;
      keys.push(trimmed.slice(start, i));
    }
    expectKey = false;
    while (i < trimmed.length && (trimmed[i] === ' ' || trimmed[i] === '\t')) i += 1;
    if (trimmed[i] === '.') {
      i += 1;
      expectKey = true;
      continue;
    }
    if (trimmed.startsWith(closeDelim, i)) continue;
    return null;
  }
  return null;
}

/**
 * Advance multiline triple-quoted string state (`null` | `"""` | `'''`) across one line.
 * Respects `#` comments and single-line basic/literal strings when outside multiline mode.
 * @param {string} line
 * @param {null | '"""' | "'''"} state
 * @returns {null | '"""' | "'''"}
 */
function advanceTomlMultilineState(line, state) {
  let i = 0;
  let cur = state;
  while (i < line.length) {
    if (cur === '"""') {
      if (line[i] === '\\') {
        i += 2;
        continue;
      }
      if (line.startsWith('"""', i)) {
        // Consume up to 2 extra quotes belonging to the end of the content.
        let run = 0;
        while (line[i + run] === '"') run += 1;
        if (run >= 3 && run <= 5) {
          i += run;
          cur = null;
          continue;
        }
        i += 1;
        continue;
      }
      i += 1;
      continue;
    }
    if (cur === "'''") {
      if (line.startsWith("'''", i)) {
        let run = 0;
        while (line[i + run] === "'") run += 1;
        if (run >= 3 && run <= 5) {
          i += run;
          cur = null;
          continue;
        }
        i += 1;
        continue;
      }
      i += 1;
      continue;
    }
    const ch = line[i];
    if (ch === '#') break;
    if (line.startsWith('"""', i)) {
      cur = '"""';
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      cur = "'''";
      i += 3;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < line.length) {
        if (line[i] === '\\') { i += 2; continue; }
        if (line[i] === '"') { i += 1; break; }
        i += 1;
      }
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < line.length) {
        if (line[i] === "'") { i += 1; break; }
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return cur;
}

/**
 * True when `headerKeys` equals `targetKeys` or is a subtable underneath it.
 * @param {string[] | null} headerKeys
 * @param {string[]} targetKeys
 */
function matchesTomlSection(headerKeys, targetKeys) {
  if (!headerKeys || headerKeys.length < targetKeys.length) return false;
  for (let i = 0; i < targetKeys.length; i += 1) {
    if (headerKeys[i] !== targetKeys[i]) return false;
  }
  return true;
}

/**
 * True when TOML text declares the `[header]` section (ignoring comments and
 * multiline triple-quoted string bodies).
 * @param {string} toml
 * @param {string} header
 * @returns {boolean}
 */
export function hasTomlSection(toml, header) {
  const targetKeys = parseTomlHeaderKeys(`[${header}]`);
  if (!targetKeys) return false;
  const lines = toml.split('\n');
  /** @type {null | '"""' | "'''"} */
  let mlState = null;
  for (const line of lines) {
    if (mlState === null) {
      const keys = parseTomlHeaderKeys(line);
      if (keys && keys.length === targetKeys.length && keys.every((k, i) => k === targetKeys[i])) {
        return true;
      }
    }
    mlState = advanceTomlMultilineState(line, mlState);
  }
  return false;
}

/**
 * Remove all `[header]` sections and their subtables (e.g. `[header.env]`,
 * `[[header.tools]]`, quoted keys, trailing comments/whitespace) plus any
 * trailing blank lines from TOML text. Lines starting with `[` inside multiline
 * triple-quoted strings (`"""..."""` / `'''...'''`) are never treated as
 * section headers. Leaves every other section byte-for-byte intact.
 * @param {string} toml
 * @param {string} header
 * @returns {string}
 */
export function removeTomlSection(toml, header) {
  const targetKeys = parseTomlHeaderKeys(`[${header}]`);
  if (!targetKeys) return toml;
  const lines = toml.split('\n');
  const endsWithNewline = toml.endsWith('\n');
  const out = [];
  let removing = false;
  let removedAny = false;
  /** @type {null | '"""' | "'''"} */
  let mlState = null;

  const isBlankLine = (l) => l.replace(/\r$/, '').trim() === '';

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (mlState === null) {
      const keys = parseTomlHeaderKeys(line);
      if (keys) {
        if (matchesTomlSection(keys, targetKeys)) {
          removing = true;
          removedAny = true;
          continue;
        }
        if (removing) {
          // Collapse excess blank lines that preceded the removed section to at
          // most one blank line before the next kept section (works for LF & CRLF).
          while (out.length >= 2 && isBlankLine(out[out.length - 1]) && isBlankLine(out[out.length - 2])) {
            out.pop();
          }
          removing = false;
        }
      }
    }
    mlState = advanceTomlMultilineState(line, mlState);
    if (removing) continue;
    out.push(line);
  }
  if (!removedAny) return toml;
  if (removing) {
    // The removed section ran to EOF: trim blank lines that only existed to
    // separate it from the previous section, preserving EOF newline style.
    while (out.length > 0 && isBlankLine(out[out.length - 1])) {
      out.pop();
    }
    if (out.length === 0) return '';
    if (endsWithNewline) {
      out.push('');
    } else {
      out[out.length - 1] = out[out.length - 1].replace(/\r$/, '');
    }
  }
  return out.join('\n');
}

/**
 * Remove an exact string value from a TOML string array assignment (single-line
 * or multiline) such as `disabled_mcp_servers = ["dsh-crew", "other"]` without
 * disturbing other entries, quoted substrings like `"dsh-crew-extra"`, strings
 * containing `]`, comments, or multiline triple-quoted string bodies.
 * @param {string} toml
 * @param {string} key
 * @param {string} value
 * @returns {string}
 */
export function removeFromTomlStringArray(toml, key, value) {
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const assignStartRe = new RegExp(`^[ \\t]*${escapedKey}[ \\t]*=[ \\t]*\\[`);
  let i = 0;
  let atLineStart = true;
  let out = '';
  let lastCopied = 0;
  let anyChanged = false;

  while (i < toml.length) {
    if (atLineStart) {
      const m = assignStartRe.exec(toml.slice(i));
      if (m) {
        const bracketOpen = i + m[0].length - 1;
        // Scan from bracketOpen + 1 to the matching closing `]`, respecting
        // quoted strings and `#` comments inside the array.
        let j = bracketOpen + 1;
        let bracketClose = -1;
        /** @type {Array<{ start: number, end: number, raw: string, decoded: string }>} */
        const tokens = [];
        while (j < toml.length) {
          const ch = toml[j];
          if (ch === '#') {
            while (j < toml.length && toml[j] !== '\n') j += 1;
            continue;
          }
          if (toml.startsWith('"""', j)) {
            j += 3;
            while (j < toml.length) {
              if (toml[j] === '\\') { j += 2; continue; }
              if (toml.startsWith('"""', j)) {
                let run = 0;
                while (toml[j + run] === '"') run += 1;
                if (run >= 3 && run <= 5) { j += run; break; }
              }
              j += 1;
            }
            continue;
          }
          if (toml.startsWith("'''", j)) {
            j += 3;
            while (j < toml.length) {
              if (toml.startsWith("'''", j)) {
                let run = 0;
                while (toml[j + run] === "'") run += 1;
                if (run >= 3 && run <= 5) { j += run; break; }
              }
              j += 1;
            }
            continue;
          }
          if (ch === '"') {
            const start = j;
            j += 1;
            let rawInner = '';
            while (j < toml.length) {
              if (toml[j] === '\\' && j + 1 < toml.length) {
                rawInner += toml[j] + toml[j + 1];
                j += 2;
                continue;
              }
              if (toml[j] === '"') { j += 1; break; }
              rawInner += toml[j];
              j += 1;
            }
            let decoded;
            try { decoded = JSON.parse(`"${rawInner}"`); } catch { decoded = rawInner; }
            tokens.push({ start, end: j, raw: toml.slice(start, j), decoded });
            continue;
          }
          if (ch === "'") {
            const start = j;
            j += 1;
            while (j < toml.length && toml[j] !== "'") j += 1;
            if (j < toml.length) j += 1;
            const decoded = toml.slice(start + 1, j - 1);
            tokens.push({ start, end: j, raw: toml.slice(start, j), decoded });
            continue;
          }
          if (ch === ']') {
            bracketClose = j;
            break;
          }
          j += 1;
        }

        if (bracketClose !== -1) {
          const matched = tokens.filter((t) => t.decoded === value);
          if (matched.length > 0) {
            anyChanged = true;
            const kept = tokens.filter((t) => t.decoded !== value);
            const inner = toml.slice(bracketOpen + 1, bracketClose);
            const isMultiline = inner.includes('\n');
            let replacement;
            if (!isMultiline) {
              replacement = `[${kept.map((t) => t.raw).join(', ')}]`;
            } else if (kept.length === 0) {
              replacement = '[]';
            } else {
              // Remove matched tokens from the multiline array body while
              // preserving indentation, comments, and remaining items.
              /** @type {Array<[number, number]>} */
              const cuts = [];
              for (const tok of matched) {
                const relStart = tok.start - (bracketOpen + 1);
                const relEnd = tok.end - (bracketOpen + 1);
                const lineStart = inner.lastIndexOf('\n', relStart - 1) + 1;
                const nlIdx = inner.indexOf('\n', relEnd);
                const lineEnd = nlIdx === -1 ? inner.length : nlIdx + 1;
                const beforeOnLine = inner.slice(lineStart, relStart);
                const afterOnLine = inner.slice(relEnd, nlIdx === -1 ? inner.length : nlIdx).replace(/\r$/, '');
                const aloneOnLine = /^[ \t]*$/.test(beforeOnLine) && /^[ \t]*,?[ \t]*(?:#.*)?$/.test(afterOnLine);
                if (aloneOnLine && nlIdx !== -1) {
                  cuts.push([lineStart, lineEnd]);
                } else {
                  // Shared line with another element: remove token + adjacent comma.
                  let cutStart = relStart;
                  let cutEnd = relEnd;
                  const trailingComma = /^[ \t]*,[ \t]*/.exec(inner.slice(relEnd));
                  if (trailingComma) {
                    cutEnd += trailingComma[0].length;
                  } else {
                    const leadingComma = /,[ \t]*$/.exec(inner.slice(lineStart, relStart));
                    if (leadingComma) {
                      cutStart -= leadingComma[0].length;
                    }
                  }
                  cuts.push([cutStart, cutEnd]);
                }
              }
              cuts.sort((a, b) => a[0] - b[0]);
              let rebuilt = '';
              let pos = 0;
              for (const [s, e] of cuts) {
                const clampedS = Math.max(s, pos);
                if (clampedS > pos) rebuilt += inner.slice(pos, clampedS);
                pos = Math.max(pos, e);
              }
              rebuilt += inner.slice(pos);
              replacement = `[${rebuilt}]`;
            }
            out += toml.slice(lastCopied, bracketOpen) + replacement;
            lastCopied = bracketClose + 1;
            i = bracketClose + 1;
            atLineStart = false;
            continue;
          }
          i = bracketClose + 1;
          atLineStart = false;
          continue;
        }
      }
    }

    const ch = toml[i];
    if (ch === '\n') {
      atLineStart = true;
      i += 1;
      continue;
    }
    if (ch === '#') {
      while (i < toml.length && toml[i] !== '\n') i += 1;
      continue;
    }
    if (toml.startsWith('"""', i)) {
      i += 3;
      while (i < toml.length) {
        if (toml[i] === '\\') { i += 2; continue; }
        if (toml.startsWith('"""', i)) {
          let run = 0;
          while (toml[i + run] === '"') run += 1;
          if (run >= 3 && run <= 5) { i += run; break; }
        }
        i += 1;
      }
      atLineStart = false;
      continue;
    }
    if (toml.startsWith("'''", i)) {
      i += 3;
      while (i < toml.length) {
        if (toml.startsWith("'''", i)) {
          let run = 0;
          while (toml[i + run] === "'") run += 1;
          if (run >= 3 && run <= 5) { i += run; break; }
        }
        i += 1;
      }
      atLineStart = false;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < toml.length) {
        if (toml[i] === '\\') { i += 2; continue; }
        if (toml[i] === '"' || toml[i] === '\n') { i += 1; break; }
        i += 1;
      }
      atLineStart = false;
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < toml.length && toml[i] !== "'" && toml[i] !== '\n') i += 1;
      if (i < toml.length && toml[i] === "'") i += 1;
      atLineStart = false;
      continue;
    }
    if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
      atLineStart = false;
    }
    i += 1;
  }

  if (!anyChanged) return toml;
  return out + toml.slice(lastCopied);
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

/**
 * Remove legacy ds-flash / ds-pro agent files left over from older versions,
 * preserving a timestamped backup of each removed file without touching
 * other user agents in the same directory.
 *
 * @param {string} agentsDir
 * @param {readonly string[]} filenames
 * @param {string[]} actions
 */
export function cleanupLegacyAgents(agentsDir, filenames, actions) {
  for (const f of filenames) {
    const p = join(agentsDir, f);
    if (existsSync(p)) {
      backup(p);
      rmSync(p);
      actions.push(`removed legacy agent: ${p} (backup kept)`);
    }
  }
}
