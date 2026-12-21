// Configuration state hook for DSH Crew X: owns the config snapshot, the
// backend-reported active hubUrl, the serialized configSaveChainRef write queue,
// per-field optimistic rollback on save failure, and validated draft state with
// Escape rollback semantics.

import { useCallback, useEffect, useRef, useState } from 'react';
import { isValidHubProfile } from '../../hub-profile.mjs';
import { isValidClientHubUrl } from '../client-helpers';
import type { Copy } from '../copy';
import { errorMessage, type ClientPostFn, type CrewConfig } from '../types';

export const TIMEOUT_MIN = 60;
export const TIMEOUT_MAX = 7200;
export const IDLE_MINUTES_MIN = 1;
export const IDLE_MINUTES_MAX = 1440;
export const HUB_IDLE_MIN = 0;
export const HUB_IDLE_MAX = 86400;
export const HUB_BOOT_MIN = 1;
export const HUB_BOOT_MAX = 120;

export interface SavePatchResult {
  ok: boolean;
  config?: CrewConfig;
  error?: string;
}

export interface UseCrewConfigArgs {
  copy: Copy;
  post: ClientPostFn;
  setNotice: (msg: string) => void;
  /** Optional shared timed notice callback (M-45); falls back to internal ref timer. */
  showNotice?: (msg: string, autoClearMs?: number) => void;
}

function mergeServerWithPending(
  serverConfig: CrewConfig,
  currentConfig: CrewConfig | null,
  fieldSeq: Partial<Record<keyof CrewConfig, number>>,
  settledSeq: number,
): CrewConfig {
  if (!currentConfig) return serverConfig;
  const merged = { ...serverConfig } as Record<string, unknown>;
  const currentRec = currentConfig as unknown as Record<string, unknown>;
  for (const key of Object.keys(fieldSeq) as Array<keyof CrewConfig>) {
    const kSeq = fieldSeq[key];
    if (kSeq !== undefined && kSeq > settledSeq) {
      merged[key] = currentRec[key];
    }
  }
  return merged as unknown as CrewConfig;
}

function rollbackFailedFields(
  currentConfig: CrewConfig | null,
  committedConfig: CrewConfig | null,
  patch: Partial<CrewConfig>,
  fieldSeq: Partial<Record<keyof CrewConfig, number>>,
  failedSeq: number,
): CrewConfig | null {
  if (!currentConfig || !committedConfig) return currentConfig;
  let changed = false;
  const next = { ...currentConfig } as Record<string, unknown>;
  const committedRec = committedConfig as unknown as Record<string, unknown>;
  for (const key of Object.keys(patch) as Array<keyof CrewConfig>) {
    if (fieldSeq[key] !== failedSeq) continue;
    changed = true;
    if (key in committedRec) {
      next[key] = committedRec[key];
    } else {
      delete next[key];
    }
  }
  return changed ? (next as unknown as CrewConfig) : currentConfig;
}

export function useCrewConfig({ copy, post, setNotice, showNotice }: UseCrewConfigArgs) {
  const [config, setConfigState] = useState<CrewConfig | null>(null);
  const [hubUrl, setHubUrl] = useState<string | null>(null);

  const configRef = useRef<CrewConfig | null>(null);
  const committedConfigRef = useRef<CrewConfig | null>(null);
  const patchSeqRef = useRef(0);
  const fieldSeqRef = useRef<Partial<Record<keyof CrewConfig, number>>>({});
  const inFlightSeqsRef = useRef<Set<number>>(new Set());
  const failedFieldErrorsRef = useRef<Partial<Record<keyof CrewConfig, { seq: number; error: string }>>>({});
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    configRef.current = config;
  }, [config]);

  useEffect(() => () => {
    if (noticeTimerRef.current !== null) {
      clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
  }, []);

  const notifyTimed = useCallback((msg: string, autoClearMs?: number) => {
    if (showNotice) {
      showNotice(msg, autoClearMs);
      return;
    }
    if (noticeTimerRef.current !== null) {
      clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
    setNotice(msg);
    if (autoClearMs && autoClearMs > 0) {
      noticeTimerRef.current = setTimeout(() => {
        noticeTimerRef.current = null;
        setNotice('');
      }, autoClearMs);
    }
  }, [setNotice, showNotice]);

  const setConfig = useCallback((updater: CrewConfig | null | ((prev: CrewConfig | null) => CrewConfig | null)) => {
    setConfigState((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      configRef.current = next;
      return next;
    });
  }, []);

  /** Record the authoritative config returned by the hub (GET/POST /config). */
  const setCommittedConfig = useCallback((serverConfig: CrewConfig, settledSeq?: number) => {
    committedConfigRef.current = serverConfig;
    setConfigState((prev) => {
      const next = settledSeq !== undefined
        ? mergeServerWithPending(serverConfig, prev, fieldSeqRef.current, settledSeq)
        : serverConfig;
      configRef.current = next;
      return next;
    });
  }, []);

  // Issue #1: every /config write is tracked here as a serialized tail Promise.
  // A save is optimistic for the UI, but the probe waits for this tail and
  // aborts cleanly if the relevant binding save failed (H-17).
  const configSaveChainRef = useRef<Promise<void>>(Promise.resolve());

  // Draft-validated fields: null = follow the saved config value. An invalid
  // draft keeps the user's input visible alongside the inline error (L-30);
  // Escape reverts it cleanly.
  const [timeoutDraft, setTimeoutDraft] = useState<string | null>(null);
  const [timeoutError, setTimeoutError] = useState('');

  const [idleMinutesDraft, setIdleMinutesDraft] = useState<string | null>(null);
  const [idleMinutesError, setIdleMinutesError] = useState('');

  const [hubIdleDraft, setHubIdleDraft] = useState<string | null>(null);
  const [hubIdleError, setHubIdleError] = useState('');

  const [hubProfileDraft, setHubProfileDraft] = useState<string | null>(null);
  const [hubProfileError, setHubProfileError] = useState('');

  const [hubBootDraft, setHubBootDraft] = useState<string | null>(null);
  const [hubBootError, setHubBootError] = useState('');

  const [hubUrlDraft, setHubUrlDraft] = useState<string | null>(null);
  const [hubUrlError, setHubUrlError] = useState('');

  const getFieldSaveError = useCallback((keys: ReadonlyArray<keyof CrewConfig>): string | null => {
    for (const k of keys) {
      const rec = failedFieldErrorsRef.current[k];
      if (rec?.error) return rec.error;
    }
    return null;
  }, []);

  const getPendingFieldSeqs = useCallback((keys: ReadonlyArray<keyof CrewConfig>): Partial<Record<keyof CrewConfig, number>> => {
    const out: Partial<Record<keyof CrewConfig, number>> = {};
    for (const k of keys) {
      const seq = fieldSeqRef.current[k];
      if (seq !== undefined && inFlightSeqsRef.current.has(seq)) {
        out[k] = seq;
      }
    }
    return out;
  }, []);

  const getFailedFieldErrorForSeqs = useCallback((seqs: Partial<Record<keyof CrewConfig, number>>): string | null => {
    for (const key of Object.keys(seqs) as Array<keyof CrewConfig>) {
      const targetSeq = seqs[key];
      const rec = failedFieldErrorsRef.current[key];
      if (targetSeq !== undefined && rec && rec.seq === targetSeq) {
        return rec.error;
      }
    }
    return null;
  }, []);

  const rollbackFields = useCallback((patch: Partial<CrewConfig>, failedSeq: number) => {
    setConfig((prev) => rollbackFailedFields(prev, committedConfigRef.current, patch, fieldSeqRef.current, failedSeq));
  }, [setConfig]);

  const applyPatch = useCallback((patch: Partial<CrewConfig>): Promise<SavePatchResult> => {
    const seq = ++patchSeqRef.current;
    const keys = Object.keys(patch) as Array<keyof CrewConfig>;
    for (const key of keys) {
      fieldSeqRef.current[key] = seq;
    }
    inFlightSeqsRef.current.add(seq);
    let outcome: SavePatchResult = { ok: false, error: 'save failed' };

    const run = configSaveChainRef.current.then(async () => {
      try {
        const r = await post<{ ok?: boolean; config?: CrewConfig; error?: string }>('/config', patch);
        if (r.ok && r.config) {
          for (const key of keys) {
            if (fieldSeqRef.current[key] === seq) {
              delete failedFieldErrorsRef.current[key];
            }
          }
          setCommittedConfig(r.config, seq);
          notifyTimed(copy.saved, 1500);
          outcome = { ok: true, config: r.config };
        } else {
          const msg = String(r.error ?? 'save failed');
          for (const key of keys) {
            if (fieldSeqRef.current[key] === seq) {
              failedFieldErrorsRef.current[key] = { seq, error: msg };
            }
          }
          rollbackFields(patch, seq);
          notifyTimed(copy.saveFailed(msg));
          outcome = { ok: false, error: msg };
        }
      } catch (e) {
        const msg = errorMessage(e);
        for (const key of keys) {
          if (fieldSeqRef.current[key] === seq) {
            failedFieldErrorsRef.current[key] = { seq, error: msg };
          }
        }
        rollbackFields(patch, seq);
        notifyTimed(copy.saveFailed(msg));
        outcome = { ok: false, error: msg };
      } finally {
        inFlightSeqsRef.current.delete(seq);
      }
    });
    configSaveChainRef.current = run;
    return run.then(() => outcome);
  }, [post, copy, notifyTimed, setCommittedConfig, rollbackFields]);

  /** Selects & checkboxes: apply immediately with rollback on save error. */
  const field = useCallback(<K extends keyof CrewConfig>(key: K, value: CrewConfig[K]) => {
    setConfig((c) => (c ? { ...c, [key]: value } : c));
    void applyPatch({ [key]: value } as Partial<CrewConfig>);
  }, [applyPatch, setConfig]);

  /** Default per-job timeout (seconds, 60..7200). */
  const timeoutSaved = (() => {
    const n = Number(config?.default_timeout_seconds);
    return Number.isFinite(n) ? n : 1800;
  })();
  const commitTimeout = () => {
    if (timeoutDraft === null) return;
    const raw = timeoutDraft.trim();
    if (raw === '') { setTimeoutDraft(null); setTimeoutError(''); return; }
    const n = Number(raw);
    if (!Number.isInteger(n) || n < TIMEOUT_MIN || n > TIMEOUT_MAX) {
      setTimeoutError(copy.timeoutInvalid(TIMEOUT_MIN, TIMEOUT_MAX));
      return;
    }
    setTimeoutError('');
    setTimeoutDraft(null);
    if (n === timeoutSaved) return;
    setConfig((c) => (c ? { ...c, default_timeout_seconds: n } : c));
    void applyPatch({ default_timeout_seconds: n });
  };

  /** Persistent-session idle timeout (minutes, 1..1440). */
  const idleMinutesSaved = (() => {
    const n = Number(config?.persistent_session_idle_timeout_minutes);
    return Number.isFinite(n) ? n : 30;
  })();
  const commitIdleMinutes = () => {
    if (idleMinutesDraft === null) return;
    const raw = idleMinutesDraft.trim();
    if (raw === '') { setIdleMinutesDraft(null); setIdleMinutesError(''); return; } // empty draft = revert
    const n = Number(raw);
    if (!Number.isInteger(n) || n < IDLE_MINUTES_MIN || n > IDLE_MINUTES_MAX) {
      setIdleMinutesError(copy.persistentIdleInvalid(IDLE_MINUTES_MIN, IDLE_MINUTES_MAX));
      return;
    }
    setIdleMinutesError('');
    setIdleMinutesDraft(null);
    if (n === idleMinutesSaved) return;
    setConfig((c) => (c ? { ...c, persistent_session_idle_timeout_minutes: n } : c));
    void applyPatch({ persistent_session_idle_timeout_minutes: n });
  };

  /** `hub_idle_shutdown_sec` bounds the hub clamps to (0..86400; 0 disables). */
  const hubIdleSaved = (() => {
    const raw = config?.hub_idle_shutdown_sec;
    if (raw === null || raw === undefined || String(raw).trim() === '') return 300;
    const n = Number(raw);
    return Number.isFinite(n) ? n : 300;
  })();
  const commitHubIdle = () => {
    if (hubIdleDraft === null) return;
    const raw = hubIdleDraft.trim();
    if (raw === '') { setHubIdleDraft(null); setHubIdleError(''); return; } // empty draft = revert
    const n = Number(raw);
    if (!Number.isInteger(n) || n < HUB_IDLE_MIN || n > HUB_IDLE_MAX) {
      setHubIdleError(copy.hubIdleInvalid(HUB_IDLE_MIN, HUB_IDLE_MAX));
      return;
    }
    setHubIdleError('');
    setHubIdleDraft(null);
    if (n === hubIdleSaved) return;
    setConfig((c) => (c ? { ...c, hub_idle_shutdown_sec: n } : c));
    void applyPatch({ hub_idle_shutdown_sec: n });
  };

  /** `hub_boot_timeout_sec` window (the schema's 1..120); refused here when outside it. */
  const hubBootSaved = (() => {
    const raw = config?.hub_boot_timeout_sec;
    if (raw === null || raw === undefined || String(raw).trim() === '') return 60;
    const n = Number(raw);
    return Number.isFinite(n) ? n : 60;
  })();
  const commitHubBoot = () => {
    if (hubBootDraft === null) return;
    const raw = hubBootDraft.trim();
    if (raw === '') { setHubBootDraft(null); setHubBootError(''); return; }
    const n = Number(raw);
    if (!Number.isInteger(n) || n < HUB_BOOT_MIN || n > HUB_BOOT_MAX) {
      setHubBootError(copy.hubBootInvalid(HUB_BOOT_MIN, HUB_BOOT_MAX));
      return;
    }
    setHubBootError('');
    setHubBootDraft(null);
    if (n === hubBootSaved) return;
    setConfig((c) => (c ? { ...c, hub_boot_timeout_sec: n } : c));
    void applyPatch({ hub_boot_timeout_sec: n });
  };

  /** `hub_profile` is a `dsh --profile <name>` argument: validate before clearing draft (L-30). */
  const hubProfileSaved = typeof config?.hub_profile === 'string' && config.hub_profile.trim() !== ''
    ? config.hub_profile
    : 'web';
  const commitHubProfile = () => {
    if (hubProfileDraft === null) return;
    const trimmed = hubProfileDraft.trim();
    if (trimmed === '') {
      setHubProfileError(copy.hubProfileEmpty);
      return;
    }
    if (!isValidHubProfile(trimmed)) {
      setHubProfileError(copy.hubProfileInvalid);
      return;
    }
    setHubProfileError('');
    setHubProfileDraft(null);
    if (trimmed === hubProfileSaved) return;
    setConfig((c) => (c ? { ...c, hub_profile: trimmed } : c));
    void applyPatch({ hub_profile: trimmed });
  };

  /** Optional pinned `hub_url` validated against M-26 loopback-only rules (H-17, L-30). */
  const hubUrlSaved = typeof config?.hub_url === 'string' ? config.hub_url : '';
  const commitHubUrl = () => {
    if (hubUrlDraft === null) return;
    const trimmed = hubUrlDraft.trim();
    if (!isValidClientHubUrl(trimmed)) {
      setHubUrlError(copy.hubUrlInvalid);
      return;
    }
    setHubUrlError('');
    setHubUrlDraft(null);
    if (trimmed === hubUrlSaved.trim()) return;
    setConfig((c) => (c ? { ...c, hub_url: trimmed } : c));
    void applyPatch({ hub_url: trimmed });
  };

  return {
    config,
    setConfig,
    setCommittedConfig,
    committedConfigRef,
    patchSeqRef,
    fieldSeqRef,
    inFlightSeqsRef,
    failedFieldErrorsRef,
    getFieldSaveError,
    getPendingFieldSeqs,
    getFailedFieldErrorForSeqs,
    rollbackFields,
    hubUrl,
    setHubUrl,
    configSaveChainRef,
    applyPatch,
    field,
    timeoutDraft,
    setTimeoutDraft,
    timeoutError,
    setTimeoutError,
    timeoutSaved,
    commitTimeout,
    idleMinutesDraft,
    setIdleMinutesDraft,
    idleMinutesError,
    setIdleMinutesError,
    idleMinutesSaved,
    commitIdleMinutes,
    hubIdleDraft,
    setHubIdleDraft,
    hubIdleError,
    setHubIdleError,
    hubIdleSaved,
    commitHubIdle,
    hubProfileDraft,
    setHubProfileDraft,
    hubProfileError,
    setHubProfileError,
    hubProfileSaved,
    commitHubProfile,
    hubBootDraft,
    setHubBootDraft,
    hubBootError,
    setHubBootError,
    hubBootSaved,
    commitHubBoot,
    hubUrlDraft,
    setHubUrlDraft,
    hubUrlError,
    setHubUrlError,
    hubUrlSaved,
    commitHubUrl,
  };
}

export type CrewConfigState = ReturnType<typeof useCrewConfig>;
