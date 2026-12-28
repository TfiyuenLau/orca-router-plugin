// Plugin background worker for quota-router.
// Bridges Orca's native UI panel, status bar, lifecycle events/hooks, shared state.json,
// live model/quota probes, and Orca orchestration worker control.
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import type { OrcaWorkerApi } from 'orca/worker'
import { inferPoolId, probeInstalledModels, resolveOrcaCli } from './core/model-catalog.ts'
import { computeDualWindowHealth, probeAllQuotas } from './core/quota-probe.ts'
import { applySlotOverride, clearSlotOverrides } from './core/router-engine.ts'
import { collectSessionCacheUsage } from './core/session-cache.mjs'
import {
  clearLogs,
  computeStats,
  exportLogsAsJson,
  exportLogsAsMarkdown,
  getStateFilePath,
  readState,
  recordLogEntry,
  updateLogEntry,
  writeState
} from './core/state-store.ts'
import { collectWslSessionCacheUsage } from './core/wsl-session-cache.ts'
import './protocol.ts'
import { getInstalledSkillPath, isSkillInstalled, syncSkillToUser } from './skill-sync.ts'
import {
  DEFAULT_THRESHOLDS,
  type ActiveWorkerSummary,
  type DashboardSnapshot,
  type RouterState,
  type RouterThresholds,
  type RoutingLogStatus,
  type RoutingProfile,
  type SessionCacheUsage,
  type StatsPeriod
} from './types.ts'

const STATUS_BAR_ID = 'quota-router-status'
const ACTIVE_STATUSES = new Set<RoutingLogStatus>(['dispatched', 'working', 'waiting', 'blocked'])
const MODEL_REFRESH_INTERVAL_MS = 10 * 60 * 1000
const STATE_WATCH_INTERVAL_MS = 2500

const PROFILE_LABEL_ZH: Record<RoutingProfile, string> = {
  balanced: '均衡',
  quality: '质量',
  saver: '省额'
}

interface WorkerSettings {
  defaultProfile: RoutingProfile
  criticalQuotaPct: number
  tightQuotaPct: number
  pollIntervalSec: number
  captureManualLaunches: boolean
  autoSyncSkill: boolean
}

let pollTimer: ReturnType<typeof setInterval> | null = null
let stateWatchTimer: ReturnType<typeof setInterval> | null = null
let activeDisposeList: Array<() => void> = []
let lastError: string | null = null
let cachedLiveWorkers: ActiveWorkerSummary[] = []
let cacheUsageByLogId: Record<string, SessionCacheUsage> = {}
let isRefreshing = false
let lastModelProbeAt = 0
let lastObservedStateMtimeMs = 0

function parseSettings(raw: Record<string, unknown>): WorkerSettings {
  const defaultProfile =
    raw.defaultProfile === 'balanced' ||
    raw.defaultProfile === 'quality' ||
    raw.defaultProfile === 'saver'
      ? raw.defaultProfile
      : 'balanced'
  const num = (v: unknown, fallback: number, min: number, max: number): number => {
    const n = typeof v === 'number' ? v : Number(v)
    if (!Number.isFinite(n)) return fallback
    return Math.max(min, Math.min(max, Math.round(n)))
  }
  return {
    defaultProfile,
    criticalQuotaPct: num(raw.criticalQuotaPct, DEFAULT_THRESHOLDS.criticalQuotaPct, 1, 25),
    tightQuotaPct: num(raw.tightQuotaPct, DEFAULT_THRESHOLDS.tightQuotaPct, 10, 60),
    pollIntervalSec: num(raw.pollIntervalSec, 60, 15, 600),
    captureManualLaunches: raw.captureManualLaunches !== false,
    autoSyncSkill: raw.autoSyncSkill !== false
  }
}

async function loadSettings(orca: OrcaWorkerApi): Promise<WorkerSettings> {
  try {
    const raw = await orca.settings.get()
    return parseSettings(raw ?? {})
  } catch {
    return parseSettings({})
  }
}

function thresholdsOf(settings: WorkerSettings): RouterThresholds {
  return {
    criticalQuotaPct: settings.criticalQuotaPct,
    tightQuotaPct: settings.tightQuotaPct
  }
}

function parseLaunchFlags(command: string): { model: string | null; effort: string | null } {
  const modelMatch = /(?:--model|-m)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/i.exec(command)
  const effortMatch = /--effort(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/i.exec(command)
  return {
    model: modelMatch ? (modelMatch[1] || modelMatch[2] || modelMatch[3] || null) : null,
    effort: effortMatch ? (effortMatch[1] || effortMatch[2] || effortMatch[3] || null) : null
  }
}

function refreshPoolStatuses(state: RouterState, thresholds: RouterThresholds, nowMs = Date.now()): RouterState {
  const cooldowns: RouterState['cooldowns'] = {}
  for (const [poolId, entry] of Object.entries(state.cooldowns ?? {})) {
    if (entry && entry.until > nowMs) {
      cooldowns[poolId] = entry
    }
  }
  const pools = state.pools.map((pool) => {
    const cooldownUntil = cooldowns[pool.poolId]?.until ?? null
    const { healthScore, status } = computeDualWindowHealth(
      pool.fiveHour,
      pool.weekly,
      cooldownUntil,
      thresholds,
      nowMs
    )
    return { ...pool, healthScore, status, cooldownUntil }
  })
  return { ...state, cooldowns, pools }
}

function matchesWorkerLog(
  log: RouterState['logs'][number], dispatchId: string | null, terminalId: string | null
): boolean {
  if (dispatchId && log.dispatchId) return log.dispatchId === dispatchId
  return Boolean(terminalId && log.terminalId === terminalId)
}

function buildWorkerSummaries(state: RouterState, liveWorkers: ActiveWorkerSummary[]): ActiveWorkerSummary[] {
  const byKey = new Map<string, ActiveWorkerSummary>()
  for (const lw of liveWorkers) {
    byKey.set(lw.key, lw)
  }

  // Merge active log entries from state.json so UI always sees dispatched workers even before live poll.
  for (const log of state.logs) {
    if (!ACTIVE_STATUSES.has(log.status)) continue
    const existing = liveWorkers.find(
      (w) => matchesWorkerLog(log, w.dispatchId, w.terminalId)
    )
    if (existing) {
      byKey.set(existing.key, {
        ...existing,
        title: existing.title || log.taskTitle || log.modelLabel || log.agent,
        tier: existing.tier ?? log.tier,
        model: existing.model ?? log.model,
        modelLabel: existing.modelLabel ?? log.modelLabel,
        effort: existing.effort ?? log.resolvedEffort,
        source: log.source
      })
    } else {
      const key = log.dispatchId || log.terminalId || log.id
      if (!byKey.has(key)) {
        byKey.set(key, {
          key,
          dispatchId: log.dispatchId,
          taskId: log.taskId,
          runId: log.runId,
          terminalId: log.terminalId,
          paneKey: log.paneKey,
          workspaceId: log.workspaceId,
          title: log.taskTitle || log.modelLabel || log.agent,
          agent: log.agent,
          poolId: log.poolId,
          model: log.model,
          modelLabel: log.modelLabel,
          effort: log.resolvedEffort,
          tier: log.tier,
          state: log.status,
          startedAt: log.createdAt,
          keepOpen: false,
          source: log.source
        })
      }
    }
  }

  return [...byKey.values()].map((worker) => {
    const log = worker.dispatchId
      ? state.logs.find((entry) => entry.dispatchId === worker.dispatchId)
      : state.logs.find((entry) => matchesWorkerLog(entry, worker.dispatchId, worker.terminalId))
    const cacheUsage = cacheUsageByLogId[log?.id ?? worker.key]
    return cacheUsage ? { ...worker, cacheUsage } : worker
  }).sort((a, b) => b.startedAt - a.startedAt)
}

function buildSnapshot(state: RouterState, nowMs = Date.now()): DashboardSnapshot {
  const workers = buildWorkerSummaries(state, cachedLiveWorkers)
  return {
    state,
    cacheUsageByLogId: Object.fromEntries(state.logs.flatMap(({ id }) =>
      cacheUsageByLogId[id] ? [[id, cacheUsageByLogId[id]]] : [])),
    workers,
    statsDay: computeStats(state.logs, 'day', nowMs),
    statsWeek: computeStats(state.logs, 'week', nowMs),
    statsAll: computeStats(state.logs, 'all', nowMs),
    skillInstalled: isSkillInstalled(),
    skillPath: getInstalledSkillPath(),
    lastError
  }
}

async function refreshSessionCache(state: RouterState): Promise<void> {
  const logs = state.logs.filter((log) => log && (log.dispatchId || log.sessionId)).map((log) => ({
    id: log.id, agent: log.agent, dispatchId: log.dispatchId, sessionId: log.sessionId,
    createdAt: log.createdAt, endedAt: log.endedAt
  }))
  const readings = await Promise.allSettled([collectSessionCacheUsage(logs), collectWslSessionCacheUsage(logs)])
  const cache = Object.assign({}, cacheUsageByLogId,
    ...readings.flatMap((reading) => reading.status === 'fulfilled' ? [reading.value] : []))
  cacheUsageByLogId = Object.fromEntries(logs.filter(({ id }) => cache[id]).map(({ id }) => [id, cache[id]!]))
}

function mapWorkerState(rawState: unknown): RoutingLogStatus {
  const s = typeof rawState === 'string' ? rawState.toLowerCase() : ''
  if (s === 'succeeded' || s === 'done' || s === 'completed') return 'done'
  if (s === 'failed' || s === 'error') return 'failed'
  if (s === 'stopped' || s === 'abandoned' || s === 'cancelled') return 'stopped'
  if (s === 'blocked') return 'blocked'
  if (s === 'waiting') return 'waiting'
  if (s === 'ready' || s === 'working' || s === 'in_progress') return 'working'
  return 'dispatched'
}

function isLiveProbeDisabled(): boolean {
  return (
    process.env.QUOTA_ROUTER_DISABLE_LIVE_PROBE === '1' ||
    process.env.ORCA_ROUTER_DISABLE_LIVE_PROBE === '1' ||
    process.env.ORCH_ROUTER_DISABLE_LIVE_PROBE === '1'
  )
}

function runOrcaJson(args: string[], timeoutMs = 10_000): Promise<unknown | null> {
  if (isLiveProbeDisabled()) return Promise.resolve(null)
  return new Promise((resolve) => {
    try {
      execFile(
        resolveOrcaCli(),
        args,
        { timeout: timeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
        (err, stdout) => {
          if (err || !stdout) {
            resolve(null)
            return
          }
          try {
            resolve(JSON.parse(stdout) as unknown)
          } catch {
            resolve(null)
          }
        }
      )
    } catch {
      resolve(null)
    }
  })
}

async function pollLiveWorkers(state: RouterState): Promise<ActiveWorkerSummary[]> {
  if (isLiveProbeDisabled()) return cachedLiveWorkers
  const raw = await runOrcaJson(['orchestration', 'worker-list', '--environment', 'local', '--json'])
  const obj = raw as { ok?: boolean; result?: { workers?: Array<Record<string, unknown>> } } | null
  if (!obj?.ok || !Array.isArray(obj.result?.workers)) return cachedLiveWorkers

  const results: ActiveWorkerSummary[] = []
  for (const w of obj.result.workers) {
    const dispatchId = typeof w.dispatchId === 'string' ? w.dispatchId : null
    const taskId = typeof w.taskId === 'string' ? w.taskId : null
    const terminalId = typeof w.terminal === 'string' ? w.terminal : null
    const workspaceId = typeof w.workspace === 'string' ? w.workspace : null
    const agentRaw = typeof w.agent === 'string' ? w.agent : ''
    const [agent, model] = agentRaw.includes('/') ? agentRaw.split('/', 2) : [agentRaw || 'unknown', null]
    const status = mapWorkerState(w.outcome === 'in_progress' ? w.outcome : w.state)
    if (!ACTIVE_STATUSES.has(status) && w.terminalState === 'released') continue

    const matchedLog = (dispatchId ? state.logs.find((log) => log.dispatchId === dispatchId) : undefined)
      ?? state.logs.find((log) => matchesWorkerLog(log, dispatchId, terminalId))
    results.push({
      key: dispatchId || terminalId || `${agent}:${taskId || results.length}`,
      dispatchId,
      taskId,
      runId: matchedLog?.runId ?? null,
      terminalId,
      paneKey: matchedLog?.paneKey ?? null,
      workspaceId,
      title: matchedLog?.taskTitle || taskId || dispatchId || agentRaw,
      agent,
      poolId: inferPoolId(agent, model || ''),
      model: model ?? matchedLog?.model ?? null,
      modelLabel: matchedLog?.modelLabel ?? model ?? null,
      effort: matchedLog?.resolvedEffort ?? null,
      tier: matchedLog?.tier ?? null,
      state: status,
      startedAt: matchedLog?.createdAt ?? Date.now(),
      keepOpen: Boolean(w.keepOpen),
      source: matchedLog?.source ?? 'quota-router'
    })
  }
  cachedLiveWorkers = results
  return results
}

async function updateStatusBar(orca: OrcaWorkerApi, snapshot: DashboardSnapshot): Promise<void> {
  if (!orca.host.has('statusBar.update')) return
  const pools = snapshot.state.pools
  const hasCritical = pools.some((p) => p.status === 'critical' || p.status === 'cooldown')
  const hasTight = pools.some((p) => p.status === 'tight')
  const pctValues = pools
    .flatMap((p) => [p.fiveHour.remainingPct, p.weekly.remainingPct])
    .filter((v): v is number => typeof v === 'number')
  const minPct = pctValues.length > 0 ? Math.min(...pctValues) : null
  const activeCount = snapshot.workers.filter((w) => ACTIVE_STATUSES.has(w.state)).length

  const parts = [`路由：${PROFILE_LABEL_ZH[snapshot.state.profile]}`]
  if (minPct !== null) parts.push(`${minPct}%`)
  if (activeCount > 0) parts.push(`${activeCount} 运行中`)

  const tone = hasCritical ? 'danger' : hasTight ? 'warning' : activeCount > 0 ? 'accent' : 'neutral'
  const tooltipLines = [
    `Quota Router（${PROFILE_LABEL_ZH[snapshot.state.profile]}模式）`,
    ...pools.map(
      (p) =>
        `${p.label}：5h ${p.fiveHour.remainingPct ?? '未知'}% / 周窗 ${p.weekly.remainingPct ?? '未知'}%（${p.status}）`
    ),
    `活跃子话题：${activeCount} · 实时模型：${snapshot.state.models.filter((m) => m.isWorkerEligible).length}`
  ]

  try {
    await orca.host.call('statusBar.update', {
      id: STATUS_BAR_ID,
      text: parts.join(' · '),
      icon: 'layers',
      tone,
      tooltip: tooltipLines.join('\n')
    })
  } catch {
    // Status bar updates are best-effort (desktop only).
  }
}

async function persistAndBroadcast(
  orca: OrcaWorkerApi,
  state: RouterState,
  mirrorToStorage = true
): Promise<DashboardSnapshot> {
  await writeState(state)
  try {
    const stat = await fs.stat(getStateFilePath())
    lastObservedStateMtimeMs = stat.mtimeMs
  } catch {
    // Ignore stat errors on transient files.
  }
  if (mirrorToStorage) {
    try {
      await orca.storage.set('routerState', state as unknown as Record<string, never>)
    } catch {
      // Storage mirror is optional if quota exceeded.
    }
  }
  const snapshot = buildSnapshot(state)
  orca.panels.post('router.stateChanged', snapshot)
  void updateStatusBar(orca, snapshot)
  return snapshot
}

async function refreshTelemetry(
  orca: OrcaWorkerApi,
  opts?: { probeModels?: boolean; probeQuotas?: boolean }
): Promise<DashboardSnapshot> {
  const settings = await loadSettings(orca)
  const thresholds = thresholdsOf(settings)
  const current = await readState()

  if (isRefreshing || isLiveProbeDisabled()) {
    const normalized = refreshPoolStatuses(current, thresholds)
    return buildSnapshot(normalized)
  }

  isRefreshing = true
  try {
    const now = Date.now()
    const modelsStale =
      current.models.length === 0 || now - lastModelProbeAt >= MODEL_REFRESH_INTERVAL_MS
    const shouldModels = opts?.probeModels ?? modelsStale
    const shouldQuotas = opts?.probeQuotas !== false
    const [models, pools] = await Promise.all([
      shouldModels ? probeInstalledModels() : Promise.resolve(current.models),
      shouldQuotas
        ? probeAllQuotas({ thresholds, cooldowns: current.cooldowns })
        : Promise.resolve(current.pools),
      refreshSessionCache(current)
    ])
    if (shouldModels && models.length > 0) {
      lastModelProbeAt = Date.now()
    }

    const latest = await readState()
    const next = refreshPoolStatuses(
      {
        ...latest,
        models: shouldModels && models.length > 0 ? models : latest.models,
        pools: shouldQuotas && pools.length > 0 ? pools : latest.pools,
        lastProbeAt: Date.now(),
        updatedAt: Date.now()
      },
      thresholds
    )
    await pollLiveWorkers(next)
    lastError = null
    return await persistAndBroadcast(orca, next)
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err)
    orca.log(`refresh failed: ${lastError}`)
    return buildSnapshot(refreshPoolStatuses(current, thresholds))
  } finally {
    isRefreshing = false
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  const recordDisposable = (d: { dispose(): void } | undefined): void => {
    if (d) activeDisposeList.push(() => d.dispose())
  }

  // Sync bundled /quota-router skill on activation if enabled.
  void (async () => {
    const settings = await loadSettings(orca)
    if (settings.autoSyncSkill && !isLiveProbeDisabled()) {
      const result = syncSkillToUser()
      orca.log(result.message)
    }

    // Seed default profile from settings only on brand-new state.
    const existing = await readState()
    if (existing.lastProbeAt === null && existing.logs.length === 0 && existing.profile !== settings.defaultProfile) {
      await persistAndBroadcast(orca, { ...existing, profile: settings.defaultProfile, updatedAt: Date.now() })
    } else {
      await updateStatusBar(orca, buildSnapshot(refreshPoolStatuses(existing, thresholdsOf(settings))))
    }

    if (!isLiveProbeDisabled()) {
      await refreshTelemetry(orca, { probeModels: true, probeQuotas: true })
    }

    if (pollTimer) clearInterval(pollTimer)
    if (stateWatchTimer) clearInterval(stateWatchTimer)
    if (!isLiveProbeDisabled()) {
      pollTimer = setInterval(() => {
        const shouldProbeModels = Date.now() - lastModelProbeAt >= MODEL_REFRESH_INTERVAL_MS
        void refreshTelemetry(orca, { probeModels: shouldProbeModels, probeQuotas: true })
      }, settings.pollIntervalSec * 1000)
      pollTimer.unref?.()

      stateWatchTimer = setInterval(() => {
        void (async () => {
          try {
            const stat = await fs.stat(getStateFilePath())
            if (stat.mtimeMs <= lastObservedStateMtimeMs) return
            lastObservedStateMtimeMs = stat.mtimeMs
            const currentSettings = await loadSettings(orca)
            const freshState = refreshPoolStatuses(await readState(), thresholdsOf(currentSettings))
            const snap = buildSnapshot(freshState)
            orca.panels.post('router.stateChanged', snap)
            await updateStatusBar(orca, snap)
          } catch {
            // Ignore missing/transient state.json while MCP writes.
          }
        })()
      }, STATE_WATCH_INTERVAL_MS)
      stateWatchTimer.unref?.()
    }
  })()

  // ---- Panel RPC handlers ----
  recordDisposable(
    orca.panels.handle('router.getState', async () => {
      const settings = await loadSettings(orca)
      const state = refreshPoolStatuses(await readState(), thresholdsOf(settings))
      return buildSnapshot(state)
    })
  )

  recordDisposable(
    orca.panels.handle('router.refresh', async (input) => {
      return await refreshTelemetry(orca, input)
    })
  )

  recordDisposable(
    orca.panels.handle('router.setProfile', async ({ profile }) => {
      const settings = await loadSettings(orca)
      const current = await readState()
      const next = refreshPoolStatuses(
        { ...current, profile, updatedAt: Date.now() },
        thresholdsOf(settings)
      )
      return await persistAndBroadcast(orca, next)
    })
  )

  recordDisposable(
    orca.panels.handle('router.setOverride', async (input) => {
      const settings = await loadSettings(orca)
      const current = await readState()
      const overrides = applySlotOverride(current.overrides, {
        tier: input.tier,
        preferredModelKey: input.preferredModelKey,
        toggleExcludeModelKey: input.toggleExcludeModelKey
      })
      const next = refreshPoolStatuses(
        { ...current, overrides, updatedAt: Date.now() },
        thresholdsOf(settings)
      )
      return await persistAndBroadcast(orca, next)
    })
  )

  recordDisposable(
    orca.panels.handle('router.clearOverrides', async (input) => {
      const settings = await loadSettings(orca)
      const current = await readState()
      const overrides = clearSlotOverrides(current.overrides, input?.tier)
      const next = refreshPoolStatuses(
        { ...current, overrides, updatedAt: Date.now() },
        thresholdsOf(settings)
      )
      return await persistAndBroadcast(orca, next)
    })
  )

  recordDisposable(
    orca.panels.handle('router.clearCooldown', async ({ poolId }) => {
      const settings = await loadSettings(orca)
      const current = await readState()
      const cooldowns = { ...current.cooldowns }
      delete cooldowns[poolId]
      const next = refreshPoolStatuses(
        { ...current, cooldowns, updatedAt: Date.now() },
        thresholdsOf(settings)
      )
      return await persistAndBroadcast(orca, next)
    })
  )

  recordDisposable(
    orca.panels.handle('router.focusWorker', async ({ terminalId, workspaceId }) => {
      try {
        if (terminalId && orca.host.has('terminal.focus')) {
          const res = await orca.host.call('terminal.focus', { terminalId })
          if (res.focused) return { focused: true }
        }
        if (workspaceId && orca.host.has('workspace.open')) {
          await orca.host.call('workspace.open', { workspaceId })
          return { focused: true }
        }
        return { focused: false, message: 'No focusable terminal or workspace handle.' }
      } catch (err) {
        return { focused: false, message: err instanceof Error ? err.message : String(err) }
      }
    })
  )

  recordDisposable(
    orca.panels.handle('router.workerAction', async ({ dispatchId, action }) => {
      const subcommand = action === 'keep-open' ? 'worker-keep-open' : 'worker-stop'
      if (isLiveProbeDisabled()) {
        return { ok: true, message: `[offline] ${subcommand} ${dispatchId}` }
      }
      const res = await runOrcaJson(
        ['orchestration', subcommand, '--environment', 'local', '--dispatch', dispatchId, '--json'],
        15_000
      )
      const ok = Boolean((res as { ok?: boolean } | null)?.ok)
      if (ok && action === 'stop') {
        const current = await readState()
        const next = updateLogEntry(current, { dispatchId }, { status: 'stopped', outcomeNote: 'Stopped from UI' })
        await persistAndBroadcast(orca, next)
      }
      return {
        ok,
        message: ok ? `已执行 ${action}: ${dispatchId}` : `执行失败: ${subcommand} ${dispatchId}`
      }
    })
  )

  recordDisposable(
    orca.panels.handle('router.exportLogs', async ({ format, period = 'all' as StatsPeriod }) => {
      const current = await readState()
      const stamp = new Date().toISOString().slice(0, 10)
      if (format === 'json') {
        return {
          filename: `quota-router-logs-${period}-${stamp}.json`,
          mimeType: 'application/json',
          content: exportLogsAsJson(current.logs, period)
        }
      }
      return {
        filename: `quota-router-logs-${period}-${stamp}.md`,
        mimeType: 'text/markdown',
        content: exportLogsAsMarkdown(current.logs, period)
      }
    })
  )

  recordDisposable(
    orca.panels.handle('router.syncSkill', async () => {
      const res = syncSkillToUser()
      const current = await readState()
      orca.panels.post('router.stateChanged', buildSnapshot(current))
      return { ok: res.ok, skillPath: res.skillPath, message: res.message }
    })
  )

  recordDisposable(
    orca.panels.handle('router.clearLogs', async (input) => {
      const current = await readState()
      const next = clearLogs(current, input?.source ?? 'all')
      return await persistAndBroadcast(orca, next)
    })
  )

  // ---- Palette commands ----
  recordDisposable(
    orca.commands.register('quota-router.openPanel', async () => {
      if (orca.host.has('commands.run')) {
        try {
          await orca.host.call('commands.run', { action: 'sidebar.right.toggle' })
        } catch {
          // Ignore if desktop window unavailable.
        }
      }
      return '请在 Orca 右侧边栏点击「Quota Router」图标打开路由仪表盘。'
    })
  )

  recordDisposable(
    orca.commands.register('quota-router.refresh', async () => {
      const snap = await refreshTelemetry(orca, { probeModels: true, probeQuotas: true })
      const eligible = snap.state.models.filter((m) => m.isWorkerEligible).length
      return `已刷新 ${snap.state.pools.length} 个额度池与 ${eligible} 个实时可用模型。`
    })
  )

  recordDisposable(
    orca.commands.register('quota-router.syncSkill', async () => {
      const res = syncSkillToUser()
      if (orca.host.has('notifications.show')) {
        await orca.host.call('notifications.show', {
          title: 'Quota Router Skill',
          body: res.message
        }).catch(() => {})
      }
      return res.message
    })
  )

  // ---- Passive launch capture hook (fast pass-through, never blocks!) ----
  recordDisposable(
    orca.hooks.on('agent.launch.before', (event, next) => {
      const { model, effort } = parseLaunchFlags(event.command)
      const poolId = inferPoolId(event.agent, model || '')

      // Fire-and-forget async log write so hook returns immediately.
      void (async () => {
        const settings = await loadSettings(orca)
        if (!settings.captureManualLaunches) return
        const current = await readState()
        const now = Date.now()
        // Avoid duplicating an entry already recorded by /quota-router for this terminal.
        if (
          event.terminalId &&
          current.logs.some(
            (l) =>
              l.source === 'quota-router' &&
              l.terminalId === event.terminalId &&
              now - l.createdAt < 15_000
          )
        ) {
          return
        }
        const modelInfo = model
          ? current.models.find((m) => m.agent === event.agent && m.id === model)
          : undefined
        const { state: nextState } = recordLogEntry(current, {
          source: 'manual',
          agent: event.agent,
          poolId,
          model,
          modelLabel: modelInfo?.label ?? model,
          resolvedEffort: effort,
          routingReason: 'Passively captured via agent.launch.before',
          taskTitle: `${event.agent} launch`,
          status: 'working',
          terminalId: event.terminalId ?? null,
          workspaceId: event.workspaceId ?? null
        })
        await persistAndBroadcast(orca, nextState, false)
      })()

      return next(event)
    })
  )

  // ---- Event correlation ----
  recordDisposable(
    orca.events.on('agent.status.changed', (payload) => {
      void (async () => {
        const current = await readState()
        let nextStatus: RoutingLogStatus = payload.state
        let outcomeNote: string | null | undefined
        if (payload.state === 'done' && payload.mainAgent?.outcome) {
          if (payload.mainAgent.outcome === 'failure') nextStatus = 'failed'
          else if (payload.mainAgent.outcome === 'cancellation') nextStatus = 'stopped'
          outcomeNote = payload.mainAgent.outcome
        }

        const matchesPane = (entry: RouterState['logs'][number]) =>
          (payload.terminalId && entry.terminalId === payload.terminalId) ||
          (payload.paneKey && entry.paneKey === payload.paneKey)
        if (!current.logs.some(matchesPane)) return

        const patch = {
          status: nextStatus,
          ...(payload.paneKey ? { paneKey: payload.paneKey } : {}),
          ...(payload.workspaceId ? { workspaceId: payload.workspaceId } : {}),
          ...(outcomeNote ? { outcomeNote } : {})
        }
        let next = updateLogEntry(
          current,
          { terminalId: payload.terminalId, paneKey: payload.paneKey },
          patch
        )
        const manual = current.logs.find((entry) => entry.source === 'manual' && matchesPane(entry))
        if (manual && !manual.sessionId && payload.sessionId) {
          next = updateLogEntry(next, { id: manual.id }, { sessionId: payload.sessionId })
        }
        await persistAndBroadcast(orca, next, false)
      })()
    })
  )

  recordDisposable(
    orca.events.on('workspace.changed', () => {
      void (async () => {
        const current = await readState()
        await updateStatusBar(orca, buildSnapshot(current))
      })()
    })
  )
}

export function deactivate(): void {
  cacheUsageByLogId = {}
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  if (stateWatchTimer) {
    clearInterval(stateWatchTimer)
    stateWatchTimer = null
  }
  while (activeDisposeList.length > 0) {
    const fn = activeDisposeList.pop()
    try {
      fn?.()
    } catch {
      // Best-effort cleanup.
    }
  }
}
