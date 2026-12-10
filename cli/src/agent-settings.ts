/**
 * The agent's default settings inside a project's `home/` — `cli-spec.md` §9.
 *
 * `up` adds each key of `AGENT_DEFAULTS` that is absent and never touches one
 * that is present, so a project that sets a key keeps its value. `attribution`
 * drops Claude Code's `Co-Authored-By` trailer and "Generated with" line;
 * `statusLine` runs the script the image bundles (phase 51), guarded so an
 * image built before it shows a blank line, not an error. Written by `up`, not
 * seeded by `new`: a file in `home/` would make a fresh project fail `delete`
 * with PROJECT_HAS_DATA (§6).
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const SETTINGS_PATH = ['.claude', 'settings.json'] as const
const STATUSLINE_SCRIPT = '/usr/local/share/bardolier/statusline.sh'

const AGENT_DEFAULTS = [
  ['attribution', { commit: '', pr: '' }],
  ['statusLine', { type: 'command', command: `test -x ${STATUSLINE_SCRIPT} && exec ${STATUSLINE_SCRIPT}` }],
] as const

const settingsText = (settings: object) => JSON.stringify(settings, null, 2) + '\n'

/** Every text `up` has ever written as a whole file: the attribution-only default (phase 39) and today's. */
const DEFAULT_TEXTS: ReadonlySet<string> = new Set([
  settingsText(Object.fromEntries(AGENT_DEFAULTS.slice(0, 1))),
  settingsText(Object.fromEntries(AGENT_DEFAULTS)),
])

/** True for `path` when it is `<home>/.claude/settings.json` still holding exactly what `up` wrote — not the user's data. */
export function isUntouchedDefault(homeDir: string, path: string): boolean {
  if (path !== join(homeDir, ...SETTINGS_PATH)) return false
  try {
    return DEFAULT_TEXTS.has(readFileSync(path, 'utf8'))
  } catch {
    return false
  }
}

/** Returns true when the file was written. Unreadable or non-object JSON is left alone. */
export function ensureAgentDefaults(homeDir: string): boolean {
  const file = join(homeDir, ...SETTINGS_PATH)

  let settings: Record<string, unknown> = {}
  if (existsSync(file)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false
      settings = parsed as Record<string, unknown>
    } catch {
      return false
    }
  }
  const missing = AGENT_DEFAULTS.filter(([key]) => !(key in settings))
  if (missing.length === 0) return false

  mkdirSync(join(homeDir, SETTINGS_PATH[0]), { recursive: true })
  writeFileSync(file, settingsText({ ...settings, ...Object.fromEntries(missing) }))
  return true
}

/**
 * A Claude Code its own auto-updater installed into the project's `$HOME`
 * (`~/.local/bin/claude`), or null. It survives every rebuild and can shadow
 * the image's copy, so `up`, `update` and `status` name it (phase 41). Never
 * deleted here: it sits in the owner's `$HOME`. `lstat`, so a link whose
 * version directory has gone still counts.
 */
export function staleAgentCopy(homeDir: string): string | null {
  const path = join(homeDir, '.local', 'bin', 'claude')
  try {
    lstatSync(path)
    return path
  } catch {
    return null
  }
}
