// Pure browser-safe helpers shared by the DSH Crew X client panel and unit tests.
// No React or Node imports.

import type { CommandSpec } from './types';

export interface ReadJsonCopy {
  staleHub: string;
  emptyResponse: (path: string, status: number) => string;
  badJson: (path: string, body: string) => string;
}

/**
 * Error thrown when an HTTP request returns a non-2xx response or an invalid
 * body, always preserving `status`, `ok`, and any parsed JSON payload.
 */
export class HttpResponseError extends Error {
  readonly status: number;
  readonly ok: boolean;
  readonly body: unknown;

  constructor(message: string, status: number, body: unknown = null, ok = false) {
    super(message);
    this.name = 'HttpResponseError';
    this.status = status;
    this.ok = ok;
    this.body = body;
  }
}

export function isAuthStatus(status: number | undefined): boolean {
  return status === 401 || status === 403;
}

export function extractErrorStatus(err: unknown): number | undefined {
  if (err instanceof HttpResponseError) return err.status;
  if (typeof err === 'object' && err !== null && 'status' in err) {
    const s = (err as { status: unknown }).status;
    if (typeof s === 'number' && Number.isInteger(s)) return s;
  }
  return undefined;
}

/**
 * Parse a fetch `Response` while preserving HTTP `status` and `ok`.
 * Non-2xx responses always throw `HttpResponseError` even when the body is a
 * valid JSON envelope (e.g. HTTP 401 `{ message: "Unauthorized" }`).
 */
export async function readJsonResponse<T>(
  res: Response,
  path: string,
  copy: ReadJsonCopy,
): Promise<{ ok: boolean; status: number; data: T }> {
  const status = res.status;
  const text = await res.text();
  if (text === '') {
    const msg = status === 404 || status === 405
      ? `${copy.staleHub} (${path} -> HTTP ${status})`
      : copy.emptyResponse(path, status);
    throw new HttpResponseError(msg, status, null, res.ok);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpResponseError(copy.badJson(path, text.slice(0, 160)), status, text, res.ok);
  }
  if (!res.ok) {
    const detail = parsed && typeof parsed === 'object'
      ? (('error' in parsed && typeof (parsed as { error: unknown }).error === 'string' && (parsed as { error: string }).error.trim() !== '')
        ? (parsed as { error: string }).error
        : ('message' in parsed && typeof (parsed as { message: unknown }).message === 'string' && (parsed as { message: string }).message.trim() !== '')
          ? (parsed as { message: string }).message
          : '')
      : '';
    const msg = detail ? `HTTP ${status}: ${detail}` : `HTTP ${status}`;
    throw new HttpResponseError(msg, status, parsed, false);
  }
  return { ok: true, status, data: parsed as T };
}

function isStrictLoopbackIpv4(host: string): boolean {
  const m = /^127\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(host);
  if (!m) return false;
  return Number(m[1]) <= 255 && Number(m[2]) <= 255 && Number(m[3]) <= 255;
}

export const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F]/u;

/**
 * Validate `hub_url` for the client panel (matching backend M-26 rules):
 * empty string clears the pinned URL; otherwise requires credential-free
 * `http:`/`https:` loopback (`localhost`, strict `127.x.x.x`, or `[::1]`)
 * with no control characters, no wildcard hosts (`0.0.0.0`, `::`, `[::]`),
 * no port `:0`, and no query string, fragment, or backslash.
 */
export function isValidClientHubUrl(value: string): boolean {
  if (typeof value !== 'string') return false;
  if (value === '') return true;
  if (CONTROL_CHARS_RE.test(value)) return false;
  if (value !== value.trim()) return false;
  if (/[\\?#]/.test(value)) return false;
  const protoMatch = /^https?:\/\//i.exec(value);
  if (!protoMatch) return false;
  const rest = value.slice(protoMatch[0].length);
  const authority = rest.split('/', 1)[0];
  if (!authority || /[\s@\\]/.test(authority)) return false;

  let rawHost: string;
  let explicitPort: number | null = null;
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

  let parsed: URL;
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

/** True if a custom CLI command (`string` or `argv[]`) is non-empty. */
export function hasCommand(cmd: CommandSpec | null | undefined): boolean {
  if (typeof cmd === 'string') return cmd.trim() !== '';
  if (Array.isArray(cmd)) {
    return cmd.length > 0 && cmd.every((part) => typeof part === 'string') && cmd[0].trim() !== '';
  }
  return false;
}

/** Format a `string` or `argv[]` command for editing in a text input without corrupting `argv[]`. */
export function formatCommandForInput(cmd: CommandSpec | null | undefined): string {
  if (typeof cmd === 'string') return cmd;
  if (Array.isArray(cmd)) return JSON.stringify(cmd);
  return '';
}

/**
 * Parse a text-input command value into `string` or `argv[]` (`string[]`).
 * Inputs starting with `[` are parsed strictly as JSON string arrays so argv
 * boundaries are preserved accurately.
 */
export function parseCommandFromInput(
  raw: string,
): { ok: true; value: CommandSpec | undefined } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: true, value: undefined };
  if (trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { ok: false, error: 'invalid JSON argv[] array' };
    }
    if (
      !Array.isArray(parsed)
      || parsed.length === 0
      || !parsed.every((part) => typeof part === 'string')
      || (parsed[0] as string).trim() === ''
    ) {
      return { ok: false, error: 'argv[] must be a non-empty array of strings' };
    }
    if ((parsed as string[]).some((part) => CONTROL_CHARS_RE.test(part))) {
      return { ok: false, error: 'argv[] must not contain control characters' };
    }
    return { ok: true, value: parsed as string[] };
  }
  if (CONTROL_CHARS_RE.test(trimmed)) {
    return { ok: false, error: 'command must not contain control characters' };
  }
  return { ok: true, value: trimmed };
}
