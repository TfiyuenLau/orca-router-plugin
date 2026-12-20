// Installs the bundled /quota-router skill into the user's ~/.agents/skills directory.
// Pure Node built-ins; every function is safe to call from the plugin worker (never throws).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export interface SkillSyncOptions {
  pluginRoot?: string
  homeDir?: string
}

export interface SkillSyncResult {
  ok: boolean
  skillPath: string
  changed: boolean
  message: string
}

const SKILL_REL = path.join('skills', 'quota-router', 'SKILL.md')

function defaultPluginRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
}

/** Absolute path of the SKILL.md bundled with this plugin. */
export function getBundledSkillPath(pluginRoot?: string): string {
  return path.join(pluginRoot || defaultPluginRoot(), SKILL_REL)
}

/** Absolute path where the skill is installed for the current user. */
export function getInstalledSkillPath(homeDir?: string): string {
  return path.join(homeDir || os.homedir(), '.agents', 'skills', 'quota-router', 'SKILL.md')
}

export function isSkillInstalled(homeDir?: string): boolean {
  try {
    return fs.statSync(getInstalledSkillPath(homeDir)).isFile()
  } catch {
    return false
  }
}

/** Copy the bundled skill to the user skill directory, writing only when content differs. Never throws. */
export function syncSkillToUser(options: SkillSyncOptions = {}): SkillSyncResult {
  const target = getInstalledSkillPath(options.homeDir)
  try {
    const source = getBundledSkillPath(options.pluginRoot)
    let content: string
    try {
      content = fs.readFileSync(source, 'utf8')
    } catch (err) {
      return { ok: false, skillPath: target, changed: false, message: `Bundled skill not found at ${source}: ${errMessage(err)}` }
    }
    let existing: string | null = null
    try {
      existing = fs.readFileSync(target, 'utf8')
    } catch {
      existing = null
    }
    if (existing === content) {
      return { ok: true, skillPath: target, changed: false, message: 'Skill already up to date' }
    }
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content, 'utf8')
    return {
      ok: true,
      skillPath: target,
      changed: true,
      message: existing === null ? 'Skill installed' : 'Skill updated'
    }
  } catch (err) {
    return { ok: false, skillPath: target, changed: false, message: `Skill sync failed: ${errMessage(err)}` }
  }
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
