import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import { readState, recordLogEntry, writeState } from './core/state-store.ts'
import { createInitialRouterState } from './types.ts'
import * as main from './worker'

let tempDir: string | undefined

afterEach(async () => {
  if (tempDir) {
    await fs.rm(tempDir, { recursive: true, force: true })
    tempDir = undefined
  }
  delete process.env.QUOTA_ROUTER_DATA_DIR
  delete process.env.QUOTA_ROUTER_DISABLE_LIVE_PROBE
})

test('worker manages profile, overrides, cooldowns, logs, exports, and events', async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-router-worker-test-'))
  process.env.QUOTA_ROUTER_DATA_DIR = tempDir
  process.env.QUOTA_ROUTER_DISABLE_LIVE_PROBE = '1'

  const now = Date.now()
  let seed = createInitialRouterState(now)
  seed.pools = [
    {
      poolId: 'codex:default',
      agent: 'codex',
      label: 'Codex',
      source: 'test',
      fiveHour: { remainingPct: 80, resetsAt: null, resetsInSec: null },
      weekly: { remainingPct: 70, resetsAt: null, resetsInSec: null },
      healthScore: 74,
      status: 'healthy',
      cooldownUntil: null,
      updatedAt: now
    }
  ]
  seed.cooldowns = { 'codex:default': { until: now + 600_000, reason: '429 test' } }
  seed.models = [
    {
      key: 'codex::model-alpha',
      id: 'model-alpha',
      label: 'Model Alpha',
      agent: 'codex',
      poolId: 'codex:default',
      isDefault: true,
      efforts: ['low', 'medium', 'high'],
      isWorkerEligible: true
    }
  ]
  seed = recordLogEntry(
    seed,
    {
      source: 'quota-router',
      agent: 'codex',
      poolId: 'codex:default',
      model: 'model-alpha',
      resolvedEffort: 'medium',
      tier: 'workhorse',
      taskTitle: 'Build API',
      routingReason: 'Balanced load',
      status: 'working',
      terminalId: 'term_1',
      dispatchId: 'ctx_1'
    },
    now - 10_000
  ).state
  await writeState(seed, tempDir)

  const host = mockHost({
    settings: {
      defaultProfile: 'balanced',
      criticalQuotaPct: 5,
      tightQuotaPct: 25,
      pollIntervalSec: 60,
      captureManualLaunches: true,
      autoSyncSkill: false
    },
    results: {
      'statusBar.update': { ok: true },
      'terminal.focus': { focused: true }
    }
  })

  const worker = await mountWorker(main, { host })

  const initial = await worker.request('router.getState')
  assert.equal(initial.state.pools[0]?.status, 'cooldown')
  assert.equal(initial.workers.length, 1)

  const cleared = await worker.request('router.clearCooldown', { poolId: 'codex:default' })
  assert.equal(cleared.state.pools[0]?.status, 'healthy')

  const quality = await worker.request('router.setProfile', { profile: 'quality' })
  assert.equal(quality.state.profile, 'quality')

  const overridden = await worker.request('router.setOverride', {
    tier: 'frontier',
    preferredModelKey: 'codex::model-alpha'
  })
  assert.equal(overridden.state.overrides.frontier.preferredModelKey, 'codex::model-alpha')

  const resetOv = await worker.request('router.clearOverrides', { tier: 'frontier' })
  assert.equal(resetOv.state.overrides.frontier.preferredModelKey, null)

  const focusRes = await worker.request('router.focusWorker', { terminalId: 'term_1' })
  assert.equal(focusRes.focused, true)

  const exportedJson = await worker.request('router.exportLogs', { format: 'json', period: 'day' })
  assert.equal(exportedJson.mimeType, 'application/json')
  assert.ok(JSON.parse(exportedJson.content).logs.length >= 1)

  const exportedMd = await worker.request('router.exportLogs', { format: 'markdown', period: 'all' })
  assert.ok(exportedMd.content.includes('Build API'))

  await worker.emit('agent.status.changed', {
    workspaceId: 'ws_1',
    paneKey: 'pane_1',
    terminalId: 'term_1',
    state: 'done',
    receivedAt: Date.now(),
    mainAgent: { state: 'done', outcome: 'success', stateStartedAt: Date.now() }
  })
  // Allow async event write to finish.
  await new Promise((r) => setTimeout(r, 80))
  const afterEvent = await readState(tempDir)
  assert.equal(afterEvent.logs[0]?.status, 'done')
  assert.ok((afterEvent.logs[0]?.durationMs ?? 0) >= 9_000)

  const clearedLogs = await worker.request('router.clearLogs', { source: 'all' })
  assert.equal(clearedLogs.state.logs.length, 0)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})
