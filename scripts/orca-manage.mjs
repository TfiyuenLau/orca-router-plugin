#!/usr/bin/env node
// Unified Orca plugin install / update / dev-load helper for Quota Router.
// Usage:
//   node scripts/orca-manage.mjs install [--ref <tag-or-branch>] [--approve <fingerprint>]
//   node scripts/orca-manage.mjs update  [--approve <fingerprint>]
//   node scripts/orca-manage.mjs dev     [--approve <fingerprint>]
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_URL = 'https://github.com/TfiyuenLau/orca-router-plugin.git'
const PLUGIN_KEY = 'tfiyuenlau.quota-router'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const orca = process.env.ORCA_CLI_COMMAND || 'orca'
const args = process.argv.slice(2)
const action = args[0] || 'install'
const approveIdx = args.indexOf('--approve')
const approve = approveIdx >= 0 ? args[approveIdx + 1] : null
const refIdx = args.indexOf('--ref')
const ref = refIdx >= 0 ? args[refIdx + 1] : null

function runOrca(orcaArgs) {
  return spawnSync(orca, orcaArgs, {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024
  })
}

function buildOrcaArgs() {
  const base =
    action === 'update'
      ? ['plugin', 'update', PLUGIN_KEY, '--json']
      : action === 'dev'
        ? ['plugin', 'dev', 'load', root, '--json']
        : ['plugin', 'install', REPO_URL, '--json']
  if (action === 'install' && ref) base.push('--ref', ref)
  if (approve) base.push('--approve', approve)
  return base
}

if (!['install', 'update', 'dev'].includes(action)) {
  console.error('用法：node scripts/orca-manage.mjs <install|update|dev> [--approve <fingerprint>]')
  process.exit(1)
}

const orcaArgs = buildOrcaArgs()
const res = runOrca(orcaArgs)
let parsed = null
try {
  const raw = res.stdout || ''
  const idx = raw.indexOf('{')
  if (idx >= 0) parsed = JSON.parse(raw.slice(idx))
} catch {
  parsed = null
}

if (res.status === 3 || parsed?.error?.code === 'approval_required') {
  const fp = parsed?.error?.data?.approvalFingerprint
  console.log('\n该插件申请执行代码与访问宿主能力，首次安装或新增权限时需明确授权：\n')
  if (parsed?.error?.message) console.log(parsed.error.message)
  if (fp) {
    console.log(`\n确认信任后，请执行：\n  node scripts/orca-manage.mjs ${action} --approve ${fp}`)
  }
  process.exit(3)
}

if (res.status !== 0) {
  if (res.stdout) process.stdout.write(res.stdout)
  if (res.stderr) process.stderr.write(res.stderr)
  process.exit(res.status ?? 1)
}

const version = parsed?.result?.version ?? parsed?.result?.plugin?.version ?? 'latest'
const commit = parsed?.result?.resolvedCommit?.slice(0, 8) ?? ''
console.log(`✓ Quota Router ${action} 成功（v${version}${commit ? ` · ${commit}` : ''}）`)

// Always keep ~/.agents/skills/quota-router/SKILL.md aligned as well.
const syncRes = spawnSync(process.execPath, [path.join(root, 'scripts', 'sync-skill.mjs')], {
  cwd: root,
  stdio: 'inherit',
  windowsHide: true
})
if (syncRes.status !== 0) {
  process.exit(syncRes.status ?? 1)
}
