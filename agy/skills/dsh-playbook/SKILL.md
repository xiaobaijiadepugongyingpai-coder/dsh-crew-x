---
name: dsh-playbook
description: How to dispatch well — choosing flash vs pro, writing self-contained briefs, parallelism, verifying results, and guardrails
---

# DSH Crew — Dispatch Playbook

Decision layer only — the mechanics live in the tool schemas. Every default below is a starting point the main session may override in flight.

## 1. Core tools & the 5 orthogonal primitives

| Tool | One line |
|---|---|
| `dsh_run_worker` | Blocking one-shot return; `persistent: true` or `session_id` opts into a persistent session. New `installAgy` installs default MCP `timeoutSeconds: 7200`. |
| `dsh_spawn_worker` | Background fan-out; returns a `job_id`, never a result. Stateless by design. |
| `dsh_worker_status` | Live jobs plus the cwd advisory locks. |
| `dsh_worker_result` | Final result (`wait_seconds`, `inline_limit`, `full_reply`, `report_index`). |
| `dsh_worker_cancel` | Terminate a job or in-flight turn and release its lock. |
| `dsh_session_close` | Destroy one persistent session; the id is tombstoned (`SESSION_CLOSED`). |
| `dsh_worker_config` | Read/set defaults (`default_effort`, `default_tier`, `report_dir`, `persistent_sessions`, …). |
| `dsh_worker_probe` | No-op probe of a `provider`/`model` route or a `tier`. |

Five per-dispatch primitives — orthogonal, combine freely:

| Primitive | Default | Behaviour |
|---|---|---|
| `stall_timeout_sec` | `120` | `0` disables. No session/event progress → fast `stalled` snapshot instead of an indefinite hang. |
| `on_approval` | `'abort'` | Returns `approval_required` + `blockedAction` immediately; `'wait'` keeps waiting for the approval. |
| `max_steps` / `max_output_tokens` | `null` | No cap. On trip → `budget_exceeded`, workspace left intact for triage. |
| `default_effort` | UI panel | `off \| high \| max`. `workbuddy/deepseek-v4.1-flash` rejects `off` — pass `high`. |
| `inline_max_chars` | `20000` | Plain in-band pass-through; `0` forces offload with exact line numbers in `report_index`; `-1` forbids offload. |

## 2. Background zero-polling follow mode

```text
dsh_spawn_worker(...)            -> job_id
run_command (native background)  -> node <repo>/scripts/dsh-watch.mjs --job <id1[,id2...]> [--mode all|any] [--deadline 900] [--poll 4]
                                    # optional second guard: schedule(DurationSeconds, TimerCondition)
watcher exits                    -> one single-line JSON, < 150 chars, wakes the main agent
dsh_worker_result(job_id)        -> only when that payload calls for it
```

The watcher polls; the main session never loops on `dsh_worker_status`. `--job` accepts comma-separated IDs with `--mode all|any`; `--deadline` defaults to `900` seconds and `--poll` defaults to `4` seconds. On deadline expiry the watcher exits non-zero with the last known `stalled`/running snapshot.

## 3. Strategy reference (main session decides in flight)

- **Blocking return / persistent session** → `dsh_run_worker`; **background concurrent fan-out** → `dsh_spawn_worker` + `dsh-watch.mjs`. No 180s routing cutoff is imposed.
- **Tier** — `flash` for mechanical, well-scoped work; `pro` for multi-file change, debugging, design judgment. In doubt start on flash: `escalate_on_failure` retries a failed blocking run once on pro, so evidence decides.
- **Large deliverables** → `inline_max_chars: 0`: the worker writes its report to the blackboard and returns `report_index`; read only the cited slices.
- **After `stalled` / `approval_required` / `budget_exceeded` / `dispose_timed_out: true`** you hold a workspace snapshot, not a verdict. Choose: accept the files already changed, re-brief and continue, or hand back to the human. Never blindly retry into the same lock.
- **Persistent sessions** — 1:1 binding (one subagent ↔ one session), `dsh_session_close` before that subagent ends, rotate near 10 turns. Review and audit work is always one-shot: a fresh context per verdict.
- **`cwd-lock`** — writes are exclusive; `allow_concurrent_cwd: true` is read-only only, never two writers. Locks self-heal by reverse lookup, so a refusal names a live holder rather than a dead one.
- **Brief** — absolute paths, exact acceptance criteria, what not to touch, explicit `effort` + `permission`, and no commit/push unless authorised. Read-only briefs end in `VERDICT/FINDINGS`; write briefs in `CHANGED/VERIFIED/UNVERIFIED`.
- **Windows fact** — `node --test` under the DSH Windows sandbox can hit `spawn EPERM` with default multi-process isolation; use `node --test --test-isolation=none` for a single process.
