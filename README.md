<p align="center">
  <img src="docs/assets/banner.svg" alt="DSH Crew X — DeepSeek Harness Worker Orchestrator" width="100%" />
</p>

<p align="center">
  <strong>Production-Grade <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a> Worker Orchestrator</strong><br />
  <sub>Opt-In Persistent Sessions &bull; Stall &amp; Approval Guards &bull; Zero-Polling Watcher &bull; Dynamic Hub Discovery &bull; 4-Tier Permissions &bull; Indexed Char Offload</sub>
</p>

<p align="center">
  <a href="README.md"><strong>English</strong></a> &bull;
  <a href="README.zh.md">简体中文</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-crew-x"><img src="https://img.shields.io/npm/v/dsh-crew-x?color=cb3837&label=npm" alt="npm version" /></a>
  <a href="https://github.com/xiaobaijiadepugongyingpai-coder/dsh-crew-x/releases"><img src="https://img.shields.io/github/v/release/xiaobaijiadepugongyingpai-coder/dsh-crew-x?include_prereleases&color=2563eb&label=release" alt="GitHub Release" /></a>
  <a href="https://github.com/xiaobaijiadepugongyingpai-coder/dsh-crew-x/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MIT-16a34a.svg" alt="License: MIT" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-%E2%89%A518.0.0-2563eb.svg" alt="Node.js >= 18" /></a>
  <img src="https://img.shields.io/badge/MCP-8%20Tools-7c3aed.svg" alt="8 MCP Tools" />
  <a href="https://github.com/ZSeven-W/dsh-crew"><img src="https://img.shields.io/badge/Forked%20from-ZSeven--W%2Fdsh--crew-ea580c" alt="Forked from ZSeven-W/dsh-crew" /></a>
</p>

<p align="center">
  <a href="#-key-differences-from-upstream">vs Upstream</a> &bull;
  <a href="#-production-workflows">Workflows</a> &bull;
  <a href="#-quick-start">Quick Start</a> &bull;
  <a href="#-architecture--mcp-reference">Architecture &amp; Tools</a> &bull;
  <a href="CHANGELOG.md">Changelog</a>
</p>

---

## 🖥️ Control Plane & Live Orchestration

`dsh-crew-x` mounts directly into the **DSH Settings Panel** as both a visual configuration center and a live multi-workspace jobs board:

<p align="center">
  <img src="docs/assets/hero-dispatch.png" alt="DSH Crew X Dispatch Policy & Tier Model Bindings" width="100%" />
</p>
<p align="center"><sub>Real DSH Desktop UI: visual <code>flash</code> / <code>pro</code> provider &amp; model bindings, preset controls, route probe, and opt-in persistent session settings</sub></p>

<p align="center">
  <img src="docs/assets/hero-sessions.png" alt="DSH Crew X Active Persistent Sessions & Worker Jobs Board" width="100%" />
</p>
<p align="center"><sub>Real DSH Desktop UI: live persistent session pool &amp; per-workspace worker jobs grouping (<code>↻ session #turn</code> badges &amp; parallel read-only tasks)</sub></p>

---

## 📖 Fork Context & Upstream Credit

This repository is a hard fork of [**ZSeven-W/dsh-crew**](https://github.com/ZSeven-W/dsh-crew) (`0.1.0-rc.15`, MIT License).

- **Upstream Credit**: Full credit to `ZSeven-W` for designing the clean three-surface DSH subagent protocol (`Host ↔ MCP ↔ DSH Hub`).
- **Why `dsh-crew-x` Exists**: Upstream keeps execution strictly stateless and minimal. `dsh-crew-x` is engineered for **heavy-duty, multi-turn, and Windows enterprise workflows**—adding opt-in persistent sessions, dynamic port discovery for DSH Desktop, per-task sandboxing with automatic Windows Git Worktree fallback, and threshold-based report offloading.

---

## ⚡ Key Differences from Upstream

| Capability | Upstream `ZSeven-W/dsh-crew` | Enhanced `dsh-crew-x` | Practical Impact |
|---|---|---|---|
| **Session Lifecycle** | Strictly stateless (one-shot); context discarded every turn | **Opt-In Persistent Sessions (`persistent: true`)**<br>1:1 binding, idle reaper (`1–1440m`), turn-level watchdog (`turnEpoch`) | Eliminates redundant repo re-reads and token waste in multi-turn debugging |
| **Hub Discovery** | Static loopback port (`3080`); breaks on port change | **Atomic `hub.json` Discovery + CAS Hot Reconnect** | Works seamlessly with DSH Desktop's randomized ports across restarts |
| **Model Routing** | Manual `config.json` edits with no live validation | **Visual Catalog Dropdowns + Custom IDs + Route Probe** | Enumerates live DSH providers and tests real tool-call capability in one click |
| **Sandbox & Windows ACL** | Global mode; restricted paths fail with `Win32 5 Access Denied` | **4-Tier Per-Task Permissions + Ceiling + Auto-Worktree** | Least-privilege per task; auto-degrades to `%TEMP%\dsh-crew-worktrees` on ACL failure |
| **Output Management** | Full multi-thousand-token output inlined into host chat | **Char-Threshold Offload (`inline_max_chars: 20000`) + `report_index`** | Saves 85%+ host context window with 1-based heading line ranges &amp; `tail_summary` |
| **Workspace Concurrency** | One worker per directory at a time | **Exclusive Write Lock (Self-Healing) + `allow_concurrent_cwd` for Reads** | Run multiple parallel `flash` read-only auditors safely; reverse-lookup evicts stale locks |
| **Stall &amp; Budget Guards** | Unbounded hangs on stalls, approvals, or runaway loops | **5 Orthogonal Primitives (`stall_timeout_sec`, `on_approval`, `max_steps`, `max_output_tokens`, `inline_max_chars`)** | Fast-aborts stalled/approval-blocked turns, enforces clean `budget_exceeded` stops, bounds `dispose()` |
| **Waiting Model** | Repeated manual status polling burning host context | **Zero-Polling Watcher (`scripts/dsh-watch.mjs`)** | Silent background wait for single/multi jobs (`--mode all\|any`); wakes host with one `< 150`-char JSON line |

---

## 🎯 Production Workflows

### 1. Parallel Code Auditing Without Context Bloat

<p align="center">
  <img src="docs/assets/report-offload-compare.svg" alt="Unbounded Inline vs Threshold Auto-Offload" width="96%" />
</p>

Dispatch multiple `read-only` workers concurrently against the same repository (`allow_concurrent_cwd: true`). Any output exceeding `inline_max_chars` (default `20000` chars; `0` = always offload with 1-based `report_index` heading slices, `-1` = never offload; legacy `inline_limit` also supported) or ending in a non-`done` state is automatically saved to `<cwd>/.dsh-reports/` (with `.gitignore` managed idempotently), returning only the parsed structured summary, `report_index`, and `tail_summary` to the host:

```json
// MCP tool call: dsh_spawn_worker (Worker 1 — Auth Audit)
{
  "task": "Audit src/auth for JWT refresh replay vulnerabilities",
  "tier": "flash",
  "permission": "read-only",
  "allow_concurrent_cwd": true
}
```

```json
// MCP tool call: dsh_spawn_worker (Worker 2 — DB Audit, runs concurrently)
{
  "task": "Audit src/db for SQL injection risks and unindexed queries",
  "tier": "flash",
  "permission": "read-only",
  "allow_concurrent_cwd": true
}
```

---

### 2. Multi-Turn Iterative Debugging (Persistent Sessions)

<p align="center">
  <img src="docs/assets/persistent-session-demo.svg" alt="Persistent Session Lifecycle" width="96%" />
</p>

Available in **DSH Hub + Antigravity** (opt-in via DSH Settings or `dsh_worker_config({ persistent_sessions: true })`). A forwarding subagent binds 1:1 to a DSH Hub session across turns and explicitly tears it down when done:

```json
// Turn 1 — Create persistent session
// Tool: dsh_run_worker
{
  "task": "Diagnose why test #104 intermittently times out in src/hub/index.mjs",
  "tier": "pro",
  "persistent": true
}
// -> Returns session_id: "session-9b1c4f8a-4e36-40e0-9f78-71d8c08716e1", turnIndex: 1
```

```json
// Turn 2 — Continue on the same session (full history & tool outputs preserved)
// Tool: dsh_run_worker
{
  "session_id": "session-9b1c4f8a-4e36-40e0-9f78-71d8c08716e1",
  "task": "Apply the turnEpoch guard we identified and run the test suite"
}
```

```json
// Turn 3 — Explicit teardown (registers tombstone; future reuse returns SESSION_CLOSED)
// Tool: dsh_session_close
{
  "session_id": "session-9b1c4f8a-4e36-40e0-9f78-71d8c08716e1"
}
```

---

### 3. Windows Desktop Zero-Config & ACL Fallback

- **Dynamic Port Hot-Reconnect**: On boot and on loopback requests, the DSH Hub atomically writes its live URL and PID to `~/.config/dsh-crew/hub.json`. The MCP client resolves live candidates via CAS-protected failover—surviving DSH Desktop restarts with zero manual config.
- **Resilient `auto` Worktree Degradation**: Tasks using `permission: "auto"` execute with `workspace-write`. If Windows restricts directory ACLs (`SetNamedSecurityInfoW` / `Win32 5`), the Hub automatically provisions an isolated Git Worktree under `%TEMP%\dsh-crew-worktrees\<id>` with `.degradation.json` sidecar metadata—keeping external `session_id` and `cwd` validation intact across restarts.

---

## 🚀 Quick Start

### 1. Install into DSH (npm — Recommended)

Install `dsh-crew-x` directly into your DSH profile from npm:

```bash
dsh plugin --profile web add dsh-crew-x
dsh web
```

<details>
<summary>Alternative: Build &amp; link from source (for local development)</summary>

```bash
git clone https://github.com/xiaobaijiadepugongyingpai-coder/dsh-crew-x.git
cd dsh-crew-x
pnpm install
npm run build
dsh plugin --profile web add link:/path/to/dsh-crew-x
dsh web
```

</details>

> **Standalone Fallback Only**: When no DSH instance is running, workers can fall back to standalone execution if `DEEPSEEK_API_KEY` is configured in `~/.config/dsh-crew/.env` (see `.env.example`).

### 2. Connect External AI Hosts

Use the built-in installer CLI to register the MCP server, role definitions, skills, and permissions:

```bash
# Install all 4 supported hosts (Claude Code, Codex, Antigravity, Grok)
node src/install/cli.mjs all

# Or install individual hosts:
node src/install/cli.mjs agy --agy-permissions=safe  # Antigravity (auto-allows 4 safe query tools; writes MCP timeoutSeconds: 7200)
node src/install/cli.mjs claude --statusline        # Claude Code (installs statusline.sh; use `hud` for claude-hud)
node src/install/cli.mjs codex                      # OpenAI Codex CLI (tool_timeout_sec = 7200)
node src/install/cli.mjs grok                       # Grok Build CLI
```

> [!WARNING]
> **Migration & Breaking Changes**:
> 1. **Do Not Mix**: Never enable upstream `@zseven-w/dsh-crew` and `dsh-crew-x` simultaneously in the same host—MCP tool names will collide.
> 2. **Async Persistent Refusal**: `dsh_spawn_worker` strictly runs in one-shot mode. Passing `persistent` or `session_id` (even `false` or `""`) is explicitly rejected with `PERSISTENT_ASYNC_UNSUPPORTED`.
> 3. **Worktree Metadata**: When an `auto` task triggers Windows ACL fallback, the response explicitly includes `worktree_path`, `isolation: "git-worktree"`, and `degraded_from`.
> 4. **0.2.2 Default Guards & Antigravity Upgrade**: `stall_timeout_sec` defaults to `120` and `on_approval` defaults to `'abort'` (`approval_required` fast-abort; pass `'wait'` to keep waiting). `max_steps` / `max_output_tokens` settle cleanly with `stopReason: "budget_exceeded"`. Existing Antigravity users should re-run `node src/install/cli.mjs agy` (or reinstall in DSH) to sync `timeoutSeconds: 7200` and the updated `dsh-playbook/SKILL.md`.

---

## 🏗️ Architecture & MCP Reference

<p align="center">
  <img src="docs/assets/architecture-en.svg" alt="DSH Crew X Three-Surface Architecture" width="100%" />
</p>

### 🛠️ 8 MCP Tools

| Tool | Role | Key Parameters |
|---|---|---|
| `dsh_run_worker` | Blocking execution (supports persistent sessions) | `task`, `tier`, `effort`, `worker`, `cwd`, `timeout_seconds`, `permission`, `preset`, `allow_concurrent_cwd`, `persistent`, `session_id`, `stall_timeout_sec`, `on_approval`, `max_steps`, `max_output_tokens`, `inline_max_chars`, `inline_limit`, `full_reply` |
| `dsh_spawn_worker` | Asynchronous background dispatch (one-shot only) | `task`, `tier`, `effort`, `worker`, `cwd`, `permission`, `preset`, `allow_concurrent_cwd`, `stall_timeout_sec`, `on_approval`, `max_steps`, `max_output_tokens` |
| `dsh_worker_status` | List live Hub / Standalone / CLI jobs & self-healing CWD locks | *(none)* |
| `dsh_worker_result` | Retrieve settled output (`done`, `budget_exceeded`, `needs_input`, etc.) with `report_index` & `tail_summary` | `job_id`, `wait_seconds`, `inline_max_chars`, `inline_limit`, `full_reply` |
| `dsh_worker_cancel` | Terminate a running worker (soft-cancel + bounded dispose) and release its CWD lock | `job_id` |
| `dsh_worker_config` | Inspect or override session configuration at runtime | `persistent_sessions`, `default_tier`, `mode`, `report_dir`, `preset_flash`, `preset_pro`, `flash_provider`, `flash_model`, `stall_timeout_sec`, `on_approval`, `max_steps`, `max_output_tokens`, `inline_max_chars`, `reset`, etc. |
| `dsh_worker_probe` | Zero-side-effect no-op tool-call route probe | `tier`, `provider`, `model` |
| `dsh_session_close` | Explicitly destroy a persistent session (tombstone) | `session_id` |

### 🔭 Zero-Polling Watcher (`scripts/dsh-watch.mjs`)

For background jobs launched via `dsh_spawn_worker`, run the zero-dependency watcher in a background shell instead of polling `dsh_worker_status`:

```bash
node scripts/dsh-watch.mjs --job <id1[,id2...]> [--mode all|any] [--deadline 900] [--poll 4]
```

It stays completely silent while polling and emits one `< 150`-character JSON line on settlement (`0`), bad args/unreachable Hub (`1`), or deadline (`2`).

<details>
<summary><strong>⚙️ Configuration, Environment Variables &amp; Verification Gates</strong></summary>

#### Global Config: `~/.config/dsh-crew/config.json`
```jsonc
{
  "mode": "auto",                                    // auto | hub | standalone
  "default_tier": "flash",                           // flash | pro
  "default_effort": "max",                           // off | high | max
  "persistent_sessions": false,                      // Global opt-in toggle
  "persistent_session_idle_timeout_enabled": true,   // Auto-reap idle sessions
  "persistent_session_idle_timeout_minutes": 30,     // Idle threshold (1–1440 min)
  "preset_flash": "default",                         // DSH agent preset for flash
  "preset_pro": "default",                           // DSH agent preset for pro
  "report_dir": "",                                  // Custom report path (empty = <cwd>/.dsh-reports/)
  "stall_timeout_sec": 120,                          // Silence watchdog in seconds (0 = disable)
  "on_approval": "abort",                            // abort | wait on DSH approval/asked
  "max_steps": null,                                 // Hard step cap (null = unlimited)
  "max_output_tokens": null,                         // Hard output token cap (null = unlimited)
  "inline_max_chars": 20000                          // >0 threshold | 0 force offload | -1 never offload
}
```

#### Environment Variables
- `DSH_CREW_MAX_PERMISSION`: Enforces non-escalating permission ceiling (`read-only` | `workspace-write` | `auto` | `full-access`).
- `DSHPLUGIN_CREW_HUB`: Overrides `hub.json` discovery with a fixed loopback Hub URL.
- `DSH_CREW_ORIGIN_CHAIN` / `DSH_CREW_DEPTH`: Tracks cross-process dispatch chains to block cycles and limit recursion depth (default `3`).

#### Local Verification Gates
```bash
npx tsc -p tsconfig.client.json --noEmit
npm run build
npm test
node scripts/verify-wpc10-client.mjs
npm run smoke:cwd
npm run smoke:mcp
```

</details>

---

## 📄 License & Credits

Licensed under the **[MIT License](LICENSE)**.

- **Upstream**: Copyright (c) 2026 [ZSeven-W](https://github.com/ZSeven-W/dsh-crew)
- **Fork Enhancements**: Copyright (c) 2026 [xiaobaijiadepugongyingpai-coder](https://github.com/xiaobaijiadepugongyingpai-coder)
