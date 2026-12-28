// Frozen shared domain types for quota-router (plugin worker, core engine, panel UI, and MCP bridge).
// Zero concrete model names or provider-generation identifiers belong anywhere in this schema.

export type RoutingProfile = 'balanced' | 'quality' | 'saver'

export type AbstractTier = 'frontier' | 'workhorse' | 'fast'

export type AbstractEffort = 'light' | 'standard' | 'deep' | 'extreme'

export type WorkloadKind =
  | 'research'
  | 'backend'
  | 'frontend'
  | 'refactor'
  | 'review'
  | 'debug'
  | 'docs'
  | 'general'

export type PoolHealthStatus = 'healthy' | 'tight' | 'critical' | 'cooldown' | 'unknown'

export interface QuotaWindow {
  /** Remaining percentage in [0, 100], or null when unavailable. */
  remainingPct: number | null
  /** ISO-8601 reset timestamp if known. */
  resetsAt: string | null
  /** Seconds until window resets if known. */
  resetsInSec: number | null
}

export interface QuotaPoolSnapshot {
  /** Stable pool identifier, e.g. `antigravity:gemini`, `antigravity:claude-gpt`, `codex:default`. */
  poolId: string
  /** Orca agent id that consumes this pool, e.g. `antigravity`, `codex`. */
  agent: string
  /** Human-readable display label. */
  label: string
  /** Telemetry source tag, e.g. `agy-cli`, `codex-app-server`, `codex-sessions`, `fallback`. */
  source: string
  fiveHour: QuotaWindow
  weekly: QuotaWindow
  /** Combined dual-window load-balancing health score in [0, 100]. Higher = more available capacity. */
  healthScore: number
  status: PoolHealthStatus
  /** Epoch ms until manual/429 cooldown expires, or null. */
  cooldownUntil: number | null
  /** Optional diagnostic or reset hint. */
  note?: string
  /** Epoch ms when this pool snapshot was last updated. */
  updatedAt: number
}

export interface DiscoveredModel {
  /** Unique composite key `<agent>::<id>`. */
  key: string
  /** Provider model id passed to `orca orchestration worker-start --model`. */
  id: string
  /** Display label reported by Orca. */
  label: string
  /** Optional description reported by Orca (`codex` provides this; some agents omit it). */
  description?: string
  /** Orca agent id (`codex`, `antigravity`, etc.). */
  agent: string
  /** Quota pool id inferred dynamically from agent + provider family. */
  poolId: string
  isDefault: boolean
  /** Ordered list of effort values declared by Orca for this model. */
  efforts: string[]
  defaultEffort?: string
  supportsFastMode?: boolean
  /** False for non-worker meta-models (e.g. built-in orchestrator aliases with no efforts). */
  isWorkerEligible: boolean
}

export interface SlotOverride {
  /** Optional `<agent>::<id>` model key preferred for this abstract tier. */
  preferredModelKey: string | null
  /** `<agent>::<id>` model keys excluded from routing for this tier. */
  excludedModelKeys: string[]
}

export type SlotOverrides = Record<AbstractTier, SlotOverride>

export type RoutingLogSource = 'quota-router' | 'manual'

export type RoutingLogStatus =
  | 'dispatched'
  | 'working'
  | 'waiting'
  | 'blocked'
  | 'done'
  | 'failed'
  | 'stopped'

export interface RoutingLogEntry {
  id: string
  source: RoutingLogSource
  createdAt: number
  updatedAt: number
  endedAt: number | null
  durationMs: number | null
  profile: RoutingProfile
  tier: AbstractTier | null
  workload: WorkloadKind | null
  agent: string
  poolId: string
  model: string | null
  modelLabel: string | null
  requestedEffort: AbstractEffort | null
  resolvedEffort: string | null
  routingReason: string
  taskTitle: string
  status: RoutingLogStatus
  runId: string | null
  taskId: string | null
  dispatchId: string | null
  terminalId: string | null
  sessionId?: string
  paneKey: string | null
  workspaceId: string | null
  worktree: string | null
  outcomeNote: string | null
}

export interface ActiveWorkerSummary {
  /** Unique row key for UI rendering. */
  key: string
  dispatchId: string | null
  taskId: string | null
  runId: string | null
  terminalId: string | null
  paneKey: string | null
  workspaceId: string | null
  title: string
  agent: string
  poolId: string
  model: string | null
  modelLabel: string | null
  effort: string | null
  tier: AbstractTier | null
  state: RoutingLogStatus
  startedAt: number
  keepOpen: boolean
  source: RoutingLogSource
  cacheUsage?: SessionCacheUsage
}

export interface SessionCacheUsage {
  inputTokens: number
  cachedInputTokens: number
}

export type StatsPeriod = 'day' | 'week' | 'all'

export interface RoutingStats {
  period: StatsPeriod
  totalDispatches: number
  orchestratedCount: number
  manualCount: number
  byPool: Record<string, number>
  byTier: Record<string, number>
  byAgent: Record<string, number>
  byStatus: Record<string, number>
  avgDurationMs: number | null
}

export interface PoolCooldown {
  until: number
  reason: string
}

export interface RouterThresholds {
  criticalQuotaPct: number
  tightQuotaPct: number
}

export interface RouterState {
  version: 1
  profile: RoutingProfile
  overrides: SlotOverrides
  pools: QuotaPoolSnapshot[]
  models: DiscoveredModel[]
  cooldowns: Record<string, PoolCooldown>
  logs: RoutingLogEntry[]
  lastProbeAt: number | null
  updatedAt: number
}

export interface DashboardSnapshot {
  state: RouterState
  cacheUsageByLogId?: Record<string, SessionCacheUsage>
  workers: ActiveWorkerSummary[]
  statsDay: RoutingStats
  statsWeek: RoutingStats
  statsAll: RoutingStats
  skillInstalled: boolean
  skillPath: string
  lastError: string | null
}

export interface RoutingCandidateAdvice {
  poolId: string
  agent: string
  poolStatus: PoolHealthStatus
  healthScore: number
  fiveHourRemainingPct: number | null
  weeklyRemainingPct: number | null
  weeklyResetsInSec: number | null
  fiveHourResetsInSec: number | null
  affinityBonus: number
  effectiveScore: number
  eligibleModels: Array<{
    key: string
    id: string
    label: string
    description?: string
    isDefault: boolean
    efforts: string[]
    suggestedEffort: string | null
    isPreferredForTier: boolean
  }>
}

export interface RoutingContextBundle {
  generatedAt: number
  profile: RoutingProfile
  requestedTier: AbstractTier
  workload: WorkloadKind
  requestedEffort: AbstractEffort
  effortFloor: string
  thresholds: RouterThresholds
  overrides: SlotOverrides
  preferredPoolId: string | null
  circuitBrokenPools: string[]
  pools: QuotaPoolSnapshot[]
  candidates: RoutingCandidateAdvice[]
  guidance: string[]
}

export const DEFAULT_THRESHOLDS: RouterThresholds = {
  criticalQuotaPct: 5,
  tightQuotaPct: 25
}

export function createEmptyOverrides(): SlotOverrides {
  return {
    frontier: { preferredModelKey: null, excludedModelKeys: [] },
    workhorse: { preferredModelKey: null, excludedModelKeys: [] },
    fast: { preferredModelKey: null, excludedModelKeys: [] }
  }
}

export function createInitialRouterState(nowMs = Date.now()): RouterState {
  return {
    version: 1,
    profile: 'balanced',
    overrides: createEmptyOverrides(),
    pools: [],
    models: [],
    cooldowns: {},
    logs: [],
    lastProbeAt: null,
    updatedAt: nowMs
  }
}
