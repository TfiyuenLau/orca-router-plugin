import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, describe, test } from 'orca/testing'
import {
  createEmptyOverrides,
  createInitialRouterState,
  DEFAULT_THRESHOLDS
} from '../types.ts'
import { inferPoolId, parseOrcaModelsJson, resolveEffortForModel } from './model-catalog.ts'
import {
  computeDualWindowHealth,
  parseAgyUsageText,
  parseCodexRateLimits
} from './quota-probe.ts'
import { applySlotOverride, buildRoutingContext, clearSlotOverrides } from './router-engine.ts'
import {
  clearLogs,
  computeStats,
  exportLogsAsJson,
  exportLogsAsMarkdown,
  MAX_LOG_ENTRIES,
  readState,
  recordLogEntry,
  updateLogEntry,
  writeState
} from './state-store.ts'

describe('core quota-probe', () => {
  test('parses AGY TSV usage output for both pools', () => {
    const now = Date.parse('2026-12-20T08:00:00Z')
    const tsv = [
      'Gemini Models\tWeekly Limit Remaining\t29%\t2026-12-20T11:00:00Z',
      'Gemini Models\tFive Hour Limit Remaining\t98%\t2026-12-20T12:00:00Z',
      'Claude and GPT models\tWeekly Limit Remaining\t100%\t',
      'Claude and GPT models\tFive Hour Limit Remaining\t100%\t'
    ].join('\n')

    const pools = parseAgyUsageText(tsv, DEFAULT_THRESHOLDS, now)
    assert.equal(pools.length, 2)

    const gemini = pools.find((p) => p.poolId === 'antigravity:gemini')!
    assert.equal(gemini.weekly.remainingPct, 29)
    assert.equal(gemini.fiveHour.remainingPct, 98)
    assert.equal(gemini.weekly.resetsInSec, 3 * 3600)
    assert.equal(gemini.status, 'healthy')

    const claude = pools.find((p) => p.poolId === 'antigravity:claude-gpt')!
    assert.equal(claude.weekly.remainingPct, 100)
    assert.equal(claude.fiveHour.remainingPct, 100)
    assert.equal(claude.weekly.resetsAt, null)
    assert.equal(claude.healthScore, 100)
  })

  test('parses Codex rate limits in camelCase and snake_case', () => {
    const now = Date.parse('2026-12-20T08:00:00Z')
    const snap1 = parseCodexRateLimits(
      {
        payload: {
          info: {
            rate_limits: {
              primary: { used_percent: 35, resets_at: Math.floor(now / 1000) + 1800 },
              secondary: { used_percent: 80, resets_at: Math.floor(now / 1000) + 3600 * 12 }
            }
          }
        }
      },
      DEFAULT_THRESHOLDS,
      now
    )
    assert.ok(snap1)
    assert.equal(snap1.poolId, 'codex:default')
    assert.equal(snap1.fiveHour.remainingPct, 65)
    assert.equal(snap1.weekly.remainingPct, 20)
    assert.equal(snap1.status, 'tight')

    const snap2 = parseCodexRateLimits(
      {
        rateLimits: {
          fiveHour: { remainingPercent: 90, resetsAt: '2026-12-20T09:00:00Z' },
          weekly: { usedPercent: 10, resetsAt: '2026-12-21T00:00:00Z' }
        }
      },
      DEFAULT_THRESHOLDS,
      now
    )
    assert.ok(snap2)
    assert.equal(snap2.fiveHour.remainingPct, 90)
    assert.equal(snap2.weekly.remainingPct, 90)
    assert.equal(snap2.status, 'healthy')
  })

  test('dual-window health handles critical, cooldown, and expiring surplus bonus', () => {
    const now = 1_760_000_000_000
    const critical = computeDualWindowHealth(
      { remainingPct: 4, resetsAt: null, resetsInSec: null },
      { remainingPct: 80, resetsAt: null, resetsInSec: null },
      null,
      DEFAULT_THRESHOLDS,
      now
    )
    assert.equal(critical.status, 'critical')

    const cooled = computeDualWindowHealth(
      { remainingPct: 100, resetsAt: null, resetsInSec: null },
      { remainingPct: 100, resetsAt: null, resetsInSec: null },
      now + 60_000,
      DEFAULT_THRESHOLDS,
      now
    )
    assert.equal(cooled.status, 'cooldown')
    assert.equal(cooled.healthScore, 0)

    const steady = computeDualWindowHealth(
      { remainingPct: 70, resetsAt: null, resetsInSec: 10_000 },
      { remainingPct: 70, resetsAt: null, resetsInSec: 200_000 },
      null,
      DEFAULT_THRESHOLDS,
      now
    )
    const expiring = computeDualWindowHealth(
      { remainingPct: 70, resetsAt: null, resetsInSec: 1800 },
      { remainingPct: 70, resetsAt: null, resetsInSec: 3600 },
      null,
      DEFAULT_THRESHOLDS,
      now
    )
    assert.ok(expiring.healthScore > steady.healthScore)
  })
})

describe('core model-catalog', () => {
  test('infers pools and filters out non-worker orchestrators', () => {
    assert.equal(inferPoolId('antigravity', 'provider-claude-x', 'Claude X'), 'antigravity:claude-gpt')
    assert.equal(inferPoolId('antigravity', 'provider-gem-x', 'Gem X'), 'antigravity:gemini')
    assert.equal(inferPoolId('codex', 'provider-code-x'), 'codex:default')
    assert.equal(inferPoolId('future-agent', 'any-model'), 'future-agent:default')

    const models = parseOrcaModelsJson({
      ok: true,
      result: [
        {
          agent: 'antigravity',
          models: [
            { id: 'meta-orchestrator', label: 'Orchestrator (Main)', efforts: [], effortsKnown: false },
            { id: 'family-alpha', label: 'Family Alpha', isDefault: true, efforts: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] }
          ]
        }
      ]
    })
    assert.equal(models.length, 2)
    assert.equal(models[0]?.isWorkerEligible, false)
    assert.equal(models[1]?.isWorkerEligible, true)
    assert.deepEqual(models[1]?.efforts, ['low', 'medium', 'high'])
  })

  test('resolveEffortForModel enforces coding floor and clamps to declared efforts', () => {
    const basic = ['low', 'medium', 'high']
    const wide = ['low', 'medium', 'high', 'xhigh', 'max']

    assert.equal(resolveEffortForModel(basic, 'light', 'backend', 'balanced'), 'medium')
    assert.equal(resolveEffortForModel(basic, 'light', 'research', 'balanced'), 'low')
    assert.equal(resolveEffortForModel(basic, 'light', 'backend', 'saver'), 'low')
    assert.equal(resolveEffortForModel(basic, 'extreme', 'review', 'quality'), 'high')
    assert.equal(resolveEffortForModel(wide, 'extreme', 'debug', 'balanced'), 'xhigh')
    assert.equal(resolveEffortForModel([], 'standard', 'backend', 'balanced'), null)
  })
})

describe('core router-engine', () => {
  test('ranks pools by dual-window health, affinity, circuit breaker, and overrides', () => {
    const now = 1_760_000_000_000
    const state = createInitialRouterState(now)
    state.models = [
      {
        key: 'codex::model-c1',
        id: 'model-c1',
        label: 'Model C1',
        agent: 'codex',
        poolId: 'codex:default',
        isDefault: true,
        efforts: ['low', 'medium', 'high'],
        isWorkerEligible: true
      },
      {
        key: 'antigravity::model-g1',
        id: 'model-g1',
        label: 'Model G1',
        agent: 'antigravity',
        poolId: 'antigravity:gemini',
        isDefault: true,
        efforts: ['low', 'medium', 'high'],
        isWorkerEligible: true
      }
    ]
    state.pools = [
      {
        poolId: 'codex:default',
        agent: 'codex',
        label: 'Codex',
        source: 'test',
        fiveHour: { remainingPct: 4, resetsAt: null, resetsInSec: null },
        weekly: { remainingPct: 90, resetsAt: null, resetsInSec: null },
        healthScore: 30,
        status: 'critical',
        cooldownUntil: null,
        updatedAt: now
      },
      {
        poolId: 'antigravity:gemini',
        agent: 'antigravity',
        label: 'AGY Gemini',
        source: 'test',
        fiveHour: { remainingPct: 88, resetsAt: null, resetsInSec: null },
        weekly: { remainingPct: 75, resetsAt: null, resetsInSec: null },
        healthScore: 80,
        status: 'healthy',
        cooldownUntil: null,
        updatedAt: now
      }
    ]

    const ctx = buildRoutingContext({
      state,
      tier: 'frontier',
      workload: 'backend',
      thresholds: DEFAULT_THRESHOLDS,
      nowMs: now
    })
    assert.deepEqual(ctx.circuitBrokenPools, ['codex:default'])
    assert.equal(ctx.candidates[0]?.poolId, 'antigravity:gemini')

    state.overrides = applySlotOverride(createEmptyOverrides(), {
      tier: 'frontier',
      toggleExcludeModelKey: 'antigravity::model-g1'
    })
    const excludedCtx = buildRoutingContext({ state, tier: 'frontier', workload: 'backend', nowMs: now })
    const gemCandidate = excludedCtx.candidates.find((c) => c.poolId === 'antigravity:gemini')!
    assert.equal(gemCandidate.eligibleModels.length, 0)

    state.overrides = clearSlotOverrides(state.overrides, 'frontier')
    assert.equal(state.overrides.frontier.excludedModelKeys.length, 0)
  })
})

describe('core state-store', () => {
  test('persists atomically, correlates logs, computes stats, and exports', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-router-test-'))
    try {
      let state = createInitialRouterState(1_000_000)
      const rec = recordLogEntry(
        state,
        {
          agent: 'codex',
          poolId: 'codex:default',
          model: 'model-x',
          tier: 'workhorse',
          taskTitle: 'Implement | parser',
          dispatchId: 'ctx_1',
          routingReason: 'Healthy pool'
        },
        1_000_000
      )
      state = rec.state
      state = updateLogEntry(state, { dispatchId: 'ctx_1' }, { status: 'done' }, 1_015_000)

      await writeState(state, tmpDir)
      const loaded = await readState(tmpDir)
      assert.equal(loaded.logs.length, 1)
      assert.equal(loaded.logs[0]?.durationMs, 15_000)

      const stats = computeStats(loaded.logs, 'day', 1_020_000)
      assert.equal(stats.totalDispatches, 1)
      assert.equal(stats.orchestratedCount, 1)
      assert.equal(stats.avgDurationMs, 15_000)

      const json = JSON.parse(exportLogsAsJson(loaded.logs, 'all', 1_020_000))
      assert.equal(json.logs.length, 1)

      const md = exportLogsAsMarkdown(loaded.logs, 'all', 1_020_000)
      assert.ok(md.includes('Implement \\| parser'))

      for (let i = 0; i < MAX_LOG_ENTRIES + 10; i++) {
        state = recordLogEntry(state, { agent: 'codex', poolId: 'codex:default', taskTitle: `t-${i}` }, 2_000_000 + i).state
      }
      assert.equal(state.logs.length, MAX_LOG_ENTRIES)
      assert.equal(clearLogs(state, 'all').logs.length, 0)
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })
})
