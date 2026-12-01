---
description: Show live status of DSH worker jobs
---

Call the `dsh_worker_status` tool and present the result as one compact table: job id, tier/effort, status (including the current tool), progress (turn.step / tool calls), tokens, task summary, plus any cwd advisory locks (cwd + holder job id). If there are no jobs or locks, say so in one line. Reply in the language the user is writing in. Do nothing else.
