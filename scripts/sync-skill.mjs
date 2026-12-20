#!/usr/bin/env node
// Copies skills/quota-router/SKILL.md and mcp/server.mjs (as scripts/quota-router-cli.mjs)
// to ~/.agents/skills/quota-router/ and (on Windows) automatically syncs to installed WSL distros.
// Usage: node scripts/sync-skill.mjs [--dry-run] [--home <dir>] [--no-wsl]
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const IGNORED_WSL_DISTRO_RE = /^(docker-desktop|docker-desktop-data|rancher-desktop|rancher-desktop-data|podman-machine)/i

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const noWsl = args.includes('--no-wsl') || process.env.QUOTA_ROUTER_DISABLE_WSL_SYNC === '1'
const homeIdx = args.indexOf('--home')
const explicitHome = homeIdx >= 0 && args[homeIdx + 1] ? path.resolve(args[homeIdx + 1]) : null
const home = explicitHome || os.homedir()

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const skillSource = path.join(root, 'skills', 'quota-router', 'SKILL.md')
const cliSource = path.join(root, 'mcp', 'server.mjs')
const skillDir = path.join(home, '.agents', 'skills', 'quota-router')
const skillTarget = path.join(skillDir, 'SKILL.md')
const cliTarget = path.join(skillDir, 'scripts', 'quota-router-cli.mjs')

function normalizeLf(text) {
  const lf = text.replace(/\r\n/g, '\n')
  return lf.endsWith('\n') ? lf : `${lf}\n`
}

function readUtf8(file) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

function parseWslDistroList(raw) {
  const looksUtf16Le =
    Buffer.isBuffer(raw) && ((raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe) || raw.includes(0x00))
  const text = Buffer.isBuffer(raw) ? raw.toString(looksUtf16Le ? 'utf16le' : 'utf8') : String(raw)
  const out = []
  for (const line of text.replace(/^\uFEFF/, '').replace(/\0/g, '').split(/\r?\n/)) {
    const name = line.trim()
    if (!name || IGNORED_WSL_DISTRO_RE.test(name)) continue
    if (!out.includes(name)) out.push(name)
  }
  return out
}

function uniqueMarker(prefix, body) {
  let marker = `__${prefix}_${crypto.randomBytes(6).toString('hex')}__`
  while (body.includes(marker)) {
    marker = `__${prefix}_${crypto.randomBytes(6).toString('hex')}__`
  }
  return marker
}

function buildWslSyncScript(skillLf, cliLf) {
  const skillEof = uniqueMarker('QUOTA_ROUTER_SKILL_EOF', skillLf)
  const cliEof = uniqueMarker('QUOTA_ROUTER_CLI_EOF', cliLf)
  return [
    'set -eu',
    'SKILL_DIR="$HOME/.agents/skills/quota-router"',
    'SCRIPTS_DIR="$SKILL_DIR/scripts"',
    'SKILL_FILE="$SKILL_DIR/SKILL.md"',
    'CLI_FILE="$SCRIPTS_DIR/quota-router-cli.mjs"',
    'mkdir -p "$SCRIPTS_DIR"',
    'TMP_SKILL="$SKILL_DIR/.SKILL.md.tmp.$$"',
    'TMP_CLI="$SCRIPTS_DIR/.quota-router-cli.mjs.tmp.$$"',
    'trap \'rm -f "$TMP_SKILL" "$TMP_CLI"\' EXIT',
    `cat <<'${skillEof}' > "$TMP_SKILL"`,
    skillLf.slice(0, -1),
    skillEof,
    `cat <<'${cliEof}' > "$TMP_CLI"`,
    cliLf.slice(0, -1),
    cliEof,
    'STATUS="up-to-date"',
    'if [ ! -f "$SKILL_FILE" ]; then',
    '  mv "$TMP_SKILL" "$SKILL_FILE"',
    '  STATUS="installed"',
    'elif ! cmp -s "$TMP_SKILL" "$SKILL_FILE"; then',
    '  mv "$TMP_SKILL" "$SKILL_FILE"',
    '  STATUS="updated"',
    'else',
    '  rm -f "$TMP_SKILL"',
    'fi',
    'if [ ! -f "$CLI_FILE" ] || ! cmp -s "$TMP_CLI" "$CLI_FILE"; then',
    '  mv "$TMP_CLI" "$CLI_FILE"',
    '  if [ "$STATUS" = "up-to-date" ]; then STATUS="updated"; fi',
    'else',
    '  rm -f "$TMP_CLI"',
    'fi',
    'chmod +x "$CLI_FILE" 2>/dev/null || true',
    'if [ -d "$HOME/.gemini/config/skills" ]; then',
    '  if [ -L "$HOME/.gemini/config/skills/quota-router" ] || [ ! -e "$HOME/.gemini/config/skills/quota-router" ]; then',
    '    ln -sfn "../../../.agents/skills/quota-router" "$HOME/.gemini/config/skills/quota-router" 2>/dev/null || true',
    '  fi',
    'fi',
    'if [ -d "$HOME/.claude/skills" ]; then',
    '  if [ -L "$HOME/.claude/skills/quota-router" ] || [ ! -e "$HOME/.claude/skills/quota-router" ]; then',
    '    ln -sfn "../../.agents/skills/quota-router" "$HOME/.claude/skills/quota-router" 2>/dev/null || true',
    '  fi',
    'fi',
    'printf \'QUOTA_ROUTER_SYNC|%s|%s\\n\' "$HOME" "$STATUS"',
    ''
  ].join('\n')
}

function ensureLocalLinks() {
  const targets = [
    { parent: path.join(home, '.gemini', 'config', 'skills'), posixRel: '../../../.agents/skills/quota-router' },
    { parent: path.join(home, '.claude', 'skills'), posixRel: '../../.agents/skills/quota-router' }
  ]
  for (const { parent, posixRel } of targets) {
    try {
      if (!fs.statSync(parent).isDirectory()) continue
      const linkPath = path.join(parent, 'quota-router')
      try {
        fs.lstatSync(linkPath)
        continue
      } catch {
        // link does not exist yet
      }
      if (process.platform === 'win32') fs.symlinkSync(skillDir, linkPath, 'junction')
      else fs.symlinkSync(posixRel, linkPath, 'dir')
    } catch {
      // best effort
    }
  }
}

let skillContent
try {
  skillContent = normalizeLf(fs.readFileSync(skillSource, 'utf8'))
} catch (err) {
  console.error(`[sync-skill] bundled skill not found: ${skillSource} (${err.message})`)
  process.exit(1)
}

let cliContent
try {
  cliContent = normalizeLf(fs.readFileSync(cliSource, 'utf8'))
} catch (err) {
  console.error(`[sync-skill] bundled CLI script not found: ${cliSource} (${err.message})`)
  process.exit(1)
}

const existingSkill = readUtf8(skillTarget)
const existingCli = readUtf8(cliTarget)
const skillStatus = existingSkill === null ? 'install' : existingSkill === skillContent ? 'up-to-date' : 'update'
const cliStatus = existingCli === null ? 'install' : existingCli === cliContent ? 'up-to-date' : 'update'

if (dryRun) {
  console.log(`[sync-skill] dry-run: skill=${skillStatus} (${skillTarget}), cli=${cliStatus} (${cliTarget})`)
} else {
  try {
    if (skillStatus !== 'up-to-date') {
      fs.mkdirSync(path.dirname(skillTarget), { recursive: true })
      fs.writeFileSync(skillTarget, skillContent, 'utf8')
    }
    if (cliStatus !== 'up-to-date') {
      fs.mkdirSync(path.dirname(cliTarget), { recursive: true })
      fs.writeFileSync(cliTarget, cliContent, 'utf8')
      if (process.platform !== 'win32') {
        try { fs.chmodSync(cliTarget, 0o755) } catch { /* ignore */ }
      }
    }
    ensureLocalLinks()
    const overall =
      skillStatus === 'install'
        ? 'installed'
        : skillStatus === 'update' || cliStatus !== 'up-to-date'
          ? 'updated'
          : 'up to date'
    console.log(`[sync-skill] ${overall}: ${skillTarget}`)
  } catch (err) {
    console.error(`[sync-skill] failed to write ${skillTarget}: ${err.message}`)
    process.exit(1)
  }
}

const shouldSyncWsl = process.platform === 'win32' && !noWsl && !explicitHome
if (shouldSyncWsl) {
  const listRes = spawnSync('wsl.exe', ['-l', '-q'], { timeout: 10_000, windowsHide: true, maxBuffer: 1024 * 1024 })
  if (!listRes.error && listRes.status === 0 && listRes.stdout) {
    const distros = parseWslDistroList(listRes.stdout)
    for (const distro of distros) {
      if (dryRun) {
        console.log(`[sync-skill] dry-run: would sync WSL distro ${distro} (~/.agents/skills/quota-router/)`)
        continue
      }
      const res = spawnSync('wsl.exe', ['-d', distro, '-e', 'sh'], {
        input: buildWslSyncScript(skillContent, cliContent),
        encoding: 'utf8',
        timeout: 10_000,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024
      })
      if (res.error || res.status !== 0) {
        const msg = res.error ? res.error.message : (res.stderr || res.stdout || '').trim()
        console.warn(`[sync-skill] WSL ${distro} skipped: ${msg || `exit ${res.status}`}`)
        continue
      }
      const line = (res.stdout || '').split(/\r?\n/).find((l) => l.startsWith('QUOTA_ROUTER_SYNC|'))
      const [, wslHome = '', status = 'synced'] = line ? line.split('|') : []
      console.log(`[sync-skill] WSL ${distro} ${status}: ${wslHome ? `${wslHome}/.agents/skills/quota-router/SKILL.md` : 'ok'}`)
    }
  }
}
