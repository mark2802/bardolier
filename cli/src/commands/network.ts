/**
 * `bardolier network join | list` — `cli-spec.md` §6 (Networks); `networks.ts`
 * holds the rules. Modelled on `stack link`: recorded now, applied at the next
 * `up`, refused while the dev container runs.
 */

import type { Context } from '../context.ts'
import { BardolierError } from '../errors.ts'
import { attachedKeys } from '../compose.ts'
import {
  joinedNetworks,
  mismatchError,
  networkDifferences,
  refuseAliasClash,
  requireAlias,
  requireNetworkName,
  requireSubnet,
} from '../networks.ts'
import type { ProjectManifest, ProjectNetwork } from '../model/project.ts'
import type { NetworkJoinOutput, NetworkListOutput, NetworkRow } from '../model/network.ts'
import type { DiscoveredProject } from '../projects.ts'
import { regenerateCompose, requireProject, writeManifest } from '../workspace.ts'
import { requireDevStopped } from './stack.ts'

export type NetworkJoinRequest = {
  readonly project: string | undefined
  readonly network: string | undefined
  readonly off: boolean
  readonly internal: boolean
  readonly subnet: string | undefined
  readonly aliases: readonly string[]
}

function sameEntry(a: ProjectNetwork | undefined, b: ProjectNetwork): boolean {
  return a !== undefined && a.internal === b.internal && a.subnet === b.subnet && (a.aliases ?? []).join() === (b.aliases ?? []).join()
}

function persist(ctx: Context, project: DiscoveredProject, networks: Record<string, ProjectNetwork>): void {
  const next: ProjectManifest = { ...project.manifest, networks }
  if (Object.keys(networks).length === 0) delete next.networks
  writeManifest(ctx, project.dir, next)
  regenerateCompose(project.dir, next, attachedKeys(next).length > 0 ? ctx.catalogue().catalogue : null)
}

export async function runNetworkJoin(ctx: Context, request: NetworkJoinRequest): Promise<NetworkJoinOutput> {
  const project = requireProject(ctx, request.project)
  const network = request.network
  if (!network) throw new BardolierError('INVALID_ARGUMENT', 'Usage: bardolier network join <project> <network> [--internal] [--subnet <cidr>] [--alias <name>]... [--off]')
  requireNetworkName(project.name, network)
  const current = project.manifest.networks?.[network]
  const others = Object.fromEntries(Object.entries(project.manifest.networks ?? {}).filter(([name]) => name !== network))

  if (request.off) {
    if (request.internal || request.subnet !== undefined || request.aliases.length > 0) {
      throw new BardolierError('INVALID_ARGUMENT', '`--off` takes no other option.')
    }
    const base = { project: project.name, network, joined: false, internal: false, subnet: null, aliases: [] }
    if (current === undefined) return { ...base, changed: false }
    await requireDevStopped(ctx, project, 'leaving a network')
    persist(ctx, project, others)
    return { ...base, changed: true }
  }

  if (request.subnet !== undefined) requireSubnet(request.subnet)
  for (const alias of request.aliases) requireAlias(alias)
  const aliases = [...new Set(request.aliases)].sort()
  const entry: ProjectNetwork = {
    ...(request.internal ? { internal: true as const } : {}),
    ...(request.subnet === undefined ? {} : { subnet: request.subnet }),
    ...(aliases.length > 0 ? { aliases } : {}),
  }
  const output = { project: project.name, network, joined: true, internal: request.internal, subnet: request.subnet ?? null, aliases }
  if (sameEntry(current, entry)) return { ...output, changed: false }

  await requireDevStopped(ctx, project, 'joining a network')
  refuseAliasClash(ctx, project.name, network, aliases)
  if (await ctx.docker.available()) {
    const info = await ctx.docker.inspectNetwork(network)
    const differences = info === null ? [] : networkDifferences(network, entry, info)
    if (differences.length > 0) throw mismatchError(project.name, differences)
  }
  persist(ctx, project, { ...others, [network]: entry })
  return { ...output, changed: true }
}

export function renderNetworkJoin(output: NetworkJoinOutput): string[] {
  if (!output.joined) {
    if (!output.changed) return [`${output.project} does not join \`${output.network}\`.`]
    return [`${output.project} no longer joins \`${output.network}\`; it applies at the next \`up\`. The network itself is left in place.`]
  }
  const options = [output.internal ? 'internal' : null, output.subnet, output.aliases.length > 0 ? `aliases ${output.aliases.join(', ')}` : null]
    .filter((o) => o !== null)
    .join(', ')
  const what = `joins \`${output.network}\`${options ? ` (${options})` : ''}`
  if (!output.changed) return [`${output.project} already ${what}.`]
  return [
    `${output.project} now ${what}; it applies at the next \`up\`, which creates the network if it is missing.`,
    '  Not isolation: published host ports stay reachable from any container through host.docker.internal.',
  ]
}

export async function collectNetworkList(ctx: Context, name: string | undefined): Promise<NetworkListOutput> {
  const project = requireProject(ctx, name)
  const available = await ctx.docker.available()
  const networks: NetworkRow[] = []
  for (const network of joinedNetworks(project.manifest)) {
    const entry = project.manifest.networks?.[network] ?? {}
    const info = available ? await ctx.docker.inspectNetwork(network) : null
    const differences = info === null ? [] : networkDifferences(network, entry, info).map(({ option, recorded, actual }) => ({ option, recorded, actual }))
    networks.push({
      name: network,
      internal: entry.internal === true,
      subnet: entry.subnet ?? null,
      aliases: [...(entry.aliases ?? [])],
      exists: available ? info !== null : null,
      matches: info === null ? null : differences.length === 0,
      differences,
    })
  }
  return { project: project.name, networks }
}

export function renderNetworkList(output: NetworkListOutput): string[] {
  if (output.networks.length === 0) {
    return [`${output.project} joins no networks.`, '', `Join one with: bardolier network join ${output.project} <network>`]
  }
  const lines = [`${output.project} networks:`]
  for (const n of output.networks) {
    const options = [n.internal ? 'internal' : null, n.subnet, n.aliases.length > 0 ? `aliases ${n.aliases.join(', ')}` : null].filter((o) => o !== null)
    const state = n.exists === null ? 'Docker unavailable' : !n.exists ? 'missing — `up` creates it' : n.matches ? 'exists, matches' : 'exists, DIFFERS'
    lines.push(`  ${n.name}${options.length > 0 ? `  (${options.join(', ')})` : ''}  ${state}`)
    for (const d of n.differences) lines.push(`    ${d.option}: recorded ${d.recorded}, actual ${d.actual}`)
  }
  return lines
}
