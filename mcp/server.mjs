#!/usr/bin/env node
// quota_router — zero-dependency stdio MCP server (JSON-RPC 2.0, newline-delimited)
// and one-shot CLI (`--cli <tool> [json]`) for WSL / non-MCP sessions.
//
// Shares persistent state with the Orca plugin worker through
//   ${QUOTA_ROUTER_DATA_DIR || ~/.quota-router}/state.json
// (or /mnt/c/Users/<winUser>/.quota-router/state.json automatically inside WSL)
// using the frozen `RouterState` schema from src/types.ts.
//
// This file intentionally contains NO concrete model ids or provider-generation names:
// every model, effort list and quota pool is discovered live (or read from state.json).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { exec, execFile } from 'node:child_process'
import readline from 'node:readline'

const SERVER_NAME = 'quota_router'
const FALLBACK_VERSION = '0.6.0'
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05']
const PROBE_CACHE_TTL_MS = 15_000
const PROBE_TIMEOUT_MS = 10_000
const MAX_LOGS = 500
const DEFAULT_COOLDOWN_MIN = 15
const EXPIRING_SOON_SEC = 24 * 3600

const TIERS = ['frontier', 'workhorse', 'fast']
const EFFORTS = ['light', 'standard', 'deep', 'extreme']
const WORKLOADS = ['research', 'backend', 'frontend', 'refactor', 'review', 'debug', 'docs', 'general']
const LOG_STATUSES = ['dispatched', 'working', 'waiting', 'blocked', 'done', 'failed', 'stopped']
const TERMINAL_STATUSES = ['done', 'failed', 'stopped']
const CODING_WORKLOADS = ['backend', 'frontend', 'refactor', 'review', 'debug']
const REASONING_AFFINITY = ['backend', 'refactor', 'review', 'debug']
const CONTEXT_AFFINITY = ['frontend', 'research', 'docs']

// Orca effort vocabulary ordering (declared values are discovered live; ranks only order them).
const EFFORT_RANK = { minimal: -1, low: 0, medium: 1, high: 2, xhigh: 3, max: 4, ultra: 5, persistent: 6 }
const ABSTRACT_TARGET_RANK = { light: 0, standard: 1, deep: 2, extreme: 3 }
const SPECIAL_MODE_RANK = 5 // efforts at or above this rank are special modes, never auto-picked

const DEFAULT_THRESHOLDS = {
  criticalQuotaPct: envNumber('QUOTA_ROUTER_CRITICAL_PCT', envNumber('ORCA_ROUTER_CRITICAL_PCT', envNumber('ORCH_ROUTER_CRITICAL_PCT', 5))),
  tightQuotaPct: envNumber('QUOTA_ROUTER_TIGHT_PCT', envNumber('ORCA_ROUTER_TIGHT_PCT', envNumber('ORCH_ROUTER_TIGHT_PCT', 25)))
}

function envNumber(name, fallback) {
  const n = Number(process.env[name])
  return Number.isFinite(n) && n > 0 ? n : fallback
}

// ---------------------------------------------------------------------------
// State persistence (with automatic WSL -> Windows shared-state discovery)
// ---------------------------------------------------------------------------

const WINDOWS_SYSTEM_USER_DIRS = new Set(['public', 'default', 'default user', 'all users', 'defaultapppool'])

function isWslEnvironment() {
  if (process.env.QUOTA_ROUTER_WSL_USERS_ROOT) return true
  if (process.platform !== 'linux') return false
  if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) return true
  try {
    return /microsoft/i.test(fs.readFileSync('/proc/version', 'utf8'))
  } catch {
    return false
  }
}

function getCurrentUsername() {
  try {
    return os.userInfo().username || process.env.USER || ''
  } catch {
    return process.env.USER || ''
  }
}

function listWslWindowsUserDirs() {
  const usersRoot = process.env.QUOTA_ROUTER_WSL_USERS_ROOT || '/mnt/c/Users'
  let entries
  try {
    entries = fs.readdirSync(usersRoot, { withFileTypes: true })
  } catch {
    return []
  }
  const currentUser = getCurrentUsername().toLowerCase()
  const dirs = []
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue
    if (WINDOWS_SYSTEM_USER_DIRS.has(e.name.toLowerCase())) continue
    dirs.push({
      name: e.name,
      fullPath: path.join(usersRoot, e.name),
      isCurrentUser: Boolean(currentUser) && e.name.toLowerCase() === currentUser
    })
  }
  dirs.sort((a, b) => Number(b.isCurrentUser) - Number(a.isCurrentUser) || a.name.localeCompare(b.name))
  return dirs
}

function resolveWslWindowsUserDir() {
  if (!isWslEnvironment()) return null
  const dirs = listWslWindowsUserDirs()
  if (dirs.length === 0) return null

  // 1. Prefer a Windows user dir that already has .quota-router/state.json (current user first, else newest mtime).
  let bestState = null
  for (const d of dirs) {
    const candidate = path.join(d.fullPath, '.quota-router', 'state.json')
    try {
      const st = fs.statSync(candidate)
      if (!st.isFile()) continue
      if (d.isCurrentUser) return d.fullPath
      if (!bestState || st.mtimeMs > bestState.mtimeMs) bestState = { fullPath: d.fullPath, mtimeMs: st.mtimeMs }
    } catch {
      // ignore
    }
  }
  if (bestState) return bestState.fullPath

  // 2. Next prefer an existing .quota-router directory or legacy state file.
  for (const d of dirs) {
    for (const rel of ['.quota-router', path.join('.orca-router', 'state.json'), path.join('.orch-router', 'state.json')]) {
      try {
        fs.statSync(path.join(d.fullPath, rel))
        return d.fullPath
      } catch {
        // ignore
      }
    }
  }

  // 3. Fall back to a same-username Windows home dir if present so Windows and WSL share the same state path from first run.
  const sameUser = dirs.find((d) => d.isCurrentUser)
  return sameUser ? sameUser.fullPath : null
}

function dataDir() {
  const explicit =
    process.env.QUOTA_ROUTER_DATA_DIR ||
    process.env.ORCA_ROUTER_DATA_DIR ||
    process.env.ORCH_ROUTER_DATA_DIR
  if (explicit) return explicit
  const wslWinUser = resolveWslWindowsUserDir()
  if (wslWinUser) return path.join(wslWinUser, '.quota-router')
  return path.join(os.homedir(), '.quota-router')
}

function stateFilePath() {
  return path.join(dataDir(), 'state.json')
}

function emptyOverrides() {
  return {
    frontier: { preferredModelKey: null, excludedModelKeys: [] },
    workhorse: { preferredModelKey: null, excludedModelKeys: [] },
    fast: { preferredModelKey: null, excludedModelKeys: [] }
  }
}

function initialState(now = Date.now()) {
  return {
    version: 1,
    profile: 'balanced',
    overrides: emptyOverrides(),
    pools: [],
    models: [],
    cooldowns: {},
    logs: [],
    lastProbeAt: null,
    updatedAt: now
  }
}

function normalizeState(raw) {
  const base = initialState()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base
  const overrides = emptyOverrides()
  for (const tier of TIERS) {
    const o = raw.overrides && raw.overrides[tier]
    if (o && typeof o === 'object') {
      overrides[tier] = {
        preferredModelKey: typeof o.preferredModelKey === 'string' ? o.preferredModelKey : null,
        excludedModelKeys: Array.isArray(o.excludedModelKeys) ? o.excludedModelKeys.filter((k) => typeof k === 'string') : []
      }
    }
  }
  const cooldowns = {}
  if (raw.cooldowns && typeof raw.cooldowns === 'object') {
    for (const [poolId, c] of Object.entries(raw.cooldowns)) {
      if (c && typeof c.until === 'number') cooldowns[poolId] = { until: c.until, reason: String(c.reason ?? '') }
    }
  }
  return {
    version: 1,
    profile: ['balanced', 'quality', 'saver'].includes(raw.profile) ? raw.profile : 'balanced',
    overrides,
    pools: Array.isArray(raw.pools) ? raw.pools.filter((p) => p && typeof p.poolId === 'string') : [],
    models: Array.isArray(raw.models) ? raw.models.filter((m) => m && typeof m.id === 'string' && typeof m.agent === 'string') : [],
    cooldowns,
    logs: Array.isArray(raw.logs)
      ? raw.logs
          .filter((l) => l && typeof l.id === 'string')
          .map((l) => (l.source === 'orca-router' || l.source === 'orch-router' || l.source === 'orca-orch' ? { ...l, source: 'quota-router' } : l))
      : [],
    lastProbeAt: typeof raw.lastProbeAt === 'number' ? raw.lastProbeAt : null,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : base.updatedAt
  }
}

function loadState() {
  try {
    return normalizeState(JSON.parse(fs.readFileSync(stateFilePath(), 'utf8')))
  } catch {
    if (!process.env.QUOTA_ROUTER_DATA_DIR && !process.env.ORCA_ROUTER_DATA_DIR && !process.env.ORCH_ROUTER_DATA_DIR) {
      const roots = [...new Set([path.dirname(dataDir()), os.homedir()])]
      for (const root of roots) {
        for (const dirName of ['.orca-router', '.orch-router']) {
          try {
            const legacy = path.join(root, dirName, 'state.json')
            return normalizeState(JSON.parse(fs.readFileSync(legacy, 'utf8')))
          } catch {
            // Ignore if legacy state does not exist.
          }
        }
      }
    }
    return initialState()
  }
}

function saveState(state) {
  state.updatedAt = Date.now()
  if (state.logs.length > MAX_LOGS) state.logs = state.logs.slice(state.logs.length - MAX_LOGS)
  const file = stateFilePath()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
  let lastErr = null
  for (let i = 0; i < 5; i++) {
    try {
      fs.renameSync(tmp, file)
      return
    } catch (err) {
      lastErr = err
      const until = Date.now() + 20 * (i + 1)
      while (Date.now() < until) { /* brief sync backoff for Windows rename contention */ }
    }
  }
  try {
    fs.copyFileSync(tmp, file)
    fs.unlinkSync(tmp)
  } catch {
    try { fs.unlinkSync(tmp) } catch { /* ignore */ }
    throw lastErr
  }
}

/** Reload the freshest state, mutate it, recompute pool health and persist atomically. */
function mutateState(fn) {
  const state = loadState()
  const result = fn(state)
  refreshPools(state, Date.now())
  saveState(state)
  return result
}

// ---------------------------------------------------------------------------
// Pool health (dual-window 5h + weekly)
// ---------------------------------------------------------------------------

function emptyWindow() {
  return { remainingPct: null, resetsAt: null, resetsInSec: null }
}

function normalizeWindow(w, now, updatedAt) {
  if (!w || typeof w !== 'object') return emptyWindow()
  let remainingPct = typeof w.remainingPct === 'number' && Number.isFinite(w.remainingPct) ? clamp(w.remainingPct, 0, 100) : null
  let resetsAt = typeof w.resetsAt === 'string' ? w.resetsAt : null
  let resetsInSec = null
  if (resetsAt) {
    const t = Date.parse(resetsAt)
    if (Number.isFinite(t)) {
      resetsInSec = Math.max(0, Math.round((t - now) / 1000))
      // The window already rolled over since this snapshot was taken: capacity is restored.
      if (t <= now && typeof updatedAt === 'number' && updatedAt < t && remainingPct !== null) {
        remainingPct = 100
        resetsAt = null
        resetsInSec = null
      }
    } else {
      resetsAt = null
    }
  } else if (typeof w.resetsInSec === 'number') {
    resetsInSec = Math.max(0, Math.round(w.resetsInSec))
  }
  return { remainingPct, resetsAt, resetsInSec }
}

function computeHealth(fiveHour, weekly, cooldownUntil, now, th) {
  if (cooldownUntil && cooldownUntil > now) return { healthScore: 0, status: 'cooldown' }
  const vals = [fiveHour.remainingPct, weekly.remainingPct].filter((v) => v !== null)
  if (vals.length === 0) return { healthScore: 50, status: 'unknown' }
  const min = Math.min(...vals)
  const avg = vals.reduce((a, b) => a + b, 0) / vals.length
  let score = 0.7 * min + 0.3 * avg
  // Expiring-soon bonus: surplus weekly capacity that is about to reset is "free" to burn now.
  if (
    weekly.remainingPct !== null &&
    weekly.resetsInSec !== null &&
    weekly.resetsInSec < EXPIRING_SOON_SEC &&
    min > th.tightQuotaPct
  ) {
    score += 10 * (weekly.remainingPct / 100) * (1 - weekly.resetsInSec / EXPIRING_SOON_SEC)
  }
  score = Math.round(clamp(score, 0, 100) * 10) / 10
  let status = 'healthy'
  if (min <= th.criticalQuotaPct) status = 'critical'
  else if (min <= th.tightQuotaPct) status = 'tight'
  return { healthScore: score, status }
}

/** Recompute windows/status/score for every pool snapshot; prune expired cooldowns. */
function refreshPools(state, now, th = DEFAULT_THRESHOLDS) {
  for (const [poolId, c] of Object.entries(state.cooldowns)) {
    if (!c || c.until <= now) delete state.cooldowns[poolId]
  }
  state.pools = state.pools.map((p) => {
    const fiveHour = normalizeWindow(p.fiveHour, now, p.updatedAt)
    const weekly = normalizeWindow(p.weekly, now, p.updatedAt)
    const cd = state.cooldowns[p.poolId]
    const cooldownUntil = cd ? cd.until : null
    const { healthScore, status } = computeHealth(fiveHour, weekly, cooldownUntil, now, th)
    return { ...p, fiveHour, weekly, cooldownUntil, healthScore, status }
  })
}

function ensurePoolSnapshot(state, poolId, agent, now) {
  if (state.pools.some((p) => p.poolId === poolId)) return
  state.pools.push({
    poolId,
    agent,
    label: poolId,
    source: 'fallback',
    fiveHour: emptyWindow(),
    weekly: emptyWindow(),
    healthScore: 50,
    status: 'unknown',
    cooldownUntil: null,
    note: 'No telemetry yet',
    updatedAt: now
  })
}

function applyCooldown(state, poolId, minutes, reason, now) {
  const mins = clamp(Number.isFinite(minutes) ? minutes : DEFAULT_COOLDOWN_MIN, 1, 24 * 60)
  const until = now + Math.round(mins * 60_000)
  state.cooldowns[poolId] = { until, reason }
  const model = state.models.find((m) => m.poolId === poolId)
  ensurePoolSnapshot(state, poolId, model ? model.agent : poolId.split(':')[0], now)
  return until
}

// ---------------------------------------------------------------------------
// Effort resolution (clamped to the live model's declared efforts)
// ---------------------------------------------------------------------------

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n))
}

function shiftEffort(effort, delta) {
  const i = clamp(EFFORTS.indexOf(effort) + delta, 0, EFFORTS.length - 1)
  return EFFORTS[i]
}

function defaultRequestedEffort(tier, profile) {
  const base = tier === 'frontier' ? 'deep' : tier === 'workhorse' ? 'standard' : 'light'
  if (profile === 'quality') return shiftEffort(base, 1)
  if (profile === 'saver') return shiftEffort(base, -1)
  return base
}

function effortFloorFor(workload, profile) {
  if (profile === 'saver') return 'low'
  return CODING_WORKLOADS.includes(workload) ? 'medium' : 'low'
}

function pickEffort(supported, targetRank, minRank, abstractIndex) {
  if (!supported.length) return null
  const ranked = supported.map((value, index) => ({ value, index, rank: EFFORT_RANK[value] }))
  const known = ranked.filter((e) => e.rank !== undefined)
  if (known.length === 0) {
    // Entirely custom vocabulary: spread the abstract ladder across the declared (ordered) list.
    const idx = Math.round((clamp(abstractIndex, 0, 3) / 3) * (supported.length - 1))
    return supported[clamp(idx, 0, supported.length - 1)]
  }
  let pool = known.filter((e) => e.rank < SPECIAL_MODE_RANK)
  if (pool.length === 0) pool = known
  const aboveFloor = pool.filter((e) => e.rank >= minRank)
  if (aboveFloor.length > 0) pool = aboveFloor
  let best = null
  for (const e of pool) {
    const dist = Math.abs(e.rank - targetRank)
    if (!best || dist < best.dist || (dist === best.dist && e.rank < best.rank)) best = { ...e, dist }
  }
  return best.value
}

function resolveEffort(supportedEfforts, requestedEffort, workload, profile) {
  const requested = EFFORTS.includes(requestedEffort) ? requestedEffort : 'standard'
  const floor = effortFloorFor(workload, profile)
  const floorRank = EFFORT_RANK[floor]
  const requestedRank = ABSTRACT_TARGET_RANK[requested]
  const targetRank = Math.max(requestedRank, floorRank)
  const idx = Math.max(EFFORTS.indexOf(requested), floorRank)
  const withoutFloor = pickEffort(supportedEfforts, requestedRank, -Infinity, EFFORTS.indexOf(requested))
  const resolved = pickEffort(supportedEfforts, targetRank, floorRank, idx)
  const floorApplied = requestedRank < floorRank && resolved !== null && resolved !== withoutFloor
  return { requested, resolved, floor, floorApplied }
}

// ---------------------------------------------------------------------------
// Live probing: orca models, agy usage, codex session rate limits
// ---------------------------------------------------------------------------

function runCommand(command, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    try {
      exec(command, { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
        if (err && !stdout) return resolve(null)
        resolve(String(stdout))
      })
    } catch {
      resolve(null)
    }
  })
}

function inferPoolId(agent, id = '', label = '') {
  if (agent === 'antigravity') {
    return /claude|gpt|anthropic|openai/i.test(`${id} ${label}`) ? 'antigravity:claude-gpt' : 'antigravity:gemini'
  }
  return `${agent}:default`
}

function runExecFile(file, args, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
        if (err && !stdout) return resolve(null)
        resolve(String(stdout))
      })
    } catch {
      resolve(null)
    }
  })
}

function resolveOrcaCliCandidates() {
  const candidates = []
  if (process.env.ORCA_CLI_COMMAND) candidates.push(process.env.ORCA_CLI_COMMAND)
  candidates.push('orca')
  const wslOrca = path.join(os.homedir(), '.orca', 'cli', 'bin', 'orca')
  if (!candidates.includes(wslOrca)) candidates.push(wslOrca)
  return candidates
}

async function probeModels() {
  let out = null
  for (const cmd of resolveOrcaCliCandidates()) {
    out = await runExecFile(cmd, ['agent', 'models', '--json'])
    if (out && out.includes('{')) break
  }
  if (!out) return null
  try {
    const startIdx = out.indexOf('{')
    if (startIdx < 0) return null
    const json = JSON.parse(out.slice(startIdx))
    const groups = Array.isArray(json.result) ? json.result : Array.isArray(json) ? json : null
    if (!groups) return null
    const models = []
    for (const g of groups) {
      if (!g || typeof g.agent !== 'string' || !Array.isArray(g.models)) continue
      for (const m of g.models) {
        if (!m || typeof m.id !== 'string') continue
        const efforts = (Array.isArray(m.efforts) ? m.efforts : [])
          .map((e) => (typeof e === 'string' ? e : e && typeof e.value === 'string' ? e.value : null))
          .filter(Boolean)
        const label = typeof m.label === 'string' ? m.label : m.id
        const isMetaOrchestrator = /orchestrator/i.test(m.id) || /orchestrator/i.test(label)
        const dm = {
          key: `${g.agent}::${m.id}`,
          id: m.id,
          label,
          agent: g.agent,
          poolId: inferPoolId(g.agent, m.id, label),
          isDefault: m.isDefault === true,
          efforts,
          isWorkerEligible: !isMetaOrchestrator && efforts.length > 0
        }
        if (typeof m.description === 'string') dm.description = m.description
        if (typeof m.defaultEffort === 'string' && m.defaultEffort) dm.defaultEffort = m.defaultEffort
        if (typeof m.supportsFastMode === 'boolean') dm.supportsFastMode = m.supportsFastMode
        models.push(dm)
      }
    }
    return models.length ? models : null
  } catch {
    return null
  }
}

function parseAgyUsage(text, now) {
  const pools = new Map()
  for (const raw of String(text).split(/\r?\n/)) {
    const parts = raw.split(/\t+|\s{2,}/).map((s) => s.trim()).filter(Boolean)
    if (parts.length < 3) continue
    const [name, kind, pctRaw, reset] = parts
    const pct = /^(\d+(?:\.\d+)?)\s*%$/.exec(pctRaw || '')
    if (!pct) continue
    const isFive = /five|5\s*h/i.test(kind)
    const isWeek = /week/i.test(kind)
    if (!isFive && !isWeek) continue
    const poolId = /gemini/i.test(name) ? 'antigravity:gemini' : /claude|gpt/i.test(name) ? 'antigravity:claude-gpt' : null
    if (!poolId) continue
    const snap = pools.get(poolId) || {
      poolId,
      agent: 'antigravity',
      label: name,
      source: 'agy-cli',
      fiveHour: emptyWindow(),
      weekly: emptyWindow(),
      healthScore: 50,
      status: 'unknown',
      cooldownUntil: null,
      updatedAt: now
    }
    const t = reset ? Date.parse(reset) : NaN
    const win = {
      remainingPct: Number(pct[1]),
      resetsAt: Number.isFinite(t) ? new Date(t).toISOString() : null,
      resetsInSec: Number.isFinite(t) ? Math.max(0, Math.round((t - now) / 1000)) : null
    }
    if (isFive) snap.fiveHour = win
    else snap.weekly = win
    pools.set(poolId, snap)
  }
  return [...pools.values()]
}

function listNewestJsonl(root, max) {
  const found = []
  const walk = (dir) => {
    if (found.length >= max) return
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    entries.sort((a, b) => (a.name < b.name ? 1 : -1))
    for (const e of entries) {
      if (found.length >= max) return
      const full = path.join(dir, e.name)
      if (e.isDirectory()) walk(full)
      else if (e.isFile() && e.name.endsWith('.jsonl')) found.push(full)
    }
  }
  walk(root)
  return found
}

function readTail(file, bytes) {
  const fd = fs.openSync(file, 'r')
  try {
    const size = fs.fstatSync(fd).size
    const len = Math.min(size, bytes)
    const buf = Buffer.alloc(len)
    fs.readSync(fd, buf, 0, len, size - len)
    return buf.toString('utf8')
  } finally {
    fs.closeSync(fd)
  }
}

function probeCodexRateLimits(now) {
  const roots = [path.join(os.homedir(), '.codex', 'sessions')]
  const wslWinUser = resolveWslWindowsUserDir()
  if (wslWinUser) roots.push(path.join(wslWinUser, '.codex', 'sessions'))
  const files = []
  for (const root of [...new Set(roots)]) {
    for (const file of listNewestJsonl(root, 8)) {
      try {
        files.push({ file, mtimeMs: fs.statSync(file).mtimeMs })
      } catch {
        // ignore
      }
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (const { file } of files.slice(0, 8)) {
    let tail
    try { tail = readTail(file, 768 * 1024) } catch { continue }
    const lines = tail.split(/\r?\n/)
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"rate_limits"')) continue
      let rl
      try {
        const obj = JSON.parse(lines[i])
        rl = obj && obj.payload && obj.payload.rate_limits
      } catch { continue }
      if (!rl || (!rl.primary && !rl.secondary)) continue
      const toWindow = (w) => {
        if (!w || typeof w.used_percent !== 'number') return null
        const resetMs = typeof w.resets_at === 'number' ? w.resets_at * 1000 : NaN
        if (Number.isFinite(resetMs) && resetMs <= now) {
          return { window: w, win: { remainingPct: 100, resetsAt: null, resetsInSec: null } }
        }
        return {
          window: w,
          win: {
            remainingPct: Math.round(clamp(100 - w.used_percent, 0, 100) * 10) / 10,
            resetsAt: Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : null,
            resetsInSec: Number.isFinite(resetMs) ? Math.max(0, Math.round((resetMs - now) / 1000)) : null
          }
        }
      }
      const snap = {
        poolId: 'codex:default',
        agent: 'codex',
        label: 'Codex',
        source: 'codex-sessions',
        fiveHour: emptyWindow(),
        weekly: emptyWindow(),
        healthScore: 50,
        status: 'unknown',
        cooldownUntil: null,
        updatedAt: now
      }
      for (const w of [toWindow(rl.primary), toWindow(rl.secondary)]) {
        if (!w) continue
        if (typeof w.window.window_minutes === 'number' && w.window.window_minutes > 1440) snap.weekly = w.win
        else snap.fiveHour = w.win
      }
      return snap
    }
  }
  return null
}

const probeState = { lastAttemptMs: 0, inflight: null }

function liveProbeDisabled() {
  return (
    process.env.QUOTA_ROUTER_DISABLE_LIVE_PROBE === '1' ||
    process.env.ORCA_ROUTER_DISABLE_LIVE_PROBE === '1' ||
    process.env.ORCH_ROUTER_DISABLE_LIVE_PROBE === '1'
  )
}

/** Probe live telemetry (cached ~15s) and persist fresh pools/models/lastProbeAt. */
async function maybeProbe(forceRefresh) {
  if (liveProbeDisabled()) return { probed: false, reason: 'live probe disabled' }
  const now = Date.now()
  const current = loadState()
  const freshByState = current.lastProbeAt !== null && now - current.lastProbeAt < PROBE_CACHE_TTL_MS
  const freshByAttempt = now - probeState.lastAttemptMs < PROBE_CACHE_TTL_MS
  if (!forceRefresh && (freshByState || freshByAttempt)) return { probed: false, reason: 'cache fresh' }
  if (probeState.inflight) return probeState.inflight
  probeState.inflight = (async () => {
    probeState.lastAttemptMs = Date.now()
    try {
      const [models, agyText] = await Promise.all([probeModels(), runCommand('agy usage')])
      const t = Date.now()
      const agyPools = agyText ? parseAgyUsage(agyText, t) : []
      let codexPool = null
      try { codexPool = probeCodexRateLimits(t) } catch { /* ignore */ }
      const fresh = [...agyPools, ...(codexPool ? [codexPool] : [])]
      if (!models && fresh.length === 0) return { probed: false, reason: 'probes unavailable' }
      mutateState((state) => {
        if (models) state.models = models
        for (const p of fresh) {
          const i = state.pools.findIndex((x) => x.poolId === p.poolId)
          if (i >= 0) state.pools[i] = p
          else state.pools.push(p)
        }
        for (const m of state.models) ensurePoolSnapshot(state, m.poolId, m.agent, t)
        state.lastProbeAt = t
      })
      return { probed: true, reason: 'ok' }
    } catch (err) {
      return { probed: false, reason: String(err && err.message ? err.message : err) }
    } finally {
      probeState.inflight = null
    }
  })()
  return probeState.inflight
}

// ---------------------------------------------------------------------------
// Routing context
// ---------------------------------------------------------------------------

function buildRoutingContext(state, tier, workload, requestedEffortInput, now) {
  const th = DEFAULT_THRESHOLDS
  const profile = state.profile
  const requestedEffort = EFFORTS.includes(requestedEffortInput) ? requestedEffortInput : defaultRequestedEffort(tier, profile)
  const effortFloor = effortFloorFor(workload, profile)
  const override = state.overrides[tier] || { preferredModelKey: null, excludedModelKeys: [] }
  const excluded = new Set(override.excludedModelKeys)

  const pools = state.pools
  const poolById = new Map(pools.map((p) => [p.poolId, p]))
  const circuitBrokenPools = pools.filter((p) => p.status === 'critical' || p.status === 'cooldown').map((p) => p.poolId)

  const modelsByPool = new Map()
  for (const m of state.models) {
    if (!m.isWorkerEligible || excluded.has(m.key)) continue
    if (!modelsByPool.has(m.poolId)) modelsByPool.set(m.poolId, [])
    modelsByPool.get(m.poolId).push(m)
  }

  const candidates = []
  for (const [poolId, models] of modelsByPool) {
    const pool = poolById.get(poolId)
    const status = pool ? pool.status : 'unknown'
    const agent = pool ? pool.agent : models[0].agent
    let affinityBonus = 0
    const aligned =
      (REASONING_AFFINITY.includes(workload) && agent === 'codex') ||
      (CONTEXT_AFFINITY.includes(workload) && agent === 'antigravity')
    if (aligned) affinityBonus = status === 'healthy' || status === 'unknown' ? 10 : status === 'tight' ? 5 : 0

    const eligibleModels = models
      .map((m) => ({
        key: m.key,
        id: m.id,
        label: m.label,
        ...(m.description ? { description: m.description } : {}),
        isDefault: m.isDefault === true,
        efforts: m.efforts,
        suggestedEffort: m.efforts.length ? resolveEffort(m.efforts, requestedEffort, workload, profile).resolved : null,
        isPreferredForTier: override.preferredModelKey === m.key
      }))
      .sort((a, b) => Number(b.isPreferredForTier) - Number(a.isPreferredForTier) || Number(b.isDefault) - Number(a.isDefault))

    const healthScore = pool ? pool.healthScore : 50
    const hasPreferred = eligibleModels.some((m) => m.isPreferredForTier)
    candidates.push({
      poolId,
      agent,
      poolStatus: status,
      healthScore,
      fiveHourRemainingPct: pool ? pool.fiveHour.remainingPct : null,
      weeklyRemainingPct: pool ? pool.weekly.remainingPct : null,
      weeklyResetsInSec: pool ? pool.weekly.resetsInSec : null,
      fiveHourResetsInSec: pool ? pool.fiveHour.resetsInSec : null,
      affinityBonus,
      effectiveScore: Math.round((healthScore + affinityBonus + (hasPreferred ? 5 : 0)) * 10) / 10,
      eligibleModels
    })
  }
  const broken = new Set(circuitBrokenPools)
  candidates.sort(
    (a, b) =>
      Number(broken.has(a.poolId)) - Number(broken.has(b.poolId)) ||
      b.effectiveScore - a.effectiveScore ||
      (a.poolId < b.poolId ? -1 : 1)
  )

  let preferredPoolId = null
  const prefKey = override.preferredModelKey
  const prefModel = prefKey ? state.models.find((m) => m.key === prefKey && m.isWorkerEligible && !excluded.has(m.key)) : null
  if (prefModel && !broken.has(prefModel.poolId)) preferredPoolId = prefModel.poolId
  else {
    const top = candidates.find((c) => !broken.has(c.poolId)) || candidates[0]
    preferredPoolId = top ? top.poolId : null
  }

  const guidance = [
    'Select {agent, model, effort} yourself from candidates[].eligibleModels; nothing here is pre-decided. Infer relative capability and cost from each model label, description and declared efforts.',
    `Abstract tier "${tier}": frontier = most capable/deepest-reasoning available model, workhorse = strong all-round default, fast = lightest/cheapest/lowest-latency model. If overrides.${tier}.preferredModelKey is set (isPreferredForTier), honor it unless its pool is circuit-broken.`,
    `Never route to a pool listed in circuitBrokenPools (critical <= ${th.criticalQuotaPct}% or cooldown) unless every candidate pool is broken.`,
    `Balance BOTH windows: prefer pools whose 5h AND weekly remaining % are healthy; pools at <= ${th.tightQuotaPct}% are tight, so shift traffic away unless the task needs that pool. A weekly window resetting soon with a large surplus is cheap capacity to spend now.`,
    'Soft affinity only (see affinityBonus): reasoning/codex-oriented pools suit backend/refactor/review/debug; broad-context pools suit frontend/research/docs. Cross-pool fallback is always allowed when quotas tighten.',
    `Effort floor for this workload is "${effortFloor}"${effortFloor === 'medium' ? ' (coding/review work must not run below medium; low is only for ultra-light read-only lookups)' : ''}. Use each model\'s suggestedEffort, or call quota_resolve_effort, so --effort is always one of that model\'s declared efforts.`,
    'After worker-start returns, call quota_record_dispatch; on worker_done/escalation call quota_update_dispatch; on 429/quota exhaustion call quota_report_rate_limit.'
  ]

  return {
    generatedAt: now,
    profile,
    requestedTier: tier,
    workload,
    requestedEffort,
    effortFloor,
    thresholds: th,
    overrides: state.overrides,
    preferredPoolId,
    circuitBrokenPools,
    pools,
    candidates,
    guidance
  }
}

// ---------------------------------------------------------------------------
// Stats
// ---------------------------------------------------------------------------

function periodStart(period, now) {
  if (period === 'day') return now - 24 * 3600_000
  if (period === 'week') return now - 7 * 24 * 3600_000
  return 0
}

function computeStats(logs, period, now) {
  const since = periodStart(period, now)
  const rows = logs.filter((l) => l.createdAt >= since)
  const tally = (key) => {
    const out = {}
    for (const l of rows) {
      const k = key(l)
      if (k) out[k] = (out[k] || 0) + 1
    }
    return out
  }
  const durations = rows.map((l) => l.durationMs).filter((d) => typeof d === 'number')
  return {
    period,
    totalDispatches: rows.length,
    orchestratedCount: rows.filter((l) => l.source === 'quota-router' || l.source === 'orca-router' || l.source === 'orch-router' || l.source === 'orca-orch').length,
    manualCount: rows.filter((l) => l.source === 'manual').length,
    byPool: tally((l) => l.poolId),
    byTier: tally((l) => l.tier),
    byAgent: tally((l) => l.agent),
    byStatus: tally((l) => l.status),
    avgDurationMs: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null
  }
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

class ToolError extends Error {}

function str(args, key, { required = false } = {}) {
  const v = args[key]
  if (v === undefined || v === null || v === '') {
    if (required) throw new ToolError(`Missing required string argument "${key}"`)
    return null
  }
  if (typeof v !== 'string') throw new ToolError(`Argument "${key}" must be a string`)
  return v
}

function oneOf(args, key, allowed, { required = false, fallback = null } = {}) {
  const v = args[key]
  if (v === undefined || v === null || v === '') {
    if (required) throw new ToolError(`Missing required argument "${key}" (one of: ${allowed.join(', ')})`)
    return fallback
  }
  if (!allowed.includes(v)) throw new ToolError(`Invalid "${key}": ${JSON.stringify(v)} (expected one of: ${allowed.join(', ')})`)
  return v
}

const TOOLS = [
  {
    name: 'quota_get_routing_context',
    description:
      'Get the live, model-agnostic routing context for ONE abstract tier + workload: routing profile, UI overrides (preferred/excluded models), quota pools with 5h and weekly remaining % + reset countdowns, circuit-broken pools, ranked candidate pools each with eligible worker models (declared efforts, suggestedEffort, isPreferredForTier) and selection guidance. Call once per planned subtask BEFORE choosing {agent, model, effort}. Probes live models/quotas (cached ~15s) unless forceRefresh is true.',
    inputSchema: {
      type: 'object',
      properties: {
        tier: { type: 'string', enum: TIERS, description: 'Abstract capability tier needed for the subtask.' },
        workload: { type: 'string', enum: WORKLOADS, description: 'Kind of work (default: general).' },
        requestedEffort: { type: 'string', enum: EFFORTS, description: 'Abstract reasoning effort (default derived from tier + profile).' },
        forceRefresh: { type: 'boolean', description: 'Bypass the ~15s probe cache and re-probe live models and quotas.' }
      },
      required: ['tier'],
      additionalProperties: false
    }
  },
  {
    name: 'quota_resolve_effort',
    description:
      'Map an abstract effort (light|standard|deep|extreme) to a concrete --effort value valid for the given live model. Enforces the >= medium floor for coding/review workloads (except the saver profile) and clamps strictly to the efforts the model declares.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: 'Orca agent id, e.g. as found in candidates[].agent.' },
        model: { type: 'string', description: 'Model id as passed to worker-start --model (eligibleModels[].id).' },
        requestedEffort: { type: 'string', enum: EFFORTS, description: 'Abstract effort (default: standard).' },
        workload: { type: 'string', enum: WORKLOADS, description: 'Workload kind (default: general).' }
      },
      required: ['agent', 'model'],
      additionalProperties: false
    }
  },
  {
    name: 'quota_record_dispatch',
    description:
      'Record a worker you just started via `orca orchestration worker-start` in the shared routing work log so the Orca plugin UI shows it. Call right after worker-start returns its receipt (runId, taskId, dispatchId, terminalId). Keep routingReason <= 120 chars.',
    inputSchema: {
      type: 'object',
      properties: {
        taskTitle: { type: 'string' },
        agent: { type: 'string' },
        model: { type: 'string' },
        resolvedEffort: { type: 'string', description: 'The exact --effort value passed to worker-start.' },
        tier: { type: 'string', enum: TIERS },
        workload: { type: 'string', enum: WORKLOADS },
        requestedEffort: { type: 'string', enum: EFFORTS },
        routingReason: { type: 'string', description: 'Concise reason for this routing decision (<= 120 chars).' },
        runId: { type: 'string' },
        taskId: { type: 'string' },
        dispatchId: { type: 'string' },
        terminalId: { type: 'string' },
        workspaceId: { type: 'string' },
        worktree: { type: 'string' }
      },
      required: ['taskTitle', 'agent', 'model', 'routingReason'],
      additionalProperties: false
    }
  },
  {
    name: 'quota_update_dispatch',
    description:
      'Update a recorded dispatch (match by id, dispatchId or terminalId). Terminal statuses (done|failed|stopped) set endedAt and durationMs. With rateLimited=true the worker\'s pool is also put into cooldown so later routing diverts away.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Log entry id returned by quota_record_dispatch.' },
        dispatchId: { type: 'string' },
        terminalId: { type: 'string' },
        status: { type: 'string', enum: LOG_STATUSES },
        outcomeNote: { type: 'string' },
        rateLimited: { type: 'boolean', description: 'True if the worker hit a 429 / quota exhaustion.' },
        cooldownMinutes: { type: 'number', description: 'Cooldown length when rateLimited (default 15).' }
      },
      required: ['status'],
      additionalProperties: false
    }
  },
  {
    name: 'quota_report_rate_limit',
    description:
      'Mark a quota pool as rate-limited (circuit-breaker cooldown) so subsequent quota_get_routing_context calls immediately route away from it. Default cooldown is 15 minutes.',
    inputSchema: {
      type: 'object',
      properties: {
        poolId: { type: 'string', description: 'Pool id from pools[].poolId / candidates[].poolId.' },
        reason: { type: 'string' },
        cooldownMinutes: { type: 'number', description: 'Default 15.' }
      },
      required: ['poolId', 'reason'],
      additionalProperties: false
    }
  },
  {
    name: 'quota_get_logs',
    description: 'Return recent routing work-log entries (newest first) plus an aggregate RoutingStats summary for the period.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max entries (default 50, max 500).' },
        source: { type: 'string', enum: ['quota-router', 'manual', 'all'], description: 'Default: all.' },
        period: { type: 'string', enum: ['day', 'week', 'all'], description: 'Default: all.' }
      },
      additionalProperties: false
    }
  }
]

const HANDLERS = {
  async quota_get_routing_context(args) {
    const tier = oneOf(args, 'tier', TIERS, { required: true })
    const workload = oneOf(args, 'workload', WORKLOADS, { fallback: 'general' })
    const requestedEffort = oneOf(args, 'requestedEffort', EFFORTS)
    await maybeProbe(args.forceRefresh === true)
    const state = loadState()
    const now = Date.now()
    refreshPools(state, now)
    return buildRoutingContext(state, tier, workload, requestedEffort, now)
  },

  async quota_resolve_effort(args) {
    const agent = str(args, 'agent', { required: true })
    const model = str(args, 'model', { required: true })
    const requested = oneOf(args, 'requestedEffort', EFFORTS, { fallback: 'standard' })
    const workload = oneOf(args, 'workload', WORKLOADS, { fallback: 'general' })
    let state = loadState()
    let found = state.models.find((m) => m.agent === agent && m.id === model)
    if (!found && !liveProbeDisabled()) {
      await maybeProbe(false)
      state = loadState()
      found = state.models.find((m) => m.agent === agent && m.id === model)
    }
    if (!found) {
      throw new ToolError(
        `Unknown model "${model}" for agent "${agent}". Use a model id from quota_get_routing_context candidates[].eligibleModels[].id.`
      )
    }
    const supportedEfforts = found.efforts || []
    const r = resolveEffort(supportedEfforts, requested, workload, state.profile)
    return {
      agent,
      model,
      requestedEffort: requested,
      resolvedEffort: r.resolved,
      supportedEfforts,
      floorApplied: r.floorApplied
    }
  },

  async quota_record_dispatch(args) {
    const taskTitle = str(args, 'taskTitle', { required: true })
    const agent = str(args, 'agent', { required: true })
    const model = str(args, 'model', { required: true })
    const routingReason = str(args, 'routingReason', { required: true })
    const tier = oneOf(args, 'tier', TIERS)
    const workload = oneOf(args, 'workload', WORKLOADS)
    const requestedEffort = oneOf(args, 'requestedEffort', EFFORTS)
    const resolvedEffort = str(args, 'resolvedEffort')
    const now = Date.now()
    const entry = mutateState((state) => {
      const m = state.models.find((x) => x.agent === agent && x.id === model)
      const e = {
        id: `qr_${now.toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
        source: 'quota-router',
        createdAt: now,
        updatedAt: now,
        endedAt: null,
        durationMs: null,
        profile: state.profile,
        tier,
        workload,
        agent,
        poolId: m ? m.poolId : inferPoolId(agent, model, ''),
        model,
        modelLabel: m ? m.label : null,
        requestedEffort,
        resolvedEffort,
        routingReason,
        taskTitle,
        status: 'dispatched',
        runId: str(args, 'runId'),
        taskId: str(args, 'taskId'),
        dispatchId: str(args, 'dispatchId'),
        terminalId: str(args, 'terminalId'),
        paneKey: null,
        workspaceId: str(args, 'workspaceId'),
        worktree: str(args, 'worktree'),
        outcomeNote: null
      }
      state.logs.push(e)
      ensurePoolSnapshot(state, e.poolId, agent, now)
      return e
    })
    return { ok: true, entry }
  },

  async quota_update_dispatch(args) {
    const status = oneOf(args, 'status', LOG_STATUSES, { required: true })
    const id = str(args, 'id')
    const dispatchId = str(args, 'dispatchId')
    const terminalId = str(args, 'terminalId')
    if (!id && !dispatchId && !terminalId) throw new ToolError('Provide at least one of "id", "dispatchId" or "terminalId".')
    const outcomeNote = str(args, 'outcomeNote')
    const rateLimited = args.rateLimited === true
    const cooldownMinutes = typeof args.cooldownMinutes === 'number' ? args.cooldownMinutes : DEFAULT_COOLDOWN_MIN
    const now = Date.now()
    return mutateState((state) => {
      let entry = null
      for (let i = state.logs.length - 1; i >= 0 && !entry; i--) {
        const l = state.logs[i]
        if ((id && l.id === id) || (dispatchId && l.dispatchId === dispatchId) || (terminalId && l.terminalId === terminalId)) entry = l
      }
      if (!entry) throw new ToolError('No matching dispatch log entry found.')
      entry.status = status
      entry.updatedAt = now
      if (outcomeNote !== null) entry.outcomeNote = outcomeNote
      if (TERMINAL_STATUSES.includes(status)) {
        entry.endedAt = now
        entry.durationMs = Math.max(0, now - entry.createdAt)
      }
      let cooldownUntil = null
      if (rateLimited) {
        cooldownUntil = applyCooldown(state, entry.poolId, cooldownMinutes, outcomeNote || `Rate limited (${entry.agent})`, now)
      }
      return { ok: true, entry, cooldownUntil }
    })
  },

  async quota_report_rate_limit(args) {
    const poolId = str(args, 'poolId', { required: true })
    const reason = str(args, 'reason', { required: true })
    const minutes = typeof args.cooldownMinutes === 'number' && args.cooldownMinutes > 0 ? args.cooldownMinutes : DEFAULT_COOLDOWN_MIN
    const now = Date.now()
    return mutateState((state) => {
      const until = applyCooldown(state, poolId, minutes, reason, now)
      return { ok: true, poolId, cooldownUntil: until, cooldownMinutes: clamp(minutes, 1, 1440), reason }
    })
  },

  async quota_get_logs(args) {
    const source = oneOf(args, 'source', ['quota-router', 'manual', 'all'], { fallback: 'all' })
    const period = oneOf(args, 'period', ['day', 'week', 'all'], { fallback: 'all' })
    const limit = clamp(typeof args.limit === 'number' && args.limit > 0 ? Math.floor(args.limit) : 50, 1, MAX_LOGS)
    const state = loadState()
    const now = Date.now()
    const since = periodStart(period, now)
    const filtered = state.logs
      .filter((l) => l.createdAt >= since && (source === 'all' || l.source === source))
      .sort((a, b) => b.createdAt - a.createdAt)
    return {
      period,
      source,
      total: filtered.length,
      entries: filtered.slice(0, limit),
      stats: computeStats(state.logs, period, now)
    }
  }
}

async function callTool(name, args) {
  const handler = HANDLERS[name]
  if (!handler) return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true }
  try {
    const result = await handler(args && typeof args === 'object' ? args : {})
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
  } catch (err) {
    const msg = err instanceof ToolError ? err.message : `Internal error: ${err && err.message ? err.message : String(err)}`
    return { content: [{ type: 'text', text: msg }], isError: true }
  }
}

// ---------------------------------------------------------------------------
// JSON-RPC / MCP stdio transport
// ---------------------------------------------------------------------------

function serverVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : FALLBACK_VERSION
  } catch {
    return FALLBACK_VERSION
  }
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } }
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.method !== 'string') {
    // Responses from the client (no method) are ignored; malformed requests get an error.
    if (msg && typeof msg === 'object' && !Array.isArray(msg) && ('result' in msg || 'error' in msg)) return null
    return rpcError(msg && msg.id, -32600, 'Invalid Request')
  }
  const isNotification = msg.id === undefined || msg.id === null
  const { method, params } = msg
  try {
    switch (method) {
      case 'initialize': {
        const asked = params && params.protocolVersion
        const protocolVersion = SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0]
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: SERVER_NAME, version: serverVersion() },
            instructions:
              'Model-agnostic quota router. Call quota_get_routing_context per subtask, pick {agent, model, effort} from the live candidates, dispatch with `orca orchestration worker-start`, then log it with quota_record_dispatch.'
          }
        }
      }
      case 'ping':
        return isNotification ? null : { jsonrpc: '2.0', id: msg.id, result: {} }
      case 'tools/list':
        return { jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } }
      case 'tools/call': {
        if (!params || typeof params.name !== 'string') return rpcError(msg.id, -32602, 'tools/call requires params.name')
        const result = await callTool(params.name, params.arguments)
        return { jsonrpc: '2.0', id: msg.id, result }
      }
      case 'resources/list':
        return { jsonrpc: '2.0', id: msg.id, result: { resources: [] } }
      case 'prompts/list':
        return { jsonrpc: '2.0', id: msg.id, result: { prompts: [] } }
      default:
        if (method.startsWith('notifications/') || isNotification) return null
        return rpcError(msg.id, -32601, `Method not found: ${method}`)
    }
  } catch (err) {
    return isNotification ? null : rpcError(msg.id, -32603, `Internal error: ${err && err.message ? err.message : String(err)}`)
  }
}

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`)
}

async function processLine(line) {
  const text = line.trim()
  if (!text || /^content-length:/i.test(text)) return
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    send(rpcError(null, -32700, 'Parse error'))
    return
  }
  if (Array.isArray(parsed)) {
    const out = []
    for (const m of parsed) {
      const r = await handleMessage(m)
      if (r) out.push(r)
    }
    if (out.length) send(out)
    return
  }
  const res = await handleMessage(parsed)
  if (res) send(res)
}

function readAllStdin() {
  return new Promise((resolve, reject) => {
    const chunks = []
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => chunks.push(chunk))
    process.stdin.on('end', () => resolve(chunks.join('')))
    process.stdin.on('error', reject)
  })
}

async function runCli(cliArgs) {
  const cmd = cliArgs[0]
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    process.stdout.write(
      [
        `quota-router CLI v${serverVersion()} (zero-dependency fallback for WSL / non-MCP sessions)`,
        '',
        'Usage:',
        '  node quota-router-cli.mjs --cli <tool_name> [json_args]',
        '  node quota-router-cli.mjs --cli <tool_name> --stdin',
        '  node quota-router-cli.mjs --cli tools',
        '  node quota-router-cli.mjs --cli state-path',
        '',
        `Tools: ${TOOLS.map((t) => t.name).join(', ')}`
      ].join('\n') + '\n'
    )
    return 0
  }

  if (cmd === 'tools') {
    process.stdout.write(`${JSON.stringify({ tools: TOOLS.map((t) => ({ name: t.name, description: t.description })) }, null, 2)}\n`)
    return 0
  }

  if (cmd === 'state-path') {
    process.stdout.write(`${JSON.stringify({ statePath: stateFilePath(), dataDir: dataDir(), isWsl: isWslEnvironment() }, null, 2)}\n`)
    return 0
  }

  const handler = HANDLERS[cmd]
  if (!handler) {
    process.stderr.write(`[${SERVER_NAME}] Unknown tool: ${cmd}\nAvailable tools: ${TOOLS.map((t) => t.name).join(', ')}\n`)
    return 1
  }

  let rawJson = ''
  const rest = cliArgs.slice(1)
  if (rest[0] === '--stdin' || rest[0] === '-') {
    rawJson = (await readAllStdin()).trim()
  } else if (rest.length > 0) {
    rawJson = rest.join(' ').trim()
  } else if (!process.stdin.isTTY) {
    rawJson = (await readAllStdin()).trim()
  }

  let parsedArgs = {}
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        process.stderr.write(`[${SERVER_NAME}] Tool arguments must be a JSON object.\n`)
        return 1
      }
      parsedArgs = parsed
    } catch (err) {
      process.stderr.write(`[${SERVER_NAME}] Invalid JSON arguments: ${err && err.message ? err.message : String(err)}\n`)
      return 1
    }
  }

  try {
    const result = await handler(parsedArgs)
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return 0
  } catch (err) {
    const msg = err instanceof ToolError ? err.message : `Internal error: ${err && err.message ? err.message : String(err)}`
    process.stderr.write(`[${SERVER_NAME}] ${msg}\n`)
    return 1
  }
}

function main() {
  const argv = process.argv.slice(2)
  if (argv[0] === '--cli') {
    runCli(argv.slice(1))
      .then((code) => process.exit(code))
      .catch((err) => {
        process.stderr.write(`[${SERVER_NAME}] ${err && err.stack ? err.stack : err}\n`)
        process.exit(1)
      })
    return
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  // Serialize message handling so state read-modify-write cycles never interleave.
  let chain = Promise.resolve()
  rl.on('line', (line) => {
    chain = chain.then(() => processLine(line)).catch((err) => {
      process.stderr.write(`[${SERVER_NAME}] ${err && err.stack ? err.stack : err}\n`)
    })
  })
  rl.on('close', () => {
    chain.finally(() => process.exit(0))
  })
}

main()
