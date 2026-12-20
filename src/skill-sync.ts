// Installs the bundled /quota-router skill and standalone CLI runner into the user's
// ~/.agents/skills/quota-router directory (and automatically into installed WSL distros on Windows).
// Pure Node built-ins; every function is safe to call from the plugin worker (never throws).
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export interface SkillSyncOptions {
  pluginRoot?: string
  homeDir?: string
  /** Whether to also sync into installed WSL distros on Windows (defaults to true when homeDir is omitted on win32). */
  syncWsl?: boolean
  /** Timeout per WSL command in ms (default 10000). */
  wslTimeoutMs?: number
}

export interface WslSkillSyncTarget {
  distro: string
  ok: boolean
  changed: boolean
  skillPath: string | null
  message: string
}

export interface SkillSyncResult {
  ok: boolean
  skillPath: string
  cliPath: string
  changed: boolean
  message: string
  wslTargets?: WslSkillSyncTarget[]
}

const SKILL_REL = path.join('skills', 'quota-router', 'SKILL.md')
const CLI_REL = path.join('mcp', 'server.mjs')
const IGNORED_WSL_DISTRO_RE = /^(docker-desktop|docker-desktop-data|rancher-desktop|rancher-desktop-data|podman-machine)/i

function defaultPluginRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
}

function normalizeLf(text: string): string {
  const lf = text.replace(/\r\n/g, '\n')
  return lf.endsWith('\n') ? lf : `${lf}\n`
}

/** Absolute path of the SKILL.md bundled with this plugin. */
export function getBundledSkillPath(pluginRoot?: string): string {
  return path.join(pluginRoot || defaultPluginRoot(), SKILL_REL)
}

/** Absolute path of the zero-dependency MCP/CLI script bundled with this plugin. */
export function getBundledCliPath(pluginRoot?: string): string {
  return path.join(pluginRoot || defaultPluginRoot(), CLI_REL)
}

/** Absolute path where the skill is installed for the current user. */
export function getInstalledSkillPath(homeDir?: string): string {
  return path.join(homeDir || os.homedir(), '.agents', 'skills', 'quota-router', 'SKILL.md')
}

/** Absolute path where the standalone CLI fallback script is installed alongside the skill. */
export function getInstalledCliPath(homeDir?: string): string {
  return path.join(homeDir || os.homedir(), '.agents', 'skills', 'quota-router', 'scripts', 'quota-router-cli.mjs')
}

export function isSkillInstalled(homeDir?: string): boolean {
  try {
    return fs.statSync(getInstalledSkillPath(homeDir)).isFile()
  } catch {
    return false
  }
}

export function isIgnoredWslDistro(name: string): boolean {
  return IGNORED_WSL_DISTRO_RE.test(name.trim())
}

/** Parse raw stdout from `wsl.exe -l -q` (UTF-16LE or UTF-8) into user distro names. */
export function parseWslDistroList(raw: Buffer | string): string[] {
  let text: string
  if (Buffer.isBuffer(raw)) {
    const looksUtf16Le =
      (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe) || raw.includes(0x00)
    text = raw.toString(looksUtf16Le ? 'utf16le' : 'utf8')
  } else {
    text = raw
  }
  const cleaned = text.replace(/^\uFEFF/, '').replace(/\0/g, '')
  const out: string[] = []
  for (const line of cleaned.split(/\r?\n/)) {
    const name = line.trim()
    if (!name || isIgnoredWslDistro(name)) continue
    if (!out.includes(name)) out.push(name)
  }
  return out
}

function uniqueMarker(prefix: string, body: string): string {
  let marker = `__${prefix}_${crypto.randomBytes(6).toString('hex')}__`
  while (body.includes(marker)) {
    marker = `__${prefix}_${crypto.randomBytes(6).toString('hex')}__`
  }
  return marker
}

/** Build a POSIX sh script that atomically syncs SKILL.md + CLI script + agent skill symlinks inside WSL. */
export function buildWslSyncScript(skillContent: string, cliContent: string): string {
  const skillLf = normalizeLf(skillContent)
  const cliLf = normalizeLf(cliContent)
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

function listWslDistros(timeoutMs: number): string[] {
  try {
    const res = spawnSync('wsl.exe', ['-l', '-q'], {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 1024 * 1024
    })
    if (res.error || res.status !== 0 || !res.stdout) return []
    return parseWslDistroList(res.stdout)
  } catch {
    return []
  }
}

function syncSingleWslDistro(
  distro: string,
  skillContent: string,
  cliContent: string,
  timeoutMs: number
): WslSkillSyncTarget {
  try {
    const script = buildWslSyncScript(skillContent, cliContent)
    const res = spawnSync('wsl.exe', ['-d', distro, '-e', 'sh'], {
      input: script,
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024
    })
    if (res.error) {
      return {
        distro,
        ok: false,
        changed: false,
        skillPath: null,
        message: `WSL ${distro} sync error: ${errMessage(res.error)}`
      }
    }
    if (res.status !== 0) {
      const detail = (res.stderr || res.stdout || '').trim()
      return {
        distro,
        ok: false,
        changed: false,
        skillPath: null,
        message: `WSL ${distro} exited ${res.status}${detail ? `: ${detail}` : ''}`
      }
    }
    const markerLine = (res.stdout || '')
      .split(/\r?\n/)
      .find((line) => line.startsWith('QUOTA_ROUTER_SYNC|'))
    if (markerLine) {
      const [, wslHome = '', status = 'updated'] = markerLine.split('|')
      return {
        distro,
        ok: true,
        changed: status === 'installed' || status === 'updated',
        skillPath: wslHome ? `${wslHome}/.agents/skills/quota-router/SKILL.md` : null,
        message: status === 'installed' ? 'installed' : status === 'updated' ? 'updated' : 'up to date'
      }
    }
    return {
      distro,
      ok: true,
      changed: true,
      skillPath: null,
      message: 'synced'
    }
  } catch (err) {
    return {
      distro,
      ok: false,
      changed: false,
      skillPath: null,
      message: `WSL ${distro} sync failed: ${errMessage(err)}`
    }
  }
}

function writeIfChanged(targetPath: string, content: string, executable = false): 'installed' | 'updated' | 'up-to-date' {
  let existing: string | null = null
  try {
    existing = fs.readFileSync(targetPath, 'utf8')
  } catch {
    existing = null
  }
  if (existing === content) return 'up-to-date'
  fs.mkdirSync(path.dirname(targetPath), { recursive: true })
  fs.writeFileSync(targetPath, content, 'utf8')
  if (executable && process.platform !== 'win32') {
    try {
      fs.chmodSync(targetPath, 0o755)
    } catch {
      // ignore chmod failures on restricted filesystems
    }
  }
  return existing === null ? 'installed' : 'updated'
}

function ensureLocalSkillLinks(homeDir: string): void {
  const skillDir = path.join(homeDir, '.agents', 'skills', 'quota-router')
  const candidates = [
    {
      parent: path.join(homeDir, '.gemini', 'config', 'skills'),
      posixRel: '../../../.agents/skills/quota-router'
    },
    {
      parent: path.join(homeDir, '.claude', 'skills'),
      posixRel: '../../.agents/skills/quota-router'
    }
  ]

  for (const { parent, posixRel } of candidates) {
    try {
      if (!fs.statSync(parent).isDirectory()) continue
      const linkPath = path.join(parent, 'quota-router')
      let exists = false
      try {
        fs.lstatSync(linkPath)
        exists = true
      } catch {
        exists = false
      }
      if (exists) continue
      if (process.platform === 'win32') {
        fs.symlinkSync(skillDir, linkPath, 'junction')
      } else {
        fs.symlinkSync(posixRel, linkPath, 'dir')
      }
    } catch {
      // Best-effort link creation; never fail skill sync.
    }
  }
}

/** Copy the bundled skill + CLI runner to the user skill directory (and WSL distros on Windows). Never throws. */
export function syncSkillToUser(options: SkillSyncOptions = {}): SkillSyncResult {
  const homeDir = options.homeDir || os.homedir()
  const target = getInstalledSkillPath(homeDir)
  const cliTarget = getInstalledCliPath(homeDir)
  try {
    const source = getBundledSkillPath(options.pluginRoot)
    const cliSource = getBundledCliPath(options.pluginRoot)
    let skillContent: string
    try {
      skillContent = normalizeLf(fs.readFileSync(source, 'utf8'))
    } catch (err) {
      return {
        ok: false,
        skillPath: target,
        cliPath: cliTarget,
        changed: false,
        message: `Bundled skill not found at ${source}: ${errMessage(err)}`
      }
    }

    let cliContent: string | null = null
    try {
      cliContent = normalizeLf(fs.readFileSync(cliSource, 'utf8'))
    } catch {
      cliContent = null
    }

    const skillStatus = writeIfChanged(target, skillContent, false)
    const cliStatus = cliContent !== null ? writeIfChanged(cliTarget, cliContent, true) : 'up-to-date'
    ensureLocalSkillLinks(homeDir)

    const localChanged = skillStatus !== 'up-to-date' || cliStatus !== 'up-to-date'
    const baseMsg =
      skillStatus === 'installed'
        ? 'Skill installed'
        : localChanged
          ? 'Skill updated'
          : 'Skill already up to date'

    const shouldSyncWsl =
      options.syncWsl ??
      (process.platform === 'win32' &&
        !options.homeDir &&
        process.env.QUOTA_ROUTER_DISABLE_WSL_SYNC !== '1')

    if (!shouldSyncWsl) {
      return { ok: true, skillPath: target, cliPath: cliTarget, changed: localChanged, message: baseMsg }
    }

    const timeoutMs = options.wslTimeoutMs ?? 10_000
    const distros = listWslDistros(timeoutMs)
    if (distros.length === 0) {
      return { ok: true, skillPath: target, cliPath: cliTarget, changed: localChanged, message: baseMsg }
    }

    const wslTargets = distros.map((distro) =>
      syncSingleWslDistro(distro, skillContent, cliContent ?? '', timeoutMs)
    )
    const wslChanged = wslTargets.some((t) => t.changed)
    const okWsl = wslTargets.filter((t) => t.ok)
    const failedWsl = wslTargets.filter((t) => !t.ok)
    const wslSummaryParts: string[] = []
    if (okWsl.length > 0) {
      wslSummaryParts.push(`WSL: ${okWsl.map((t) => `${t.distro} (${t.message})`).join(', ')}`)
    }
    if (failedWsl.length > 0) {
      wslSummaryParts.push(`WSL failed: ${failedWsl.map((t) => t.distro).join(', ')}`)
    }
    const message = wslSummaryParts.length > 0 ? `${baseMsg} · ${wslSummaryParts.join('; ')}` : baseMsg
    return {
      ok: true,
      skillPath: target,
      cliPath: cliTarget,
      changed: localChanged || wslChanged,
      message,
      wslTargets
    }
  } catch (err) {
    return {
      ok: false,
      skillPath: target,
      cliPath: cliTarget,
      changed: false,
      message: `Skill sync failed: ${errMessage(err)}`
    }
  }
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
