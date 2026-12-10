/**
 * Base images on disk — the other half of the §4.3 archetype map.
 *
 * `model/archetype.ts` says WHICH image an archetype uses; this says whether
 * that image's Dockerfile exists on disk. "Declared but not written" stays a describable state rather
 * than an error: `build` and `doctor` report it, so a Dockerfile that has not
 * been added yet (or was deleted) is explained rather than crashing the CLI.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ARCHETYPES, ARCHETYPE_BASE_IMAGE, BASE_IMAGES } from './model/archetype.ts'
import type { Archetype, BaseImage } from './model/archetype.ts'

export type ImageDefinition = {
  readonly image: BaseImage
  /** Archetypes this image serves, sorted; §4.3 maps several onto one image. */
  readonly archetypes: readonly Archetype[]
  /** Path to its Dockerfile, or null when the file does not exist. */
  readonly dockerfile: string | null
  /** Build context: the image's own directory. */
  readonly context: string
  /** Shared dependency cache this image's toolchain needs, or null. */
  readonly cache: ImageCache | null
}

/**
 * A dependency cache mounted into every dev container built on one image.
 *
 * `volume` is a FIXED name, not a per-project one: every project on the image
 * shares one cache instead of each downloading its own copy. `mount` is an absolute path that does not
 * depend on the host user's home directory — HOST_UID may collide with a user
 * the base image already has, which would move `~`.
 */
export type ImageCache = {
  readonly volume: string
  readonly mount: string
}

/**
 * The dependency cache too expensive to keep per project: `uv`'s downloaded
 * wheels and interpreters (docs/development/phases/11-python-web-toolchain.md).
 * Under each project's bind mount that cost is paid again by every project, onto
 * the SSD, the scarce disk; a NAMED VOLUME shared by every container on the
 * image keeps rebuildable data on the internal disk, next to the image layers.
 *
 * Declared HERE because three things must agree: the Dockerfile's cache path,
 * the mount compose writes, and the volume `up` creates. The Dockerfile coupling
 * is asserted in `test/images.test.ts`. `library` shares the image and the cache.
 */
export const IMAGE_CACHE: Readonly<Partial<Record<BaseImage, ImageCache>>> = {
  'bardolier-web': { volume: 'bardolier-uv-cache', mount: '/cache/uv' },
}

/**
 * `$HOME` inside every dev container — and a per-project named volume, not a
 * directory in the container layer.
 *
 * `down` removes the container, so a home that lives in its writable layer takes
 * the shell history, the dotfiles, anything installed from a shell, and — since
 * Claude Code keeps its config at `$HOME/.claude` — the login itself. The next
 * `up` would start from nothing every time.
 *
 * Unlike IMAGE_CACHE this is PER PROJECT, and deliberately so. The cache holds
 * rebuildable bytes that are identical everywhere, which is why one copy serves
 * every project; a home holds the user's own state, and — more sharply — it
 * holds Claude Code's session transcripts, which are filed by working directory.
 * Every dev container works in `/work`, so a single shared home would file every
 * project's sessions under one key and `claude --continue` would resume
 * whichever project ran last. One home per project is what keeps that honest.
 *
 * The value is fixed rather than derived from the image's own user because
 * HOST_UID may collide with a user the base image already ships, which moves
 * `~` — and compose cannot mount a volume at a path it cannot predict. The
 * Dockerfile sets `ENV HOME` to this and must agree with it
 * (`test/images.test.ts`).
 */
export const CONTAINER_HOME = '/state/home'

export function imagesRoot(): string {
  return fileURLToPath(new URL('../images', import.meta.url))
}

/**
 * On every image bardolier builds, base and derived — and, by inheritance from
 * `FROM`, on any image built from a base, the owner's own included. So `update`
 * removes only untagged images carrying it: leftovers no tag points at.
 */
export const MANAGED_LABEL = 'bardolier.managed'
/** The Claude Code version a base image was built with, for `update --check`. */
export const CLAUDE_CODE_LABEL = 'bardolier.claude_code'

/** Every base image, in §4.3 order. */
export function baseImages(root = imagesRoot()): ImageDefinition[] {
  return BASE_IMAGES.map((image) => {
    const context = join(root, image)
    const dockerfile = join(context, 'Dockerfile')
    return {
      image,
      archetypes: ARCHETYPES.filter((archetype) => ARCHETYPE_BASE_IMAGE[archetype] === image),
      dockerfile: existsSync(dockerfile) ? dockerfile : null,
      context,
      cache: IMAGE_CACHE[image] ?? null,
    }
  })
}

/**
 * The pinned tool versions a base image's Dockerfile declares, as `ARG NAME=default`
 * lines — read, not copied, so `env.md` (`scaffold.ts`) cannot disagree with the
 * image. Only `*_VERSION` pins; user/arch args are noise, and
 * the Claude Code pin is not what a default build installs (the current release).
 */
export function imageToolchain(image: BaseImage, root = imagesRoot()): Record<string, string> {
  const file = join(root, image, 'Dockerfile')
  if (!existsSync(file)) return {}
  const found: Record<string, string> = {}
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const match = /^ARG\s+([A-Z_]+_VERSION)=(\S+)/.exec(line)
    if (match && match[1] !== 'CLAUDE_CODE_VERSION') found[match[1]!] = match[2]!
  }
  return found
}

/**
 * The OS packages of a base image's first `apt-get install` block (the working
 * kit), sorted — read, like `imageToolchain`, so `env.md` cannot drift from the
 * image. `ca-certificates` is plumbing, not something an agent would reach for.
 */
export function imagePackages(image: BaseImage, root = imagesRoot()): string[] {
  const file = join(root, image, 'Dockerfile')
  if (!existsSync(file)) return []
  const lines = readFileSync(file, 'utf8').split('\n')
  const start = lines.findIndex((line) => /^RUN apt-get update && apt-get install\b.*\\$/.test(line))
  if (start < 0) return []
  const found: string[] = []
  for (const line of lines.slice(start + 1)) {
    const match = /^\s+([a-z0-9][a-z0-9.+-]*)\s*\\$/.exec(line)
    if (!match) break
    if (match[1] !== 'ca-certificates') found.push(match[1]!)
  }
  return found.sort()
}
