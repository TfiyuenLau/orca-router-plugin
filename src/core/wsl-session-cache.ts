import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parseWslDistroList } from '../skill-sync.ts'
import type { SessionCacheUsage } from '../types.ts'
import type { SessionCacheLog } from './session-cache.mjs'

function runWsl(args: string[], input?: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile('wsl.exe', args, {
      timeout: 10_000, windowsHide: true, encoding: 'buffer', maxBuffer: 256 * 1024
    }, (error, stdout) => error ? reject(error) : resolve(stdout))
    child.stdin?.on('error', () => {})
    child.stdin?.end(input)
  })
}

export async function collectWslSessionCacheUsage(logs: SessionCacheLog[]): Promise<Record<string, SessionCacheUsage>> {
  if (process.platform !== 'win32' || !logs.length) return {}
  const distros = parseWslDistroList(await runWsl(['--list', '--running', '--quiet']).catch(() => ''))
  const collector = fileURLToPath(new URL('./session-cache.mjs', import.meta.url))
  const input = JSON.stringify(logs)
  const results = await Promise.allSettled(distros.map(async (distro) => {
    const args = ['--distribution', distro, '--exec']
    const script = (await runWsl([...args, 'wslpath', '-a', collector])).toString('utf8').trim()
    const result = await runWsl([...args, 'node', script], input)
    return JSON.parse(result.toString('utf8')) as Record<string, SessionCacheUsage>
  }))
  return Object.assign({}, ...results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []))
}
