import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  createEmptyOverrides,
  createInitialRouterState,
  type RouterState,
  type RoutingLogEntry,
  type RoutingLogSource,
  type RoutingLogStatus,
  type RoutingStats,
  type StatsPeriod
} from '../types.ts'

export const MAX_LOG_ENTRIES = 500

const TERMINAL_STATUSES = new Set<RoutingLogStatus>(['done', 'failed', 'stopped'])
const DAY_MS = 24 * 60 * 60 * 1000
const WEEK_MS = 7 * DAY_MS

export function resolveDataDir(): string {
  const override =
    process.env.QUOTA_ROUTER_DATA_DIR?.trim() ||
    process.env.ORCA_ROUTER_DATA_DIR?.trim() ||
    process.env.ORCH_ROUTER_DATA_DIR?.trim()
  return override || path.join(os.homedir(), '.quota-router')
}

export function getStateFilePath(dataDir?: string): string {
  return path.join(dataDir || resolveDataDir(), 'state.json')
}

function normalizeState(raw: unknown): RouterState {
  if (!raw || typeof raw !== 'object') return createInitialRouterState()
  const base = createInitialRouterState()
  const obj = raw as Partial<RouterState>
  const profile =
    obj.profile === 'balanced' || obj.profile === 'quality' || obj.profile === 'saver'
      ? obj.profile
      : base.profile
  const overrides = createEmptyOverrides()
  if (obj.overrides && typeof obj.overrides === 'object') {
    for (const tier of ['frontier', 'workhorse', 'fast'] as const) {
      const slot = obj.overrides[tier]
      if (slot && typeof slot === 'object') {
        overrides[tier] = {
          preferredModelKey:
            typeof slot.preferredModelKey === 'string' && slot.preferredModelKey.trim()
              ? slot.preferredModelKey.trim()
              : null,
          excludedModelKeys: Array.isArray(slot.excludedModelKeys)
            ? [...new Set(slot.excludedModelKeys.filter((k): k is string => typeof k === 'string'))]
            : []
        }
      }
    }
  }
  return {
    version: 1,
    profile,
    overrides,
    pools: Array.isArray(obj.pools) ? obj.pools : [],
    models: Array.isArray(obj.models) ? obj.models : [],
    cooldowns: obj.cooldowns && typeof obj.cooldowns === 'object' ? obj.cooldowns : {},
    logs: Array.isArray(obj.logs)
      ? obj.logs.slice(0, MAX_LOG_ENTRIES).map((entry) => {
          const src = entry ? (entry as { source?: string }).source : undefined
          return src === 'orca-router' || src === 'orca-orch' || src === 'orch-router'
            ? { ...entry, source: 'quota-router' as RoutingLogSource }
            : entry
        })
      : [],
    lastProbeAt: typeof obj.lastProbeAt === 'number' ? obj.lastProbeAt : null,
    updatedAt: typeof obj.updatedAt === 'number' ? obj.updatedAt : Date.now()
  }
}

export async function readState(dataDir?: string): Promise<RouterState> {
  try {
    const raw = await fs.readFile(getStateFilePath(dataDir), 'utf8')
    return normalizeState(JSON.parse(raw))
  } catch {
    const hasCustomDir = Boolean(
      dataDir ||
        process.env.QUOTA_ROUTER_DATA_DIR?.trim() ||
        process.env.ORCA_ROUTER_DATA_DIR?.trim() ||
        process.env.ORCH_ROUTER_DATA_DIR?.trim()
    )
    if (!hasCustomDir) {
      for (const dirName of ['.orca-router', '.orch-router']) {
        try {
          const legacyPath = path.join(os.homedir(), dirName, 'state.json')
          const legacyRaw = await fs.readFile(legacyPath, 'utf8')
          return normalizeState(JSON.parse(legacyRaw))
        } catch {
          // Ignore if legacy state does not exist.
        }
      }
    }
    return createInitialRouterState()
  }
}

export async function writeState(state: RouterState, dataDir?: string): Promise<void> {
  const dir = dataDir || resolveDataDir()
  const target = getStateFilePath(dir)
  await fs.mkdir(dir, { recursive: true })
  const nonce = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const tmp = `${target}.tmp-${nonce}`
  const payload = JSON.stringify(state, null, 2)
  await fs.writeFile(tmp, payload, 'utf8')

  let lastError: unknown = null
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await fs.rename(tmp, target)
      return
    } catch (err) {
      lastError = err
      const code = (err as { code?: string } | null)?.code
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') break
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)))
    }
  }

  try {
    await fs.copyFile(tmp, target)
  } catch {
    throw lastError
  } finally {
    await fs.unlink(tmp).catch(() => {})
  }
}

export async function updateState(
  mutator: (state: RouterState) => RouterState | void,
  dataDir?: string
): Promise<RouterState> {
  const current = await readState(dataDir)
  const next = mutator(current) || current
  next.updatedAt = Date.now()
  await writeState(next, dataDir)
  return next
}

export type PartialLogInput = Partial<RoutingLogEntry> & {
  agent: string
  poolId: string
}

export function recordLogEntry(
  state: RouterState,
  partial: PartialLogInput,
  nowMs = Date.now()
): { state: RouterState; entry: RoutingLogEntry } {
  const entry: RoutingLogEntry = {
    id: `log_${nowMs}_${Math.random().toString(36).slice(2, 8)}`,
    source: partial.source ?? 'quota-router',
    createdAt: partial.createdAt ?? nowMs,
    updatedAt: partial.updatedAt ?? nowMs,
    endedAt: partial.endedAt ?? null,
    durationMs: partial.durationMs ?? null,
    profile: partial.profile ?? state.profile,
    tier: partial.tier ?? null,
    workload: partial.workload ?? null,
    agent: partial.agent,
    poolId: partial.poolId,
    model: partial.model ?? null,
    modelLabel: partial.modelLabel ?? null,
    requestedEffort: partial.requestedEffort ?? null,
    resolvedEffort: partial.resolvedEffort ?? null,
    routingReason: partial.routingReason ?? '',
    taskTitle: partial.taskTitle ?? '',
    status: partial.status ?? 'dispatched',
    runId: partial.runId ?? null,
    taskId: partial.taskId ?? null,
    dispatchId: partial.dispatchId ?? null,
    terminalId: partial.terminalId ?? null,
    paneKey: partial.paneKey ?? null,
    workspaceId: partial.workspaceId ?? null,
    worktree: partial.worktree ?? null,
    outcomeNote: partial.outcomeNote ?? null
  }
  const nextState: RouterState = {
    ...state,
    logs: [entry, ...state.logs].slice(0, MAX_LOG_ENTRIES),
    updatedAt: nowMs
  }
  return { state: nextState, entry }
}

export interface LogMatcher {
  id?: string
  dispatchId?: string
  terminalId?: string
  paneKey?: string
}

export function updateLogEntry(
  state: RouterState,
  matcher: LogMatcher,
  patch: Partial<RoutingLogEntry>,
  nowMs = Date.now()
): RouterState {
  const hasKey = Boolean(matcher.id || matcher.dispatchId || matcher.terminalId || matcher.paneKey)
  if (!hasKey) return state

  const matches = (entry: RoutingLogEntry): boolean => {
    if (matcher.id && entry.id === matcher.id) return true
    if (matcher.dispatchId && entry.dispatchId === matcher.dispatchId) return true
    if (matcher.terminalId && entry.terminalId === matcher.terminalId) return true
    if (matcher.paneKey && entry.paneKey === matcher.paneKey) return true
    return false
  }

  const logs = state.logs.map((entry) => {
    if (!matches(entry)) return entry
    const updated: RoutingLogEntry = {
      ...entry,
      ...patch,
      updatedAt: nowMs
    }
    if (TERMINAL_STATUSES.has(updated.status) && updated.endedAt === null) {
      updated.endedAt = nowMs
      updated.durationMs = Math.max(0, nowMs - updated.createdAt)
    }
    return updated
  })

  return {
    ...state,
    logs,
    updatedAt: nowMs
  }
}

export function clearLogs(
  state: RouterState,
  source: RoutingLogSource | 'all' = 'all',
  nowMs = Date.now()
): RouterState {
  return {
    ...state,
    logs: source === 'all' ? [] : state.logs.filter((entry) => entry.source !== source),
    updatedAt: nowMs
  }
}

export function filterLogsByPeriod(
  logs: RoutingLogEntry[],
  period: StatsPeriod,
  nowMs = Date.now()
): RoutingLogEntry[] {
  if (period === 'all') return logs
  const cutoff = nowMs - (period === 'day' ? DAY_MS : WEEK_MS)
  return logs.filter((entry) => entry.createdAt >= cutoff)
}

function increment(map: Record<string, number>, key: string | null | undefined): void {
  const k = key && key.trim() ? key : 'unknown'
  map[k] = (map[k] ?? 0) + 1
}

export function computeStats(
  logs: RoutingLogEntry[],
  period: StatsPeriod,
  nowMs = Date.now()
): RoutingStats {
  const scoped = filterLogsByPeriod(logs, period, nowMs)
  const byPool: Record<string, number> = {}
  const byTier: Record<string, number> = {}
  const byAgent: Record<string, number> = {}
  const byStatus: Record<string, number> = {}
  let orchestratedCount = 0
  let manualCount = 0
  let durationSum = 0
  let durationCount = 0

  for (const entry of scoped) {
    if (entry.source === 'quota-router') orchestratedCount++
    else manualCount++
    increment(byPool, entry.poolId)
    increment(byTier, entry.tier ?? 'unassigned')
    increment(byAgent, entry.agent)
    increment(byStatus, entry.status)
    if (typeof entry.durationMs === 'number' && Number.isFinite(entry.durationMs)) {
      durationSum += entry.durationMs
      durationCount++
    }
  }

  return {
    period,
    totalDispatches: scoped.length,
    orchestratedCount,
    manualCount,
    byPool,
    byTier,
    byAgent,
    byStatus,
    avgDurationMs: durationCount > 0 ? Math.round(durationSum / durationCount) : null
  }
}

export function exportLogsAsJson(
  logs: RoutingLogEntry[],
  period: StatsPeriod,
  nowMs = Date.now()
): string {
  const scoped = filterLogsByPeriod(logs, period, nowMs)
  const stats = computeStats(logs, period, nowMs)
  return JSON.stringify(
    {
      exportedAt: new Date(nowMs).toISOString(),
      period,
      stats,
      logs: scoped
    },
    null,
    2
  )
}

function escapeCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return ''
  return String(value).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '-'
  if (ms < 1000) return `${Math.round(ms)}ms`
  const sec = Math.round(ms / 1000)
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return rem ? `${min}m${rem}s` : `${min}m`
}

export function exportLogsAsMarkdown(
  logs: RoutingLogEntry[],
  period: StatsPeriod,
  nowMs = Date.now()
): string {
  const scoped = filterLogsByPeriod(logs, period, nowMs)
  const stats = computeStats(logs, period, nowMs)
  const lines: string[] = [
    `# Quota Router Log Report (${period})`,
    '',
    `- Exported: ${new Date(nowMs).toISOString()}`,
    `- Total dispatches: **${stats.totalDispatches}** (quota-router: ${stats.orchestratedCount}, manual: ${stats.manualCount})`,
    `- Average duration: ${formatDuration(stats.avgDurationMs)}`,
    '',
    '| Time | Source | Status | Agent / Pool | Model | Effort | Tier | Task | Duration | Reason |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |'
  ]

  for (const e of scoped) {
    lines.push(
      `| ${new Date(e.createdAt).toISOString()} | ${escapeCell(e.source)} | ${escapeCell(e.status)} | ${escapeCell(e.agent)} / ${escapeCell(e.poolId)} | ${escapeCell(e.modelLabel || e.model || 'default')} | ${escapeCell(e.resolvedEffort || '-')} | ${escapeCell(e.tier || '-')} | ${escapeCell(e.taskTitle || '-')} | ${formatDuration(e.durationMs)} | ${escapeCell(e.routingReason || '-')} |`
    )
  }

  return `${lines.join('\n')}\n`
}
