// Run with: node --test mcp/server.test.mjs
// Uses ONLY synthetic, generic model names — never real model ids.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const serverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'server.mjs')
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-router-test-'))
const statePath = path.join(dataDir, 'state.json')

let child
let nextId = 1
const pending = new Map()

const iso = (offsetSec) => new Date(Date.now() + offsetSec * 1000).toISOString()

function windowOf(pct, resetInSec) {
  return { remainingPct: pct, resetsAt: iso(resetInSec), resetsInSec: resetInSec }
}

function pool(poolId, agent, fiveHourPct, weeklyPct, weeklyResetSec = 5 * 24 * 3600) {
  return {
    poolId,
    agent,
    label: poolId,
    source: 'fallback',
    fiveHour: windowOf(fiveHourPct, 3600),
    weekly: windowOf(weeklyPct, weeklyResetSec),
    healthScore: 0,
    status: 'unknown',
    cooldownUntil: null,
    updatedAt: Date.now()
  }
}

function model(agent, id, poolId, efforts, extra = {}) {
  return {
    key: `${agent}::${id}`,
    id,
    label: id,
    agent,
    poolId,
    isDefault: false,
    efforts,
    isWorkerEligible: efforts.length > 0,
    ...extra
  }
}

function seedState(overrides = {}) {
  const state = {
    version: 1,
    profile: 'balanced',
    overrides: {
      frontier: { preferredModelKey: null, excludedModelKeys: [] },
      workhorse: { preferredModelKey: null, excludedModelKeys: [] },
      fast: { preferredModelKey: null, excludedModelKeys: [] }
    },
    pools: [
      // 5h plentiful but weekly nearly exhausted -> tight overall
      pool('codex:default', 'codex', 95, 20),
      // both windows healthy, weekly expiring in 2h -> best
      pool('antigravity:gemini', 'antigravity', 90, 90, 2 * 3600),
      // 5h window critical -> circuit broken
      pool('antigravity:claude-gpt', 'antigravity', 3, 90)
    ],
    models: [
      model('codex', 'provider-a-flagship', 'codex:default', ['low', 'medium', 'high', 'xhigh', 'max'], { isDefault: true }),
      model('codex', 'provider-a-fast', 'codex:default', ['low', 'medium', 'high']),
      model('antigravity', 'provider-b-pro', 'antigravity:gemini', ['low', 'medium', 'high', 'xhigh']),
      model('antigravity', 'provider-b-orchestrator', 'antigravity:gemini', []),
      model('antigravity', 'provider-c-pro', 'antigravity:claude-gpt', ['low', 'medium', 'high'])
    ],
    cooldowns: {},
    logs: [],
    lastProbeAt: null,
    updatedAt: Date.now(),
    ...overrides
  }
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2))
  return state
}

function readState() {
  return JSON.parse(fs.readFileSync(statePath, 'utf8'))
}

function rpc(method, params) {
  const id = nextId++
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 10_000)
    pending.set(id, (msg) => {
      clearTimeout(timer)
      resolve(msg)
    })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
}

async function callTool(name, args = {}) {
  const res = await rpc('tools/call', { name, arguments: args })
  assert.ok(res.result, `no result for ${name}: ${JSON.stringify(res)}`)
  const text = res.result.content[0].text
  let data = text
  try { data = JSON.parse(text) } catch { /* error text */ }
  return { isError: res.result.isError === true, data }
}

before(async () => {
  child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, QUOTA_ROUTER_DATA_DIR: dataDir, QUOTA_ROUTER_DISABLE_LIVE_PROBE: '1' },
    stdio: ['pipe', 'pipe', 'inherit']
  })
  const rl = readline.createInterface({ input: child.stdout })
  rl.on('line', (line) => {
    const msg = JSON.parse(line)
    const cb = pending.get(msg.id)
    if (cb) {
      pending.delete(msg.id)
      cb(msg)
    }
  })
  seedState()
})

after(() => {
  child.stdin.end()
  child.kill()
  fs.rmSync(dataDir, { recursive: true, force: true })
})

test('initialize, notifications, ping and tools/list', async () => {
  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '0' }
  })
  assert.equal(init.result.protocolVersion, '2025-06-18')
  assert.equal(init.result.serverInfo.name, 'quota_router')
  assert.ok(init.result.capabilities.tools)
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
  assert.deepEqual((await rpc('ping')).result, {})
  const list = await rpc('tools/list')
  const names = list.result.tools.map((t) => t.name).sort()
  assert.deepEqual(names, [
    'quota_get_logs',
    'quota_get_routing_context',
    'quota_record_dispatch',
    'quota_report_rate_limit',
    'quota_resolve_effort',
    'quota_update_dispatch'
  ])
  for (const t of list.result.tools) {
    assert.equal(t.inputSchema.type, 'object')
    assert.ok(t.description.length > 20)
  }
  const unknown = await rpc('nope/never')
  assert.equal(unknown.error.code, -32601)
})

test('routing context: dual-window ranking, circuit breaker, worker eligibility', async () => {
  seedState()
  const { data, isError } = await callTool('quota_get_routing_context', { tier: 'workhorse', workload: 'backend' })
  assert.equal(isError, false)
  assert.equal(data.requestedTier, 'workhorse')
  assert.equal(data.effortFloor, 'medium')
  assert.deepEqual(data.circuitBrokenPools, ['antigravity:claude-gpt'])
  const order = data.candidates.map((c) => c.poolId)
  // healthy dual-window pool first, tight-weekly pool second, circuit-broken pool always last.
  assert.deepEqual(order, ['antigravity:gemini', 'codex:default', 'antigravity:claude-gpt'])
  const byId = Object.fromEntries(data.pools.map((p) => [p.poolId, p]))
  assert.equal(byId['antigravity:gemini'].status, 'healthy')
  assert.equal(byId['codex:default'].status, 'tight')
  assert.equal(byId['antigravity:claude-gpt'].status, 'critical')
  assert.ok(byId['antigravity:gemini'].weekly.resetsInSec > 0 && byId['antigravity:gemini'].weekly.resetsInSec <= 2 * 3600)
  const gem = data.candidates[0]
  assert.equal(gem.fiveHourRemainingPct, 90)
  assert.equal(gem.weeklyRemainingPct, 90)
  // meta model (no efforts) is not worker-eligible
  assert.ok(!gem.eligibleModels.some((m) => m.id === 'provider-b-orchestrator'))
  // suggested effort respects the >= medium floor for coding work
  for (const c of data.candidates) {
    for (const m of c.eligibleModels) {
      assert.ok(m.efforts.includes(m.suggestedEffort))
      assert.notEqual(m.suggestedEffort, 'low')
    }
  }
  assert.ok(Array.isArray(data.guidance) && data.guidance.length > 0)
  assert.equal(data.thresholds.criticalQuotaPct, 5)
  assert.equal(data.thresholds.tightQuotaPct, 25)

  // docs workload has no coding floor
  const docs = await callTool('quota_get_routing_context', { tier: 'fast', workload: 'docs' })
  assert.equal(docs.data.effortFloor, 'low')
  assert.equal(docs.data.requestedEffort, 'light')
  const m = docs.data.candidates[1].eligibleModels.find((x) => x.id === 'provider-a-fast')
  assert.equal(m.suggestedEffort, 'low')
})

test('routing context: cooldown breaks a pool; all-broken pools are still returned', async () => {
  const s = seedState()
  s.cooldowns['antigravity:gemini'] = { until: Date.now() + 600_000, reason: 'test' }
  fs.writeFileSync(statePath, JSON.stringify(s))
  const { data } = await callTool('quota_get_routing_context', { tier: 'frontier', workload: 'frontend' })
  assert.deepEqual([...data.circuitBrokenPools].sort(), ['antigravity:claude-gpt', 'antigravity:gemini'])
  assert.equal(data.candidates[0].poolId, 'codex:default')
  assert.equal(data.preferredPoolId, 'codex:default')
  const g = data.pools.find((p) => p.poolId === 'antigravity:gemini')
  assert.equal(g.status, 'cooldown')
  assert.ok(g.cooldownUntil > Date.now())
  assert.equal(data.candidates.at(-1).poolStatus === 'cooldown' || data.candidates.at(-1).poolStatus === 'critical', true)
})

test('routing context: overrides (preferred + excluded) and affinity', async () => {
  const s = seedState()
  s.overrides.frontier.preferredModelKey = 'codex::provider-a-flagship'
  s.overrides.workhorse.excludedModelKeys = ['codex::provider-a-fast']
  fs.writeFileSync(statePath, JSON.stringify(s))

  const f = await callTool('quota_get_routing_context', { tier: 'frontier', workload: 'backend', requestedEffort: 'extreme' })
  assert.equal(f.data.overrides.frontier.preferredModelKey, 'codex::provider-a-flagship')
  assert.equal(f.data.preferredPoolId, 'codex:default')
  const codex = f.data.candidates.find((c) => c.poolId === 'codex:default')
  assert.equal(codex.eligibleModels[0].key, 'codex::provider-a-flagship')
  assert.equal(codex.eligibleModels[0].isPreferredForTier, true)
  assert.equal(codex.eligibleModels[0].suggestedEffort, 'xhigh')
  assert.equal(codex.eligibleModels[1].isPreferredForTier, false)
  assert.ok(codex.affinityBonus > 0, 'reasoning workload gets codex-oriented affinity')

  const w = await callTool('quota_get_routing_context', { tier: 'workhorse', workload: 'research' })
  const all = w.data.candidates.flatMap((c) => c.eligibleModels.map((m) => m.key))
  assert.ok(!all.includes('codex::provider-a-fast'))
  assert.ok(all.includes('codex::provider-a-flagship'))
  const gem = w.data.candidates.find((c) => c.poolId === 'antigravity:gemini')
  assert.ok(gem.affinityBonus > 0, 'research workload gets broad-context affinity')

  const bad = await callTool('quota_get_routing_context', { tier: 'nonsense' })
  assert.equal(bad.isError, true)
})

test('routing context: corrupt or missing state degrades gracefully', async () => {
  fs.writeFileSync(statePath, '{ this is not json')
  const a = await callTool('quota_get_routing_context', { tier: 'fast' })
  assert.equal(a.isError, false)
  assert.deepEqual(a.data.candidates, [])
  fs.rmSync(statePath)
  const b = await callTool('quota_get_routing_context', { tier: 'fast', forceRefresh: true })
  assert.equal(b.isError, false)
  assert.equal(b.data.profile, 'balanced')
})

test('quota_resolve_effort: floor and clamping', async () => {
  seedState()
  const floor = await callTool('quota_resolve_effort', {
    agent: 'codex',
    model: 'provider-a-flagship',
    requestedEffort: 'light',
    workload: 'backend'
  })
  assert.equal(floor.data.resolvedEffort, 'medium')
  assert.equal(floor.data.floorApplied, true)
  assert.deepEqual(floor.data.supportedEfforts, ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.equal(floor.data.requestedEffort, 'light')

  const docs = await callTool('quota_resolve_effort', {
    agent: 'codex',
    model: 'provider-a-flagship',
    requestedEffort: 'light',
    workload: 'docs'
  })
  assert.equal(docs.data.resolvedEffort, 'low')
  assert.equal(docs.data.floorApplied, false)

  const clamp = await callTool('quota_resolve_effort', {
    agent: 'codex',
    model: 'provider-a-fast',
    requestedEffort: 'extreme',
    workload: 'review'
  })
  assert.equal(clamp.data.resolvedEffort, 'high')
  assert.ok(clamp.data.supportedEfforts.includes(clamp.data.resolvedEffort))

  const deep = await callTool('quota_resolve_effort', { agent: 'antigravity', model: 'provider-b-pro', requestedEffort: 'deep', workload: 'debug' })
  assert.equal(deep.data.resolvedEffort, 'high')
  const extreme = await callTool('quota_resolve_effort', { agent: 'antigravity', model: 'provider-b-pro', requestedEffort: 'extreme', workload: 'debug' })
  assert.equal(extreme.data.resolvedEffort, 'xhigh')

  const unknown = await callTool('quota_resolve_effort', { agent: 'codex', model: 'does-not-exist' })
  assert.equal(unknown.isError, true)

  const s = seedState({ profile: 'saver' })
  fs.writeFileSync(statePath, JSON.stringify(s))
  const saver = await callTool('quota_resolve_effort', { agent: 'codex', model: 'provider-a-flagship', requestedEffort: 'light', workload: 'backend' })
  assert.equal(saver.data.resolvedEffort, 'low')
})

test('record / update dispatch lifecycle with duration and rate-limit cooldown', async () => {
  seedState()
  const rec = await callTool('quota_record_dispatch', {
    taskTitle: 'Implement thing',
    agent: 'codex',
    model: 'provider-a-fast',
    resolvedEffort: 'medium',
    tier: 'workhorse',
    workload: 'backend',
    requestedEffort: 'standard',
    routingReason: 'healthy pool, backend affinity',
    runId: 'run_1',
    taskId: 'task_1',
    dispatchId: 'ctx_1',
    terminalId: 'term_1',
    worktree: 'current'
  })
  assert.equal(rec.data.ok, true)
  const e = rec.data.entry
  assert.equal(e.source, 'quota-router')
  assert.equal(e.status, 'dispatched')
  assert.equal(e.poolId, 'codex:default')
  assert.equal(e.modelLabel, 'provider-a-fast')
  assert.equal(e.profile, 'balanced')
  assert.equal(e.endedAt, null)
  assert.equal(readState().logs.length, 1)

  const working = await callTool('quota_update_dispatch', { dispatchId: 'ctx_1', status: 'working' })
  assert.equal(working.data.entry.status, 'working')
  assert.equal(working.data.entry.endedAt, null)

  await new Promise((r) => setTimeout(r, 25))
  const done = await callTool('quota_update_dispatch', { id: e.id, status: 'done', outcomeNote: 'all good' })
  assert.equal(done.data.entry.status, 'done')
  assert.equal(done.data.entry.outcomeNote, 'all good')
  assert.ok(done.data.entry.endedAt >= e.createdAt)
  assert.ok(done.data.entry.durationMs >= 20)
  assert.deepEqual(readState().cooldowns, {})

  const rec2 = await callTool('quota_record_dispatch', {
    taskTitle: 'Second',
    agent: 'antigravity',
    model: 'provider-b-pro',
    routingReason: 'research',
    terminalId: 'term_2'
  })
  const limited = await callTool('quota_update_dispatch', {
    terminalId: 'term_2',
    status: 'failed',
    outcomeNote: '429 quota exhausted',
    rateLimited: true,
    cooldownMinutes: 30
  })
  assert.equal(limited.data.entry.id, rec2.data.entry.id)
  assert.ok(limited.data.entry.durationMs !== null)
  const st = readState()
  const cd = st.cooldowns['antigravity:gemini']
  assert.ok(cd, 'cooldown written for the entry pool')
  const mins = (cd.until - Date.now()) / 60_000
  assert.ok(mins > 28 && mins <= 30)
  assert.equal(st.pools.find((p) => p.poolId === 'antigravity:gemini').status, 'cooldown')

  const missing = await callTool('quota_update_dispatch', { id: 'nope', status: 'done' })
  assert.equal(missing.isError, true)
  const noKey = await callTool('quota_update_dispatch', { status: 'done' })
  assert.equal(noKey.isError, true)
  const invalid = await callTool('quota_record_dispatch', { taskTitle: 'x', agent: 'codex' })
  assert.equal(invalid.isError, true)
})

test('quota_report_rate_limit diverts routing (default 15 minutes)', async () => {
  seedState()
  const r = await callTool('quota_report_rate_limit', { poolId: 'antigravity:gemini', reason: 'HTTP 429' })
  assert.equal(r.data.ok, true)
  const mins = (r.data.cooldownUntil - Date.now()) / 60_000
  assert.ok(mins > 14 && mins <= 15)
  assert.equal(readState().cooldowns['antigravity:gemini'].reason, 'HTTP 429')
  const ctx = await callTool('quota_get_routing_context', { tier: 'workhorse', workload: 'frontend' })
  assert.ok(ctx.data.circuitBrokenPools.includes('antigravity:gemini'))
  assert.notEqual(ctx.data.candidates[0].poolId, 'antigravity:gemini')
})

test('quota_get_logs: filters, limit, stats and 500 cap', async () => {
  const now = Date.now()
  const mk = (i, source, createdAt, extra = {}) => ({
    id: `log_${i}`,
    source,
    createdAt,
    updatedAt: createdAt,
    endedAt: null,
    durationMs: null,
    profile: 'balanced',
    tier: 'workhorse',
    workload: 'backend',
    agent: 'codex',
    poolId: 'codex:default',
    model: 'provider-a-fast',
    modelLabel: 'provider-a-fast',
    requestedEffort: null,
    resolvedEffort: 'medium',
    routingReason: 'seed',
    taskTitle: `t${i}`,
    status: 'done',
    runId: null,
    taskId: null,
    dispatchId: null,
    terminalId: null,
    paneKey: null,
    workspaceId: null,
    worktree: null,
    outcomeNote: null,
    ...extra
  })
  const logs = [
    mk(1, 'quota-router', now - 10 * 24 * 3600_000, { durationMs: 1000 }),
    mk(2, 'manual', now - 3 * 24 * 3600_000, { durationMs: 3000 }),
    mk(3, 'quota-router', now - 3600_000, { durationMs: 2000, poolId: 'antigravity:gemini', agent: 'antigravity' }),
    mk(4, 'manual', now - 60_000)
  ]
  seedState({ logs })

  const all = await callTool('quota_get_logs', {})
  assert.deepEqual(all.data.entries.map((l) => l.id), ['log_4', 'log_3', 'log_2', 'log_1'])
  assert.equal(all.data.stats.totalDispatches, 4)
  assert.equal(all.data.stats.orchestratedCount, 2)
  assert.equal(all.data.stats.manualCount, 2)
  assert.equal(all.data.stats.avgDurationMs, 2000)
  assert.equal(all.data.stats.byPool['codex:default'], 3)

  const week = await callTool('quota_get_logs', { period: 'week' })
  assert.equal(week.data.entries.length, 3)
  assert.equal(week.data.stats.period, 'week')
  const day = await callTool('quota_get_logs', { period: 'day', source: 'quota-router' })
  assert.deepEqual(day.data.entries.map((l) => l.id), ['log_3'])
  const limited = await callTool('quota_get_logs', { limit: 2 })
  assert.equal(limited.data.entries.length, 2)
  assert.equal(limited.data.total, 4)

  // cap at 500 entries
  seedState({ logs: Array.from({ length: 500 }, (_, i) => mk(100 + i, 'manual', now - i)) })
  await callTool('quota_record_dispatch', { taskTitle: 'overflow', agent: 'codex', model: 'provider-a-fast', routingReason: 'cap' })
  const st = readState()
  assert.equal(st.logs.length, 500)
  assert.equal(st.logs.at(-1).taskTitle, 'overflow')
})

function runCliCmd(cliArgs, { env = {}, input } = {}) {
  return spawnSync(process.execPath, [serverPath, '--cli', ...cliArgs], {
    env: { ...process.env, QUOTA_ROUTER_DISABLE_LIVE_PROBE: '1', ...env },
    input,
    encoding: 'utf8',
    windowsHide: true
  })
}

test('--cli fallback mode supports tools, state-path, JSON args, --stdin, and error exits', () => {
  seedState()
  const baseEnv = { QUOTA_ROUTER_DATA_DIR: dataDir }

  const toolsRes = runCliCmd(['tools'], { env: baseEnv })
  assert.equal(toolsRes.status, 0, toolsRes.stderr)
  const toolsJson = JSON.parse(toolsRes.stdout)
  assert.equal(toolsJson.tools.length, 6)

  const ctxRes = runCliCmd(['quota_get_routing_context', JSON.stringify({ tier: 'workhorse', workload: 'backend' })], {
    env: baseEnv
  })
  assert.equal(ctxRes.status, 0, ctxRes.stderr)
  const ctx = JSON.parse(ctxRes.stdout)
  assert.equal(ctx.requestedTier, 'workhorse')
  assert.equal(ctx.preferredPoolId, 'antigravity:gemini')

  const recRes = runCliCmd(['quota_record_dispatch', '--stdin'], {
    env: baseEnv,
    input: JSON.stringify({
      taskTitle: 'WSL CLI dispatch',
      agent: 'codex',
      model: 'provider-a-fast',
      resolvedEffort: 'medium',
      tier: 'workhorse',
      workload: 'backend',
      routingReason: 'cli fallback test',
      dispatchId: 'cli_disp_1'
    })
  })
  assert.equal(recRes.status, 0, recRes.stderr)
  const rec = JSON.parse(recRes.stdout)
  assert.equal(rec.ok, true)
  assert.equal(rec.entry.dispatchId, 'cli_disp_1')

  const updRes = runCliCmd(['quota_update_dispatch', JSON.stringify({ dispatchId: 'cli_disp_1', status: 'done', outcomeNote: 'ok' })], {
    env: baseEnv
  })
  assert.equal(updRes.status, 0, updRes.stderr)
  assert.equal(JSON.parse(updRes.stdout).entry.status, 'done')

  const badTool = runCliCmd(['nonexistent_tool'], { env: baseEnv })
  assert.equal(badTool.status, 1)
  assert.match(badTool.stderr, /Unknown tool/)

  const badJson = runCliCmd(['quota_get_routing_context', '{bad-json'], { env: baseEnv })
  assert.equal(badJson.status, 1)
  assert.match(badJson.stderr, /Invalid JSON/)
})

test('WSL shared-state discovery resolves Windows host state.json via users root', () => {
  const mockUsersRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-router-wsl-users-'))
  try {
    fs.mkdirSync(path.join(mockUsersRoot, 'Public'), { recursive: true })
    const winUserQuotaDir = path.join(mockUsersRoot, 'WinAlice', '.quota-router')
    fs.mkdirSync(winUserQuotaDir, { recursive: true })
    const seeded = {
      version: 1,
      profile: 'saver',
      overrides: {
        frontier: { preferredModelKey: null, excludedModelKeys: [] },
        workhorse: { preferredModelKey: null, excludedModelKeys: [] },
        fast: { preferredModelKey: null, excludedModelKeys: [] }
      },
      pools: [pool('codex:default', 'codex', 88, 77)],
      models: [model('codex', 'provider-a-fast', 'codex:default', ['low', 'medium', 'high'])],
      cooldowns: {},
      logs: [],
      lastProbeAt: Date.now(),
      updatedAt: Date.now()
    }
    const expectedStatePath = path.join(winUserQuotaDir, 'state.json')
    fs.writeFileSync(expectedStatePath, JSON.stringify(seeded, null, 2))

    const env = { ...process.env, QUOTA_ROUTER_WSL_USERS_ROOT: mockUsersRoot, QUOTA_ROUTER_DISABLE_LIVE_PROBE: '1' }
    delete env.QUOTA_ROUTER_DATA_DIR
    delete env.ORCA_ROUTER_DATA_DIR
    delete env.ORCH_ROUTER_DATA_DIR

    const spRes = spawnSync(process.execPath, [serverPath, '--cli', 'state-path'], {
      env,
      encoding: 'utf8',
      windowsHide: true
    })
    assert.equal(spRes.status, 0, spRes.stderr)
    const info = JSON.parse(spRes.stdout)
    assert.equal(info.statePath, expectedStatePath)
    assert.equal(info.isWsl, true)

    const ctxRes = spawnSync(
      process.execPath,
      [serverPath, '--cli', 'quota_get_routing_context', JSON.stringify({ tier: 'fast', workload: 'docs' })],
      { env, encoding: 'utf8', windowsHide: true }
    )
    assert.equal(ctxRes.status, 0, ctxRes.stderr)
    const ctx = JSON.parse(ctxRes.stdout)
    assert.equal(ctx.profile, 'saver')
    assert.equal(ctx.preferredPoolId, 'codex:default')
  } finally {
    fs.rmSync(mockUsersRoot, { recursive: true, force: true })
  }
})
