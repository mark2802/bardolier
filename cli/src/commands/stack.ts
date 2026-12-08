/**
 * `bardolier stack add | update | up | down | remove | list` — `cli-spec.md` §6
 * (Stacks); `stacks.ts` holds the rules, this file the I/O. Every Docker call
 * goes through `ctx.docker`, every path the owner's file names is checked
 * against the project folder, and only §5-allocated ports are published.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Context } from '../context.ts'
import { BardolierError } from '../errors.ts'
import { allocateStackPorts } from '../allocator.ts'
import { directorySize, workDir } from '../layout.ts'
import { attachedKeys, DEV_SERVICE } from '../compose.ts'
import { LINK_LABEL, parseStackComposeProject, stackComposeProject, stackLinkNetwork } from '../naming.ts'
import { discoverProjects, findRoot, probeRoot, type DiscoveredProject } from '../projects.ts'
import { offlineRoots, renderDegradedRoots } from '../rootindex.ts'
import { sortStackPorts } from '../stackports.ts'
import {
  declaredServices,
  linkClashes,
  portPlan,
  rawProblems,
  renderDerived,
  serviceImages,
  STACK_COMPOSE,
  STACK_DERIVED,
  STACK_ENV,
  STACK_NAME_PATTERN,
  STACK_VOLUMES,
  stackDir,
  stackState,
  stackTarget,
  unifiedDiff,
  validateModel,
  type PublishedPort,
} from '../stacks.ts'
import type { ProjectManifest, ProjectStack, StackPort } from '../model/project.ts'
import type {
  StackAddOutput,
  StackDownOutput,
  StackLinkOutput,
  StackListOutput,
  StackPortRow,
  StackProblem,
  StackRemoveOutput,
  StackSummary,
  StackUpdateOutput,
  StackUpOutput,
  StatusStack,
} from '../model/stack.ts'
import { observeProject, regenerateCompose, requireProject, writeManifest } from '../workspace.ts'

// ── Shared ───────────────────────────────────────────────────────────────────

function requireStackName(value: string | undefined, usage: string): string {
  if (!value) throw new BardolierError('INVALID_ARGUMENT', `Usage: bardolier ${usage}`)
  if (!STACK_NAME_PATTERN.test(value)) {
    throw new BardolierError('INVALID_ARGUMENT', `\`${value}\` is not a usable stack name: lower-case letters and digits only.`)
  }
  return value
}

function requireStack(project: DiscoveredProject, name: string): ProjectStack {
  const stack = project.manifest.stacks?.[name]
  if (!stack) {
    const have = Object.keys(project.manifest.stacks ?? {}).sort().join(', ')
    throw new BardolierError('STACK_NOT_FOUND', `\`${project.name}\` has no stack \`${name}\`.${have ? ` Stacks: ${have}.` : ''}`, {
      project: project.name,
      stack: name,
    })
  }
  return stack
}

function requireFile(value: string | undefined, flag: string): string {
  if (!value) throw new BardolierError('INVALID_ARGUMENT', `\`${flag} <f>\` is required.`)
  const path = resolve(value)
  if (!existsSync(path) || !statSync(path).isFile()) throw new BardolierError('INVALID_ARGUMENT', `\`${flag} ${value}\`: no such file.`)
  return path
}

const PROJECT_DIR_PATTERN = /^(?!\.\.?(\/|$))(?!.*\/\.\.?(\/|$))[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/

function requireProjectDir(projectDir: string, value: string): string {
  const trimmed = value.replace(/\/+$/, '')
  if (!PROJECT_DIR_PATTERN.test(trimmed)) {
    throw new BardolierError('INVALID_ARGUMENT', `\`--project-dir ${value}\` must name a folder under work/, e.g. --project-dir myrepo.`)
  }
  const path = join(workDir(projectDir), trimmed)
  if (!existsSync(path) || !statSync(path).isDirectory()) {
    throw new BardolierError('INVALID_ARGUMENT', `\`--project-dir ${value}\`: ${path} is not a folder.`)
  }
  return trimmed
}

function rows(ports: readonly StackPort[]): StackPortRow[] {
  return sortStackPorts(ports).map((p) => ({ service: p.service, container_port: p.container_port, protocol: p.protocol, host_port: p.host_port }))
}

function invalid(project: string, stack: string, problems: readonly StackProblem[]): BardolierError {
  const lines = problems.map((p) => `${p.service === null ? '' : `${p.service}: `}${p.problem} — ${p.fix}`)
  return new BardolierError('STACK_INVALID', `Stack \`${stack}\` in \`${project}\` cannot be hosted:\n  ${lines.join('\n  ')}`, {
    project,
    stack,
    problems,
  })
}

function persistStacks(ctx: Context, project: DiscoveredProject, stacks: Record<string, ProjectStack>): ProjectManifest {
  const next: ProjectManifest = { ...project.manifest, stacks }
  if (Object.keys(stacks).length === 0) delete next.stacks
  writeManifest(ctx, project.dir, next)
  // The dev container's side of a link lives in the project's compose file (§9).
  const linked = (m: ProjectManifest) => Object.keys(m.stacks ?? {}).filter((n) => m.stacks?.[n]?.linked === true).sort().join()
  if (linked(next) !== linked(project.manifest)) {
    regenerateCompose(project.dir, next, attachedKeys(next).length > 0 ? ctx.catalogue().catalogue : null)
  }
  return next
}

/**
 * Every name the dev container resolves on its networks, and who holds it:
 * itself, each attached service, and each linked stack's services bar `except`'s.
 */
export function takenNames(projectDir: string, manifest: ProjectManifest, except: string | null): Map<string, string> {
  const taken = new Map<string, string>([[DEV_SERVICE, 'the dev container']])
  for (const key of attachedKeys(manifest)) taken.set(key, `attached service \`${key}\``)
  for (const name of Object.keys(manifest.stacks ?? {}).sort()) {
    if (name === except || manifest.stacks?.[name]?.linked !== true) continue
    for (const service of storedServices(projectDir, name)) if (!taken.has(service)) taken.set(service, `stack \`${name}\``)
  }
  return taken
}

/** `service add`: a new attached key must not share a name with a linked stack's service. */
export function refuseServiceClash(project: DiscoveredProject, key: string): void {
  const holder = takenNames(project.dir, project.manifest, null).get(key)
  if (holder === undefined || !holder.startsWith('stack ')) return
  throw new BardolierError(
    'STACK_INVALID',
    `\`${key}\` would share a name with \`${key}\` in linked ${holder} of \`${project.name}\` on the link network. Unlink the stack first (\`bardolier stack link ${project.name} <stack> --off\`).`,
    { project: project.name, problems: [{ service: key, problem: `also named by ${holder}`, fix: 'unlink the stack, or rename its service' }] },
  )
}

async function requireStackStopped(ctx: Context, project: DiscoveredProject, name: string): Promise<void> {
  if (!(await observe(ctx, project, name)).running) return
  throw new BardolierError('STACK_RUNNING', `Stack \`${name}\` in \`${project.name}\` is running; stop it with \`bardolier stack down\` first.`, {
    stacks: [`${project.name}/${name}`],
  })
}

async function requireDevStopped(ctx: Context, project: DiscoveredProject, action: string): Promise<void> {
  const observed = await observeProject(ctx, project.manifest)
  if (observed.state === 'stopped') return
  throw new BardolierError(
    'PROJECT_RUNNING',
    `\`${project.name}\` is ${observed.state}; ${action} needs it stopped. Run \`bardolier down ${project.name}\` first.`,
    { project: project.name, state: observed.state },
  )
}

/** Validate an owner's file the way `add`/`update` do: the raw YAML, then Compose's `--no-interpolate` model. */
async function validateFile(
  ctx: Context,
  project: DiscoveredProject,
  name: string,
  stack: Pick<ProjectStack, 'project_dir'>,
  file: string,
  envFile: string,
): Promise<{ ports: PublishedPort[]; workReads: string[] }> {
  const problems = rawProblems(readFileSync(file, 'utf8'))
  const target = { ...stackTarget(project.dir, project.name, name, stack, false), envFile, files: [file] }
  const config = await ctx.docker.stackConfig(target, { interpolate: false })
  if (!config.ok) {
    problems.push({ service: null, problem: `Compose rejects the file: ${config.message}`, fix: 'make `docker compose config` accept it' })
    throw invalid(project.name, name, problems)
  }
  const validation = validateModel(config.model, project.dir)
  problems.push(...validation.problems)
  if (problems.length > 0) throw invalid(project.name, name, problems)
  return { ports: validation.ports, workReads: validation.workReads }
}

async function allocate(ctx: Context, project: string, stack: string, wanted: readonly PublishedPort[], released: readonly StackPort[]) {
  const requests = sortStackPorts(wanted).map((p) => ({ key: `stack ${stack}/${p.service}:${p.container_port}/${p.protocol}`, base: p.published, port: p }))
  const assigned = await allocateStackPorts(ctx, project, requests, released.map((p) => p.host_port))
  return requests.map(({ key, port }): StackPort => ({
    service: port.service,
    container_port: port.container_port,
    protocol: port.protocol,
    host_port: assigned.get(key) ?? 0,
  }))
}

/** Containers of one stack, stopped ones included; none while Docker is down. */
async function stackContainers(ctx: Context, project: string, name: string) {
  if (!(await ctx.docker.available())) return []
  const composeProject = stackComposeProject(project, name)
  return (await ctx.docker.composeContainers()).filter((c) => c.project === composeProject)
}

function storedServices(projectDir: string, name: string): string[] {
  try {
    return declaredServices(readFileSync(join(stackDir(projectDir, name), STACK_COMPOSE), 'utf8'))
  } catch {
    return []
  }
}

async function observe(ctx: Context, project: DiscoveredProject, name: string) {
  const containers = await stackContainers(ctx, project.name, name)
  return { ...stackState(storedServices(project.dir, name), containers), containers }
}

export async function stackSummaries(ctx: Context, project: DiscoveredProject): Promise<StackSummary[]> {
  const summaries: StackSummary[] = []
  for (const name of Object.keys(project.manifest.stacks ?? {}).sort()) {
    const stack = project.manifest.stacks?.[name]
    if (!stack) continue
    const observed = await observe(ctx, project, name)
    summaries.push({
      name,
      state: observed.state,
      failed_services: observed.failed_services,
      ports: rows(stack.ports),
      project_dir: stack.project_dir ?? null,
      dir: stackDir(project.dir, name),
      linked: stack.linked === true,
    })
  }
  return summaries
}

/** `status.projects[].stacks` (§7): empty, and no Docker call, for a project with none. */
export async function statusStacks(ctx: Context, project: DiscoveredProject): Promise<StatusStack[]> {
  return (await stackSummaries(ctx, project)).map((s) => ({
    name: s.name,
    state: s.state,
    failed_services: s.failed_services,
    ports: s.ports.map((p) => ({ service: p.service, container_port: p.container_port, host_port: p.host_port })),
    linked: s.linked,
  }))
}

// ── Lifecycle helpers ────────────────────────────────────────────────────────

/** `<project>/<stack>` for every stack with a running container, sorted; `only` limits it to one project. */
export async function runningStacks(ctx: Context, only?: string): Promise<string[]> {
  if (!(await ctx.docker.available())) return []
  const running = new Set<string>()
  for (const container of await ctx.docker.composeContainers()) {
    if (container.state !== 'running') continue
    const parsed = parseStackComposeProject(container.project)
    if (parsed && (only === undefined || parsed.project === only)) running.add(`${parsed.project}/${parsed.stack}`)
  }
  return [...running].sort()
}

/** `move`, `clone --with-content`, and `down-all`/`eject` without `--stacks`. */
export async function refuseRunningStacks(ctx: Context, verb: string, only?: string): Promise<void> {
  const stacks = await runningStacks(ctx, only)
  if (stacks.length === 0) return
  const hint = only === undefined ? ', or pass `--stacks`' : ''
  throw new BardolierError(
    'STACK_RUNNING',
    `Cannot ${verb} while stacks run: ${stacks.join(', ')}. Stop each with \`bardolier stack down <project> <stack>\`${hint}.`,
    { stacks },
  )
}

/**
 * `--stacks` on `down`, `down-all`, `eject`: `stack down` each running stack,
 * data and images kept. A stack whose project no manifest names is left alone:
 * there is no file to take it down with.
 */
export async function stopStacks(ctx: Context, only?: string): Promise<string[]> {
  const stopped: string[] = []
  const projects = discoverProjects(ctx.config).projects
  for (const entry of await runningStacks(ctx, only)) {
    const [projectName = '', name = ''] = entry.split('/')
    const project = projects.find((p) => p.name === projectName)
    const stack = project?.manifest.stacks?.[name]
    if (!project || !stack) continue
    await ctx.docker.stackDown(stackTarget(project.dir, project.name, name, stack, false), { removeLocalImages: false })
    stopped.push(entry)
  }
  return stopped
}

/**
 * What `stack remove` and `delete` take out of Docker: the containers and
 * built images (`--rmi local`), pulled images no container uses, and the link
 * network. Returns the pulled images Docker agreed to remove.
 */
export async function removeStackResources(ctx: Context, project: DiscoveredProject, name: string, stack: ProjectStack): Promise<string[]> {
  const target = stackTarget(project.dir, project.name, name, stack, false)
  // Images by reference, read before the file goes; a file Compose rejects simply removes none.
  const config = await ctx.docker.stackConfig(target, { interpolate: true })
  const named = config.ok ? [...serviceImages(config.model, target.project)].filter(([service, image]) => image.ref !== `${target.project}-${service}`) : []
  const pulled = [...new Set(named.map(([, image]) => image.ref))].sort()

  // Built images go with `--rmi local`; pulled ones by the `update` rule — Docker refuses one a container still uses.
  await ctx.docker.stackDown(target, { removeLocalImages: true })
  const removed: string[] = []
  for (const ref of pulled) {
    if ((await ctx.docker.inspectImage(ref)) === null) continue
    if (await ctx.docker.removeImageId(ref)) removed.push(ref)
  }
  if (stack.linked === true) await ctx.docker.removeNetwork(stackLinkNetwork(project.name, name))
  return removed
}

// ── add ──────────────────────────────────────────────────────────────────────

export type StackAddRequest = {
  readonly project: string | undefined
  readonly name: string | undefined
  readonly file: string | undefined
  readonly projectDir: string | undefined
  readonly envFile: string | undefined
}

export async function runStackAdd(ctx: Context, request: StackAddRequest): Promise<StackAddOutput> {
  const project = requireProject(ctx, request.project)
  const name = requireStackName(request.name, 'stack add <project> <name> --file <f>')
  if (project.manifest.stacks?.[name]) {
    throw new BardolierError('STACK_EXISTS', `\`${project.name}\` already has a stack \`${name}\`. Use \`bardolier stack update\`.`, {
      project: project.name,
      stack: name,
    })
  }
  const file = requireFile(request.file, '--file')
  const envFile = request.envFile === undefined ? null : requireFile(request.envFile, '--env-file')
  const stack: Pick<ProjectStack, 'project_dir'> =
    request.projectDir === undefined ? {} : { project_dir: requireProjectDir(project.dir, request.projectDir) }

  const validation = await validateFile(ctx, project, name, stack, file, envFile ?? '/dev/null')
  const ports = await allocate(ctx, project.name, name, validation.ports, [])

  const dir = stackDir(project.dir, name)
  mkdirSync(join(dir, STACK_VOLUMES), { recursive: true })
  // Copied, never rendered: the owner's bytes stay the owner's (INTENT 7).
  copyFileSync(file, join(dir, STACK_COMPOSE))
  if (envFile === null) writeFileSync(join(dir, STACK_ENV), '')
  else copyFileSync(envFile, join(dir, STACK_ENV))
  persistStacks(ctx, project, { ...(project.manifest.stacks ?? {}), [name]: { ...stack, ports } })

  const degraded = offlineRoots(ctx, discoverProjects(ctx.config))
  return {
    project: project.name,
    stack: name,
    dir,
    compose_project: stackComposeProject(project.name, name),
    project_dir: stack.project_dir ?? null,
    ports: rows(ports),
    work_reads: validation.workReads,
    ...(degraded.length > 0 ? { degraded_roots: degraded } : {}),
  }
}

function renderPorts(ports: readonly StackPortRow[]): string[] {
  return ports.map((p) => `    ${p.service}  host :${p.host_port} → :${p.container_port}/${p.protocol}`)
}

function renderWorkReads(paths: readonly string[]): string[] {
  if (paths.length === 0) return []
  return ['  inside work/ — the agent can read and write these:', ...paths.map((p) => `    ${p}`)]
}

export function renderStackAdd(output: StackAddOutput): string[] {
  return [
    `Added stack \`${output.stack}\` to ${output.project} (${output.compose_project}).`,
    `  folder: ${output.dir}`,
    ...(output.ports.length > 0 ? ['  ports (reachable from the dev container too):', ...renderPorts(output.ports)] : ['  ports: none']),
    ...renderWorkReads(output.work_reads),
    ...renderDegradedRoots(output.degraded_roots ?? []),
    '',
    `Next: bardolier stack up ${output.project} ${output.stack}`,
  ]
}

// ── update ───────────────────────────────────────────────────────────────────

export type StackUpdateRequest = {
  readonly project: string | undefined
  readonly name: string | undefined
  readonly file: string | undefined
  readonly envFile: string | undefined
  readonly force: boolean
  readonly json: boolean
}

export async function runStackUpdate(ctx: Context, request: StackUpdateRequest): Promise<StackUpdateOutput> {
  const project = requireProject(ctx, request.project)
  const name = requireStackName(request.name, 'stack update <project> <name> --file <f>')
  const stack = requireStack(project, name)
  const file = requireFile(request.file, '--file')
  const envFile = request.envFile === undefined ? null : requireFile(request.envFile, '--env-file')
  const dir = stackDir(project.dir, name)

  await requireStackStopped(ctx, project, name)

  const validation = await validateFile(ctx, project, name, stack, file, envFile ?? join(dir, STACK_ENV))
  if (stack.linked === true) {
    const clashes = linkClashes(name, declaredServices(readFileSync(file, 'utf8')), takenNames(project.dir, project.manifest, name))
    if (clashes.length > 0) throw invalid(project.name, name, clashes)
  }
  const plan = portPlan(stack.ports, validation.ports)
  const diff = (() => {
    let before = ''
    try {
      before = readFileSync(join(dir, STACK_COMPOSE), 'utf8')
    } catch {
      // A missing stored file diffs as empty: the update restores it.
    }
    return unifiedDiff(before, readFileSync(file, 'utf8'), `stacks/${name}/${STACK_COMPOSE}`, file)
  })()

  const base = { project: project.name, stack: name, diff, env_replaced: envFile !== null, work_reads: validation.workReads }
  if (!request.force && (diff !== '' || envFile !== null)) {
    if (request.json) {
      throw new BardolierError('INVALID_ARGUMENT', `Refusing to replace stack \`${name}\` without confirmation. Under --json, pass --force.`)
    }
    const question = `${diff}${envFile === null ? '' : `stack.env will be replaced from ${envFile}.\n`}Replace stack \`${name}\` in ${project.name}?`
    if (!(await ctx.confirm(question))) {
      return { ...base, updated: false, ports: rows(stack.ports), added_ports: [], released_ports: [] }
    }
  }

  const added = await allocate(ctx, project.name, name, plan.added, plan.released)
  const ports = sortStackPorts([...plan.kept, ...added])
  copyFileSync(file, join(dir, STACK_COMPOSE))
  if (envFile !== null) copyFileSync(envFile, join(dir, STACK_ENV))
  persistStacks(ctx, project, { ...(project.manifest.stacks ?? {}), [name]: { ...stack, ports } })

  return {
    ...base,
    updated: true,
    ports: rows(ports),
    added_ports: rows(added),
    released_ports: plan.released.map((p) => p.host_port).sort((a, b) => a - b),
  }
}

export function renderStackUpdate(output: StackUpdateOutput): string[] {
  if (!output.updated) return [`Left stack \`${output.stack}\` in ${output.project} as it was.`]
  const lines = [`Updated stack \`${output.stack}\` in ${output.project}.`]
  lines.push(`  compose.yml: ${output.diff === '' ? 'unchanged' : 'replaced'}`)
  if (output.env_replaced) lines.push('  stack.env: replaced')
  if (output.added_ports.length > 0) lines.push('  new ports:', ...renderPorts(output.added_ports))
  if (output.released_ports.length > 0) lines.push(`  released ports: ${output.released_ports.join(', ')}`)
  lines.push(...renderWorkReads(output.work_reads))
  return lines
}

// ── up ───────────────────────────────────────────────────────────────────────

export type StackRequest = {
  readonly project: string | undefined
  readonly name: string | undefined
}

export async function runStackUp(ctx: Context, request: StackRequest): Promise<StackUpOutput> {
  const project = requireProject(ctx, request.project)
  const name = requireStackName(request.name, 'stack up <project> <name>')
  const stack = requireStack(project, name)
  const dir = stackDir(project.dir, name)
  const derivedPath = join(dir, STACK_DERIVED)
  const base = { project: project.name, stack: name, ports: rows(stack.ports), derived_path: derivedPath }

  // 1. Docker would create a missing bind source itself — on the internal disk, were the root gone.
  const root = findRoot(ctx.config, project.root)
  if (!root || !probeRoot(root).mounted) {
    throw new BardolierError('SSD_NOT_MOUNTED', `The root holding \`${project.name}\` is not mounted.`)
  }
  if (!(await ctx.docker.available())) throw new BardolierError('DOCKER_UNAVAILABLE', 'Docker is not running.')

  const before = await observe(ctx, project, name)
  if (before.state === 'running') return { ...base, state: 'running', already_running: true }

  const plain = stackTarget(project.dir, project.name, name, stack, false)
  const config = await ctx.docker.stackConfig(plain, { interpolate: true })
  if (!config.ok) {
    throw invalid(project.name, name, [{ service: null, problem: `Compose rejects the file: ${config.message}`, fix: 'check stack.env and the file' }])
  }
  // Again, on the interpolated model: stack.env can be edited after `add`.
  const problems = [...rawProblems(readFileSync(join(dir, STACK_COMPOSE), 'utf8')), ...validateModel(config.model, project.dir).problems]
  if (problems.length > 0) throw invalid(project.name, name, problems)

  // 2. Images first: a built image inherits its base's VOLUME paths, which the derived file must bind.
  const images = serviceImages(config.model, plain.project)
  await ctx.docker.stackPull(plain)
  if ([...images.values()].some((image) => image.built)) await ctx.docker.stackBuild(plain)
  const imageVolumes = new Map<string, readonly string[]>()
  for (const [service, image] of images) imageVolumes.set(service, (await ctx.docker.inspectImage(image.ref))?.volumes ?? [])

  // 3. Every recorded port bindable, bar those this stack's own running services already hold.
  const holding = new Set(before.containers.filter((c) => c.state === 'running').map((c) => c.service))
  for (const port of sortStackPorts(stack.ports)) {
    if (holding.has(port.service)) continue
    if (!(await ctx.ports.isFree(port.host_port))) {
      throw new BardolierError(
        'PORT_UNAVAILABLE',
        `Host port ${port.host_port} (stack \`${name}\`, \`${port.service}\` :${port.container_port}) is already in use. bardolier will not remap it — free the port.`,
        { port: port.host_port, project: project.name, stack: name, service: port.service },
      )
    }
  }

  const link = stack.linked === true ? stackLinkNetwork(project.name, name) : null
  const derived = renderDerived({ model: config.model, dir, ports: stack.ports, imageVolumes, link })
  if (derived.unallocated.length > 0) {
    throw invalid(
      project.name,
      name,
      derived.unallocated.map((p) => ({
        service: p.service,
        problem: `port :${p.container_port}/${p.protocol} has no allocation`,
        fix: `re-run \`bardolier stack update ${project.name} ${name} --file <f>\``,
      })),
    )
  }
  let current: string | null = null
  try {
    current = readFileSync(derivedPath, 'utf8')
  } catch {
    // First `up`: nothing to compare against.
  }
  if (current !== derived.text) writeFileSync(derivedPath, derived.text)
  for (const bind of derived.binds) mkdirSync(bind, { recursive: true })
  if (link !== null) await ctx.docker.ensureNetwork(link, { [LINK_LABEL]: `${project.name}/${name}` })

  const result = await ctx.docker.stackUp(stackTarget(project.dir, project.name, name, stack, true))
  const after = await observe(ctx, project, name)
  if (result.code !== 0 || after.state !== 'running') {
    const failed = after.failed_services.length > 0 ? after.failed_services : storedServices(project.dir, name)
    throw new BardolierError(
      'STACK_PARTIAL',
      `Stack \`${name}\` in \`${project.name}\` did not fully start: ${failed.join(', ')}.${result.code !== 0 && result.stderr.trim() ? `\n${result.stderr.trim()}` : ''}`,
      { project: project.name, stack: name, failed_services: failed },
    )
  }
  return { ...base, state: after.state, already_running: false }
}

export function renderStackUp(output: StackUpOutput): string[] {
  return [
    output.already_running ? `Stack \`${output.stack}\` in ${output.project} is already running.` : `Stack \`${output.stack}\` in ${output.project} is ${output.state}.`,
    ...(output.ports.length > 0 ? ['  ports:', ...renderPorts(output.ports)] : []),
  ]
}

// ── down ─────────────────────────────────────────────────────────────────────

export async function runStackDown(ctx: Context, request: StackRequest): Promise<StackDownOutput> {
  const project = requireProject(ctx, request.project)
  const name = requireStackName(request.name, 'stack down <project> <name>')
  const stack = requireStack(project, name)
  if (!(await ctx.docker.available())) throw new BardolierError('DOCKER_UNAVAILABLE', 'Docker is not running.')
  const containers = await stackContainers(ctx, project.name, name)
  if (containers.length === 0) return { project: project.name, stack: name, already_stopped: true }
  await ctx.docker.stackDown(stackTarget(project.dir, project.name, name, stack, false), { removeLocalImages: false })
  return { project: project.name, stack: name, already_stopped: false }
}

export function renderStackDown(output: StackDownOutput): string[] {
  return [
    output.already_stopped
      ? `Stack \`${output.stack}\` in ${output.project} was already stopped.`
      : `Stopped stack \`${output.stack}\` in ${output.project}; its data and images are kept.`,
  ]
}

// ── remove ───────────────────────────────────────────────────────────────────

export async function runStackRemove(ctx: Context, request: StackRequest): Promise<StackRemoveOutput> {
  const project = requireProject(ctx, request.project)
  const name = requireStackName(request.name, 'stack remove <project> <name>')
  const stack = requireStack(project, name)
  const dir = stackDir(project.dir, name)
  if (!(await ctx.docker.available())) throw new BardolierError('DOCKER_UNAVAILABLE', 'Docker is not running.')

  // A running dev container holds the link network, which would outlive the stack.
  if (stack.linked === true) await requireDevStopped(ctx, project, `removing linked stack \`${name}\``)
  const removed = await removeStackResources(ctx, project, name, stack)

  for (const file of [STACK_COMPOSE, STACK_ENV, STACK_DERIVED]) rmSync(join(dir, file), { force: true })
  const keep = existsSync(join(dir, STACK_VOLUMES)) && directorySize(join(dir, STACK_VOLUMES)) > 0
  if (!keep) rmSync(dir, { recursive: true, force: true })

  const stacks = { ...(project.manifest.stacks ?? {}) }
  delete stacks[name]
  persistStacks(ctx, project, stacks)

  return {
    project: project.name,
    stack: name,
    released_ports: stack.ports.map((p) => p.host_port).sort((a, b) => a - b),
    removed_images: removed,
    kept: keep ? dir : null,
  }
}

export function renderStackRemove(output: StackRemoveOutput): string[] {
  const lines = [`Removed stack \`${output.stack}\` from ${output.project}.`]
  if (output.released_ports.length > 0) lines.push(`  released ports: ${output.released_ports.join(', ')}`)
  if (output.removed_images.length > 0) lines.push(`  removed images: ${output.removed_images.join(', ')}`)
  if (output.kept) lines.push(`  kept its data: ${output.kept} — \`bardolier volumes orphaned\` lists it`)
  return lines
}

// ── link ─────────────────────────────────────────────────────────────────────

export type StackLinkRequest = StackRequest & { readonly off: boolean }

export async function runStackLink(ctx: Context, request: StackLinkRequest): Promise<StackLinkOutput> {
  const project = requireProject(ctx, request.project)
  const name = requireStackName(request.name, 'stack link <project> <name> [--off]')
  const stack = requireStack(project, name)
  const network = stackLinkNetwork(project.name, name)
  const linked = !request.off
  const base = { project: project.name, stack: name, linked, network }
  if ((stack.linked === true) === linked) return { ...base, changed: false }

  // Both sides take the change at their next `up`; a running one would be left half-linked.
  await requireStackStopped(ctx, project, name)
  await requireDevStopped(ctx, project, request.off ? 'unlinking a stack' : 'linking a stack')
  if (linked) {
    const clashes = linkClashes(name, storedServices(project.dir, name), takenNames(project.dir, project.manifest, name))
    if (clashes.length > 0) throw invalid(project.name, name, clashes)
  }

  const next: ProjectStack = { ...stack }
  if (linked) next.linked = true
  else delete next.linked
  persistStacks(ctx, project, { ...(project.manifest.stacks ?? {}), [name]: next })
  if (!linked && (await ctx.docker.available())) await ctx.docker.removeNetwork(network)
  return { ...base, changed: true }
}

export function renderStackLink(output: StackLinkOutput): string[] {
  const state = output.linked ? `shares ${output.network} with the dev container` : 'has its own network'
  if (!output.changed) return [`Stack \`${output.stack}\` in ${output.project} already ${state}.`]
  return [
    `Stack \`${output.stack}\` in ${output.project} now ${state}; it applies at the next \`up\` and \`stack up\`.`,
    ...(output.linked ? ['  Not isolation either way: published ports stay reachable from the dev container.'] : []),
  ]
}

// ── list ─────────────────────────────────────────────────────────────────────

export async function collectStackList(ctx: Context, name: string | undefined): Promise<StackListOutput> {
  const project = requireProject(ctx, name)
  return { project: project.name, stacks: await stackSummaries(ctx, project) }
}

export function renderStackList(output: StackListOutput): string[] {
  if (output.stacks.length === 0) {
    return [`${output.project} hosts no stacks.`, '', `Add one with: bardolier stack add ${output.project} <name> --file compose.yml`]
  }
  const lines = [`${output.project} stacks:`]
  for (const stack of output.stacks) {
    const failed = stack.failed_services.length > 0 ? `  (failed: ${stack.failed_services.join(', ')})` : ''
    lines.push(`  ${stack.name}  ${stack.state}${failed}`)
    lines.push(...renderPorts(stack.ports))
  }
  return lines
}
