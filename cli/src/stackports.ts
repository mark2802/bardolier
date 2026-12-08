/**
 * A stack's ports as the manifest records them (§4.2, §5) — shared by
 * `workspace.ts`, `allocator.ts` and `rootindex.ts`, which must agree on the
 * order and on the name a port answers to. Its own file for the same reason
 * `portkeys.ts` is: those modules must not import each other.
 */

import type { ProjectManifest, StackPort } from './model/project.ts'

/** `(service, container_port, protocol)` — what `stack update` keeps an allocation by. */
export function stackPortKey(port: Pick<StackPort, 'service' | 'container_port' | 'protocol'>): string {
  return `${port.service}:${port.container_port}/${port.protocol}`
}

export function sortStackPorts<T extends Pick<StackPort, 'service' | 'container_port' | 'protocol'>>(ports: readonly T[]): T[] {
  return [...ports].sort((a, b) =>
    a.service !== b.service
      ? a.service < b.service ? -1 : 1
      : a.container_port !== b.container_port
        ? a.container_port - b.container_port
        : a.protocol < b.protocol ? -1 : a.protocol > b.protocol ? 1 : 0,
  )
}

/** The holder name a `PORT_UNAVAILABLE` or an offline root's index gives a stack port. */
export function stackPortHolder(stack: string, port: Pick<StackPort, 'service' | 'container_port' | 'protocol'>): string {
  return `stack ${stack}/${stackPortKey(port)}`
}

/** Every stack port a manifest holds, by stack name then port order. */
export function manifestStackPorts(manifest: ProjectManifest): { stack: string; port: StackPort }[] {
  const rows: { stack: string; port: StackPort }[] = []
  for (const name of Object.keys(manifest.stacks ?? {}).sort()) {
    for (const port of sortStackPorts(manifest.stacks?.[name]?.ports ?? [])) rows.push({ stack: name, port })
  }
  return rows
}
