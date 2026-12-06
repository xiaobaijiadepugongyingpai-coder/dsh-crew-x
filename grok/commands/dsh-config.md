---
description: Show or set this session's DSH worker defaults (tier / effort / mode / timeout / on-off)
---

User input: $ARGUMENTS

Parse the input into key=value pairs. Accepted keys: `enabled=true|false`, `tier=flash|pro`, `effort=off|high|max`, `mode=auto|hub|standalone`, `timeout=<seconds>`, `policy=auto|flash-only|pro-only`, `escalate=true|false`, `origin_depth_limit=<1-32>`, `preset_flash=<preset id|default>`, `preset_pro=<preset id|default>`, `report_dir=<path|"">`, `flash_provider=<provider id|"">`, `flash_model=<model|"">`, `pro_provider=<provider id|"">`, `pro_model=<model|"">`, `stall_timeout_sec=<seconds|0>` (default `180`; `0` disables), `on_approval=abort|wait`, `max_steps=<int|null>`, `max_output_tokens=<int|null>`, `inline_max_chars=<int>` (`20000` default; `0` forces offload with `report_index`; `-1` disables offload), `persistent_sessions=true|false` (only active in Antigravity + Hub mode), `reset`. Map them onto the `dsh-crew__dsh_worker_config` tool arguments (tier→default_tier, effort→default_effort, timeout→default_timeout_seconds, policy→tier_policy, escalate→escalate_on_failure, origin_depth_limit, preset_flash/preset_pro, report_dir, flash_provider/flash_model/pro_provider/pro_model, stall_timeout_sec, on_approval, max_steps, max_output_tokens, inline_max_chars, and persistent_sessions pass through unchanged) and call it. With no arguments, call the tool with no arguments to read the current configuration.

Then show the returned configuration (including `hub_reachable`) as one compact table, and name the fields that changed if anything did. Reply in the language the user is writing in. Do nothing else.
