// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import { createEmptyOverrides, type DashboardSnapshot, type RoutingStats } from './types.ts'

const NOW = 1_760_000_000_000

let activeView: TestPanel | null = null

afterEach(async () => {
  if (activeView) {
    await activeView.unmount()
    activeView = null
  }
})

function buildStats(period: 'day' | 'week' | 'all', total: number): RoutingStats {
  return {
    period,
    totalDispatches: total,
    orchestratedCount: Math.max(0, total - 1),
    manualCount: total > 0 ? 1 : 0,
    byPool: total > 0 ? { 'provider-a:primary': total - 1, 'provider-b:default': 1 } : {},
    byTier: total > 0 ? { frontier: total - 1, fast: 1 } : {},
    byAgent: total > 0 ? { 'provider-a': total - 1, 'provider-b': 1 } : {},
    byStatus: total > 0 ? { working: 1, done: Math.max(0, total - 1) } : {},
    avgDurationMs: total > 0 ? 95_000 : null
  }
}

function makeSnapshot(overrides: Partial<DashboardSnapshot> = {}): DashboardSnapshot {
  const base: DashboardSnapshot = {
    state: {
      version: 1,
      profile: 'balanced',
      overrides: createEmptyOverrides(),
      pools: [
        {
          poolId: 'provider-a:primary',
          agent: 'provider-a',
          label: 'Provider A Primary',
          source: 'telemetry-cli',
          fiveHour: { remainingPct: 82, resetsAt: null, resetsInSec: 9000 },
          weekly: { remainingPct: 74, resetsAt: null, resetsInSec: 300000 },
          healthScore: 79,
          status: 'healthy',
          cooldownUntil: null,
          updatedAt: NOW
        },
        {
          poolId: 'provider-b:default',
          agent: 'provider-b',
          label: 'Provider B Default',
          source: 'app-server',
          fiveHour: { remainingPct: 58, resetsAt: null, resetsInSec: 6000 },
          weekly: { remainingPct: 67, resetsAt: null, resetsInSec: 250000 },
          healthScore: 62,
          status: 'healthy',
          cooldownUntil: null,
          updatedAt: NOW
        }
      ],
      models: [
        {
          key: 'provider-a::provider-a-flagship',
          id: 'provider-a-flagship',
          label: 'Provider A Flagship',
          agent: 'provider-a',
          poolId: 'provider-a:primary',
          isDefault: true,
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
          isWorkerEligible: true
        },
        {
          key: 'provider-b::provider-b-workhorse',
          id: 'provider-b-workhorse',
          label: 'Provider B Workhorse',
          agent: 'provider-b',
          poolId: 'provider-b:default',
          isDefault: true,
          efforts: ['low', 'medium', 'high', 'xhigh'],
          defaultEffort: 'medium',
          isWorkerEligible: true
        },
        {
          key: 'provider-b::provider-b-fast',
          id: 'provider-b-fast',
          label: 'Provider B Fast',
          agent: 'provider-b',
          poolId: 'provider-b:default',
          isDefault: false,
          efforts: ['low', 'medium'],
          defaultEffort: 'low',
          isWorkerEligible: true
        }
      ],
      cooldowns: {},
      logs: [
        {
          id: 'log-1',
          source: 'quota-router',
          createdAt: NOW - 60_000,
          updatedAt: NOW - 10_000,
          endedAt: null,
          durationMs: null,
          profile: 'balanced',
          tier: 'frontier',
          workload: 'backend',
          agent: 'provider-a',
          poolId: 'provider-a:primary',
          model: 'provider-a-flagship',
          modelLabel: 'Provider A Flagship',
          requestedEffort: 'deep',
          resolvedEffort: 'high',
          routingReason: 'Provider A Primary 双窗口健康度最优',
          taskTitle: '实现核心调度路由',
          status: 'working',
          runId: 'run-1',
          taskId: 'task-1',
          dispatchId: 'ctx-1',
          terminalId: 'term-1',
          paneKey: 'pane-1',
          workspaceId: 'ws-1',
          worktree: 'main',
          outcomeNote: null
        },
        {
          id: 'log-2',
          source: 'manual',
          createdAt: NOW - 300_000,
          updatedAt: NOW - 200_000,
          endedAt: NOW - 200_000,
          durationMs: 100_000,
          profile: 'balanced',
          tier: 'fast',
          workload: 'research',
          agent: 'provider-b',
          poolId: 'provider-b:default',
          model: 'provider-b-fast',
          modelLabel: 'Provider B Fast',
          requestedEffort: 'light',
          resolvedEffort: 'low',
          routingReason: '手动启动被动捕获',
          taskTitle: '快速检查配置目录',
          status: 'done',
          runId: null,
          taskId: 'task-2',
          dispatchId: 'ctx-2',
          terminalId: 'term-2',
          paneKey: null,
          workspaceId: 'ws-1',
          worktree: 'main',
          outcomeNote: null
        }
      ],
      lastProbeAt: NOW - 5_000,
      updatedAt: NOW
    },
    workers: [
      {
        key: 'w-1',
        dispatchId: 'ctx-1',
        taskId: 'task-1',
        runId: 'run-1',
        terminalId: 'term-1',
        paneKey: 'pane-1',
        workspaceId: 'ws-1',
        title: '实现核心调度路由',
        agent: 'provider-a',
        poolId: 'provider-a:primary',
        model: 'provider-a-flagship',
        modelLabel: 'Provider A Flagship',
        effort: 'high',
        tier: 'frontier',
        state: 'working',
        startedAt: NOW - 60_000,
        keepOpen: false,
        source: 'quota-router'
      }
    ],
    statsDay: buildStats('day', 2),
    statsWeek: buildStats('week', 5),
    statsAll: buildStats('all', 12),
    skillInstalled: true,
    skillPath: '~/.agents/skills/quota-router/SKILL.md',
    lastError: null
  }
  return { ...base, ...overrides }
}

function assertClean(view: TestPanel): void {
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
}

test('loads initial snapshot, handles live stateChanged push, and clears cooldown', async () => {
  let current = makeSnapshot({
    state: {
      ...makeSnapshot().state,
      pools: [
        {
          poolId: 'provider-a:primary',
          agent: 'provider-a',
          label: 'Provider A Primary',
          source: 'telemetry-cli',
          fiveHour: { remainingPct: 4, resetsAt: null, resetsInSec: 1200 },
          weekly: { remainingPct: 18, resetsAt: null, resetsInSec: 90000 },
          healthScore: 9,
          status: 'cooldown',
          cooldownUntil: NOW + 600_000,
          note: '触发 429 冷却',
          updatedAt: NOW
        }
      ],
      cooldowns: { 'provider-a:primary': { until: NOW + 600_000, reason: '429' } }
    },
    lastError: 'Provider A Primary 冷却中'
  })

  const clearedPools: string[] = []
  const host = mockHost({
    requests: {
      'router.getState': () => current,
      'router.clearCooldown': ({ poolId }) => {
        clearedPools.push(poolId)
        current = makeSnapshot()
        return current
      }
    }
  })

  const view = (activeView = await mount(panel, { host }))
  assert.ok(view.find({ text: 'Provider A Primary 冷却中' }))
  assert.ok(view.find({ text: '解除冷却' }))

  await view.press({ text: '解除冷却' })
  assert.deepEqual(clearedPools, ['provider-a:primary'])
  assert.equal(view.find({ text: '解除冷却' }), null)

  // Live push updates profile badge and renders updated state
  const pushed = makeSnapshot()
  pushed.state.profile = 'quality'
  await view.post('router.stateChanged', pushed)
  assert.ok(view.find({ type: 'Badge', text: '质量' }))
  assert.ok(view.find({ text: /实时模型目录：3 个可用/ }))

  assertClean(view)
})

test('refresh icon button triggers router.refresh and pool/status filters narrow logs', async () => {
  let refreshCalls = 0
  const current = makeSnapshot()

  const host = mockHost({
    requests: {
      'router.getState': () => current,
      'router.refresh': (input) => {
        refreshCalls += 1
        assert.deepEqual(input, { probeModels: true, probeQuotas: true })
        return current
      }
    }
  })

  const view = (activeView = await mount(panel, { host }))
  await view.press({ type: 'IconButton', label: '刷新' })
  assert.equal(refreshCalls, 1)

  // Filter by pool
  await view.select({ label: '额度池' }, 'provider-b:default')
  assert.ok(view.find({ text: '快速检查配置目录' }))
  assert.equal(view.find({ text: '实现核心调度路由' }), null)

  // Reset pool filter, then filter by status = working
  await view.select({ label: '额度池' }, 'all')
  await view.select({ label: '状态' }, 'working')
  assert.ok(view.find({ text: '实现核心调度路由' }))
  assert.equal(view.find({ text: '快速检查配置目录' }), null)

  assertClean(view)
})

test('logs tab renders model, effort, tier, reason, filters by source, and focuses worker', async () => {
  const focusCalls: unknown[] = []
  const clearCalls: unknown[] = []
  let current = makeSnapshot()

  const host = mockHost({
    requests: {
      'router.getState': () => current,
      'router.focusWorker': (input) => {
        focusCalls.push(input)
        return { focused: true }
      },
      'router.clearLogs': (input) => {
        clearCalls.push(input)
        current = makeSnapshot({
          state: { ...current.state, logs: [] }
        })
        return current
      }
    }
  })

  const view = (activeView = await mount(panel, { host }))
  assert.ok(view.find({ text: 'Provider A Flagship' }))
  assert.ok(view.find({ type: 'Badge', text: '思考：高' }))
  assert.ok(view.find({ type: 'Badge', text: '旗舰' }))
  assert.ok(view.find({ text: 'Provider A Primary 双窗口健康度最优' }))
  assert.ok(view.find({ text: '快速检查配置目录' }))

  // Filter by source = quota-router
  await view.select({ label: '来源' }, 'quota-router')
  assert.ok(view.find({ text: '实现核心调度路由' }))
  assert.equal(view.find({ text: '快速检查配置目录' }), null)

  // Focus button on remaining log card
  await view.press({ text: '聚焦' })
  assert.deepEqual(focusCalls, [{ terminalId: 'term-1', workspaceId: 'ws-1' }])

  // Clear logs
  await view.press({ text: '清空日志' })
  assert.deepEqual(clearCalls, [{ source: 'quota-router' }])
  assert.ok(view.find({ type: 'EmptyState', label: '暂无路由日志' }))

  assertClean(view)
})

test('workers tab renders active workers and dispatches keep-open and stop actions', async () => {
  const workerActions: unknown[] = []
  let current = makeSnapshot()

  const host = mockHost({
    requests: {
      'router.getState': () => current,
      'router.workerAction': (input) => {
        workerActions.push(input)
        if (input.action === 'keep-open') {
          current = {
            ...current,
            workers: [{ ...current.workers[0]!, keepOpen: true }]
          }
          return { ok: true, message: '已保持子话题终端打开' }
        }
        current = {
          ...current,
          workers: []
        }
        return { ok: true, message: '已终止子话题' }
      }
    }
  })

  const view = (activeView = await mount(panel, { host }))
  await view.select({ label: '功能视图' }, 'workers')

  assert.ok(view.find({ text: '实现核心调度路由' }))
  assert.ok(view.find({ text: '保持打开' }))
  assert.ok(view.find({ text: '终止' }))

  await view.press({ text: '保持打开' })
  assert.deepEqual(workerActions[0], { dispatchId: 'ctx-1', action: 'keep-open' })
  assert.ok(view.find({ type: 'Badge', text: '保持打开' }))

  await view.press({ text: '终止' })
  assert.deepEqual(workerActions[1], { dispatchId: 'ctx-1', action: 'stop' })
  assert.ok(view.find({ type: 'EmptyState', label: '暂无活跃子话题' }))

  assertClean(view)
})

test('session cards distinguish cache hits, zero hits, and missing usage', async () => {
  const current = makeSnapshot()
  const host = mockHost({ requests: { 'router.getState': () => current } })
  const view = (activeView = await mount(panel, { host }))
  assert.ok(view.find({ text: '缓存命中率 暂无数据' }))

  const usage = { inputTokens: 400, cachedInputTokens: 330 }
  await view.post('router.stateChanged', {
    ...current,
    cacheUsageByLogId: { 'log-1': usage, 'log-2': { inputTokens: 100, cachedInputTokens: 0 } },
    workers: [{ ...current.workers[0]!, cacheUsage: usage }]
  })
  assert.ok(view.find({ text: '缓存命中率 82.5%' }))
  assert.ok(view.find({ text: '缓存命中率 0%' }))
  assert.equal(view.find({ text: '缓存命中率 暂无数据' }), null)

  await view.select({ label: '功能视图' }, 'workers')
  assert.ok(view.find({ text: '缓存命中率 82.5%' }))
  assertClean(view)
})

test('controls tab updates profile, preferred model, excluded models, and syncs skill', async () => {
  let current = makeSnapshot({ skillInstalled: false })
  const setProfileCalls: unknown[] = []
  const setOverrideCalls: unknown[] = []
  let syncCount = 0
  let clearOverrideCount = 0

  const host = mockHost({
    requests: {
      'router.getState': () => current,
      'router.setProfile': ({ profile }) => {
        setProfileCalls.push(profile)
        current = { ...current, state: { ...current.state, profile } }
        return current
      },
      'router.setOverride': (input) => {
        setOverrideCalls.push(input)
        const prev = current.state.overrides[input.tier]
        const nextOverride = {
          preferredModelKey:
            input.preferredModelKey !== undefined ? input.preferredModelKey : prev.preferredModelKey,
          excludedModelKeys: input.toggleExcludeModelKey
            ? prev.excludedModelKeys.includes(input.toggleExcludeModelKey)
              ? prev.excludedModelKeys.filter((k) => k !== input.toggleExcludeModelKey)
              : [...prev.excludedModelKeys, input.toggleExcludeModelKey]
            : prev.excludedModelKeys
        }
        current = {
          ...current,
          state: {
            ...current.state,
            overrides: { ...current.state.overrides, [input.tier]: nextOverride }
          }
        }
        return current
      },
      'router.clearOverrides': () => {
        clearOverrideCount += 1
        current = {
          ...current,
          state: { ...current.state, overrides: createEmptyOverrides() }
        }
        return current
      },
      'router.syncSkill': () => {
        syncCount += 1
        current = { ...current, skillInstalled: true }
        return {
          ok: true,
          skillPath: '~/.agents/skills/quota-router/SKILL.md',
          message: 'Skill 已同步'
        }
      }
    }
  })

  const view = (activeView = await mount(panel, { host }))
  await view.select({ label: '功能视图' }, 'controls')

  // Switch profile
  await view.select({ label: '路由策略档位' }, 'saver')
  assert.deepEqual(setProfileCalls, ['saver'])

  // Select preferred model for frontier tier
  await view.select({ label: '旗舰攻坚首选模型' }, 'provider-b::provider-b-workhorse')
  assert.deepEqual(setOverrideCalls[0], {
    tier: 'frontier',
    preferredModelKey: 'provider-b::provider-b-workhorse'
  })

  // Open frontier blacklist collapsible and toggle exclusion checkbox
  await view.toggle({ type: 'Collapsible', label: '旗舰攻坚 · 排除模型名单' })
  await view.toggle({ type: 'Checkbox', label: 'Provider A Flagship (provider-a)' })
  assert.deepEqual(setOverrideCalls[1], {
    tier: 'frontier',
    toggleExcludeModelKey: 'provider-a::provider-a-flagship'
  })

  // Clear overrides
  await view.press({ text: '重置所有槽位覆写' })
  assert.equal(clearOverrideCount, 1)
  assert.equal(
    view.valueOf({ label: '旗舰攻坚首选模型' }),
    '__auto__'
  )

  // Sync skill
  await view.press({ text: '同步 /quota-router 技能' })
  assert.equal(syncCount, 1)
  assert.ok(view.find({ type: 'Badge', text: 'Skill 已安装' }))

  assertClean(view)
})

test('stats tab renders metrics and exports JSON and Markdown via files.saveAs on press', async () => {
  const current = makeSnapshot()
  const exportRequests: unknown[] = []

  const host = mockHost({
    requests: {
      'router.getState': () => current,
      'router.exportLogs': ({ format, period }) => {
        exportRequests.push({ format, period })
        if (format === 'json') {
          return {
            filename: `quota-router-${period ?? 'week'}.json`,
            mimeType: 'application/json',
            content: '{"ok":true}'
          }
        }
        return {
          filename: `quota-router-${period ?? 'week'}.md`,
          mimeType: 'text/markdown',
          content: '# Routing Logs\n'
        }
      }
    },
    results: {
      'files.saveAs': { status: 'saved' }
    }
  })

  const view = (activeView = await mount(panel, { host }))
  await view.select({ label: '功能视图' }, 'stats')

  // Default period is week (totalDispatches = 5)
  const weekOverview = view.find({ type: 'KeyValue', label: '派发概览' })
  assert.ok(weekOverview)
  assert.deepEqual((weekOverview.props.items as Array<{ label: string; value: unknown }>)[0], {
    label: '总派发次数',
    value: 5
  })

  // Switch period to day (totalDispatches = 2)
  await view.select({ label: '统计周期' }, 'day')
  const dayOverview = view.find({ type: 'KeyValue', label: '派发概览' })
  assert.ok(dayOverview)
  assert.deepEqual((dayOverview.props.items as Array<{ label: string; value: unknown }>)[0], {
    label: '总派发次数',
    value: 2
  })

  await view.press({ text: '导出 JSON' })
  await view.press({ text: '导出 Markdown' })

  assert.deepEqual(exportRequests, [
    { format: 'json', period: 'day' },
    { format: 'markdown', period: 'day' }
  ])

  const saveCalls = host.callsOf('files.saveAs')
  assert.equal(saveCalls.length, 2)
  assert.deepEqual(saveCalls[0], {
    suggestedName: 'quota-router-day.json',
    mimeType: 'application/json',
    data: '{"ok":true}'
  })
  assert.deepEqual(saveCalls[1], {
    suggestedName: 'quota-router-day.md',
    mimeType: 'text/markdown',
    data: '# Routing Logs\n'
  })

  assertClean(view)
})

test('paginates large log lists (500 entries) and workers to stay within Orca node budget', async () => {
  const base = makeSnapshot()
  const manyLogs = Array.from({ length: 500 }, (_, i) => ({
    ...base.state.logs[0]!,
    id: `log-many-${i}`,
    taskTitle: `大型路由任务 #${i + 1}`,
    runId: `run-${i}`,
    taskId: `task-${i}`,
    dispatchId: `ctx-${i}`,
    outcomeNote: `完成详情 ${i}`,
    createdAt: NOW - i * 10_000
  }))
  const manyWorkers = Array.from({ length: 45 }, (_, i) => ({
    ...base.workers[0]!,
    key: `worker-${i}`,
    title: `活跃子话题 #${i + 1}`,
    dispatchId: `ctx-w-${i}`,
    startedAt: NOW - i * 1_000
  }))
  const snapshot = makeSnapshot({
    state: {
      ...base.state,
      logs: manyLogs
    },
    workers: manyWorkers
  })

  const host = mockHost({
    requests: {
      'router.getState': () => snapshot
    }
  })

  const view = (activeView = await mount(panel, { host }))
  assert.ok(view.find({ text: '第 1 / 17 页 · 共 500 条' }))
  assert.ok(view.find({ text: '大型路由任务 #1' }))
  assert.equal(view.find({ text: '大型路由任务 #31' }), null)

  await view.press({ text: '下一页' })
  assert.ok(view.find({ text: '第 2 / 17 页 · 共 500 条' }))
  assert.ok(view.find({ text: '大型路由任务 #31' }))
  assert.equal(view.find({ text: '大型路由任务 #1' }), null)

  // Changing a filter resets pagination back to page 1
  await view.select({ label: '状态' }, 'working')
  assert.ok(view.find({ text: '第 1 / 17 页 · 共 500 条' }))
  assert.ok(view.find({ text: '大型路由任务 #1' }))

  // Switching to workers tab paginates 45 workers cleanly
  await view.select({ label: '功能视图' }, 'workers')
  assert.ok(view.find({ text: '第 1 / 2 页 · 共 45 个' }))
  assert.ok(view.find({ text: '活跃子话题 #1' }))
  assert.equal(view.find({ text: '活跃子话题 #31' }), null)

  await view.press({ text: '下一页' })
  assert.ok(view.find({ text: '第 2 / 2 页 · 共 45 个' }))
  assert.ok(view.find({ text: '活跃子话题 #31' }))

  assertClean(view)
})
