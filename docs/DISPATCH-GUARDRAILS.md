# `dsh-crew-x` 调用避坑指南（Dispatch Guardrails）

> **目标读者**：调用 `dsh-crew-x` 派发 `ds-flash` / `ds-pro` 子代理的宿主主代理（Antigravity / Claude Code / Codex / Grok）及项目维护者。  
> **适用基线**：`dsh-crew-x v0.2.1`（Windows 11 环境）。**Batch 2a 已完成**：one-shot 停滞看门狗、`approval/asked` 观测快断（`on_approval`）、有界 `dispose()` 强制终态、`cwd-lock` 反查自愈、零轮询监听脚本 `scripts/dsh-watch.mjs` 均已合入。  
> **使用方式**：在派发任何子任务前读取本文件并严格执行；本文已压缩篇幅，避免增加主代理上下文负担。

---

## 一、快速决策速查表

| 任务特征 | 派发工具 | 推荐权限 | `effort` 显式传参 | 等待与回收策略 |
|---|---|---|---|---|
| 需要单次阻塞返回或持久会话 | `dsh_run_worker` | 按最小权限 | `off` / `high` | 直接等待返回；新安装默认 MCP `timeoutSeconds: 7200` |
| 定向文件检索、清单核对、格式检查 | `dsh_spawn_worker` | `read-only`（可设 `allow_concurrent_cwd: true`） | `off` / `high` | `scripts/dsh-watch.mjs` 后台跟跑，终态自动唤醒 |
| 跨文件代码/配置审计 | `dsh_spawn_worker` | `read-only`（可并发） | `high`（高难场景 `max`） | 同上，`wait_seconds` 按实际需要设置 |
| 大文档重写、批量代码修改 | `dsh_spawn_worker` | `workspace-write` 或 `auto`（**独占锁，禁并发**） | `high` | `dsh-watch.mjs` 跟跑，可选 `schedule` 兜底 |
| 需本机提权或执行测试/构建校验 | **禁止交由子代理** | — | — | 由子代理输出校验命令清单，**主代理在宿主侧执行** |

---

## 二、6 条硬性避坑红线

### 1. MCP 超时与调用机制
- 新执行的 `installAgy` 默认向 Antigravity 的 `dsh-crew` MCP 配置写入 `timeoutSeconds: 7200`；重装保留已有合法非零整数，也可通过安装选项显式覆盖。
- `dsh_run_worker` 单次阻塞返回，并支持持久会话；`dsh_spawn_worker` + `dsh-watch.mjs` 用于后台并发扇出。这是调用机制差异，不设人为耗时绕行门槛。
- 仅尚未重装的旧配置仍受原 180 秒 MCP 超时约束；遇到超时时先确认原任务状态，不要重复派发。`dsh_worker_result` 的 `wait_seconds` 可按实际需要设置，不再统一限制为 `<= 120`。

### 2. 零轮询终态唤醒 + 外层硬上限
- **严禁连续多轮手动调用 `dsh_worker_status` / `dsh_worker_result`**（高上下文下每次轮询都会产生巨额 `cache_read` 浪费）。
- 派发长任务后，用**原生后台 `run_command`** 运行监听脚本，实现零轮询终态自动唤醒：
  ```text
  node <repo>/scripts/dsh-watch.mjs --job <id1[,id2...]> [--mode all|any] [--deadline 900] [--poll 4]
  ```
  `--job` 支持逗号分隔多个任务 ID（配合 `--mode all|any`），`--deadline` 默认 `900` 秒（可省略），`--poll` 默认 `4` 秒。脚本退出时输出 **< 150 字符的单行 JSON**，主代理被自动唤醒后再按需调用 `dsh_worker_result`。
- 如需额外提醒，可选用 `schedule(DurationSeconds, TimerCondition)`；具体时长由调用方决定，不设统一强制门槛。

### 3. 源头防卡死（停滞看门狗已内置）
- **停滞看门狗**：`stall_timeout_sec` 默认 `120`，无 session/event 进展时快断返回 `stalled` 现场快照（`0` 可关闭）。不再依赖人工比对步数判死。
- **审批快断**：`on_approval` 默认 `'abort'`，遇审批请求立即返回 `approval_required` + `blockedAction`，不再无限期挂起；确需等待时显式传 `'wait'`。
- **Brief 必须明文禁令**：所有只读审计与文档/代码编写子任务，必须在 `prompt` 中明文禁止执行 `npm test`、构建脚本、`powershell` 校验或任何可能触发提权/交互输入的终端命令。
- **Windows 客观环境事实**：DSH Windows 沙盒内直接运行 `node --test` 时，默认多进程隔离可能遇到 `spawn EPERM`；单进程测试使用 `node --test --test-isolation=none`。这只是执行方式差异，不是派发限制。

### 4. 文件白名单与 `effort` 控费
- **严控探索范围**：每个子任务仅提供 **2–6 个精确文件路径**，禁止传入 `src/**`、`tests/**` 等宽泛通配目录；除非明确需要，显式禁止读取 `tests/`、`lib/`、`node_modules/`。
- **禁止继承默认 `effort: max`**：每次派发必须显式传入 `effort`，取值统一为 **`off` | `high` | `max`**（检索/核对用 `off`，跨文件推断用 `high`，仅高难场景用 `max`）。
  - ⚠️ `workbuddy/deepseek-v4.1-flash` **不支持 `off`**，为该路由派发时需传 `high`。
- 要求子代理按结构化 Checklist 输出结论，不要长篇复述源码全文。

### 5. `cwd-lock` 锁与权限红线
- 同一工作区 `cwd` 下：`read-only` 可通过 `allow_concurrent_cwd: true` 并发运行；`workspace-write` / `auto` 独占锁，**严禁与其他任何读/写任务并行派发**（锁冲突会直接拒绝，不会自动排队）。
- 严守最小权限原则，绝不主动升格 `full-access`（仅在用户明确授权的单次调用中使用）。
- **锁已具备反查自愈**：`dispose()` 有界强制终态，`cwd-lock` 拒绝信息会反查真实持有者（job id、backend、启动时间），不再出现“内存僵死锁需重启 MCP/Hub”的过渡期问题。
- 仅在结果携带 **`dispose_timed_out: true`** 时提示：后台仍可能有残留子进程在跑，验收前先核实工作树改动，必要时手工清理。

### 6. 保护主代理上下文
- 大文件排查、全量源码核对统一下沉给 `ds-flash`，主代理只消费 `.dsh-reports/*.md` 的结构化摘要，避免在主会话直接展开大源码。
- 大交付物可传 `inline_max_chars: 0` 强制落盘到黑板，返回带精确行号的 `report_index`，主代理按需局部 `read_file`。
- 复杂任务按阶段拆分（如“审计定方案”与“批量改文件”分两个干净会话，通过 `.dsh-reports/` 交接）；主上下文接近 150k–200k 时主动建议用户开启新会话。

---

## 三、标准子任务 Brief 模板

调用 `dsh_spawn_worker` 填写 `prompt` 时，直接套用以下模板：

~~~text
【目标】<一句话描述唯一产出目标>

【允许读取/修改的文件白名单】
- <精确文件路径 1>
- <精确文件路径 2>

【硬性禁止（必须遵守）】
1. 禁止扫描或读取 tests/、lib/、node_modules/ 及白名单以外的无关目录。
2. 禁止执行 npm test、构建脚本、powershell 校验命令或任何可能触发提权/交互输入的终端命令。
3. 如需运行验证命令，仅在结果末尾列出命令清单交由宿主主代理执行，不要自行运行。

【输出要求】
- 直接按 Checklist 输出“文件路径 + 行号 + 问题/改动说明”，省略过程复述。
- 如发现关键信息超出白名单范围，立即停止并在末尾列出缺失文件路径，不要自行扩搜。
~~~

---

## 四、常见异常处置速查

| 异常现象 | 根因 | 立即处置动作 |
|---|---|---|
| `dsh_run_worker` 报超时中断 | 未重装旧配置可能仍使用 180 秒 MCP 超时；新安装默认为 `7200`（Hub 后台可能仍在跑） | 调 `dsh_worker_status` 确认原任务状态，再按需用 `dsh-watch.mjs` + `dsh_worker_result` 接管；可重装同步超时配置，**不要重复派发** |
| 返回 `stalled` 现场快照 | 停滞看门狗触发（默认 120s 无进展） | 检查已落盘文件后决定直接验收、剔除去终端命令后重派，或 `dsh_worker_cancel` 止损 |
| 返回 `approval_required` + `blockedAction` | 子代理触发审批（工具/权限/交互输入） | 主代理决定：宿主侧放行后传 `on_approval: 'wait'` 续跑，或剔除该动作重派 |
| 返回 `budget_exceeded` | 触碰 `max_steps` / `max_output_tokens` 上限 | 现场已保留，按已完成部分验收或调高预算重新派发 |
| 派发报 `cwd-lock` 冲突 | 同工作区有未结束写任务（拒绝信息含真实持有者） | 按拒绝信息定位并等待/取消该持有者作业，或换工作区、收窄为只读并发；无需重启 MCP/Hub |
| 结果携带 `dispose_timed_out: true` | 后台残留子进程未及时退出 | 验收前核实工作树改动，必要时手工清理残留进程后再重派 |
| 子代理反馈缺少白名单外文件 | 范围收敛生效（预期保护行为） | 主代理核实所需文件后，按精准新白名单窄化重派 |

---

## 五、演进与清理标记

**Batch 2a 已合入**（one-shot 心跳看门狗、`approval/asked` 观测快断、有界 `dispose()` 强制终态、`cwd-lock` 反查自愈、Node 零轮询监听脚本 `scripts/dsh-watch.mjs`），本文相应更新已完成：

1. ✅ 「第 2 条」已升级为：派发后通过原生后台 `run_command` 挂载 `scripts/dsh-watch.mjs`（零轮询 + 终态自动唤醒）；如需额外提醒可选用 `schedule(TimerCondition)`。
2. ✅ 已移除「第 3 条」中的“人工心跳判死”与「第 5 条」中的“内存僵死锁需重启 MCP/Hub”临时限制；现改为说明已具备停滞看门狗与锁反查自愈，仅在 `dispose_timed_out: true` 时提示后台残留子进程风险。

**长期保留（不随版本演进删除）**：

- 文件白名单：每个子任务 **2–6 个精确路径**，禁止宽泛通配目录。
- 显式传 `effort`：取值对齐为 **`off` | `high` | `max`**；`workbuddy/deepseek-v4.1-flash` 路由需传 `high`。
- **审计 / 文档 / 编码类子代理禁跑终端构建与测试校验**，一律由宿主主代理执行。
- 最小权限原则与写任务独占锁（`cwd-lock`）。
