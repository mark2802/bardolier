/**
 * The Docker seam — every `docker` invocation this tool makes goes through here.
 *
 * Covers both queries and the mutations the lifecycle needs — `compose up`,
 * `compose down`, `build`, `volume rm` — plus what `volumes orphaned` and
 * `down-all` need: volume LABELS (how an orphan is attributed to the project
 * it came from, §7), volume SIZES, and force-removing a stray container by
 * name. Every process failure is mapped to
 * DOCKER_UNAVAILABLE here so no raw stderr or spawn error escapes into a
 * command (cli-spec.md §2).
 *
 * The `DockerRunner` seam is the whole point of this module: tests substitute a
 * runner and exercise the lifecycle on a machine with no Docker daemon and no
 * SSD. Nothing above this file may spawn `docker` itself.
 *
 * QUERIES are memoised per instance: one CLI invocation = one snapshot, so a
 * project can't be reported half-running because containers changed mid-render.
 * MUTATIONS are never memoised, and each one invalidates that snapshot via
 * `refresh()` — `up` has to be able to see the world it just changed.
 */

import { execFile } from 'node:child_process'
import { BardolierError } from './errors.ts'

export type ExecResult = {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

export type RunOptions = {
  /** Per-call override; a build needs far longer than a `docker ps`. */
  readonly timeoutMs?: number
  /**
   * Extra variables for the child, MERGED over the parent environment rather
   * than replacing it — `docker` still needs its own PATH and DOCKER_HOST.
   * `up` uses it to lend the dev container the host's git identity (§9).
   */
  readonly env?: Readonly<Record<string, string>>
}

export type DockerRunner = (args: readonly string[], options?: RunOptions) => Promise<ExecResult>

export type DockerContainer = {
  /** Every name the container answers to (`docker ps` reports these comma-joined). */
  readonly names: readonly string[]
  readonly image: string
  /** `running`, `exited`, `created`, … as reported by Docker. */
  readonly state: string
  readonly labels: Readonly<Record<string, string>>
}

export type DockerImage = {
  readonly repository: string
  readonly tag: string
}

export type DockerVolume = {
  readonly name: string
  /**
   * The volume's labels. `bardolier.project` / `bardolier.service` are written by the
   * generated compose file (§9), which is how an orphaned volume is attributed
   * to the project it came from without a second registry.
   */
  readonly labels: Readonly<Record<string, string>>
}

export type ComposeTarget = {
  /** Absolute path to the generated compose file. */
  readonly file: string
  /** Compose project name (`bardolier-<name>`), which namespaces the network. */
  readonly project: string
  /** Directory the compose file lives in — relative bind mounts resolve here. */
  readonly cwd: string
  /**
   * Variables for the `compose` process itself, which is what resolves the
   * generated file's bare `environment:` entries (`PASSTHROUGH_ENV`). A name
   * absent here is left UNSET in the container rather than set empty — see the
   * note on that constant.
   */
  readonly env?: Readonly<Record<string, string>>
}

/**
 * A hosted stack (§6 Stacks): the owner's file plus bardolier's derived one,
 * with every path Compose might otherwise guess named explicitly — `-p`,
 * `--project-directory`, and `--env-file`, so no `.env` in `work/` can steer it.
 */
export type StackTarget = {
  /** `bardolier_<project>-<stack>`. */
  readonly project: string
  readonly projectDirectory: string
  readonly envFile: string
  /** `compose.yml`, then `derived.yml` once one is rendered. */
  readonly files: readonly string[]
}

/** `compose config --format json`: the model, or Compose's own reason it could not build one. */
export type ComposeConfigResult =
  | { readonly ok: true; readonly model: unknown }
  | { readonly ok: false; readonly message: string }

/** One container `docker ps -a` lists with a Compose project label, running or not. */
export type ComposeContainer = {
  /** `com.docker.compose.project`. */
  readonly project: string
  /** `com.docker.compose.service`. */
  readonly service: string
  /** `running`, `exited`, `created`, … */
  readonly state: string
  /** Parsed from `Exited (<n>)`; null while running or when Docker does not say. */
  readonly exitCode: number | null
}

/** One command to run inside an already-running container. */
export type ContainerExec = {
  readonly container: string
  /** argv, run without a shell — no quoting rules to get wrong. */
  readonly argv: readonly string[]
  readonly timeoutMs?: number
  /** `docker exec -w`; the container's own working directory when absent. */
  readonly workdir?: string
}

export type BuildRequest = {
  /** Full image reference, e.g. `bardolier-web:latest` or `bardolier-deps-bardolier-web:<hash>`. */
  readonly tag: string
  /** Absolute path to the build context directory. */
  readonly context: string
  /** Absolute path to the Dockerfile. */
  readonly dockerfile: string
  /** `--build-arg` pairs; the host UID/GID live here. */
  readonly args: Readonly<Record<string, string>>
  /** `--platform`, for an image whose toolchain exists for one architecture only (`images.ts`). */
  readonly platform?: string | null
  /** `--pull`: fetch a newer copy of the `FROM` image first. Only `update` asks (phase 41). */
  readonly pull?: boolean
  /** `--no-cache`: re-run every step, so `apt-get` sees today's repositories. Only `update` asks. */
  readonly noCache?: boolean
  /** `--label` pairs on the built image (`MANAGED_LABEL`, the Claude Code version). */
  readonly labels?: Readonly<Record<string, string>>
}

/** What `docker image inspect` says about one image. */
/** What `network create` is given for a joined network (§6 Networks). */
export type NetworkOptions = {
  readonly internal: boolean
  /** Null = let Docker pick. */
  readonly subnet: string | null
}

/** A network's options as `network inspect` reports them. */
export type NetworkInfo = {
  readonly internal: boolean
  /** IPAM subnets, sorted. */
  readonly subnets: readonly string[]
}

export type ImageInfo = {
  /** `sha256:…`, the image ID. */
  readonly id: string
  /** ISO 8601, when the image was built. */
  readonly created: string
  readonly labels: Readonly<Record<string, string>>
  /** `RepoTags`; empty for an untagged (dangling) image. */
  readonly tags: readonly string[]
  /** `Config.Volumes` paths, sorted — what a stack must bind or Docker makes anonymous volumes of. */
  readonly volumes: readonly string[]
}

export type Docker = {
  /** Is the daemon reachable? Never throws — callers report, not fail. */
  available(): Promise<boolean>
  /** Currently running containers. Throws DOCKER_UNAVAILABLE if the daemon is down. */
  runningContainers(): Promise<readonly DockerContainer[]>
  volumeNames(): Promise<readonly string[]>
  /** Volumes with their labels. Cheap: one `docker volume ls`. */
  volumes(): Promise<readonly DockerVolume[]>
  /**
   * Disk usage per volume, in bytes, keyed by volume name.
   *
   * Separate from `volumes()` because it costs a `docker system df -v`, which
   * walks the volume tree and can take seconds. A volume missing from the map
   * has an unknown size — reported as such rather than guessed at.
   */
  volumeSizes(): Promise<ReadonlyMap<string, number>>
  images(): Promise<readonly DockerImage[]>
  /** Drop the memoised snapshot after a mutation. */
  refresh(): void
  /** `docker compose up -d`. Idempotent by Compose's own semantics (§2). */
  composeUp(target: ComposeTarget): Promise<void>
  /**
   * `docker compose down`. NEVER passes `-v`: `down` keeps data (§6). Volume
   * removal is `delete --purge` and `volumes rm`, both explicit.
   */
  composeDown(target: ComposeTarget): Promise<void>
  /** `docker build` with host UID/GID build args. */
  build(request: BuildRequest): Promise<void>
  /** `compose config --format json` for a stack; `interpolate: false` adds `--no-interpolate`. Never throws. */
  stackConfig(target: StackTarget, options: { readonly interpolate: boolean }): Promise<ComposeConfigResult>
  /** `compose pull --ignore-buildable`: only what is absent (`--policy missing`), or every image with `refresh` (`update`). */
  stackPull(target: StackTarget, options?: { readonly refresh?: boolean }): Promise<void>
  /** `compose build`, for a stack with `build:` services; `update` adds `--pull --no-cache`. */
  stackBuild(target: StackTarget, options?: { readonly pull?: boolean; readonly noCache?: boolean }): Promise<void>
  /**
   * `compose up --detach` without building or pulling — both happened first.
   * Does not throw on a non-zero exit: a service that failed to start is
   * `STACK_PARTIAL`, the caller's to name, not `DOCKER_UNAVAILABLE`.
   */
  stackUp(target: StackTarget): Promise<ExecResult>
  /** `compose down`, never `-v`; `removeLocalImages` adds `--rmi local` (`stack remove`). */
  stackDown(target: StackTarget, options: { readonly removeLocalImages: boolean }): Promise<void>
  /** Every container carrying a Compose project label, stopped ones included. Memoised like the other queries. */
  composeContainers(): Promise<readonly ComposeContainer[]>
  /** `docker pull <ref>` — `update` re-pulling a service image within its catalogue tag. */
  pull(ref: string): Promise<void>
  /** `docker image inspect`, or null when there is no such image locally. */
  inspectImage(ref: string): Promise<ImageInfo | null>
  /** The image ID a container (running or not) was created from, or null when there is no such container. */
  containerImageId(name: string): Promise<string | null>
  /** IDs of untagged images carrying this `key=value` label. */
  danglingImages(label: string): Promise<readonly string[]>
  /** IDs of every image, tagged or not, carrying this label (`key` or `key=value`). */
  labelledImages(label: string): Promise<readonly string[]>
  /** Create a network if it is not there yet (a linked stack's, §6 Stacks). */
  ensureNetwork(name: string, labels: Readonly<Record<string, string>>): Promise<void>
  /** A network's options as Docker reports them, or null when there is none by that name (§6 Networks). */
  inspectNetwork(name: string): Promise<NetworkInfo | null>
  /** `docker network create` with exactly these options and no labels, so no sweep can ever match it. */
  createNetwork(name: string, options: NetworkOptions): Promise<void>
  /** `docker network rm`; true when it is gone, false when Docker refuses (a container is still attached). */
  removeNetwork(name: string): Promise<boolean>
  /** Names of networks carrying this label key. */
  networkNames(labelKey: string): Promise<readonly string[]>
  /**
   * `docker rmi <id>` without `--force`, so Docker itself refuses an image a
   * container still uses. Returns whether it went: `update`'s clean-up is
   * best-effort, and an image in use is simply kept for a later run. By ID it
   * also deletes an image with one tag left, so callers check `tags` first.
   */
  removeImageId(id: string): Promise<boolean>
  /**
   * Create a named volume if it is not there yet, with these labels.
   *
   * Idempotent, and deliberately not Compose's job: the toolchain cache is
   * shared by every project on one base image, so the generated compose file
   * declares it `external` and this is what makes it exist (`images.ts`).
   */
  ensureVolume(name: string, labels: Readonly<Record<string, string>>): Promise<void>
  /** Remove one named volume. Throws VOLUME_IN_USE when a container holds it. */
  removeVolume(name: string): Promise<void>
  /** `docker rm --force` one container by name. Used by `down-all` to sweep strays. */
  removeContainer(name: string): Promise<void>
  /** `docker rmi <repository>:<tag>`. Used by `teardown --images`; a no-op-shaped call on an image not present still throws, so callers check `images()` first. */
  removeImage(repository: string, tag: string): Promise<void>
  /**
   * Stop the Docker engine itself — the VM, not a container (`docker desktop
   * stop`).
   *
   * The one Docker call that is not about this tool's own containers, and it
   * exists for exactly one caller: `eject`. Docker Desktop shares the host's
   * `/Volumes` into its VM and keeps descriptors on the SSD for as long as the
   * VM is alive, so a disk that every container has released can still be
   * dissented by the runtime — and no retry, and no quitting of any visible
   * app, moves it. Stopping the engine does, and `docker desktop start` brings
   * it back in seconds, which is why this and not "quit Docker Desktop" is what
   * `eject` offers.
   *
   * It is never called without consent: `eject` asks first, or is given
   * `--stop-docker`. Throws DOCKER_UNAVAILABLE when the CLI plugin is absent
   * (Docker Engine without Desktop), which `eject` turns back into advice.
   */
  stopEngine(): Promise<void>
  /**
   * Run a command inside a running container and hand back its result.
   *
   * The ONE Docker call that does not throw on a non-zero exit. Its only caller
   * is the handoff (§12), for which every failure — no such container, no agent
   * installed, no session to summarise, a timeout — is equally a reason to write
   * the note without that section rather than to fail the `down` that asked for
   * it. Making it throw would put a try/catch at every call site to say so.
   */
  exec(request: ContainerExec): Promise<ExecResult>
}

const DEFAULT_TIMEOUT_MS = 10_000
/** Stopping the VM waits for the engine to shut down cleanly; a `ps` timeout is far too short. */
const ENGINE_TIMEOUT_MS = 180_000
/** Builds and `compose up` pull layers; the query timeout is far too short. */
const MUTATION_TIMEOUT_MS = 30 * 60_000
/** `system df -v` walks every volume on disk; slower than a `ps`, faster than a build. */
const DF_TIMEOUT_MS = 120_000

/** Spawns the real `docker` binary. Replaced wholesale in tests. */
export function execDocker(defaultTimeoutMs = DEFAULT_TIMEOUT_MS): DockerRunner {
  return (args, options) =>
    new Promise((resolveResult) => {
      const timeout = options?.timeoutMs ?? defaultTimeoutMs
      const env = options?.env === undefined ? undefined : { ...process.env, ...options.env }
      execFile('docker', [...args], { timeout, maxBuffer: 16 * 1024 * 1024, env }, (error, stdout, stderr) => {
        if (error) {
          // ENOENT (no docker binary) and a non-zero exit are the same thing to
          // us: the question could not be answered.
          const code = typeof error.code === 'number' ? error.code : 1
          resolveResult({ code, stdout: stdout ?? '', stderr: stderr || error.message })
          return
        }
        resolveResult({ code: 0, stdout: stdout ?? '', stderr: stderr ?? '' })
      })
    })
}

/** `docker ... --format '{{json .}}'` emits one JSON object per line. */
function parseJsonLines(stdout: string): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = []
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      const value = JSON.parse(trimmed) as unknown
      if (value && typeof value === 'object') rows.push(value as Record<string, unknown>)
    } catch {
      // A line we can't parse is a Docker output change, not a fatal error;
      // skipping it degrades detail rather than failing the whole command.
    }
  }
  return rows
}

function str(row: Record<string, unknown>, key: string): string {
  const value = row[key]
  return typeof value === 'string' ? value : ''
}

/** `docker ps` renders labels as `k=v,k2=v2`. */
function parseLabels(raw: string): Record<string, string> {
  const labels: Record<string, string> = {}
  for (const pair of raw.split(',')) {
    if (pair.length === 0) continue
    const eq = pair.indexOf('=')
    if (eq === -1) continue
    labels[pair.slice(0, eq)] = pair.slice(eq + 1)
  }
  return labels
}

/**
 * `docker system df` reports sizes as human strings ("110.7MB", "0B", "N/A") —
 * the CLI offers no byte-exact form. Parsed back here, decimal units as Docker
 * writes them, so the rest of the CLI can work in bytes. Null means "Docker did
 * not say", which is reported as unknown rather than as zero.
 */
export function parseDockerSize(text: string): number | null {
  const match = /^([0-9]+(?:\.[0-9]+)?)\s*([a-zA-Z]*)$/.exec(text.trim())
  if (!match) return null
  const value = Number(match[1])
  if (!Number.isFinite(value)) return null
  const unit = (match[2] ?? '').toLowerCase()
  const SI: Record<string, number> = { '': 1, b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, pb: 1e15 }
  const IEC: Record<string, number> = { kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4, pib: 1024 ** 5 }
  const factor = SI[unit] ?? IEC[unit]
  if (factor === undefined) return null
  return Math.round(value * factor)
}

function memoise<T>(fn: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | null = null
  return () => {
    pending ??= fn()
    return pending
  }
}

export function createDocker(runner: DockerRunner = execDocker()): Docker {
  const ok = async (
    args: readonly string[],
    what: string,
    timeoutMs?: number,
    env?: Readonly<Record<string, string>>,
  ): Promise<ExecResult> => {
    // Built by spreading rather than by naming both keys: `exactOptionalPropertyTypes`
    // distinguishes an absent property from one explicitly set to undefined.
    const options =
      timeoutMs === undefined && env === undefined
        ? undefined
        : { ...(timeoutMs === undefined ? {} : { timeoutMs }), ...(env === undefined ? {} : { env }) }
    const result = await runner(args, options)
    if (result.code !== 0) {
      throw new BardolierError('DOCKER_UNAVAILABLE', `Could not ${what}: ${result.stderr.trim() || `docker exited ${result.code}`}`)
    }
    return result
  }

  const available = memoise(async () => {
    const result = await runner(['version', '--format', '{{.Server.Version}}'])
    return result.code === 0
  })

  const readRunningContainers = async () => {
    const result = await ok(['ps', '--no-trunc', '--format', '{{json .}}'], 'list running containers')
    return parseJsonLines(result.stdout).map((row): DockerContainer => ({
      names: str(row, 'Names')
        .split(',')
        .map((n) => n.trim())
        .filter((n) => n.length > 0),
      image: str(row, 'Image'),
      state: str(row, 'State') || 'running',
      labels: parseLabels(str(row, 'Labels')),
    }))
  }
  let runningContainers = memoise(readRunningContainers)

  const readVolumeNames = async () => {
    const result = await ok(['volume', 'ls', '--format', '{{.Name}}'], 'list volumes')
    return result.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
  }
  let volumeNames = memoise(readVolumeNames)

  const readVolumes = async () => {
    const result = await ok(['volume', 'ls', '--format', '{{json .}}'], 'list volumes')
    return parseJsonLines(result.stdout).map((row): DockerVolume => ({
      name: str(row, 'Name'),
      labels: parseLabels(str(row, 'Labels')),
    }))
  }
  let volumes = memoise(readVolumes)

  const readVolumeSizes = async () => {
    // `--format '{{json .Volumes}}'` is one JSON array, not the line-per-object
    // form every other query uses. Note the longer timeout: df walks the volume
    // tree on disk.
    const result = await ok(['system', 'df', '-v', '--format', '{{json .Volumes}}'], 'measure volumes', DF_TIMEOUT_MS)
    const sizes = new Map<string, number>()
    let rows: unknown
    try {
      rows = JSON.parse(result.stdout.trim() || '[]')
    } catch {
      // A df we cannot read means sizes are unknown, not that the command failed.
      return sizes
    }
    if (!Array.isArray(rows)) return sizes
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue
      const record = row as Record<string, unknown>
      const name = str(record, 'Name')
      const bytes = parseDockerSize(str(record, 'Size'))
      if (name.length > 0 && bytes !== null) sizes.set(name, bytes)
    }
    return sizes
  }
  let volumeSizes = memoise(readVolumeSizes)

  const readImages = async () => {
    const result = await ok(['images', '--format', '{{json .}}'], 'list images')
    return parseJsonLines(result.stdout).map((row): DockerImage => ({
      repository: str(row, 'Repository'),
      tag: str(row, 'Tag'),
    }))
  }
  let images = memoise(readImages)

  const readComposeContainers = async () => {
    const result = await ok(
      ['ps', '--all', '--no-trunc', '--filter', 'label=com.docker.compose.project', '--format', '{{json .}}'],
      'list containers',
    )
    return parseJsonLines(result.stdout).map((row): ComposeContainer => {
      const labels = parseLabels(str(row, 'Labels'))
      const exited = /^Exited \((-?\d+)\)/.exec(str(row, 'Status'))
      return {
        project: labels['com.docker.compose.project'] ?? '',
        service: labels['com.docker.compose.service'] ?? '',
        state: str(row, 'State'),
        exitCode: exited ? Number(exited[1]) : null,
      }
    })
  }
  let composeContainers = memoise(readComposeContainers)

  const stackArgs = (target: StackTarget, args: readonly string[]) => [
    'compose',
    '--project-name',
    target.project,
    '--project-directory',
    target.projectDirectory,
    '--env-file',
    target.envFile,
    ...target.files.flatMap((file) => ['--file', file]),
    ...args,
  ]

  const compose = (target: ComposeTarget, args: readonly string[], what: string) =>
    ok(
      ['compose', '--file', target.file, '--project-name', target.project, ...args],
      what,
      MUTATION_TIMEOUT_MS,
      target.env,
    )

  const docker: Docker = {
    available,
    runningContainers: () => runningContainers(),
    volumeNames: () => volumeNames(),
    volumes: () => volumes(),
    volumeSizes: () => volumeSizes(),
    images: () => images(),
    composeContainers: () => composeContainers(),

    refresh() {
      runningContainers = memoise(readRunningContainers)
      volumeNames = memoise(readVolumeNames)
      volumes = memoise(readVolumes)
      volumeSizes = memoise(readVolumeSizes)
      images = memoise(readImages)
      composeContainers = memoise(readComposeContainers)
    },

    exec: (request) =>
      runner(
        ['exec', ...(request.workdir === undefined ? [] : ['-w', request.workdir]), request.container, ...request.argv],
        request.timeoutMs === undefined ? undefined : { timeoutMs: request.timeoutMs },
      ),

    async composeUp(target) {
      // `--remove-orphans` is what makes a regenerated compose file authoritative:
      // a container for a service that has since been detached is cleared out
      // rather than left running against a manifest that no longer lists it.
      await compose(target, ['up', '--detach', '--remove-orphans'], `start ${target.project}`)
      docker.refresh()
    },

    async composeDown(target) {
      await compose(target, ['down', '--remove-orphans'], `stop ${target.project}`)
      docker.refresh()
    },

    async build(request) {
      const args: string[] = ['build', '--tag', request.tag, '--file', request.dockerfile]
      // Before the build args, so the argv reads the way the docs write it.
      if (request.platform) args.push('--platform', request.platform)
      // Sorted so the same build twice is the same argv — one less reason for a
      // rebuild to differ from the build it is meant to reproduce.
      for (const key of Object.keys(request.args).sort()) {
        args.push('--build-arg', `${key}=${request.args[key]}`)
      }
      if (request.pull) args.push('--pull')
      if (request.noCache) args.push('--no-cache')
      for (const key of Object.keys(request.labels ?? {}).sort()) args.push('--label', `${key}=${request.labels?.[key]}`)
      args.push(request.context)
      await ok(args, `build ${request.tag}`, MUTATION_TIMEOUT_MS)
      docker.refresh()
    },

    async stackConfig(target, options) {
      // `--no-env-resolution`: the model is for paths, ports and images, and an
      // inlined env_file would put the owner's secrets in this process for nothing.
      const flags = options.interpolate ? ['--no-env-resolution'] : ['--no-interpolate']
      const result = await runner(stackArgs(target, ['config', '--format', 'json', ...flags]))
      if (result.code !== 0) return { ok: false, message: result.stderr.trim() || `docker compose exited ${result.code}` }
      try {
        return { ok: true, model: JSON.parse(result.stdout) as unknown }
      } catch {
        return { ok: false, message: 'docker compose config printed something that is not JSON' }
      }
    },

    async stackPull(target, options = {}) {
      const policy = options.refresh ? [] : ['--policy', 'missing']
      await ok(stackArgs(target, ['pull', ...policy, '--ignore-buildable']), `pull images for ${target.project}`, MUTATION_TIMEOUT_MS)
      docker.refresh()
    },

    async stackBuild(target, options = {}) {
      const flags = [...(options.pull ? ['--pull'] : []), ...(options.noCache ? ['--no-cache'] : [])]
      await ok(stackArgs(target, ['build', ...flags]), `build ${target.project}`, MUTATION_TIMEOUT_MS)
      docker.refresh()
    },

    async stackUp(target) {
      const result = await runner(stackArgs(target, ['up', '--detach', '--remove-orphans', '--no-build', '--pull', 'never']), {
        timeoutMs: MUTATION_TIMEOUT_MS,
      })
      docker.refresh()
      return result
    },

    async stackDown(target, options) {
      const rmi = options.removeLocalImages ? ['--rmi', 'local'] : []
      await ok(stackArgs(target, ['down', '--remove-orphans', ...rmi]), `stop ${target.project}`, MUTATION_TIMEOUT_MS)
      docker.refresh()
    },

    async pull(ref) {
      await ok(['pull', ref], `pull ${ref}`, MUTATION_TIMEOUT_MS)
      docker.refresh()
    },

    async inspectImage(ref) {
      const result = await runner(['image', 'inspect', '--format', '{{json .}}', ref])
      if (result.code !== 0) return null
      const row = parseJsonLines(result.stdout)[0]
      if (!row) return null
      const config = row['Config']
      const raw = config && typeof config === 'object' ? (config as Record<string, unknown>)['Labels'] : null
      const labels: Record<string, string> = {}
      if (raw && typeof raw === 'object') {
        for (const [key, value] of Object.entries(raw)) if (typeof value === 'string') labels[key] = value
      }
      const repoTags = row['RepoTags']
      const tags = Array.isArray(repoTags) ? repoTags.filter((tag): tag is string => typeof tag === 'string') : []
      const rawVolumes = config && typeof config === 'object' ? (config as Record<string, unknown>)['Volumes'] : null
      const volumes = rawVolumes && typeof rawVolumes === 'object' ? Object.keys(rawVolumes).sort() : []
      return { id: str(row, 'Id'), created: str(row, 'Created'), labels, tags, volumes }
    },

    async containerImageId(name) {
      const result = await runner(['container', 'inspect', '--format', '{{.Image}}', name])
      const id = result.stdout.trim()
      return result.code === 0 && id.length > 0 ? id : null
    },

    async danglingImages(label) {
      const result = await ok(
        ['images', '--quiet', '--no-trunc', '--filter', 'dangling=true', '--filter', `label=${label}`],
        'list untagged images',
      )
      return [...new Set(result.stdout.split('\n').map((line) => line.trim()).filter((line) => line.length > 0))]
    },

    async labelledImages(label) {
      const result = await ok(['images', '--all', '--quiet', '--no-trunc', '--filter', `label=${label}`], 'list images')
      return [...new Set(result.stdout.split('\n').map((line) => line.trim()).filter((line) => line.length > 0))]
    },

    async ensureNetwork(name, labels) {
      // `network create` on an existing name fails, so ask first.
      if ((await runner(['network', 'inspect', name])).code === 0) return
      const args: string[] = ['network', 'create']
      for (const key of Object.keys(labels).sort()) args.push('--label', `${key}=${labels[key]}`)
      args.push(name)
      await ok(args, `create network ${name}`)
    },

    async inspectNetwork(name) {
      const result = await runner(['network', 'inspect', '--format', '{{json .}}', name])
      if (result.code !== 0) return null
      const row = parseJsonLines(result.stdout)[0]
      if (!row) return null
      const ipam = row['IPAM']
      const config = ipam && typeof ipam === 'object' ? (ipam as Record<string, unknown>)['Config'] : null
      const subnets = Array.isArray(config)
        ? config.map((c) => (c && typeof c === 'object' ? (c as Record<string, unknown>)['Subnet'] : null)).filter((x): x is string => typeof x === 'string')
        : []
      return { internal: row['Internal'] === true, subnets: subnets.sort() }
    },

    async createNetwork(name, options) {
      const args = ['network', 'create', ...(options.internal ? ['--internal'] : []), ...(options.subnet ? ['--subnet', options.subnet] : []), name]
      await ok(args, `create network ${name}`)
    },

    async removeNetwork(name) {
      if ((await runner(['network', 'inspect', name])).code !== 0) return true
      return (await runner(['network', 'rm', name])).code === 0
    },

    async networkNames(labelKey) {
      const result = await ok(['network', 'ls', '--format', '{{.Name}}', '--filter', `label=${labelKey}`], 'list networks')
      return result.stdout.split('\n').map((line) => line.trim()).filter((line) => line.length > 0).sort()
    },

    async removeImageId(id) {
      const result = await runner(['rmi', id])
      docker.refresh()
      return result.code === 0
    },

    async ensureVolume(name, labels) {
      // `docker volume create` on a volume that already exists is a no-op that
      // returns its name — so this needs no "does it exist" round trip, and two
      // `up`s racing cannot produce two volumes.
      const args: string[] = ['volume', 'create']
      // Sorted, for the same reason `build` sorts its build args: one argv.
      for (const key of Object.keys(labels).sort()) args.push('--label', `${key}=${labels[key]}`)
      args.push(name)
      await ok(args, `create volume ${name}`)
      docker.refresh()
    },

    async removeVolume(name) {
      const result = await runner(['volume', 'rm', name])
      if (result.code !== 0) {
        const stderr = result.stderr.trim()
        // Docker's own words for "a container still references this".
        if (/in use|is being used/i.test(stderr)) {
          throw new BardolierError('VOLUME_IN_USE', `Volume ${name} is still in use: ${stderr}`)
        }
        throw new BardolierError(
          'DOCKER_UNAVAILABLE',
          `Could not remove volume ${name}: ${stderr || `docker exited ${result.code}`}`,
        )
      }
      docker.refresh()
    },

    async removeContainer(name) {
      // `--force` because this is only ever called on a container `down-all`
      // has already decided is ours and unwanted; a running stray is exactly
      // the case that needs removing.
      await ok(['rm', '--force', name], `remove container ${name}`)
      docker.refresh()
    },

    async removeImage(repository, tag) {
      await ok(['rmi', `${repository}:${tag}`], `remove image ${repository}:${tag}`)
      docker.refresh()
    },

    async stopEngine() {
      // `docker desktop stop` without `--detach` returns once the engine is
      // down, which is what `eject` needs: the retry that follows is only
      // meaningful after the VM has actually released the volume. `--force` is
      // deliberately not passed — this is a clean shutdown of the engine, not
      // a kill.
      await ok(['desktop', 'stop'], 'stop the Docker engine', ENGINE_TIMEOUT_MS)
      docker.refresh()
    },
  }

  return docker
}
