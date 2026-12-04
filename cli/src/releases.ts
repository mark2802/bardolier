/**
 * The publisher's current Claude Code release — `cli-spec.md` §6 (Images),
 * phase 41. The one network call bardolier makes on its own behalf, made only by
 * `build` and `update`, never by `up`.
 *
 * `build` passes the resolved `X.Y.Z` rather than `latest` so Docker's cache
 * misses exactly when a release is new: the literal `latest` is the same build
 * arg every time, so the cached install step would be reused forever.
 */

import { BardolierError } from './errors.ts'

export const CLAUDE_CODE_RELEASES = 'https://downloads.claude.ai/claude-code-releases'

const LOOKUP_TIMEOUT_MS = 15_000

export type Releases = {
  /** The current release as `X.Y.Z`. Throws RELEASE_LOOKUP_FAILED. */
  latestClaudeCode(): Promise<string>
}

export function createReleases(): Releases {
  return {
    async latestClaudeCode() {
      let text: string
      try {
        const response = await fetch(`${CLAUDE_CODE_RELEASES}/latest`, { signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        text = (await response.text()).trim()
      } catch (cause) {
        throw new BardolierError(
          'RELEASE_LOOKUP_FAILED',
          `Could not fetch the current Claude Code release from ${CLAUDE_CODE_RELEASES}: ${(cause as Error).message}. Retry when it is reachable; \`bardolier build --claude-code-version X.Y.Z\` needs no lookup.`,
        )
      }
      if (!/^\d+\.\d+\.\d+$/.test(text)) {
        throw new BardolierError('RELEASE_LOOKUP_FAILED', `The release server answered \`${text.slice(0, 40)}\`, not a version.`)
      }
      return text
    },
  }
}
