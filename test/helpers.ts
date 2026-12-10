/**
 * Test scaffolding: fakes for everything outside the process — a temp dir for
 * the SSD, a scripted Docker, port probe, confirm prompt, SSD device and clock.
 * Together they exercise the whole CLI, mutations included, on a machine with
 * no SSD and no daemon — the point of the seams in `src/context.ts`.
 *
 * The Docker stub RECORDS what it was asked to do (`docker.calls`); for the
 * lifecycle commands that is the assertion that matters (`down` must never pass
 * `-v`, `up` must target the generated file).
 */

import assert from 'node:assert/strict'
import { afterEach } from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'

import { runNew } from '../cli/src/commands/new.ts'
import { baseImages } from '../cli/src/images.ts'
import { serviceDataDir } from '../cli/src/layout.ts'
import type { Archetype } from '../cli/src/model/archetype.ts'
import type { DoctorReport } from '../cli/src/model/doctor.ts'
import type { ServiceCatalogue } from '../cli/src/model/catalogue.ts'

import type { Context, ContextOptions } from '../cli/src/context.ts'
import { createContext } from '../cli/src/context.ts'
import type {
  BuildRequest,
  ComposeConfigResult,
  ComposeContainer,
  ComposeTarget,
  ContainerExec,
  Docker,
  DockerContainer,
  DockerImage,
  DockerVolume,
  ExecResult,
  NetworkInfo,
  NetworkOptions,
  StackTarget,
} from '../cli/src/docker.ts'
import type { Holder, SsdDevice } from '../cli/src/device.ts'
import type { ProjectManifest } from '../cli/src/model/project.ts'
import type { PortProbe } from '../cli/src/ports.ts'
import type { Confirm } from '../cli/src/confirm.ts'
import { BardolierError } from '../cli/src/errors.ts'

export type Sandbox = {
  /** Stands in for the SSD root. */
  readonly root: string
  /** Stands in for the internal disk holding ~/.config. */
  readonly home: string
  readonly configPath: string
  /** Write `$SSD_ROOT/<name>/project.yml`. Accepts invalid manifests on purpose. */
  writeProject(name: string, manifest: unknown): string
  /** Write the config file; omit to leave it absent. */
  writeConfig(config: Record<string, unknown>): void
  writeFile(relativePath: string, contents: string): string
  /** Absolute path inside a project directory. */
  path(project: string, ...rest: string[]): string
  /** Read a file under a project directory, or null when absent. */
  read(project: string, ...rest: string[]): string | null
  exists(project: string, ...rest: string[]): boolean
  cleanup(): void
}

export function makeSandbox(): Sandbox {
  const base = mkdtempSync(join(tmpdir(), 'bardolier-test-'))
  const root = join(base, 'ssd', 'claude-projects')
  const home = join(base, 'home')
  const configPath = join(home, '.config', 'bardolier', 'config.yml')
  mkdirSync(root, { recursive: true })
  mkdirSync(join(home, '.config', 'bardolier'), { recursive: true })

  return {
    root,
    home,
    configPath,
    writeProject(name, manifest) {
      const dir = join(root, name)
      mkdirSync(dir, { recursive: true })
      const path = join(dir, 'project.yml')
      writeFileSync(path, typeof manifest === 'string' ? manifest : stringifyYaml(manifest))
      return path
    },
    writeConfig(config) {
      writeFileSync(configPath, stringifyYaml(config))
    },
    writeFile(relativePath, contents) {
      const path = join(base, relativePath)
      mkdirSync(join(path, '..'), { recursive: true })
      writeFileSync(path, contents)
      return path
    },
    path(project, ...rest) {
      return join(root, project, ...rest)
    },
    read(project, ...rest) {
      try {
        return readFileSync(join(root, project, ...rest), 'utf8')
      } catch {
        return null
      }
    },
    exists(project, ...rest) {
      return existsSync(join(root, project, ...rest))
    },
    cleanup() {
      rmSync(base, { recursive: true, force: true })
    },
  }
}

export function manifest(name: string, overrides: Partial<ProjectManifest> = {}): ProjectManifest {
  return {
    name,
    archetype: 'web',
    base_image: 'bardolier-web',
    created: FIXED_NOW.toISOString(),
    ...overrides,
  }
}

/**
 * A volume in the stub. A bare string is a volume with no labels and no known
 * size — what a hand-made `docker volume create` looks like. The object form is
 * what the generated compose file produces: our labels, and a size Docker can
 * measure.
 */
export type StubVolume = {
  readonly name: string
  /** Usually `{ 'bardolier.project': 'myapp', 'bardolier.service': 'postgres' }` (§9). */
  readonly labels?: Readonly<Record<string, string>>
  /** Omitted = Docker could not measure it, which is reported as unknown. */
  readonly size_bytes?: number
}

export type StubDockerOptions = {
  readonly available?: boolean
  /** Container names treated as running; labels/image are rarely relevant here. */
  readonly running?: readonly string[]
  readonly images?: readonly string[]
  readonly volumes?: readonly (string | StubVolume)[]
  /** Volume names `removeVolume` should reject with VOLUME_IN_USE. */
  readonly volumesInUse?: readonly string[]
  /**
   * Container names that appear once `composeUp` has been called — the stub's
   * way of modelling "the daemon did what it was told".
   */
  readonly startsAs?: readonly string[]
  /**
   * What `exec` answers, keyed by nothing — one script for every call. The
   * default is a non-zero exit, which is the honest default: most tests have no
   * agent in the container, and the handoff must degrade rather than invent.
   */
  readonly exec?: (request: ContainerExec) => ExecResult
  /**
   * What stopping the Docker engine does to the rest of the world — usually
   * `() => device.setRuntimeHolders([])`, the stub's way of saying the VM let
   * go of the volume. Throw from here to model a Docker with no `desktop`
   * plugin to stop.
   */
  readonly onStopEngine?: () => void
  /**
   * Local images for `inspectImage`, keyed by reference (`bardolier-web:latest`).
   * A `build` or `pull` of a listed reference gives it a fresh ID (`<ref>#<n>`),
   * modelling a rebuild that produced a new image; the old ID turns dangling
   * unless another listed reference shares it (a second tag).
   */
  readonly imageInfo?: Readonly<
    Record<string, { readonly id?: string; readonly created?: string; readonly labels?: Record<string, string>; readonly volumes?: readonly string[] }>
  >
  /** Container name → the image ID it was created from. */
  readonly containerImages?: Readonly<Record<string, string>>
  /** Untagged image IDs carrying the managed label, before anything runs. */
  readonly dangling?: readonly string[]
  /** Image IDs `removeImageId` refuses, as Docker does for one a container uses. */
  readonly imagesInUse?: readonly string[]
  /** What `compose config` answers for a stack; the default is a failure, so an unscripted stack test says so. */
  readonly stackConfig?: (target: StackTarget, options: { readonly interpolate: boolean }) => ComposeConfigResult
  /** Containers with Compose labels before anything runs (`ps -a`). */
  readonly composeContainers?: readonly ComposeContainer[]
  /** The containers a stack's `compose up` leaves behind; default: none. */
  readonly stackStartsAs?: (target: StackTarget) => readonly ComposeContainer[]
  /** The exit `stackUp` reports; default 0. */
  readonly stackUpExit?: number
  /** References a stack's refreshing `compose pull` replaces (`update`). */
  readonly stackImages?: (target: StackTarget) => readonly string[]
  /** References a stack's `--no-cache` build replaces (`update`). */
  readonly stackBuilds?: (target: StackTarget) => readonly string[]
  /** Networks present before anything runs, name → labels. */
  readonly networks?: Readonly<Record<string, Readonly<Record<string, string>>>>
  /** Network names `removeNetwork` refuses, as Docker does for one with attached containers. */
  readonly networksInUse?: readonly string[]
  /** What `inspectNetwork` reports for a network in `networks`; default: not internal, no subnets. */
  readonly networkInfo?: Readonly<Record<string, NetworkInfo>>
}

/** One recorded mutation. */
export type DockerCall =
  | { readonly kind: 'up'; readonly target: ComposeTarget }
  | { readonly kind: 'down'; readonly target: ComposeTarget }
  | { readonly kind: 'build'; readonly request: BuildRequest }
  | { readonly kind: 'pull'; readonly ref: string }
  | { readonly kind: 'removeImageId'; readonly id: string }
  | { readonly kind: 'ensureVolume'; readonly name: string; readonly labels: Readonly<Record<string, string>> }
  | { readonly kind: 'removeVolume'; readonly name: string }
  | { readonly kind: 'removeContainer'; readonly name: string }
  | { readonly kind: 'removeImage'; readonly repository: string; readonly tag: string }
  | { readonly kind: 'exec'; readonly request: ContainerExec }
  | { readonly kind: 'stopEngine' }
  | { readonly kind: 'stackPull'; readonly target: StackTarget; readonly refresh: boolean }
  | { readonly kind: 'stackBuild'; readonly target: StackTarget; readonly pull: boolean; readonly noCache: boolean }
  | { readonly kind: 'ensureNetwork'; readonly name: string; readonly labels: Readonly<Record<string, string>> }
  | { readonly kind: 'removeNetwork'; readonly name: string }
  | { readonly kind: 'createNetwork'; readonly name: string; readonly options: NetworkOptions }
  | { readonly kind: 'stackUp'; readonly target: StackTarget }
  | { readonly kind: 'stackDown'; readonly target: StackTarget; readonly removeLocalImages: boolean }

export type StubDocker = Docker & {
  /** Mutations in the order they were requested. */
  readonly calls: readonly DockerCall[]
}

/** A Docker that answers from a script instead of a daemon, and records mutations. */
export function stubDocker(options: StubDockerOptions = {}): StubDocker {
  const available = options.available ?? true
  const calls: DockerCall[] = []
  let running = new Set(options.running ?? [])
  const images = new Set(options.images ?? [])
  const volumes = new Map<string, StubVolume>()
  for (const entry of options.volumes ?? []) {
    const volume = typeof entry === 'string' ? { name: entry } : entry
    volumes.set(volume.name, volume)
  }
  const inUse = new Set(options.volumesInUse ?? [])
  const imageInfo = new Map(
    Object.entries(options.imageInfo ?? {}).map(([ref, info]) => [
      ref,
      { id: info.id ?? `${ref}#0`, created: info.created ?? '2026-10-19T00:00:00Z', labels: info.labels ?? {}, volumes: info.volumes ?? [] },
    ]),
  )
  // id → labels; the options' IDs count as carrying the managed label.
  const dangling = new Map<string, Record<string, string>>((options.dangling ?? []).map((id) => [id, { 'bardolier.managed': '1' }]))
  let generation = 0
  const tagsOf = (id: string) => [...imageInfo].filter(([, info]) => info.id === id).map(([ref]) => ref).sort()
  /** A build or pull replaces the reference's image; the old one is untagged unless another reference holds it. */
  const replace = (ref: string, labels: Record<string, string> = {}) => {
    const old = imageInfo.get(ref)
    generation += 1
    imageInfo.set(ref, {
      id: `${ref}#${generation}`,
      created: '2026-11-26T00:00:00Z',
      labels: { ...(old?.labels ?? {}), ...labels },
      volumes: old?.volumes ?? [],
    })
    if (old && tagsOf(old.id).length === 0) dangling.set(old.id, old.labels)
  }
  /** By reference or by ID, as `docker image inspect` takes either. */
  const inspect = (refOrId: string) => {
    const byRef = imageInfo.get(refOrId)
    if (byRef) return { ...byRef, tags: tagsOf(byRef.id) }
    const tagged = [...imageInfo.values()].find((info) => info.id === refOrId)
    if (tagged) return { ...tagged, tags: tagsOf(refOrId) }
    const labels = dangling.get(refOrId)
    return labels ? { id: refOrId, created: '2026-10-19T00:00:00Z', labels, tags: [], volumes: [] } : null
  }
  let composeContainers = [...(options.composeContainers ?? [])]
  const networks = new Map(Object.entries(options.networks ?? {}).map(([name, labels]) => [name, { ...labels }]))
  const networkInfo = new Map<string, NetworkInfo>(Object.entries(options.networkInfo ?? {}))
  const execScript =
    options.exec ?? (() => ({ code: 1, stdout: '', stderr: 'stubDocker: no exec script configured' }))

  const fail = async (): Promise<never> => {
    throw new Error('stubDocker: queried while unavailable')
  }
  const requireAvailable = (what: string) => {
    if (!available) throw new BardolierError('DOCKER_UNAVAILABLE', `Could not ${what}: the stub daemon is down.`)
  }

  return {
    calls,
    available: async () => available,
    runningContainers: available
      ? async (): Promise<readonly DockerContainer[]> =>
          [...running].map((name) => ({ names: [name], image: 'stub', state: 'running', labels: {} }))
      : fail,
    images: available
      ? async (): Promise<readonly DockerImage[]> => [...images].map((repository) => ({ repository, tag: 'latest' }))
      : fail,
    volumeNames: available ? async () => [...volumes.keys()] : fail,
    volumes: available
      ? async (): Promise<readonly DockerVolume[]> =>
          [...volumes.values()].map((volume) => ({ name: volume.name, labels: volume.labels ?? {} }))
      : fail,
    volumeSizes: available
      ? async () => {
          const sizes = new Map<string, number>()
          for (const volume of volumes.values()) {
            if (volume.size_bytes !== undefined) sizes.set(volume.name, volume.size_bytes)
          }
          return sizes
        }
      : fail,
    composeContainers: available ? async () => composeContainers : fail,
    refresh() {},
    stackConfig: async (target, configOptions) =>
      options.stackConfig?.(target, configOptions) ?? { ok: false, message: 'stubDocker: no compose config scripted' },
    async stackPull(target, pullOptions = {}) {
      requireAvailable(`pull images for ${target.project}`)
      calls.push({ kind: 'stackPull', target, refresh: pullOptions.refresh === true })
      if (pullOptions.refresh) for (const ref of options.stackImages?.(target) ?? []) replace(ref)
    },
    async stackBuild(target, buildOptions = {}) {
      requireAvailable(`build ${target.project}`)
      calls.push({ kind: 'stackBuild', target, pull: buildOptions.pull === true, noCache: buildOptions.noCache === true })
      if (buildOptions.noCache) for (const ref of options.stackBuilds?.(target) ?? []) replace(ref)
    },
    async stackUp(target) {
      requireAvailable(`start ${target.project}`)
      calls.push({ kind: 'stackUp', target })
      composeContainers = [...composeContainers.filter((c) => c.project !== target.project), ...(options.stackStartsAs?.(target) ?? [])]
      const code = options.stackUpExit ?? 0
      return { code, stdout: '', stderr: code === 0 ? '' : 'stubDocker: a service failed to start' }
    },
    async stackDown(target, downOptions) {
      requireAvailable(`stop ${target.project}`)
      calls.push({ kind: 'stackDown', target, removeLocalImages: downOptions.removeLocalImages })
      composeContainers = composeContainers.filter((c) => c.project !== target.project)
    },
    async composeUp(target) {
      requireAvailable(`start ${target.project}`)
      calls.push({ kind: 'up', target })
      // Model the daemon obeying: whatever the scenario says comes up, comes up.
      if (options.startsAs) running = new Set(options.startsAs)
    },
    async composeDown(target) {
      requireAvailable(`stop ${target.project}`)
      calls.push({ kind: 'down', target })
      running = new Set()
    },
    async build(request) {
      requireAvailable(`build ${request.tag}`)
      calls.push({ kind: 'build', request })
      replace(request.tag, { ...(request.labels ?? {}) })
    },
    async pull(ref) {
      requireAvailable(`pull ${ref}`)
      calls.push({ kind: 'pull', ref })
      replace(ref)
    },
    inspectImage: async (ref) => inspect(ref),
    containerImageId: async (name) => options.containerImages?.[name] ?? null,
    danglingImages: async (label) => {
      const [key = '', value = ''] = label.split('=')
      return [...dangling].filter(([, labels]) => labels[key] === value).map(([id]) => id).sort()
    },
    labelledImages: async (label) => {
      const [key = '', value] = label.split('=')
      const match = (labels: Record<string, string>) => key in labels && (value === undefined || labels[key] === value)
      const tagged = [...imageInfo.values()].filter((info) => match(info.labels)).map((info) => info.id)
      return [...new Set([...tagged, ...[...dangling].filter(([, labels]) => match(labels)).map(([id]) => id)])].sort()
    },
    async ensureNetwork(name, labels) {
      requireAvailable(`create network ${name}`)
      if (networks.has(name)) return
      calls.push({ kind: 'ensureNetwork', name, labels })
      networks.set(name, { ...labels })
    },
    inspectNetwork: available
      ? async (name) => (networks.has(name) ? (networkInfo.get(name) ?? { internal: false, subnets: [] }) : null)
      : fail,
    async createNetwork(name, options) {
      requireAvailable(`create network ${name}`)
      calls.push({ kind: 'createNetwork', name, options })
      networks.set(name, {})
      networkInfo.set(name, { internal: options.internal, subnets: options.subnet === null ? ['172.30.0.0/16'] : [options.subnet] })
    },
    async removeNetwork(name) {
      if (!networks.has(name)) return true
      if (options.networksInUse?.includes(name)) return false
      calls.push({ kind: 'removeNetwork', name })
      networks.delete(name)
      return true
    },
    networkNames: available
      ? async (labelKey) => [...networks].filter(([, labels]) => labelKey in labels).map(([name]) => name).sort()
      : fail,
    async removeImageId(id) {
      if (options.imagesInUse?.includes(id)) return false
      calls.push({ kind: 'removeImageId', id })
      dangling.delete(id)
      return true
    },
    async ensureVolume(name, labels) {
      requireAvailable(`create volume ${name}`)
      calls.push({ kind: 'ensureVolume', name, labels })
      // Idempotent, like `docker volume create`: an existing volume is left as
      // it is, labels included.
      if (!volumes.has(name)) volumes.set(name, { name, labels })
    },

    async removeVolume(name) {
      requireAvailable(`remove volume ${name}`)
      if (inUse.has(name)) throw new BardolierError('VOLUME_IN_USE', `Volume ${name} is still in use.`)
      calls.push({ kind: 'removeVolume', name })
      volumes.delete(name)
    },
    async removeContainer(name) {
      requireAvailable(`remove container ${name}`)
      calls.push({ kind: 'removeContainer', name })
      running.delete(name)
    },
    async removeImage(repository, tag) {
      requireAvailable(`remove image ${repository}:${tag}`)
      calls.push({ kind: 'removeImage', repository, tag })
      images.delete(repository)
    },
    async exec(request) {
      // Deliberately does NOT `requireAvailable`: the real one never throws, and
      // a stub that did would hide the fact that its caller handles everything.
      calls.push({ kind: 'exec', request })
      return execScript(request)
    },
    async stopEngine() {
      calls.push({ kind: 'stopEngine' })
      options.onStopEngine?.()
    },
  }
}

export type StubDeviceOptions = {
  /**
   * The container runtime's hold — what the real device reports from
   * `runtimeHolders()` and deliberately leaves out of `holders()`. Present
   * means `eject` is refused the way Docker Desktop's live VM refuses it.
   */
  readonly runtime?: readonly Holder[]
  /**
   * Who `diskutil` NAMES in its refusal, when that differs from who is holding
   * it — an empty array is the real and awkward case where it refuses without
   * naming anyone. Defaults to `runtime`.
   */
  readonly dissenters?: readonly Holder[]
  /**
   * Whether the stubbed volume is removable — true unless a test says
   * otherwise, so the existing eject suite (all of it about holders) keeps
   * behaving as if the volume were a real SSD (phase 10's `removable`).
   */
  readonly removable?: boolean
}

export type StubDevice = SsdDevice & {
  /** Mount points passed to `eject`, in order. Empty means it never ejected. */
  readonly ejected: string[]
  /** Change who is holding the volume — a shell opened, or quit, mid-test. */
  setHolders(holders: readonly Holder[]): void
  /** Change the runtime's hold — what stopping the Docker engine amounts to. */
  setRuntimeHolders(holders: readonly Holder[]): void
  /** Change whether the volume is removable — a local-root test going non-SSD. */
  setRemovable(removable: boolean): void
  /**
   * Let go of the volume on the `probes`th call to `runtimeHolders`, not at
   * once — the real thing after `docker desktop stop`, where the command has
   * returned but the VM helper still has the descriptors open for a few
   * seconds. `setRuntimeHolders([])` is the same event with the delay removed.
   */
  releaseRuntimeAfter(probes: number): void
  /** How many times the runtime's hold has been asked about. */
  runtimeProbes(): number
}

/** An SSD that answers a scripted holder list instead of running `lsof`. */
export function stubDevice(initial: readonly Holder[] = [], options: StubDeviceOptions = {}): StubDevice {
  let holders = [...initial]
  let runtime = [...(options.runtime ?? [])]
  let removable = options.removable ?? true
  let releaseAfter: number | null = null
  let probes = 0
  const ejected: string[] = []
  return {
    ejected,
    setHolders(next) {
      holders = [...next]
    },
    setRuntimeHolders(next) {
      runtime = [...next]
    },
    setRemovable(next) {
      removable = next
    },
    async removable() {
      return removable
    },
    releaseRuntimeAfter(next) {
      releaseAfter = next
    },
    runtimeProbes: () => probes,
    async holders() {
      return holders
    },
    async runtimeHolders() {
      probes += 1
      if (releaseAfter !== null && probes >= releaseAfter) {
        runtime = []
        releaseAfter = null
      }
      return runtime
    },
    async eject(mountPoint) {
      if (holders.length > 0) {
        // The real `diskutil` would refuse too; a stub that ejected anyway
        // would let a bug in the ordering pass unnoticed.
        throw new BardolierError('EJECT_BLOCKED', `${mountPoint} is held by ${holders.length} process(es).`)
      }
      if (runtime.length > 0) {
        // The refusal that only stopping the engine clears, shaped like the
        // real one: diskutil's words, and whoever it named (if anyone).
        const named = options.dissenters ?? runtime
        throw new BardolierError(
          'EJECT_BLOCKED',
          `diskutil refused to eject ${mountPoint}: Unmount failed.`,
          { holders: [...named], reason: 'diskutil-refused' },
        )
      }
      ejected.push(mountPoint)
    },
  }
}

/** A holder record with sensible defaults — tests usually care about one field. */
export function holder(overrides: Partial<Holder> = {}): Holder {
  return { pid: 4242, command: 'zsh', user: 'mark', paths: ['/tmp/ssd/claude-projects'], ...overrides }
}

/** A port probe that treats a named set of ports as squatted by someone else. */
export function stubPorts(taken: readonly number[] = []): PortProbe {
  const held = new Set(taken)
  return { isFree: async (port) => !held.has(port) }
}

/** A prompt with a scripted answer, plus a record of what it was asked. */
export function stubConfirm(answer: boolean): Confirm & { readonly questions: string[] } {
  const questions: string[] = []
  const confirm = async (question: string) => {
    questions.push(question)
    return answer
  }
  return Object.assign(confirm, { questions })
}

/**
 * A sleep that records instead of sleeping.
 *
 * `eject` waits for the Docker VM to release the volume, and a test that really
 * waited would pay fifteen seconds to assert an ordering. The delays are the
 * assertion: that the retry waited at all, and how many times.
 */
export function stubWait(): ((ms: number) => Promise<void>) & { readonly delays: number[] } {
  const delays: number[] = []
  const wait = async (ms: number) => {
    delays.push(ms)
  }
  return Object.assign(wait, { delays })
}

/** The clock every test sees unless it says otherwise. */
export const FIXED_NOW = new Date('2026-08-19T10:00:00.000Z')

export type ContextOverrides = Omit<ContextOptions, 'path' | 'home' | 'env' | 'docker'> & {
  readonly env?: Record<string, string>
}

/** What the stubbed release server calls the current Claude Code release. */
export const STUB_CLAUDE_CODE = '2.1.300'

/** A Context wired to the sandbox: no real SSD, no real Docker, no real $HOME. */
export function makeContext(
  sandbox: Sandbox,
  docker: Docker = stubDocker(),
  overrides: ContextOverrides = {},
): Context {
  const { env, ...rest } = overrides
  return createContext({
    path: sandbox.configPath,
    home: sandbox.home,
    env: { BARDOLIER_ROOT: sandbox.root, ...env },
    docker,
    ports: stubPorts(),
    // Ejecting is destructive and host-wide: a test that reaches the device
    // without scripting one is a test that would have unmounted a real disk.
    device: {
      holders: async () => {
        throw new Error('unexpected holder check: pass a stubDevice() to makeContext')
      },
      runtimeHolders: async () => {
        throw new Error('unexpected holder check: pass a stubDevice() to makeContext')
      },
      eject: async () => {
        throw new Error('unexpected eject: pass a stubDevice() to makeContext')
      },
      // Unlike holders/eject this is a read-only probe `doctor` calls on every
      // run, so it answers rather than throws — true, matching the fiction the
      // whole suite maintains that the sandbox temp dir stands in for a real
      // SSD (§8). Tests of phase 10's local-root mode pass a stubDevice().
      removable: async () => true,
    },
    // Nothing in a test may block on a prompt: an unscripted question is a bug
    // in the test, not something to answer with a default.
    confirm: async (question) => {
      throw new Error(`unexpected confirmation prompt: ${question}`)
    },
    // A real answer would depend on what happens to be installed on the
    // machine running the tests — exactly the non-determinism Context exists
    // to keep out. Default to "found": most tests are not about this finding
    // at all, and a test of doctor's `cli` finding overrides it explicitly.
    cli: { installed: () => ({ dir: '/opt/homebrew/bin', path: '/opt/homebrew/bin/bardolier' }) },
    host: { uid: 501, gid: 20 },
    // Never the network: a fixed "current release", so a build's argv is assertable.
    releases: { latestClaudeCode: async () => STUB_CLAUDE_CODE },
    now: () => FIXED_NOW,
    // Nothing in a test may actually sleep; a test that wants to see the waits
    // passes its own `stubWait()`.
    wait: async () => {},
    ...rest,
  })
}

// ── Suite scaffolding ────────────────────────────────────────────────────────
//
// Every suite file used to repeat these: a sandbox list, a factory that pushes
// onto it, an afterEach that drains it, and a handful of readers. One import
// now, so a new suite is imports + describes.

/** A sandbox factory whose sandboxes are torn down after each test. */
export function sandboxes(): () => Sandbox {
  const created: Sandbox[] = []
  afterEach(() => {
    while (created.length > 0) created.pop()?.cleanup()
  })
  return () => {
    const box = makeSandbox()
    created.push(box)
    return box
  }
}

/** Temp directories outside any sandbox — a second root, say — removed after each test. */
export function tempDirs(prefix: string): () => string {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
  })
  return () => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    dirs.push(dir)
    return dir
  }
}

/** A context with two configured roots: the sandbox's own (named `a`) plus a second (`b`). */
export function twoRoots(box: Sandbox, rootB: string): Context {
  box.writeConfig({ roots: [{ name: 'a', path: box.root }, { name: 'b', path: rootB }] })
  // The file must win over the single-root env override makeContext sets.
  return makeContext(box, stubDocker(), { env: { BARDOLIER_ROOT: '' } })
}

/** Read what is actually on disk — the manifest is the registry (§4.2, §5). */
export function readManifest(box: Sandbox, project: string): ProjectManifest {
  const text = box.read(project, 'project.yml')
  assert.ok(text, `${project}/project.yml is missing`)
  return parseYaml(text) as ProjectManifest
}

/** The host port each attached service holds, straight from the manifest. */
export function ports(box: Sandbox, project: string): Record<string, number> {
  const services = readManifest(box, project).services ?? {}
  return Object.fromEntries(Object.entries(services).map(([key, value]) => [key, value.host_port]))
}

/** A project on disk, created the way a user would. */
export async function project(
  ctx: Context,
  name: string,
  options: { archetype?: Archetype; services?: string } = {},
): Promise<void> {
  await runNew(ctx, { name, archetype: options.archetype ?? 'web', services: options.services })
}

/** The bundled catalogue, which is what a real run resolves to (§4.1). */
export function catalogue(box: Sandbox): ServiceCatalogue {
  return makeContext(box).catalogue().catalogue
}

/** The Dockerfile text of a base image, read the way `docker build` would. */
export function dockerfile(image: string): string {
  const definition = baseImages().find((candidate) => candidate.image === image)
  assert.ok(definition?.dockerfile, `${image} has no Dockerfile`)
  return readFileSync(definition.dockerfile, 'utf8')
}

/** One `doctor` finding, by id, asserted present. */
export function finding(report: DoctorReport, id: string) {
  const found = report.findings.find((f) => f.id === id)
  assert.ok(found, `doctor produced no \`${id}\` finding`)
  return found
}

/** The labels an older layout's compose file put on a service's volume. */
export function labels(project: string, service: string) {
  return { 'bardolier.project': project, 'bardolier.service': service }
}

/**
 * A service's data directory with something in it — what `up` leaves behind.
 * Compose creates the bind source at start-up, so a project that never ran has
 * no such directory and nothing to orphan.
 */
export function seedServiceData(box: Sandbox, project: string, service: string, bytes = 1024): string {
  const dir = serviceDataDir(box.path(project), service)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'DATA'), 'x'.repeat(bytes))
  return dir
}
