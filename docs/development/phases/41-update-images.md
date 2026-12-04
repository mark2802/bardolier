# Phase 41 — `bardolier update`: refresh Claude Code and OS packages

**Goal:** one explicit, global command that brings every image bardolier runs up to date —
Claude Code, the base images' OS packages, each project's `extra_packages`, and service
images within their catalogue tag. Today none of it moves: `build` passes the literal
`CLAUDE_CODE_VERSION=latest`, so Docker's cache reuses the old install step; `FROM` tags are
never re-pulled and `apt-get` layers never re-run.

**Rule this phase sets (spec §6 Images):** toolchains (Swift, Gradle, Android SDK, uv, Node, …)
stay fixed `ARG` pins and move only by a code change. Claude Code and OS packages float, and
move only when the owner runs `update`. A running container is never touched; each project
switches at its next `up` after a `down`. Starting a project never checks for updates or reaches
the network on bardolier's behalf.

**Deliverables:**
- `Context`: a `releases` member. `latestClaudeCode()` fetches the publisher's `latest` and returns
  `X.Y.Z`. Stubbed in `test/helpers.ts`. `build` and `update` pass the resolved version, so the
  cache misses exactly when a release is new. The Dockerfile's `latest` branch and checksum stay.
- `bardolier build`: resolves `latest` through `ctx.releases` (the output's `claude_code_version` is now always
  `X.Y.Z`) and labels what it builds `bardolier.managed=1`. No other behaviour change.
- `bardolier update [--json]` (`cli/src/commands/update.ts`), in order:
  1. Rebuild every base image that exists locally with `--pull --no-cache` and the resolved Claude
     Code version. One never built here is reported `not_built` (the android one builds under emulation).
  2. Rebuild the derived image for every distinct `(base_image, extra_packages)` set found on a
     **readable** root. Unreadable roots are skipped and named in `skipped_roots`; their projects
     rebuild at their next `up` as today. The root index is not consulted (it answers three
     questions only, `rootindex.ts`).
  3. `docker pull` each catalogue service image attached by a project on a readable root, by its
     catalogue tag exactly (`postgres:17`, never a newer major).
  4. Remove superseded images: the previous ID of everything rebuilt or pulled (newest first, since
     Docker keeps a parent while a child exists) and dangling ones labelled `bardolier.managed=1`,
     each only if no container uses it. One in use stays until a later `update`.

  A failure in one step stops the command, but nothing already rebuilt is rolled back: every
  step is safe to re-run. Output: `{ claude_code_version, bases[], derived[], services[],
  removed[], skipped_roots[] }`. New `cli/schema/update.schema.json`.
- `bardolier update --check [--json]`: read-only. Gives installed vs latest Claude Code per base
  image (from the image label `build` sets) plus each base image's build time. OS-package
  staleness is not checkable cheaply, so it shows the build time only.
- `status` §7, additive: `update_pending: boolean` on a running project whose container's image
  ID differs from the current ID of the tag it would start from.
- Dockerfiles (all three): `ENV DISABLE_AUTOUPDATER=1`, so the running version is the one the
  image recorded. Rewrite the Claude Code comment block to the rule above.
- Existing self-installed copies: the auto-updater has already put a native Claude Code in
  `~/.local/bin/claude` in some projects (seen at 2.1.332 in two), which survives rebuilds and can
  shadow the image's copy. `up` and `update` check `<project>/home/.local/bin/claude` on the host
  and warn, naming the path to delete. They never delete it, because it sits in the project's `$HOME`.
  `status` adds `stale_agent_copy: boolean` per project (additive).
- `cli-spec.md`: §6 Images (`update`, `--check`, the rule), §7 `update_pending`. `build.ts`'s and
  `images.ts`'s headers lose "build never talks to the publisher".
- App (`app-spec.md` §12, §15): Preferences gets an **Updates** row showing `update --check`'s
  versions and build time, with an **Update** button that runs `bardolier update` and then lists
  `update_pending` projects ("restart to apply"). The project menu marks those projects. New or
  changed Swift sources are listed as MANUAL for a human to build.

**Non-goals:** no per-project agent versions; no check or rebuild at `up`; no scheduled or
automatic updates; no major-version service upgrades (they need data migrations); no change to
any toolchain pin; no restart of running projects.

**Done-check:** `npm run test:quiet`. Unit tests cover: version resolution and the stub;
`update` step order and argv (`--pull --no-cache`, one derived build per distinct set, a skipped
unreadable root); pruning never removes an in-use image or one without the label; `update_pending`
on/off. `test/images-done-check.sh` §8 (needs Docker; skipped under `IMAGES_QUICK`): with a project
running, `update` validates, the project shows `update_pending` and was not restarted, a fresh
container's `claude --version` matches `update --check`, and after `down` + `up` it is no longer
pending. `test/agent-done-check.sh`: every Dockerfile sets `DISABLE_AUTOUPDATER=1`, and a built
image has it in the environment.
