/**
 * `bardolier status [<name>]` — the app's primary contract (`cli-spec.md` §7).
 *
 * READ-ONLY (§2). It reads manifests and asks Docker what is running; it never
 * writes, creates, or starts anything.
 *
 * Deliberate asymmetry with `list`: `status` does NOT raise SSD_NOT_MOUNTED.
 * With the SSD unplugged or Docker down it still succeeds, reporting
 * `ssd.mounted: false` / `docker.available: false` and empty arrays. That is
 * what makes it safe as the app's poll-on-open call (§8) — the menu can render
 * "SSD not mounted" instead of an error. Its only failure is PROJECT_NOT_FOUND
 * for a named project, exactly as §6 declares.
 */

import type { Context } from '../context.ts'
import { BardolierError } from '../errors.ts'
import { devContainerName, serviceContainerName } from '../naming.ts'
import { defaultRoot, discoverProjects, findProject, type DiscoveredProject } from '../projects.ts'
import { readRootIndex, reconcileReadableRoots } from '../rootindex.ts'
import { observeState, runningNames } from '../workspace.ts'
import { scanVolumes } from '../volumes.ts'
import { connectionHint } from '../catalogue.ts'
import { appUrl } from '../services.ts'
import { attachedExtraPorts } from '../extraports.ts'
import { homeDir, workDir } from '../layout.ts'
import { staleAgentCopy } from '../agent-settings.ts'
import { selectedImage } from '../deps.ts'
import type { Docker } from '../docker.ts'
import { statusStacks } from './stack.ts'
import type { Status, StatusProject, StatusService } from '../model/status.ts'
import type { ServiceCatalogue } from '../model/catalogue.ts'

/**
 * Whether a running dev container's image is no longer the one its tag names —
 * `update` rebuilt it underneath (phase 41). Best-effort: `status` must not fail,
 * so an unanswerable question is "no".
 */
async function updatePending(docker: Docker, project: DiscoveredProject): Promise<boolean> {
  try {
    const running = await docker.containerImageId(devContainerName(project.name))
    const current = (await docker.inspectImage(selectedImage(project.manifest)))?.id ?? null
    return running !== null && current !== null && running !== current
  } catch {
    return false
  }
}

function buildProject(
  project: DiscoveredProject,
  running: Set<string>,
  catalogue: ServiceCatalogue | null,
  pending: boolean,
): StatusProject {
  const { name, manifest } = project
  const attached = Object.entries(manifest.services ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))

  const services: StatusService[] = []
  for (const [key, attachment] of attached) {
    const definition = catalogue?.services[key]
    // A key the catalogue no longer defines can't be described honestly —
    // there is no display name, container port, or hint to report. It is left
    // out here and surfaced by `doctor`'s `manifests` check rather than
    // rendered with invented values.
    if (!definition) continue
    services.push({
      key,
      display: definition.display,
      state: running.has(serviceContainerName(name, key)) ? 'running' : 'stopped',
      host_port: attachment.host_port,
      container_port: definition.container_port,
      connection_hint: connectionHint(key, definition, attachment.host_port, name),
    })
  }

  // Shared with the lifecycle commands so `up`/`down` and `status` can never
  // disagree about what "running" means.
  const observed = observeState(manifest, running)

  return {
    name,
    dir: project.dir,
    archetype: manifest.archetype,
    state: observed.state,
    services,
    dev_container: observed.devRunning ? devContainerName(name) : null,
    app_port: manifest.app_port ?? null,
    app_url: appUrl(manifest),
    extra_ports: attachedExtraPorts(manifest),
    root: project.root,
    work_dir: workDir(project.dir),
    update_pending: pending,
    stale_agent_copy: staleAgentCopy(homeDir(project.dir)) !== null,
  }
}

export async function collectStatus(ctx: Context, projectName?: string | null): Promise<Status> {
  const discovery = discoverProjects(ctx.config)
  // RECONCILE (§5): `status` already walks every readable root, so
  // rewriting each one's index here costs nothing beyond the scan it was
  // doing anyway — and it is what catches drift bardolier did not cause (a
  // hand-edited project.yml, a project copied in by hand).
  reconcileReadableRoots(ctx, discovery)

  let selected = discovery.projects
  if (projectName) {
    const match = findProject(discovery, projectName)
    if (!match) {
      const broken = discovery.invalid.find((p) => p.name === projectName)
      if (broken) {
        throw new BardolierError('CONFIG_INVALID', `Project \`${projectName}\` has an unusable manifest: ${broken.reason}`)
      }
      throw new BardolierError(
        'PROJECT_NOT_FOUND',
        `No project named \`${projectName}\` in any configured root (${ctx.config.roots.map((r) => r.path).join(', ')}).`,
      )
    }
    selected = [match]
  }

  const dockerAvailable = await ctx.docker.available()
  const running = dockerAvailable ? runningNames(await ctx.docker.runningContainers()) : new Set<string>()

  // Only pay for the catalogue when something actually references it.
  const needsCatalogue = selected.some((p) => Object.keys(p.manifest.services ?? {}).length > 0)
  const catalogue = needsCatalogue ? ctx.catalogue().catalogue : null

  return {
    // `ssd.root` keeps reporting the default root's path so the field the app
    // already reads stays meaningful; `roots` is the complete view.
    ssd: { mounted: discovery.mounted, root: defaultRoot(ctx.config).path },
    roots: discovery.roots.map((root) => ({
      name: root.name,
      path: root.path,
      mounted: root.mounted,
      // Only meaningful for an unmounted root — a mounted one was just
      // reconciled above, so its index is current by definition.
      last_indexed: root.mounted ? null : (readRootIndex(ctx.loaded.path, root)?.scanned ?? null),
    })),
    docker: { available: dockerAvailable },
    projects: await Promise.all(
      selected.map(async (project) => ({
        ...buildProject(
          project,
          running,
          catalogue,
          running.has(devContainerName(project.name)) && (await updatePending(ctx.docker, project)),
        ),
        stacks: await statusStacks(ctx, project),
      })),
    ),
    orphaned_volumes: await orphanedVolumes(ctx, discovery.mounted, dockerAvailable),
  }
}

/**
 * The §7 orphan list, shared with `volumes orphaned` so the app's reclaim view
 * and its menu can never disagree.
 *
 * `status` must not fail (it is the app's poll-on-open call), and the scan has
 * real failure modes — an unmounted SSD, an unreadable manifest, a daemon that
 * went away mid-call. Any of those means "bardolier cannot tell what is orphaned",
 * which is reported as an empty list, exactly as it reports no projects when
 * the SSD is absent. `bardolier volumes orphaned` is where the reason is raised.
 */
async function orphanedVolumes(ctx: Context, mounted: boolean, dockerAvailable: boolean) {
  if (!mounted || !dockerAvailable) return []
  try {
    const scan = await scanVolumes(ctx)
    return [...scan.orphans]
  } catch {
    return []
  }
}

export function renderStatus(status: Status): string[] {
  const lines: string[] = []
  const multipleRoots = status.roots !== undefined && status.roots.length > 1
  if (multipleRoots) {
    lines.push('Roots:')
    for (const root of status.roots ?? []) lines.push(`  ${root.name}  ${root.mounted ? 'mounted' : 'NOT MOUNTED'}  ${root.path}`)
  } else {
    lines.push(`SSD:    ${status.ssd.mounted ? 'mounted' : 'NOT MOUNTED'}  ${status.ssd.root}`)
  }
  lines.push(`Docker: ${status.docker.available ? 'available' : 'UNAVAILABLE'}`)
  lines.push('')

  if (status.projects.length === 0) {
    lines.push(status.ssd.mounted ? 'No projects.' : 'No projects visible while every root is unmounted.')
    return lines
  }

  for (const project of status.projects) {
    const root = multipleRoots ? `  (${project.root})` : ''
    lines.push(`${project.name}  [${project.archetype}]  ${project.state}${root}`)
    lines.push(`  dev container: ${project.dev_container ?? '—'}`)
    if (project.app_url) lines.push(`  dev server:    ${project.app_url}`)
    for (const port of project.extra_ports ?? []) lines.push(`  ${port.name}:   ${port.url}`)
    if (project.update_pending) lines.push('  update pending: `down` then `up` to start on the refreshed image')
    if (project.stale_agent_copy) lines.push('  ! a self-installed Claude Code in home/.local/bin can shadow the image\'s')
    for (const stack of project.stacks ?? []) {
      const failed = stack.failed_services.length > 0 ? ` (failed: ${stack.failed_services.join(', ')})` : ''
      const ports = stack.ports.map((p) => `${p.service} :${p.host_port}`).join(', ')
      lines.push(`  stack ${stack.name}: ${stack.state}${failed}${ports ? `  ${ports}` : ''}`)
    }
    if (project.services.length === 0) {
      lines.push('  services: none')
    } else {
      lines.push('  services:')
      for (const service of project.services) {
        lines.push(
          `    ${service.display} (${service.key})  ${service.state}  host :${service.host_port} → :${service.container_port}  ${service.connection_hint}`,
        )
      }
    }
    lines.push('')
  }

  if (status.orphaned_volumes.length > 0) {
    lines.push('Orphaned volumes:')
    for (const volume of status.orphaned_volumes) {
      lines.push(`  ${volume.name}  ${volume.size_human}  (was ${volume.last_project ?? 'unknown'})`)
    }
  }

  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}
