/**
 * `bardolier update [--check]` output — `cli-spec.md` §6 (Images), phase 41.
 */

import type { BaseImage } from './archetype.ts'

/** `not_built`: no local image to refresh (run `build`); `unavailable`: no Dockerfile. */
export const UPDATED_BASE_STATUSES = ['updated', 'not_built', 'unavailable'] as const
export type UpdatedBaseStatus = (typeof UPDATED_BASE_STATUSES)[number]

export type UpdatedBase = {
  image: BaseImage
  status: UpdatedBaseStatus
}

export type UpdatedDerived = {
  /** `bardolier-deps-<base>:<hash>`. */
  tag: string
  base_image: BaseImage
  packages: string[]
  /** Projects on readable roots that start from this image, sorted. */
  projects: string[]
}

export type UpdatedService = {
  /** The catalogue's image reference, e.g. `postgres:17`. */
  image: string
  /** Whether the pull brought a different image than the one already here. */
  changed: boolean
}

export type SkippedRoot = {
  name: string
  path: string
}

export type StaleAgentCopy = {
  project: string
  /** Host path of the self-installed binary, for the owner to delete. */
  path: string
}

export type UpdateOutput = {
  /** The Claude Code release every refreshed base image now carries. */
  claude_code_version: string
  bases: UpdatedBase[]
  derived: UpdatedDerived[]
  services: UpdatedService[]
  /** Image IDs removed because a rebuild or pull superseded them. */
  removed: string[]
  /** Configured roots that could not be read; their projects rebuild at their next `up`. */
  skipped_roots: SkippedRoot[]
  stale_agent_copies: StaleAgentCopy[]
}

export type CheckedImage = {
  image: BaseImage
  /** Whether the image exists locally. */
  present: boolean
  /** The Claude Code version it was built with, or null (absent, or built before phase 41). */
  claude_code_version: string | null
  /** ISO 8601 build time, or null when absent. */
  built: string | null
}

export type UpdateCheckOutput = {
  /** The publisher's current release, or null when it could not be reached. */
  claude_code_latest: string | null
  images: CheckedImage[]
}
