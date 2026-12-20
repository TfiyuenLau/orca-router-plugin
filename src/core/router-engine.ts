import {
  createEmptyOverrides,
  DEFAULT_THRESHOLDS,
  type AbstractEffort,
  type AbstractTier,
  type QuotaPoolSnapshot,
  type RouterState,
  type RouterThresholds,
  type RoutingCandidateAdvice,
  type RoutingContextBundle,
  type SlotOverrides,
  type WorkloadKind
} from '../types.ts'
import { isEffortFloorRequired, resolveEffortForModel } from './model-catalog.ts'
import { computeDualWindowHealth } from './quota-probe.ts'

export interface SlotOverridePatch {
  tier: AbstractTier
  preferredModelKey?: string | null
  toggleExcludeModelKey?: string
  excludedModelKeys?: string[]
}

export function applySlotOverride(overrides: SlotOverrides, patch: SlotOverridePatch): SlotOverrides {
  const current = overrides[patch.tier] ?? { preferredModelKey: null, excludedModelKeys: [] }
  let excludedModelKeys = patch.excludedModelKeys
    ? [...new Set(patch.excludedModelKeys)]
    : [...current.excludedModelKeys]

  if (patch.toggleExcludeModelKey) {
    const key = patch.toggleExcludeModelKey
    if (excludedModelKeys.includes(key)) {
      excludedModelKeys = excludedModelKeys.filter((item) => item !== key)
    } else {
      excludedModelKeys.push(key)
    }
  }

  const preferredModelKey =
    patch.preferredModelKey !== undefined ? patch.preferredModelKey : current.preferredModelKey

  return {
    ...overrides,
    [patch.tier]: {
      preferredModelKey:
        preferredModelKey && excludedModelKeys.includes(preferredModelKey)
          ? null
          : preferredModelKey,
      excludedModelKeys
    }
  }
}

export function clearSlotOverrides(overrides: SlotOverrides, tier?: AbstractTier): SlotOverrides {
  const empty = createEmptyOverrides()
  if (!tier) return empty
  return {
    ...overrides,
    [tier]: empty[tier]
  }
}

function defaultEffortForTier(tier: AbstractTier): AbstractEffort {
  if (tier === 'frontier') return 'deep'
  if (tier === 'fast') return 'light'
  return 'standard'
}

function computeAffinityBonus(agent: string, workload: WorkloadKind): number {
  const normalized = agent.trim().toLowerCase()
  if (
    workload === 'backend' ||
    workload === 'refactor' ||
    workload === 'review' ||
    workload === 'debug'
  ) {
    return normalized === 'codex' ? 10 : 0
  }
  if (workload === 'frontend' || workload === 'research' || workload === 'docs') {
    return normalized === 'antigravity' ? 10 : 0
  }
  return 0
}

function refreshPoolSnapshot(
  pool: QuotaPoolSnapshot,
  state: RouterState,
  thresholds: RouterThresholds,
  nowMs: number
): QuotaPoolSnapshot {
  const activeCooldownRaw = state.cooldowns?.[pool.poolId]?.until ?? pool.cooldownUntil
  const cooldownUntil = activeCooldownRaw && activeCooldownRaw > nowMs ? activeCooldownRaw : null
  const { healthScore, status } = computeDualWindowHealth(
    pool.fiveHour,
    pool.weekly,
    cooldownUntil,
    thresholds,
    nowMs
  )
  return {
    ...pool,
    healthScore,
    status,
    cooldownUntil
  }
}

export function buildRoutingContext(input: {
  state: RouterState
  tier: AbstractTier
  workload: WorkloadKind
  requestedEffort?: AbstractEffort
  thresholds?: RouterThresholds
  nowMs?: number
}): RoutingContextBundle {
  const nowMs = input.nowMs ?? Date.now()
  const thresholds = input.thresholds ?? DEFAULT_THRESHOLDS
  const requestedEffort = input.requestedEffort ?? defaultEffortForTier(input.tier)
  const slotOverride = input.state.overrides[input.tier] ?? {
    preferredModelKey: null,
    excludedModelKeys: []
  }

  // Ensure pools cover every discovered worker-eligible model even if a pool wasn't probed yet.
  const poolMap = new Map<string, QuotaPoolSnapshot>()
  for (const rawPool of input.state.pools) {
    poolMap.set(rawPool.poolId, refreshPoolSnapshot(rawPool, input.state, thresholds, nowMs))
  }
  for (const model of input.state.models) {
    if (!poolMap.has(model.poolId)) {
      const cooldownRaw = input.state.cooldowns?.[model.poolId]?.until ?? null
      const cooldownUntil = cooldownRaw && cooldownRaw > nowMs ? cooldownRaw : null
      poolMap.set(model.poolId, {
        poolId: model.poolId,
        agent: model.agent,
        label: model.poolId,
        source: 'discovered',
        fiveHour: { remainingPct: null, resetsAt: null, resetsInSec: null },
        weekly: { remainingPct: null, resetsAt: null, resetsInSec: null },
        healthScore: cooldownUntil ? 0 : 50,
        status: cooldownUntil ? 'cooldown' : 'unknown',
        cooldownUntil,
        updatedAt: nowMs
      })
    }
  }

  const pools = [...poolMap.values()]
  const circuitBrokenPools = pools
    .filter((p) => p.status === 'critical' || p.status === 'cooldown')
    .map((p) => p.poolId)
  const brokenSet = new Set(circuitBrokenPools)

  const candidates: RoutingCandidateAdvice[] = pools
    .map((pool) => {
      const isBroken = brokenSet.has(pool.poolId)
      const eligibleModels = input.state.models
        .filter(
          (m) =>
            m.poolId === pool.poolId &&
            m.isWorkerEligible &&
            !slotOverride.excludedModelKeys.includes(m.key)
        )
        .map((m) => ({
          key: m.key,
          id: m.id,
          label: m.label,
          description: m.description,
          isDefault: m.isDefault,
          efforts: m.efforts,
          suggestedEffort: resolveEffortForModel(
            m.efforts,
            requestedEffort,
            input.workload,
            input.state.profile
          ),
          isPreferredForTier: slotOverride.preferredModelKey === m.key
        }))

      const hasPreferred = eligibleModels.some((m) => m.isPreferredForTier)
      const affinityBonus = computeAffinityBonus(pool.agent, input.workload)
      const tightPenalty = pool.status === 'tight' ? 18 : 0
      const preferenceBonus = hasPreferred && !isBroken ? 15 : 0
      const profileBonus =
        input.state.profile === 'quality' && affinityBonus > 0
          ? 6
          : input.state.profile === 'saver' && pool.status === 'healthy'
            ? 4
            : 0

      const effectiveScore = isBroken
        ? -100
        : Math.round(pool.healthScore + affinityBonus + preferenceBonus + profileBonus - tightPenalty)

      return {
        poolId: pool.poolId,
        agent: pool.agent,
        poolStatus: pool.status,
        healthScore: pool.healthScore,
        fiveHourRemainingPct: pool.fiveHour.remainingPct,
        weeklyRemainingPct: pool.weekly.remainingPct,
        weeklyResetsInSec: pool.weekly.resetsInSec,
        fiveHourResetsInSec: pool.fiveHour.resetsInSec,
        affinityBonus,
        effectiveScore,
        eligibleModels
      }
    })
    .filter((c) => c.eligibleModels.length > 0 || pools.some((p) => p.poolId === c.poolId))
    .sort((a, b) => b.effectiveScore - a.effectiveScore)

  const floorRequired = isEffortFloorRequired(input.workload, input.state.profile, requestedEffort)
  const effortFloor = floorRequired ? 'medium' : 'low'
  const preferredPoolId =
    candidates.find((c) => !brokenSet.has(c.poolId) && c.eligibleModels.some((m) => m.isPreferredForTier))
      ?.poolId ?? null

  const guidance: string[] = [
    `Active profile: ${input.state.profile}. Requested abstract tier: ${input.tier}, workload: ${input.workload}, effort floor: ${effortFloor}.`,
    'Select a concrete model dynamically from candidates[].eligibleModels using live metadata (isDefault, description, efforts); do not rely on stale memorized model IDs.',
    'Balance load across both 5h and weekly remaining quotas; prefer higher effectiveScore pools and expiring-soon surplus windows.',
    preferredPoolId
      ? `User override prefers pool ${preferredPoolId} for tier "${input.tier}".`
      : 'No forced slot override is active; pick the best healthy candidate matching workload affinity.',
    circuitBrokenPools.length > 0
      ? `Circuit breaker ACTIVE for: ${circuitBrokenPools.join(', ')}. Divert traffic to healthy pools unless every pool is broken.`
      : 'All tracked quota pools are above circuit-breaker thresholds.'
  ]

  return {
    generatedAt: nowMs,
    profile: input.state.profile,
    requestedTier: input.tier,
    workload: input.workload,
    requestedEffort,
    effortFloor,
    thresholds,
    overrides: input.state.overrides,
    preferredPoolId,
    circuitBrokenPools,
    pools,
    candidates,
    guidance
  }
}
