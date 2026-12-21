import type { ReactNode } from 'react';

export type DefaultTier = 'flash' | 'pro';
export type DefaultEffort = 'off' | 'high' | 'max';
export type ExecutionMode = 'auto' | 'hub';
export type TierPolicy = 'auto' | 'flash-only' | 'pro-only';
export type HubTarget = 'auto' | 'desktop' | 'web';
export type OnApprovalPolicy = 'abort' | 'wait' | 'deny';

export type CommandSpec = string | string[];

export interface CustomProvider {
  id: string;
  name?: string;
  type?: 'api' | 'cli';
  models?: string[];
  base_url?: string;
  api_key?: string;
  imagegen_model?: string;
  vision_command?: CommandSpec;
  imagegen_command?: CommandSpec;
}

export interface CustomTierConfig {
  id: string;
  provider: string;
  model: string;
  preset: string;
}

export interface CrewConfig {
  default_tier: DefaultTier;
  default_effort: DefaultEffort;
  mode: ExecutionMode;
  default_timeout_seconds: number;
  hub_url: string;
  tier_policy: TierPolicy;
  escalate_on_failure: boolean;
  vision_provider: string;
  vision_model: string;
  imagegen_provider: string;
  custom_providers: CustomProvider[];
  extra_models: Record<string, string[]>;
  custom_tiers: CustomTierConfig[];
  flash_provider: string;
  flash_model: string;
  pro_provider: string;
  pro_model: string;
  preset_flash: string;
  preset_pro: string;
  preset_readonly?: string;
  report_dir?: string;
  persistent_sessions: boolean;
  persistent_session_idle_timeout_enabled: boolean;
  persistent_session_idle_timeout_minutes: number;
  stall_timeout_sec?: number;
  on_approval?: OnApprovalPolicy;
  max_steps?: number | null;
  max_output_tokens?: number | null;
  inline_max_chars?: number;
  hub_target: HubTarget;
  hub_auto_start: boolean;
  hub_idle_shutdown_sec: number;
  hub_profile: string;
  hub_boot_timeout_sec: number;
}

export interface OriginHop {
  source?: string;
  backend?: string;
  cwd?: string;
}

export interface JobOrphan {
  kind: string;
  origin?: string | null;
  lastSeenAt?: number;
}

export interface JobQuestion {
  question: string;
}

export interface WorkspaceLockHolder {
  jobId?: string;
  backend?: string;
  mode?: string;
  startedAt?: string | number | null;
  cwd?: string;
}

export interface JobRecord {
  id: string;
  kind?: string;
  status: string;
  startedAt?: string | number | null;
  endedAt?: string | number | null;
  cwd?: string | null;
  tier?: string;
  effort?: string;
  task?: string;
  source?: string;
  backend?: string;
  mode?: string;
  profile?: string;
  origin?: string | null;
  originWriterAlive?: boolean;
  originShardUpdatedAt?: string | number | null;
  liveness?: string;
  activityLastEventAt?: string | number | null;
  currentTool?: string | null;
  turn?: number | null;
  step?: number | null;
  toolCalls?: number | null;
  tokens?: { input: number; output: number } | null;
  questions?: JobQuestion[];
  pid?: number | null;
  pgid?: number | null;
  persistent?: boolean;
  sessionId?: string | null;
  turnIndex?: number | null;
  orphan?: JobOrphan;
  holder?: WorkspaceLockHolder;
}

export interface PersistentSession {
  session_id: string;
  cwd?: string | null;
  provider?: string | null;
  preset?: string | null;
  tier?: string | null;
  model?: string | null;
  turns?: number | null;
  status?: string | null;
  last_active_iso?: string | null;
  isolation?: string | null;
  worktree_path?: string | null;
  degraded_from?: string | null;
}

export interface AgyPermissionsStatus {
  mode?: string;
  allowSafe?: boolean;
  allowDispatch?: boolean;
  rules?: string[];
  legacyRules?: string[];
  migrationPending?: boolean;
}

export interface AgyStatus {
  installed?: boolean;
  permissions?: AgyPermissionsStatus;
}

export interface InstallStatus {
  claude?: { installed?: boolean; hud?: boolean };
  codex?: { installed?: boolean };
  agy?: AgyStatus;
  grok?: { installed?: boolean };
}

export interface ProviderTestStep {
  ok: boolean;
  name: string;
  detail: string;
}

export interface DshSlotSpec {
  name: string;
  id: string;
  order: number;
  label: () => string;
}

export interface DshClientContext {
  on: (event: string, listener: () => void) => () => void;
  locale: {
    getLocale: () => { active: string };
  };
  slots: {
    inject: (name: string, callback: () => (() => void) | void) => void;
    register: (spec: DshSlotSpec, render: () => ReactNode) => () => void;
  };
}

export type ClientGetFn = <T>(path: string, signal?: AbortSignal) => Promise<T>;
export type ClientPostFn = <T>(path: string, body: object, signal?: AbortSignal) => Promise<T>;

export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === 'object' && e !== null && 'message' in e) {
    return String((e as { message: unknown }).message);
  }
  return String(e);
}
