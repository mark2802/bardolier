/**
 * `stack add | update | up | down | remove | list` payloads — `cli-spec.md` §6 (Stacks).
 * Bound to `cli/schema/stack-*.schema.json` by `test/contracts.test.ts`.
 */

import type { StackProtocol } from './project.ts'
import type { OfflineRoot } from './rootindex.ts'

export const STACK_STATES = ['running', 'stopped', 'partial'] as const
export type StackState = (typeof STACK_STATES)[number]

/** One reason `STACK_INVALID` refuses a file; `details.problems` carries all of them. */
export type StackProblem = {
  /** The service at fault, or null for a top-level key. */
  service: string | null
  problem: string
  fix: string
}

export type StackPortRow = {
  service: string
  container_port: number
  protocol: StackProtocol
  host_port: number
}

export type StackSummary = {
  name: string
  state: StackState
  /** Declared services neither running nor exited 0 — non-empty only when `partial`. */
  failed_services: string[]
  ports: StackPortRow[]
  /** The folder under `work/` relative paths resolve against, or null for the stack folder. */
  project_dir: string | null
  /** `<project>/stacks/<name>`. */
  dir: string
  /** On a network the dev container also joins (`stack link`). */
  linked: boolean
}

export type StackAddOutput = {
  project: string
  stack: string
  dir: string
  compose_project: string
  project_dir: string | null
  ports: StackPortRow[]
  /** Paths the stack resolves inside `work/`: the agent can write to them. */
  work_reads: string[]
  degraded_roots?: OfflineRoot[]
  /** Present, true, only under `--dry-run`: nothing was written and no port allocated. */
  dry_run?: true
  /** Under `--dry-run`: sha256 of the file's bytes, for the real run's `--expect`. */
  file_sha256?: string
}

export type StackUpdateOutput = {
  project: string
  stack: string
  /** False when the prompt was declined; nothing was written. */
  updated: boolean
  /** Unified diff of the stored file against the new one; empty when they match. */
  diff: string
  /** True when `--env-file` replaced `stack.env` (its content is never shown). */
  env_replaced: boolean
  ports: StackPortRow[]
  added_ports: StackPortRow[]
  released_ports: number[]
  work_reads: string[]
  /** Present, true, only under `--dry-run`: nothing was written and no port allocated. */
  dry_run?: true
  /** Under `--dry-run`: sha256 of the file's bytes, for the real run's `--expect`. */
  file_sha256?: string
}

export type StackUpOutput = {
  project: string
  stack: string
  state: StackState
  already_running: boolean
  ports: StackPortRow[]
  derived_path: string
}

export type StackDownOutput = {
  project: string
  stack: string
  already_stopped: boolean
}

export type StackRemoveOutput = {
  project: string
  stack: string
  released_ports: number[]
  /** Images Docker agreed to remove: built ones (`--rmi local`) are not listed, pulled ones are. */
  removed_images: string[]
  /** The stack folder left behind for its `volumes/`, or null when there was nothing to keep. */
  kept: string | null
}

export type StackLinkOutput = {
  project: string
  stack: string
  /** The state asked for, now recorded. */
  linked: boolean
  /** False when it already was. */
  changed: boolean
  /** `bardolier_<project>-<stack>_link`. */
  network: string
}

export type StackListOutput = {
  project: string
  stacks: StackSummary[]
}

/** `status.projects[].stacks[]` (§7). */
export type StatusStack = {
  name: string
  state: StackState
  failed_services: string[]
  ports: { service: string; container_port: number; host_port: number }[]
  linked: boolean
}
