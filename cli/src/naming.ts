/**
 * Container and compose naming — the one place these strings are formed.
 *
 * `status` reads state by matching running containers against these names, and
 * compose generation must emit exactly the same ones. Keeping both
 * sides on this module is what stops a rename in the generator from silently
 * making every project look stopped.
 *
 * The dev container name is fixed by cli-spec.md §7's example: `bardolier-myapp`.
 */

const PREFIX = 'bardolier'

/** Compose project name — also the `com.docker.compose.project` label value. */
export function composeProject(project: string): string {
  return `${PREFIX}-${project}`
}

/** The dev container: `bardolier-myapp` (§7). */
export function devContainerName(project: string): string {
  return `${PREFIX}-${project}`
}

/** A service container: `bardolier-myapp-postgres`. */
export function serviceContainerName(project: string, service: string): string {
  return `${PREFIX}-${project}-${service}`
}

/** True for any container this tool owns; used by `down-all`. */
export function isBardolierContainer(name: string): boolean {
  return name.startsWith(`${PREFIX}-`)
}

/**
 * A hosted stack's Compose project: `bardolier_<project>-<stack>`. The `_`
 * keeps it apart from every project's `bardolier-<project>` (and from
 * `isBardolierContainer`); a stack name has no separator, so two stacks cannot collide.
 */
export function stackComposeProject(project: string, stack: string): string {
  return `${PREFIX}_${project}-${stack}`
}

/** The network a linked stack shares with the dev container (§6 Stacks); bardolier creates it, both sides declare it external. */
export function stackLinkNetwork(project: string, stack: string): string {
  return `${stackComposeProject(project, stack)}_link`
}

/** On a link network: `<project>/<stack>`, so `teardown` finds every one. */
export const LINK_LABEL = 'bardolier.stack'

/** `{ project, stack }` back from a Compose project label, or null for anything else. */
export function parseStackComposeProject(label: string): { project: string; stack: string } | null {
  if (!label.startsWith(`${PREFIX}_`)) return null
  const rest = label.slice(PREFIX.length + 1)
  const dash = rest.lastIndexOf('-')
  if (dash <= 0 || dash === rest.length - 1) return null
  return { project: rest.slice(0, dash), stack: rest.slice(dash + 1) }
}
