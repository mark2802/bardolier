/**
 * `bardolier shell <name> [--print]` — `cli-spec.md` §6 (Shell).
 *
 * This command spawns NOTHING. It resolves the dev container and returns the
 * `docker exec` invocation for someone else to run: the app opens the user's
 * configured terminal (app-spec.md §7), and `--print` puts the same command on
 * a human's screen to paste.
 *
 * That division is deliberate. A CLI that opened Terminal.app would be a second
 * place where "how do we start a shell" lives, and the app would have to parse
 * or duplicate it. Here the CLI stays the API and the app stays a thin client.
 *
 * A stopped project is PROJECT_STOPPED, not an auto-start: `up` is the command
 * that starts things, and silently starting a project from a shell request
 * would hide a failing start behind a shell that never opens.
 */

import type { Context } from '../context.ts'
import { BardolierError } from '../errors.ts'
import { CONTAINER_WORK, agentWorkdir } from '../layout.ts'
import { devContainerName } from '../naming.ts'
import type { ShellOutput } from '../model/shell.ts'
import { requireProject, runningNames } from '../workspace.ts'

/** zsh (oh-my-zsh) when the image has it, bash for a project not yet rebuilt. */
export const SHELL_ARGV = ['sh', '-c', 'command -v zsh >/dev/null && exec zsh || exec bash']

/**
 * The exec argv `shell` returns and `up` prints, built once so they cannot drift.
 * `-it` because this argv is handed to a terminal, where a shell without a TTY is
 * useless; the app runs it verbatim — no shell, no quoting. `-u root` is
 * `docker exec` overriding the image's USER for this one exec (ephemeral), and
 * `-e HOME=/root` stops root's zsh writing root-owned dotfiles into the dev
 * user's `$HOME` (`/state/home`, which `docker exec -u root` would otherwise keep).
 * A root shell prints a warning first, inside the shell itself, so it reaches the
 * app's terminal and a pasted `--print` alike: an agent run there loses its login
 * and memory with `/root`, and an `apt-get install` is gone at the next `down`.
 */
export function shellExec(container: string, workdir: string, rootProject?: string): string[] {
  return [
    'docker',
    'exec',
    ...(rootProject === undefined ? [] : ['-u', 'root', '-e', 'HOME=/root']),
    ...(workdir === CONTAINER_WORK ? [] : ['-w', workdir]),
    '-it',
    container,
    ...(rootProject === undefined ? SHELL_ARGV : ['sh', '-c', `${rootWarning(rootProject)}; ${SHELL_ARGV[2]}`]),
  ]
}

/** The `echo` a root shell starts with. No `'`, so `--print`'s single quotes need no escaping. */
export function rootWarning(project: string): string {
  return `echo "bardolier: root shell. /root and anything installed here are lost at the next down; run the agent as the dev user, and add OS packages with: bardolier deps add ${project} <package>" >&2`
}

export async function runShell(
  ctx: Context,
  name: string | undefined,
  options: { root?: boolean } = {},
): Promise<ShellOutput> {
  const project = requireProject(ctx, name)
  const container = devContainerName(project.name)

  if (!(await ctx.docker.available())) {
    throw new BardolierError(
      'DOCKER_UNAVAILABLE',
      `Cannot resolve a shell for \`${project.name}\`: the Docker daemon is not reachable.`,
    )
  }

  const running = runningNames(await ctx.docker.runningContainers())
  if (!running.has(container)) {
    throw new BardolierError(
      'PROJECT_STOPPED',
      `\`${project.name}\` is not running, so there is no container to open a shell in. Run \`bardolier up ${project.name}\` first.`,
      { project: project.name, container },
    )
  }

  // The recorded `work_folder` is where the agent should start: Claude Code reads
  // CLAUDE.md from its starting directory upward, never downward (§10).
  const workdir = agentWorkdir(project.manifest, project.dir)

  return {
    project: project.name,
    container,
    exec: shellExec(container, workdir, options.root ? project.name : undefined),
    workdir,
  }
}

/** POSIX-quote an argv word for display, so `--print` output can be pasted. */
export function quoted(word: string): string {
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`
}

/** Default human rendering: what it resolved, and how to use it. */
export function renderShell(output: ShellOutput): string[] {
  return [
    `${output.project} is running in ${output.container}.`,
    `  ${output.exec.map(quoted).join(' ')}`,
    '',
    `The shell lands in ${output.workdir} — the project directory, bind-mounted from the SSD.`,
    'bardolier does not open terminals; run the command above, or let the menu-bar app do it.',
  ]
}

/** `--print`: the command alone, quoted so it can be pasted or `eval`'d (not bare `$(…)`: quotes survive word-splitting). */
export function renderShellPrint(output: ShellOutput): string[] {
  return [output.exec.map(quoted).join(' ')]
}
