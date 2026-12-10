/**
 * Joined networks — `cli-spec.md` §4.2, §6 (Networks); `INTENT.md`'s "Outside
 * networks" decision. A joined network belongs to an outside Compose project:
 * bardolier creates one with exactly the recorded options if it is missing, and
 * no path ever removes one. `commands/network.ts` does the command I/O.
 */

import type { Context } from './context.ts'
import { BardolierError } from './errors.ts'
import type { NetworkInfo } from './docker.ts'
import { composeProject, devContainerName } from './naming.ts'
import { discoverProjects, unreadableRoots } from './projects.ts'
import { readRootIndex } from './rootindex.ts'
import type { ProjectManifest, ProjectNetwork } from './model/project.ts'

/** Docker's own rule for a network name. */
export const NETWORK_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/
/** One DNS label, lower-case. */
export const ALIAS_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/

/** Docker's predefined networks, and Compose's key for the project's own. */
const RESERVED = new Set(['bridge', 'host', 'none', 'default'])

/** The compose service name every bardolier dev container answers to on every network it joins. */
const DEV_NAME = 'dev'

export type NetworkDifference = { network: string; option: 'internal' | 'subnet'; recorded: string; actual: string }
export type NetworkClash = { alias: string; holder: string }

export function joinedNetworks(manifest: ProjectManifest): string[] {
  return Object.keys(manifest.networks ?? {}).sort()
}

/** INVALID_ARGUMENT for a name Docker would refuse or that belongs to bardolier or Docker itself. */
export function requireNetworkName(project: string, name: string): void {
  if (!NETWORK_NAME_PATTERN.test(name)) {
    throw new BardolierError('INVALID_ARGUMENT', `\`${name}\` is not a Docker network name: letters, digits, \`_\`, \`.\` and \`-\`, starting with a letter or digit.`)
  }
  const own = `${composeProject(project)}_default`
  if (name.startsWith('bardolier_') || name === own) {
    throw new BardolierError('INVALID_ARGUMENT', `\`${name}\` belongs to bardolier (\`bardolier_*\`, or \`${own}\`), not to an outside stack.`)
  }
  if (RESERVED.has(name)) throw new BardolierError('INVALID_ARGUMENT', `\`${name}\` is Docker's own network, not an outside stack's.`)
}

/** A canonical IPv4 CIDR — the network address itself, as Docker reports it back. */
export function requireSubnet(cidr: string): void {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr)
  const octets = match ? match.slice(1, 5).map(Number) : []
  const prefix = match ? Number(match[5]) : -1
  const valid = match !== null && octets.every((o) => o <= 255) && prefix <= 32
  const address = octets.reduce((acc, o) => acc * 256 + o, 0)
  const host = prefix >= 0 && prefix < 32 ? 2 ** (32 - prefix) : 1
  if (!valid || address % host !== 0) {
    throw new BardolierError('INVALID_ARGUMENT', `\`${cidr}\` is not an IPv4 subnet in network-address form, e.g. 10.250.1.0/24.`)
  }
}

export function requireAlias(alias: string): void {
  if (!ALIAS_PATTERN.test(alias)) {
    throw new BardolierError('INVALID_ARGUMENT', `\`${alias}\` is not a usable alias: lower-case letters, digits and \`-\`, not at either end.`)
  }
}

/** Each option the existing network does not have as recorded. An absent subnet accepts any. */
export function networkDifferences(network: string, entry: ProjectNetwork, info: NetworkInfo): NetworkDifference[] {
  const differences: NetworkDifference[] = []
  const internal = entry.internal === true
  if (info.internal !== internal) differences.push({ network, option: 'internal', recorded: String(internal), actual: String(info.internal) })
  if (entry.subnet !== undefined && !info.subnets.includes(entry.subnet)) {
    differences.push({ network, option: 'subnet', recorded: entry.subnet, actual: info.subnets.join(', ') || 'none' })
  }
  return differences
}

export function mismatchError(project: string, differences: readonly NetworkDifference[]): BardolierError {
  const lines = differences.map((d) => `\`${d.network}\` ${d.option}: recorded ${d.recorded}, actual ${d.actual}`)
  return new BardolierError(
    'NETWORK_MISMATCH',
    `A network \`${project}\` joins exists with other options; nothing started:\n  ${lines.join('\n  ')}\nRecreate the network to match, or change the entry with \`bardolier network join\`.`,
    { project, differences },
  )
}

/**
 * Every recorded difference between the joined networks that exist and their entries.
 * Docker must be available; a network that does not exist yet has none.
 */
export async function joinedDifferences(ctx: Context, manifest: ProjectManifest): Promise<NetworkDifference[]> {
  const differences: NetworkDifference[] = []
  for (const name of joinedNetworks(manifest)) {
    const info = await ctx.docker.inspectNetwork(name)
    if (info !== null) differences.push(...networkDifferences(name, manifest.networks?.[name] ?? {}, info))
  }
  return differences
}

/** `up`: create each missing joined network with exactly its recorded options. */
export async function createMissingNetworks(ctx: Context, manifest: ProjectManifest): Promise<void> {
  for (const name of joinedNetworks(manifest)) {
    if ((await ctx.docker.inspectNetwork(name)) !== null) continue
    const entry = manifest.networks?.[name] ?? {}
    await ctx.docker.createNetwork(name, { internal: entry.internal === true, subnet: entry.subnet ?? null })
  }
}

/** Every other bardolier project on `network` and its aliases there, offline roots from their index. */
function otherMembers(ctx: Context, self: string, network: string): { project: string; aliases: readonly string[] }[] {
  const discovery = discoverProjects(ctx.config)
  const members: { project: string; aliases: readonly string[] }[] = []
  for (const p of discovery.projects) {
    const entry = p.manifest.networks?.[network]
    if (p.name !== self && entry !== undefined) members.push({ project: p.name, aliases: entry.aliases ?? [] })
  }
  for (const root of unreadableRoots(discovery)) {
    for (const p of readRootIndex(ctx.loaded.path, root)?.projects ?? []) {
      const aliases = p.networks?.[network]
      if (p.name !== self && aliases !== undefined) members.push({ project: p.name, aliases })
    }
  }
  return members
}

/** NETWORK_CLASH unless every name the dev container would answer to on `network` is its own. */
export function refuseAliasClash(ctx: Context, project: string, network: string, aliases: readonly string[]): void {
  const members = otherMembers(ctx, project, network)
  const clashes: NetworkClash[] = []
  for (const alias of aliases) {
    if (alias === DEV_NAME) clashes.push({ alias, holder: 'every bardolier dev container on the network (`dev`)' })
    if (alias === devContainerName(project)) clashes.push({ alias, holder: `\`${project}\`'s own container name` })
    for (const m of members) {
      if (m.aliases.includes(alias)) clashes.push({ alias, holder: `an alias of \`${m.project}\`` })
      if (alias === devContainerName(m.project)) clashes.push({ alias, holder: `\`${m.project}\`'s dev container` })
    }
  }
  for (const m of members) {
    const own = devContainerName(project)
    if (m.aliases.includes(own)) clashes.push({ alias: own, holder: `an alias of \`${m.project}\`` })
  }
  if (clashes.length === 0) return
  const lines = clashes.map((c) => `\`${c.alias}\` is already ${c.holder}`)
  throw new BardolierError('NETWORK_CLASH', `\`${project}\` cannot answer to these names on \`${network}\`:\n  ${lines.join('\n  ')}`, {
    project,
    network,
    clashes,
  })
}
