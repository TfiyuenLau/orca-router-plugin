// `orca plugin check` renders the panel once per scenario, each with a fresh host.
import { defineCheck } from 'orca/testing'
import { createEmptyOverrides, type DashboardSnapshot, type RoutingStats } from './types.ts'

const NOW = 1_760_000_000_000

function emptyStats(period: 'day' | 'week' | 'all'): RoutingStats {
  return {
    period,
    totalDispatches: 0,
    orchestratedCount: 0,
    manualCount: 0,
    byPool: {},
    byTier: {},
    byAgent: {},
    byStatus: {},
    avgDurationMs: null
  }
}

const EMPTY_SNAPSHOT: DashboardSnapshot = {
  state: {
    version: 1,
    profile: 'balanced',
    overrides: createEmptyOverrides(),
    pools: [],
    models: [],
    cooldowns: {},
    logs: [],
    lastProbeAt: null,
    updatedAt: NOW
  },
  workers: [],
  statsDay: emptyStats('day'),
  statsWeek: emptyStats('week'),
  statsAll: emptyStats('all'),
  skillInstalled: false,
  skillPath: '~/.agents/skills/quota-router/SKILL.md',
  lastError: null
}

const ACTIVE_SNAPSHOT: DashboardSnapshot = {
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
        fiveHour: { remainingPct: 84, resetsAt: null, resetsInSec: 9600 },
        weekly: { remainingPct: 76, resetsAt: null, resetsInSec: 345600 },
        healthScore: 81,
        status: 'healthy',
        cooldownUntil: null,
        updatedAt: NOW
      },
      {
        poolId: 'provider-b:default',
        agent: 'provider-b',
        label: 'Provider B Default',
        source: 'app-server',
        fiveHour: { remainingPct: 62, resetsAt: null, resetsInSec: 7200 },
        weekly: { remainingPct: 71, resetsAt: null, resetsInSec: 259200 },
        healthScore: 66,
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
        createdAt: NOW - 120_000,
        updatedAt: NOW - 5_000,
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
        routingReason: 'Provider A Primary 5h/周窗余量充裕，适合 frontier 深度推理',
        taskTitle: '重构配额调度核心算法',
        status: 'working',
        runId: 'run-01',
        taskId: 'task-01',
        dispatchId: 'ctx-01',
        terminalId: 'term-01',
        paneKey: 'pane-01',
        workspaceId: 'ws-01',
        worktree: 'main',
        outcomeNote: null
      },
      {
        id: 'log-2',
        source: 'manual',
        createdAt: NOW - 600_000,
        updatedAt: NOW - 480_000,
        endedAt: NOW - 480_000,
        durationMs: 120_000,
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
        taskTitle: '扫描工作区配置文件',
        status: 'done',
        runId: null,
        taskId: 'task-02',
        dispatchId: 'ctx-02',
        terminalId: 'term-02',
        paneKey: null,
        workspaceId: 'ws-01',
        worktree: 'main',
        outcomeNote: '已完成扫描并输出结构清单'
      }
    ],
    lastProbeAt: NOW - 10_000,
    updatedAt: NOW
  },
  workers: [
    {
      key: 'worker-1',
      dispatchId: 'ctx-01',
      taskId: 'task-01',
      runId: 'run-01',
      terminalId: 'term-01',
      paneKey: 'pane-01',
      workspaceId: 'ws-01',
      title: '重构配额调度核心算法',
      agent: 'provider-a',
      poolId: 'provider-a:primary',
      model: 'provider-a-flagship',
      modelLabel: 'Provider A Flagship',
      effort: 'high',
      tier: 'frontier',
      state: 'working',
      startedAt: NOW - 120_000,
      keepOpen: false,
      source: 'quota-router'
    }
  ],
  statsDay: {
    period: 'day',
    totalDispatches: 2,
    orchestratedCount: 1,
    manualCount: 1,
    byPool: { 'provider-a:primary': 1, 'provider-b:default': 1 },
    byTier: { frontier: 1, fast: 1 },
    byAgent: { 'provider-a': 1, 'provider-b': 1 },
    byStatus: { working: 1, done: 1 },
    avgDurationMs: 120_000
  },
  statsWeek: {
    period: 'week',
    totalDispatches: 2,
    orchestratedCount: 1,
    manualCount: 1,
    byPool: { 'provider-a:primary': 1, 'provider-b:default': 1 },
    byTier: { frontier: 1, fast: 1 },
    byAgent: { 'provider-a': 1, 'provider-b': 1 },
    byStatus: { working: 1, done: 1 },
    avgDurationMs: 120_000
  },
  statsAll: {
    period: 'all',
    totalDispatches: 2,
    orchestratedCount: 1,
    manualCount: 1,
    byPool: { 'provider-a:primary': 1, 'provider-b:default': 1 },
    byTier: { frontier: 1, fast: 1 },
    byAgent: { 'provider-a': 1, 'provider-b': 1 },
    byStatus: { working: 1, done: 1 },
    avgDurationMs: 120_000
  },
  skillInstalled: true,
  skillPath: '~/.agents/skills/quota-router/SKILL.md',
  lastError: null
}

const TIGHT_QUOTA_SNAPSHOT: DashboardSnapshot = {
  ...ACTIVE_SNAPSHOT,
  state: {
    ...ACTIVE_SNAPSHOT.state,
    profile: 'saver',
    overrides: {
      frontier: {
        preferredModelKey: 'provider-b::provider-b-workhorse',
        excludedModelKeys: ['provider-a::provider-a-flagship']
      },
      workhorse: { preferredModelKey: null, excludedModelKeys: [] },
      fast: { preferredModelKey: null, excludedModelKeys: [] }
    },
    pools: [
      {
        poolId: 'provider-a:primary',
        agent: 'provider-a',
        label: 'Provider A Primary',
        source: 'telemetry-cli',
        fiveHour: { remainingPct: 4, resetsAt: null, resetsInSec: 1800 },
        weekly: { remainingPct: 16, resetsAt: null, resetsInSec: 172800 },
        healthScore: 8,
        status: 'cooldown',
        cooldownUntil: NOW + 600_000,
        note: '触发 429 限流保护，冷却 10 分钟',
        updatedAt: NOW
      },
      {
        poolId: 'provider-b:default',
        agent: 'provider-b',
        label: 'Provider B Default',
        source: 'app-server',
        fiveHour: { remainingPct: 21, resetsAt: null, resetsInSec: 3600 },
        weekly: { remainingPct: 38, resetsAt: null, resetsInSec: 210000 },
        healthScore: 28,
        status: 'tight',
        cooldownUntil: null,
        note: '5h 窗口偏紧，建议 saver 策略',
        updatedAt: NOW
      }
    ],
    cooldowns: {
      'provider-a:primary': { until: NOW + 600_000, reason: 'HTTP 429 rate limit' }
    }
  },
  skillInstalled: false,
  lastError: 'Provider A Primary 已触发限流熔断，流量已切至备用池'
}

export default defineCheck({
  empty: {
    requests: {
      'router.getState': () => EMPTY_SNAPSHOT
    }
  },
  active: {
    requests: {
      'router.getState': () => ACTIVE_SNAPSHOT
    }
  },
  tightQuota: {
    requests: {
      'router.getState': () => TIGHT_QUOTA_SNAPSHOT
    }
  }
})
