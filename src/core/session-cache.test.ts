import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, test } from 'orca/testing'
import { collectSessionCacheUsage, type SessionCacheLog } from './session-cache.mjs'

const SESSION = 'd0000000-0000-0000-0000-000000000001'
const CODEX = 'd0000000-0000-0000-0000-000000000002'
const AGY = 'd0000000-0000-0000-0000-000000000003'
const START = Date.parse('2026-01-01T01:00:00Z')

test('cache usage stays within each dispatch and counts each model response once', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'quota-cache-'))
  const dir = path.join(home, 'orca')
  try {
    await fs.mkdir(dir)
    const dispatches = new DatabaseSync(path.join(dir, 'orchestration.db'))
    const sessions = new DatabaseSync(path.join(dir, 'agent-session-domain.db'))
    try {
      dispatches.exec('CREATE TABLE dispatch_contexts (id TEXT, assignee_orca_session_id TEXT, dispatched_at TEXT, completed_at TEXT)')
      const putDispatch = dispatches.prepare('INSERT INTO dispatch_contexts VALUES (?, ?, ?, ?)')
      putDispatch.run('ctx_first', SESSION, '2026-01-01 01:00:00', '2026-01-01T01:05:00Z')
      putDispatch.run('ctx_second', SESSION, '2026-01-01 01:02:00', '2026-01-01T01:04:00Z')
      sessions.exec('CREATE TABLE agent_session_records (session_id TEXT, record_json TEXT)')
      sessions.prepare('INSERT INTO agent_session_records VALUES (?, ?)').run(SESSION, JSON.stringify({
        provider: 'codex', providerHandleChain: [{ handle: { provider: 'codex', threadId: CODEX } }]
      }))
    } finally {
      dispatches.close()
      sessions.close()
    }

    const codexDir = path.join(home, '.codex', 'sessions', '2026', '01', '01')
    const agyDir = path.join(dir, 'agy-sessions', 'profile', 'brain', AGY, '.system_generated', 'logs')
    await Promise.all([fs.mkdir(codexDir, { recursive: true }), fs.mkdir(agyDir, { recursive: true })])
    const response = (minute: string, id: string, input: number, cached: number) => ({
      timestamp: `2026-01-01T01:${minute}:00Z`, type: 'token_usage_record',
      payload: { thread_id: CODEX, response_id: id, usage: { input_tokens: input, cached_input_tokens: cached } }
    })
    const codexRows = [
      response('01', 'r1', 100, 75), response('01', 'r1', 100, 75),
      response('02', 'r2', 200, 0), response('05', 'r3', 100, 100),
      { timestamp: '2026-01-01T01:01:30Z', type: 'event_msg', payload: {
        type: 'token_count', info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 75 } }
      } }
    ]
    await fs.writeFile(path.join(codexDir, `rollout-${CODEX}.jsonl`), codexRows.map((row) => JSON.stringify(row)).join('\n'))
    await fs.writeFile(path.join(agyDir, 'transcript_full.jsonl'), JSON.stringify({
      type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: '2026-01-01T01:01:00Z', response_id: 'r4',
      input_tokens: 10, cache_read_tokens: 70
    }))

    const base = { agent: 'codex', createdAt: START, endedAt: null }
    const logs: SessionCacheLog[] = [
      { ...base, id: 'first', dispatchId: 'ctx_first' },
      { ...base, id: 'second', dispatchId: 'ctx_second' },
      { ...base, id: 'missing', dispatchId: 'ctx_unknown' },
      { ...base, id: 'manual', agent: 'antigravity', dispatchId: null, sessionId: AGY }
    ]
    assert.deepEqual(await collectSessionCacheUsage(logs, { home, dataDirs: [dir] }), {
      first: { inputTokens: 100, cachedInputTokens: 75 },
      second: { inputTokens: 200, cachedInputTokens: 0 },
      manual: { inputTokens: 80, cachedInputTokens: 70 }
    })
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})
