// Browser half of dsh-crew: integrations (install/update/restore),
// global worker configuration, and the live jobs table.
// Talks only to the plugin's own loopback routes.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';

import { reconcileGhosts, displayJobs, groupJobs, workspaceKey, basenameOf, abbrevPath, workspaceLocks, lockBadgeOf, statusInfoOf, ghostPidOf, procBadgeOf, dueProcProbes, groupJobsBySession, sessionTagOf, shortSessionId, timeAgo, closeOutcomeOf } from './jobs-view';
import {
  AGY_ALL_PERMISSION_RULES,
  AGY_SAFE_PERMISSION_RULES,
  agyDesktopPermissionsText,
  agyInitialPermissionSelection,
} from './agy-permissions-view';
import {
  formatProbeOutcome,
  modelSelectOptions,
  patchForModelChange,
  patchForProviderChange,
  providerSelectOptions,
  resolveEffectiveBinding,
  type ProviderCatalogEntry,
  type TierName,
  type TierProbeState,
} from './tier-binding-view';

// Build-time snapshot of the worker-profile registry — the same descriptors
// dsh_worker_config returns as worker_profiles (name / backend / label /
// model / effort / permission). The panel cannot call server tools and no
// loopback route exposes the registry yet, so the list is bundled into the
// client build; the source of truth stays src/worker-profiles.mjs.

export const inject = ['slots', 'locale'];

const API = '/_dsh/dsh-crew';

// ---------------------------------------------------------------------------
// Collapsible-state helpers. Integrations / global config are one-time setup
// (dsh-crew.settings.collapse.<section>); per-workspace job groups and their
// finished-job folds use dsh-crew.jobs.collapse.<workspace-hash> and
// dsh-crew.settings.collapse.finished-jobs.<workspace-hash> (WPC13). When
// localStorage is unavailable (privacy mode, sandboxed iframe, …) we degrade
// to session-only memory. First visit defaults to expanded.
const COLLAPSE_PREFIX = 'dsh-crew.settings.collapse.';
const WS_COLLAPSE_PREFIX = 'dsh-crew.jobs.collapse.';
const collapseSessionMemory: Record<string, boolean> = {};

function readCollapsed(key: string, defaultCollapsed = false): boolean {
  let stored: string | null = null;
  try { stored = window.localStorage.getItem(key); } catch { /* storage unavailable */ }
  if (stored === '1') return true;
  if (stored === '0') return false;
  return collapseSessionMemory[key] ?? defaultCollapsed;
}
function persistCollapsed(key: string, collapsed: boolean): void {
  try { window.localStorage.setItem(key, collapsed ? '1' : '0'); }
  catch { collapseSessionMemory[key] = collapsed; }
}

// Orphan ghosts (WPC10): running jobs the panel saw that later vanished from
// an OK /jobs response without reaching a terminal state. Persisted under
// dsh-crew.jobs.ghosts so a page reload does not erase the trace of a job
// that died while nobody was looking (the WPC10 incident). Same try/catch
// degradation as the collapse keys.
const GHOST_STORE_KEY = 'dsh-crew.jobs.ghosts';
const ghostSessionMemory: Record<string, any> = {};
function readGhosts(): Record<string, any> {
  try {
    const raw = window.localStorage.getItem(GHOST_STORE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return ghostSessionMemory; }
}
function writeGhosts(ghosts: Record<string, any>): void {
  try { window.localStorage.setItem(GHOST_STORE_KEY, JSON.stringify(ghosts)); }
  catch { Object.assign(ghostSessionMemory, ghosts); }
}

/** Section open state + toggle, persisted under dsh-crew.settings.collapse.<section>. */
function useCollapseSection(section: string, defaultCollapsed = false): [boolean, () => void] {
  const [collapsed, setCollapsed] = useState<boolean>(() => readCollapsed(COLLAPSE_PREFIX + section, defaultCollapsed));
  const toggle = useCallback(() => {
    const next = !collapsed;
    setCollapsed(next);
    persistCollapsed(COLLAPSE_PREFIX + section, next);
  }, [section, collapsed]);
  return [collapsed, toggle];
}

/** Per-workspace job-group collapse, persisted under dsh-crew.jobs.collapse.<workspaceKey> (WPC13). */
function useWorkspaceCollapse(wsKey: string): [boolean, () => void] {
  const [collapsed, setCollapsed] = useState<boolean>(() => readCollapsed(WS_COLLAPSE_PREFIX + wsKey));
  const toggle = useCallback(() => {
    const next = !collapsed;
    setCollapsed(next);
    persistCollapsed(WS_COLLAPSE_PREFIX + wsKey, next);
  }, [wsKey, collapsed]);
  return [collapsed, toggle];
}

const COPY = {
  zh: {
    label: 'DSH Crew X',
    title: 'DSH Crew X',
    intro: '把 Claude Code / Codex 的子任务派给本实例的 DSH agent，在宿主里显示为原生子代理、进度可见。配置派发默认值、执行方式，以及接入视觉与生图能力，一键装进宿主。',
    integrations: '集成',
    collapse: '折叠', expand: '展开',
    installed: '已安装', notInstalled: '未安装', hud: 'HUD 段',
    install: '安装', update: '更新', restore: '还原',
    confirmRestore: (name: string) => `确定从 ${name} 移除 dsh-crew-x 集成？（settings 会先备份）`,
    globalConfig: '全局配置',
    globalHint: '修改即时保存到 ~/.config/dsh-crew/config.json；CC / Codex 的新会话自动读取为默认值（会话内可用 /dsh-crew-x:config 临时覆盖）。',
    tier: '默认档位', effort: '默认推理', mode: '执行模式', timeout: '默认超时(秒)', hubUrl: 'Hub 地址',
    tierPolicy: '档位策略', escalate: '失败升档',
    tierPolicyDesc: { auto: 'auto · orchestrator 自选', 'flash-only': '只用 flash', 'pro-only': '只用 pro' },
    escalateHint: 'flash 失败自动用 pro 重试一次',
    presetFlash: 'flash 模式', presetPro: 'pro 模式',
    builtInPresetNames: { standard: '标准模式', ptc: 'PTC 模式', minimal: '极简模式', cordis: '创造模式' } as Record<string, string>,
    multimodal: '多模态',
    visionProvider: '视觉 provider', visionModel: '视觉模型', imagegenProvider: '生图 provider',
    customProviders: '自定义 Provider', addProvider: '＋ 添加 Provider',
    noCustomProviders: '暂无。添加后会出现在上方的视觉 / 生图 provider 选择里。',
    providerName: '名称', modelsField: '模型列表（逗号分隔）',
    providerType: '接入方式', typeApi: 'API · 兼容 OpenAI 接口', typeCli: 'CLI · 本地命令',
    baseUrl: 'Base URL', apiKey: 'API Key', imagegenModel: '生图模型（留空=不提供生图）',
    visionCmd: '视觉命令（可选）', imagegenCmd: '生图命令（可选）',
    apiFormHint: '走 OpenAI 兼容接口：视觉调 {base}/chat/completions（图片以 base64 内联），生图调 {base}/images/generations。Key 保存在本机 ~/.config/dsh-crew/config.json，不会外发到第三方。',
    cliFormHint: '命令经 bash 执行，占位符会被安全引用后代入。视觉: {image} {question} {model}，stdout 即答案；生图: {prompt} {output} {size}，命令须把图片写到 {output}。两条命令至少填一条。',
    saveProvider: '保存', cancel: '取消', edit: '编辑', del: '删除',
    testProvider: '连通测试', testing: '测试中…',
    testTip: '按当前填写的内容实测：API 会检查可达性与鉴权并真发一次视觉请求；CLI 会检查可执行文件并真跑一次视觉命令。生图只校验配置，不实际出图。',
    testPass: '连通正常', testFail: '连通失败',
    staleHub: '本 DSH 实例还在跑旧版插件，缺少该接口 —— 重启 DSH 后再试',
    emptyResponse: (path: string, status: number) => `${path} → HTTP ${status}，响应为空`,
    badJson: (path: string, body: string) => `${path} → 非 JSON 响应: ${body}`,
    refreshModels: '重新从 CLI 获取模型列表',
    presetDefault: (id?: string) => `default · 跟随 DSH${id ? ` (${id})` : ''}`,
    progressTip: (t: string, turn: number, step: number, calls: number | string) => `耗时 ${t} · 第${turn}轮第${step}步 · ${calls} 次工具调用`,
    confirmDeleteProvider: (n: string) => `删除自定义 provider「${n}」？`,
    needName: '⚠ 名称必填', needCmd: '⚠ 视觉/生图命令至少填一条',
    needBaseUrl: '⚠ Base URL 必填', needModels: '⚠ 模型列表至少填一个',
    keySet: '已配置', keyPlaceholder: 'sk-…（留空则不发送 Authorization）',
    addModelTip: '添加模型到列表', removeModelTip: '从列表移除当前模型', modelPlaceholder: '模型 id，回车确认',
    capVision: '视觉', capImagegen: '生图',
    groupDispatch: '派发', groupRuntime: '运行', groupMultimodal: '多模态',
    cardDispatch: { t: '派发策略', d: 'orchestrator 未指定时的档位与推理强度，档位约束、失败升档、Agent 预设，以及 flash / pro 各自绑定的 DSH 模型路由。' },
    tierModels: '模型绑定',
    tierModelsHint: '从 DSH 已接入的 Provider 与模型目录中选择（留空恢复默认 deepseek-official）；点击右侧测试按钮可一键验证工具调用连通性。',
    providerLabel: 'Provider', modelLabel: '模型',
    tierProviderDefault: '默认 · deepseek-official',
    tierModelDefault: (id: string) => `默认 · ${id}`,
    providerUnknown: '未在当前列表',
    providerUnsupported: '不支持 worker',
    refreshProviders: '刷新 DSH 模型目录',
    providersLoadFailed: (msg: string) => `无法获取 DSH 模型目录：${msg}`,
    customModelTip: '手动输入模型 ID',
    confirmModelTip: '确认模型 ID',
    cancelModelTip: '取消编辑',
    customModelPlaceholder: '输入模型 ID，回车确认',
    resetTierBinding: '恢复默认',
    tierDefaultChip: '默认', tierCustomChip: '自定义',
    noModelsListed: '该 Provider 未枚举模型，可点击右侧 ✎ 手动输入模型 ID',
    probeTier: '测试连通性', probing: '测试中…',
    probeTip: '调用 /_dsh/dsh-crew/worker-probe 发送一次无副作用的 noop 工具调用，验证该路线能否真正驱动 worker 工具执行',
    probeVerified: '连通正常 · 工具调用已验证',
    probeNoToolCall: '模型有响应但未完成工具调用（可能不支持 tool calling）',
    probeTimeout: '请求超时（20s）',
    probeRouteError: '路线错误（请检查 Provider 鉴权、模型名或适配器支持）',
    probeFailed: (msg: string) => `探测失败：${msg}`,
    hubDiscoveryHint: (origin: string) => `当前实例地址：${origin}。Hub 启动时会自动同步到 ~/.config/dsh-crew/hub.json 供 MCP 动态发现；仅需固定非常驻地址时才需修改上方 Hub 地址。`,
    cardRuntime: { t: '执行与连接', d: 'worker 会话跑在本实例内还是独立进程，单个任务的超时上限，以及 CC / Codex 探测本实例的地址。' },
    cardMM: { t: '视觉与生图', d: '给纯文本的 DSH 模型借来眼睛和画笔：describe_image、会话贴图转写与 generate_image 都用这里的设置。' },
    cardCustomProv: { t: '自定义 Provider', d: '接入自己的 API 或本地命令；保存后会出现在上面的视觉 / 生图 provider 选择里。' },
    modeDesc: { auto: 'auto · 优先 hub', hub: 'hub · 必须 hub', standalone: 'standalone · 独立进程' },
    save: '保存', saved: '已保存', jobs: 'Worker 任务', empty: '当前没有 worker 任务。',
    statusRunning: '运行中', statusStalled: '疑似卡住', statusNeedsInput: '需输入', statusDone: '完成', statusFailed: '失败', statusCancelled: '已取消', statusOrphaned: '失联',
    statusTitle: (s: string) => `状态：${s}`,
    orphanWriterGone: (origin: string) => `所属实例已消失：写入该状态的进程（${origin}）已不存在，任务随它一起终止（最后状态 running）`,
    orphanVanished: (ago: string) => `任务从状态源消失（最后状态 running，${ago} 前最后一次见到）。很可能随所属实例退出而死亡；如果它其实在两次刷新间正常结束了，可点 × 清除`,
    orphanDismiss: '清除这条失联记录',
    procAliveBadge: '进程仍在',
    procKill: '杀死',
    procKilling: '终止中…',
    procKillDone: '已向失联进程发送终止信号',
    procKillAlreadyGone: '进程已不存在（可能已自行退出）',
    procAliveBadgeTip: (pid: number) => `任务已失联，但其工作进程仍在运行（pid ${pid}）：很可能是派活宿主崩溃后留下的孤儿进程`,
    procKillTip: (pid: number) => `杀死 pid ${pid}：先读取命令行校验确为 dsh-crew-x 工作进程（DSH 运行时 / agy / grok），再 SIGTERM，约 3 秒后仍存活则 SIGKILL`,
    finishedJobs: '已结束',
    noCwdGroup: '（未指定工作区）',
    lockBadgeTip: (h: any) => `「${h?.cwd ?? '此工作区'}」正被运行中任务持锁（job ${h?.jobId} · backend ${h?.backend} · 开始于 ${h?.startedAt}）：对该 cwd 的再次派发会被拒绝，除非传 allow_concurrent_cwd: true。`,
    shardStale: (min: number) => `状态源已 ${min} 分钟没有写入（任务可能已无输出地卡住，或所属进程已死但状态源尚未清理）`,
    stalledTip: (last: string) => last ? `超过 120 秒无输出（上次输出 ${last} 前），进程仍存活；长时间工具调用可能误报` : '超过 120 秒无输出，进程仍存活；长时间工具调用可能误报',
    col: { id: '任务', source: '来源', tier: '档位', status: '状态', progress: '进度', tokens: 'tokens ⇅', task: '内容' },
    working: '处理中…',
    tips: {
      claude: {
        install: '一键装进 Claude Code：注册本地 marketplace、claude plugin install、写入工具权限白名单、接线 claude-hud worker 段；修改 settings.json 前自动备份',
        update: '重跑安装流程：刷新注册与权限、迁移旧格式配置、更新 HUD 接线；幂等，可放心点',
        restore: '从 Claude Code 移除集成：清除 marketplace 注册、插件启用项与权限规则（settings 先备份）；不删除插件源码与已跑任务',
      },
      codex: {
        install: '把 ds-flash / ds-pro 角色和 /dsh-config、/dsh-status 命令复制到 ~/.codex/（MCP 路径按本机自动渲染，含 approve 审批与超时配置）',
        update: '重新渲染并覆盖角色文件与命令（插件路径或配置变更后用）；原文件先备份',
        restore: '删除 ~/.codex/ 下的 ds-flash / ds-pro 角色与 dsh 命令文件（角色文件先备份）',
      },
      agy: {
        install: '把 dsh-crew MCP server 注册进 ~/.gemini/config/mcp_config.json，复制 ds-flash / ds-pro 代理与 skills，并按下方勾选写入 ~/.gemini/antigravity-cli/settings.json 权限白名单（修改前自动备份）',
        update: '重新覆盖 MCP 配置、代理、skills 与所选 CLI 权限白名单（取消勾选会同步清理对应 dsh-crew 规则）；原文件先备份',
        restore: '从 ~/.gemini/config 移除 dsh-crew 的 mcp_config.json 条目、代理、skills，并从 ~/.gemini/antigravity-cli/settings.json 移除 mcp(dsh-crew/...) 规则（修改前备份）',
      },
      grok: {
        install: '把 dsh-crew MCP server 段写入 ~/.grok/config.toml，并将 ds-flash / ds-pro 代理与 dsh-config / dsh-status 命令复制到 ~/.grok/agents 与 commands（修改前自动备份）。提示：grok 出于安全设计，在未信任的项目目录里不会启动仓库级 MCP server —— 全局安装不受影响，但在未信任目录里用 grok mcp doctor 检查时会看到 "folder untrusted"，换个目录或加 --trust 即可。',
        update: '重新覆盖 config.toml 的 MCP 段、代理与命令（插件路径或配置变更后用）；原文件先备份',
        restore: '从 ~/.grok 移除 dsh-crew 的 config.toml 段、ds-flash / ds-pro 代理与 dsh-config / dsh-status 命令（修改前备份）',
      },
    },
    agyPermsTitle: 'Antigravity CLI 权限白名单（~/.gemini/antigravity-cli/settings.json）',
    agyPermsSafe: '放行低风险查询与配置工具（推荐）',
    agyPermsSafeDesc: 'dsh_worker_status · dsh_worker_result · dsh_worker_config · dsh_worker_probe',
    agyPermsDispatch: '放行执行与取消工具（默认保持询问 Ask，需明确勾选）',
    agyPermsDispatchDesc: 'dsh_swarm_worker · dsh_worker_cancel · dsh_session_close',
    agyPermChips: { none: '全部询问 Ask', safe: '仅低风险放行 (4)', dispatch: '仅执行放行 (3)', all: '全部放行 (7)', custom: '自定义' } as Record<string, string>,
    agyDesktopTitle: 'Antigravity Desktop App UI 规则（Settings > General > Global Permissions）',
    agyDesktopHint: '桌面端独立读取 Global Permissions；可直接复制下方规则粘贴进去：',
    agyDesktopEmpty: '当前未勾选自动放行规则（全部工具保持询问 Ask）。可勾选上方推荐项，或使用右侧按钮快捷复制。',
    copyBtn: '复制规则',
    copySafeBtn: '复制低风险 (4)',
    copyAllBtn: '复制全部 (7)',
    copied: '已复制',
    copyFailed: '复制失败，请手动全选文本框复制',
    // Opt-in persistent DSH sessions (Batch 4)
    groupPersistent: '持久会话',
    cardPersistent: { t: '持久会话（可选）', d: '默认仍然是一次性任务：只有调用方显式传 persistent: true 或 session_id 才会复用同一个 DSH 会话。开启后空闲超时可自动回收，下面的卡片列出当前存活的会话。' },
    persistentSessions: '启用持久会话',
    persistentSessionsHint: 'persistent_sessions：允许 dsh_swarm_worker 传 persistent / session_id，并启用 dsh_session_close。关闭时这些参数一律报 PERSISTENT_SESSIONS_DISABLED。',
    persistentIdleEnabled: '启用空闲超时自动回收',
    persistentIdleEnabledHint: 'persistent_session_idle_timeout_enabled：Hub 定期关闭空闲超过阈值的持久会话（正在执行的轮次不会被回收）。',
    persistentIdleMinutes: '空闲超时（分钟，1..1440）',
    persistentIdleMinutesHint: 'persistent_session_idle_timeout_minutes：超过该分钟数没有任何轮次的会话会被自动关闭。',
    persistentIdleInvalid: (min: number, max: number) => `请输入 ${min}..${max} 之间的整数分钟数`,
    sessionsTitle: '活跃持久会话',
    sessionsEmpty: '当前没有存活的持久会话。',
    sessionsLoadFailed: (msg: string) => `无法获取持久会话列表：${msg}`,
    sessionsRefresh: '刷新会话列表',
    sessionCol: { id: '会话', cwd: '工作区', tier: '档位 / 模型', turns: '轮数', status: '状态', lastActive: '最后活跃', actions: '' },
    sessionTurns: (n: number) => `${n} 轮`,
    sessionStatus: { running: '运行中', idle: '空闲', closed: '已关闭' } as Record<string, string>,
    sessionWorktreeBadge: 'worktree',
    sessionWorktreeTip: (path: string, from?: string | null) => `工作区因 Windows ACL 失败降级到临时 Git Worktree：${path}${from ? `（降级自 ${from}）` : ''}`,
    sessionClose: '关闭',
    sessionClosing: '关闭中…',
    sessionCloseConfirm: (id: string) => `确定关闭持久会话 ${id}？其 DSH 上下文会一并销毁，之后无法再追加轮次。`,
    sessionCloseDone: (id: string) => `已关闭持久会话 ${id}`,
    sessionCloseFailed: (msg: string) => `关闭失败：${msg}`,
    sessionCloseErrorDismiss: '知道了',
    sessionTagTip: (id: string, turn: any) => `持久会话 ${id} 的第 ${turn} 轮`,
    sessionGroupTurns: (n: number) => `${n} 轮`,
    // Managed headless web hub & orthogonal routing (v0.4.0 Batch 4)
    cardHub: { t: '无头 Web Hub 托管与路由', d: '选择派发先找哪一类 Hub：「auto」先看 DSH Desktop 的发现记录，找不到再按需拉起托管的 Web Hub；「desktop」只用 Desktop / 手动起的 Hub，永不自动启动；「web」只用托管 / 手动起的 Web Hub。下面其余项只影响「按需自动拉起托管 Web Hub」这一个动作。' },
    hubTarget: 'Hub 目标',
    hubTargetDesc: { auto: 'auto · 先 Desktop，再托管 Web', desktop: 'desktop · 仅 Desktop / 手动，不自动启动', web: 'web · 仅托管 / 手动 Web Hub' },
    hubTargetHint: '只决定"去哪里找 Hub"，不会启动任何东西；查询类工具永远传 allowAutoStart=false。',
    hubAutoStart: '允许按需自动启动托管 Hub',
    hubAutoStartHint: 'hub_auto_start：派发时若没有可达 Hub，允许冷启一个托管的 `dsh --profile <hub_profile> --no-open --port 0`；关闭后只使用已运行的 Hub（auto 模式下会自动退化为 standalone）。',
    hubIdleShutdown: '空闲自动关停（秒，0 = 关闭）',
    hubIdleShutdownHint: 'hub_idle_shutdown_sec：被自动拉起的托管 Hub 在没有活跃等待者、运行中任务与活跃持久会话时，空闲超过该秒数会自行退出；填 0 表示永不自动关停。',
    hubIdleInvalid: (min: number, max: number) => `请输入 ${min}..${max} 之间的整数秒数（0 = 关闭）`,
    hubProfile: 'Hub Profile',
    hubProfileHint: 'hub_profile：自动拉起托管 Hub 时传给 DSH 的 profile 名（`dsh --profile <name> --no-open --port 0`）。留空无效。',
    hubProfileEmpty: '⚠ Profile 名不能为空',
    hubBootTimeout: '启动等待上限（秒，1..120）',
    hubBootTimeoutHint: 'hub_boot_timeout_sec：等待托管 Hub 就绪的最长秒数，超时按「Hub 不可达」处理（retryable）。',
    hubBootInvalid: (min: number, max: number) => `请输入 ${min}..${max} 之间的整数秒数`,
    hubPinningHint: '路由一旦确定，单个任务 / 持久会话会钉在同一个 Hub 上（后续轮次不会改路由）；自动拉起的 Hub 关停中会返回 503 HUB_SHUTTING_DOWN，客户端自动重试。',
  },
  en: {
    label: 'DSH Crew X',
    title: 'DSH Crew X',
    intro: 'Dispatch Claude Code / Codex subtasks to DSH agents within this instance, displayed as native subagents in the host with live progress. Configure dispatch defaults, execution mode, and vision/image generation (via subscription CLI or your own OpenAI API), then one-click install into the host.',
    integrations: 'Integrations',
    collapse: 'Collapse', expand: 'Expand',
    installed: 'installed', notInstalled: 'not installed', hud: 'HUD segment',
    install: 'Install', update: 'Update', restore: 'Restore',
    confirmRestore: (name: string) => `Remove the dsh-crew-x integration from ${name}? (settings are backed up first)`,
    globalConfig: 'Global configuration',
    globalHint: 'Changes save instantly to ~/.config/dsh-crew/config.json; new CC / Codex sessions pick them up as defaults (override per session with /dsh-crew-x:config).',
    tier: 'Default tier', effort: 'Default effort', mode: 'Mode', timeout: 'Timeout (s)', hubUrl: 'Hub URL',
    tierPolicy: 'Tier policy', escalate: 'Escalate on failure',
    tierPolicyDesc: { auto: 'auto · orchestrator picks', 'flash-only': 'flash only', 'pro-only': 'pro only' },
    escalateHint: 'retry a failed flash run once on pro',
    presetFlash: 'flash preset', presetPro: 'pro preset',
    builtInPresetNames: { standard: 'Standard mode', ptc: 'PTC mode', minimal: 'Minimal mode', cordis: 'Creator mode' } as Record<string, string>,
    multimodal: 'Multimodal',
    visionProvider: 'Vision provider', visionModel: 'Vision model', imagegenProvider: 'Image-gen provider',
    customProviders: 'Custom providers', addProvider: '＋ Add provider',
    noCustomProviders: 'None yet. Added providers appear in the vision / image-gen selects above.',
    providerName: 'Name', modelsField: 'Models (comma-separated)',
    providerType: 'Connection', typeApi: 'API · OpenAI-compatible', typeCli: 'CLI · local command',
    baseUrl: 'Base URL', apiKey: 'API key', imagegenModel: 'Image-gen model (empty = no image generation)',
    visionCmd: 'Vision command (optional)', imagegenCmd: 'Image-gen command (optional)',
    apiFormHint: 'OpenAI-compatible: vision calls {base}/chat/completions (image inlined as base64), image-gen calls {base}/images/generations. The key is stored locally in ~/.config/dsh-crew/config.json and never sent to third parties.',
    cliFormHint: 'Commands run via bash with shell-quoted placeholders. Vision: {image} {question} {model}, stdout is the answer; image-gen: {prompt} {output} {size}, the command must write the image to {output}. Fill in at least one command.',
    saveProvider: 'Save', cancel: 'Cancel', edit: 'Edit', del: 'Delete',
    testProvider: 'Test', testing: 'Testing…',
    testTip: 'Probes what is currently filled in: API checks reachability and auth then makes one real vision call; CLI checks the executable then runs the vision command once. Image generation is only validated, never actually run.',
    testPass: 'Connection OK', testFail: 'Connection failed',
    staleHub: 'This DSH instance is still running an older build of the plugin and lacks this route — restart DSH and retry',
    emptyResponse: (path: string, status: number) => `${path} → HTTP ${status}, empty response`,
    badJson: (path: string, body: string) => `${path} → non-JSON response: ${body}`,
    refreshModels: 'Re-fetch the model list from the CLI',
    presetDefault: (id?: string) => `default · follow DSH${id ? ` (${id})` : ''}`,
    progressTip: (t: string, turn: number, step: number, calls: number | string) => `${t} elapsed · turn ${turn}, step ${step} · ${calls} tool calls`,
    confirmDeleteProvider: (n: string) => `Delete custom provider "${n}"?`,
    needName: '⚠ Name is required', needCmd: '⚠ Fill in at least one command',
    needBaseUrl: '⚠ Base URL is required', needModels: '⚠ Add at least one model',
    keySet: 'set', keyPlaceholder: 'sk-… (leave empty to send no Authorization header)',
    addModelTip: 'Add a model to the list', removeModelTip: 'Remove the current model from the list', modelPlaceholder: 'model id, Enter to confirm',
    capVision: 'vision', capImagegen: 'image-gen',
    groupDispatch: 'Dispatch', groupRuntime: 'Runtime', groupMultimodal: 'Multimodal',
    cardDispatch: { t: 'Dispatch policy', d: 'Tier and effort used when the orchestrator names none, tier clamping, failure escalation, Agent presets, and the DSH model route bound to flash / pro.' },
    tierModels: 'Tier model bindings',
    tierModelsHint: 'Select from providers and models registered in DSH (leave on default to use deepseek-official). Click Test route to verify worker tool calling.',
    providerLabel: 'Provider', modelLabel: 'Model',
    tierProviderDefault: 'Default · deepseek-official',
    tierModelDefault: (id: string) => `Default · ${id}`,
    providerUnknown: 'not in catalog',
    providerUnsupported: 'unsupported for workers',
    refreshProviders: 'Refresh DSH provider catalog',
    providersLoadFailed: (msg: string) => `Failed to load DSH provider catalog: ${msg}`,
    customModelTip: 'Enter a model ID manually',
    confirmModelTip: 'Confirm model ID',
    cancelModelTip: 'Cancel editing',
    customModelPlaceholder: 'model id, Enter to confirm',
    resetTierBinding: 'Reset',
    tierDefaultChip: 'default', tierCustomChip: 'custom',
    noModelsListed: 'No models enumerated for this provider — click ✎ to enter a model ID manually',
    probeTier: 'Test route', probing: 'Testing…',
    probeTip: 'Calls /_dsh/dsh-crew/worker-probe with a no-op tool call to verify this route can drive worker tools',
    probeVerified: 'Verified · tool calling works',
    probeNoToolCall: 'Responded without calling the tool (tool calling may be unsupported)',
    probeTimeout: 'Timed out (20s)',
    probeRouteError: 'Route error (check provider credentials, model id, or adapter support)',
    probeFailed: (msg: string) => `Probe failed: ${msg}`,
    hubDiscoveryHint: (origin: string) => `Active instance: ${origin}. The hub publishes its live port to ~/.config/dsh-crew/hub.json for automatic MCP discovery; edit Hub URL above only to pin a fixed custom address.`,
    cardRuntime: { t: 'Execution & connection', d: 'Whether worker sessions run inside this instance or a separate process, the per-job timeout, and the address CC / Codex probes.' },
    cardMM: { t: 'Vision & image generation', d: "Lends the harness's text-only models eyes and a brush: describe_image, pasted-image transcription and generate_image all use these settings." },
    cardCustomProv: { t: 'Custom providers', d: 'Bring your own API or local command; saved providers appear in the vision / image-gen selects above.' },
    modeDesc: { auto: 'auto · prefer hub', hub: 'hub · require hub', standalone: 'standalone' },
    save: 'Save', saved: 'Saved', jobs: 'Worker jobs', empty: 'No worker jobs yet.',
    statusRunning: 'running', statusStalled: 'stalled', statusNeedsInput: 'needs input', statusDone: 'done', statusFailed: 'failed', statusCancelled: 'cancelled', statusOrphaned: 'orphaned',
    statusTitle: (s: string) => `status: ${s}`,
    orphanWriterGone: (origin: string) => `Owning instance gone: the process that wrote this status (${origin}) no longer exists — the job died with it (last status: running)`,
    orphanVanished: (ago: string) => `Vanished from the status feed while running (last seen ${ago} ago). Likely died with its owning instance; if it actually finished between refreshes, dismiss it with ×`,
    orphanDismiss: 'Dismiss this orphaned record',
    procAliveBadge: 'process still alive',
    procKill: 'Kill',
    procKilling: 'killing…',
    procKillDone: 'Termination signal sent to the orphaned process',
    procKillAlreadyGone: 'The process is already gone (it may have exited on its own)',
    procAliveBadgeTip: (pid: number) => `The job lost contact with the board, but its worker process is still running (pid ${pid}) - most likely an orphan left behind after its dispatching host died`,
    procKillTip: (pid: number) => `Kill pid ${pid}: the command line is read and verified first (DSH runtime / agy / grok), then SIGTERM, and SIGKILL if it survives ~3s`,
    finishedJobs: 'Finished',
    noCwdGroup: '(no workspace)',
    lockBadgeTip: (h: any) => `"${h?.cwd ?? 'this workspace'}" is held by a running job (job ${h?.jobId} · backend ${h?.backend} · started ${h?.startedAt}): a second dispatch to this cwd is refused unless allow_concurrent_cwd: true is passed.`,
    shardStale: (min: number) => `status feed has not been written for ${min} min (job may be stuck with no output, or its process died but the feed was not cleaned up yet)`,
    stalledTip: (last: string) => last ? `No output for 120s (last output ${last} ago); the process is still alive — long tool runs can false-positive` : 'No output for 120s; the process is still alive — long tool runs can false-positive',
    col: { id: 'job', source: 'source', tier: 'tier', status: 'status', progress: 'progress', tokens: 'tokens ⇅', task: 'task' },
    working: 'Working…',
    tips: {
      claude: {
        install: 'One-click install into Claude Code: register local marketplace, claude plugin install, permission allowlist, claude-hud segment wiring; settings.json backed up first',
        update: 'Re-run the installer: refresh registration & permissions, migrate legacy config, update HUD wiring; idempotent',
        restore: 'Remove the integration from Claude Code: marketplace registration, plugin enablement and permission rules (settings backed up); plugin source and past jobs untouched',
      },
      codex: {
        install: 'Copy ds-flash / ds-pro roles and /dsh-config, /dsh-status prompts into ~/.codex/ (MCP paths rendered for this machine, approve mode + timeout included)',
        update: 'Re-render and overwrite role files and prompts (after path/config changes); originals backed up',
        restore: 'Delete ds-flash / ds-pro roles and dsh prompts from ~/.codex/ (roles backed up first)',
      },
      agy: {
        install: 'Register the dsh-crew MCP server in ~/.gemini/config/mcp_config.json, copy ds-flash / ds-pro agents and skills, and write the selected permission allowlist to ~/.gemini/antigravity-cli/settings.json (backed up first)',
        update: 'Re-write the MCP entry, agents, skills, and selected CLI permission allowlist (unchecking removes matching dsh-crew rules); originals backed up',
        restore: 'Remove the dsh-crew mcp_config.json entry, agents, skills, and mcp(dsh-crew/...) rules from ~/.gemini/antigravity-cli/settings.json (backed up first)',
      },
      grok: {
        install: 'Write the dsh-crew MCP server section into ~/.grok/config.toml and copy ds-flash / ds-pro agents plus dsh-config / dsh-status commands into ~/.grok/agents and commands (backed up first). Note: by security design grok does not start repo-level MCP servers in untrusted project directories — a global install is unaffected, but grok mcp doctor reports "folder untrusted" in an untrusted directory; change directory or pass --trust.',
        update: 'Re-write the config.toml MCP section, agents and commands (after path/config changes); originals backed up',
        restore: 'Remove the dsh-crew config.toml section, ds-flash / ds-pro agents and dsh-config / dsh-status commands from ~/.grok (backed up first)',
      },
    },
    agyPermsTitle: 'Antigravity CLI permission allowlist (~/.gemini/antigravity-cli/settings.json)',
    agyPermsSafe: 'Allow low-risk query & config tools (recommended)',
    agyPermsSafeDesc: 'dsh_worker_status · dsh_worker_result · dsh_worker_config · dsh_worker_probe',
    agyPermsDispatch: 'Allow dispatch & cancel tools (default Ask — check explicitly)',
    agyPermsDispatchDesc: 'dsh_swarm_worker · dsh_worker_cancel · dsh_session_close',
    agyPermChips: { none: 'all Ask', safe: 'safe only (4)', dispatch: 'dispatch only (3)', all: 'all allowed (7)', custom: 'custom' } as Record<string, string>,
    agyDesktopTitle: 'Antigravity Desktop App UI rules (Settings > General > Global Permissions)',
    agyDesktopHint: 'Desktop App reads Global Permissions separately; copy the rules below and paste them there:',
    agyDesktopEmpty: 'No auto-allow rules selected (all tools stay on Ask). Check an option above or use the quick-copy buttons.',
    copyBtn: 'Copy rules',
    copySafeBtn: 'Copy safe (4)',
    copyAllBtn: 'Copy all (7)',
    copied: 'Copied',
    copyFailed: 'Copy failed — select and copy the text box manually',
    // Opt-in persistent DSH sessions (Batch 4)
    groupPersistent: 'Persistent sessions',
    cardPersistent: { t: 'Persistent sessions (opt-in)', d: 'Dispatch stays one-shot by default: only an explicit persistent: true or session_id reuses one DSH session. When enabled, idle sessions can be reaped automatically and the card below lists the live ones.' },
    persistentSessions: 'Enable persistent sessions',
    persistentSessionsHint: 'persistent_sessions: allows dsh_swarm_worker to take persistent / session_id and enables dsh_session_close. While off, those arguments fail with PERSISTENT_SESSIONS_DISABLED.',
    persistentIdleEnabled: 'Reap idle sessions automatically',
    persistentIdleEnabledHint: 'persistent_session_idle_timeout_enabled: the hub periodically closes sessions idle past the threshold (a turn that is still running is never reaped).',
    persistentIdleMinutes: 'Idle timeout (minutes, 1..1440)',
    persistentIdleMinutesHint: 'persistent_session_idle_timeout_minutes: a session with no turn for this many minutes is closed automatically.',
    persistentIdleInvalid: (min: number, max: number) => `Enter a whole number of minutes between ${min} and ${max}`,
    sessionsTitle: 'Active persistent sessions',
    sessionsEmpty: 'No persistent sessions are alive right now.',
    sessionsLoadFailed: (msg: string) => `Failed to load the persistent session list: ${msg}`,
    sessionsRefresh: 'Refresh the session list',
    sessionCol: { id: 'session', cwd: 'workspace', tier: 'tier / model', turns: 'turns', status: 'status', lastActive: 'last active', actions: '' },
    sessionTurns: (n: number) => `${n} turn${n === 1 ? '' : 's'}`,
    sessionStatus: { running: 'running', idle: 'idle', closed: 'closed' } as Record<string, string>,
    sessionWorktreeBadge: 'worktree',
    sessionWorktreeTip: (path: string, from?: string | null) => `Workspace degraded to a temporary git worktree after a Windows ACL failure: ${path}${from ? ` (degraded from ${from})` : ''}`,
    sessionClose: 'Close',
    sessionClosing: 'closing…',
    sessionCloseConfirm: (id: string) => `Close persistent session ${id}? Its DSH context is destroyed with it and no further turn can be appended.`,
    sessionCloseDone: (id: string) => `Closed persistent session ${id}`,
    sessionCloseFailed: (msg: string) => `Close failed: ${msg}`,
    sessionCloseErrorDismiss: 'Dismiss',
    sessionTagTip: (id: string, turn: any) => `Turn ${turn} of persistent session ${id}`,
    sessionGroupTurns: (n: number) => `${n} turn${n === 1 ? '' : 's'}`,
    // Managed headless web hub & orthogonal routing (v0.4.0 Batch 4)
    cardHub: { t: 'Headless Web Hub & Routing', d: 'Which kind of hub a dispatch looks for: "auto" follows the DSH Desktop discovery record first and falls back to starting a managed web hub; "desktop" uses the Desktop / manual hub only and never auto-starts one; "web" uses a managed or manual web hub only. The other fields below only affect that one action — cold-starting a managed web hub.' },
    hubTarget: 'Hub target',
    hubTargetDesc: { auto: 'auto · Desktop first, then managed web', desktop: 'desktop · desktop / manual only, never auto-starts', web: 'web · managed / manual web hub only' },
    hubTargetHint: 'Chooses where a hub is LOOKED FOR; it never starts anything — read-only tools always pass allowAutoStart=false.',
    hubAutoStart: 'Allow on-demand managed hub start',
    hubAutoStartHint: 'hub_auto_start: when a dispatch finds no reachable hub, allow cold-starting a managed `dsh --profile <hub_profile> --no-open --port 0`; while off, only an already-running hub is used (auto mode degrades to standalone).',
    hubIdleShutdown: 'Idle shutdown (seconds, 0 = off)',
    hubIdleShutdownHint: 'hub_idle_shutdown_sec: an auto-started managed hub shuts itself down after this many idle seconds, counted only while it has no active waiters, no running jobs and no active persistent sessions. 0 disables idle shutdown.',
    hubIdleInvalid: (min: number, max: number) => `Enter a whole number of seconds between ${min} and ${max} (0 = off)`,
    hubProfile: 'Hub profile',
    hubProfileHint: 'hub_profile: the DSH profile passed to `dsh --profile <name> --no-open --port 0` when auto-starting a managed hub. Must not be empty.',
    hubProfileEmpty: '⚠ Profile name must not be empty',
    hubBootTimeout: 'Boot timeout (seconds, 1..120)',
    hubBootTimeoutHint: 'hub_boot_timeout_sec: how long to wait for an auto-started managed hub to become ready before reporting it as unreachable (retryable).',
    hubBootInvalid: (min: number, max: number) => `Enter a whole number of seconds between ${min} and ${max}`,
    hubPinningHint: 'Once resolved, a job / persistent session stays pinned to that hub (later turns never re-route); a managed hub that is draining answers 503 HUB_SHUTTING_DOWN and the client retries.',
  },
};

const S = {
  // Margins are tuned against the page container's 8px flex gap: the gap alone
  // sits below each heading, the margin only adds separation above it.
  section: { margin: '8px 0 -2px', fontSize: 13, fontWeight: 600 as const, opacity: 0.9 },
  // Small muted group label, matching the host's Agent-preset page (内置 / 自定义).
  group: { margin: '4px 0 -3px', fontSize: 12, opacity: 0.55 },
  // Card with a title + description header above its fields.
  block: { border: '1px solid rgba(128,128,128,0.22)', borderRadius: 10, padding: '11px 14px 13px', display: 'flex', flexDirection: 'column' as const, gap: 10 },
  blockGrid: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '12px 14px', alignItems: 'end' as const },
  settingTitle: { fontWeight: 600 as const, fontSize: 13 },
  settingDesc: { fontSize: 11.5, opacity: 0.6, marginTop: 2, lineHeight: 1.5 },
  card: { border: '1px solid rgba(128,128,128,0.22)', borderRadius: 8, padding: '10px 14px', display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' as const },
  grid: {
    border: '1px solid rgba(128,128,128,0.22)', borderRadius: 8, padding: '12px 14px',
    display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '12px 14px', alignItems: 'end' as const,
  },
  btn: { padding: '4px 12px', borderRadius: 6, border: '1px solid rgba(128,128,128,0.35)', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 12.5 },
  chip: (on: boolean) => ({ fontSize: 11.5, padding: '1px 8px', borderRadius: 99, border: '1px solid', borderColor: on ? 'rgba(63,185,80,0.5)' : 'rgba(128,128,128,0.35)', color: on ? '#3fb950' : 'inherit', opacity: on ? 1 : 0.55 }),
  field: { display: 'flex', flexDirection: 'column' as const, gap: 3 },
  fieldLabel: { fontSize: 11, opacity: 0.6 },
  input: { padding: '3px 8px', borderRadius: 5, border: '1px solid rgba(128,128,128,0.35)', background: 'transparent', color: 'inherit', fontSize: 12.5 },
  cell: { padding: '5px 10px 5px 0', borderBottom: '1px solid rgba(128,128,128,0.16)', textAlign: 'left' as const, verticalAlign: 'top' as const },
  tight: {
    padding: '5px 8px 5px 0', borderBottom: '1px solid rgba(128,128,128,0.16)', textAlign: 'left' as const,
    verticalAlign: 'top' as const, whiteSpace: 'nowrap' as const, overflow: 'hidden', textOverflow: 'ellipsis',
  },
  mono: { fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 12, fontVariantNumeric: 'tabular-nums' as const },
};

const VISION_MODELS: Record<string, string[]> = {
  'claude-code': ['haiku', 'sonnet', 'opus'],
  codex: ['default', 'gpt-5.4-mini', 'gpt-5.6'],
  grok: ['default'],
  agy: ['default'],
};

function CustomSelect({ value, options, onChange, minWidth }: {
  value: string; options: Array<{ value: string; label?: string }>;
  onChange: (v: string) => void; minWidth?: number;
}) {
  const [open, setOpen] = useState<{ left: number; top: number; bottom: number; width: number; up: boolean } | null>(null);
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    const t = setTimeout(() => document.addEventListener('mousedown', close), 0);
    document.addEventListener('keydown', onKey);
    return () => { clearTimeout(t); document.removeEventListener('mousedown', close); document.removeEventListener('keydown', onKey); };
  }, [open]);
  const current = options.find((o) => o.value === value);
  return (<>
    <button type="button"
      style={{ ...S.input, display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', minWidth: minWidth ?? 92, width: '100%', boxSizing: 'border-box' as const, justifyContent: 'space-between' }}
      onClick={(e: any) => {
        const r = e.currentTarget.getBoundingClientRect();
        const up = window.innerHeight - r.bottom < 240;
        setOpen({ left: r.left, top: r.bottom + 4, bottom: window.innerHeight - r.top + 4, width: Math.max(r.width, 130), up });
      }}>
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{current?.label ?? value}</span>
      <span style={{ opacity: 0.5, fontSize: 10 }}>▾</span>
    </button>
    {open && createPortal(
      <div
        style={{
          position: 'fixed', left: open.left, ...(open.up ? { bottom: open.bottom } : { top: open.top }),
          minWidth: open.width, zIndex: 9999, background: 'Canvas', color: 'CanvasText',
          border: '1px solid rgba(128,128,128,0.3)', borderRadius: 8,
          boxShadow: '0 8px 28px rgba(0,0,0,0.22)', padding: 4, maxHeight: 240, overflowY: 'auto',
        }}
        onMouseDown={(e: any) => e.stopPropagation()}>
        {options.map((o) => (
          <div key={o.value}
            onClick={() => { onChange(o.value); setOpen(null); }}
            style={{
              padding: '5px 10px', borderRadius: 5, cursor: 'pointer', fontSize: 12.5, whiteSpace: 'nowrap',
              background: o.value === value ? 'rgba(128,128,128,0.16)' : 'transparent',
              display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'center',
            }}
            onMouseEnter={(e: any) => { e.currentTarget.style.background = 'rgba(128,128,128,0.24)'; }}
            onMouseLeave={(e: any) => { e.currentTarget.style.background = o.value === value ? 'rgba(128,128,128,0.16)' : 'transparent'; }}>
            <span>{o.label ?? o.value}</span>{o.value === value && <span style={{ opacity: 0.6, fontSize: 11 }}>✓</span>}
          </div>
        ))}
      </div>, document.body)}
  </>);
}

function sourceLabel(source?: string) {
  if (source === 'claude-code') return 'CC';
  if (source === 'codex') return 'Codex';
  if (source === 'api' || source === undefined) return 'API';
  return source;
}

function elapsed(startedAt: string, endedAt?: string | null) {
  const s = Math.max(0, Math.round(((endedAt ? +new Date(endedAt) : Date.now()) - +new Date(startedAt)) / 1000));
  return s >= 60 ? `${Math.floor(s / 60)}m${s % 60}s` : `${s}s`;
}
function ktok(n: number) { return n >= 1000 ? `${Math.round(n / 100) / 10}k` : `${n}`; }

function WorkersPanel({ ctx }: { ctx: any }) {
  const locale = useSyncExternalStore(
    (notify: () => void) => ctx.on('locale/change', notify),
    () => ctx.locale.getLocale().active,
    () => ctx.locale.getLocale().active,
  );
  const copy = COPY[locale === 'zh' ? 'zh' : 'en'];

  const [jobs, setJobs] = useState<any[]>([]); // live snapshot from /jobs
  const [ghosts, setGhosts] = useState<Record<string, any>>(() => readGhosts());

  // WPC14: proc-alive probe results for pid-carrying ghost tombstones, keyed
  // by job id. alive: null = probe failed / hub unreachable - it must never
  // render as a dead process, so only an affirmative probe shows the badge.
  const [procProbe, setProcProbe] = useState<Record<string, { at: number; alive: boolean | null }>>({});
  const procProbeAt = useRef<Record<string, number>>({}); // throttle: last attempt per ghost id
  const [killing, setKilling] = useState<Record<string, boolean>>({});

  // Opt-in persistent sessions (Batch 4): the hub's live session pool
  // (GET /sessions) rides the existing 3s jobs tick instead of a second timer.
  const [sessions, setSessions] = useState<any[]>([]);
  const [sessionsLoaded, setSessionsLoaded] = useState(false);
  const [sessionsError, setSessionsError] = useState('');
  // Close failures live apart from sessionsError: the 3s poll clears that one on
  // every OK snapshot, which would silently erase a refused close.
  const [sessionCloseError, setSessionCloseError] = useState('');
  const sessionsSeqRef = useRef(0); // monotonic guard against out-of-order GETs
  const [closingSessions, setClosingSessions] = useState<Record<string, boolean>>({});
  // Idle-timeout minutes: a draft while typing so an out-of-range value is
  // refused on commit instead of being written to the config file. null = follow
  // the saved config value.
  const [idleMinutesDraft, setIdleMinutesDraft] = useState<string | null>(null);
  const [idleMinutesError, setIdleMinutesError] = useState('');

  // Managed web hub routing (v0.4.0 Batch 4). Three drafts, one per numeric/text
  // field: an out-of-range value is refused on commit instead of being written to
  // the config file. null = follow the saved value.
  //   hubIdleDraft     hub_idle_shutdown_sec   integer 0..86400 (0 disables)
  //   hubProfileDraft  hub_profile             trimmed non-empty string
  //   hubBootDraft     hub_boot_timeout_sec    integer 1..120
  const [hubIdleDraft, setHubIdleDraft] = useState<string | null>(null);
  const [hubIdleError, setHubIdleError] = useState('');
  const [hubProfileDraft, setHubProfileDraft] = useState<string | null>(null);
  const [hubProfileError, setHubProfileError] = useState('');
  const [hubBootDraft, setHubBootDraft] = useState<string | null>(null);
  const [hubBootError, setHubBootError] = useState('');

  const [jobsLoaded, setJobsLoaded] = useState(false); // first OK snapshot arrived
  const [hoverTask, setHoverTask] = useState<{ id: string; text: string; right: number; top: number; bottom: number; flip: boolean } | null>(null);
  const [status, setStatus] = useState<any>(null);
  const [config, setConfig] = useState<any>(null);
  const [dynModels, setDynModels] = useState<Record<string, Array<{ value: string; label?: string }>>>({});
  const [presetRoster, setPresetRoster] = useState<{ defaultId?: string; presets: Array<{ id: string; name?: string; trust?: string }> }>({ presets: [] });
  // Labels are built at render, not at fetch, so they follow a locale switch.
  // A shipped preset's file carries its Chinese name only; the host localizes
  // it by id, and only for trust "system" so a user preset that happens to
  // reuse an id keeps its own name. Same rule here (#11).
  const presetOptions = useMemo(() => [
    { value: 'default', label: copy.presetDefault(presetRoster.defaultId) },
    ...presetRoster.presets.map((x) => ({
      value: x.id,
      label: (x.trust === 'system' && copy.builtInPresetNames[x.id]) || x.name || x.id,
    })),
  ], [presetRoster, copy]);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [providerCatalog, setProviderCatalog] = useState<ProviderCatalogEntry[]>([]);
  const [providersLoading, setProvidersLoading] = useState(false);
  const [providersError, setProvidersError] = useState('');
  const providersSeqRef = useRef(0);
  const providersAbortRef = useRef<AbortController | null>(null);
  const [tierModelInput, setTierModelInput] = useState<{ id: number; tier: TierName; value: string } | null>(null);
  const tierModelEditIdRef = useRef(0);
  const cancelledEditIdRef = useRef<number | null>(null);
  const [tierProbe, setTierProbe] = useState<Record<TierName, TierProbeState | null>>({ flash: null, pro: null });
  const tierProbeSeq = useRef<Record<TierName, number>>({ flash: 0, pro: 0 });
  const tierProbeAbortRef = useRef<Record<TierName, AbortController | null>>({ flash: null, pro: null });
  // Issue #1: every /config write is tracked here as a serialized tail Promise.
  // A save is fire-and-forget for the UI (the field already shows the new
  // value), but the probe CANNOT start before the write lands: the hub checks
  // the requested provider/model against the config on disk, so a probe that
  // overtakes its own save is refused with 403 MODEL_NOT_ALLOWED while the
  // dropdown visibly says the route is fine.
  const configSaveChainRef = useRef<Promise<void>>(Promise.resolve());
  const [provForm, setProvForm] = useState<{
    originalId?: string; name: string; type: 'api' | 'cli'; models: string;
    base_url: string; api_key: string; imagegen_model: string;
    vision_command: string; imagegen_command: string;
  } | null>(null);
  const [modelAdd, setModelAdd] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<{ key: string; ok?: boolean; steps?: any[]; error?: string; busy: boolean } | null>(null);
  const [integrationsCollapsed, toggleIntegrations] = useCollapseSection('integrations');
  const [globalConfigCollapsed, toggleGlobalConfig] = useCollapseSection('global-config');
  const [agyAllowSafe, setAgyAllowSafe] = useState(true);
  const [agyAllowDispatch, setAgyAllowDispatch] = useState(false);
  const agyPermInitRef = useRef(false);
  const [agyCopyState, setAgyCopyState] = useState<string | null>(null);
  const agyCopyTimerRef = useRef<any>(null);
  // Deliberately no default dispatch-target select here: CLI backends stay
  // opt-in per call via the worker argument (see the read-only workerOptIn
  // card below). Re-adding a default would silently re-route every
  // unqualified dispatch to a CLI backend.

  /**
   * The panel is served from disk on every load, but the hub's routes are
   * registered at instance boot — after an upgrade the new UI can call a route
   * the running instance does not have yet, which answers 404/405 with an empty
   * body. Report that as "restart DSH" instead of a JSON parse error.
   */
  const readJson = useCallback(async (res: Response, path: string) => {
    const text = await res.text();
    if (text === '') {
      throw new Error(res.status === 404 || res.status === 405
        ? `${copy.staleHub}（${path} → HTTP ${res.status}）`
        : copy.emptyResponse(path, res.status));
    }
    try { return JSON.parse(text); } catch { throw new Error(copy.badJson(path, text.slice(0, 160))); }
  }, [copy]);
  /** Every request carries the active locale: the panel is the authority on it
   * (DSH's setting may be unset), and the hub localizes its own strings from it. */
  const withLang = useCallback((path: string) => `${API}${path}${path.includes('?') ? '&' : '?'}lang=${locale === 'zh' ? 'zh' : 'en'}`, [locale]);
  const get = useCallback(async (path: string, signal?: AbortSignal) => readJson(await fetch(withLang(path), {
    cache: 'no-store',
    ...(signal ? { signal } : {}),
  }), path), [readJson, withLang]);
  const post = useCallback(async (path: string, body: any, signal?: AbortSignal) => readJson(await fetch(withLang(path), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, lang: locale === 'zh' ? 'zh' : 'en' }),
    ...(signal ? { signal } : {}),
  }), path), [readJson, withLang, locale]);

  // Orphan-ghost lifecycle (WPC10): every OK /jobs snapshot reconciles with
  // the persistent ghost registry, so a running job that disappears without
  // reaching a terminal state is rendered as orphaned instead of vanishing.
  useEffect(() => { writeGhosts(ghosts); }, [ghosts]);
  const mergeJobs = useCallback((fresh: any[]) => {
    setJobs(fresh);
    setJobsLoaded(true);
    setGhosts((g) => reconcileGhosts(fresh, g, Date.now()));
  }, []);
  const dismissGhost = useCallback((id: string) => {
    setGhosts((g) => { const n = { ...g }; delete n[id]; return n; });
  }, []);
  const probeOne = useCallback(async (id: string, pid: number) => {
    let alive: boolean | null = null;
    try {
      const res = await fetch(withLang(`/proc-alive?pid=${pid}`), { cache: 'no-store' });
      const body = await res.json().catch(() => null);
      alive = res.ok && body?.ok !== false && typeof body?.alive === 'boolean' ? body.alive : null;
    } catch { alive = null; } // hub unreachable / restarting: hide the badge
    setProcProbe((s) => ({ ...s, [id]: { at: Date.now(), alive } }));
  }, [withLang]);

  // Batch probe of pid-carrying ghost tombstones, throttled per ghost id
  // (dueProcProbes) so the 3s refresh loop never turns into a probe storm.
  useEffect(() => {
    const run = () => {
      const targets = dueProcProbes(ghosts, procProbeAt.current, Date.now());
      for (const t of targets) procProbeAt.current[t.id] = Date.now();
      if (targets.length > 0) void Promise.all(targets.map((t) => probeOne(t.id, t.pid)));
    };
    run();
    const timer = setInterval(run, 5000);
    return () => clearInterval(timer);
  }, [ghosts, probeOne]);

  const killGhostProc = useCallback(async (id: string) => {
    const g = ghosts[id];
    const p = g?.job ? ghostPidOf(g.job) : null;
    if (!p) return;
    setKilling((s) => ({ ...s, [id]: true }));
    try {
      const res = await fetch(withLang('/proc-kill'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pid: p.pid, ...(p.pgid === null ? {} : { pgid: p.pgid }), lang: locale === 'zh' ? 'zh' : 'en' }),
      });
      const body = await res.json().catch(() => null);
      if (res.ok && body?.ok !== false && typeof body?.signal === 'string') {
        setNotice(body.alreadyGone ? copy.procKillAlreadyGone : copy.procKillDone);
        // Server confirmed the kill: drop the badge immediately, then re-probe
        // so the row shows the real state (refusal paths keep the badge).
        setProcProbe((s) => ({ ...s, [id]: { at: Date.now(), alive: false } }));
        void probeOne(id, p.pid);
      } else {
        setNotice(String(body?.error ?? `HTTP ${res.status}`));
        setProcProbe((s) => ({ ...s, [id]: { at: Date.now(), alive: true } }));
      }
    } catch (e: any) {
      setNotice(String(e?.message ?? e));
    } finally {
      setKilling((s) => ({ ...s, [id]: false }));
    }
  }, [ghosts, withLang, probeOne, copy, locale]);


  const refreshAll = useCallback(async () => {
    try {
      const [j, s, c, pr] = await Promise.all([get('/jobs'), get('/install/status'), get('/config'), get('/presets')]);
      if (j.ok) mergeJobs(j.jobs ?? []);
      if (s.ok) {
        setStatus(s.status);
        if (!agyPermInitRef.current && s.status?.agy) {
          agyPermInitRef.current = true;
          const init = agyInitialPermissionSelection(s.status.agy);
          setAgyAllowSafe(init.allowSafe);
          setAgyAllowDispatch(init.allowDispatch);
        }
      }
      if (c.ok) setConfig((prev: any) => prev ?? c.config);
      if (pr.ok) setPresetRoster({ defaultId: pr.defaultId, presets: pr.presets ?? [] });
    } catch { /* instance restarting */ }
  }, [get, mergeJobs]);

  /**
   * Persistent-session pool (Batch 4). Never throws: an instance running an
   * older build (no /sessions route yet), a hub that is restarting or an
   * offline hub all just surface as an inline error and leave the list as is.
   *
   * Guarded by a monotonic sequence exactly like refreshProviders: a slow GET
   * that resolves after closeSession's own refresh must not overwrite the
   * fresher list (it would show a just-closed session as alive again).
   */
  const refreshSessions = useCallback(async () => {
    const seq = ++sessionsSeqRef.current;
    try {
      const r = await get('/sessions');
      if (sessionsSeqRef.current !== seq) return; // a newer request already won
      if (r?.ok) {
        setSessions(Array.isArray(r.sessions) ? r.sessions : []);
        setSessionsError('');
      } else {
        setSessionsError(String(r?.error ?? 'unknown error'));
      }
    } catch (e: any) {
      if (sessionsSeqRef.current !== seq) return;
      setSessionsError(String(e?.message ?? e));
    } finally {
      if (sessionsSeqRef.current === seq) setSessionsLoaded(true);
    }
  }, [get]);

  /**
   * POST /sessions/:id/close — the hub requires a JSON content-type (415
   * otherwise). A close either closes or fails VISIBLY: the refusal is kept in
   * its own state (never in sessionsError, which the 3s poll clears, and never
   * double-wrapped as a list-load failure) so it stays on screen until the next
   * close attempt or an explicit dismissal.
   */
  const closeSession = useCallback(async (sessionId: string) => {
    if (!window.confirm(copy.sessionCloseConfirm(sessionId))) return;
    setSessionCloseError('');
    setClosingSessions((s) => ({ ...s, [sessionId]: true }));
    const fail = (msg: string) => setSessionCloseError(copy.sessionCloseFailed(msg));
    try {
      const r = await post(`/sessions/${encodeURIComponent(sessionId)}/close`, { reason: 'panel-close' });
      // `{ ok: true, closed: false }` is a refusal, not a success (closeOutcomeOf).
      const outcome = closeOutcomeOf(r, 'unknown error');
      if (outcome.closed) {
        setNotice(copy.sessionCloseDone(sessionId));
        setTimeout(() => setNotice(''), 1800);
        await refreshSessions();
      } else {
        fail(outcome.error);
      }
    } catch (e: any) {
      fail(String(e?.message ?? e));
    } finally {
      setClosingSessions((s) => ({ ...s, [sessionId]: false }));
    }
  }, [post, refreshSessions, copy]);

  /** The 1..1440 minute window the hub clamps to; anything else is refused here. */
  const IDLE_MINUTES_MIN = 1;
  const IDLE_MINUTES_MAX = 1440;
  const idleMinutesSaved = (() => {
    const n = Number(config?.persistent_session_idle_timeout_minutes);
    return Number.isFinite(n) ? n : 30;
  })();
  const commitIdleMinutes = () => {
    if (idleMinutesDraft === null) return;
    const raw = idleMinutesDraft.trim();
    setIdleMinutesDraft(null);
    if (raw === '') { setIdleMinutesError(''); return; } // empty draft = revert
    const n = Number(raw);
    if (!Number.isInteger(n) || n < IDLE_MINUTES_MIN || n > IDLE_MINUTES_MAX) {
      setIdleMinutesError(copy.persistentIdleInvalid(IDLE_MINUTES_MIN, IDLE_MINUTES_MAX));
      return;
    }
    setIdleMinutesError('');
    if (n === idleMinutesSaved) return;
    setConfig((c: any) => ({ ...c, persistent_session_idle_timeout_minutes: n }));
    applyPatch({ persistent_session_idle_timeout_minutes: n });
  };

  // --- managed headless web hub & routing (v0.4.0) -------------------------
  /** `hub_idle_shutdown_sec` bounds the hub clamps to; anything else is refused here. */
  const HUB_IDLE_MIN = 0;
  const HUB_IDLE_MAX = 86400;
  const hubIdleSaved = (() => {
    const raw = config?.hub_idle_shutdown_sec;
    if (raw === null || raw === undefined || raw === '') return 300;
    const n = Number(raw);
    return Number.isFinite(n) ? n : 300;
  })();
  const commitHubIdle = () => {
    if (hubIdleDraft === null) return;
    const raw = hubIdleDraft.trim();
    setHubIdleDraft(null);
    if (raw === '') { setHubIdleError(''); return; } // empty draft = revert
    const n = Number(raw);
    if (!Number.isInteger(n) || n < HUB_IDLE_MIN || n > HUB_IDLE_MAX) {
      setHubIdleError(copy.hubIdleInvalid(HUB_IDLE_MIN, HUB_IDLE_MAX));
      return;
    }
    setHubIdleError('');
    if (n === hubIdleSaved) return;
    setConfig((c: any) => ({ ...c, hub_idle_shutdown_sec: n }));
    applyPatch({ hub_idle_shutdown_sec: n });
  };

  /** `hub_boot_timeout_sec` window (the schema's 1..120); refused here when outside it. */
  const HUB_BOOT_MIN = 1;
  const HUB_BOOT_MAX = 120;
  const hubBootSaved = (() => {
    const raw = config?.hub_boot_timeout_sec;
    if (raw === null || raw === undefined || raw === '') return 25;
    const n = Number(raw);
    return Number.isFinite(n) ? n : 25;
  })();
  const commitHubBoot = () => {
    if (hubBootDraft === null) return;
    const raw = hubBootDraft.trim();
    setHubBootDraft(null);
    if (raw === '') { setHubBootError(''); return; }
    const n = Number(raw);
    if (!Number.isInteger(n) || n < HUB_BOOT_MIN || n > HUB_BOOT_MAX) {
      setHubBootError(copy.hubBootInvalid(HUB_BOOT_MIN, HUB_BOOT_MAX));
      return;
    }
    setHubBootError('');
    if (n === hubBootSaved) return;
    setConfig((c: any) => ({ ...c, hub_boot_timeout_sec: n }));
    applyPatch({ hub_boot_timeout_sec: n });
  };

  /** `hub_profile` is a `dsh --profile <name>` argument: empty is not a legal value. */
  const hubProfileSaved = typeof config?.hub_profile === 'string' && config.hub_profile.trim() !== ''
    ? config.hub_profile
    : 'web';
  const commitHubProfile = () => {
    if (hubProfileDraft === null) return;
    const trimmed = hubProfileDraft.trim();
    setHubProfileDraft(null);
    if (trimmed === '') {
      setHubProfileError(copy.hubProfileEmpty);
      return;
    }
    setHubProfileError('');
    if (trimmed === hubProfileSaved) return;
    setConfig((c: any) => ({ ...c, hub_profile: trimmed }));
    applyPatch({ hub_profile: trimmed });
  };

  const refreshProviders = useCallback(async () => {
    const seq = ++providersSeqRef.current;
    providersAbortRef.current?.abort();
    const controller = new AbortController();
    providersAbortRef.current = controller;
    setProvidersLoading(true);
    setProvidersError('');
    try {
      const r = await get('/providers', controller.signal);
      if (providersSeqRef.current !== seq) return;
      if (r.ok) {
        setProviderCatalog(Array.isArray(r.providers) ? r.providers : []);
      } else {
        setProvidersError(String(r.error ?? 'unknown error'));
      }
    } catch (e: any) {
      if (providersSeqRef.current !== seq) return;
      setProvidersError(String(e?.message ?? e));
    } finally {
      if (providersAbortRef.current === controller) {
        providersAbortRef.current = null;
      }
      if (providersSeqRef.current === seq) {
        setProvidersLoading(false);
      }
    }
  }, [get]);

  useEffect(() => {
    void refreshAll();
    void refreshProviders();
    void refreshSessions();
    // One shared tick: the jobs feed and the persistent-session pool refresh
    // together, so the panel never runs two independent polling timers.
    const timer = setInterval(() => {
      void get('/jobs').then((j) => { if (j.ok) mergeJobs(j.jobs ?? []); }).catch(() => {});
      void refreshSessions();
    }, 3000);
    return () => {
      clearInterval(timer);
    };
  }, [refreshAll, refreshProviders, refreshSessions, get, mergeJobs]);

  useEffect(() => () => {
    providersSeqRef.current += 1;
    providersAbortRef.current?.abort();
    providersAbortRef.current = null;
    tierProbeSeq.current.flash += 1;
    tierProbeSeq.current.pro += 1;
    tierProbeAbortRef.current.flash?.abort();
    tierProbeAbortRef.current.pro?.abort();
    tierProbeAbortRef.current.flash = null;
    tierProbeAbortRef.current.pro = null;
    clearTimeout(agyCopyTimerRef.current);
  }, []);

  const copyAgyRules = useCallback(async (key: string, value: string) => {
    if (!value) return;
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        ok = true;
      }
    } catch {}
    if (!ok) {
      try {
        const ta = document.createElement('textarea');
        ta.value = value;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch {}
    }
    if (ok) {
      setAgyCopyState(key);
      clearTimeout(agyCopyTimerRef.current);
      agyCopyTimerRef.current = setTimeout(() => setAgyCopyState(null), 1800);
    } else {
      setNotice(copy.copyFailed);
    }
  }, [copy]);

  const act = useCallback(async (target: string, confirmName?: string, extraBody?: Record<string, any>) => {
    if (confirmName && !window.confirm(copy.confirmRestore(confirmName))) return;
    setBusy(true); setNotice(copy.working);
    try {
      const r = await post('/install', { target, ...(extraBody ?? {}) });
      if (r.ok === false) throw new Error(r.error);
      setNotice((r.actions ?? []).join('；'));
      const s = await get('/install/status');
      if (s.ok) {
        setStatus(s.status);
        if (target === 'agy' || target === 'agy-uninstall') {
          const nextSel = agyInitialPermissionSelection(s.status?.agy);
          setAgyAllowSafe(nextSel.allowSafe);
          setAgyAllowDispatch(nextSel.allowDispatch);
        }
      }
    } catch (e: any) { setNotice(String(e?.message ?? e)); } finally { setBusy(false); }
  }, [post, get, copy]);

  const applyPatch = useCallback((patch: Record<string, any>) => {
    // Chain every write so saves land in the order the user made them (two
    // quick dropdown changes must not race each other either), and expose the
    // chain's tail so the connectivity probe can wait for it.
    const run = configSaveChainRef.current.then(async () => {
      const r = await post('/config', patch);
      if (r.ok) { setConfig(r.config); setNotice(copy.saved); setTimeout(() => setNotice(''), 1500); }
    }).catch(() => {});
    configSaveChainRef.current = run;
    return run;
  }, [post, copy]);
  /** Selects & checkboxes: apply immediately. */
  const field = (key: string, value: any) => {
    setConfig((c: any) => ({ ...c, [key]: value }));
    applyPatch({ [key]: value });
  };
  /** Text/number inputs: track locally, apply on blur. */
  const fieldLocal = (key: string, value: any) => setConfig((c: any) => ({ ...c, [key]: value }));

  const clearTierProbe = (tier: TierName) => {
    tierProbeSeq.current[tier] += 1;
    tierProbeAbortRef.current[tier]?.abort();
    tierProbeAbortRef.current[tier] = null;
    setTierProbe((prev) => (prev[tier] === null ? prev : { ...prev, [tier]: null }));
  };
  const cancelTierCustomModel = (id?: number) => {
    const targetId = id ?? tierModelInput?.id ?? null;
    if (targetId !== null) cancelledEditIdRef.current = targetId;
    setTierModelInput((cur) => (cur && (targetId === null || cur.id === targetId) ? null : cur));
  };
  const onTierProviderChange = (tier: TierName, nextProvider: string) => {
    if (!config) return;
    if (tierModelInput?.tier === tier) {
      cancelTierCustomModel(tierModelInput.id);
    }
    clearTierProbe(tier);
    const patch = patchForProviderChange(tier, nextProvider, providerCatalog, config);
    setConfig((c: any) => ({ ...c, ...patch }));
    applyPatch(patch);
  };
  const onTierModelChange = (tier: TierName, nextModel: string) => {
    if (!config) return;
    clearTierProbe(tier);
    const patch = patchForModelChange(tier, nextModel);
    setConfig((c: any) => ({ ...c, ...patch }));
    applyPatch(patch);
  };
  const commitTierCustomModel = (expectedId?: number) => {
    if (!tierModelInput) return;
    const { id, tier, value } = tierModelInput;
    if (expectedId !== undefined && id !== expectedId) return;
    if (cancelledEditIdRef.current === id) return;
    cancelledEditIdRef.current = id;
    setTierModelInput((cur) => (cur?.id === id ? null : cur));
    const trimmed = value.trim();
    const currentRaw = typeof config?.[`${tier}_model`] === 'string' ? config[`${tier}_model`].trim() : '';
    if (trimmed !== currentRaw) {
      onTierModelChange(tier, trimmed);
    }
  };
  const runTierProbe = (tier: TierName) => {
    if (!config) return;
    const binding = resolveEffectiveBinding(tier, config);
    const seq = ++tierProbeSeq.current[tier];
    tierProbeAbortRef.current[tier]?.abort();
    const controller = new AbortController();
    tierProbeAbortRef.current[tier] = controller;
    setTierProbe((prev) => ({
      ...prev,
      [tier]: { busy: true, provider: binding.provider, model: binding.model },
    }));
    // A newer probe (or a cleared/aborted one) owns the slot: this run must end
    // without touching state, so a slow save can never resurrect a stale probe.
    const superseded = () => tierProbeSeq.current[tier] !== seq;

    void (async () => {
      // Issue #1: the hub checks provider/model against the config on disk, so
      // a probe that overtakes its own /config write is answered 403
      // MODEL_NOT_ALLOWED. Wait for every queued save first. A failed save must
      // not wedge the probe — the chain never rejects (applyPatch swallows), and
      // the catch here covers whatever a future caller chains in.
      try { await configSaveChainRef.current; } catch { /* keep probing */ }
      if (superseded() || controller.signal.aborted) return;

      const timeoutId = setTimeout(() => controller.abort(), 25_000);
      try {
        const r = await post('/worker-probe', { provider: binding.provider, model: binding.model }, controller.signal);
        if (superseded()) return;
        setTierProbe((prev) => ({
          ...prev,
          [tier]: r.ok && r.result
            ? { busy: false, provider: binding.provider, model: binding.model, result: r.result }
            : { busy: false, provider: binding.provider, model: binding.model, error: String(r.error ?? 'probe failed') },
        }));
      } catch (e: any) {
        if (superseded()) return;
        setTierProbe((prev) => ({
          ...prev,
          [tier]: {
            busy: false,
            provider: binding.provider,
            model: binding.model,
            error: controller.signal.aborted ? copy.probeTimeout : String(e?.message ?? e),
          },
        }));
      } finally {
        clearTimeout(timeoutId);
        if (tierProbeAbortRef.current[tier] === controller) {
          tierProbeAbortRef.current[tier] = null;
        }
      }
    })();
  };

  // --- custom providers & user-added models -------------------------------
  const customProviders: any[] = config?.custom_providers ?? [];
  const extraModels: Record<string, string[]> = config?.extra_models ?? {};
  const RESERVED_IDS = ['claude-code', 'codex', 'grok', 'agy', 'off', 'custom', 'default'];
  const provType = (p: any): 'api' | 'cli' => p.type ?? ((p.vision_command || p.imagegen_command) ? 'cli' : 'api');
  const canSee = (p: any) => (provType(p) === 'cli' ? !!p.vision_command : !!p.base_url && (p.models?.length ?? 0) > 0);
  const canDraw = (p: any) => (provType(p) === 'cli' ? !!p.imagegen_command : !!p.base_url && !!String(p.imagegen_model ?? '').trim());
  const visionProviderOptions = [
    { value: 'claude-code' }, { value: 'codex' }, { value: 'grok' }, { value: 'agy' },
    ...customProviders.filter(canSee).map((p) => ({ value: p.id, label: p.name || p.id })),
    { value: 'off' },
  ];
  const imagegenProviderOptions = [
    { value: 'codex' }, { value: 'agy', label: 'agy (nano banana)' }, { value: 'grok', label: 'grok (imagine)' },
    ...customProviders.filter(canDraw).map((p) => ({ value: p.id, label: p.name || p.id })),
    { value: 'off' },
  ];
  const visionModelOptions = (() => {
    if (!config) return [];
    const p = config.vision_provider;
    const custom = customProviders.find((c) => c.id === p);
    const base: Array<{ value: string; label?: string }> = custom
      ? [{ value: 'default' }, ...(custom.models ?? []).map((m: string) => ({ value: m }))]
      : dynModels[p] ?? (VISION_MODELS[p] ?? ['default']).map((m) => ({ value: m }));
    const extras = (extraModels[p] ?? []).filter((m) => !base.some((o) => o.value === m)).map((m) => ({ value: m }));
    return [...base, ...extras];
  })();
  const commitModelAdd = () => {
    const m = (modelAdd ?? '').trim();
    setModelAdd(null);
    if (m === '' || !config) return;
    const p = config.vision_provider;
    const cur = extraModels[p] ?? [];
    const nextExtra = { ...extraModels, [p]: cur.includes(m) ? cur : [...cur, m] };
    setConfig((c: any) => ({ ...c, extra_models: nextExtra, vision_model: m }));
    applyPatch({ extra_models: nextExtra, vision_model: m });
  };
  const removeCurrentModel = () => {
    if (!config) return;
    const p = config.vision_provider;
    const m = config.vision_model;
    const nextExtra = { ...extraModels, [p]: (extraModels[p] ?? []).filter((x) => x !== m) };
    const fallback = visionModelOptions.find((o) => o.value !== m)?.value ?? 'default';
    setConfig((c: any) => ({ ...c, extra_models: nextExtra, vision_model: fallback }));
    applyPatch({ extra_models: nextExtra, vision_model: fallback });
  };
  const saveProviderForm = () => {
    if (!provForm || !config) return;
    const name = provForm.name.trim();
    if (name === '') { setNotice(copy.needName); return; }
    const models = provForm.models.split(/[,，\n]+/).map((s) => s.trim()).filter(Boolean);
    const vision_command = provForm.vision_command.trim();
    const imagegen_command = provForm.imagegen_command.trim();
    if (provForm.type === 'cli') {
      if (vision_command === '' && imagegen_command === '') { setNotice(copy.needCmd); return; }
    } else {
      if (provForm.base_url.trim() === '') { setNotice(copy.needBaseUrl); return; }
      if (models.length === 0) { setNotice(copy.needModels); return; }
    }
    let id = provForm.originalId;
    if (!id) {
      const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'provider';
      id = base;
      let n = 2;
      while (RESERVED_IDS.includes(id) || customProviders.some((p) => p.id === id)) id = `${base}-${n++}`;
    }
    const entry = provForm.type === 'api'
      ? {
        id, name, type: 'api', models,
        base_url: provForm.base_url.trim(),
        api_key: provForm.api_key,
        imagegen_model: provForm.imagegen_model.trim(),
      }
      : { id, name, type: 'cli', models, vision_command, imagegen_command };
    const next = provForm.originalId
      ? customProviders.map((p) => (p.id === provForm.originalId ? entry : p))
      : [...customProviders, entry];
    field('custom_providers', next);
    setProvForm(null);
  };
  const runProviderTest = (key: string, entry: any) => {
    setTestResult({ key, busy: true });
    void post('/provider-test', entry)
      .then((r) => setTestResult(r.ok
        ? { key, busy: false, ok: r.result.ok, steps: r.result.steps }
        : { key, busy: false, ok: false, error: r.error }))
      .catch((e) => setTestResult({ key, busy: false, ok: false, error: String(e?.message ?? e) }));
  };
  /** Shared renderer for a test outcome under the button that triggered it. */
  const testReport = (key: string) => {
    if (!testResult || testResult.key !== key) return null;
    if (testResult.busy) return <div style={{ fontSize: 11.5, opacity: 0.6 }}>{copy.testing}</div>;
    return (
      <div style={{ fontSize: 11.5, display: 'flex', flexDirection: 'column', gap: 2 }}>
        <span style={{ color: testResult.ok ? '#3fb950' : '#f85149' }}>
          {testResult.ok ? `✓ ${copy.testPass}` : `✗ ${copy.testFail}`}
        </span>
        {testResult.error && <span style={{ opacity: 0.7, wordBreak: 'break-all' as const }}>{testResult.error}</span>}
        {(testResult.steps ?? []).map((st: any, i: number) => (
          <span key={i} style={{ opacity: 0.7, wordBreak: 'break-all' as const }}>
            <span style={{ color: st.ok ? '#3fb950' : '#f85149' }}>{st.ok ? '✓' : '✗'}</span> {st.name}: {st.detail}
          </span>
        ))}
      </div>
    );
  };
  const deleteProvider = (id: string) => {
    if (!config) return;
    const patch: any = { custom_providers: customProviders.filter((p) => p.id !== id) };
    if (config.vision_provider === id) { patch.vision_provider = 'claude-code'; patch.vision_model = 'haiku'; }
    if (config.imagegen_provider === id) patch.imagegen_provider = 'codex';
    setConfig((c: any) => ({ ...c, ...patch }));
    applyPatch(patch);
  };

  /** Card: title + one-line description header, then its fields. */
  const block = (text: { t: string; d: string }, fields: any, gridded = true) => (
    <div style={S.block}>
      <div>
        <div style={S.settingTitle}>{text.t}</div>
        <div style={S.settingDesc}>{text.d}</div>
      </div>
      {gridded ? <div style={S.blockGrid}>{fields}</div> : fields}
    </div>
  );

  const integrationRow = (name: string, installed: boolean, extra: any, installTarget: string, uninstallTarget: string, tips: any) => (
    <div style={S.card}>
      <span style={{ fontWeight: 600, fontSize: 13, minWidth: 92 }}>{name}</span>
      <span style={S.chip(installed)}>{installed ? `● ${copy.installed}` : `○ ${copy.notInstalled}`}</span>
      {extra}
      <span style={{ flex: 1 }} />
      {!installed && <button style={S.btn} title={tips.install} disabled={busy} onClick={() => { void act(installTarget); }}>{copy.install}</button>}
      {installed && <button style={S.btn} title={tips.update} disabled={busy} onClick={() => { void act(installTarget); }}>{copy.update}</button>}
      {installed && <button style={{ ...S.btn, opacity: 0.75 }} title={tips.restore} disabled={busy} onClick={() => { void act(uninstallTarget, name); }}>{copy.restore}</button>}
    </div>
  );

  /** Clickable section header that toggles its section's collapsed state. */
  const sectionHeader = (text: string, collapsed: boolean, toggle: () => void) => (
    <div
      role="button" tabIndex={0} aria-expanded={!collapsed}
      title={collapsed ? copy.expand : copy.collapse}
      onClick={toggle}
      onKeyDown={(e: any) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } }}
      style={{ ...S.section, display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', userSelect: 'none' as const }}
    >
      <span aria-hidden="true" style={{ fontSize: 11, width: 12, flexShrink: 0, textAlign: 'center' as const, opacity: 0.85 }}>{collapsed ? '▸' : '▾'}</span>
      <span>{text}</span>
    </div>
  );

  // --- jobs board (WPC10; workspace groups + lock badges: WPC13) ------------
  const rows = jobsLoaded ? displayJobs(jobs, ghosts) : [];
  const groups = groupJobs(rows);
  const locks = workspaceLocks(rows);
  /** One job row: status (with orphan/stall labeling), progress, tokens and a
   * single-line task cell (WPC13). A persistent turn also carries its
   * "↻ <session> #<turn>" badge; one-shot rows are unchanged. */
  const renderJobRow = (job: any) => {
    const ghostRow = !!ghosts[job.id] && !jobs.some((l) => l?.id === job.id);
    const info = statusInfoOf(job, copy);
    const pb = procBadgeOf(job, procProbe[job.id]);
    const sessionTag = sessionTagOf(job);
    return (
      <tr key={job.id} style={job.status === 'orphaned' ? { background: 'rgba(240,136,62,0.05)' } : undefined}>
        <td style={{ ...S.tight, ...S.mono }} title={job.origin ? `${job.id} · ${job.origin}` : job.id}>{String(job.id).replace(/-[a-z0-9]+$/, '')}</td>
        <td style={S.tight}><span style={S.chip(job.source === 'claude-code' || job.source === 'codex')}>{sourceLabel(job.source)}</span></td>
        <td style={S.tight} title={job.profile ? `profile: ${job.profile} · backend: ${job.backend}` : undefined}>{job.tier}/{job.effort}</td>
        <td style={{ ...S.tight, minWidth: 82 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}
            title={job.currentTool ? `${info.title} · ${job.currentTool}` : info.title}>
            <span style={{ color: info.color, cursor: 'default' }}>●</span>
            <span style={{ fontSize: 11, color: info.color, whiteSpace: 'nowrap' }}>{info.label}</span>
            {ghostRow && (
              <button type="button" title={copy.orphanDismiss} aria-label={copy.orphanDismiss}
                style={{ border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 12, padding: 0, opacity: 0.55, lineHeight: 1 }}
                onClick={() => dismissGhost(job.id)}>×</button>
            )}
          </div>
        </td>
        <td style={{ ...S.tight, ...S.mono }} title={copy.progressTip(elapsed(job.startedAt, job.endedAt), job.turn, job.step, job.toolCalls ?? '-')}>{elapsed(job.startedAt, job.endedAt)} {job.turn}.{job.step} {job.toolCalls ?? '-'}t</td>
        <td style={{ ...S.tight, ...S.mono }}>{job.tokens ? `${ktok(job.tokens.input)}/${ktok(job.tokens.output)}` : '-'}</td>
        <td
          style={{ ...S.cell, position: 'relative' }}
          onMouseEnter={(e: any) => {
            const rect = e.currentTarget.getBoundingClientRect();
            setHoverTask({
              id: job.id, text: job.task,
              right: Math.max(8, window.innerWidth - rect.right),
              top: rect.bottom + 4,
              bottom: window.innerHeight - rect.top + 4,
              flip: rect.top < 240,
            });
          }}
          onMouseLeave={() => setHoverTask(null)}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            {sessionTag !== '' && (
              <span title={copy.sessionTagTip(job.sessionId, job.turnIndex)}
                style={{ flexShrink: 0, ...S.mono, fontSize: 11, color: '#4a9eff', whiteSpace: 'nowrap', padding: '0 6px', borderRadius: 99, border: '1px solid rgba(74,158,255,0.5)' }}>
                {sessionTag}
              </span>
            )}
            <div style={{ flex: 1, minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', lineHeight: 1.45, fontSize: 12.5 }}>
              {job.task}
              {job.status === 'needs_input' && <div style={{ whiteSpace: 'normal', color: '#d29922', marginTop: 4 }}>{(job.questions ?? []).map((q: any) => q.question).join(' · ')}</div>}
            </div>
            {pb && (
              <>
                <span title={copy.procAliveBadgeTip(pb.pid)}
                  style={{ flexShrink: 0, fontSize: 11, color: '#f0883e', whiteSpace: 'nowrap', padding: '0 7px', borderRadius: 99, border: '1px solid rgba(240,136,62,0.55)' }}>
                  {copy.procAliveBadge}
                </span>
                <button type="button" disabled={!!killing[job.id]} title={copy.procKillTip(pb.pid)}
                  style={{ flexShrink: 0, fontSize: 11, padding: '0 8px', borderRadius: 99, border: '1px solid rgba(240,136,62,0.65)', background: 'transparent', color: '#f0883e', cursor: 'pointer', whiteSpace: 'nowrap' }}
                  onClick={(e: any) => { e.stopPropagation(); void killGhostProc(job.id); }}>
                  {killing[job.id] ? copy.procKilling : copy.procKill}
                </button>
              </>
            )}
          </div>
        </td>
      </tr>
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: 13, lineHeight: 1.55 }}>
      <div style={{ fontSize: 19, fontWeight: 600, marginBottom: -2 }}>{copy.title}</div>
      <div style={{ opacity: 0.75 }}>{copy.intro}</div>

      {sectionHeader(copy.integrations, integrationsCollapsed, toggleIntegrations)}
      {!integrationsCollapsed && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {integrationRow('Claude Code', !!status?.claude?.installed,
            status?.claude?.installed ? <span style={S.chip(!!status?.claude?.hud)}>{copy.hud}</span> : null,
            'claude', 'claude-uninstall', (copy as any).tips.claude)}
          {integrationRow('Codex', !!status?.codex?.installed, null, 'codex', 'codex-uninstall', (copy as any).tips.codex)}
          {(() => {
            const agyInstalled = !!status?.agy?.installed;
            const agyMode = status?.agy?.permissions?.mode;
            const agyModeLabel = agyMode ? (copy.agyPermChips[agyMode] ?? agyMode) : null;
            const agyPayload = { allowSafePermissions: agyAllowSafe, allowDispatchPermissions: agyAllowDispatch };
            const selectedRulesText = agyDesktopPermissionsText(agyAllowSafe, agyAllowDispatch);
            const safeRulesText = AGY_SAFE_PERMISSION_RULES.join('\n');
            const allRulesText = AGY_ALL_PERMISSION_RULES.join('\n');
            const agyTips = (copy as any).tips.agy;
            return (
              <div style={{ ...S.card, flexDirection: 'column' as const, alignItems: 'stretch', gap: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' as const }}>
                  <span style={{ fontWeight: 600, fontSize: 13, minWidth: 92 }}>Antigravity</span>
                  <span style={S.chip(agyInstalled)}>{agyInstalled ? `● ${copy.installed}` : `○ ${copy.notInstalled}`}</span>
                  {agyInstalled && agyModeLabel && (
                    <span style={S.chip(agyMode !== 'none')}>{agyModeLabel}</span>
                  )}
                  <span style={{ flex: 1 }} />
                  {!agyInstalled && (
                    <button style={S.btn} title={agyTips.install} disabled={busy}
                      onClick={() => { void act('agy', undefined, agyPayload); }}>{copy.install}</button>
                  )}
                  {agyInstalled && (
                    <button style={S.btn} title={agyTips.update} disabled={busy}
                      onClick={() => { void act('agy', undefined, agyPayload); }}>{copy.update}</button>
                  )}
                  {agyInstalled && (
                    <button style={{ ...S.btn, opacity: 0.75 }} title={agyTips.restore} disabled={busy}
                      onClick={() => { void act('agy-uninstall', 'Antigravity'); }}>{copy.restore}</button>
                  )}
                </div>
                <div style={{ borderTop: '1px solid rgba(128,128,128,0.16)', paddingTop: 9, display: 'flex', flexDirection: 'column' as const, gap: 8 }}>
                  <div style={{ fontSize: 11.5, fontWeight: 600, opacity: 0.8 }}>{copy.agyPermsTitle}</div>
                  <label style={{ display: 'flex', alignItems: 'flex-start', gap: 7, cursor: 'pointer', fontSize: 12 }}>
                    <input type="checkbox" style={{ marginTop: 3 }} checked={agyAllowSafe}
                      onChange={(e) => setAgyAllowSafe(e.target.checked)} />
                    <span>
                      <span>{copy.agyPermsSafe}</span>
                      <div style={{ ...S.mono, fontSize: 11, opacity: 0.6 }}>{copy.agyPermsSafeDesc}</div>
                    </span>
                  </label>
                  <label style={{ display: 'flex', alignItems: 'flex-start', gap: 7, cursor: 'pointer', fontSize: 12 }}>
                    <input type="checkbox" style={{ marginTop: 3 }} checked={agyAllowDispatch}
                      onChange={(e) => setAgyAllowDispatch(e.target.checked)} />
                    <span>
                      <span>{copy.agyPermsDispatch}</span>
                      <div style={{ ...S.mono, fontSize: 11, opacity: 0.6 }}>{copy.agyPermsDispatchDesc}</div>
                    </span>
                  </label>
                  <div style={{ borderTop: '1px dashed rgba(128,128,128,0.2)', paddingTop: 8, display: 'flex', flexDirection: 'column' as const, gap: 6 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' as const }}>
                      <span style={{ fontSize: 11.5, fontWeight: 600, opacity: 0.8 }}>{copy.agyDesktopTitle}</span>
                      <span style={{ flex: 1 }} />
                      <button type="button" style={{ ...S.btn, padding: '2px 9px', fontSize: 11.5 }}
                        disabled={!selectedRulesText}
                        onClick={() => { void copyAgyRules('selected', selectedRulesText); }}>
                        {agyCopyState === 'selected' ? `✓ ${copy.copied}` : copy.copyBtn}
                      </button>
                      <button type="button" style={{ ...S.btn, padding: '2px 9px', fontSize: 11.5, opacity: 0.85 }}
                        onClick={() => { void copyAgyRules('safe', safeRulesText); }}>
                        {agyCopyState === 'safe' ? `✓ ${copy.copied}` : copy.copySafeBtn}
                      </button>
                      <button type="button" style={{ ...S.btn, padding: '2px 9px', fontSize: 11.5, opacity: 0.85 }}
                        onClick={() => { void copyAgyRules('all', allRulesText); }}>
                        {agyCopyState === 'all' ? `✓ ${copy.copied}` : copy.copyAllBtn}
                      </button>
                    </div>
                    <div style={{ fontSize: 11, opacity: 0.6 }}>{copy.agyDesktopHint}</div>
                    <textarea readOnly rows={selectedRulesText ? Math.min(8, selectedRulesText.split('\n').length) : 2}
                      value={selectedRulesText}
                      placeholder={copy.agyDesktopEmpty}
                      style={{
                        ...S.input, ...S.mono, width: '100%', boxSizing: 'border-box' as const,
                        fontSize: 11.5, resize: 'none' as const, opacity: selectedRulesText ? 0.9 : 0.65,
                      }} />
                  </div>
                </div>
              </div>
            );
          })()}
          {integrationRow('Grok', !!status?.grok?.installed, null, 'grok', 'grok-uninstall', (copy as any).tips.grok)}
        </div>
      )}

      {sectionHeader(copy.globalConfig, globalConfigCollapsed, toggleGlobalConfig)}
      {!globalConfigCollapsed && (<>
      {config && (<>
        <div style={S.group}>{copy.groupDispatch}</div>
        {block(copy.cardDispatch, (<>
          <div style={S.blockGrid}>
            <label style={S.field}><span style={S.fieldLabel}>{copy.tier}</span>
              <CustomSelect value={config.default_tier} onChange={(v) => field('default_tier', v)}
                options={[{ value: 'flash' }, { value: 'pro' }]} /></label>
            <label style={S.field}><span style={S.fieldLabel}>{copy.effort}</span>
              <CustomSelect value={config.default_effort} onChange={(v) => field('default_effort', v)}
                options={[{ value: 'off' }, { value: 'high' }, { value: 'max' }]} /></label>
            <label style={S.field}><span style={S.fieldLabel}>{copy.tierPolicy}</span>
              <CustomSelect value={config.tier_policy} onChange={(v) => field('tier_policy', v)}
                options={(['auto', 'flash-only', 'pro-only'] as const).map((p) => ({ value: p, label: copy.tierPolicyDesc[p] }))} /></label>
            <label style={{ ...S.field, flexDirection: 'row' as const, alignItems: 'center', gap: 6, paddingBottom: 5 }} title={copy.escalateHint}>
              <input type="checkbox" checked={!!config.escalate_on_failure} onChange={(e) => field('escalate_on_failure', e.target.checked)} />
              <span style={{ fontSize: 12 }}>{copy.escalate}</span></label>
            <label style={S.field}><span style={S.fieldLabel}>{copy.presetFlash}</span>
              <CustomSelect value={config.preset_flash ?? 'default'} onChange={(v) => field('preset_flash', v)} options={presetOptions} /></label>
            <label style={S.field}><span style={S.fieldLabel}>{copy.presetPro}</span>
              <CustomSelect value={config.preset_pro ?? 'default'} onChange={(v) => field('preset_pro', v)} options={presetOptions} /></label>
          </div>
          <div style={{ borderTop: '1px solid rgba(128,128,128,0.16)', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <div style={{ flex: 1 }}>
                <div style={{ fontWeight: 600, fontSize: 12.5 }}>{copy.tierModels}</div>
                <div style={{ fontSize: 11.5, opacity: 0.6 }}>{copy.tierModelsHint}</div>
              </div>
              <button type="button" title={copy.refreshProviders} disabled={providersLoading}
                style={{ ...S.btn, padding: '3px 8px', flexShrink: 0, opacity: providersLoading ? 0.5 : 1 }}
                onClick={() => { void refreshProviders(); }}>↻</button>
            </div>
            {providersError !== '' && (
              <div style={{ fontSize: 11.5, color: '#f85149' }}>{copy.providersLoadFailed(providersError)}</div>
            )}
            {(['flash', 'pro'] as const).map((tier) => {
              const rawProvider = typeof config[`${tier}_provider`] === 'string' ? config[`${tier}_provider`].trim() : '';
              const rawModel = typeof config[`${tier}_model`] === 'string' ? config[`${tier}_model`].trim() : '';
              const effective = resolveEffectiveBinding(tier, config);
              const provOpts = providerSelectOptions(providerCatalog, rawProvider, copy);
              const modelOpts = modelSelectOptions(tier, providerCatalog, config, copy);
              const matchedProv = providerCatalog.find((p) => p.id === effective.provider);
              const probeState = tierProbe[tier];
              const outcome = formatProbeOutcome(probeState, copy);
              const editingModel = tierModelInput?.tier === tier;
              return (
                <div key={tier} style={{ border: '1px solid rgba(128,128,128,0.16)', borderRadius: 8, padding: '9px 11px', display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' as const }}>
                    <span style={{ fontWeight: 600, fontSize: 12.5 }}>{tier}</span>
                    <span style={S.chip(effective.custom)}>{effective.custom ? copy.tierCustomChip : copy.tierDefaultChip}</span>
                    <span style={{ ...S.mono, fontSize: 11.5, opacity: 0.7 }}>{effective.provider} / {effective.model}</span>
                    <span style={{ flex: 1 }} />
                    {effective.custom && (
                      <button type="button" style={{ ...S.btn, padding: '2px 8px', opacity: 0.75 }}
                        onClick={() => onTierProviderChange(tier, '')}>{copy.resetTierBinding}</button>
                    )}
                    <button type="button" title={copy.probeTip} disabled={!!probeState?.busy}
                      style={{ ...S.btn, padding: '2px 10px' }}
                      onClick={() => runTierProbe(tier)}>
                      {probeState?.busy ? copy.probing : copy.probeTier}</button>
                  </div>
                  <div style={S.blockGrid}>
                    <label style={S.field}><span style={S.fieldLabel}>{copy.providerLabel}</span>
                      <CustomSelect value={rawProvider} onChange={(v) => onTierProviderChange(tier, v)} options={provOpts} /></label>
                    <label style={S.field}><span style={S.fieldLabel}>{copy.modelLabel}</span>
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                        {editingModel && tierModelInput ? (
                          <>
                            <input autoFocus style={{ ...S.input, width: '100%', boxSizing: 'border-box' as const, ...S.mono }}
                              value={tierModelInput.value} placeholder={copy.customModelPlaceholder}
                              onChange={(e) => setTierModelInput((cur) => (cur && cur.id === tierModelInput.id ? { ...cur, value: e.target.value } : cur))}
                              onBlur={() => commitTierCustomModel(tierModelInput.id)}
                              onKeyDown={(e: any) => {
                                if (e.key === 'Enter') { e.preventDefault(); commitTierCustomModel(tierModelInput.id); }
                                if (e.key === 'Escape') { e.preventDefault(); cancelTierCustomModel(tierModelInput.id); }
                              }} />
                            <button type="button" title={copy.confirmModelTip}
                              style={{ ...S.btn, padding: '3px 8px', flexShrink: 0 }}
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => commitTierCustomModel(tierModelInput.id)}>✓</button>
                            <button type="button" title={copy.cancelModelTip}
                              style={{ ...S.btn, padding: '3px 8px', flexShrink: 0 }}
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => cancelTierCustomModel(tierModelInput.id)}>×</button>
                          </>
                        ) : (
                          <CustomSelect value={rawModel} onChange={(v) => onTierModelChange(tier, v)} options={modelOpts} />
                        )}
                        {!editingModel && (
                          <button type="button" title={copy.customModelTip}
                            style={{ ...S.btn, padding: '3px 8px', flexShrink: 0 }}
                            onClick={() => {
                              const nextId = ++tierModelEditIdRef.current;
                              cancelledEditIdRef.current = null;
                              setTierModelInput({ id: nextId, tier, value: rawModel });
                            }}>✎</button>
                        )}
                      </div></label>
                  </div>
                  {matchedProv && (!matchedProv.models || matchedProv.models.length === 0) && (
                    <div style={{ fontSize: 11.5, opacity: 0.55 }}>
                      {copy.noModelsListed}{matchedProv.models_error ? ` (${matchedProv.models_error})` : ''}
                    </div>
                  )}
                  {probeState?.busy && (
                    <div style={{ fontSize: 11.5, opacity: 0.65 }}>
                      {copy.probing} ({probeState.provider} / {probeState.model})
                    </div>
                  )}
                  {outcome && probeState && (
                    <div style={{ fontSize: 11.5, display: 'flex', flexWrap: 'wrap' as const, gap: 6, alignItems: 'center' }}>
                      <span style={{ color: outcome.color }}>{outcome.icon} {outcome.text}</span>
                      <span style={{ ...S.mono, fontSize: 11, opacity: 0.6 }}>{probeState.provider} / {probeState.model}</span>
                      {probeState.result?.checked_at && (
                        <span style={{ fontSize: 11, opacity: 0.5 }}>{new Date(probeState.result.checked_at).toLocaleTimeString()}</span>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>), false)}

        <div style={S.group}>{copy.groupPersistent}</div>
        {block(copy.cardPersistent, (<>
          <label style={{ ...S.field, flexDirection: 'row' as const, alignItems: 'center', gap: 6 }} title={copy.persistentSessionsHint}>
            <input type="checkbox" checked={!!config.persistent_sessions}
              onChange={(e) => field('persistent_sessions', e.target.checked)} />
            <span style={{ fontSize: 12.5 }}>{copy.persistentSessions}</span>
          </label>
          <label style={{ ...S.field, flexDirection: 'row' as const, alignItems: 'center', gap: 6 }} title={copy.persistentIdleEnabledHint}>
            <input type="checkbox" checked={config.persistent_session_idle_timeout_enabled !== false}
              onChange={(e) => field('persistent_session_idle_timeout_enabled', e.target.checked)} />
            <span style={{ fontSize: 12.5 }}>{copy.persistentIdleEnabled}</span>
          </label>
          <label style={S.field} title={copy.persistentIdleMinutesHint}>
            <span style={S.fieldLabel}>{copy.persistentIdleMinutes}</span>
            <input style={{ ...S.input, width: '100%', boxSizing: 'border-box' as const, ...S.mono }}
              type="number" min={IDLE_MINUTES_MIN} max={IDLE_MINUTES_MAX} step={1}
              value={idleMinutesDraft ?? String(idleMinutesSaved)}
              onChange={(e) => { setIdleMinutesDraft(e.target.value); setIdleMinutesError(''); }}
              onBlur={commitIdleMinutes}
              onKeyDown={(e: any) => {
                if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); }
                if (e.key === 'Escape') { e.preventDefault(); setIdleMinutesDraft(null); setIdleMinutesError(''); }
              }} />
            {idleMinutesError !== '' && (
              <span style={{ fontSize: 11.5, color: '#f85149' }}>{idleMinutesError}</span>
            )}
          </label>
        </>), false)}

        <div style={S.group}>{copy.groupRuntime}</div>
        {block(copy.cardRuntime, (<>
          <div style={S.blockGrid}>
            <label style={S.field}><span style={S.fieldLabel}>{copy.mode}</span>
              <CustomSelect value={config.mode} onChange={(v) => field('mode', v)}
                options={(['auto', 'hub', 'standalone'] as const).map((m) => ({ value: m, label: copy.modeDesc[m] }))} /></label>
            <label style={S.field}><span style={S.fieldLabel}>{copy.timeout}</span>
              <input style={{ ...S.input, width: '100%', boxSizing: 'border-box' as const }} type="number" min={60} max={7200} value={config.default_timeout_seconds}
                onChange={(e) => fieldLocal('default_timeout_seconds', Number(e.target.value))}
                onBlur={() => applyPatch({ default_timeout_seconds: config.default_timeout_seconds })} /></label>
            <label style={S.field}><span style={S.fieldLabel}>{copy.hubUrl}</span>
              <input style={{ ...S.input, width: '100%', boxSizing: 'border-box' as const }} value={config.hub_url}
                onChange={(e) => fieldLocal('hub_url', e.target.value)}
                onBlur={() => applyPatch({ hub_url: config.hub_url })}
                onKeyDown={(e: any) => { if (e.key === 'Enter') e.currentTarget.blur(); }} /></label>
          </div>
          <div style={{ fontSize: 11.5, opacity: 0.55 }}>
            {copy.hubDiscoveryHint(typeof window !== 'undefined' && window.location?.origin ? window.location.origin : 'http://127.0.0.1')}
          </div>
        </>), false)}

        {block(copy.cardHub, (<>
          <div style={S.blockGrid}>
            <label style={S.field} title={copy.hubTargetHint}>
              <span style={S.fieldLabel}>{copy.hubTarget}</span>
              <CustomSelect value={config.hub_target ?? 'auto'} onChange={(v) => field('hub_target', v)}
                options={(['auto', 'desktop', 'web'] as const).map((t) => ({ value: t, label: copy.hubTargetDesc[t] }))} />
            </label>
            <label style={{ ...S.field, flexDirection: 'row' as const, alignItems: 'center', gap: 6, paddingBottom: 5 }} title={copy.hubAutoStartHint}>
              <input type="checkbox" checked={config.hub_auto_start !== false}
                onChange={(e) => field('hub_auto_start', e.target.checked)} />
              <span style={{ fontSize: 12 }}>{copy.hubAutoStart}</span>
            </label>
            <label style={S.field} title={copy.hubIdleShutdownHint}>
              <span style={S.fieldLabel}>{copy.hubIdleShutdown}</span>
              <input style={{ ...S.input, width: '100%', boxSizing: 'border-box' as const, ...S.mono }}
                type="number" min={HUB_IDLE_MIN} max={HUB_IDLE_MAX} step={1}
                value={hubIdleDraft ?? String(hubIdleSaved)}
                onChange={(e) => { setHubIdleDraft(e.target.value); setHubIdleError(''); }}
                onBlur={commitHubIdle}
                onKeyDown={(e: any) => {
                  if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); }
                  if (e.key === 'Escape') { e.preventDefault(); setHubIdleDraft(null); setHubIdleError(''); }
                }} />
              {hubIdleError !== '' && (
                <span style={{ fontSize: 11.5, color: '#f85149' }}>{hubIdleError}</span>
              )}
            </label>
            <label style={S.field} title={copy.hubBootTimeoutHint}>
              <span style={S.fieldLabel}>{copy.hubBootTimeout}</span>
              <input style={{ ...S.input, width: '100%', boxSizing: 'border-box' as const, ...S.mono }}
                type="number" min={HUB_BOOT_MIN} max={HUB_BOOT_MAX} step={1}
                value={hubBootDraft ?? String(hubBootSaved)}
                onChange={(e) => { setHubBootDraft(e.target.value); setHubBootError(''); }}
                onBlur={commitHubBoot}
                onKeyDown={(e: any) => {
                  if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); }
                  if (e.key === 'Escape') { e.preventDefault(); setHubBootDraft(null); setHubBootError(''); }
                }} />
              {hubBootError !== '' && (
                <span style={{ fontSize: 11.5, color: '#f85149' }}>{hubBootError}</span>
              )}
            </label>
          </div>
          <label style={S.field} title={copy.hubProfileHint}>
            <span style={S.fieldLabel}>{copy.hubProfile}</span>
            <input style={{ ...S.input, width: '100%', boxSizing: 'border-box' as const, ...S.mono }}
              value={hubProfileDraft ?? hubProfileSaved} placeholder="web"
              onChange={(e) => { setHubProfileDraft(e.target.value); setHubProfileError(''); }}
              onBlur={commitHubProfile}
              onKeyDown={(e: any) => {
                if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); }
                if (e.key === 'Escape') { e.preventDefault(); setHubProfileDraft(null); setHubProfileError(''); }
              }} />
            {hubProfileError !== '' && (
              <span style={{ fontSize: 11.5, color: '#f85149' }}>{hubProfileError}</span>
            )}
          </label>
          <div style={{ fontSize: 11.5, opacity: 0.55 }}>{copy.hubPinningHint}</div>
        </>), false)}

        <div style={S.group}>{copy.groupMultimodal}</div>
        {block(copy.cardMM, (<>
          <label style={S.field}><span style={S.fieldLabel}>{copy.visionProvider}</span>
            <CustomSelect value={config.vision_provider}
              onChange={(p) => {
                const custom = customProviders.find((c) => c.id === p);
                const m = custom ? (custom.models?.[0] ?? 'default') : (VISION_MODELS[p] ?? ['default'])[0];
                setModelAdd(null);
                setConfig((c: any) => ({ ...c, vision_provider: p, vision_model: m }));
                applyPatch({ vision_provider: p, vision_model: m });
                if ((p === 'grok' || p === 'agy') && !dynModels[p]) {
                  void get(`/vision-models?provider=${p}`).then((r) => {
                    if (r.ok) setDynModels((d) => ({ ...d, [p]: r.models }));
                  }).catch(() => {});
                }
              }}
              options={visionProviderOptions} /></label>
          <label style={S.field}><span style={S.fieldLabel}>{copy.visionModel}</span>
            <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              {modelAdd === null ? (
                <CustomSelect value={config.vision_model} onChange={(v) => field('vision_model', v)}
                  options={visionModelOptions} />
              ) : (
                <input autoFocus style={{ ...S.input, width: '100%', boxSizing: 'border-box' as const, ...S.mono }}
                  value={modelAdd} placeholder={copy.modelPlaceholder}
                  onChange={(e) => setModelAdd(e.target.value)}
                  onBlur={commitModelAdd}
                  onKeyDown={(e: any) => {
                    if (e.key === 'Enter') e.currentTarget.blur();
                    if (e.key === 'Escape') setModelAdd(null);
                  }} />
              )}
              {modelAdd === null && (config.vision_provider === 'grok' || config.vision_provider === 'agy') && (
                <button type="button" title={copy.refreshModels} disabled={busy}
                  style={{ ...S.btn, padding: '3px 8px', flexShrink: 0 }}
                  onClick={() => {
                    const p = config.vision_provider;
                    setBusy(true);
                    void get(`/vision-models?provider=${p}&refresh=1`)
                      .then((r) => { if (r.ok) setDynModels((d) => ({ ...d, [p]: r.models })); })
                      .catch(() => {})
                      .finally(() => setBusy(false));
                  }}>↻</button>
              )}
              {modelAdd === null && config.vision_provider !== 'off' && (
                <button type="button" title={copy.addModelTip} style={{ ...S.btn, padding: '3px 8px', flexShrink: 0 }}
                  onClick={() => setModelAdd('')}>＋</button>
              )}
              {modelAdd === null && (extraModels[config.vision_provider] ?? []).includes(config.vision_model) && (
                <button type="button" title={copy.removeModelTip} style={{ ...S.btn, padding: '3px 8px', flexShrink: 0 }}
                  onClick={removeCurrentModel}>−</button>
              )}
            </div></label>
          <label style={S.field}><span style={S.fieldLabel}>{copy.imagegenProvider}</span>
            <CustomSelect value={config.imagegen_provider} onChange={(v) => field('imagegen_provider', v)}
              options={imagegenProviderOptions} /></label>
        </>))}

        {block(copy.cardCustomProv, (<>
          {customProviders.length === 0 && provForm === null && (
            <div style={{ fontSize: 12, opacity: 0.5 }}>{copy.noCustomProviders}</div>
          )}
          {customProviders.map((p) => (
            <div key={p.id} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
              <span style={{ fontWeight: 500 }}>{p.name || p.id}</span>
              <span style={{ ...S.chip(false), opacity: 0.7 }}>{provType(p) === 'api' ? 'API' : 'CLI'}</span>
              {canSee(p) && <span style={S.chip(true)}>{copy.capVision}</span>}
              {canDraw(p) && <span style={S.chip(true)}>{copy.capImagegen}</span>}
              {provType(p) === 'api' && !!p.api_key && <span style={{ fontSize: 11.5, opacity: 0.5 }}>key {copy.keySet}</span>}
              <span style={{ flex: 1 }} />
              <button style={{ ...S.btn, padding: '2px 8px' }} title={copy.testTip}
                disabled={!!testResult?.busy}
                onClick={() => runProviderTest(`row:${p.id}`, p)}>
                {testResult?.key === `row:${p.id}` && testResult.busy ? copy.testing : copy.testProvider}</button>
              <button style={{ ...S.btn, padding: '2px 8px' }}
                onClick={() => setProvForm({
                  originalId: p.id, name: p.name ?? p.id, type: provType(p),
                  models: (p.models ?? []).join(', '),
                  base_url: p.base_url ?? '', api_key: p.api_key ?? '', imagegen_model: p.imagegen_model ?? '',
                  vision_command: p.vision_command ?? '', imagegen_command: p.imagegen_command ?? '',
                })}>{copy.edit}</button>
              <button style={{ ...S.btn, padding: '2px 8px', opacity: 0.75 }}
                onClick={() => { if (confirm(copy.confirmDeleteProvider(p.name || p.id))) deleteProvider(p.id); }}>{copy.del}</button>
            </div>
          ))}
          {customProviders.some((p) => testResult?.key === `row:${p.id}`) && testReport(testResult!.key)}
          {provForm === null ? (
            <div><button style={S.btn} onClick={() => setProvForm({
              name: '', type: 'api', models: '', base_url: '', api_key: '', imagegen_model: '',
              vision_command: '', imagegen_command: '',
            })}>{copy.addProvider}</button></div>
          ) : (
            <div style={{ borderTop: '1px solid rgba(128,128,128,0.16)', paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={S.blockGrid}>
                <label style={S.field}><span style={S.fieldLabel}>{copy.providerName}</span>
                  <input autoFocus style={{ ...S.input, width: '100%', boxSizing: 'border-box' as const }}
                    value={provForm.name} onChange={(e) => setProvForm({ ...provForm, name: e.target.value })} /></label>
                <label style={S.field}><span style={S.fieldLabel}>{copy.providerType}</span>
                  <CustomSelect value={provForm.type} onChange={(v) => setProvForm({ ...provForm, type: v as 'api' | 'cli' })}
                    options={[{ value: 'api', label: copy.typeApi }, { value: 'cli', label: copy.typeCli }]} /></label>
              </div>
              {provForm.type === 'api' ? (<>
                <div style={S.blockGrid}>
                  <label style={S.field}><span style={S.fieldLabel}>{copy.baseUrl}</span>
                    <input style={{ ...S.input, width: '100%', boxSizing: 'border-box' as const, ...S.mono }}
                      value={provForm.base_url} placeholder="https://api.example.com/v1"
                      onChange={(e) => setProvForm({ ...provForm, base_url: e.target.value })} /></label>
                  <label style={S.field}><span style={S.fieldLabel}>{copy.apiKey}</span>
                    <input type="password" autoComplete="off" style={{ ...S.input, width: '100%', boxSizing: 'border-box' as const, ...S.mono }}
                      value={provForm.api_key} placeholder={copy.keyPlaceholder}
                      onChange={(e) => setProvForm({ ...provForm, api_key: e.target.value })} /></label>
                  <label style={S.field}><span style={S.fieldLabel}>{copy.modelsField}</span>
                    <input style={{ ...S.input, width: '100%', boxSizing: 'border-box' as const, ...S.mono }}
                      value={provForm.models} placeholder="gpt-4o-mini, qwen-vl-max"
                      onChange={(e) => setProvForm({ ...provForm, models: e.target.value })} /></label>
                  <label style={S.field}><span style={S.fieldLabel}>{copy.imagegenModel}</span>
                    <input style={{ ...S.input, width: '100%', boxSizing: 'border-box' as const, ...S.mono }}
                      value={provForm.imagegen_model} placeholder="dall-e-3"
                      onChange={(e) => setProvForm({ ...provForm, imagegen_model: e.target.value })} /></label>
                </div>
                <div style={{ fontSize: 11.5, opacity: 0.55 }}>{copy.apiFormHint}</div>
              </>) : (<>
                <label style={S.field}><span style={S.fieldLabel}>{copy.visionCmd}</span>
                  <input style={{ ...S.input, width: '100%', boxSizing: 'border-box' as const, ...S.mono }}
                    value={provForm.vision_command} placeholder="mycli see {image} --ask {question} --model {model}"
                    onChange={(e) => setProvForm({ ...provForm, vision_command: e.target.value })} /></label>
                <label style={S.field}><span style={S.fieldLabel}>{copy.imagegenCmd}</span>
                  <input style={{ ...S.input, width: '100%', boxSizing: 'border-box' as const, ...S.mono }}
                    value={provForm.imagegen_command} placeholder="mycli gen {prompt} -o {output}"
                    onChange={(e) => setProvForm({ ...provForm, imagegen_command: e.target.value })} /></label>
                <label style={S.field}><span style={S.fieldLabel}>{copy.modelsField}</span>
                  <input style={{ ...S.input, width: '100%', boxSizing: 'border-box' as const, ...S.mono }}
                    value={provForm.models} placeholder="model-a, model-b"
                    onChange={(e) => setProvForm({ ...provForm, models: e.target.value })} /></label>
                <div style={{ fontSize: 11.5, opacity: 0.55 }}>{copy.cliFormHint}</div>
              </>)}
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <button style={S.btn} onClick={saveProviderForm}>{copy.saveProvider}</button>
                <button style={S.btn} title={copy.testTip} disabled={!!testResult?.busy}
                  onClick={() => runProviderTest('form', {
                    id: provForm.originalId ?? 'draft', name: provForm.name || 'draft', type: provForm.type,
                    models: provForm.models.split(/[,，\n]+/).map((x) => x.trim()).filter(Boolean),
                    base_url: provForm.base_url.trim(), api_key: provForm.api_key,
                    imagegen_model: provForm.imagegen_model.trim(),
                    vision_command: provForm.vision_command.trim(), imagegen_command: provForm.imagegen_command.trim(),
                  })}>
                  {testResult?.key === 'form' && testResult.busy ? copy.testing : copy.testProvider}</button>
                <button style={{ ...S.btn, opacity: 0.75 }} onClick={() => setProvForm(null)}>{copy.cancel}</button>
              </div>
              {testReport('form')}
            </div>
          )}
        </>), false)}
      </>)}
      <div style={{ fontSize: 11.5, opacity: 0.55, marginTop: 2 }}>{copy.globalHint}</div>
      </>)}

      {notice !== '' && <div style={{ fontSize: 12, opacity: 0.8, whiteSpace: 'pre-wrap' }}>{notice}</div>}

      {/* Active persistent sessions (Batch 4): the hub's live session pool. */}
      <div style={{ ...S.card, padding: '9px 12px', gap: 8 }}>
        <span style={{ fontWeight: 600, fontSize: 13 }}>{copy.sessionsTitle}</span>
        <span style={{ ...S.chip(sessions.length > 0) }}>{sessions.length}</span>
        <span style={{ flex: 1 }} />
        <button type="button" style={{ ...S.btn, padding: '2px 9px', fontSize: 11.5 }} title={copy.sessionsRefresh}
          onClick={() => { void refreshSessions(); }}>↻</button>
      </div>
      {sessionsError !== '' && (
        <div style={{ fontSize: 11.5, color: '#f85149' }}>{copy.sessionsLoadFailed(sessionsError)}</div>
      )}
      {sessionCloseError !== '' && (
        <div role="alert" style={{ fontSize: 11.5, color: '#f85149', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' as const }}>
          <span>{sessionCloseError}</span>
          <button type="button" style={{ ...S.btn, padding: '1px 8px', fontSize: 11, opacity: 0.75 }}
            title={copy.sessionCloseErrorDismiss}
            onClick={() => setSessionCloseError('')}>{copy.sessionCloseErrorDismiss}</button>
        </div>
      )}
      {sessions.length === 0 ? (
        <div style={{ fontSize: 12, opacity: 0.55 }}>{sessionsLoaded ? copy.sessionsEmpty : copy.working}</div>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ borderCollapse: 'collapse', width: '100%', tableLayout: 'fixed', minWidth: 720 }}>
            <thead><tr>
              {[copy.sessionCol.id, copy.sessionCol.cwd, copy.sessionCol.tier, copy.sessionCol.turns,
                copy.sessionCol.status, copy.sessionCol.lastActive, copy.sessionCol.actions].map((h, i) => (
                <th key={i} style={{ ...S.tight, fontSize: 11, opacity: 0.55, fontWeight: 500 }}>{h}</th>
              ))}
            </tr></thead>
            <tbody>
              {sessions.map((sn: any) => {
                const sid = String(sn?.session_id ?? '');
                const worktree = sn?.isolation === 'git-worktree';
                const stLabel = copy.sessionStatus[String(sn?.status ?? '')] ?? String(sn?.status ?? '?');
                const turns = Number(sn?.turns);
                const lastActive = timeAgo(sn?.last_active_iso);
                return (
                  <tr key={sid || String(sn?.cwd ?? '')}>
                    <td style={{ ...S.tight, ...S.mono }} title={sid}>{shortSessionId(sid)}</td>
                    <td style={{ ...S.tight, ...S.mono }} title={String(sn?.cwd ?? '')}>{abbrevPath(sn?.cwd)}</td>
                    <td style={{ ...S.tight, ...S.mono }} title={[sn?.provider, sn?.preset].filter(Boolean).join(' · ') || undefined}>
                      {sn?.tier ?? '?'}{sn?.model ? ` / ${sn.model}` : ''}
                    </td>
                    <td style={{ ...S.tight, ...S.mono }}>{Number.isFinite(turns) ? copy.sessionTurns(turns) : '-'}</td>
                    <td style={S.tight}>
                      <span style={{ color: sn?.status === 'running' ? '#4a9eff' : sn?.status === 'closed' ? '#f85149' : '#3fb950', fontSize: 11 }}>
                        ● {stLabel}
                      </span>
                    </td>
                    <td style={{ ...S.tight, ...S.mono }} title={String(sn?.last_active_iso ?? '')}>
                      {lastActive || '-'}
                    </td>
                    <td style={{ ...S.tight, whiteSpace: 'normal' as const }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' as const }}>
                        {worktree && (
                          <span title={copy.sessionWorktreeTip(String(sn?.worktree_path ?? ''), sn?.degraded_from)}
                            style={{ fontSize: 11, padding: '0 7px', borderRadius: 99, border: '1px solid rgba(210,153,34,0.5)', color: '#d29922', whiteSpace: 'nowrap' }}>
                            {copy.sessionWorktreeBadge}
                          </span>
                        )}
                        <button type="button" disabled={!!closingSessions[sid]}
                          title={copy.sessionCloseConfirm(sid)} style={{ ...S.btn, padding: '1px 8px', fontSize: 11.5, opacity: closingSessions[sid] ? 0.5 : 0.9 }}
                          onClick={() => { void closeSession(sid); }}>
                          {closingSessions[sid] ? copy.sessionClosing : copy.sessionClose}
                        </button>
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <div style={S.section}>{copy.jobs}</div>
      {!jobsLoaded || groups.length === 0 ? (
        <div style={{ opacity: 0.55 }}>{copy.empty}</div>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ borderCollapse: 'collapse', width: '100%', tableLayout: 'fixed', minWidth: 800 }}>
            <colgroup>
              <col style={{ width: 64 }} /><col style={{ width: 58 }} /><col style={{ width: 72 }} />
              <col style={{ width: 84 }} /><col style={{ width: 100 }} /><col style={{ width: 84 }} />
              <col style={{ width: 338 }} />
            </colgroup>
            <thead><tr>
              {[copy.col.id, copy.col.source, copy.col.tier, copy.col.status, copy.col.progress, copy.col.tokens, copy.col.task].map((h) => (
                <th key={h} style={{ ...S.tight, fontSize: 11, opacity: 0.55, fontWeight: 500 }}>{h}</th>
              ))}
            </tr></thead>
            <tbody>
              {groups.map((group) => (
                <WorkspaceGroup key={workspaceKey(group.cwd)} group={group} locks={locks} copy={copy} renderRow={renderJobRow} />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {hoverTask && createPortal(
        <div style={{
          position: 'fixed', right: hoverTask.right, zIndex: 9999,
          ...(hoverTask.flip ? { top: hoverTask.top } : { bottom: hoverTask.bottom }),
          minWidth: 260, maxWidth: 420, maxHeight: 180, overflowY: 'auto',
          padding: '8px 12px', borderRadius: 8,
          border: '1px solid rgba(128,128,128,0.35)',
          background: 'Canvas', color: 'CanvasText',
          boxShadow: '0 8px 28px rgba(0,0,0,0.22)',
          whiteSpace: 'pre-wrap', fontSize: 12, lineHeight: 1.5,
        }}>{hoverTask.text}</div>,
        document.body,
      )}
    </div>
  );
}

/**
 * Re-order one slice of a workspace group so the turns of a persistent session
 * sit together (lowest turn index first) while every non-persistent row keeps
 * exactly its current position. `groupJobs` (and its per-status ordering) stays
 * untouched: `groupJobsBySession` only anchors each session block to the
 * position of its first turn and never re-sorts loose rows, so a board without
 * persistent turns is byte-for-byte the previous rendering.
 */
function sessionContiguous(list: any[]): any[] {
  return groupJobsBySession(list).order.flatMap((e) => (e.kind === 'loose' ? [e.job] : e.session.turns));
}

/**
 * One workspace group on the jobs board (WPC13): a header row — directory
 * basename (bold), abbreviated full path, job count and an optional lock
 * badge (🔒 backend · 7m42s) whose tooltip carries the old held-workspaces
 * explanation — followed by that workspace's rows, with settled jobs tucked
 * behind a per-group "Finished (n)" fold. Group and fold collapse states are
 * remembered per workspace in localStorage.
 *
 * Batch 4: turns of one persistent session are pulled next to each other and a
 * sub-header (↻ <short id> · N turns) is emitted above the block. Session ids
 * are the React keys of those sub-headers, never the row index, so a re-poll
 * that only refreshes fields cannot remount a block.
 */
function WorkspaceGroup({ group, locks, copy, renderRow }: {
  group: { cwd: string | null; jobs: any[] };
  locks: Array<{ cwd: string; holder: any }>;
  copy: any;
  renderRow: (job: any) => any;
}) {
  const wsKey = workspaceKey(group.cwd);
  const [collapsed, toggle] = useWorkspaceCollapse(wsKey);
  // Settled rows start folded away; the choice is remembered per workspace.
  const [finishedCollapsed, toggleFinished] = useCollapseSection(`finished-jobs.${wsKey}`, true);
  const active = sessionContiguous(group.jobs.filter((j) => j.status === 'running' || j.status === 'orphaned' || j.status === 'needs_input'));
  const finished = sessionContiguous(group.jobs.filter((j) => j.status !== 'running' && j.status !== 'orphaned' && j.status !== 'needs_input'));
  /** Rows for one slice, with a sub-header above each persistent session block. */
  const renderSlice = (list: any[]) => {
    const bySession = groupJobsBySession(list);
    const sessionById = new Map(bySession.sessions.map((s) => [s.sessionId, s]));
    const emitted = new Set<string>();
    return list.flatMap((job: any) => {
      // Same predicate groupJobsBySession uses, so the sub-header and the block
      // it annotates can never disagree about what counts as a session row.
      const sid = job?.persistent === true && job?.sessionId != null && job?.sessionId !== ''
        ? String(job.sessionId)
        : '';
      if (sid === '') return [renderRow(job)];
      const block = sessionById.get(sid);
      if (!block || emitted.has(sid)) return [];
      emitted.add(sid);
      return [
        <tr key={`session-head:${sid}`}>
          <td colSpan={7} style={{ ...S.tight, fontSize: 11.5, padding: '5px 10px 5px 0', color: '#4a9eff' }}
            title={sid}>
            <span style={{ ...S.mono, whiteSpace: 'nowrap' }}>
              ↻ {block.short} · {copy.sessionGroupTurns(block.turns.length)}
            </span>
            {block.active && <span style={{ marginLeft: 8, color: '#d29922' }}>{copy.statusRunning}</span>}
          </td>
        </tr>,
        ...block.turns.map(renderRow),
      ];
    });
  };
  const badge = lockBadgeOf(locks, group.cwd, copy);
  return (<>
    <tr>
      <td colSpan={7} role="button" tabIndex={0} aria-expanded={!collapsed}
        title={collapsed ? copy.expand : copy.collapse}
        onClick={toggle}
        onKeyDown={(e: any) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } }}
        style={{ ...S.tight, cursor: 'pointer', userSelect: 'none' as const, padding: '7px 10px 7px 0' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <span aria-hidden="true" style={{ fontSize: 11, width: 12, flexShrink: 0, textAlign: 'center' as const, opacity: 0.85 }}>{collapsed ? '▸' : '▾'}</span>
          <span style={{ fontWeight: 600, whiteSpace: 'nowrap' }}>{group.cwd === null ? copy.noCwdGroup : basenameOf(group.cwd)}</span>
          {group.cwd !== null && (
            <span title={group.cwd} style={{ ...S.mono, fontSize: 11, opacity: 0.6, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', flexShrink: 1 }}>{abbrevPath(group.cwd)}</span>
          )}
          <span style={{ fontSize: 11, opacity: 0.65 }}>（{group.jobs.length}）</span>
          {group.jobs.some((j) => j.status === 'needs_input') && <span style={{ color: '#d29922', fontSize: 11 }}>{copy.statusNeedsInput}</span>}
          <span style={{ flex: 1 }} />
          {badge && (
            <span title={badge.title}
              onClick={(e: any) => e.stopPropagation()}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11.5, padding: '1px 8px', borderRadius: 99, border: '1px solid rgba(210,153,34,0.5)', color: '#d29922', whiteSpace: 'nowrap', cursor: 'default' }}>
              {badge.text}
            </span>
          )}
        </div>
      </td>
    </tr>
    {!collapsed && (<>
      {renderSlice(active)}
      {finished.length > 0 && (
        <tr>
          <td colSpan={7} role="button" tabIndex={0} aria-expanded={!finishedCollapsed}
            title={finishedCollapsed ? copy.expand : copy.collapse}
            onClick={toggleFinished}
            onKeyDown={(e: any) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleFinished(); } }}
            style={{ ...S.tight, fontSize: 11.5, opacity: 0.75, cursor: 'pointer', padding: '7px 10px 7px 0', userSelect: 'none' as const }}>
            <span aria-hidden="true" style={{ fontSize: 11, width: 12, display: 'inline-block', textAlign: 'center' as const }}>{finishedCollapsed ? '▸' : '▾'}</span>
            {copy.finishedJobs}（{finished.length}）
          </td>
        </tr>
      )}
      {finished.length > 0 && !finishedCollapsed && renderSlice(finished)}
    </>)}
  </>);
}

export function apply(ctx: any): void {
  let runningCount = 0;
  ctx.slots.inject('settings.section', () => {
    let dispose = register();
    function register() {
      return ctx.slots.register(
        {
          name: 'settings.section',
          id: 'dsh-crew',
          order: 65,
          label: () => {
            const base = COPY[ctx.locale.getLocale().active === 'zh' ? 'zh' : 'en'].label;
            if (runningCount <= 0) return base;
            // String-only slot labels: filled circled digits are the closest
            // thing to a badge the contract allows.
            const CIRCLED = ['❶', '❷', '❸', '❹', '❺', '❻', '❼', '❽', '❾', '❿'];
            return `${base} ${CIRCLED[runningCount - 1] ?? `(${runningCount})`}`;
          },
        },
        () => <WorkersPanel ctx={ctx} />,
      );
    }
    const poll = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const r = await (await fetch(`${API}/jobs`, { cache: 'no-store' })).json();
        // WPC10: jobs whose writer process is already gone are orphans, not
        // live work — do not let them inflate the badge.
        const n = r.ok ? (r.jobs ?? []).filter((j: any) => j.status === 'running' && j.originWriterAlive !== false).length : 0;
        if (n !== runningCount) {
          runningCount = n;
          dispose(); dispose = register(); // slots/changed → nav re-renders the label
        }
      } catch { /* hub restarting */ }
    };
    void poll();
    const timer = setInterval(() => { void poll(); }, 10_000);
    return () => { clearInterval(timer); dispose(); };
  });
}
