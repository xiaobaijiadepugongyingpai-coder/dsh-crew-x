// @ts-check
// Server-side summary block contract & parser for DSH worker reports.
//
// Deliberately uses pure JavaScript only (no @deepseek-ai/* imports) so the
// MCP server and any shared modules never pull in host-realm dependencies.

export const SUMMARY_TYPES = Object.freeze({
  READ_ONLY: 'read-only',
  IMPLEMENTATION: 'implementation',
});

export const READ_ONLY_CONTRACT = [
  'Report format requirement (begin your final response with this exact summary block):',
  'VERDICT: <PASS | FAIL | NEEDS_INFO>',
  'FINDINGS:',
  '- [severity] file:line | <trigger condition> | <minimal fix>',
  '(Write `- none` under FINDINGS if there are no findings.)',
].join('\n');

export const IMPLEMENTATION_CONTRACT = [
  'Report format requirement (begin your final response with this exact summary block):',
  'CHANGED:',
  '- <changed file path, or `- none`>',
  'VERIFIED:',
  '- <verification run and observed result, or `- none`>',
  'UNVERIFIED:',
  '- <unverified items or risks honestly listed, or `- none`>',
].join('\n');

const READ_ONLY_KEYS = new Set(['VERDICT', 'FINDINGS']);
const IMPLEMENTATION_KEYS = new Set(['CHANGED', 'VERIFIED', 'UNVERIFIED']);
// L-01: support bold-colon headers like `**VERDICT:** PASS` and `**FINDINGS:**`
// without leaking stray `**` into verdict/findings values.
const HEADER_RE = /^(?:#{1,6}\s+)?(?:\*\*(VERDICT|FINDINGS|CHANGED|VERIFIED|UNVERIFIED)(?::\*\*\s*(.*)|\*\*\s*:\s*(.*)|\*\*\s*$)|(VERDICT|FINDINGS|CHANGED|VERIFIED|UNVERIFIED)(?:\s*:\s*(.*)|\s*$))/;

function matchHeader(line) {
  const m = line.match(HEADER_RE);
  if (!m) return null;
  const key = m[1] ?? m[4];
  const inline = (m[2] ?? m[3] ?? m[5] ?? '').trim();
  return { key, inline };
}
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+\.)\s+(.+?)\s*$/;
const NONE_RE = /^(?:[-*+]\s*)?\(?none\)?\.?$/i;
const FENCE_OPEN_RE = /^(`{3,}|~{3,})[^\n]*$/;

// Line-anchored header patterns used for idempotent contract detection:
// prose discussing `VERDICT` / `FINDINGS` (or `CHANGED` / `VERIFIED` /
// `UNVERIFIED`) inline must still receive the summary-block contract, while
// an explicit template with line-leading `KEY:` headers is not duplicated.
const CONTRACT_HEADER_LINE_RE = {
  VERDICT: /^[ \t]*(?:#{1,6}\s+)?(?:\*\*VERDICT(?::\*\*|\*\*\s*:)|VERDICT\s*:)/m,
  FINDINGS: /^[ \t]*(?:#{1,6}\s+)?(?:\*\*FINDINGS(?::\*\*|\*\*\s*:)|FINDINGS\s*:)/m,
  CHANGED: /^[ \t]*(?:#{1,6}\s+)?(?:\*\*CHANGED(?::\*\*|\*\*\s*:)|CHANGED\s*:)/m,
  VERIFIED: /^[ \t]*(?:#{1,6}\s+)?(?:\*\*VERIFIED(?::\*\*|\*\*\s*:)|VERIFIED\s*:)/m,
  UNVERIFIED: /^[ \t]*(?:#{1,6}\s+)?(?:\*\*UNVERIFIED(?::\*\*|\*\*\s*:)|UNVERIFIED\s*:)/m,
};

// Short-preamble budget before the leading summary block.
// Tolerates brief LLM opening remarks (e.g., "Done — here is the summary:")
// without falsely matching quoted summary snippets buried deep in a report.
const MAX_PREAMBLE_LINES = 8;
const MAX_PREAMBLE_CHARS = 600;

/** Map task permission to expected summary contract type (`null` if unspecified). */
export function resolveSummaryType(permission) {
  if (permission === 'read-only') return SUMMARY_TYPES.READ_ONLY;
  if (permission === 'workspace-write' || permission === 'auto' || permission === 'full-access') {
    return SUMMARY_TYPES.IMPLEMENTATION;
  }
  return null;
}

/**
 * Append the fixed summary block contract to `task` based on effective
 * `permission`. Idempotent: if `task` already contains line-leading `KEY:`
 * contract headers for its type, returns `task` unchanged.
 *
 * @param {string} task
 * @param {{ permission?: string | null }} [options]
 */
export function appendSummaryContract(task, { permission } = {}) {
  const base = typeof task === 'string' ? task : String(task ?? '');
  const type = resolveSummaryType(permission) ?? SUMMARY_TYPES.IMPLEMENTATION;

  if (type === SUMMARY_TYPES.READ_ONLY) {
    if (CONTRACT_HEADER_LINE_RE.VERDICT.test(base) && CONTRACT_HEADER_LINE_RE.FINDINGS.test(base)) return base;
    return base.trim() === '' ? READ_ONLY_CONTRACT : `${base.replace(/\s+$/, '')}\n\n${READ_ONLY_CONTRACT}`;
  }

  if (
    CONTRACT_HEADER_LINE_RE.CHANGED.test(base)
    && CONTRACT_HEADER_LINE_RE.VERIFIED.test(base)
    && CONTRACT_HEADER_LINE_RE.UNVERIFIED.test(base)
  ) {
    return base;
  }
  return base.trim() === '' ? IMPLEMENTATION_CONTRACT : `${base.replace(/\s+$/, '')}\n\n${IMPLEMENTATION_CONTRACT}`;
}

/**
 * Extract the inner lines of a fenced code block starting at `lines[startIdx]`.
 * Returns `{ innerLines, endIdx }` if a matching closing fence exists, else `null`.
 */
function extractFenceBlock(lines, startIdx) {
  const openMatch = lines[startIdx].trim().match(FENCE_OPEN_RE);
  if (!openMatch) return null;
  const fence = openMatch[1];
  const fenceChar = fence[0];
  const closeRe = new RegExp(`^${fenceChar}{${fence.length},}[ \\t]*$`);
  for (let i = startIdx + 1; i < lines.length; i++) {
    if (closeRe.test(lines[i].trim())) {
      return { innerLines: lines.slice(startIdx + 1, i), endIdx: i };
    }
  }
  return null;
}

function normalizeSectionItems(rawItems) {
  if (rawItems.length === 0) return { items: [], hasEntry: false };
  const cleaned = [];
  let sawNone = false;
  for (const entry of rawItems) {
    const value = entry.trim();
    if (!value) continue;
    if (NONE_RE.test(value)) {
      sawNone = true;
    } else {
      cleaned.push(value);
    }
  }
  if (cleaned.length === 0 && !sawNone) return { items: [], hasEntry: false };
  return { items: cleaned, hasEntry: true };
}

/**
 * Attempt to parse a complete summary block starting at `lines[firstIdx]`.
 * Returns the parsed `summary` object on success, or `null` if incomplete/invalid.
 */
function parseSummaryBlockAt(lines, firstIdx, permission) {
  const firstHeader = matchHeader(lines[firstIdx].trim());
  if (!firstHeader) return null;

  let expectedType = resolveSummaryType(permission);
  if (expectedType === null) {
    if (READ_ONLY_KEYS.has(firstHeader.key)) expectedType = SUMMARY_TYPES.READ_ONLY;
    else if (IMPLEMENTATION_KEYS.has(firstHeader.key)) expectedType = SUMMARY_TYPES.IMPLEMENTATION;
    else return null;
  }

  const allowedKeys = expectedType === SUMMARY_TYPES.READ_ONLY ? READ_ONLY_KEYS : IMPLEMENTATION_KEYS;
  if (!allowedKeys.has(firstHeader.key)) {
    return null;
  }

  const sections = new Map();
  let currentKey = null;
  let lastLineIdx = firstIdx - 1;

  for (let i = firstIdx; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmedLine = rawLine.trim();

    if (trimmedLine === '') {
      let nextIdx = i + 1;
      while (nextIdx < lines.length && lines[nextIdx].trim() === '') nextIdx++;
      if (nextIdx >= lines.length) break;
      const nextTrimmed = lines[nextIdx].trim();
      const nextHeader = matchHeader(nextTrimmed);
      if (nextHeader && allowedKeys.has(nextHeader.key)) continue;
      if (currentKey && currentKey !== 'VERDICT' && LIST_ITEM_RE.test(lines[nextIdx])) continue;
      break;
    }

    if (/^(?:[-*_]){3,}$/.test(trimmedLine)) break;

    const headerMatch = matchHeader(trimmedLine);
    if (headerMatch) {
      const key = headerMatch.key;
      if (!allowedKeys.has(key) || sections.has(key)) break;
      currentKey = key;
      const inline = headerMatch.inline;
      const bucket = [];
      if (inline) {
        const listInLine = inline.match(LIST_ITEM_RE);
        bucket.push(listInLine ? listInLine[1].trim() : inline);
      }
      sections.set(key, bucket);
      lastLineIdx = i;
      continue;
    }

    if (!currentKey) break;

    if (currentKey === 'VERDICT') {
      const bucket = sections.get('VERDICT');
      if (bucket.length === 0 && !LIST_ITEM_RE.test(rawLine) && !trimmedLine.startsWith('#')) {
        bucket.push(trimmedLine);
        lastLineIdx = i;
        continue;
      }
      break;
    }

    const listMatch = rawLine.match(LIST_ITEM_RE);
    if (listMatch) {
      sections.get(currentKey).push(listMatch[1].trim());
      lastLineIdx = i;
      continue;
    }

    const bucket = sections.get(currentKey);
    if (bucket.length > 0 && /^\s{2,}\S/.test(rawLine)) {
      bucket[bucket.length - 1] = `${bucket[bucket.length - 1]} ${trimmedLine}`;
      lastLineIdx = i;
      continue;
    }

    break;
  }

  const rawBlock = lines.slice(firstIdx, lastLineIdx + 1).join('\n').trim();

  if (expectedType === SUMMARY_TYPES.READ_ONLY) {
    const verdictParts = sections.get('VERDICT') ?? [];
    const verdict = verdictParts.join(' ').trim();
    const findingsRaw = sections.get('FINDINGS');
    if (!verdict || !findingsRaw) return null;
    const findingsNorm = normalizeSectionItems(findingsRaw);
    if (!findingsNorm.hasEntry) return null;
    return {
      type: SUMMARY_TYPES.READ_ONLY,
      verdict,
      findings: findingsNorm.items,
      raw: rawBlock,
    };
  }

  const changedRaw = sections.get('CHANGED');
  const verifiedRaw = sections.get('VERIFIED');
  const unverifiedRaw = sections.get('UNVERIFIED');
  if (!changedRaw || !verifiedRaw || !unverifiedRaw) {
    return null;
  }
  const changedNorm = normalizeSectionItems(changedRaw);
  const verifiedNorm = normalizeSectionItems(verifiedRaw);
  const unverifiedNorm = normalizeSectionItems(unverifiedRaw);
  if (!changedNorm.hasEntry || !verifiedNorm.hasEntry || !unverifiedNorm.hasEntry) {
    return null;
  }

  return {
    type: SUMMARY_TYPES.IMPLEMENTATION,
    changed: changedNorm.items,
    verified: verifiedNorm.items,
    unverified: unverifiedNorm.items,
    raw: rawBlock,
  };
}

/**
 * Parse a worker response's leading summary block.
 * Tolerates leading/trailing whitespace, a short opening preamble (up to
 * `MAX_PREAMBLE_LINES` non-empty lines / `MAX_PREAMBLE_CHARS` chars), and a
 * Markdown code fence wrapping the summary block.
 * Returns `{ summary, summary_missing }`.
 *
 * @param {string} text
 * @param {{ permission?: string | null }} [options]
 */
export function parseWorkerSummary(text, { permission } = {}) {
  if (typeof text !== 'string' || text.trim() === '') {
    return { summary: null, summary_missing: true };
  }

  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');

  let preambleLines = 0;
  let preambleChars = 0;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === '') continue;

    if (FENCE_OPEN_RE.test(trimmed)) {
      const fenced = extractFenceBlock(lines, i);
      if (fenced) {
        let innerFirst = 0;
        while (innerFirst < fenced.innerLines.length && fenced.innerLines[innerFirst].trim() === '') {
          innerFirst++;
        }
        if (innerFirst < fenced.innerLines.length) {
          const parsed = parseSummaryBlockAt(fenced.innerLines, innerFirst, permission);
          if (parsed) return { summary: parsed, summary_missing: false };
        }
      }
      // A non-summary code block before any summary means the response is not
      // leading with a summary block; stop to avoid matching quoted snippets.
      return { summary: null, summary_missing: true };
    }

    if (matchHeader(trimmed)) {
      const parsed = parseSummaryBlockAt(lines, i, permission);
      if (parsed) return { summary: parsed, summary_missing: false };
    }

    preambleLines += 1;
    preambleChars += trimmed.length;
    if (preambleLines > MAX_PREAMBLE_LINES || preambleChars > MAX_PREAMBLE_CHARS) {
      return { summary: null, summary_missing: true };
    }
  }

  return { summary: null, summary_missing: true };
}
