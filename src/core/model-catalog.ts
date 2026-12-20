import { execFile } from 'node:child_process'
import type {
  AbstractEffort,
  DiscoveredModel,
  RoutingProfile,
  WorkloadKind
} from '../types.ts'

export function resolveOrcaCli(env: NodeJS.ProcessEnv = process.env): string {
  if (env.ORCA_CLI_COMMAND?.trim()) return env.ORCA_CLI_COMMAND.trim()
  if (env.ORCA_DEV_REPO_ROOT?.trim()) return 'orca-dev'
  if (process.platform === 'linux' && !env.ORCA_TERMINAL_HANDLE) return 'orca-ide'
  return 'orca'
}

/**
 * Dynamically maps an agent + model pair to a quota pool identifier
 * without hardcoding concrete model IDs or generation strings.
 */
export function inferPoolId(agent: string, modelId: string, label = ''): string {
  const normalizedAgent = agent.trim().toLowerCase()
  if (normalizedAgent === 'antigravity') {
    const combined = `${modelId} ${label}`
    return /claude|gpt|openai/i.test(combined)
      ? 'antigravity:claude-gpt'
      : 'antigravity:gemini'
  }
  return `${normalizedAgent}:default`
}

interface RawEffort {
  value?: string
  label?: string
}

interface RawModel {
  id?: string
  label?: string
  description?: string
  isDefault?: boolean
  efforts?: Array<string | RawEffort>
  defaultEffort?: string
  supportsFastMode?: boolean
  effortsKnown?: boolean
}

interface RawAgentGroup {
  agent?: string
  models?: RawModel[]
}

export function parseOrcaModelsJson(raw: unknown): DiscoveredModel[] {
  const payload =
    Array.isArray(raw)
      ? raw
      : raw && typeof raw === 'object' && Array.isArray((raw as { result?: unknown }).result)
        ? ((raw as { result: unknown[] }).result)
        : []

  const results: DiscoveredModel[] = []
  for (const item of payload) {
    if (!item || typeof item !== 'object') continue
    const group = item as RawAgentGroup
    const agent = typeof group.agent === 'string' ? group.agent.trim() : ''
    if (!agent || !Array.isArray(group.models)) continue

    for (const model of group.models) {
      if (!model || typeof model.id !== 'string' || !model.id.trim()) continue
      const id = model.id.trim()
      const label = typeof model.label === 'string' && model.label.trim() ? model.label.trim() : id
      const efforts = Array.isArray(model.efforts)
        ? model.efforts
            .map((entry) =>
              typeof entry === 'string'
                ? entry.trim()
                : entry && typeof entry.value === 'string'
                  ? entry.value.trim()
                  : ''
            )
            .filter(Boolean)
        : []

      const isMetaOrchestrator =
        /orchestrator/i.test(id) || /orchestrator/i.test(label)
      const isWorkerEligible =
        !isMetaOrchestrator && !(model.effortsKnown === false && efforts.length === 0)

      results.push({
        key: `${agent}::${id}`,
        id,
        label,
        description:
          typeof model.description === 'string' && model.description.trim()
            ? model.description.trim()
            : undefined,
        agent,
        poolId: inferPoolId(agent, id, label),
        isDefault: Boolean(model.isDefault),
        efforts,
        defaultEffort:
          typeof model.defaultEffort === 'string' && model.defaultEffort.trim()
            ? model.defaultEffort.trim()
            : undefined,
        supportsFastMode:
          typeof model.supportsFastMode === 'boolean' ? model.supportsFastMode : undefined,
        isWorkerEligible
      })
    }
  }
  return results
}

export type ExecFileLike = (
  file: string,
  args: string[],
  options: { timeout?: number; windowsHide?: boolean; maxBuffer?: number },
  cb: (error: Error | null, stdout: string, stderr: string) => void
) => void

export function probeInstalledModels(options?: {
  execFileFn?: ExecFileLike
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}): Promise<DiscoveredModel[]> {
  const execFn: ExecFileLike = options?.execFileFn ?? (execFile as unknown as ExecFileLike)
  const cli = resolveOrcaCli(options?.env)
  const timeoutMs = options?.timeoutMs ?? 12_000

  return new Promise((resolve) => {
    try {
      execFn(
        cli,
        ['agent', 'models', '--json'],
        { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
        (err, stdout) => {
          if (err || !stdout) {
            resolve([])
            return
          }
          try {
            const parsed = JSON.parse(stdout) as unknown
            resolve(parseOrcaModelsJson(parsed))
          } catch {
            resolve([])
          }
        }
      )
    } catch {
      resolve([])
    }
  })
}

const CODING_FLOOR_WORKLOADS = new Set<WorkloadKind>([
  'backend',
  'frontend',
  'refactor',
  'review',
  'debug',
  'general'
])

export function isEffortFloorRequired(
  workload: WorkloadKind,
  profile: RoutingProfile,
  requested: AbstractEffort
): boolean {
  if (!CODING_FLOOR_WORKLOADS.has(workload)) return false
  if (profile === 'saver' && requested === 'light') return false
  return true
}

const EFFORT_RANK: Record<string, number> = {
  none: 0,
  off: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  med: 3,
  high: 4,
  xhigh: 5,
  extra: 5,
  max: 6,
  ultra: 7,
  persistent: 8
}

function rankEffort(value: string): number {
  const key = value.trim().toLowerCase()
  return EFFORT_RANK[key] ?? 3
}

/**
 * Dynamically maps an abstract thinking effort level onto a model's declared `efforts` array.
 * Always returns a value actually present in `modelEfforts` (or null when empty).
 */
export function resolveEffortForModel(
  modelEfforts: string[],
  requested: AbstractEffort,
  workload: WorkloadKind,
  profile: RoutingProfile
): string | null {
  const clean = modelEfforts.map((e) => e.trim()).filter(Boolean)
  if (clean.length === 0) return null

  const sorted = [...clean].sort((a, b) => rankEffort(a) - rankEffort(b))
  const byExact = (candidates: string[]): string | undefined => {
    for (const c of candidates) {
      const hit = sorted.find((e) => e.toLowerCase() === c)
      if (hit) return hit
    }
    return undefined
  }

  const floorRequired = isEffortFloorRequired(workload, profile, requested)
  const mediumOrAbove = sorted.filter((e) => rankEffort(e) >= EFFORT_RANK.medium)
  const pickFromPool = (pool: string[], candidates: string[], fallback: 'first' | 'last'): string => {
    for (const c of candidates) {
      const hit = pool.find((e) => e.toLowerCase() === c)
      if (hit) return hit
    }
    return fallback === 'first' ? pool[0]! : pool[pool.length - 1]!
  }

  if (requested === 'light') {
    if (floorRequired && mediumOrAbove.length > 0) {
      return pickFromPool(mediumOrAbove, ['medium', 'med', 'high'], 'first')
    }
    return byExact(['low', 'minimal', 'medium', 'med']) ?? sorted[0]!
  }

  if (requested === 'standard') {
    if (profile === 'quality') {
      return byExact(['high', 'medium', 'med']) ?? mediumOrAbove[0] ?? sorted[sorted.length - 1]!
    }
    if (profile === 'saver' && !CODING_FLOOR_WORKLOADS.has(workload)) {
      return byExact(['low', 'medium', 'med']) ?? sorted[0]!
    }
    return byExact(['medium', 'med', 'high']) ?? mediumOrAbove[0] ?? sorted[0]!
  }

  if (requested === 'deep') {
    if (profile === 'saver') {
      return byExact(['medium', 'med', 'high']) ?? sorted[sorted.length - 1]!
    }
    return byExact(['high', 'xhigh', 'extra', 'max', 'medium']) ?? sorted[sorted.length - 1]!
  }

  // requested === 'extreme'
  if (profile === 'saver') {
    return byExact(['high', 'xhigh', 'extra', 'medium']) ?? sorted[sorted.length - 1]!
  }
  return byExact(['xhigh', 'extra', 'max', 'high', 'ultra']) ?? sorted[sorted.length - 1]!
}
