# Phase 47 — Image refresh: trixie, Node 26, Corepack

**Goal:** `bardolier-web` moves from `node:22-bookworm-slim` to `node:26-trixie-slim`. Bookworm left
regular security support on 2026-07-12, and Node 26 is the current LTS. The image also gains
Corepack, which Node 26 no longer includes, and two conveniences a project in use needs. A small project
gets all of this without noticing: there is no new flag, manifest field or command. Existing
projects keep working after `bardolier update`. The phase checks each one and names any that need
a step from the owner.

**Image** (`cli/images/bardolier-web/Dockerfile`):
- `ARG NODE_VERSION=26` and `FROM node:${NODE_VERSION}-trixie-slim`. The pin is by major, as today,
  so patch releases arrive only with `bardolier update`'s `--pull`.
- `ARG COREPACK_VERSION=0.37.0`, installed and `corepack enable`d in the npm-global prefix. A
  project's `packageManager` field then selects `pnpm` or `yarn`. `COREPACK_ENABLE_DOWNLOAD_PROMPT=0`
  so a download prompt never stalls an unattended agent. Downloads land in `$HOME` and survive `down`.
- The PGDG apt repository (`trixie-pgdg`) is added. Its key is fetched at build time and checked
  against the fingerprint postgresql.org publishes, and `signed-by` limits the key to that source.
  No Postgres package is installed: the catalogue runs `postgres:17`, and trixie's own client is 17.
  A project that needs a newer major runs `deps add <p> postgresql-client-18`. Side effect: a plain
  `postgresql-client` now resolves to PGDG's newest major. A newer `psql` or `pg_dump` works
  against older servers.
- `$HOME/.local/bin` is appended to the **end** of `PATH`. Binaries a project installs into its
  persistent home then resolve from every shell, `docker exec … sh` included. The image's `claude`
  still takes precedence over a stale copy in home (`stale_agent_copies`, §6 `update`).
- `PLAYWRIGHT_VERSION=1.65.1`, the version a project in use pins. Checked on 2026-12-09: its 110 install-deps
  packages, plus `xvfb` and `xauth`, resolve on trixie arm64 under their t64 names. Other projects on
  1.64.1 move their `@playwright/test` to match, or `playwright install` their own build.
- **Not added:** tmux, age, per-project Node or Playwright versions, extra apt repositories in
  `deps add`, joining an outside network. Each would add something every project carries.
  `deps add` covers tmux.

**Specs:** `cli-spec.md` §4.3: Node 26 on trixie, Corepack, the PGDG source, `PATH`. `env.md` reads
`NODE_VERSION` and `COREPACK_VERSION` from the Dockerfile (`imageToolchain`). Its prose gains one
line each for Corepack and `~/.local/bin`.

**Existing projects: review before rollout.** All 11 projects are `web`. Each switches at its next
`up` after `bardolier update`. What can break:
- **Node 22 → 26:**
  - Native addons in a `work/` `node_modules` were built for Node 22 and fail to load. Fix:
    `npm rebuild` or a reinstall in that project.
  - An `engines` field or `.nvmrc` of 22 warns, or fails under `engine-strict`.
  - Pure-JS projects are unaffected.
- **Bookworm → trixie:** a project's derived image is rebuilt from its `extra_packages` on trixie,
  so a package renamed there fails at the next `up`. Today's sets:
  - 16fit: `postgresql-client` (17 → 18 via PGDG)
  - cookiegate: `chromium python3 python3-pip`
  - every other project: none
- **Phaseshift** is Python via uv, with no Node and no extra packages. uv's interpreters live in
  the shared cache and don't depend on the OS, so only the shell and git versions move under it.

The phase hands the owner a table with these columns: project, Node used, native addons,
`@playwright/test` pin, extra packages, last `up`, verdict (`works` or `needs <step>`). The owner decides which playgrounds to
delete before rollout. **The phase deletes nothing.**

**Rollback:** `update` removes the superseded bookworm image. Rolling back means reverting this
commit and running `bardolier update`. `work/`, `data/` and `home/` are untouched either way.

**Done-check** (`test/images-done-check.sh`, web leg). In a container from the new image:
- `/etc/os-release` is trixie, `node --version` is v26.x, and `corepack --version` is the pin.
- `pnpm --version` resolves from a fixture's `packageManager` field.
- `postgresql-client-18` has a pgdg candidate, and `psql` is absent from the base.
- A script placed in `$HOME/.local/bin` runs from `docker exec … sh -c`.
- With a stub at `$HOME/.local/bin/claude`, `command -v claude` is still `/usr/local/bin/claude`.
- Chromium 1.65.1's build launches headless and under `xvfb-run`.
- The uv checks pass unchanged.

Beyond the container:
- The derived images for `postgresql-client-18`, and for 16fit's and cookiegate's package sets,
  build on the new base. `pg_dump --version` reports 18.
- A web project's `env.md` lists Node 26 and Corepack.
- Phaseshift comes up on the new image, and one of its `uv run --script` tools runs.
