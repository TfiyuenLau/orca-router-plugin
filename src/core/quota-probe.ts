import { execFile } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_THRESHOLDS,
  type PoolCooldown,
  type PoolHealthStatus,
  type QuotaPoolSnapshot,
  type QuotaWindow,
  type RouterThresholds
} from '../types.ts'

const FIVE_HOUR_EXPIRY_BONUS_SEC = 90 * 60
const WEEKLY_EXPIRY_BONUS_SEC = 24 * 60 * 60

function normalizeResetTimestamp(raw: unknown, nowMs: number): {
  resetsAt: string | null
  resetsInSec: number | null
} {
  if (raw === null || raw === undefined || raw === '') {
    return { resetsAt: null, resetsInSec: null }
  }
  let ms = NaN
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    ms = raw < 1e12 ? raw * 1000 : raw
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return { resetsAt: null, resetsInSec: null }
    const asNum = Number(trimmed)
    if (Number.isFinite(asNum) && asNum > 1e8) {
      ms = asNum < 1e12 ? asNum * 1000 : asNum
    } else {
      ms = Date.parse(trimmed)
    }
  }
  if (!Number.isFinite(ms) || ms <= 86_400_000 * 365) {
    return { resetsAt: null, resetsInSec: null }
  }
  return {
    resetsAt: new Date(ms).toISOString(),
    resetsInSec: Math.max(0, Math.round((ms - nowMs) / 1000))
  }
}

function makeWindow(remainingPct: number | null, rawReset: unknown, nowMs: number): QuotaWindow {
  const clamped =
    typeof remainingPct === 'number' && Number.isFinite(remainingPct)
      ? Math.max(0, Math.min(100, Math.round(remainingPct)))
      : null
  const { resetsAt, resetsInSec } = normalizeResetTimestamp(rawReset, nowMs)
  return { remainingPct: clamped, resetsAt, resetsInSec }
}

export function computeDualWindowHealth(
  fiveHour: QuotaWindow,
  weekly: QuotaWindow,
  cooldownUntil: number | null,
  thresholds: RouterThresholds = DEFAULT_THRESHOLDS,
  nowMs = Date.now()
): { healthScore: number; status: PoolHealthStatus } {
  if (cooldownUntil !== null && cooldownUntil > nowMs) {
    return { healthScore: 0, status: 'cooldown' }
  }

  const fPct = fiveHour.remainingPct
  const wPct = weekly.remainingPct
  const values = [fPct, wPct].filter((v): v is number => v !== null)
  if (values.length === 0) {
    return { healthScore: 50, status: 'unknown' }
  }

  const minPct = Math.min(...values)
  const avgPct = values.reduce((sum, v) => sum + v, 0) / values.length
  const status: PoolHealthStatus =
    minPct <= thresholds.criticalQuotaPct
      ? 'critical'
      : minPct <= thresholds.tightQuotaPct
        ? 'tight'
        : 'healthy'

  let score = 0.7 * minPct + 0.3 * avgPct

  // Encourage spending abundant capacity that is about to reset (matches mcp/server.mjs).
  if (
    weekly.remainingPct !== null &&
    weekly.resetsInSec !== null &&
    weekly.resetsInSec <= WEEKLY_EXPIRY_BONUS_SEC &&
    minPct > thresholds.tightQuotaPct
  ) {
    score += 10 * (weekly.remainingPct / 100) * (1 - weekly.resetsInSec / WEEKLY_EXPIRY_BONUS_SEC)
  }
  if (
    fPct !== null &&
    fPct >= 50 &&
    fiveHour.resetsInSec !== null &&
    fiveHour.resetsInSec <= FIVE_HOUR_EXPIRY_BONUS_SEC &&
    minPct > thresholds.tightQuotaPct
  ) {
    score += 5 * (fPct / 100) * (1 - fiveHour.resetsInSec / FIVE_HOUR_EXPIRY_BONUS_SEC)
  }

  return {
    healthScore: Math.round(Math.max(0, Math.min(100, score)) * 10) / 10,
    status
  }
}

export function parseAgyUsageText(
  text: string,
  thresholds: RouterThresholds = DEFAULT_THRESHOLDS,
  nowMs = Date.now(),
  cooldowns?: Record<string, PoolCooldown>
): QuotaPoolSnapshot[] {
  if (!text || typeof text !== 'string') return []
  const buckets = new Map<
    string,
    { label: string; fiveHour: QuotaWindow | null; weekly: QuotaWindow | null }
  >()

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const cols = line.split('\t').map((c) => c.trim())
    if (cols.length < 3) continue
    const [group, windowLabel, pctRaw, resetRaw] = cols
    const pctMatch = /^(\d+(?:\.\d+)?)%$/.exec(pctRaw)
    if (!pctMatch) continue
    const pct = Number(pctMatch[1])

    const isClaudeGpt = /claude|gpt|openai/i.test(group)
    const isGemini = /gemini/i.test(group)
    if (!isClaudeGpt && !isGemini) continue

    const poolId = isClaudeGpt ? 'antigravity:claude-gpt' : 'antigravity:gemini'
    const label = isClaudeGpt ? 'AGY Claude & GPT' : 'AGY Gemini'
    const bucket = buckets.get(poolId) ?? { label, fiveHour: null, weekly: null }
    const window = makeWindow(pct, resetRaw, nowMs)

    if (/five\s*hour|5h/i.test(windowLabel)) {
      bucket.fiveHour = window
    } else if (/weekly|7d|week/i.test(windowLabel)) {
      bucket.weekly = window
    } else {
      continue
    }
    buckets.set(poolId, bucket)
  }

  const results: QuotaPoolSnapshot[] = []
  for (const [poolId, bucket] of buckets.entries()) {
    const fiveHour = bucket.fiveHour ?? makeWindow(null, null, nowMs)
    const weekly = bucket.weekly ?? makeWindow(null, null, nowMs)
    const rawCooldown = cooldowns?.[poolId]?.until ?? null
    const cooldownUntil = rawCooldown && rawCooldown > nowMs ? rawCooldown : null
    const { healthScore, status } = computeDualWindowHealth(
      fiveHour,
      weekly,
      cooldownUntil,
      thresholds,
      nowMs
    )
    results.push({
      poolId,
      agent: 'antigravity',
      label: bucket.label,
      source: 'agy-cli',
      fiveHour,
      weekly,
      healthScore,
      status,
      cooldownUntil,
      updatedAt: nowMs
    })
  }
  return results
}

function extractRemainingPct(winObj: Record<string, unknown> | null | undefined): number | null {
  if (!winObj || typeof winObj !== 'object') return null
  if (typeof winObj.remainingPct === 'number') return winObj.remainingPct
  if (typeof winObj.remainingPercent === 'number') return winObj.remainingPercent
  if (typeof winObj.remaining_percent === 'number') return winObj.remaining_percent
  if (typeof winObj.usedPercent === 'number') return 100 - winObj.usedPercent
  if (typeof winObj.used_percent === 'number') return 100 - winObj.used_percent
  return null
}

function extractResetRaw(winObj: Record<string, unknown> | null | undefined): unknown {
  if (!winObj || typeof winObj !== 'object') return null
  return winObj.resetsAt ?? winObj.resets_at ?? winObj.resetAt ?? winObj.reset_at ?? null
}

function findRateLimitSnapshot(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  if (obj.rate_limits && typeof obj.rate_limits === 'object') {
    return obj.rate_limits as Record<string, unknown>
  }
  if (obj.rateLimits && typeof obj.rateLimits === 'object') {
    return obj.rateLimits as Record<string, unknown>
  }
  if (obj.payload && typeof obj.payload === 'object') {
    const inner = findRateLimitSnapshot(obj.payload)
    if (inner) return inner
  }
  if (obj.info && typeof obj.info === 'object') {
    const inner = findRateLimitSnapshot(obj.info)
    if (inner) return inner
  }
  if (obj.result && typeof obj.result === 'object') {
    const inner = findRateLimitSnapshot(obj.result)
    if (inner) return inner
  }
  if (obj.rateLimitsByLimitId && typeof obj.rateLimitsByLimitId === 'object') {
    const map = obj.rateLimitsByLimitId as Record<string, unknown>
    const first = Object.values(map).find((v) => v && typeof v === 'object')
    if (first) return first as Record<string, unknown>
  }
  if (
    obj.fiveHour ||
    obj.five_hour ||
    obj.weekly ||
    obj.seven_day ||
    obj.sevenDay ||
    obj.primary ||
    obj.secondary
  ) {
    return obj
  }
  return null
}

export function parseCodexRateLimits(
  raw: unknown,
  thresholds: RouterThresholds = DEFAULT_THRESHOLDS,
  nowMs = Date.now(),
  cooldownUntilRaw: number | null = null,
  source = 'codex-sessions'
): QuotaPoolSnapshot | null {
  const snap = findRateLimitSnapshot(raw)
  if (!snap) return null

  const fiveRaw = (snap.fiveHour ?? snap.five_hour ?? snap.primary) as
    | Record<string, unknown>
    | undefined
  const weekRaw = (snap.weekly ?? snap.sevenDay ?? snap.seven_day ?? snap.secondary) as
    | Record<string, unknown>
    | undefined

  if (!fiveRaw && !weekRaw) return null

  const fiveHour = makeWindow(extractRemainingPct(fiveRaw), extractResetRaw(fiveRaw), nowMs)
  const weekly = makeWindow(extractRemainingPct(weekRaw), extractResetRaw(weekRaw), nowMs)
  if (fiveHour.remainingPct === null && weekly.remainingPct === null) return null

  const cooldownUntil = cooldownUntilRaw && cooldownUntilRaw > nowMs ? cooldownUntilRaw : null
  const { healthScore, status } = computeDualWindowHealth(
    fiveHour,
    weekly,
    cooldownUntil,
    thresholds,
    nowMs
  )
  return {
    poolId: 'codex:default',
    agent: 'codex',
    label: 'Codex',
    source,
    fiveHour,
    weekly,
    healthScore,
    status,
    cooldownUntil,
    updatedAt: nowMs
  }
}

export function resolveAgyCommand(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AGY_CLI_PATH?.trim()) return env.AGY_CLI_PATH.trim()
  const home = env.USERPROFILE || env.HOME || os.homedir()
  if (process.platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    const candidate = path.join(localAppData, 'agy', 'bin', 'agy.exe')
    if (existsSync(candidate)) return candidate
  } else {
    const candidate = path.join(home, '.local', 'bin', 'agy')
    if (existsSync(candidate)) return candidate
  }
  return 'agy'
}

export function probeAgyQuotas(options?: {
  agyPath?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  thresholds?: RouterThresholds
  nowMs?: number
  cooldowns?: Record<string, PoolCooldown>
}): Promise<QuotaPoolSnapshot[]> {
  const cmd = options?.agyPath || resolveAgyCommand(options?.env)
  const timeoutMs = options?.timeoutMs ?? 12_000
  const thresholds = options?.thresholds ?? DEFAULT_THRESHOLDS
  const nowMs = options?.nowMs ?? Date.now()

  return new Promise((resolve) => {
    try {
      execFile(
        cmd,
        ['usage'],
        { timeout: timeoutMs, windowsHide: true, maxBuffer: 256 * 1024 },
        (err, stdout) => {
          if (err || !stdout) {
            resolve([])
            return
          }
          resolve(parseAgyUsageText(stdout, thresholds, nowMs, options?.cooldowns))
        }
      )
    } catch {
      resolve([])
    }
  })
}

async function collectJsonlFiles(dir: string, out: Array<{ path: string; mtimeMs: number }>): Promise<void> {
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      await collectJsonlFiles(full, out)
    } else if (entry.name.endsWith('.jsonl')) {
      try {
        const stat = await fs.stat(full)
        out.push({ path: full, mtimeMs: stat.mtimeMs })
      } catch {
        // Ignore vanished files
      }
    }
  }
}

export async function probeCodexQuotas(options?: {
  homeDir?: string
  thresholds?: RouterThresholds
  nowMs?: number
  cooldowns?: Record<string, PoolCooldown>
}): Promise<QuotaPoolSnapshot> {
  const nowMs = options?.nowMs ?? Date.now()
  const thresholds = options?.thresholds ?? DEFAULT_THRESHOLDS
  const cooldownRaw = options?.cooldowns?.['codex:default']?.until ?? null
  const cooldownUntil = cooldownRaw && cooldownRaw > nowMs ? cooldownRaw : null
  const sessionsDir = path.join(options?.homeDir || os.homedir(), '.codex', 'sessions')

  const files: Array<{ path: string; mtimeMs: number }> = []
  await collectJsonlFiles(sessionsDir, files)
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)

  for (const fileInfo of files.slice(0, 8)) {
    try {
      const content = await fs.readFile(fileInfo.path, 'utf8')
      const lines = content.split(/\r?\n/)
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]?.trim()
        if (!line || !line.includes('rate_limit') && !line.includes('rateLimit')) continue
        const parsed = JSON.parse(line) as unknown
        const snapshot = parseCodexRateLimits(
          parsed,
          thresholds,
          nowMs,
          cooldownUntil,
          'codex-sessions'
        )
        if (snapshot) return snapshot
      }
    } catch {
      // Skip unreadable/malformed session files
    }
  }

  const empty = makeWindow(null, null, nowMs)
  const { healthScore, status } = computeDualWindowHealth(
    empty,
    empty,
    cooldownUntil,
    thresholds,
    nowMs
  )
  return {
    poolId: 'codex:default',
    agent: 'codex',
    label: 'Codex',
    source: 'fallback',
    fiveHour: empty,
    weekly: empty,
    healthScore,
    status,
    cooldownUntil,
    note: 'No recent Codex session rate-limit telemetry found yet.',
    updatedAt: nowMs
  }
}

export async function probeAllQuotas(options?: {
  thresholds?: RouterThresholds
  cooldowns?: Record<string, PoolCooldown>
  nowMs?: number
  env?: NodeJS.ProcessEnv
  homeDir?: string
}): Promise<QuotaPoolSnapshot[]> {
  const nowMs = options?.nowMs ?? Date.now()
  const thresholds = options?.thresholds ?? DEFAULT_THRESHOLDS
  const [agyPools, codexPool] = await Promise.all([
    probeAgyQuotas({
      thresholds,
      cooldowns: options?.cooldowns,
      nowMs,
      env: options?.env
    }),
    probeCodexQuotas({
      thresholds,
      cooldowns: options?.cooldowns,
      nowMs,
      homeDir: options?.homeDir
    })
  ])
  return [...agyPools, codexPool]
}
