#!/usr/bin/env node
// Copies skills/quota-router/SKILL.md to ~/.agents/skills/quota-router/SKILL.md.
// Usage: node scripts/sync-skill.mjs [--dry-run] [--home <dir>]
// (HOME / USERPROFILE overrides are honored via os.homedir()).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const homeIdx = args.indexOf('--home')
const home = homeIdx >= 0 && args[homeIdx + 1] ? path.resolve(args[homeIdx + 1]) : os.homedir()

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = path.join(root, 'skills', 'quota-router', 'SKILL.md')
const target = path.join(home, '.agents', 'skills', 'quota-router', 'SKILL.md')

let content
try {
  content = fs.readFileSync(source, 'utf8')
} catch (err) {
  console.error(`[sync-skill] bundled skill not found: ${source} (${err.message})`)
  process.exit(1)
}

let existing = null
try {
  existing = fs.readFileSync(target, 'utf8')
} catch {
  existing = null
}

const status = existing === null ? 'install' : existing === content ? 'up-to-date' : 'update'
if (status === 'up-to-date') {
  console.log(`[sync-skill] up to date: ${target}`)
  process.exit(0)
}
if (dryRun) {
  console.log(`[sync-skill] dry-run: would ${status} ${target}\n             from ${source}`)
  process.exit(0)
}
try {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content, 'utf8')
  console.log(`[sync-skill] ${status === 'install' ? 'installed' : 'updated'}: ${target}`)
} catch (err) {
  console.error(`[sync-skill] failed to write ${target}: ${err.message}`)
  process.exit(1)
}
