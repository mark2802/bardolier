/**
 * `bardolier update [--check]` — `cli-spec.md` §6 (Images), phase 41.
 *
 * The one way Claude Code and OS packages move. Toolchains stay fixed ARG pins
 * and move only by a code change; nothing here runs at `up`. In order:
 *
 *   1. Rebuild every base image that exists locally with `--pull --no-cache`
 *      and the current Claude Code release.
 *   2. Rebuild the derived image of every distinct `(base_image,
 *      extra_packages)` set on a READABLE root — now, while the owner chose to
 *      pay for the network, rather than at some later offline `up`. An
 *      unreadable root's projects catch up at their next `up` (the root index
 *      answers three questions only, and this is not one of them).
 *   3. Re-pull each attached service image by its catalogue tag exactly.
 *   4. Remove what the rebuilds and pulls superseded, if nothing uses it.
 *
 * A running container is never touched: it switches at its next `up` after a
 * `down` (`status`'s `update_pending`). A failed step stops the command with
 * nothing rolled back, and every step is safe to re-run.
 */

import type { Context } from '../context.ts'
import { BardolierError } from '../errors.ts'
import { baseImages, CLAUDE_CODE_LABEL, IMAGE_PLATFORM, MANAGED_LABEL } from '../images.ts'
import { attachedPackages, derivedImageTag, writeDerivedDockerfile } from '../deps.ts'
import { discoverProjects, unreadableRoots, type DiscoveredProject } from '../projects.ts'
import { attachedKeys } from '../compose.ts'
import { homeDir } from '../layout.ts'
import { staleAgentCopy } from '../agent-settings.ts'
import type { BaseImage } from '../model/archetype.ts'
import type {
  CheckedImage,
  StaleAgentCopy,
  UpdateCheckOutput,
  UpdatedBase,
  UpdatedDerived,
  UpdatedService,
  UpdatedStack,
  UpdateOutput,
} from '../model/update.ts'
import { buildBaseImage } from './build.ts'
import { serviceImages, stackTarget } from '../stacks.ts'

async function requireDocker(ctx: Context): Promise<void> {
  if (!(await ctx.docker.available())) {
    throw new BardolierError('DOCKER_UNAVAILABLE', 'The Docker daemon did not respond; cannot update images.')
  }
}

/** Every self-installed agent copy among these projects (phase 41). */
export function staleAgentCopies(projects: readonly DiscoveredProject[]): StaleAgentCopy[] {
  const found: StaleAgentCopy[] = []
  for (const project of projects) {
    const path = staleAgentCopy(homeDir(project.dir))
    if (path !== null) found.push({ project: project.name, path })
  }
  return found
}

export async function runUpdate(ctx: Context): Promise<UpdateOutput> {
  await requireDocker(ctx)
  const version = await ctx.releases.latestClaudeCode()
  const discovery = discoverProjects(ctx.config)

  // 1. Bases — only those already built: refreshing an image nobody uses (the
  //    android one builds under emulation) is cost without benefit.
  const bases: UpdatedBase[] = []
  const refreshed = new Set<BaseImage>()
  // Previous IDs of everything rebuilt or pulled, removed in step 4. Explicit
  // rather than by label alone: an image built before phase 41 has no label.
  const superseded: string[] = []
  const replaced = async (ref: string, before: string | null): Promise<boolean> => {
    const after = (await ctx.docker.inspectImage(ref))?.id ?? null
    if (before === null || before === after) return false
    superseded.push(before)
    return true
  }
  for (const definition of baseImages()) {
    if (definition.dockerfile === null) {
      bases.push({ image: definition.image, status: 'unavailable' })
      continue
    }
    const tag = `${definition.image}:latest`
    const before = await ctx.docker.inspectImage(tag)
    if (before === null) {
      bases.push({ image: definition.image, status: 'not_built' })
      continue
    }
    await buildBaseImage(ctx, definition, definition.dockerfile, version, true)
    await replaced(tag, before.id)
    refreshed.add(definition.image)
    bases.push({ image: definition.image, status: 'updated' })
  }

  // 2. Derived images, one per distinct package set on a refreshed base.
  //    `--no-cache` without `--pull`: the `FROM` is local, never a registry's.
  const sets = new Map<string, UpdatedDerived>()
  for (const project of discovery.projects) {
    const packages = attachedPackages(project.manifest)
    const base = project.manifest.base_image
    if (packages.length === 0 || !refreshed.has(base)) continue
    const tag = derivedImageTag(base, packages)
    const entry = sets.get(tag) ?? { tag, base_image: base, packages, projects: [] }
    entry.projects.push(project.name)
    sets.set(tag, entry)
  }
  const derived = [...sets.values()].sort((a, b) => a.tag.localeCompare(b.tag))
  for (const entry of derived) {
    entry.projects.sort()
    const { context, dockerfile } = writeDerivedDockerfile(ctx.loaded.path, entry.base_image, entry.packages, ctx.host.uid, ctx.host.gid)
    const before = (await ctx.docker.inspectImage(entry.tag))?.id ?? null
    await ctx.docker.build({
      tag: entry.tag,
      context,
      dockerfile,
      args: {},
      platform: IMAGE_PLATFORM[entry.base_image] ?? null,
      labels: { [MANAGED_LABEL]: '1' },
      noCache: true,
    })
    await replaced(entry.tag, before)
  }

  // 3. Service images, by catalogue tag exactly: `postgres:17` takes patches,
  //    never a new major, which would need a data migration.
  const refs = new Set<string>()
  if (discovery.projects.some((project) => attachedKeys(project.manifest).length > 0)) {
    const { catalogue } = ctx.catalogue()
    for (const project of discovery.projects) {
      for (const key of attachedKeys(project.manifest)) {
        const image = catalogue.services[key]?.image
        if (image !== undefined) refs.add(image)
      }
    }
  }
  const services: UpdatedService[] = []
  for (const image of [...refs].sort()) {
    const before = (await ctx.docker.inspectImage(image))?.id ?? null
    await ctx.docker.pull(image)
    services.push({ image, changed: await replaced(image, before) })
  }

  // 3b. Stacks: each image as the owner's file names it (a moving tag moves, by
  //     the owner's choice), each `build:` service from scratch. A file Compose
  //     cannot read is reported and skipped, not fatal to everything after it.
  const stacks: UpdatedStack[] = []
  for (const project of discovery.projects) {
    for (const name of Object.keys(project.manifest.stacks ?? {}).sort()) {
      const stack = project.manifest.stacks?.[name]
      if (!stack) continue
      const target = stackTarget(project.dir, project.name, name, stack, false)
      const config = await ctx.docker.stackConfig(target, { interpolate: true })
      if (!config.ok) {
        stacks.push({ project: project.name, stack: name, images: [], skipped: config.message })
        continue
      }
      const images = [...serviceImages(config.model, target.project).values()]
      const refs = [...new Set(images.map((image) => image.ref))].sort()
      const before = new Map<string, string | null>()
      for (const ref of refs) before.set(ref, (await ctx.docker.inspectImage(ref))?.id ?? null)
      if (images.some((image) => !image.built)) await ctx.docker.stackPull(target, { refresh: true })
      if (images.some((image) => image.built)) await ctx.docker.stackBuild(target, { pull: true, noCache: true })
      const updated: UpdatedService[] = []
      for (const ref of refs) updated.push({ image: ref, changed: await replaced(ref, before.get(ref) ?? null) })
      stacks.push({ project: project.name, stack: name, images: updated, skipped: null })
    }
  }

  // 4. Clean-up. Docker refuses an image a container still uses, which is
  //    exactly the rule: it stays until a later `update` finds it free.
  const removed: string[] = []
  //    Newest first: an old derived image is a child of the old base, and
  //    Docker will not remove a parent while a child exists.
  for (const id of new Set([...superseded.reverse(), ...(await ctx.docker.danglingImages(`${MANAGED_LABEL}=1`))])) {
    // Untagged only: an old ID can keep a tag the owner gave it (a backup, a
    // `postgres:17.5` pulled by hand), and `rmi <id>` would delete that too.
    const info = await ctx.docker.inspectImage(id)
    if (info === null || info.tags.length > 0) continue
    if (await ctx.docker.removeImageId(id)) removed.push(id)
  }

  return {
    claude_code_version: version,
    bases,
    derived,
    services,
    removed,
    skipped_roots: unreadableRoots(discovery).map((root) => ({ name: root.name, path: root.path })),
    stale_agent_copies: staleAgentCopies(discovery.projects),
    stacks,
  }
}

/** Read-only: what each base image carries against the current release. */
export async function runUpdateCheck(ctx: Context): Promise<UpdateCheckOutput> {
  await requireDocker(ctx)
  let latest: string | null = null
  try {
    latest = await ctx.releases.latestClaudeCode()
  } catch {
    // A check that cannot reach the publisher still reports what is installed.
  }
  const images: CheckedImage[] = []
  for (const definition of baseImages()) {
    const info = await ctx.docker.inspectImage(`${definition.image}:latest`)
    images.push({
      image: definition.image,
      present: info !== null,
      claude_code_version: info?.labels[CLAUDE_CODE_LABEL] ?? null,
      built: info?.created || null,
    })
  }
  return { claude_code_latest: latest, images }
}

export function renderUpdate(output: UpdateOutput): string[] {
  const lines = [`Claude Code ${output.claude_code_version}`, '']
  for (const base of output.bases) {
    const note = base.status === 'updated' ? 'rebuilt' : base.status === 'not_built' ? 'not built here — skipped' : 'no Dockerfile — skipped'
    lines.push(`${base.status === 'updated' ? '✓' : '·'} ${base.image}:latest  ${note}`)
  }
  for (const entry of output.derived) lines.push(`✓ ${entry.tag}  rebuilt  (${entry.packages.join(', ')}; ${entry.projects.join(', ')})`)
  for (const service of output.services) lines.push(`✓ ${service.image}  ${service.changed ? 'updated' : 'already current'}`)
  for (const stack of output.stacks ?? []) {
    if (stack.skipped !== null) lines.push(`· stack ${stack.project}/${stack.stack}  skipped: ${stack.skipped}`)
    else for (const image of stack.images) lines.push(`✓ ${image.image}  ${image.changed ? 'updated' : 'already current'}  (stack ${stack.project}/${stack.stack})`)
  }
  if (output.removed.length > 0) lines.push(`  removed ${output.removed.length} superseded image(s)`)
  for (const root of output.skipped_roots) {
    lines.push(`  root \`${root.name}\` is not readable; its projects rebuild at their next \`up\``)
  }
  for (const copy of output.stale_agent_copies) {
    lines.push(`! ${copy.project}: a self-installed Claude Code at ${copy.path} can shadow the image's; delete it to use ${output.claude_code_version}`)
  }
  lines.push('', 'Running projects and stacks keep their current image until `down` and `up`.')
  return lines
}

export function renderUpdateCheck(output: UpdateCheckOutput): string[] {
  const lines = [`Claude Code current release: ${output.claude_code_latest ?? 'unknown (release server unreachable)'}`, '']
  for (const image of output.images) {
    if (!image.present) {
      lines.push(`· ${image.image}:latest  not built`)
      continue
    }
    const agent = image.claude_code_version ?? 'unknown'
    const behind = output.claude_code_latest !== null && agent !== output.claude_code_latest ? '  (update available)' : ''
    lines.push(`  ${image.image}:latest  claude-code=${agent}, built ${image.built ?? 'unknown'}${behind}`)
  }
  return lines
}
