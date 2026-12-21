// @ts-check
// WPC14: liveness probing and verified killing of ghost worker processes.
//
// Ghost rows on the jobs board record the pid (and process-group id) of the
// OS process a job ran in. agy/grok CLI workers are independent processes:
// when their dispatching host dies, the process can survive as a true orphan.
// (v0.6.0 retired the standalone DSH runtime: DSH worker jobs run inside a
// Hub now, so only the external CLI shapes below are spawnable here.)
// This module backs the hub endpoints
// (/_dsh/dsh-crew/proc-alive and /_dsh/dsh-crew/proc-kill):
//
//   1. Is pid alive? process.kill(pid, 0) - the same probe the status shard
//      uses for writer liveness (status-shard.mjs writerProcessAlive).
//   2. May we kill pid? A pid copied from a tombstone may have been recycled
//      by an unrelated process since the job died, so the kill path reads the
//      process command line (ps/CIM) and refuses unless it matches a process
//      shape this plugin actually spawns. Verified shapes (not guessed):
//        - agy: `.../agy --print <task> --output-format stream-json
//          --dangerously-skip-permissions --mode accept-edits --print-timeout Ns ...`
//          (worker-profiles.mjs cli: 'agy' + cli-workers.mjs buildArgs; the
//          binary is a native Mach-O executable at ~/.local/bin/agy here).
//        - grok: `.../grok -p <task> --output-format streaming-messages-json
//          --include-partial-messages --permission-mode bypassPermissions ...`
//          (same two sources; native binary at ~/.local/bin/grok here).
//        - node/node.exe wrapping an unwrapped agy/grok CLI entry point script:
//          the same CLI markers must appear in the command line.
//        - Windows PowerShell shim: pnpm/npm wraps a bin as a `.ps1` launched by
//          `powershell.exe/pwsh -File ...\agy.ps1` (or `grok.ps1`) with the
//          same per-CLI markers. Only the -File shape counts: an inline
//          -Command payload is arbitrary user code, never a shape this plugin
//          spawns.
//
// On win32 a pgid request cannot become kill(-pgid): Windows has no POSIX
// process groups. It is degraded - after the same command-line verification -
// to a pid-scoped SIGTERM followed by a taskkill /T tree sweep, and reports
// degradedFromGroupKill so callers can surface that no group kill happened.
//
// Refusals follow the origin-guard style: a code, a reason and a readable
// multi-line message (zh/en via i18n.mjs, adopted per request by the hub).

import { execFile } from 'node:child_process';
import { tr } from './i18n.mjs';
import { readProcessCommand } from './process-info.mjs';

/** SIGTERM -> SIGKILL grace window for the kill path. */
export const PROC_KILL_GRACE_MS = 3_000;

/** Positive-integer pid/pgid validation; returns the number or null. */
export function parsePid(value) {
  let n;
  if (typeof value === 'number') {
    n = value;
  } else if (typeof value === 'string' && /^\d+$/.test(value)) {
    n = Number(value);
  } else {
    return null;
  }
  if (!Number.isSafeInteger(n) || n <= 0 || n > 0x7fffffff) return null;
  return n;
}

/** Whether pid refers to a process that exists right now. Never throws. */
export function procAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err?.code === 'ESRCH') return false;
    return err?.code === 'EPERM'; // exists, owned elsewhere
  }
}

/** Readable refusal: code + localized message + optional facts. */
export class ProcKillRefused extends Error {
  /**
   * @param {string} code
   * @param {string} zh
   * @param {string} en
   * @param {Record<string, any>} [extra]
   */
  constructor(code, zh, en, extra = {}) {
    super(tr(zh, en));
    this.name = 'ProcKillRefused';
    this.code = code;
    /** @type {number | undefined} */
    this.pid = undefined;
    /** @type {number | undefined} */
    this.pgid = undefined;
    /** @type {string | undefined} */
    this.command = undefined;
    Object.assign(this, extra);
  }
}

/**
 * The command line of pid via POSIX ps or Windows CIM.
 * Returns { ok: true, command } or { ok: false, reason } where reason is
 * 'no-such-process' (ps found nothing / exited 1) or 'ps-failed' (cannot
 * read - refusing to kill without verification is the caller's job).
 * `run` is injectable so the verify script can exercise the logic without ps.
 */
export function procCommand(pid, run) {
  if (run === undefined) return readProcessCommand(pid);
  // Preserve the injected ps seam used by the existing POSIX verification.
  try {
    const command = String(run(['-p', String(pid), '-o', 'command=']) ?? '').trim();
    if (!command) return { ok: false, reason: 'no-such-process' };
    return { ok: true, command };
  } catch (err) {
    if (err?.status === 1) return { ok: false, reason: 'no-such-process' };
    return { ok: false, reason: 'ps-failed', detail: err?.message ?? String(err) };
  }
}

/**
 * Split a command line into tokens with start offsets so callers can inspect
 * individual arguments and also slice the exact remainder after a script path.
 * Supports double-quoted and single-quoted tokens.
 */
function tokenizeCommand(cmd) {
  const tokens = [];
  const re = /\s*(?:"([^"]*)"|'([^']*)'|([^\s]+))/g;
  let m;
  while ((m = re.exec(cmd)) !== null) {
    tokens.push({
      value: m[1] ?? m[2] ?? m[3] ?? '',
      end: re.lastIndex,
    });
  }
  return tokens;
}

function pathSegments(p) {
  return String(p ?? '').split(/[\\/]+/).filter(Boolean).map((s) => s.toLowerCase());
}

/** True when a node entrypoint script path genuinely identifies agy or grok CLI. */
function classifyNodeWorkerScript(scriptPath) {
  const segs = pathSegments(scriptPath);
  if (segs.length === 0) return null;
  const base = segs[segs.length - 1];
  const dir1 = segs.length >= 2 ? segs[segs.length - 2] : '';
  const dir2 = segs.length >= 3 ? segs[segs.length - 3] : '';
  for (const name of ['agy', 'grok']) {
    if (base === name || base === `${name}.js` || base === `${name}.mjs` || base === `${name}.cjs`) {
      return name;
    }
    const genericEntry = /^(?:bin|cli|index|main)\.(?:js|mjs|cjs)$/.test(base);
    if (genericEntry && (dir1 === name || ((dir1 === 'bin' || dir1 === 'lib' || dir1 === 'dist') && dir2 === name))) {
      return name;
    }
  }
  return null;
}

function hasCliMarker(kind, rest, cmdWrapped = false) {
  const normalized = cmdWrapped
    ? rest.replace(/\^+"/g, '"').replace(/\^([()%!^<>&|])/g, '$1')
    : rest;
  if (kind === 'agy') {
    return /--output-format(?:=|\s+)(?:"stream-json"|stream-json\b)/.test(normalized)
      || /"--output-format"\s+"?stream-json"?/.test(normalized);
  }
  if (kind === 'grok') return /streaming-messages-json\b|--include-partial-messages\b/.test(normalized);
  return false;
}

/** Node flags that consume the next argv token (not the entrypoint script). */
const NODE_VALUE_FLAGS = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader',
  '--conditions', '-c', '--input-type', '--cpu-prof-dir', '--cpu-prof-name',
  '--heap-prof-dir', '--heap-prof-name', '--diagnostic-dir', '--report-dir',
  '--report-filename', '--redirect-warnings', '--title', '--openssl-config',
]);

/** Node inline evaluation flags — never a CLI worker script invocation. */
const NODE_INLINE_FLAGS = new Set(['-e', '--eval', '-p', '--print', '-pe', '-ep', '-i', '--interactive']);

/** PowerShell parameter-less flags allowed before -File. */
const PS_SWITCH_FLAGS = new Set([
  'nologo', 'nol', 'noprofile', 'nop', 'noninteractive', 'noni', 'sta', 'mta', 'noexit', 'noe',
]);

/** PowerShell safe value-taking flags allowed before -File. */
const PS_VALUE_FLAGS = new Set([
  'ep', 'ex', 'exe', 'exec', 'execu', 'execut', 'executi', 'executio', 'execution',
  'executionp', 'executionpo', 'executionpol', 'executionpoli', 'executionpolic', 'executionpolicy',
  'w', 'windowstyle', 'if', 'inputformat', 'of', 'outputformat', 'v', 'version',
]);

/**
 * Whether a command line matches a process shape this plugin spawns.
 * The executable (first token's basename) AND a stable per-backend argument
 * marker must both match; the pid-recycling case (an unrelated process that
 * happens to share the binary name) then still refuses.
 */
export function isWorkerCommand(command, depth = 0) {
  if (depth > 1 || typeof command !== 'string' || command.trim() === '') return false;
  const cmd = command.trim();
  const tokens = tokenizeCommand(cmd);
  if (tokens.length === 0) return false;
  const first = tokens[0].value;
  const base = (first.split('/').pop() ?? '').split('\\').pop().toLowerCase();
  const restAfterFirst = cmd.slice(tokens[0].end);

  if (base === 'node' || base === 'node.exe') {
    // Unwrapped CLI entry script: node .../agy/bin.js --print x --output-format stream-json
    // Require the actual entrypoint argument (not a parent workspace directory)
    // to be agy/grok CLI, and check CLI markers only in the script's arguments.
    let i = 1;
    while (i < tokens.length) {
      const tok = tokens[i].value;
      const lower = tok.toLowerCase();
      if (tok === '--') { i += 1; break; }
      if (!tok.startsWith('-')) break;
      const eq = lower.indexOf('=');
      const flagName = eq >= 0 ? lower.slice(0, eq) : lower;
      if (NODE_INLINE_FLAGS.has(flagName)) return false;
      if (eq < 0 && NODE_VALUE_FLAGS.has(flagName)) {
        i += 2;
      } else {
        i += 1;
      }
    }
    if (i >= tokens.length) return false;
    const kind = classifyNodeWorkerScript(tokens[i].value);
    if (!kind) return false;
    return hasCliMarker(kind, cmd.slice(tokens[i].end));
  }
  if (base === 'agy' || base === 'agy.exe' || (depth > 0 && (base === 'agy.cmd' || base === 'agy.bat'))) {
    // agy --print <task> --output-format stream-json --dangerously-skip-permissions ...
    return hasCliMarker('agy', restAfterFirst, depth > 0);
  }
  if (base === 'grok' || base === 'grok.exe' || (depth > 0 && (base === 'grok.cmd' || base === 'grok.bat'))) {
    // grok -p <task> --output-format streaming-messages-json --include-partial-messages ...
    return hasCliMarker('grok', restAfterFirst, depth > 0);
  }
  if (base === 'powershell' || base === 'powershell.exe' || base === 'pwsh' || base === 'pwsh.exe') {
    // Windows pnpm/npm .ps1 shim launching an external CLI:
    // powershell.exe ... -File ...\agy.ps1 ... --output-format stream-json
    // powershell.exe ... -File ...\grok.ps1 ... --output-format streaming-messages-json
    //
    // Only the -File shape is a shim. Inline flags (-c/-co/-command, -e/-ec/-enc/
    // -encodedcommand, /c, /e, ...) and positional scripts before -File are all
    // rejected as arbitrary code.
    let i = 1;
    while (i < tokens.length) {
      const tok = tokens[i].value;
      if (!tok.startsWith('-') && !tok.startsWith('/')) {
        // Positional inline command before -File.
        return false;
      }
      const rawFlag = tok.slice(1).toLowerCase();
      const colonIdx = rawFlag.indexOf(':');
      const flagName = colonIdx >= 0 ? rawFlag.slice(0, colonIdx) : rawFlag;
      if (flagName === 'file') {
        let scriptPath = '';
        let argsRest = '';
        if (colonIdx >= 0) {
          scriptPath = tok.slice(1 + colonIdx + 1).trim();
          argsRest = cmd.slice(tokens[i].end);
        } else {
          if (i + 1 >= tokens.length) return false;
          scriptPath = tokens[i + 1].value.trim();
          argsRest = cmd.slice(tokens[i + 1].end);
        }
        const scriptBase = (scriptPath.split('/').pop() ?? '').split('\\').pop().toLowerCase();
        if (scriptBase === 'agy' || scriptBase === 'agy.ps1') return hasCliMarker('agy', argsRest);
        if (scriptBase === 'grok' || scriptBase === 'grok.ps1') return hasCliMarker('grok', argsRest);
        return false;
      }
      if (PS_SWITCH_FLAGS.has(flagName)) {
        i += 1;
        continue;
      }
      if (PS_VALUE_FLAGS.has(flagName)) {
        i += colonIdx >= 0 ? 1 : 2;
        continue;
      }
      // Reject -c/-co/.../-command, -e/-ec/-enc/.../-encodedcommand, and any
      // other unknown flag before -File.
      return false;
    }
    return false;
  }
  if (depth === 0 && (base === 'cmd' || base === 'cmd.exe')) {
    // Windows win-spawn .cmd/.bat fallback: cmd.exe /d /s /c ""...\agy.cmd" ..."
    let i = 1;
    while (i < tokens.length) {
      const lower = tokens[i].value.toLowerCase();
      if (lower === '/d' || lower === '/s' || lower === '/q' || lower === '/a' || lower === '/u'
        || lower === '/v:on' || lower === '/v:off') {
        i += 1;
        continue;
      }
      if (lower === '/c') {
        let inner = cmd.slice(tokens[i].end).trim();
        // Strip one outer pair of quotes added by cmd.exe /s /c "<line>".
        if (inner.length >= 2 && inner.startsWith('"') && inner.endsWith('"')) {
          inner = inner.slice(1, -1).trim();
        }
        if (!inner) return false;
        return isWorkerCommand(inner, depth + 1);
      }
      return false;
    }
    return false;
  }
  return false;
}

const NOT_A_WORKER_ZH = (pid, command) =>
  '拒绝杀死 pid ' + pid + '：其命令行不匹配任何 dsh-crew 工作进程特征（该 pid 可能已被系统回收复用）。\n' +
  '命令行：' + command + '\n' +
  '可杀特征：agy（…--output-format stream-json…）、grok（…streaming-messages-json…）、' +
  '未加壳的 node agy/grok CLI 脚本、' +
  'Windows PowerShell shim（powershell/pwsh -File …agy.ps1/grok.ps1… + 对应 CLI 标记）。';

const NOT_A_WORKER_EN = (pid, command) =>
  'Refusing to kill pid ' + pid + ': its command line matches no process shape dsh-crew spawns (the pid may have been recycled).\n' +
  'command: ' + command + '\n' +
  'Accepted shapes: agy (…--output-format stream-json…), grok (…streaming-messages-json…), ' +
  'unwrapped node agy/grok CLI scripts, ' +
  'Windows PowerShell shim (powershell/pwsh -File …agy.ps1/grok.ps1… plus the matching CLI marker).';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Windows process-tree termination via taskkill (best effort, async so it
 * never blocks the event loop).
 * When force=false sends a graceful tree close (`taskkill /T /PID <pid>`).
 * When force=true forcefully kills the tree (`taskkill /T /F /PID <pid>`).
 * Returns true when taskkill exited 0, false on any failure. Never throws.
 */
function runTaskkill(pid, force = false) {
  const args = ['/T', ...(force ? ['/F'] : []), '/PID', String(pid)];
  return new Promise((resolve) => {
    try {
      execFile('taskkill', args, { windowsHide: true, timeout: 5_000 }, (err) => {
        resolve(!err);
      });
    } catch {
      resolve(false);
    }
  });
}

/**
 * Verified kill of a recorded worker process. Verifies the command line
 * BEFORE signalling; SIGTERMs the pid, then after ~3s of grace anything still
 * alive is escalated:
 *   - POSIX with a pgid: kill(-pgid) - the whole group dies at once.
 *   - win32 with a pgid: Windows has no POSIX process groups, so the request
 *     is DEGRADED instead of refused (`degradedFromGroupKill: true`,
 *     `group: false`, `pgid: null`): the same command-line verification still
 *     runs first, then SIGTERM, then a taskkill /T tree cleanup, then SIGKILL.
 * Throws ProcKillRefused on invalid input, an unreadable/gone process or a
 * non-worker command line. `ps` / `kill` / `alive` / `taskkill` are injectable
 * for tests: the taskkill shell-out only runs on a fully real call (no injected
 * `kill` or `alive`) or through an explicit `taskkill` stub, so a unit test
 * driving mock pids through `kill`/`alive` never reaches the host. On the
 * degraded win32 path `signal` names the escalation stage reached ('SIGKILL'
 * once the grace window expired, whether taskkill or SIGKILL did the work).
 */
export async function killWorkerProcess({
  pid,
  pgid,
  graceMs = PROC_KILL_GRACE_MS,
  ps = undefined,
  kill = undefined,
  alive = undefined,
  taskkill = undefined,
  platform = process.platform,
}) {
  if (parsePid(pid) === null) {
    throw new ProcKillRefused('bad-pid', 'pid 必须是正整数', 'pid must be a positive integer');
  }
  const groupKill = pgid !== undefined && pgid !== null;
  if (groupKill && (parsePid(pgid) === null || pgid !== pid)) {
    throw new ProcKillRefused(
      'pgid-mismatch',
      'pgid ' + pgid + ' 与 pid ' + pid + ' 不一致 — 拒绝整组杀死（dsh-crew 只会记录 pgid === pid 的进程组）',
      'pgid ' + pgid + ' does not match pid ' + pid + ' — refusing the group kill (dsh-crew only ever records pgid === pid)',
      { pid, pgid },
    );
  }
  // WPC14/WPC-15: win32 has no POSIX process groups, so a pgid request used to
  // be a hard refusal. It is now a verified degradation: the command-line check
  // below still runs (a recycled pid is still refused as not-a-worker), and the
  // kill goes pid-scoped with a taskkill /T tree sweep in the escalation.
  const degradedFromGroupKill = groupKill && platform === 'win32';
  const effectiveGroupKill = groupKill && !degradedFromGroupKill;
  const realKillPath = typeof kill !== 'function';
  const killFn = realKillPath ? process.kill.bind(process) : kill;
  const target = effectiveGroupKill ? -pgid : pid;
  const result = (fields) => ({
    ok: true,
    killed: true,
    alreadyGone: false,
    pid,
    pgid: effectiveGroupKill ? pgid : null,
    signal: 'SIGTERM',
    group: effectiveGroupKill,
    degradedFromGroupKill,
    command: '',
    ...fields,
  });

  const info = procCommand(pid, ps);
  if (!info.ok) {
    if (info.reason === 'no-such-process') {
      throw new ProcKillRefused('no-such-process', '进程 ' + pid + ' 不存在', 'no such process: ' + pid, { pid });
    }
    throw new ProcKillRefused(
      info.reason,
      '无法读取进程 ' + pid + ' 的命令行（' + info.detail + '）— 未经校验拒绝杀死',
      'could not read the command line of pid ' + pid + ' (' + info.detail + ') — refusing to kill without verification',
      { pid },
    );
  }
  if (!isWorkerCommand(info.command)) {
    throw new ProcKillRefused('not-a-worker', NOT_A_WORKER_ZH(pid, info.command), NOT_A_WORKER_EN(pid, info.command), {
      pid,
      command: info.command,
    });
  }

  const useTaskkill = platform === 'win32' &&
    (typeof taskkill === 'function' || (typeof kill !== 'function' && typeof alive !== 'function'));
  const callTaskkill = async (force) => {
    try {
      return typeof taskkill === 'function' ? Boolean(await taskkill(pid, { force })) : await runTaskkill(pid, force);
    } catch {
      return false;
    }
  };

  let signal = 'SIGTERM';
  const stillAlive = typeof alive === 'function'
    ? () => alive(target)
    : () => {
      try { killFn(target, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
    };

  if (useTaskkill) {
    // Windows: NEVER call process.kill(pid, 'SIGTERM') first — Node maps it to
    // TerminateProcess which kills only the root and leaks the child tree.
    // Send graceful `taskkill /T /PID <pid>` first instead.
    const gracefulOk = await callTaskkill(false);
    if (!gracefulOk && !stillAlive()) {
      return result({ killed: false, alreadyGone: true, signal: 'none', command: info.command });
    }
  } else {
    try {
      killFn(target, 'SIGTERM');
    } catch (err) {
      if (err?.code === 'ESRCH') {
        return result({ killed: false, alreadyGone: true, signal: 'none', command: info.command });
      }
      throw new ProcKillRefused(
        'signal-failed',
        '向 pid ' + pid + ' 发送 SIGTERM 失败：' + (err?.message ?? err),
        'failed to signal pid ' + pid + ' with SIGTERM: ' + (err?.message ?? err),
        { pid },
      );
    }
  }

  // Grace: poll the target's existence; escalate whatever survives. For a
  // group kill, kill(-pgid, 0) answers for the WHOLE group (ESRCH only when
  // no member remains), so stragglers are caught too.
  const deadline = Date.now() + graceMs;
  while (stillAlive() && Date.now() < deadline) await sleep(200);
  if (stillAlive()) {
    // Re-verify the command line before escalating to SIGKILL / taskkill /F to
    // guard against PID reuse during the grace window.
    const recheck = procCommand(pid, ps);
    if (!recheck.ok) {
      if (recheck.reason === 'no-such-process') {
        return result({ killed: true, signal, command: info.command });
      }
      throw new ProcKillRefused(
        recheck.reason,
        '升级强杀前无法重新读取进程 ' + pid + ' 的命令行（' + recheck.detail + '）— 拒绝升级以避免误杀复用 PID',
        'could not re-verify the command line of pid ' + pid + ' before escalating (' + recheck.detail + ') — refusing to escalate',
        { pid },
      );
    }
    if (!isWorkerCommand(recheck.command)) {
      throw new ProcKillRefused(
        'not-a-worker',
        NOT_A_WORKER_ZH(pid, recheck.command),
        NOT_A_WORKER_EN(pid, recheck.command),
        { pid, command: recheck.command },
      );
    }
    signal = 'SIGKILL';
    const treeKilled = useTaskkill ? await callTaskkill(true) : false;
    if (!treeKilled) {
      try { killFn(target, 'SIGKILL'); } catch { /* raced with exit */ }
    }
  }
  return result({ signal, command: info.command });
}
