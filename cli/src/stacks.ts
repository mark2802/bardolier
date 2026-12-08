/**
 * Hosted compose stacks — `cli-spec.md` §3, §5, §6 (Stacks), §9; `INTENT.md`'s
 * "Arbitrary compose" decision. The pure half: paths, validation, the derived
 * file, observed state. `commands/stack.ts` does the I/O.
 *
 * Only the shapes phase 42 proved are accepted. Everything else is refused at
 * `add`/`update`, every problem at once, because a stack must leave with its
 * project and publish only what §5 allocated.
 */

import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { parseDocument } from 'yaml'
import type { ComposeContainer, StackTarget } from './docker.ts'
import { STACKS_DIR, workDir } from './layout.ts'
import { stackComposeProject } from './naming.ts'
import { STACK_PROTOCOLS, type ProjectStack, type StackPort, type StackProtocol } from './model/project.ts'
import type { StackProblem, StackState } from './model/stack.ts'

export const STACK_COMPOSE = 'compose.yml'
export const STACK_ENV = 'stack.env'
export const STACK_DERIVED = 'derived.yml'
export const STACK_VOLUMES = 'volumes'
/** Under `volumes/`: anonymous and image `VOLUME` paths, per service. */
export const STACK_PATHS = '_paths'
export const STACK_NAME_PATTERN = /^[a-z0-9]+$/

export function stacksDir(projectDir: string): string {
  return join(projectDir, STACKS_DIR)
}

export function stackDir(projectDir: string, name: string): string {
  return join(stacksDir(projectDir), name)
}

/** What the stack's relative paths resolve against: `work/<project_dir>`, else the stack folder. */
export function stackProjectDirectory(projectDir: string, name: string, stack: Pick<ProjectStack, 'project_dir'>): string {
  return stack.project_dir === undefined ? stackDir(projectDir, name) : join(workDir(projectDir), stack.project_dir)
}

export function stackTarget(
  projectDir: string,
  project: string,
  name: string,
  stack: Pick<ProjectStack, 'project_dir'>,
  withDerived: boolean,
): StackTarget {
  const dir = stackDir(projectDir, name)
  return {
    project: stackComposeProject(project, name),
    projectDirectory: stackProjectDirectory(projectDir, name, stack),
    envFile: join(dir, STACK_ENV),
    files: withDerived ? [join(dir, STACK_COMPOSE), join(dir, STACK_DERIVED)] : [join(dir, STACK_COMPOSE)],
  }
}

// ── Reading the Compose model ────────────────────────────────────────────────

type Obj = Record<string, unknown>

function obj(value: unknown): Obj {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Obj) : {}
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : null
}

function sortedKeys(value: unknown): string[] {
  return Object.keys(obj(value)).sort()
}

/** The owner's services, as the stored file declares them, minus profiled ones (never started without `--profile`). */
export function declaredServices(composeText: string): string[] {
  const raw = obj(parseDocument(composeText).toJS())
  return sortedKeys(raw['services']).filter((name) => list(obj(obj(raw['services'])[name])['profiles']).length === 0)
}

// ── Ports ────────────────────────────────────────────────────────────────────

/** One published port in the owner's file, before allocation. */
export type PublishedPort = {
  readonly service: string
  readonly container_port: number
  readonly protocol: StackProtocol
  /** The owner's number: where allocation starts (§5). */
  readonly published: number
  readonly host_ip: string | null
}

type RawPort = { host_ip: string | null; published: string | null; target: string; protocol: string }

/** Compose short syntax: `[[ip:]published:]target[/protocol]`, the ip possibly `[bracketed]`. */
export function parseShortPort(spec: string): RawPort {
  let rest = spec
  let protocol = 'tcp'
  const slash = rest.lastIndexOf('/')
  if (slash !== -1) {
    protocol = rest.slice(slash + 1)
    rest = rest.slice(0, slash)
  }
  let hostIp: string | null = null
  if (rest.startsWith('[')) {
    const close = rest.indexOf(']')
    hostIp = rest.slice(1, close === -1 ? undefined : close)
    rest = close === -1 ? '' : rest.slice(close + 1).replace(/^:/, '')
  }
  const parts = rest.split(':')
  let published: string | null = null
  let target = parts[parts.length - 1] ?? ''
  if (parts.length === 2) published = parts[0] ?? null
  else if (parts.length > 2) {
    published = parts[parts.length - 2] ?? null
    hostIp = parts.slice(0, -2).join(':')
  }
  if (published === '') published = null
  if (hostIp === '') hostIp = null
  target = target.trim()
  return { host_ip: hostIp, published, target, protocol }
}

function rawPort(entry: unknown): RawPort {
  if (typeof entry === 'string' || typeof entry === 'number') return parseShortPort(String(entry))
  const long = obj(entry)
  return {
    host_ip: text(long['host_ip']),
    published: text(long['published']),
    target: text(long['target']) ?? '',
    protocol: text(long['protocol']) ?? 'tcp',
  }
}

function portNumber(value: string): number | null {
  if (!/^\d+$/.test(value)) return null
  const port = Number(value)
  return port >= 1 && port <= 65535 ? port : null
}

/** Every published port of one service, with the problems that make one unusable. */
function servicePorts(service: string, definition: Obj, problems: StackProblem[]): PublishedPort[] {
  const ports: PublishedPort[] = []
  const replicas = Math.max(Number(obj(definition['deploy'])['replicas'] ?? 1) || 1, Number(definition['scale'] ?? 1) || 1)
  for (const entry of list(definition['ports'])) {
    const raw = rawPort(entry)
    const shown = typeof entry === 'string' || typeof entry === 'number' ? `"${entry}"` : JSON.stringify(entry)
    const refuse = (problem: string, fix: string) => problems.push({ service, problem: `port ${shown}: ${problem}`, fix })
    if ([raw.published, raw.target, raw.host_ip].some((part) => part?.includes('${'))) {
      refuse('a variable in the port', 'write the number itself; bardolier allocates the host side and must know where to start')
      continue
    }
    if (raw.published === null) {
      refuse('no host side', 'publish an explicit host port (`8080:80`), or drop the entry if nothing outside needs it')
      continue
    }
    if (raw.published.includes('-') || raw.target.includes('-')) {
      refuse('a port range', 'publish each port on its own line')
      continue
    }
    const published = portNumber(raw.published)
    const target = portNumber(raw.target)
    if (published === null || target === null) {
      refuse('not a port number', 'use a number between 1 and 65535')
      continue
    }
    if (!(STACK_PROTOCOLS as readonly string[]).includes(raw.protocol)) {
      refuse(`protocol \`${raw.protocol}\``, 'use tcp or udp')
      continue
    }
    if (replicas > 1) {
      refuse(`published on a service with ${replicas} replicas`, 'run one replica, or stop publishing the port')
      continue
    }
    ports.push({ service, container_port: target, protocol: raw.protocol as StackProtocol, published, host_ip: raw.host_ip })
  }
  return ports
}

/** The ports to allocate: one per `(service, container_port, protocol)`, sorted. */
export function publishedKeys(ports: readonly PublishedPort[]): PublishedPort[] {
  const seen = new Map<string, PublishedPort>()
  for (const port of ports) {
    const key = `${port.service}:${port.container_port}/${port.protocol}`
    if (!seen.has(key)) seen.set(key, port)
  }
  return [...seen.values()]
}

// ── Paths ────────────────────────────────────────────────────────────────────

/** realpath of the longest existing prefix, so a symlink cannot carry a path out of the project. */
function canonical(path: string): string {
  let head = path
  const tail: string[] = []
  while (!existsSync(head)) {
    const parent = dirname(head)
    if (parent === head) return path
    tail.unshift(basename(head))
    head = parent
  }
  try {
    return join(realpathSync(head), ...tail)
  } catch {
    return path
  }
}

function within(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

// ── Validation ───────────────────────────────────────────────────────────────

export type StackValidation = {
  readonly problems: StackProblem[]
  /** Owner-file ports, in file order (the derived file keeps it). */
  readonly ports: PublishedPort[]
  /** Paths the stack resolves inside `work/` — the agent can write to them. Sorted. */
  readonly workReads: string[]
}

/** Problems visible only in the raw file: Compose resolves `include`/`extends` before it prints a model. */
export function rawProblems(composeText: string): StackProblem[] {
  const problems: StackProblem[] = []
  const document = parseDocument(composeText)
  if (document.errors.length > 0) {
    return [{ service: null, problem: `not valid YAML: ${document.errors[0]?.message ?? 'parse error'}`, fix: 'fix the file' }]
  }
  const raw = obj(document.toJS())
  if (raw['include'] !== undefined) {
    problems.push({ service: null, problem: '`include:` pulls in files from elsewhere', fix: 'inline the included services into this file' })
  }
  for (const service of sortedKeys(raw['services'])) {
    const extendsValue = obj(raw['services'])[service] ? obj(obj(raw['services'])[service])['extends'] : undefined
    if (extendsValue !== undefined && obj(extendsValue)['file'] !== undefined) {
      problems.push({ service, problem: '`extends: file:` reads another file', fix: 'inline the extended service, or extend one in this file' })
    }
  }
  return problems
}

/**
 * Validate a Compose model (`config --format json`) for a project at
 * `projectDir`. Run on the `--no-interpolate` model at `add`/`update`, and on
 * the interpolated one at `up`, since `stack.env` can change between the two.
 */
export function validateModel(model: unknown, projectDir: string): StackValidation {
  const problems: StackProblem[] = []
  const ports: PublishedPort[] = []
  const reads = new Set<string>()
  const project = canonical(projectDir)
  const work = canonical(workDir(projectDir))
  const root = obj(model)

  const checkPath = (service: string | null, what: string, path: string | null) => {
    if (path === null) return
    if (path.includes('${')) {
      problems.push({ service, problem: `${what} \`${path}\` depends on a variable`, fix: 'write the path itself; a variable can point it out of the project' })
      return
    }
    if (!isAbsolute(path)) return
    const real = canonical(path)
    if (!within(project, real)) {
      problems.push({ service, problem: `${what} \`${path}\` is outside the project folder`, fix: `move it under ${projectDir}; a stack must leave with its project` })
      return
    }
    if (within(work, real)) reads.add(path)
  }

  for (const name of sortedKeys(root['volumes'])) {
    const volume = obj(obj(root['volumes'])[name])
    if (volume['external']) problems.push({ service: null, problem: `volume \`${name}\` is external`, fix: 'declare it without `external:`; bardolier binds it under the stack' })
    const driver = text(volume['driver'])
    if (driver !== null && driver !== 'local') problems.push({ service: null, problem: `volume \`${name}\` uses driver \`${driver}\``, fix: 'drop the driver; bardolier binds it under the stack' })
    if (Object.keys(obj(volume['driver_opts'])).length > 0) problems.push({ service: null, problem: `volume \`${name}\` sets driver_opts`, fix: 'drop driver_opts; bardolier binds it under the stack' })
    if (name === STACK_PATHS) problems.push({ service: null, problem: `volume \`${name}\` collides with bardolier's own folder`, fix: 'rename the volume' })
  }
  for (const name of sortedKeys(root['networks'])) {
    if (obj(obj(root['networks'])[name])['external']) {
      problems.push({ service: null, problem: `network \`${name}\` is external`, fix: 'drop it; a stack gets its own network' })
    }
  }
  for (const kind of ['secrets', 'configs'] as const) {
    for (const name of sortedKeys(root[kind])) {
      const entry = obj(obj(root[kind])[name])
      if (entry['external']) problems.push({ service: null, problem: `${kind.slice(0, -1)} \`${name}\` is external`, fix: 'use a file inside the project' })
      checkPath(null, `${kind.slice(0, -1)} \`${name}\` file`, text(entry['file']))
    }
  }

  for (const service of sortedKeys(root['services'])) {
    const definition = obj(obj(root['services'])[service])
    if (definition['network_mode'] === 'host') {
      problems.push({ service, problem: '`network_mode: host` publishes every port unallocated', fix: 'drop it and publish the ports the service needs' })
    }
    ports.push(...servicePorts(service, definition, problems))

    for (const entry of list(definition['volumes'])) {
      const volume = obj(entry)
      const type = text(volume['type'])
      const source = text(volume['source'])
      if (type === 'bind') checkPath(service, 'bind source', source)
      else if (type === 'volume') {
        // Uninterpolated, `${HOME}/x:/x` reads as a named volume; interpolated, it is a bind anywhere.
        if (source?.includes('${')) checkPath(service, 'volume source', source)
        else if (obj(volume['volume'])['subpath'] !== undefined) {
          problems.push({ service, problem: `volume \`${source ?? ''}\` mounts a subpath`, fix: 'mount the whole volume' })
        }
      } else if (type !== 'tmpfs') {
        problems.push({ service, problem: `a \`${type ?? 'unknown'}\` mount at \`${text(volume['target']) ?? ''}\``, fix: 'use a bind inside the project, a named volume, or tmpfs' })
      }
    }
    for (const entry of list(definition['env_file'])) {
      checkPath(service, 'env_file', typeof entry === 'string' ? entry : text(obj(entry)['path']))
    }
    if (definition['build'] !== undefined) {
      const build = obj(definition['build'])
      const context = text(build['context']) ?? (typeof definition['build'] === 'string' ? definition['build'] : null)
      if (context !== null && (/^[a-z]+:\/\//i.test(context) || context.startsWith('git@'))) {
        problems.push({ service, problem: `build context \`${context}\` is remote`, fix: 'clone it under work/ and build from there' })
      } else checkPath(service, 'build context', context)
      const dockerfile = text(build['dockerfile'])
      if (dockerfile !== null && isAbsolute(dockerfile)) checkPath(service, 'dockerfile', dockerfile)
      if (Object.keys(obj(build['additional_contexts'])).length > 0) {
        problems.push({ service, problem: 'build uses additional_contexts', fix: 'build from one context inside the project' })
      }
    }
  }

  return { problems, ports, workReads: [...reads].sort() }
}

// ── Port plan (`add`, `update`) ──────────────────────────────────────────────

/** What an `update` keeps, allocates and releases (§5): keyed by `(service, container_port, protocol)`. */
export function portPlan(current: readonly StackPort[], wanted: readonly PublishedPort[]) {
  const key = (p: { service: string; container_port: number; protocol: string }) => `${p.service}:${p.container_port}/${p.protocol}`
  const byKey = new Map(current.map((p) => [key(p), p]))
  const wantedKeys = new Set(wanted.map(key))
  const kept = publishedKeys(wanted)
    .map((p) => byKey.get(key(p)))
    .filter((p): p is StackPort => p !== undefined)
  const added = publishedKeys(wanted).filter((p) => !byKey.has(key(p)))
  const released = current.filter((p) => !wantedKeys.has(key(p)))
  return { kept, added, released, key }
}

// ── derived.yml ──────────────────────────────────────────────────────────────

function q(value: string): string {
  return JSON.stringify(value)
}

function normalisePath(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, '') : path
}

/** `volumes/_paths/<service>/<container path>`. */
export function pathBind(dir: string, service: string, target: string): string {
  return join(dir, STACK_VOLUMES, STACK_PATHS, service, ...normalisePath(target).split('/').filter((s) => s.length > 0))
}

export type DerivedInput = {
  /** The interpolated Compose model. */
  readonly model: unknown
  /** The stack folder, absolute — every path in the file is absolute (phase 42: relative ones resolve into the work dir). */
  readonly dir: string
  readonly ports: readonly StackPort[]
  /** Image `VOLUME` paths per service, read after pull/build. */
  readonly imageVolumes: ReadonlyMap<string, readonly string[]>
  /** The link network every service joins, or null for a stack that is not linked. */
  readonly link: string | null
}

export type Derived = {
  readonly text: string
  /** Every bind source the file names, for `up` to create before Docker does. */
  readonly binds: string[]
  /** Owner-file ports with no allocation — only if the stored file and the manifest disagree. */
  readonly unallocated: PublishedPort[]
}

/** Render `derived.yml` (§9): never edited, never read back, byte-stable for one input. */
export function renderDerived(input: DerivedInput): Derived {
  const root = obj(input.model)
  const allocated = new Map(input.ports.map((p) => [`${p.service}:${p.container_port}/${p.protocol}`, p.host_port]))
  const lines = ['# Generated by bardolier at every `stack up`. Never edited, never read back.', 'services:']
  const binds: string[] = []
  const unallocated: PublishedPort[] = []

  for (const service of sortedKeys(root['services'])) {
    const definition = obj(obj(root['services'])[service])
    lines.push(`  ${q(service)}:`, '    container_name: !reset null')

    const ports = servicePorts(service, definition, [])
    if (ports.length === 0) lines.push('    ports: !override []')
    else {
      lines.push('    ports: !override')
      for (const port of ports) {
        const host = allocated.get(`${port.service}:${port.container_port}/${port.protocol}`)
        if (host === undefined) {
          unallocated.push(port)
          continue
        }
        lines.push(`      - target: ${port.container_port}`, `        published: ${q(String(host))}`)
        if (port.host_ip !== null) lines.push(`        host_ip: ${q(port.host_ip)}`)
        lines.push(`        protocol: ${port.protocol}`)
      }
    }

    const mounts: { source: string; target: string; readOnly: boolean }[] = []
    const targets = new Set<string>()
    for (const entry of list(definition['volumes'])) {
      const volume = obj(entry)
      const target = text(volume['target'])
      if (target === null) continue
      targets.add(normalisePath(target))
      if (text(volume['type']) !== 'volume') continue
      const source = text(volume['source'])
      const bind = source === null ? pathBind(input.dir, service, target) : join(input.dir, STACK_VOLUMES, source)
      mounts.push({ source: bind, target, readOnly: volume['read_only'] === true })
    }
    for (const path of input.imageVolumes.get(service) ?? []) {
      if (targets.has(normalisePath(path))) continue
      targets.add(normalisePath(path))
      mounts.push({ source: pathBind(input.dir, service, path), target: path, readOnly: false })
    }
    if (mounts.length > 0) {
      lines.push('    volumes:')
      for (const mount of mounts) {
        lines.push('      - type: bind', `        source: ${q(mount.source)}`, `        target: ${q(mount.target)}`)
        if (mount.readOnly) lines.push('        read_only: true')
        binds.push(mount.source)
      }
    }

    // A list merges with the owner's networks, so each one is repeated (the
    // implicit `default` included, which the override would otherwise drop).
    if (input.link !== null && definition['network_mode'] === undefined) {
      const own = sortedKeys(definition['networks'])
      lines.push('    networks:', ...[...(own.length > 0 ? own : ['default']), input.link].map((n) => `      - ${q(n)}`))
    }
  }
  if (input.link !== null) lines.push('networks:', `  ${q(input.link)}:`, '    external: true', `    name: ${q(input.link)}`)
  return { text: `${lines.join('\n')}\n`, binds: [...new Set(binds)].sort(), unallocated }
}

// ── Link clashes ────────────────────────────────────────────────────────────

/**
 * Compose aliases a service by its name on every network it joins, so on a
 * link network two services of one name resolve to either. `taken` maps each
 * name the dev container already resolves to who holds it (`dev`, an attached
 * service, another linked stack); one problem per stack service among them.
 */
export function linkClashes(stack: string, services: readonly string[], taken: ReadonlyMap<string, string>): StackProblem[] {
  return services
    .filter((service) => taken.has(service))
    .map((service) => ({
      service,
      problem: `on the link network \`${service}\` would also name ${taken.get(service) ?? ''}`,
      fix: `rename the service in stack \`${stack}\`, or leave the stack unlinked`,
    }))
}

/** The image each service runs: its own `image:`, else Compose's `<project>-<service>` for a built one. */
export function serviceImages(model: unknown, composeProject: string): Map<string, { ref: string; built: boolean }> {
  const images = new Map<string, { ref: string; built: boolean }>()
  const services = obj(obj(model)['services'])
  for (const service of sortedKeys(services)) {
    const definition = obj(services[service])
    const built = definition['build'] !== undefined
    images.set(service, { ref: text(definition['image']) ?? `${composeProject}-${service}`, built })
  }
  return images
}

// ── State ────────────────────────────────────────────────────────────────────

/**
 * `running` when every declared service is up (or a one-shot exited 0),
 * `stopped` when nothing is, `partial` otherwise — naming the services that
 * are neither.
 */
export function stackState(
  declared: readonly string[],
  containers: readonly ComposeContainer[],
): { state: StackState; failed_services: string[]; running: boolean } {
  const up = new Set(containers.filter((c) => c.state === 'running').map((c) => c.service))
  if (up.size === 0) return { state: 'stopped', failed_services: [], running: false }
  const done = new Set(containers.filter((c) => c.state === 'exited' && c.exitCode === 0).map((c) => c.service))
  const failed = declared.filter((service) => !up.has(service) && !done.has(service))
  return { state: failed.length === 0 ? 'running' : 'partial', failed_services: failed, running: true }
}

// ── Diff (`update`) ──────────────────────────────────────────────────────────

/** A unified diff with three lines of context; empty when the texts match. */
export function unifiedDiff(before: string, after: string, fromLabel: string, toLabel: string): string {
  if (before === after) return ''
  const lines = (t: string) => (t === '' ? [] : t.replace(/\n$/, '').split('\n'))
  const a = lines(before)
  const b = lines(after)
  // LCS table, from the end: compose files are small enough for O(n·m).
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!)
    }
  }
  type Op = { kind: ' ' | '-' | '+'; line: string; ai: number; bi: number }
  const ops: Op[] = []
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) ops.push({ kind: ' ', line: a[i]!, ai: i++, bi: j++ })
    else if (i < a.length && (j === b.length || lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) ops.push({ kind: '-', line: a[i]!, ai: i++, bi: j })
    else ops.push({ kind: '+', line: b[j]!, ai: i, bi: j++ })
  }

  const CONTEXT = 3
  const out = [`--- ${fromLabel}`, `+++ ${toLabel}`]
  let k = 0
  while (k < ops.length) {
    if (ops[k]!.kind === ' ') {
      k += 1
      continue
    }
    let start = Math.max(0, k - CONTEXT)
    let end = k
    // Extend while the next change is within 2·CONTEXT unchanged lines.
    for (;;) {
      while (end < ops.length && ops[end]!.kind !== ' ') end += 1
      let gap = end
      while (gap < ops.length && ops[gap]!.kind === ' ' && gap - end < 2 * CONTEXT) gap += 1
      if (gap < ops.length && ops[gap]!.kind !== ' ') end = gap
      else {
        end = Math.min(ops.length, end + CONTEXT)
        break
      }
    }
    const hunk = ops.slice(start, end)
    const oldCount = hunk.filter((op) => op.kind !== '+').length
    const newCount = hunk.filter((op) => op.kind !== '-').length
    const first = hunk[0]!
    out.push(`@@ -${first.ai + (oldCount > 0 ? 1 : 0)},${oldCount} +${first.bi + (newCount > 0 ? 1 : 0)},${newCount} @@`)
    for (const op of hunk) out.push(`${op.kind}${op.line}`)
    k = end
    start = end
  }
  return `${out.join('\n')}\n`
}
