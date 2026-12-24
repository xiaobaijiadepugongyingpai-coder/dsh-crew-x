// @ts-check
// Dispatch validation, atomic cwd-lock reservation, persistent turn orchestration,
// single/escalation execution, and batch dispatch/wait coordination for dsh_swarm_worker.
//
// L-28: decomposed into cohesive pure/runner modules under src/mcp/:
//   - dispatch-helpers.mjs  (watch_cmd, payloads, wait-failure envelope, validators)
//   - dispatch-validate.mjs (Phase 0 validation, CLI permission ceiling, M-03/M-06)
//   - dispatch-runners.mjs  (persistent/single/batch/escalation runners)

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { hub, getLastProbeDiagnostics } from '../hub-client.mjs';
import { jobView } from '../jobs.mjs';
import { readInheritedOrigin, extendOrigin, DEFAULT_ORIGIN_DEPTH_LIMIT } from '../origin-guard.mjs';
import { acquireCwdLockWithSelfHeal, CwdLockError } from '../cwd-lock.mjs';
import { detectOrchestrator } from '../process-info.mjs';
import {
  DEFAULT_INLINE_MAX_CHARS,
  PARTIAL_RESULT_PREVIEW_LIMIT,
  offloadWorkerResult,
  resolveOffloadLimits,
  shouldOffloadResult,
} from '../result-offload.mjs';
import { parseWorkerSummary } from '../summary-parser.mjs';
import { readGlobalConfig } from '../config-store.mjs';
import { configuredBindings, formatAllowedBindings } from '../tier-binding.mjs';
import {
  MAX_POLL_SLICE_SECONDS,
  buildHubPayload,
  buildWatchCommand,
  hubFields,
  resultOptionsFor,
  sanitizeInlineMaxChars,
} from './dispatch-helpers.mjs';
import { hasWorkerName, validateDispatchItems } from './dispatch-validate.mjs';
import {
  escalateFlashFailureToPro,
  runAllHubBatchWait,
  runMixedBatchWait,
  runOnceJob,
  runPersistentTurn,
  startLocalWorkerJob,
} from './dispatch-runners.mjs';

/** @typedef {import('../types.js').GlobalConfig} GlobalConfig */
/** @typedef {import('../types.js').JobView} JobView */
/** @typedef {import('../types.js').SessionConfig} SessionConfig */

export { MAX_POLL_SLICE_SECONDS };

// Resolve scripts/dsh-watch.mjs cleanly whether running unbundled from src/mcp/
// or bundled into lib/server.mjs.
function defaultWatchScript() {
  const bundledCandidate = fileURLToPath(new URL('../scripts/dsh-watch.mjs', import.meta.url));
  if (existsSync(bundledCandidate)) return bundledCandidate;
  return fileURLToPath(new URL('../../scripts/dsh-watch.mjs', import.meta.url));
}

// Which orchestrator spawned this MCP server — stamped on every job.
export const ORCHESTRATOR = detectOrchestrator();

// Origin chain inherited from whoever spawned this crew instance (WPC9).
export const INHERITED_ORIGIN = readInheritedOrigin(process.env);

// Stable refusal prose & codes for opt-in persistent sessions.
export const PERSISTENT_SESSIONS_DISABLED = 'persistent sessions are disabled: turn them on with dsh_worker_config({ persistent_sessions: true }) (or the DSH settings panel) and retry. Persistent sessions require the DSH hub.';
export const INVALID_PERSISTENT_ARGS = 'invalid persistent arguments: pass EITHER persistent: true for the first turn (which creates the session) OR a non-empty session_id for later turns, never both, and never an empty session_id — an empty id is a resumption request with nothing to resume, so it is refused instead of quietly running a cold one-shot task.';
export const PERSISTENT_CLI_UNSUPPORTED = 'persistent sessions are not supported for external CLI workers (worker=...): those run a one-shot CLI process with no DSH session to reuse. Omit worker= or leave persistent/session_id unset.';
export const PERSISTENT_STANDALONE_UNSUPPORTED = 'persistent sessions need the DSH hub, which is not reachable. Start DSH Desktop / a DSH Web Hub (or enable hub_auto_start: true with hub_target: "auto" or "web" via dsh_worker_config), or use a one-shot dispatch.';
export const PERSISTENT_ASYNC_UNSUPPORTED = 'persistent sessions are not supported with wait:false: async fan-out always runs one-shot tasks, so a requested session would be unusable. Omit persistent/session_id, or use dsh_swarm_worker with wait:true and persistent:true for a reusable session.';

/**
 * @param {unknown} obj
 * @returns {{ content: Array<{ type: 'text', text: string }> }}
 */
export function text(obj) {
  return { content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] };
}

/**
 * L-10: uniform MCP error response with `isError: true`.
 * @param {unknown} obj
 * @returns {{ content: Array<{ type: 'text', text: string }>, isError: true }}
 */
export function errorText(obj) {
  return { ...text(obj), isError: true };
}

/** A refusal that carries its machine-readable code next to the prose (always `isError: true`). */
export function codedRefusal(message, code, extra = {}) {
  return errorText({ error: message, code, ...extra });
}

export function hasSessionIdArg(value) {
  return value !== undefined && value !== null;
}

export function sessionIdArgOf(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

export function persistentRequested({ persistent, sessionIdArg }) {
  return persistent === true || hasSessionIdArg(sessionIdArg);
}

export function checkPersistentArgs({ persistent, sessionIdArg, sessionId, persistentSessionsEnabled }) {
  if (!persistentSessionsEnabled) return codedRefusal(PERSISTENT_SESSIONS_DISABLED, 'PERSISTENT_SESSIONS_DISABLED');
  if ((typeof persistent === 'boolean' && hasSessionIdArg(sessionIdArg)) || (hasSessionIdArg(sessionIdArg) && sessionId === null)) {
    return codedRefusal(INVALID_PERSISTENT_ARGS, 'INVALID_PERSISTENT_ARGS');
  }
  return null;
}

export function modelNotAllowedRefusal(binding, globalConfig, extra = {}) {
  const allowed = configuredBindings(globalConfig);
  return {
    error: `model route ${binding?.provider ?? '(none)'}/${binding?.model ?? '(none)'} is not configured for dsh-crew-x workers; allowed routes: ${formatAllowedBindings(globalConfig).join(', ') || '(none)'}`,
    code: 'MODEL_NOT_ALLOWED',
    requested: binding,
    allowed_bindings: allowed,
    ...extra,
  };
}

/**
 * Hub-side watchdog budget for ONE persistent turn, derived from the caller's
 * own `timeout_seconds` with a max(120s, 10%) margin so it never fires early.
 */
export function persistentTurnWatchdogMs(timeoutSeconds) {
  const seconds = Number(timeoutSeconds);
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  const marginMs = Math.max(120_000, Math.round(seconds * 0.1) * 1000);
  return Math.round(seconds * 1000) + marginMs;
}

function originRefusal(res) {
  return errorText({ error: `dispatch refused by origin guard: ${res.error.reason}`, ...res.error });
}

function dispatchDisabled() {
  return errorText({
    error: 'worker dispatch is disabled for this session (set via dsh_worker_config). Report this to the user instead of doing the task yourself.',
  });
}

const settledReportTimestamps = new Map();

/**
 * @param {JobView} view
 * @param {{ inline_limit?: number, inline_max_chars?: number, full_reply?: boolean, sessionConfig?: Partial<SessionConfig> }} [options]
 */
export function finalizeWorkerResult(view, { inline_limit, inline_max_chars, full_reply, sessionConfig } = {}) {
  if (!view || typeof view !== 'object' || view.status === 'running' || !view.id) return view;
  // L-05: sanitize manually-edited invalid inline_max_chars so post-success
  // formatting never throws RangeError.
  const rawInlineMaxChars = inline_max_chars !== undefined
    ? inline_max_chars
    : (inline_limit !== undefined ? undefined : sessionConfig?.inline_max_chars);
  const effectiveInlineMaxChars = sanitizeInlineMaxChars(rawInlineMaxChars);
  const reportDir = sessionConfig?.report_dir ?? '';
  const dirKey = `${view.id}\0${reportDir}`;
  let now = settledReportTimestamps.get(dirKey);
  if (!now) {
    if (settledReportTimestamps.size >= 500) {
      settledReportTimestamps.delete(settledReportTimestamps.keys().next().value);
    }
    now = new Date();
    settledReportTimestamps.set(dirKey, now);
  }
  if (typeof view.report_path === 'string' && view.report_path.trim() !== '') {
    const out = { ...view };
    const rawResult = typeof view.result === 'string' ? view.result : (view.result == null ? '' : String(view.result));
    // Rescue valid summary blocks when an older running Hub process reported
    // summary_missing: true (e.g., short opening preamble before VERDICT/CHANGED).
    if (out.summary_missing === true && rawResult.trim() !== '') {
      const reparsed = parseWorkerSummary(rawResult, { permission: view.permission });
      if (!reparsed.summary_missing && reparsed.summary) {
        out.summary = reparsed.summary;
        out.summary_missing = false;
      }
    }
    if (full_reply === true || effectiveInlineMaxChars === -1) return out;
    if (view.status === 'done') {
      if (shouldOffloadResult({ result: rawResult, tokens: view.tokens, inlineLimit: inline_limit, inlineMaxChars: effectiveInlineMaxChars, fullReply: full_reply })) {
        delete out.result;
      }
      return out;
    }
    let positiveCharCap;
    if (effectiveInlineMaxChars > 0) positiveCharCap = effectiveInlineMaxChars;
    else if (effectiveInlineMaxChars === 0) positiveCharCap = DEFAULT_INLINE_MAX_CHARS;
    else if (inline_limit !== undefined && inline_limit !== null) positiveCharCap = resolveOffloadLimits(inline_limit).charLimit;
    else positiveCharCap = DEFAULT_INLINE_MAX_CHARS;
    const previewCap = Math.min(positiveCharCap, PARTIAL_RESULT_PREVIEW_LIMIT);
    if (typeof out.result === 'string' && out.result.length > previewCap) {
      out.result = `${out.result.slice(0, previewCap)}… [truncated; see report_path / report_index]`;
    }
    return out;
  }
  return offloadWorkerResult(view, {
    inlineLimit: inline_limit,
    inlineMaxChars: effectiveInlineMaxChars,
    fullReply: full_reply,
    reportDir,
    now,
  });
}

/**
 * Create the `dsh_swarm_worker` dispatch handler bound to session config and
 * the MCP server's hub router.
 *
 * @param {{
 *   getSessionConfig: () => SessionConfig,
 *   syncSessionConfig: () => SessionConfig,
 *   hubRouter: any,
 *   sharedKeys: string[],
 *   watchScript?: string,
 *   allowedBindingsHelper?: (binding: any, globalConfig: GlobalConfig, extra?: Record<string, any>) => any,
 * }} options
 * @returns {(args: Record<string, any>) => Promise<{ content: Array<{ type: 'text', text: string }>, isError?: boolean }>}
 */
export function createSwarmDispatcher({
  getSessionConfig,
  syncSessionConfig,
  hubRouter,
  sharedKeys,
  watchScript = defaultWatchScript(),
  allowedBindingsHelper,
}) {
  const bindingRefusal = (binding, globalConfig, extra = {}) => (
    allowedBindingsHelper
      ? allowedBindingsHelper(binding, globalConfig, extra)
      : modelNotAllowedRefusal(binding, globalConfig, extra)
  );

  async function acquireDispatchLock({ cwd, backend, mode, allowConcurrent }) {
    return acquireCwdLockWithSelfHeal({
      cwd,
      jobId: null,
      backend,
      mode,
      startedAt: new Date().toISOString(),
      allowConcurrent,
      isHolderStale: hubRouter.holderIsStale,
    });
  }

  return async function dispatchSwarmWorker(args) {
    const hasTask = args.task !== undefined;
    const hasTasks = args.tasks !== undefined;
    if (hasTask === hasTasks || (hasTasks && args.tasks.length === 0)) {
      return codedRefusal('pass exactly one of task (a non-empty string) or tasks (a non-empty array)', 'INVALID_SWARM_ARGS');
    }

    const batch = hasTasks;
    const hasPersistentFields = (value) => Object.hasOwn(value ?? {}, 'persistent') || Object.hasOwn(value ?? {}, 'session_id');
    const topPersistentFields = hasPersistentFields(args);
    if (batch && (topPersistentFields || args.tasks.some(hasPersistentFields))) {
      return codedRefusal('persistent and session_id are only valid for one blocking task, never tasks[] or a task item', 'PERSISTENT_BATCH_UNSUPPORTED');
    }
    if (!batch && args.wait === false && topPersistentFields) {
      return codedRefusal(PERSISTENT_ASYNC_UNSUPPORTED, 'PERSISTENT_ASYNC_UNSUPPORTED');
    }

    let sessionConfig = syncSessionConfig();
    if (!sessionConfig.enabled) return dispatchDisabled();

    const wait = args.wait ?? (args.persistent === true || hasSessionIdArg(args.session_id));
    const sessionIdArg = batch ? undefined : args.session_id;
    const sessionId = sessionIdArgOf(sessionIdArg);
    const persistentMode = !batch && persistentRequested({ persistent: args.persistent, sessionIdArg });
    if (persistentMode) {
      const refused = checkPersistentArgs({
        persistent: args.persistent,
        sessionIdArg,
        sessionId,
        persistentSessionsEnabled: sessionConfig.persistent_sessions,
      });
      if (refused) return refused;
      if (hasWorkerName(args.worker)) return codedRefusal(PERSISTENT_CLI_UNSUPPORTED, 'PERSISTENT_CLI_UNSUPPORTED');
    }

    const globalConfig = readGlobalConfig();
    sessionConfig = syncSessionConfig();
    const rawItems = batch ? args.tasks : [{ ...args, tasks: undefined, wait: undefined, persistent: undefined, session_id: undefined }];

    // Phase 0: pure in-memory validation for the whole batch.
    const validation = validateDispatchItems({
      args,
      rawItems,
      batch,
      sharedKeys,
      sessionConfig,
      globalConfig,
      codedRefusal,
      errorText,
      bindingRefusal,
    });
    if (validation.refusal) return validation.refusal;
    const validatedItems = validation.items;

    // L-05: run origin-guard checks BEFORE triggering any managed Hub cold boot.
    const depthLimit = sessionConfig.origin_depth_limit ?? DEFAULT_ORIGIN_DEPTH_LIMIT;
    const withOrigins = [];
    for (const validated of validatedItems) {
      const backend = validated.worker ? validated.profile.backend : 'hub';
      const mode = validated.worker ? 'cli' : 'hub';
      const origin = extendOrigin({ inherited: INHERITED_ORIGIN, backend, cwd: validated.workDir, source: ORCHESTRATOR, depthLimit });
      if (!origin.ok) return originRefusal(origin);
      withOrigins.push({ ...validated, origin: origin.origin, backend, mode, lock: null });
    }

    const needsDshMode = withOrigins.some((item) => !item.worker);
    const sessionPinned = persistentMode && sessionId !== null && hubRouter.hasSessionRoute(sessionId);
    let activeHub = null;
    if (needsDshMode) {
      activeHub = await hubRouter.resolveDispatchHub(sessionId, sessionPinned);
      if (!activeHub) {
        const diagnostics = getLastProbeDiagnostics();
        if (persistentMode) {
          return codedRefusal(
            PERSISTENT_STANDALONE_UNSUPPORTED,
            'PERSISTENT_STANDALONE_UNSUPPORTED',
            diagnostics.length > 0 ? { hub_diagnostics: diagnostics } : {},
          );
        }
        const guidanceMsg = 'DSH worker dispatch needs a Hub, but no DSH hub is reachable. Start DSH Desktop or a DSH Web Hub and retry; OR enable hub_auto_start: true (with hub_target: "auto" or "web") via dsh_worker_config so the next dispatch may auto-start a Managed Web Hub; OR dispatch a CLI worker with worker: "agy" or "grok", which needs no Hub.';
        return codedRefusal(guidanceMsg, 'HUB_UNAVAILABLE', {
          mode: sessionConfig.mode,
          hub_target: sessionConfig.hub_target,
          hub_auto_start: sessionConfig.hub_auto_start,
          ...(diagnostics.length > 0 ? { hub_diagnostics: diagnostics } : {}),
        });
      }
    }

    let targetClient = activeHub ? hub.forBase(activeHub.url) : null;
    const bindHub = (hubInfo) => {
      activeHub = hubInfo;
      targetClient = hubInfo ? hub.forBase(hubInfo.url) : null;
      return hubInfo;
    };
    const runWithFreshTarget = (fn) => hubRouter.runWithDrainingRetry(
      { initialHub: activeHub, onRebind: bindHub },
      fn,
    );

    const prepared = [];
    const acquiredLocks = [];
    try {
      for (const item of withOrigins) {
        item.lock = await acquireDispatchLock({
          cwd: item.workDir,
          backend: item.backend,
          mode: item.mode,
          allowConcurrent: item.allowConcurrent,
        });
        acquiredLocks.push(item.lock);
        prepared.push(item);
      }
    } catch (err) {
      for (const lock of acquiredLocks.reverse()) lock.release();
      if (err instanceof CwdLockError) return errorText({ error: err.message, rejected_by: 'cwd-lock', holder: err.holder });
      throw err;
    }

    const releaseItemLock = (item) => item.lock?.release();
    const releaseAllLocks = () => hubRouter.releaseLocksForNoJobId(prepared);
    const runOnce = (item) => runOnceJob({
      item,
      orchestrator: ORCHESTRATOR,
      getSessionConfig,
      hubRouter,
      runWithFreshTarget,
      bindingRefusal,
      watchScript,
      errorText,
      releaseItemLock,
    });

    if (persistentMode) {
      const res = await runPersistentTurn({
        item: prepared[0],
        sessionId,
        sessionPinned,
        targetClient,
        activeHub,
        orchestrator: ORCHESTRATOR,
        getSessionConfig,
        hubRouter,
        runWithFreshTarget,
        persistentTurnWatchdogMs,
        watchScript,
        text,
        errorText,
        releaseItemLock,
      });
      if (res.refusal) return res.refusal;
      const withSession = { ...res.view, session_id: res.sessionId ?? null };
      if (withSession.status === 'running') {
        return text({
          ...withSession,
          ...hubFields(res.hubInfo),
          note: `still running after ${prepared[0].timeout}s; fetch dsh_worker_result, then continue this session with session_id`,
        });
      }
      return text({ ...finalizeWorkerResult(withSession, resultOptionsFor(prepared[0], getSessionConfig())), ...hubFields(res.hubInfo) });
    }

    const enqueueSingle = async (item) => {
      if (item.backend !== 'hub') {
        const job = await startLocalWorkerJob(item, { orchestrator: ORCHESTRATOR, releaseItemLock });
        return { view: jobView(job), hubInfo: null };
      }
      const accepted = await runWithFreshTarget(async (client, hubInfo) => ({
        spawned: await client.spawn(buildHubPayload(item, { orchestrator: ORCHESTRATOR, cfg: getSessionConfig() })),
        hubInfo,
      }));
      const { spawned, hubInfo } = accepted;
      if (!spawned?.id) {
        hubRouter.releaseLocksForNoJobId(item);
        throw Object.assign(new Error('the hub accepted the dispatch but returned no job id'), { code: 'DISPATCH_NO_JOB_ID' });
      }
      return { view: hubRouter.registerHubJob(item, spawned, hubInfo), hubInfo };
    };

    if (!batch && !wait) {
      let queued;
      try {
        queued = await enqueueSingle(prepared[0]);
      } catch (err) {
        releaseItemLock(prepared[0]);
        if (err instanceof CwdLockError) return errorText({ error: err.message, rejected_by: 'cwd-lock', holder: err.holder });
        return errorText({ error: err?.message ?? String(err), ...(err?.code ? { code: err.code } : {}) });
      }
      const view = queued.view;
      const ids = [view.id];
      const watchCmd = buildWatchCommand(watchScript, ids, prepared[0].backend === 'hub' ? queued.hubInfo?.url : undefined);
      const payload = {
        ok: true,
        jobs: [view],
        job_ids: ids,
        ...(watchCmd ? { watch_cmd: watchCmd } : {}),
        id: view.id,
        job: view,
      };
      return text(prepared[0].backend === 'hub' ? { ...payload, ...hubFields(queued.hubInfo) } : payload);
    }

    if (!batch) {
      const item = prepared[0];
      const res = await runOnce(item);
      if (res.refusal) return res.refusal;
      const job = res.view;
      if (job.status === 'running') {
        const payload = { ...job, note: `still running after ${item.timeout}s; fetch dsh_worker_result` };
        return text(item.backend === 'hub' ? { ...payload, ...hubFields(res.hubInfo) } : payload);
      }
      // L-05: syncSessionConfig BEFORE checking escalate_on_failure.
      sessionConfig = syncSessionConfig();
      if (job.status === 'failed' && sessionConfig.escalate_on_failure && !item.worker
          && item.tier === 'flash' && sessionConfig.tier_policy !== 'flash-only') {
        return escalateFlashFailureToPro({
          item,
          job,
          syncSessionConfig,
          acquireDispatchLock,
          runOnce,
          bindingRefusal,
          finalizeWorkerResult,
          text,
          errorText,
        });
      }
      const done = finalizeWorkerResult(job, resultOptionsFor(item, sessionConfig));
      return text(item.backend === 'hub' ? { ...done, ...hubFields(res.hubInfo) } : done);
    }

    const allHub = prepared.every((item) => item.backend === 'hub');
    let started;
    /** @type {any} */
    let batchClient = null;
    /** @type {any} */
    let batchHub = null;
    if (allHub) {
      try {
        const accepted = await runWithFreshTarget(async (client, hubInfo) => {
          const views = prepared.length === 1
            ? [await client.spawn(buildHubPayload(prepared[0], { orchestrator: ORCHESTRATOR, cfg: getSessionConfig() }))]
            : await client.spawnBatch(prepared.map((item) => buildHubPayload(item, { orchestrator: ORCHESTRATOR, cfg: getSessionConfig() })));
          return { views, client, hubInfo };
        });
        started = accepted.views;
        batchClient = accepted.client;
        batchHub = accepted.hubInfo;
        if (!Array.isArray(started) || started.length !== prepared.length || started.some((view) => !view?.id)) {
          releaseAllLocks();
          return codedRefusal('the hub accepted the batch but returned an incomplete job list', 'DISPATCH_NO_JOB_ID');
        }
      } catch (err) {
        releaseAllLocks();
        if (err?.code) return errorText({ error: err.message, code: err.code });
        throw err;
      }
      started = started.map((view, index) => hubRouter.registerHubJob(prepared[index], view, batchHub));
    } else {
      started = await Promise.all(prepared.map(async (item) => {
        try {
          if (item.backend === 'hub') {
            const { spawned, itemHub } = await runWithFreshTarget(async (client, hubInfo) => ({
              spawned: await client.spawn(buildHubPayload(item, { orchestrator: ORCHESTRATOR, cfg: getSessionConfig() })),
              itemHub: hubInfo,
            }));
            if (!spawned?.id) {
              hubRouter.releaseLocksForNoJobId(item);
              return { error: 'the hub accepted the dispatch but returned no job id', code: 'DISPATCH_NO_JOB_ID', cwd: item.workDir };
            }
            return hubRouter.registerHubJob(item, spawned, itemHub);
          }
          const job = await startLocalWorkerJob(item, { orchestrator: ORCHESTRATOR, releaseItemLock });
          return jobView(job);
        } catch (err) {
          releaseItemLock(item);
          if (err instanceof CwdLockError) return { error: err.message, rejected_by: 'cwd-lock', holder: err.holder, cwd: item.workDir };
          return { error: err?.message ?? String(err), ...(err?.code ? { code: err.code } : {}), cwd: item.workDir };
        }
      }));
    }

    const ids = started.map((view) => view?.id).filter((id) => typeof id === 'string' && id !== '');
    // M-08: preserve --hub-url in mixed batches whenever all Hub items share one Hub URL.
    const hubUrls = new Set();
    for (let i = 0; i < started.length; i += 1) {
      const id = started[i]?.id;
      if (typeof id === 'string' && id.startsWith('hub-')) {
        const u = hubRouter.getJobRouteUrl(id);
        if (u) hubUrls.add(u);
      }
    }
    const sharedHubUrl = allHub && batchHub
      ? batchHub.url
      : (hubUrls.size === 1 ? [...hubUrls][0] : null);

    if (!wait) {
      const watchCmd = buildWatchCommand(watchScript, ids, sharedHubUrl);
      const payload = {
        ok: true,
        jobs: started,
        job_ids: ids,
        ...(watchCmd ? { watch_cmd: watchCmd } : {}),
        ...(started.length === 1 ? { id: started[0]?.id, job: started[0] } : {}),
      };
      return text(allHub && batchHub ? { ...payload, ...hubFields(batchHub) } : payload);
    }

    if (allHub) {
      return runAllHubBatchWait({
        prepared,
        started,
        ids,
        batchClient,
        batchHub,
        getSessionConfig,
        hubRouter,
        finalizeWorkerResult,
        watchScript,
        text,
        errorText,
        releaseItemLock,
      });
    }

    return runMixedBatchWait({
      prepared,
      started,
      ids,
      getSessionConfig,
      hubRouter,
      finalizeWorkerResult,
      text,
      releaseItemLock,
    });
  };
}
