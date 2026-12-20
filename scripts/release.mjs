#!/usr/bin/env node
// Pre-release gate: orca plugin validate/check/test + MCP server tests.
// Usage: node scripts/release.mjs [--release-entry]
//   --release-entry   also print `orca plugin release-entry . --json` (for a Git repo or a custom orca-catalog.json)
// The Orca CLI is resolved as ORCA_CLI_COMMAND -> orca.
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const orca = process.env.ORCA_CLI_COMMAND || 'orca'
const orcaBin = /\s/.test(orca) && !/^".*"$/.test(orca) ? `"${orca}"` : orca
const wantEntry = process.argv.includes('--release-entry')

const steps = [
  { name: 'orca plugin validate', cmd: `${orcaBin} plugin validate . --json` },
  { name: 'orca plugin check', cmd: `${orcaBin} plugin check . --json` },
  { name: 'orca plugin test', cmd: `${orcaBin} plugin test . --json` },
  { name: 'mcp server tests', cmd: `"${process.execPath}" --test mcp/server.test.mjs` }
]

function run(cmd) {
  return spawnSync(cmd, { cwd: root, shell: true, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
}

let failed = 0
for (const step of steps) {
  process.stdout.write(`\n== ${step.name} ==\n$ ${step.cmd}\n`)
  const res = run(step.cmd)
  if (res.stdout) process.stdout.write(res.stdout)
  if (res.stderr) process.stderr.write(res.stderr)
  if (res.status === 0) console.log(`-> PASS: ${step.name}`)
  else {
    failed++
    console.error(`-> FAIL: ${step.name} (exit ${res.status ?? res.error?.message})`)
  }
}

if (failed > 0) {
  console.error(`\n${failed} release check(s) failed.`)
  process.exit(1)
}
console.log('\nAll release checks passed.')

if (wantEntry) {
  const cmd = `${orcaBin} plugin release-entry . --json`
  console.log(`\n== release entry ==\n$ ${cmd}`)
  const res = run(cmd)
  if (res.stdout) process.stdout.write(res.stdout)
  if (res.stderr) process.stderr.write(res.stderr)
  if (res.status !== 0) {
    console.error('-> FAIL: release-entry')
    process.exit(1)
  }
  console.log('\nPublish: push this repo (tagged) to GitHub/GitLab, or add the entry above to your own orca-catalog.json.')
}
