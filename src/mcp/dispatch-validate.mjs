// @ts-check
// Phase 0 pure in-memory dispatch validation extracted from swarm-dispatch.mjs (L-28).
// Covers H-03 (CLI max permission ceiling), M-03 (provider/model override guard),
// M-06 (safe profile lookup), and L-10 (consistent isError: true on refusals).

import { resolveProfile } from '../worker-profiles.mjs';
import { resolveWorkerCwd } from '../paths.mjs';
import {
  PERMISSION_LEVEL,
  PermissionError,
  readMaxPermission,
  resolveEffectivePreset,
  resolveWorkerPermission,
} from '../permission-policy.mjs';
import { appendSummaryContract } from '../summary-parser.mjs';
import {
  describeCustomTiers,
  isBindingAllowed,
  isKnownTier,
  listKnownTiers,
  resolveTierBinding,
} from '../tier-binding.mjs';

export function hasWorkerName(value) {
  return typeof value === 'string' && value.trim() !== '';
}

export function applyTierPolicy(tier, cfg) {
  if (cfg.tier_policy === 'flash-only') return 'flash';
  if (cfg.tier_policy === 'pro-only') return 'pro';
  return tier ?? cfg.default_tier;
}

/**
 * H-03: External CLI workers (agy/grok) bypass interactive permissions and are
 * equivalent to `full-access`. Refuse dispatch whenever DSH_CREW_MAX_PERMISSION
 * is stricter than `full-access` (e.g. `read-only`, `workspace-write`, `auto`).
 */
export function prepareCliDispatch({ worker, profile, task, permission, allowConcurrentCwd }) {
  if (permission !== undefined) {
    throw new Error(`worker=${JSON.stringify(worker)} CLI profile cannot enforce DSH sandbox permission=${JSON.stringify(permission)}; omit permission or omit worker=`);
  }
  const ceiling = readMaxPermission();
  if (profile?.bypassesPermissions && ceiling !== undefined && PERMISSION_LEVEL[ceiling] < PERMISSION_LEVEL['full-access']) {
    throw new PermissionError(
      `worker=${JSON.stringify(worker)} external CLI bypasses tool permissions (equivalent to "full-access"), which exceeds DSH_CREW_MAX_PERMISSION="${ceiling}"`,
      'permission-ceiling-exceeded',
    );
  }
  return appendSummaryContract(task, { permission: allowConcurrentCwd ? 'read-only' : 'workspace-write' });
}

/**
 * Run Phase 0 validation for every task item before any hub resolution,
 * cold-start, or cwd-lock reservation.
 *
 * Returns `{ items }` on success or `{ refusal }` (with `isError: true`) on error.
 */
export function validateDispatchItems({
  args,
  rawItems,
  batch,
  sharedKeys,
  sessionConfig,
  globalConfig,
  codedRefusal,
  errorText,
  bindingRefusal,
}) {
  const hasPersistentFields = (value) => Object.hasOwn(value ?? {}, 'persistent') || Object.hasOwn(value ?? {}, 'session_id');
  const validatedItems = [];

  for (let index = 0; index < rawItems.length; index += 1) {
    const source = rawItems[index];
    if (batch && hasPersistentFields(source)) {
      return { refusal: codedRefusal('persistent and session_id are not supported on task items', 'PERSISTENT_BATCH_UNSUPPORTED') };
    }
    const merged = Object.fromEntries(sharedKeys
      .filter((key) => (source[key] !== undefined || args[key] !== undefined))
      .map((key) => [key, source[key] !== undefined ? source[key] : args[key]]));
    const task = source.task ?? args.task;
    if (typeof task !== 'string' || task.trim() === '') {
      return { refusal: codedRefusal('every task item requires a non-empty task string', 'INVALID_SWARM_ARGS') };
    }
    const workDir = resolveWorkerCwd(merged.cwd);
    const allowConcurrent = !!merged.allow_concurrent_cwd;
    const effort = merged.effort ?? sessionConfig.default_effort;
    const timeout = merged.timeout_seconds ?? sessionConfig.default_timeout_seconds;
    const worker = hasWorkerName(merged.worker) ? merged.worker.trim() : undefined;

    let profile = null;
    let perm = null;
    let tier = null;
    let binding = null;
    let taskWithContract;

    if (worker) {
      try {
        profile = resolveProfile(worker);
      } catch (err) {
        // M-06: catch unknown/prototype profile names cleanly inside Phase 0.
        return { refusal: codedRefusal(err?.message ?? String(err), 'INVALID_WORKER_PROFILE') };
      }
      try {
        taskWithContract = prepareCliDispatch({
          worker,
          profile,
          task,
          permission: merged.permission,
          allowConcurrentCwd: allowConcurrent,
        });
      } catch (err) {
        if (err instanceof PermissionError) {
          return { refusal: codedRefusal(err.message, err.code === 'invalid-max-permission' ? 'INVALID_MAX_PERMISSION' : 'PERMISSION_CEILING_EXCEEDED') };
        }
        return { refusal: codedRefusal(err?.message ?? String(err), 'INVALID_SWARM_ARGS') };
      }
    } else {
      const rawTier = merged.tier;
      if (rawTier !== undefined && !isKnownTier(rawTier, globalConfig)) {
        return {
          refusal: codedRefusal(
            `unknown tier ${JSON.stringify(rawTier)} (expected: ${listKnownTiers(globalConfig).join(', ')})`,
            'INVALID_TIER',
            {
              requested_tier: rawTier,
              available_tiers: listKnownTiers(globalConfig),
              custom_tiers: describeCustomTiers(globalConfig),
            },
          ),
        };
      }
      tier = applyTierPolicy(rawTier, sessionConfig);
      if (!isKnownTier(tier, globalConfig)) {
        return {
          refusal: codedRefusal(
            `unknown tier ${JSON.stringify(tier)} (expected: ${listKnownTiers(globalConfig).join(', ')})`,
            'INVALID_TIER',
            {
              requested_tier: tier,
              available_tiers: listKnownTiers(globalConfig),
              custom_tiers: describeCustomTiers(globalConfig),
            },
          ),
        };
      }
      const rawProvider = source.provider !== undefined ? source.provider : args.provider;
      const rawModel = source.model !== undefined ? source.model : args.model;
      const bound = resolveTierBinding(tier, sessionConfig);
      binding = {
        provider: rawProvider !== undefined ? (typeof rawProvider === 'string' ? rawProvider.trim() : '') : bound.provider,
        model: rawModel !== undefined ? (typeof rawModel === 'string' ? rawModel.trim() : '') : bound.model,
      };
      // M-03: reject undocumented provider/model overrides in tasks[] or top-level
      // so tier_policy (flash-only / pro-only) and explicit_opt_in custom tiers
      // cannot be bypassed.
      if (!isBindingAllowed(binding, globalConfig)) {
        return { refusal: errorText(bindingRefusal(binding, globalConfig, { tier })) };
      }
      if ((rawProvider !== undefined || rawModel !== undefined)
          && (binding.provider !== bound.provider || binding.model !== bound.model)) {
        return {
          refusal: errorText(bindingRefusal(binding, globalConfig, {
            tier,
            reason: 'direct provider/model overrides are not allowed on dsh_swarm_worker; select an allowed tier instead',
          })),
        };
      }
      try {
        perm = resolveWorkerPermission({ permission: merged.permission, allowConcurrentCwd: allowConcurrent });
      } catch (err) {
        if (err instanceof PermissionError) {
          return { refusal: codedRefusal(err.message, err.code === 'invalid-max-permission' ? 'INVALID_MAX_PERMISSION' : 'PERMISSION_DENIED') };
        }
        throw err;
      }
      taskWithContract = appendSummaryContract(task, { permission: perm.permission });
    }

    const effectivePreset = worker ? null : resolveEffectivePreset({
      preset: merged.preset,
      tier,
      permission: perm.permission,
      config: sessionConfig,
    });
    const presetExplicit = typeof merged.preset === 'string' && merged.preset.trim() !== '' ? merged.preset.trim() : null;
    validatedItems.push({
      index, task, taskWithContract, workDir, allowConcurrent, effort, timeout,
      worker, profile, perm, tier, binding, effectivePreset, presetExplicit, merged,
    });
  }

  return { items: validatedItems };
}
