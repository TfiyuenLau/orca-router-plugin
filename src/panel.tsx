// No build step: Orca strips the types and compiles the JSX when the panel loads.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Checkbox,
  Collapsible,
  EmptyState,
  files,
  Heading,
  IconButton,
  KeyValue,
  plugin,
  Progress,
  RadioGroup,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  Skeleton,
  Stack,
  Tab,
  Tabs,
  Text,
  type KeyValueItem,
  type PanelContext,
  type Tone
} from 'orca'
import './protocol.ts'
import type {
  AbstractTier,
  ActiveWorkerSummary,
  DashboardSnapshot,
  DiscoveredModel,
  PoolHealthStatus,
  QuotaPoolSnapshot,
  RoutingLogEntry,
  RoutingLogSource,
  RoutingLogStatus,
  RoutingProfile,
  RoutingStats,
  SessionCacheUsage,
  SlotOverride,
  StatsPeriod
} from './types.ts'

type PanelTab = 'logs' | 'workers' | 'controls' | 'stats'

const AUTO_MODEL_VALUE = '__auto__'
const LOGS_PAGE_SIZE = 30
const WORKERS_PAGE_SIZE = 30
const CACHE_PERCENT = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 })

const TIER_META: ReadonlyArray<{
  tier: AbstractTier
  title: string
  shortLabel: string
  description: string
}> = [
  {
    tier: 'frontier',
    title: '旗舰攻坚',
    shortLabel: '旗舰',
    description: '高复杂度架构设计、跨模块疑难排查与关键审查'
  },
  {
    tier: 'workhorse',
    title: '日常主力',
    shortLabel: '主力',
    description: '常规功能实现、单元测试、重构与代码审阅'
  },
  {
    tier: 'fast',
    title: '轻量探索',
    shortLabel: '轻量',
    description: '只读代码检索、文档整理与快速状态核查'
  }
]

const PROFILE_OPTIONS = [
  {
    value: 'balanced',
    label: '均衡模式',
    description: '综合 5 小时与周窗口剩余额度自动负载均衡'
  },
  {
    value: 'quality',
    label: '质量优先',
    description: '优先选择旗舰能力池与更深思考强度'
  },
  {
    value: 'saver',
    label: '省额优先',
    description: '优先避开偏紧额度池，保留高阶容量'
  }
] as const

const SOURCE_FILTER_OPTIONS = [
  { value: 'all', label: '全部来源' },
  { value: 'quota-router', label: '编排路由' },
  { value: 'manual', label: '手动启动' }
] as const

const STATUS_FILTER_OPTIONS = [
  { value: 'all', label: '全部状态' },
  { value: 'working', label: '运行中' },
  { value: 'dispatched', label: '已派发' },
  { value: 'waiting', label: '等待中' },
  { value: 'blocked', label: '阻塞' },
  { value: 'done', label: '已完成' },
  { value: 'failed', label: '失败' },
  { value: 'stopped', label: '已停止' }
] as const

const STATS_PERIOD_OPTIONS = [
  { value: 'day', label: '近 24 小时' },
  { value: 'week', label: '近 7 天' },
  { value: 'all', label: '全部' }
] as const

const snapshotAtom = atom<DashboardSnapshot | null>(null)
const loadingAtom = atom<boolean>(true)
const refreshingAtom = atom<boolean>(false)
const actionErrorAtom = atom<string | null>(null)
const noticeAtom = atom<string | null>(null)
const logsPageAtom = atom<number>(1)
const workersPageAtom = atom<number>(1)

const activeTabAtom = atom<PanelTab>('activeTab', 'logs', { persist: 'plugin' })
const sourceFilterAtom = atom<'all' | RoutingLogSource>('sourceFilter', 'all', { persist: 'plugin' })
const poolFilterAtom = atom<string>('poolFilter', 'all', { persist: 'plugin' })
const statusFilterAtom = atom<'all' | RoutingLogStatus>('statusFilter', 'all', {
  persist: 'plugin'
})
const statsPeriodAtom = atom<StatsPeriod>('statsPeriod', 'week', { persist: 'plugin' })

function formatError(err: unknown): string {
  if (err instanceof Error && err.message) return err.message
  if (typeof err === 'string' && err) return err
  return '请求失败，请稍后重试'
}

function formatPct(pct: number | null): string {
  if (pct === null || Number.isNaN(pct)) return '未知'
  return `${Math.round(pct)}%`
}

function formatDuration(ms: number | null): string {
  if (ms === null || ms < 0) return '—'
  const totalSec = Math.round(ms / 1000)
  if (totalSec < 60) return `${totalSec}s`
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  if (min < 60) return sec > 0 ? `${min}m ${sec}s` : `${min}m`
  const hr = Math.floor(min / 60)
  const remMin = min % 60
  return remMin > 0 ? `${hr}h ${remMin}m` : `${hr}h`
}

function profileTone(profile: RoutingProfile): Tone {
  if (profile === 'quality') return 'accent'
  if (profile === 'saver') return 'success'
  return 'neutral'
}

function poolStatusTone(status: PoolHealthStatus): Tone {
  if (status === 'healthy') return 'success'
  if (status === 'tight') return 'warning'
  if (status === 'critical' || status === 'cooldown') return 'danger'
  return 'neutral'
}

function poolStatusLabel(status: PoolHealthStatus): string {
  switch (status) {
    case 'healthy':
      return '健康'
    case 'tight':
      return '偏紧'
    case 'critical':
      return '临界'
    case 'cooldown':
      return '冷却中'
    case 'unknown':
      return '未知'
  }
}

function logStatusTone(status: RoutingLogStatus): Tone {
  switch (status) {
    case 'working':
      return 'accent'
    case 'dispatched':
      return 'neutral'
    case 'waiting':
    case 'blocked':
      return 'warning'
    case 'done':
      return 'success'
    case 'failed':
    case 'stopped':
      return 'danger'
  }
}

function logStatusLabel(status: RoutingLogStatus): string {
  switch (status) {
    case 'dispatched':
      return '已派发'
    case 'working':
      return '运行中'
    case 'waiting':
      return '等待中'
    case 'blocked':
      return '阻塞'
    case 'done':
      return '已完成'
    case 'failed':
      return '失败'
    case 'stopped':
      return '已停止'
  }
}

function profileLabel(profile: RoutingProfile): string {
  switch (profile) {
    case 'balanced':
      return '均衡'
    case 'quality':
      return '质量'
    case 'saver':
      return '省额'
  }
}

function sourceLabel(source: RoutingLogSource): string {
  return source === 'quota-router' ? '编排路由' : '手动启动'
}

function tierLabel(tier: AbstractTier | null | string): string {
  switch (tier) {
    case 'frontier':
      return '旗舰'
    case 'workhorse':
      return '主力'
    case 'fast':
      return '轻量'
    default:
      return '未分级'
  }
}

function effortLabel(effort: string | null): string {
  if (!effort) return '思考：默认'
  switch (effort.toLowerCase()) {
    case 'none':
    case 'off':
      return '思考：关闭'
    case 'minimal':
      return '思考：极低'
    case 'low':
      return '思考：低'
    case 'medium':
    case 'med':
      return '思考：中'
    case 'high':
      return '思考：高'
    case 'xhigh':
    case 'extra':
      return '思考：极高'
    case 'max':
      return '思考：最高'
    case 'ultra':
      return '思考：极限'
    default:
      return `思考：${effort}`
  }
}

function poolDisplayLabel(poolId: string): string {
  if (poolId === 'codex:default') return 'Codex 额度池'
  if (poolId === 'antigravity:gemini') return 'AGY Gemini 池'
  if (poolId === 'antigravity:claude-gpt') return 'AGY Claude/GPT 池'
  return poolId
}

function telemetrySourceLabel(source: string): string {
  switch (source) {
    case 'agy-cli':
      return 'AGY 实时额度'
    case 'codex-sessions':
    case 'codex-app-server':
      return 'Codex 实时限额'
    case 'discovered':
    case 'fallback':
      return '自动发现'
    default:
      return source
  }
}

function tierTone(tier: AbstractTier | null): Tone {
  if (tier === 'frontier') return 'accent'
  if (tier === 'workhorse') return 'success'
  return 'neutral'
}

function recordToKeyValueItems(
  record: Record<string, number>,
  formatKey?: (key: string) => string
): KeyValueItem[] {
  const entries = Object.entries(record)
  if (entries.length === 0) {
    return [{ label: '暂无记录', value: '—' }]
  }
  return entries
    .sort((a, b) => b[1] - a[1])
    .map(([key, count]) => ({ label: formatKey ? formatKey(key) : key, value: count }))
}

function getStatsForPeriod(snapshot: DashboardSnapshot, period: StatsPeriod): RoutingStats {
  if (period === 'day') return snapshot.statsDay
  if (period === 'all') return snapshot.statsAll
  return snapshot.statsWeek
}

async function fetchState(signal?: AbortSignal): Promise<void> {
  try {
    const next = await plugin.request(
      'router.getState',
      undefined,
      signal ? { signal } : undefined
    )
    if (signal?.aborted) return
    set(snapshotAtom, next)
    set(actionErrorAtom, null)
  } catch (err) {
    if (signal?.aborted) return
    set(actionErrorAtom, formatError(err))
  } finally {
    if (!signal?.aborted) {
      set(loadingAtom, false)
    }
  }
}

async function handleRefresh(): Promise<void> {
  set(refreshingAtom, true)
  set(actionErrorAtom, null)
  try {
    const next = await plugin.request('router.refresh', {
      probeModels: true,
      probeQuotas: true
    })
    set(snapshotAtom, next)
    set(noticeAtom, '已刷新模型与额度池状态')
  } catch (err) {
    set(actionErrorAtom, formatError(err))
  } finally {
    set(refreshingAtom, false)
  }
}

async function handleClearCooldown(poolId: string): Promise<void> {
  set(actionErrorAtom, null)
  try {
    const next = await plugin.request('router.clearCooldown', { poolId })
    set(snapshotAtom, next)
    set(noticeAtom, `已解除 ${poolId} 冷却状态`)
  } catch (err) {
    set(actionErrorAtom, formatError(err))
  }
}

async function handleClearLogs(): Promise<void> {
  set(actionErrorAtom, null)
  try {
    const source = read(sourceFilterAtom)
    const next = await plugin.request('router.clearLogs', { source })
    set(logsPageAtom, 1)
    set(snapshotAtom, next)
    set(noticeAtom, '已清空路由日志')
  } catch (err) {
    set(actionErrorAtom, formatError(err))
  }
}

async function handleFocusWorker(
  terminalId: string | null,
  workspaceId: string | null
): Promise<void> {
  set(actionErrorAtom, null)
  try {
    const res = await plugin.request('router.focusWorker', { terminalId, workspaceId })
    if (!res.focused) {
      set(actionErrorAtom, res.message ?? '未能定位到目标终端或工作区')
    } else if (res.message) {
      set(noticeAtom, res.message)
    }
  } catch (err) {
    set(actionErrorAtom, formatError(err))
  }
}

async function handleWorkerAction(
  dispatchId: string,
  action: 'keep-open' | 'stop'
): Promise<void> {
  set(actionErrorAtom, null)
  try {
    const res = await plugin.request('router.workerAction', { dispatchId, action })
    if (!res.ok) {
      set(actionErrorAtom, res.message)
      return
    }
    set(noticeAtom, res.message)
    await fetchState()
  } catch (err) {
    set(actionErrorAtom, formatError(err))
  }
}

async function handleSetProfile(profile: RoutingProfile): Promise<void> {
  set(actionErrorAtom, null)
  try {
    const next = await plugin.request('router.setProfile', { profile })
    set(snapshotAtom, next)
    set(noticeAtom, `路由策略已切换为「${profileLabel(profile)}模式」`)
  } catch (err) {
    set(actionErrorAtom, formatError(err))
  }
}

async function handleSetPreferredModel(tier: AbstractTier, value: string): Promise<void> {
  set(actionErrorAtom, null)
  try {
    const preferredModelKey = value === AUTO_MODEL_VALUE ? null : value
    const next = await plugin.request('router.setOverride', { tier, preferredModelKey })
    set(snapshotAtom, next)
  } catch (err) {
    set(actionErrorAtom, formatError(err))
  }
}

async function handleToggleExcludedModel(tier: AbstractTier, modelKey: string): Promise<void> {
  set(actionErrorAtom, null)
  try {
    const next = await plugin.request('router.setOverride', {
      tier,
      toggleExcludeModelKey: modelKey
    })
    set(snapshotAtom, next)
  } catch (err) {
    set(actionErrorAtom, formatError(err))
  }
}

async function handleClearOverrides(): Promise<void> {
  set(actionErrorAtom, null)
  try {
    const next = await plugin.request('router.clearOverrides', {})
    set(snapshotAtom, next)
    set(noticeAtom, '已重置全部抽象槽位覆写')
  } catch (err) {
    set(actionErrorAtom, formatError(err))
  }
}

async function handleSyncSkill(): Promise<void> {
  set(actionErrorAtom, null)
  try {
    const res = await plugin.request('router.syncSkill')
    if (!res.ok) {
      set(actionErrorAtom, res.message)
      return
    }
    set(noticeAtom, res.message)
    await fetchState()
  } catch (err) {
    set(actionErrorAtom, formatError(err))
  }
}

async function handleExport(format: 'json' | 'markdown'): Promise<void> {
  set(actionErrorAtom, null)
  try {
    const period = read(statsPeriodAtom)
    const exported = await plugin.request('router.exportLogs', { format, period })
    const saved = await files.saveAs({
      suggestedName: exported.filename,
      mimeType: exported.mimeType,
      data: exported.content
    })
    if (saved.status === 'saved') {
      set(noticeAtom, `已导出 ${exported.filename}`)
    }
  } catch (err) {
    set(actionErrorAtom, formatError(err))
  }
}

function QuotaPoolCard({ pool }: { pool: QuotaPoolSnapshot }) {
  const borderTone =
    pool.status === 'cooldown' || pool.status === 'critical'
      ? 'danger'
      : pool.status === 'tight'
        ? 'warning'
        : true

  return (
    <Box border={borderTone} padding="xs" radius="sm" gap="xs">
      <Row justify="between" align="center" gap="xs" wrap>
        <Row gap="xs" align="center">
          <Text size="xs" weight="semibold">
            {pool.label}
          </Text>
          <Text size="xs" muted>
            {telemetrySourceLabel(pool.source)}
          </Text>
        </Row>
        <Row gap="xs" align="center">
          <Badge tone={poolStatusTone(pool.status)}>{poolStatusLabel(pool.status)}</Badge>
          {pool.status === 'cooldown' ? (
            <Button
              size="xs"
              variant="outline"
              tone="danger"
              onPress={() => void handleClearCooldown(pool.poolId)}
            >
              解除冷却
            </Button>
          ) : null}
        </Row>
      </Row>

      <Row align="center" gap="xs">
        <Text size="xs" muted>
          5h 窗口
        </Text>
        <Box grow>
          <Progress
            label={`${pool.label} 5h 额度`}
            labelHidden
            value={pool.fiveHour.remainingPct ?? 0}
          />
        </Box>
        <Text size="xs" weight="medium">
          {formatPct(pool.fiveHour.remainingPct)}
        </Text>
      </Row>

      <Row align="center" gap="xs">
        <Text size="xs" muted>
          周窗口
        </Text>
        <Box grow>
          <Progress
            label={`${pool.label} 周窗口额度`}
            labelHidden
            value={pool.weekly.remainingPct ?? 0}
          />
        </Box>
        <Text size="xs" weight="medium">
          {formatPct(pool.weekly.remainingPct)}
        </Text>
      </Row>

      {pool.note ? (
        <Text size="xs" muted>
          {pool.note}
        </Text>
      ) : null}
    </Box>
  )
}

function CacheHitRate({ usage }: { usage?: SessionCacheUsage }) {
  let label = '暂无数据'
  if (usage && usage.inputTokens > 0) {
    const rate = usage.cachedInputTokens / usage.inputTokens
    label = rate > 0 && rate < 0.001 ? '<0.1%' : rate > 0.999 && rate < 1 ? '>99.9%' : CACHE_PERCENT.format(rate)
  }
  return <Text size="xs" muted>{`缓存命中率 ${label}`}</Text>
}

function LogItemCard({ entry, cacheUsage }: { entry: RoutingLogEntry; cacheUsage?: SessionCacheUsage }) {
  const canFocus = Boolean(entry.terminalId || entry.workspaceId)
  return (
    <Box border padding="sm" radius="sm" gap="xs">
      <Row justify="between" align="center" gap="xs" wrap>
        <Text size="sm" weight="semibold">
          {entry.taskTitle || '未命名任务'}
        </Text>
        <Row gap="xs" align="center">
          <Badge tone={entry.source === 'quota-router' ? 'accent' : 'neutral'}>
            {sourceLabel(entry.source)}
          </Badge>
          <Badge tone={logStatusTone(entry.status)}>{logStatusLabel(entry.status)}</Badge>
        </Row>
      </Row>

      <Row gap="xs" align="center" wrap>
        <Text size="xs" weight="semibold">
          {entry.modelLabel || entry.model || '默认模型'}
        </Text>
        <Badge tone="neutral">{effortLabel(entry.resolvedEffort)}</Badge>
        <Badge tone={tierTone(entry.tier)}>{tierLabel(entry.tier)}</Badge>
        <Text size="xs" muted>
          {poolDisplayLabel(entry.poolId)}
        </Text>
        <CacheHitRate usage={cacheUsage} />
      </Row>

      {entry.routingReason ? (
        <Text size="xs" muted>
          {entry.routingReason}
        </Text>
      ) : null}

      {entry.outcomeNote ? (
        <Text size="xs" tone={entry.status === 'failed' ? 'danger' : 'neutral'}>
          {entry.outcomeNote}
        </Text>
      ) : null}

      <Row justify="between" align="center" gap="xs" wrap>
        <Row gap="xs" align="center" wrap>
          {entry.runId ? (
            <Text size="xs" muted>
              {`run:${entry.runId}`}
            </Text>
          ) : null}
          {entry.taskId ? (
            <Text size="xs" muted>
              {`task:${entry.taskId}`}
            </Text>
          ) : null}
          {entry.dispatchId ? (
            <Text size="xs" muted>
              {`dispatch:${entry.dispatchId}`}
            </Text>
          ) : null}
          <RelativeTime at={entry.createdAt} format="short" muted />
          {entry.durationMs !== null ? (
            <Text size="xs" muted>
              {`耗时 ${formatDuration(entry.durationMs)}`}
            </Text>
          ) : null}
        </Row>
        {canFocus ? (
          <Button
            size="xs"
            variant="outline"
            icon="terminal"
            onPress={() => void handleFocusWorker(entry.terminalId, entry.workspaceId)}
          >
            聚焦
          </Button>
        ) : null}
      </Row>
    </Box>
  )
}

function WorkerItemCard({ worker }: { worker: ActiveWorkerSummary }) {
  const canFocus = Boolean(worker.terminalId || worker.workspaceId)
  const canKeepOpen = Boolean(worker.dispatchId && !worker.keepOpen)
  const canStop = Boolean(
    worker.dispatchId &&
      (worker.state === 'working' ||
        worker.state === 'dispatched' ||
        worker.state === 'waiting' ||
        worker.state === 'blocked')
  )

  return (
    <Box border padding="sm" radius="sm" gap="xs">
      <Row justify="between" align="center" gap="xs" wrap>
        <Text size="sm" weight="semibold">
          {worker.title}
        </Text>
        <Row gap="xs" align="center">
          {worker.keepOpen ? <Badge tone="accent">保持打开</Badge> : null}
          <Badge tone={logStatusTone(worker.state)}>{logStatusLabel(worker.state)}</Badge>
        </Row>
      </Row>

      <Row gap="xs" align="center" wrap>
        <Text size="xs" weight="semibold">
          {worker.modelLabel || worker.model || '默认模型'}
        </Text>
        <Badge tone="neutral">{effortLabel(worker.effort)}</Badge>
        <Badge tone={tierTone(worker.tier)}>{tierLabel(worker.tier)}</Badge>
        <Text size="xs" muted>
          {poolDisplayLabel(worker.poolId)}
        </Text>
        <CacheHitRate usage={worker.cacheUsage} />
        <RelativeTime at={worker.startedAt} format="duration" muted />
      </Row>

      {canFocus || canKeepOpen || canStop ? (
        <Row gap="xs" align="center" wrap>
          {canFocus ? (
            <Button
              size="xs"
              variant="outline"
              icon="terminal"
              onPress={() => void handleFocusWorker(worker.terminalId, worker.workspaceId)}
            >
              聚焦
            </Button>
          ) : null}
          {canKeepOpen ? (
            <Button
              size="xs"
              variant="outline"
              icon="flag"
              onPress={() => void handleWorkerAction(worker.dispatchId!, 'keep-open')}
            >
              保持打开
            </Button>
          ) : null}
          {canStop ? (
            <Button
              size="xs"
              variant="outline"
              tone="danger"
              icon="stop"
              onPress={() => void handleWorkerAction(worker.dispatchId!, 'stop')}
            >
              终止
            </Button>
          ) : null}
        </Row>
      ) : null}
    </Box>
  )
}

function TierOverrideCard({
  tier,
  title,
  description,
  override,
  eligibleModels
}: {
  tier: AbstractTier
  title: string
  description: string
  override: SlotOverride
  eligibleModels: readonly DiscoveredModel[]
}) {
  const options: Array<{ value: string; label: string }> = [
    { value: AUTO_MODEL_VALUE, label: '自动（LLM 实时择优）' },
    ...eligibleModels.map((m) => ({
      value: m.key,
      label: `${m.label} (${m.agent})`
    }))
  ]

  const isOfflinePreferred = Boolean(
    override.preferredModelKey &&
      !eligibleModels.some((m) => m.key === override.preferredModelKey)
  )

  if (isOfflinePreferred && override.preferredModelKey) {
    options.push({
      value: override.preferredModelKey,
      label: `${override.preferredModelKey}（已不在实时列表）`
    })
  }

  const selectValue = override.preferredModelKey ?? AUTO_MODEL_VALUE

  return (
    <Card title={title} description={description}>
      <Stack gap="sm">
        <Select
          label={`${title}首选模型`}
          value={selectValue}
          options={options}
          onChange={(val) => void handleSetPreferredModel(tier, val)}
        />
        {isOfflinePreferred ? (
          <Text size="xs" tone="warning">
            该首选模型已不在当前实时目录中，路由时将自动回退至最新可用模型。
          </Text>
        ) : null}
        <Collapsible title={`${title} · 排除模型名单`}>
          {eligibleModels.length === 0 ? (
            <Text size="xs" muted>
              暂无可用工作模型，请点击顶部刷新按钮重新探测。
            </Text>
          ) : (
            <Stack gap="xs">
              {eligibleModels.map((m) => (
                <Checkbox
                  key={m.key}
                  label={`${m.label} (${m.agent})`}
                  description={poolDisplayLabel(m.poolId)}
                  checked={override.excludedModelKeys.includes(m.key)}
                  onChange={() => void handleToggleExcludedModel(tier, m.key)}
                />
              ))}
            </Stack>
          )}
        </Collapsible>
      </Stack>
    </Card>
  )
}

function LogsTab({ snapshot }: { snapshot: DashboardSnapshot }) {
  const sourceFilter = read(sourceFilterAtom)
  const rawPoolFilter = read(poolFilterAtom)
  const statusFilter = read(statusFilterAtom)

  const poolIds = new Set<string>()
  for (const p of snapshot.state.pools) poolIds.add(p.poolId)
  for (const l of snapshot.state.logs) {
    if (l.poolId) poolIds.add(l.poolId)
  }

  const poolOptions = [
    { value: 'all', label: '全部额度池' },
    ...Array.from(poolIds)
      .sort()
      .map((poolId) => ({ value: poolId, label: poolDisplayLabel(poolId) }))
  ]

  const poolFilter = poolOptions.some((o) => o.value === rawPoolFilter) ? rawPoolFilter : 'all'

  const filteredLogs = [...snapshot.state.logs]
    .filter((entry) => {
      if (sourceFilter !== 'all' && entry.source !== sourceFilter) return false
      if (poolFilter !== 'all' && entry.poolId !== poolFilter) return false
      if (statusFilter !== 'all' && entry.status !== statusFilter) return false
      return true
    })
    .sort((a, b) => b.createdAt - a.createdAt)

  const totalPages = Math.max(1, Math.ceil(filteredLogs.length / LOGS_PAGE_SIZE))
  const currentPage = Math.min(Math.max(1, read(logsPageAtom)), totalPages)
  const pageStart = (currentPage - 1) * LOGS_PAGE_SIZE
  const visibleLogs = filteredLogs.slice(pageStart, pageStart + LOGS_PAGE_SIZE)

  return (
    <Stack gap="sm">
      <Row wrap gap="xs" align="center">
        <Select
          label="来源"
          labelHidden
          value={sourceFilter}
          options={SOURCE_FILTER_OPTIONS}
          onChange={(v) => {
            set(sourceFilterAtom, v as 'all' | RoutingLogSource)
            set(logsPageAtom, 1)
          }}
        />
        <Select
          label="额度池"
          labelHidden
          value={poolFilter}
          options={poolOptions}
          onChange={(v) => {
            set(poolFilterAtom, v)
            set(logsPageAtom, 1)
          }}
        />
        <Select
          label="状态"
          labelHidden
          value={statusFilter}
          options={STATUS_FILTER_OPTIONS}
          onChange={(v) => {
            set(statusFilterAtom, v as 'all' | RoutingLogStatus)
            set(logsPageAtom, 1)
          }}
        />
        <Button
          variant="ghost"
          size="xs"
          icon="delete"
          disabled={snapshot.state.logs.length === 0}
          onPress={handleClearLogs}
        >
          清空日志
        </Button>
      </Row>

      {totalPages > 1 ? (
        <Row justify="between" align="center" gap="xs" wrap>
          <Text size="xs" muted>
            {`第 ${currentPage} / ${totalPages} 页 · 共 ${filteredLogs.length} 条`}
          </Text>
          <Row gap="xs" align="center">
            <Button
              size="xs"
              variant="outline"
              disabled={currentPage <= 1}
              onPress={() => set(logsPageAtom, Math.max(1, currentPage - 1))}
            >
              上一页
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={currentPage >= totalPages}
              onPress={() => set(logsPageAtom, Math.min(totalPages, currentPage + 1))}
            >
              下一页
            </Button>
          </Row>
        </Row>
      ) : null}

      {filteredLogs.length === 0 ? (
        <EmptyState
          icon="layers"
          title="暂无路由日志"
          description="通过 /quota-router 派发子话题或手动启动 Agent 后将在此记录模型与思考强度"
        />
      ) : (
        <Stack gap="xs">
          {visibleLogs.map((entry) => (
            <LogItemCard key={entry.id} entry={entry} cacheUsage={snapshot.cacheUsageByLogId?.[entry.id]} />
          ))}
        </Stack>
      )}
    </Stack>
  )
}

function WorkersTab({ snapshot }: { snapshot: DashboardSnapshot }) {
  if (snapshot.workers.length === 0) {
    return (
      <EmptyState
        icon="bot"
        title="暂无活跃子话题"
        description="通过 /quota-router 派发或手动启动的子话题将实时显示在此"
      />
    )
  }

  const totalPages = Math.max(1, Math.ceil(snapshot.workers.length / WORKERS_PAGE_SIZE))
  const currentPage = Math.min(Math.max(1, read(workersPageAtom)), totalPages)
  const pageStart = (currentPage - 1) * WORKERS_PAGE_SIZE
  const visibleWorkers = snapshot.workers.slice(pageStart, pageStart + WORKERS_PAGE_SIZE)

  return (
    <Stack gap="xs">
      {totalPages > 1 ? (
        <Row justify="between" align="center" gap="xs" wrap>
          <Text size="xs" muted>
            {`第 ${currentPage} / ${totalPages} 页 · 共 ${snapshot.workers.length} 个`}
          </Text>
          <Row gap="xs" align="center">
            <Button
              size="xs"
              variant="outline"
              disabled={currentPage <= 1}
              onPress={() => set(workersPageAtom, Math.max(1, currentPage - 1))}
            >
              上一页
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={currentPage >= totalPages}
              onPress={() => set(workersPageAtom, Math.min(totalPages, currentPage + 1))}
            >
              下一页
            </Button>
          </Row>
        </Row>
      ) : null}
      {visibleWorkers.map((w) => (
        <WorkerItemCard key={w.key} worker={w} />
      ))}
    </Stack>
  )
}

function ControlsTab({ snapshot }: { snapshot: DashboardSnapshot }) {
  const eligibleModels = snapshot.state.models.filter((m) => m.isWorkerEligible)

  return (
    <Stack gap="sm">
      <Card title="路由策略" description="设置全局额度调度与思考强度偏置">
        <RadioGroup
          label="路由策略档位"
          value={snapshot.state.profile}
          options={PROFILE_OPTIONS}
          onChange={(v) => void handleSetProfile(v as RoutingProfile)}
        />
      </Card>

      {TIER_META.map((meta) => (
        <TierOverrideCard
          key={meta.tier}
          tier={meta.tier}
          title={meta.title}
          description={meta.description}
          override={snapshot.state.overrides[meta.tier]}
          eligibleModels={eligibleModels}
        />
      ))}

      <Card title="槽位维护与技能同步" description="管理手动覆写并保持编排 Skill 最新">
        <Stack gap="sm">
          <Row gap="xs" wrap>
            <Button variant="outline" icon="refresh" onPress={handleClearOverrides}>
              重置所有槽位覆写
            </Button>
            <Button variant="solid" tone="accent" icon="upload" onPress={handleSyncSkill}>
              同步 /quota-router 技能
            </Button>
          </Row>
          <Row gap="xs" align="center" wrap>
            <Badge tone={snapshot.skillInstalled ? 'success' : 'warning'}>
              {snapshot.skillInstalled ? 'Skill 已安装' : 'Skill 未安装'}
            </Badge>
            <Text size="xs" muted>
              {snapshot.skillPath}
            </Text>
          </Row>
        </Stack>
      </Card>
    </Stack>
  )
}

function StatsTab({ snapshot }: { snapshot: DashboardSnapshot }) {
  const period = read(statsPeriodAtom)
  const stats = getStatsForPeriod(snapshot, period)

  const overviewItems: KeyValueItem[] = [
    { label: '总派发次数', value: stats.totalDispatches },
    { label: '/quota-router 编排次数', value: stats.orchestratedCount, tone: 'accent' },
    { label: '手动捕获次数', value: stats.manualCount },
    { label: '平均耗时', value: formatDuration(stats.avgDurationMs) }
  ]

  return (
    <Stack gap="sm">
      <Select
        label="统计周期"
        value={period}
        options={STATS_PERIOD_OPTIONS}
        onChange={(v) => set(statsPeriodAtom, v as StatsPeriod)}
      />

      <Card title="派发概览">
        <KeyValue label="派发概览" items={overviewItems} />
      </Card>

      <Card title="按额度池分布">
        <KeyValue
          label="按额度池分布"
          items={recordToKeyValueItems(stats.byPool, poolDisplayLabel)}
        />
      </Card>

      <Card title="按抽象档位分布">
        <KeyValue
          label="按抽象档位分布"
          items={recordToKeyValueItems(stats.byTier, tierLabel)}
        />
      </Card>

      <Row gap="xs" wrap>
        <Button variant="outline" icon="download" onPress={() => void handleExport('json')}>
          导出 JSON
        </Button>
        <Button variant="outline" icon="download" onPress={() => void handleExport('markdown')}>
          导出 Markdown
        </Button>
      </Row>
    </Stack>
  )
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('router.stateChanged', (snapshot) => {
      set(snapshotAtom, snapshot)
      set(loadingAtom, false)
    })
  )
  void fetchState(ctx.signal)
}

export default function Panel() {
  const snapshot = read(snapshotAtom)
  const loading = read(loadingAtom)
  const refreshing = read(refreshingAtom)
  const actionError = read(actionErrorAtom)
  const notice = read(noticeAtom)
  const activeTab = read(activeTabAtom)

  const errorMessage = actionError || snapshot?.lastError || null
  const eligibleModelCount = snapshot
    ? snapshot.state.models.filter((m) => m.isWorkerEligible).length
    : 0

  return (
    <Stack gap="md">
      <Stack gap="xs">
        <Row justify="between" align="center" gap="xs" wrap>
          <Row gap="xs" align="center">
            <Heading level={2}>Quota Router</Heading>
            {snapshot ? (
              <Badge tone={profileTone(snapshot.state.profile)}>
                {profileLabel(snapshot.state.profile)}
              </Badge>
            ) : null}
          </Row>
          <Row gap="xs" align="center">
            {snapshot && !snapshot.skillInstalled ? (
              <Button size="xs" variant="outline" icon="upload" onPress={handleSyncSkill}>
                同步技能
              </Button>
            ) : null}
            <IconButton
              icon="refresh"
              label="刷新"
              tooltip="立即重新探测最新模型列表与额度池"
              disabled={refreshing}
              onPress={handleRefresh}
            />
          </Row>
        </Row>
        {snapshot ? (
          <Row justify="between" align="center" gap="xs" wrap>
            <Text size="xs" muted>
              {`实时模型目录：${eligibleModelCount} 个可用（自动随上游新模型更新）`}
            </Text>
            {snapshot.state.lastProbeAt ? (
              <Text size="xs" muted>
                更新于 <RelativeTime at={snapshot.state.lastProbeAt} format="short" muted />
              </Text>
            ) : null}
          </Row>
        ) : null}
      </Stack>

      {errorMessage ? (
        <Callout tone="danger" title="状态异常" icon="error">
          <Text size="xs">{errorMessage}</Text>
        </Callout>
      ) : null}

      {notice ? (
        <Callout tone="success" title="操作提示" icon="check">
          <Row justify="between" align="center" gap="xs">
            <Text size="xs">{notice}</Text>
            <Button size="xs" variant="ghost" onPress={() => set(noticeAtom, null)}>
              关闭
            </Button>
          </Row>
        </Callout>
      ) : null}

      {loading && !snapshot ? (
        <Stack gap="sm">
          <Skeleton shape="block" label="正在加载路由面板状态" />
          <Skeleton shape="text" lines={3} label="正在加载路由日志" />
        </Stack>
      ) : !snapshot ? (
        <EmptyState
          icon="warning"
          title="无法连接路由 Worker"
          description="请点击右上角刷新按钮重试连接"
        />
      ) : (
        <Stack gap="md">
          {snapshot.state.pools.length === 0 ? (
            <Text size="xs" muted>
              暂无额度池遥测数据，点击刷新按钮即可探测模型与窗口容量。
            </Text>
          ) : (
            <Stack gap="xs">
              {snapshot.state.pools.map((pool) => (
                <QuotaPoolCard key={pool.poolId} pool={pool} />
              ))}
            </Stack>
          )}

          <Tabs
            label="功能视图"
            value={activeTab}
            onChange={(v) => set(activeTabAtom, v as PanelTab)}
          >
            <Tab value="logs" label="路由日志" icon="file-text">
              {activeTab === 'logs' ? <LogsTab snapshot={snapshot} /> : null}
            </Tab>
            <Tab value="workers" label="活跃子话题" icon="bot">
              {activeTab === 'workers' ? <WorkersTab snapshot={snapshot} /> : null}
            </Tab>
            <Tab value="controls" label="策略与槽位" icon="settings">
              {activeTab === 'controls' ? <ControlsTab snapshot={snapshot} /> : null}
            </Tab>
            <Tab value="stats" label="统计与导出" icon="bar-chart-3">
              {activeTab === 'stats' ? <StatsTab snapshot={snapshot} /> : null}
            </Tab>
          </Tabs>
        </Stack>
      )}
    </Stack>
  )
}
