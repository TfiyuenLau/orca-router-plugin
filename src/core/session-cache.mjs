import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const PROVIDERS = new Set(['codex', 'antigravity', 'claude'])
const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const UUID_SUFFIX = /([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i

function time(value) {
  if (typeof value === 'number') return value
  if (typeof value !== 'string') return NaN
  // Orca's SQLite timestamps use UTC with a space and no zone.
  return Date.parse(value.includes(' ') ? `${value.replace(' ', 'T')}Z` : value)
}

function inputUsage(inputTokens, cachedInputTokens) {
  if (!Number.isSafeInteger(inputTokens) || !Number.isSafeInteger(cachedInputTokens) ||
      inputTokens < 0 || cachedInputTokens < 0 || cachedInputTokens > inputTokens) return null
  return { inputTokens, cachedInputTokens }
}

function uncachedInputUsage(uncached, cached, written = 0) {
  if (!Number.isSafeInteger(uncached) || !Number.isSafeInteger(written) || uncached < 0 || written < 0) return null
  return inputUsage(uncached + cached + written, cached)
}

async function readUsage(file, provider, nativeId) {
  const responses = new Map()
  const counts = []
  let previous = null
  const handle = await fs.open(file, 'r')
  const lines = createInterface({ input: handle.createReadStream(), crlfDelay: Infinity })
  for await (const line of lines) {
    if (!line.includes('cached_input_tokens') && !line.includes('cache_read_tokens') &&
        !line.includes('cache_read_input_tokens')) continue
    let row
    try { row = JSON.parse(line) } catch { continue }
    const at = time(row?.created_at ?? row?.timestamp)
    if (!Number.isFinite(at)) continue

    let usage
    let id
    if (provider === 'codex') {
      const payload = row.payload
      if (row.type === 'event_msg' && payload?.type === 'token_count') {
        const total = payload.info?.total_token_usage
        const current = inputUsage(total?.input_tokens, total?.cached_input_tokens)
        if (current) {
          const last = payload.info.last_token_usage
          const delta = previous ? inputUsage(current.inputTokens - previous.inputTokens,
            current.cachedInputTokens - previous.cachedInputTokens) :
            inputUsage(last?.input_tokens, last?.cached_input_tokens) ?? current
          if (delta?.inputTokens) counts.push({ at, ...delta })
          previous = current
        }
        continue
      }
      if (row.type !== 'token_usage_record' || payload?.thread_id !== nativeId) continue
      usage = inputUsage(payload.usage?.input_tokens, payload.usage?.cached_input_tokens)
      id = payload.response_id
    } else if (provider === 'antigravity') {
      if (row.type !== 'PLANNER_RESPONSE' || row.source !== 'MODEL') continue
      usage = uncachedInputUsage(row.input_tokens, row.cache_read_tokens, row.cache_write_input_tokens)
      id = row.response_id || row.step_index
    } else {
      if (row.type !== 'assistant' || row.isSidechain || row.sessionId !== nativeId) continue
      const data = row.message?.usage
      usage = uncachedInputUsage(data?.input_tokens, data?.cache_read_input_tokens, data?.cache_creation_input_tokens)
      id = row.message?.id
    }
    if (usage?.inputTokens && (typeof id === 'string' || typeof id === 'number')) {
      const first = responses.get(id)
      responses.set(id, { at: first?.at ?? at, ...usage })
    }
  }
  return { responses: [...responses.values()], counts }
}

async function entries(dir) {
  return fs.readdir(dir, { withFileTypes: true }).catch(() => [])
}

function codexUsageFiles(roots, suffix, id) {
  if (typeof suffix !== 'string' || !/^\d{4}\/\d{2}\/\d{2}\/rollout-[^/\\]+\.jsonl$/.test(suffix) ||
      !suffix.endsWith(`-${id}.jsonl`)) return []
  return roots.flatMap((root) => [path.join(root, 'sessions', suffix),
    path.join(root, 'archived_sessions', path.basename(suffix))])
}

async function indexProviderFiles(roots, provider) {
  const files = new Map()
  async function walk(dir, depth) {
    for (const entry of await entries(dir)) {
      const file = path.join(dir, entry.name)
      if (entry.isDirectory() && depth > 0) await walk(file, depth - 1)
      const id = entry.isFile() && UUID_SUFFIX.exec(entry.name)?.[1]
      if (id && !files.has(id)) files.set(id, file)
    }
  }
  for (const root of roots) {
    if (provider === 'codex') {
      await walk(path.join(root, 'sessions'), 3)
      await walk(path.join(root, 'archived_sessions'), 0)
    } else if (provider === 'claude') {
      await walk(path.join(root, 'projects'), 1)
    } else {
      for (const profile of await entries(root)) {
        if (!profile.isDirectory()) continue
        const brain = path.join(root, profile.name, 'brain')
        for (const entry of await entries(brain)) {
          if (entry.isDirectory() && SESSION_ID.test(entry.name)) {
            files.set(entry.name, path.join(brain, entry.name, '.system_generated', 'logs', 'transcript_full.jsonl'))
          }
        }
      }
    }
  }
  return files
}

function sessionLinks(record, provider) {
  const links = new Map()
  if (!Array.isArray(record?.providerHandleChain)) return links
  for (const link of record.providerHandleChain) {
    const handle = link?.handle
    const id = provider === 'codex' && handle?.provider === 'codex' ? handle.threadId :
      handle?.agent === provider ? handle.nativeId : null
    if (typeof id === 'string' && SESSION_ID.test(id)) links.set(id, link.codexRolloutSuffix)
  }
  return links
}

function dispatchWindows(database, logs) {
  const windows = new Map()
  if (!database) return windows
  const byId = database.prepare(`SELECT assignee_orca_session_id AS sessionId, dispatched_at AS start,
      completed_at AS end FROM dispatch_contexts WHERE id = ?`)
  const bySession = database.prepare(`SELECT dispatched_at AS start FROM dispatch_contexts
      WHERE assignee_orca_session_id = ? AND dispatched_at IS NOT NULL`)
  const starts = new Map()
  for (const log of logs) {
    if (!log.dispatchId) continue
    const row = byId.get(log.dispatchId)
    const start = time(row?.start)
    if (!row?.sessionId || !Number.isFinite(start)) continue
    if (!starts.has(row.sessionId)) {
      starts.set(row.sessionId, bySession.all(row.sessionId).map(({ start }) => time(start)))
    }
    const sessionStarts = starts.get(row.sessionId)
    if (sessionStarts.filter((at) => at === start).length !== 1) continue
    const end = Math.min(time(row.end) || log.endedAt || Infinity, ...sessionStarts.filter((at) => at > start))
    windows.set(log.id, { sessionId: row.sessionId, start, end })
  }
  return windows
}

function orcaDataDirs(home) {
  if (process.platform === 'win32') return [path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'orca')]
  if (process.platform === 'darwin') return [path.join(home, 'Library', 'Application Support', 'orca'), path.join(home, '.orca')]
  return [path.join(home, '.orca'), path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'orca')]
}

async function collectFromOrca(logs, dir, home, DatabaseSync) {
  function open(name) {
    try { return DatabaseSync ? new DatabaseSync(path.join(dir, name), { readOnly: true }) : null }
    catch { return null }
  }
  const orchestration = open('orchestration.db')
  const sessions = open('agent-session-domain.db')
  try {
    const windows = dispatchWindows(orchestration, logs)
    const getRecord = sessions?.prepare('SELECT record_json FROM agent_session_records WHERE session_id = ?')
    const indexes = new Map()
    const fileUsage = new Map()
    const results = {}
    for (const log of logs) {
      const window = log.dispatchId ? windows.get(log.id) : {
        sessionId: log.sessionId, start: log.createdAt, end: log.endedAt ?? Infinity
      }
      if (!window?.sessionId || !SESSION_ID.test(window.sessionId)) continue
      const raw = getRecord?.get(window.sessionId)?.record_json
      let record
      try { record = raw ? JSON.parse(raw) : null } catch { continue }
      if (record && record.provider !== log.agent) continue
      const provider = log.agent
      const links = sessionLinks(record, provider)
      // Legacy terminal events can carry a native session ID directly.
      if (!log.dispatchId && !links.size && !record) links.set(window.sessionId, null)
      if (!links.size) continue

      const account = record?.accountHome
      let roots
      if (provider === 'codex') {
        roots = [account?.variable === 'CODEX_HOME' ? account.path : null, process.env.CODEX_HOME,
          path.join(home, '.codex'), path.join(dir, 'codex-runtime-home', 'home')].filter(Boolean)
      } else if (provider === 'claude') {
        roots = [account?.variable === 'CLAUDE_CONFIG_DIR' ? account.path : null, process.env.CLAUDE_CONFIG_DIR,
          path.join(home, '.claude')].filter(Boolean)
      } else {
        roots = [path.join(dir, 'agy-sessions')]
      }

      let inputTokens = 0
      let cachedInputTokens = 0
      for (const [id, suffix] of links) {
        const exact = provider === 'codex' ? codexUsageFiles(roots, suffix, id) : []
        const key = JSON.stringify([provider, roots, id])
        if (!fileUsage.has(key)) {
          let usage
          for (const file of exact) {
            usage = await readUsage(file, provider, id).catch(() => null)
            if (usage) break
          }
          if (!usage) {
            const indexKey = JSON.stringify([provider, roots])
            if (!indexes.has(indexKey)) indexes.set(indexKey, await indexProviderFiles(roots, provider))
            const file = indexes.get(indexKey).get(id)
            if (file) usage = await readUsage(file, provider, id).catch(() => null)
          }
          fileUsage.set(key, usage)
        }
        const usage = fileUsage.get(key)
        if (!usage) continue
        const inWindow = ({ at }) => at >= window.start && at < window.end
        const responses = usage.responses.filter(inWindow)
        // The older counters can cover the start of a rollout resumed by a newer Codex.
        const firstResponse = responses[0]?.at ?? Infinity
        const counters = usage.counts.filter((row) => inWindow(row) && row.at < firstResponse)
        for (const row of [...responses, ...counters]) {
          inputTokens += row.inputTokens
          cachedInputTokens += row.cachedInputTokens
        }
      }
      if (inputTokens > 0) results[log.id] = { inputTokens, cachedInputTokens }
    }
    return results
  } finally {
    orchestration?.close()
    sessions?.close()
  }
}

export async function collectSessionCacheUsage(rows, { home = os.homedir(), dataDirs = orcaDataDirs(home) } = {}) {
  const logs = rows.filter((log) => PROVIDERS.has(log.agent) && (log.dispatchId || log.sessionId))
  if (!logs.length) return {}
  const { DatabaseSync } = await import('node:sqlite').catch(() => ({}))
  const results = {}
  for (const dir of dataDirs) {
    Object.assign(results, await collectFromOrca(logs, dir, home, DatabaseSync).catch(() => ({})))
  }
  return results
}

// Windows launches this inside each running WSL distro so SQLite reads its local WAL.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const rows = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  process.stdout.write(JSON.stringify(await collectSessionCacheUsage(rows)))
}
