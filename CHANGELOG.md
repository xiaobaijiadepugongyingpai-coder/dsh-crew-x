# Changelog

All notable changes to **`dsh-crew-x`** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

---

## [0.2.3] - 2026-12-01

### 🎨 Landing Page & Brand Redesign

- **Mascot Hero Banner & Crew Spotlight**: Added custom widescreen illustrated hero banner (`docs/assets/hero-banner.jpg`) and original mascot emblem/comic showcase (`docs/assets/mascot-emblem.jpg`, `docs/assets/mascot-comic.jpg`) across both `README.md` and `README.zh.md`.
- **Dual-Theme v0.2.2 Diagrams**: Redesigned light/dark adaptive architecture and indexed char-offload SVGs (`architecture-{en,zh}-{light,dark}.svg`, `report-offload-{light,dark}.svg`) harmonized to the Starlight Violet + DeepSeek Cobalt + Emerald palette and updated to reflect `inline_max_chars: 20000`, `report_index`, `5 Orthogonal Guards`, and `scripts/dsh-watch.mjs`.
- **Inverted-Pyramid README Layout**: Promoted Quick Start above the fold, converted core capabilities into a scannable 2×3 grid, placed Control Plane screenshots side-by-side, and tucked reference details into collapsible sections.

---

## [0.2.2] - 2026-12-01

### 🛡️ Hub Resilience & Lifecycle Guards

- **Stall Watchdog & Approval Fast-Abort**: Added orthogonal silence-based `armStallWatchdog` (`stall_timeout_sec`, default `120`, `0` disables) alongside persistent turn wall-clock watchdogs, plus fast-abort handling on DSH `approval/asked` events (`on_approval: 'abort'` by default; `'wait'` opts into waiting), preserving `modifiedFiles`, `lastTool`, and partial `texts`.
- **Bounded Handle Cleanup & Idempotent Settlement**: Extracted `src/hub/job-guards.mjs` (`disposeHandleBounded` with 5s timeout, `dispose_timed_out` / `dispose_warning` telemetry, and `settleJob` single-settlement guard). One-shot cancellation (`WorkerRegistry.cancel`) now sends `agent.cancel({ kind: 'user' })` before bounded disposal.
- **Real `tool/result` File Tracking**: Added `extractToolResultInfo` and `recordModifiedPaths` to parse `@deepseek-ai/dsh-session` `tool/result` events (including `ToolResultBlock` `toolCallId` / `isError` and `operation: "create"` `meta.path` with empty `diffs`) and deduplicate relative vs. canonical absolute paths.
- **CWD Lock Self-Heal & Windows Process Cleanup**: Added `acquireCwdLockWithSelfHeal` (`src/cwd-lock.mjs`) with live Hub/PID holder verification and `dsh_worker_status` dead-lock cleanup; fixed `dsh_worker_status` (`src/server.mjs`) falling back to `[]` instead of `null` when the Hub is unreachable, preventing premature release of live Hub `cwd-lock` entries during transient Hub downtime. Hardened `src/proc-kill.mjs` and `src/cli-workers.mjs` for Windows `dsh-jsonrpc-agent` PowerShell shims and `taskkill /PID /T /F` fallback. Also made `POST /jobs/:id/cancel` tolerate empty-body JSON requests.

### ⚙️ 5 Orthogonal Primitives & Structured Report Indexing

- **5 Orthogonal Execution Primitives**: Exposed `stall_timeout_sec` (default `120`), `on_approval` (default `'abort'`), `max_steps` (default `null`), `max_output_tokens` (default `null`), and `inline_max_chars` (default `20000`) across `GLOBAL_CONFIG_DEFAULTS` and `dsh_run_worker` / `dsh_spawn_worker` / `dsh_worker_config` / `dsh_worker_result`, with `budget_exceeded` clean stop and unified `resolveDefaultEffort` (`INVALID_EFFORT` on bad values). Preserved `needs_input` JSON results in `.finally` settlement.
- **Character-Based Result Offloading & `report_index`**: `shouldOffloadResult` now defaults to character count (`inline_max_chars: 20000`, `0` forces offload, `-1` forces inline, backward-compatible with `inline_limit`), and `buildReportIndex` returns 1-based `start_line` / `end_line` heading ranges plus `tail_summary`.

### 🔭 Zero-Polling Watcher, Installer Convergence & Release Sync

- **Zero-Polling Watcher (`scripts/dsh-watch.mjs`)**: Added dependency-free watcher (`--job <id1[,id2...]>`, `--mode all|any`, `--deadline 900`, `--poll 4`) that stays silent while polling and exits with a single `< 150`-char JSON line (preserving full `job_id` via `noSr` degradation before truncating).
- **Installer & Naming Convergence**: Unified installer identifiers to `dsh-crew-x@dsh-crew-x` and the 8-tool `MCP_TOOLS` roster with safe same-repo legacy migration, updated Codex agent `tool_timeout_sec = 7200`, and updated client `/dsh-crew-x:config` hints.
- **Antigravity Integration**: `installAgy` now writes MCP `timeoutSeconds: 7200` by default (preserving existing valid non-zero integers on reinstall and accepting an explicit `timeoutSeconds` override); installed `dsh-playbook/SKILL.md` renders the machine-specific absolute `scripts/dsh-watch.mjs` path while keeping the portable `<repo>` placeholder in source; updated `agy/skills/dsh-playbook/SKILL.md` with multi-job `dsh-watch.mjs` syntax and Windows `node --test --test-isolation=none` notes without hardcoding scheduling rules.
- **Release Docs, Banner & Sanitization**: Updated `README.md`, `README.zh.md`, `package.json`, `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `src/server.mjs` (plus rebuilt `lib/server.mjs` / `lib/client.js`), and redesigned `docs/assets/banner.svg` for `0.2.2`; sanitized machine-specific paths in `scripts/capture-ui.mjs` and expanded `.gitignore` credential/local patterns.

**Upgrade note:** Existing Antigravity users must run the integration once more (reinstall from the DSH panel or run `node src/install/cli.mjs agy`) to synchronize `timeoutSeconds: 7200` and the updated `dsh-playbook/SKILL.md`.

---

## [0.2.1] - 2026-11-27

### 📦 Marketplace Readiness & Manifest Metadata

- **DSH Plugin Market Metadata**:
  - Declared `engines.dsh` (`>=0.1.0-rc.6 <1.0.0-0`), `dsh.manifestVersion: 1`, `dsh.catalog` (bilingual summary, `workflow` category, capabilities), and `dsh-plugin` npm keyword for compatibility with `@deepseek-ai/dsh-plugin-market-index`, `dsh-plugin-shop`, and `awesome-dsh-plugin`.
  - Added 180×180 PNG storefront icon (`docs/assets/icon-180.png`, < 32 KiB) and `screenshots.json` referencing real DSH Desktop light-theme UI screenshots.
  - Bumped package, `.claude-plugin/plugin.json`, and MCP server version to `0.2.1`.

---

## [0.2.0] - 2026-11-23

Initial Hard Fork release from upstream `ZSeven-W/dsh-crew` (`0.1.0-rc.15` at commit `b00cc6d`).

### 🚀 Major Enhancements & New Features

- **Opt-In Persistent DSH Sessions (`persistent: true`)**:
  - Added 1:1 binding between forwarding subagents and DSH Hub sessions, carrying full conversation history, tool calls, and workspace context across multiple turns.
  - Added new 8th MCP tool: `dsh_session_close({ session_id })` for explicit teardown with persistent tombstone tracking.
  - Implemented background idle session reaper with configurable timeout (`persistent_session_idle_timeout_minutes`, default 30m).
  - Added turn-level watchdog with monotonic `turnEpoch` protection and dynamic budgets calculated from caller `timeout_seconds`.
  - Added active persistent sessions monitor table and per-session job grouping badges (`↻ <shortId> #<turn>`) in the DSH Web UI.

- **Dynamic Hub Port Discovery & Hot Reconnection**:
  - Implemented atomic `~/.config/dsh-crew/hub.json` file-based discovery for randomized loopback ports assigned by DSH Desktop.
  - Added CAS-governed dynamic failover and `ECONNREFUSED` auto-reconnection in `hub-client.mjs`, making DSH Desktop restarts completely seamless.

- **Visual Tier Binding & Route Probe**:
  - Added dynamic Provider/Model selector in DSH settings panel querying `ctx.llm.listProviders()` and `listModels()` (5s timeout isolation, credential redaction).
  - Added inline custom model ID editing (`✎`/`✓`/`×`) and default reset buttons.
  - Added one-click "Test route" probe button for each tier executing a zero-side-effect no-op tool call to verify live routing capability.

- **Per-Task Granular Permissions & Windows Worktree Fallback**:
  - Supported 4 per-task sandbox modes: `read-only`, `workspace-write`, `auto`, and `full-access`.
  - Implemented Windows ACL failure auto-fallback: tasks under `permission: "auto"` encountering `SetNamedSecurityInfoW` or `Win32 5 Access Denied` gracefully migrate to an isolated temporary Git Worktree at `%TEMP%\dsh-crew-worktrees\<id>`, keeping external session identity unchanged.
  - Added `.degradation.json` sidecar metadata ensuring degraded worktrees survive across DSH Hub process restarts.
  - Added `DSH_CREW_MAX_PERMISSION` environment ceiling ensuring non-escalating permission delegation.

- **Structured Summary Contract & Result Offloading**:
  - Automatically appends standardized summary contracts: read-only tasks return `VERDICT` + `FINDINGS`; modification tasks return `CHANGED` + `VERIFIED` + `UNVERIFIED`.
  - Added automatic result offloading: settled outputs exceeding `inline_limit` (default 1500 tokens / 4000 characters) or failed tasks are automatically written to `<cwd>/.dsh-reports/` with `.gitignore` managed idempotently, saving 85%+ host context window.

- **Antigravity Fine-Grained Permissions**:
  - Split MCP tools into Safe (4 low-risk query tools auto-allowed) and Sensitive (4 dispatch/cancel/session tools asking by default).
  - Added CLI flag `--agy-permissions=safe|all|dispatch|none` and one-click rule copier for Antigravity Desktop App `Global Permissions`.

- **Concurrent Read-Only Execution**:
  - Supported `allow_concurrent_cwd: true` on read-only tasks, unlocking concurrent multi-worker code exploration without workspace write-lock contention.

---

### 🐛 Bug Fixes & Deep Hardening (14 Confirmed Defects Resolved)

1. **Job Cancel 415 Blocking (`0115753`)**: Fixed missing `content-type: application/json` in `dsh_worker_cancel` calls that caused requests to be rejected by P0 JSON guards.
2. **Async Spawn Silent Downgrade (`272bb69`)**: Replaced default Zod parameter stripping with `.passthrough()` and explicit rejection (`PERSISTENT_ASYNC_UNSUPPORTED`) when `persistent` parameters are passed to `dsh_spawn_worker`.
3. **Two-Way ACL False-Positive & Detection Fixes (`cadd24d`, `c8cb5a9`)**: Fixed Win32 ACL error detection to detect stripped stack traces while preventing false positives caused by code comments or string mentions of ACL APIs.
4. **Worktree Degradation Survival (`4d36d24`)**: Guaranteed degraded worktree paths and cwd locks persist and resume properly across Hub restarts.
5. **Caller Watchdog Timeout (`e8e2df6`)**: Replaced hardcoded 30-minute watchdog with dynamic budget derived from caller `timeout_seconds`.
6. **Lenient Preset Inheritance (`7e6aae7`)**: Normalized explicit `preset: "default"` on follow-up turns to prevent false `SESSION_PRESET_MISMATCH` errors.
7. **CWD Advisory Lock Holding on Timeout (`fa097df`)**: Prevented premature release of workspace locks when a timed-out turn is still executing in the Hub runtime.
8. **Session Close Revival Race (`1d8f726`)**: Fixed race condition between `closePersistentSession` and late `agents.resume` events via monotonic `turnEpoch` validation.
9. **Empty Session ID Exploit (`a5eda58`)**: Fixed `session_id: ""` falsy fallback that previously dispatched a silent one-shot job instead of validating existence.
10. **Client Session Close Feedback (`99f1798`)**: Isolated session close failure state so errors are not masked by the 3-second polling cycle.
11. **JSON Content-Type Guards (`1d8f726`)**: Enforced strict `application/json` content-type verification across all 9 Hub mutating routes.
12. **CWD Path Canonicalization (`1d8f726`)**: Normalized casing and directory separators across all session validation paths.
13. **Undici Long-Polling Protection**: Maintained `MAX_POLL_SLICE_SECONDS = 60` to eliminate 300-second Node HTTP header timeout disconnections.
14. **Strict Host Realm Isolation**: Enforced zero `@deepseek-ai/*` imports across all Hub and MCP modules, communicating exclusively via DSH runtime-injected contexts.

---

### ⚠️ Breaking Changes & Migration Notes

- `dsh_spawn_worker` now explicitly rejects `persistent` and `session_id` arguments with error code `PERSISTENT_ASYNC_UNSUPPORTED`.
- When an `auto` task degrades to a Git Worktree on Windows, the returned payload includes `worktree_path`, `isolation: "git-worktree"`, and `degraded_from`.
- Upstream `@zseven-w/dsh-crew` and `dsh-crew-x` should not be enabled simultaneously in the same host configuration to avoid tool name collisions.
