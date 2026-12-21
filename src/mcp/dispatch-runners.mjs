// @ts-check
// Execution runners extracted from swarm-dispatch.mjs (L-28).
// Covers M-07 (wait failure envelope preserving job/session/hub ids & partial
// results), M-13 (synthetic missing-job view preserves cwd), L-05 (sync config
// before escalate_on_failure), and L-09 (unpinned session continuation routed
// through draining/ECONNREFUSED retry).

import { hub } from '../hub-client.mjs';
import { waitJob, getJob, jobView } from '../jobs.mjs';
import { startCliJob } from '../cli-workers.mjs';
import { CwdLockError } from '../cwd-lock.mjs';
import { readGlobalConfig } from '../config-store.mjs';
import { isBindingAllowed, resolveTierBinding } from '../tier-binding.mjs';
import { resolveEffectivePreset } from '../permission-policy.mjs';
import { isHubJobNotFound } from './hub-router.mjs';
import {
  MAX_POLL_SLICE_SECONDS,
  buildHubPayload,
  buildWaitFailurePayload,
  hubFields,
  resultOptionsFor,
} from './dispatch-helpers.mjs';

export async function runPersistentTurn({
  item,
  sessionId,
  sessionPinned,
  targetClient,
  activeHub,
  orchestrator,
  getSessionConfig,
  hubRouter,
  runWithFreshTarget,
  persistentTurnWatchdogMs,
  watchScript,
  text,
  errorText,
  releaseItemLock,
}) {
  let spawned;
  let turnSessionId = sessionId;
  let keepLockUntilSettled = false;
  let usedClient = targetClient;
  let usedHub = activeHub;
  const turnTimeoutMs = persistentTurnWatchdogMs(item.timeout);
  try {
    const base = buildHubPayload(item, { orchestrator, cfg: getSessionConfig(), persistent: sessionId === null });
    const dispatch = {
      ...base,
      ...(item.presetExplicit !== null ? { preset: item.presetExplicit } : (sessionId === null ? {} : { preset: undefined })),
      ...(turnTimeoutMs === undefined ? {} : { turnTimeoutMs }),
    };
    if (sessionId !== null && item.presetExplicit === null) delete dispatch.preset;

    if (sessionId !== null) {
      if (sessionPinned) {
        spawned = await targetClient.sessionTurn(sessionId, dispatch);
      } else {
        // L-09: route unpinned session continuation through draining / ECONNREFUSED retry.
        const accepted = await runWithFreshTarget(async (client, hubInfo) => ({
          spawned: await client.sessionTurn(sessionId, dispatch),
          client,
          hubInfo,
        }));
        spawned = accepted.spawned;
        usedClient = accepted.client;
        usedHub = accepted.hubInfo;
      }
    } else {
      const accepted = await runWithFreshTarget(async (client, hubInfo) => ({
        spawned: await client.spawn(dispatch),
        client,
        hubInfo,
      }));
      spawned = accepted.spawned;
      usedClient = accepted.client;
      usedHub = accepted.hubInfo;
    }

    turnSessionId = spawned?.sessionId ?? spawned?.session_id ?? turnSessionId;
    if (turnSessionId) hubRouter.recordSessionRoute(turnSessionId, usedHub);
    if (!spawned?.id) {
      return { refusal: errorText({ error: 'the hub accepted the persistent dispatch but returned no job id', code: 'SESSION_RESUME_FAILED', session_id: turnSessionId }) };
    }
    hubRouter.registerHubJob(item, spawned, usedHub);
    const got = await usedClient.get(spawned.id, item.timeout);
    hubRouter.attachOrigin(got, spawned.id);
    if (!Object.hasOwn(got, 'result') && Object.hasOwn(spawned, 'result')) got.result = spawned.result;
    if (got.status === 'running') keepLockUntilSettled = true;
    return { view: got, sessionId: turnSessionId, hubInfo: usedHub };
  } catch (err) {
    if (spawned?.id) {
      try {
        if ((await usedClient.get(spawned.id, 0)).status === 'running') keepLockUntilSettled = true;
      } catch (probeErr) {
        if (!isHubJobNotFound(probeErr)) keepLockUntilSettled = true;
      }
      const code = typeof err?.code === 'string' && /^(SESSION_|INVALID_PERSISTENT|MODEL_NOT_ALLOWED)/.test(err.code) ? err.code : null;
      if (code !== null) return { refusal: errorText({ error: err.message, code, session_id: turnSessionId, job_id: spawned.id, ...hubFields(usedHub) }) };
      // M-07: never lose accepted job_id / session_id / hub_url on transient wait error.
      return {
        refusal: errorText(buildWaitFailurePayload({
          err,
          jobId: spawned.id,
          sessionId: turnSessionId,
          hubInfo: usedHub,
          watchScript,
        })),
      };
    }
    const code = typeof err?.code === 'string' && /^(SESSION_|INVALID_PERSISTENT|MODEL_NOT_ALLOWED)/.test(err.code) ? err.code : null;
    if (code !== null) return { refusal: errorText({ error: err.message, code, session_id: turnSessionId }) };
    throw err;
  } finally {
    if (!keepLockUntilSettled) releaseItemLock(item);
  }
}

export async function startLocalWorkerJob(item, { orchestrator, releaseItemLock }) {
  if (!item.worker) {
    throw new Error('no local DSH worker runtime is available: DSH model routes dispatch only to a Hub (start DSH Desktop / a DSH Web Hub, or enable hub_auto_start), or use worker: "agy" / "grok"');
  }
  releaseItemLock(item);
  return startCliJob({
    worker: item.worker,
    task: item.taskWithContract,
    cwd: item.workDir,
    timeoutMs: item.timeout * 1000,
    source: orchestrator,
    effort: item.effort,
    origin: item.origin,
    allowConcurrentCwd: item.allowConcurrent,
  });
}

export async function runOnceJob({
  item,
  orchestrator,
  getSessionConfig,
  hubRouter,
  runWithFreshTarget,
  bindingRefusal,
  watchScript,
  errorText,
  releaseItemLock,
}) {
  let keepLockUntilSettled = false;
  if (item.backend === 'hub') {
    let spawned;
    let usedClient;
    let usedHub;
    try {
      const accepted = await runWithFreshTarget(async (client, hubInfo) => ({
        spawned: await client.spawn(buildHubPayload(item, { orchestrator, cfg: getSessionConfig() })),
        client,
        hubInfo,
      }));
      spawned = accepted.spawned;
      usedClient = accepted.client;
      usedHub = accepted.hubInfo;
      if (!spawned?.id) {
        return { refusal: errorText({ error: 'the hub accepted the dispatch but returned no job id', code: 'DISPATCH_NO_JOB_ID' }) };
      }
      hubRouter.registerHubJob(item, spawned, usedHub);
      const got = await usedClient.get(spawned.id, item.timeout);
      if (!Object.hasOwn(got, 'result') && Object.hasOwn(spawned, 'result')) got.result = spawned.result;
      hubRouter.attachOrigin(got, spawned.id);
      if (got.status === 'running') keepLockUntilSettled = true;
      return { view: got, hubInfo: usedHub };
    } catch (err) {
      if (spawned?.id) {
        try {
          if ((await usedClient.get(spawned.id, 0)).status === 'running') keepLockUntilSettled = true;
        } catch (probeErr) {
          if (!isHubJobNotFound(probeErr)) keepLockUntilSettled = true;
        }
        if (err?.code === 'MODEL_NOT_ALLOWED') {
          return { refusal: errorText(bindingRefusal(item.binding, readGlobalConfig(), { tier: item.tier })) };
        }
        // M-07: return structured error envelope preserving job_id / hub_url.
        return {
          refusal: errorText(buildWaitFailurePayload({
            err,
            jobId: spawned.id,
            hubInfo: usedHub,
            watchScript,
          })),
        };
      }
      if (err?.code === 'MODEL_NOT_ALLOWED') {
        return { refusal: errorText(bindingRefusal(item.binding, readGlobalConfig(), { tier: item.tier })) };
      }
      throw err;
    } finally {
      if (!keepLockUntilSettled) releaseItemLock(item);
    }
  }

  try {
    const job = await startLocalWorkerJob(item, { orchestrator, releaseItemLock });
    const view = jobView(job);
    hubRouter.attachOrigin(view, job.id);
    await waitJob(job.id, item.timeout * 1000);
    const settled = jobView(job, { withResult: true });
    if (settled.status === 'running') keepLockUntilSettled = true;
    return { view: settled };
  } finally {
    if (!keepLockUntilSettled) releaseItemLock(item);
  }
}

export async function runAllHubBatchWait({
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
}) {
  const latest = new Map(started.map((view) => [view.id, view]));
  const deadline = Date.now() + Math.max(...prepared.map((item) => item.timeout)) * 1000;
  const releaseSettled = () => {
    for (const item of prepared) {
      const view = latest.get(started[item.index]?.id);
      if (!view || view.status !== 'running') releaseItemLock(item);
    }
  };
  const waitClient = batchClient ?? (batchHub ? hub.forBase(batchHub.url) : hub);
  try {
    while ([...latest.values()].some((view) => view.status === 'running') && Date.now() < deadline) {
      const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      const sliceSec = Math.max(1, Math.min(MAX_POLL_SLICE_SECONDS, remaining));
      const waited = await waitClient.waitJobs({ ids, mode: 'all', wait: sliceSec });
      for (const view of waited?.settled ?? []) {
        if (view?.id) latest.set(view.id, hubRouter.attachOrigin(view, view.id));
      }
      for (const id of waited?.running ?? []) {
        latest.set(id, latest.get(id) ?? { id, status: 'running' });
      }
      for (const id of waited?.missing ?? []) latest.delete(id);
      releaseSettled();
    }
  } catch (err) {
    await hubRouter.reconcileAllHubWait({ ids, latest, activeHub: batchHub, releaseSettled });
    // M-07: preserve job_ids, hub_url, and already-settled partial results on transient wait error.
    const partial = prepared
      .map((item, index) => {
        const id = started[index]?.id;
        const view = latest.get(id);
        if (!view || view.status === 'running') return view ?? { id, status: 'unknown', cwd: item.workDir };
        return finalizeWorkerResult(view, resultOptionsFor(item, getSessionConfig()));
      });
    return errorText(buildWaitFailurePayload({
      err,
      jobIds: ids,
      hubInfo: batchHub,
      results: partial,
      watchScript,
    }));
  }
  releaseSettled();

  const missingResult = [...latest.entries()].filter(([, view]) => (
    view && view.status !== 'running' && !Object.hasOwn(view, 'result')
  ));
  if (missingResult.length > 0) {
    await Promise.all(missingResult.map(async ([id]) => {
      try {
        const refetched = await waitClient.get(id, 0);
        if (refetched && refetched.status !== 'running') {
          latest.set(id, hubRouter.attachOrigin(refetched, id));
        }
      } catch {
        // Keep the original settled view; another item's backfill is independent.
      }
    }));
  }

  const results = prepared.map((item, index) => {
    // M-13: preserve cwd on synthetic missing-job views so offload/gitignore never
    // fall back to the MCP process's process.cwd().
    const view = latest.get(started[index].id) ?? {
      id: started[index].id,
      status: 'failed',
      error: 'job is no longer known to the hub',
      cwd: item.workDir,
    };
    return view.status === 'running'
      ? { ...view, note: 'still running after the batch deadline; fetch dsh_worker_result' }
      : finalizeWorkerResult(view, resultOptionsFor(item, getSessionConfig()));
  });
  return text({ ok: true, results, job_ids: ids, ...hubFields(batchHub) });
}

export async function runMixedBatchWait({
  prepared,
  started,
  ids,
  getSessionConfig,
  hubRouter,
  finalizeWorkerResult,
  text,
  releaseItemLock,
}) {
  const results = await Promise.all(prepared.map(async (item, index) => {
    const view = started[index];
    if (!view?.id) {
      releaseItemLock(item);
      return view;
    }
    try {
      const jobPinnedUrl = item.backend === 'hub'
        ? (hubRouter.getJobRouteUrl(view.id) ?? null)
        : null;
      const jobClient = jobPinnedUrl ? hub.forBase(jobPinnedUrl) : hub;
      const current = item.backend === 'hub'
        ? await jobClient.get(view.id, item.timeout)
        : (await waitJob(view.id, item.timeout * 1000), jobView(getJob(view.id), { withResult: true }));
      if (current.status !== 'running') releaseItemLock(item);
      return current.status === 'running'
        ? { ...hubRouter.attachOrigin(current, view.id), note: `still running after ${item.timeout}s; fetch dsh_worker_result` }
        : finalizeWorkerResult(hubRouter.attachOrigin(current, view.id), resultOptionsFor(item, getSessionConfig()));
    } catch (err) {
      await hubRouter.releaseIfSettled(item, view.id, err);
      return { ...view, error: err?.message ?? String(err), retryable: true };
    }
  }));
  return text({ ok: true, results, job_ids: ids });
}

export async function escalateFlashFailureToPro({
  item,
  job,
  syncSessionConfig,
  acquireDispatchLock,
  runOnce,
  bindingRefusal,
  finalizeWorkerResult,
  text,
  errorText,
}) {
  const sessionConfig = syncSessionConfig();
  const latestGlobal = readGlobalConfig();
  const proBinding = resolveTierBinding('pro', sessionConfig);
  if (!isBindingAllowed(proBinding, latestGlobal)) {
    return text(bindingRefusal(proBinding, latestGlobal, {
      tier: 'pro',
      escalation_suppressed: true,
      first_result: finalizeWorkerResult(job, resultOptionsFor(item, sessionConfig)),
    }));
  }
  const firstError = job.error ?? job.stopReason ?? 'unknown failure';
  const proItem = {
    ...item,
    tier: 'pro',
    binding: proBinding,
    effectivePreset: resolveEffectivePreset({
      preset: item.merged.preset,
      tier: 'pro',
      permission: item.perm?.permission,
      config: sessionConfig,
    }),
    lock: null,
  };
  try {
    proItem.lock = await acquireDispatchLock({
      cwd: item.workDir,
      backend: item.backend,
      mode: item.mode,
      allowConcurrent: item.allowConcurrent,
    });
  } catch (err) {
    if (err instanceof CwdLockError) return errorText({ error: err.message, rejected_by: 'cwd-lock', holder: err.holder });
    throw err;
  }
  const res = await runOnce(proItem);
  if (res.refusal) return res.refusal;
  const escalatedJob = res.view;
  if (escalatedJob.status === 'running') {
    const payload = { ...escalatedJob, escalated: true, note: `escalated to pro, still running after ${item.timeout}s; fetch dsh_worker_result` };
    return text(item.backend === 'hub' ? { ...payload, ...hubFields(res.hubInfo) } : payload);
  }
  const escalated = finalizeWorkerResult(
    { ...escalatedJob, escalated: true, flash_failure: String(firstError).slice(0, 200) },
    resultOptionsFor(proItem, sessionConfig),
  );
  return text(item.backend === 'hub' ? { ...escalated, ...hubFields(res.hubInfo) } : escalated);
}
