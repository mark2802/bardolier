# CLI Spec — `bardolier` (Container Project Manager engine)

Status: draft for implementation. This is the **engine**. The menu-bar app is a
thin client over this CLI. **The CLI is the API; the app is a thin client.** All
orchestration lives here; the app only calls commands and renders their JSON.

Companion docs: `app-spec.md` (the client), `CLAUDE.md` (how to work here, the
environment boundary, the code map), `../INTENT.md` (the owner's invariants —
this spec must not contradict them).

---

## 1. Responsibilities

The CLI owns all truth and all side effects:

- Create / list / start / stop / delete projects on the external SSD.
- Maintain each project's manifest and generate its `docker-compose.yml`.
- Attach / detach backing services from an editable catalogue.
- Allocate, persist, and release **stable, unique host ports** per service.
- Open a shell into a running project's dev container.
- Stop everything and safely eject the SSD, refusing when the volume is held.
- Surface orphaned volumes and reclaim them on request.

The app holds no orchestration logic. If the app needs something, a CLI command
grows to provide it.

## 2. Global conventions

- **Every command supports `--json`** and prints a single JSON value on stdout.
  Without `--json`, output is human-readable and MUST NOT be parsed by the app.
- **Exit codes:** `0` success; non-zero on failure. On failure with `--json`,
  stdout is `{ "error": { "code": "<STABLE_CODE>", "message": "<human>" } }`.
- **Stable error codes** (not exhaustive): `SSD_NOT_MOUNTED`,
  `PROJECT_EXISTS`, `PROJECT_NOT_FOUND`, `PROJECT_AMBIGUOUS`, `PROJECT_RUNNING`,
  `PROJECT_STOPPED`, `PROJECT_HAS_DATA`, `SERVICE_UNKNOWN`, `SERVICE_ATTACHED`,
  `SERVICE_NOT_ATTACHED`,
  `EXTRA_PORT_ATTACHED`, `EXTRA_PORT_NOT_ATTACHED`,
  `PACKAGE_ATTACHED`, `PACKAGE_NOT_ATTACHED`,
  `PORT_UNAVAILABLE`, `VOLUME_IN_USE`, `EJECT_BLOCKED`, `EJECT_NOT_APPLICABLE`,
  `ROOT_UNREADABLE`, `INSUFFICIENT_SPACE`, `DOCKER_UNAVAILABLE`,
  `STACK_EXISTS`, `STACK_NOT_FOUND`, `STACK_INVALID`, `STACK_RUNNING`,
  `STACK_PARTIAL`, `STACK_CHANGED`, `NETWORK_CLASH`, `NETWORK_MISMATCH`; `PROJECT_HAS_STACKS` is reserved, no longer raised (phase 44).
- **No partial mutation of a running project:** service add/remove, port
  add/remove and deps add/remove require the project stopped and fail
  `PROJECT_RUNNING` otherwise.
- **Idempotency:** `up` on a running project is a no-op success; `down` on a
  stopped project is a no-op success.
- **Read-only commands never mutate.** `status`, `list`, `volumes orphaned`.
- The CLI reads `roots` from config (see §8); `$BARDOLIER_ROOT` overrides the
  whole list with a single root.

## 3. On-disk layout

Projects live in more than one **root** at once — typically an
internal-disk root and an external SSD root; the CLI treats every configured
root the same way. Each root:

```
<root>/                            # e.g. /Volumes/ssd/claude-projects
  <project>/
    project.yml                    # manifest (source of truth per project)
    docker-compose.yml             # GENERATED from project.yml — never hand-edit
    .bardolier/                    # handoff.md (§12)
    work/    → /work               repositories, cloned or inited by the user
    data/    → /data:ro            service data, one directory per attached service
    local/   → /local              neither repository nor service data
    home/    → /state/home         the dev container's $HOME
    stacks/<name>/                 # hosted compose (§6 Stacks); never mounted in the dev container
      compose.yml                  # the owner's file, verbatim, never edited
      stack.env                    # from --env-file, else empty: the only interpolation source
      derived.yml                  # rendered at every `stack up`, never read back (§9)
      volumes/                     # every stack volume, bound: <volume>/ and _paths/<service>/<path>
    work/<project>/                # seeded: CLAUDE.md, docs/{env,product,spec,dev-principles,architecture,design}.md (§10)
```

- **A project directory is not a repository.** bardolier's files sit
  above the four folders and inside no working tree: nothing to gitignore, and
  `git clean -xdf` in a repo under `work/` cannot reach `data/`. The seeds under
  `work/<project>/` are the one exception, and bardolier writes them only at
  creation (`new`, `clone`, `adopt`) or when the owner runs `env --write` (§6).
- The four are created by `new` and re-ensured by every `up`. Docker would
  otherwise create a missing bind source itself, as root, leaving `home/`
  unwritable by the container's own uid.
- `data/.metadata_never_index` keeps Spotlight off a multi-GB database, and so
  `mds` off the volume — one less holder for `eject` to filter (§6).
- **Service data is a bind mount, not a named volume.** A named volume lives in
  `Docker.raw` on the internal disk however external the root is: the disk with
  the least room holding the data that grows fastest. Bind-mounted from an APFS
  external SSD (`noowners`), Postgres 17 and Mongo 7 initialise clean; steady
  state is 0.69x native writes and 0.88x reads, bulk load 0.34x — the one
  visible penalty.
- `roots` is an ordered array of `{ name, path }` (§8); `roots[0]` is the default
  `new` targets. A project name is unique across **every** root, not within one:
  two roots each holding an `api` would collide on the container name and the
  home volume, both global to Docker.
- Docker's image/layer store stays on the internal disk, as do the shared
  toolchain caches (§4.3) — rebuildable bytes every project shares. Project data
  lives under a root, inside the project directory that owns it.

## 4. Data model

### 4.1 Service catalogue — `services.yml`

Single editable file (location in config; default `<default root>/services.yml`
— the default root only, never per-root — falling back to
a bundled default). Adding a service type = adding an entry, no code change.
There is no `volume` key: a service's data directory is its catalogue KEY, under
the project's own `data/` (§3).

```yaml
services:
  postgres:
    display: "PostgreSQL"
    image: "postgres:17"
    container_port: 5432        # fixed port inside the container/network
    host_port_base: 5432        # start of this service's host-port band
    mount: "/var/lib/postgresql/data"   # where <project>/data/postgres binds
    env:
      POSTGRES_PASSWORD: "dev"
      POSTGRES_DB: "{project}"
  redis:
    display: "Redis"
    image: "redis:7"
    container_port: 6379
    host_port_base: 6379
    mount: "/data"
  mongo:
    display: "MongoDB"
    image: "mongo:7"
    container_port: 27017
    host_port_base: 27017
    mount: "/data/db"
```

### 4.2 Project manifest — `project.yml`

Source of truth for one project. The compose file is derived from this.

```yaml
name: myapp
archetype: web            # web | ios | android | library
base_image: bardolier-web    # resolved from archetype
work_folder: myapp        # where the agent starts and the seeds live (§10);
                          # one folder name under work/; absent = /work
extra_packages:            # OS packages beyond base_image; absent/empty = none
  - libnss3
services:
  postgres:
    host_port: 5433       # ASSIGNED at add-time, STABLE for life, persisted here
  redis:
    host_port: 6379
app_port: 3000            # dev-server host port (§9); absent when the
                          # archetype serves nothing, or predates the field
extra_ports:              # named ports beyond app_port (§5.1); absent/empty = none
  notebook:
    container_port: 8888
    host_port: 8888
stacks:                   # hosted compose (§6 Stacks); absent/empty = none
  prod:                   # ^[a-z0-9]+$
    project_dir: myapp    # folder under work/ relative paths resolve against;
                          # absent = the stack folder
    ports:                # sorted; one per published port, stable for life (§5)
      - { service: api, container_port: 8080, protocol: tcp, host_port: 8080 }
    linked: true          # shares a network with the dev container; absent = separate
networks:                 # outside networks the dev container joins (§6 Networks);
  shared-data:            # sorted; the network's exact name; absent/empty = none
    internal: true        # absent = false
    subnet: 10.250.1.0/24 # absent = Docker picks one
    aliases: [dev-worker] # extra DNS names for the dev container; absent = none
created: 2026-08-19T10:00:00Z
```

### 4.3 Archetype → base image map

| Archetype | Base image   | In-container build?          | Host build step        |
|-----------|--------------|------------------------------|------------------------|
| web       | `bardolier-web` | full (Node/Next + Python via `uv`, Playwright, services) | none |
| ios       | `bardolier-ios` | edit + swiftlint + logic test| Xcode (build/sim/sign) |
| android   | `bardolier-and` | Gradle build + unit test     | emulator (host)        |
| library   | `bardolier-web` | full                         | none                   |

That boundary is built into the images: the ios base ships no `xcodebuild`,
`xcrun` or simulator, the android base no `adb`, so a host-only step cannot be
attempted in a container by mistake.

Every base image also carries **Claude Code** — the agent the whole tool exists
to host, installed as a standalone binary on a system path rather than under
`$HOME`, which is a mounted directory (§3, §9) — and the working kit (git,
ripgrep, jq, curl, make — `env.md` lists the full package set, read from the Dockerfile) and **zsh with oh-my-zsh** (the interactive shell: pinned commit under
`/usr/local/share`, global `/etc/zsh/zshrc`, history in `$HOME`). Versions: §6, Images.

`bardolier-web` is **Node 26 on Debian trixie** (`node:<NODE_VERSION>-trixie-slim`, pinned by
major). It adds **Corepack** (pinned `COREPACK_VERSION`, enabled in the npm-global prefix), so a
`packageManager` field selects pnpm or yarn, downloaded into `$HOME` without a prompt. It adds the
**PGDG apt source** with a fingerprint-checked key scoped by `signed-by`, and installs nothing from
it: `deps add <p> postgresql-client-18` reaches a newer client than trixie's 17, and a plain
`postgresql-client` resolves to PGDG's newest major. `$HOME/.local/bin`
is appended to the **end** of `PATH`, so a tool installed there runs from any shell and never
shadows the image's `claude`.

`bardolier-web` also carries **Playwright with headless Chromium** (pinned `PLAYWRIGHT_VERSION`,
browsers in `/opt/ms-playwright`, system libraries included — there is no sudo to add them
later). A project's `@playwright/test` should pin the same version; the dev user owns the
browsers directory, so a mismatch can `playwright install` its own revision. Chromium only,
headless or headed under `xvfb-run`.

**`bardolier-and` is built and run as `linux/amd64`.** Google publishes the Linux
Android SDK build tools (aapt2 above all) for x86_64 only, so on Apple Silicon
that one image runs emulated. The pin lives in `cli/src/images.ts` and is read by
both `build` and compose generation (§9), which must agree.

**Shared toolchain caches.** `bardolier-and` sets `GRADLE_USER_HOME=/cache/gradle`,
a named volume (`bardolier-gradle-cache`); `bardolier-web` sets
`UV_CACHE_DIR=/cache/uv`, volume `bardolier-uv-cache`, for the Python toolchain it
gained so an API and its React frontend run in one dev container. `library`
shares the web image and its cache. Hundreds of megabytes of identical,
re-downloadable dependencies belong once, on the internal disk beside the image
layers — not per project on the SSD. Declared as `IMAGE_CACHE` in
`cli/src/images.ts` and read by compose generation (§9), `up` (which creates the
volume) and the volume scan (§6), which treats a cache as claimed while any
manifest names its base image.

## 5. Port allocation (first-class)

Requirements, in priority order:
1. **Unique** across all projects and services in **every** root — a
   project's root is otherwise invisible to whoever reads a connection string.
2. **Stable** — assigned once at service-add, persisted in `project.yml`, never
   reassigned on restart. Released only on service-remove or project-delete.
3. **Host-exposed** — every service publishes its `host_port`, so GUI debuggers
   (TablePlus, Postico, RedisInsight) can connect.
4. **Readable bands** — allocated within the service's `host_port_base`
   (postgres 5432→5433→5434…, redis 6379→6380…).

At service-add:
1. Read the service's base port from the catalogue.
2. Scan every project's `project.yml` in **every** configured root for assigned
   ports — the manifests are the only registry, so there is nothing to desync.
   A root that cannot be read folds in its **root index** instead (§8) — the
   last set of ports it held, kept fresh by write-through at every manifest
   write and by a full rescan whenever `status`/`doctor`/`eject` already walks
   it. A root that has never been indexed contributes nothing here:
   the cost of being wrong is a loud `PORT_UNAVAILABLE` at the next `up`, never
   data loss, so allocation proceeds rather than refusing outright.
3. From `host_port_base` upward, take the first port both unassigned in any
   manifest (or index) and unbound on the host (probe the socket).
4. Persist it in this project's manifest.

**Name uniqueness is not this forgiving.** Two roots sharing a project name
share a container name and a home volume — destructive, not merely
mislabelled — so `new`/`clone` refuse `ROOT_UNREADABLE` when an unreadable
root has no index to check the name against, even though a port allocation in
the same call would proceed. A root indexed at least once, then unplugged,
checks the name against that index instead and answers `PROJECT_EXISTS` same
as a readable root would.

Adding a root re-allocates nothing: uniqueness is enforced going forward, and a
collision between two previously separate roots is a `doctor` finding, not a
silent repair.

At `up`, every recorded `host_port` is re-validated as bindable. One squatted
while the project was down fails `PORT_UNAVAILABLE` naming it — never a silent
remap, which would break the user's saved connection strings.

**Stack ports** follow the same rules, the band being the number the owner's
file publishes: each `(service, container_port, protocol)` is allocated from it
upward at `stack add`. `stack update` keeps every key still present, allocates
new ones and releases dropped ones; `stack up` re-validates them like `up`.
They are spoken for in every allocation and in the root index.

The dev app reaches services over the Docker network by name (`postgres:5432`),
as in prod. The host port is a debugging tap; `env.md` (§10) states this so the
agent never wires the app to `localhost`, along with the exceptions: the dev server
and extra ports (§5.1, §9), and stacks (§6), reached by name when linked and through
`host.docker.internal` when not.

### 5.1 Extra ports (named, archetype-independent)

A **named** port published from the dev container, independent of archetype —
`extra_ports` in `project.yml`. Unlike `app_port` (§9) it is not fixed by the
archetype; unlike a service it has no catalogue entry, image or data directory.
Two needs, one mechanism: a mobile client or a second UI app that must reach the
project's own process directly, and a browser-reachable dev tool (a notebook
server, a debugger UI) on `library`/`ios`/`android`, which otherwise publish
nothing at all.

- `bardolier port add <project> <name> --container-port <n>` — the caller states
  the container side and the allocator searches upward from that number, there
  being no catalogue band to start from. Persisted as
  `extra_ports.<name>.{container_port,host_port}`; assigned once and stable for
  life, like any port in §5. `port remove` releases it, `port list` reports what
  is declared (§6). Both require the project stopped.
- Compose publishes them from the dev container after `app_port`, sorted by name
  (§9's determinism rule). `status` and `up` report `extra_ports`, each with a
  ready-to-open `url` (`http://localhost:<host_port>`) — the same reason a
  service carries `connection_hint`: the app renders the string, it never
  composes one.

## 6. Command surface

All commands accept `--json`. `<name>` is a project; `<svc>` a catalogue key.

### Projects
- `bardolier new <name> --archetype <a> [--services a,b] [--root <name>]`
  Creates dir, manifest, compose, the four folders of §3, and
  the seven seeds of §10 under `work/<name>/` (recorded as `work_folder`), under the named root
  (default: the first configured root — §8).
  Assigns ports for any initial services. An unreadable root beyond the
  target degrades rather than blocking this (§5): the response
  carries `degraded_roots` naming which one and how stale its index is.
  Errors: `ROOT_UNREADABLE` (the target root itself, or another root that has
  never been indexed and so cannot be checked for the name), `PROJECT_EXISTS`
  (in any root, live or indexed), `PROJECT_AMBIGUOUS`, `INVALID_ARGUMENT`
  (unknown `--root`, naming the configured roots).
- `bardolier adopt <source-path> <name> --archetype <a> [--services a,b] [--root <name>] [--move] [--dry-run]`
  Bringing an existing, non-bardolier project on (`migration-guide.md` steps
  3-4): creates the project exactly as `new` does, and copies `<source-path>`
  into `work/<name>/` as part of the same staged write, writing each §10 seed
  only where the source has no file of that name (`seeds_skipped` lists them) —
  nothing about the source is otherwise read or touched. `--move` deletes the
  source once the copy is confirmed landed; the default leaves it in place.
  `--dry-run` runs every check (name free, root readable, archetype and
  services valid, source readable, space available) and reports the plan
  without writing anything — but **never a port**: a port is chosen at write
  time from whatever is free right then (§5), and one reported here could be
  stale by the time this runs for real, which is exactly the guessed,
  hand-composed port the migration guide warns against trusting. Read the real
  ports from `bardolier status <name> --json` after running for real. Errors:
  `ROOT_UNREADABLE`, `PROJECT_EXISTS` (in any root), `PROJECT_AMBIGUOUS`,
  `SERVICE_UNKNOWN`, `PORT_UNAVAILABLE`, `INSUFFICIENT_SPACE`,
  `INVALID_ARGUMENT` (unknown archetype/root, or `<source-path>` is not a
  directory).
- `bardolier clone <source> <name> [--root <name>] [--with-content]`
  A second project shaped like one that already works. Copies the source
  manifest's `archetype`, `base_image`, `extra_packages`, attached service keys
  and each extra port's `container_port`; **no host port is copied** — `app_port`,
  every service port and every extra port is allocated fresh (§5), and `created`
  is now. Compose is rendered from the new manifest, the §10 seeds written under
  `work/<new name>/` (recorded as its `work_folder`), `.bardolier/` left behind.
  `--root` defaults to the SOURCE's root.
  `--with-content` copies all four folders of §3 — `work/`, `data/`, `local/`
  and `home/` — byte-for-byte, keeps the source's `work_folder` and writes no seeds
  (§10), and requires the source stopped
  (`PROJECT_RUNNING`, or `STACK_RUNNING` for a running stack), because service
  state copied out from under a running Postgres is torn. Stacks travel only
  with `--with-content`, which copies `stacks/` too, keeps `linked`, and
  allocates each stack port fresh, upward from the source's; a shape clone
  names them in `stacks_skipped`, since their paths resolve into the `work/`
  it does not copy. A clone means an identical copy; the consequence to know is
  that Claude Code files its transcripts by working directory and the agent
  starts in the same `work/` folder (§10), so `claude --continue` in a fresh clone
  resumes the SOURCE's last conversation until a new one is started. The copy is
  staged under
  `<root>/.<name>.incoming` and renamed into place only once complete, and is
  refused up front with `INSUFFICIENT_SPACE` if it would not fit. Nothing about
  the source is ever modified. Same offline-root handling as `new`:
  `degraded_roots` on success, `ROOT_UNREADABLE` only for the target or a
  never-indexed root. Errors: `PROJECT_NOT_FOUND`, `PROJECT_EXISTS` (in any
  root), `PROJECT_AMBIGUOUS`, `PROJECT_RUNNING`, `ROOT_UNREADABLE`,
  `PORT_UNAVAILABLE`, `INSUFFICIENT_SPACE`, `INVALID_ARGUMENT`.
- `bardolier move <name> --root <target>` — relocate a project to another
  configured root. `--root` is required; naming the root the project already
  occupies is an idempotent no-op (`moved: false`), even against a running
  project — nothing moves, so nothing needs stopping. Otherwise the project
  must be stopped (`PROJECT_RUNNING`), and so must its stacks (`STACK_RUNNING`):
  moving the bind sources out from under live containers leaves them running
  against a directory that no longer exists. Two roots on one filesystem move with `rename(2)` — instant, atomic,
  no window where the project exists twice; across devices (`EXDEV`) falls back
  to the staged copy `<target>/.<name>.incoming` (as `clone`), removing the
  source only once the copy is complete. Nothing inside the directory is
  rewritten — not the manifest, not the compose file — so ports never change
  (§5). Errors: `PROJECT_NOT_FOUND`, `PROJECT_AMBIGUOUS`, `PROJECT_EXISTS` (the
  target already holds a directory by that name), `PROJECT_RUNNING`,
  `ROOT_UNREADABLE`, `INSUFFICIENT_SPACE`, `INVALID_ARGUMENT`.
- `bardolier env <name> [--write]` — render `docs/env.md` (§10) from the manifest
  and the bundled image. Prints by default; `--write` overwrites
  `docs/env.md` in the project's `work_folder` (creating `docs/`), skipping a write whose bytes
  already match, and reports `changed`. It refuses (`INVALID_ARGUMENT`) a project with
  no `work_folder` (whose output then has no `path`), a `work_folder` missing on disk, and a
  file it did not render, e.g. a repo's own `docs/env.md`. Errors: `PROJECT_NOT_FOUND`,
  `PROJECT_AMBIGUOUS`, `SERVICE_UNKNOWN`, `INVALID_ARGUMENT`.
- `bardolier list` — array of projects with archetype + running state + root

- `bardolier status [<name>]` — full status object(s) (see §7). No arg = all.
  A name found in more than one root is `PROJECT_AMBIGUOUS`.
- `bardolier up <name> [--no-shell]`
  Brings the project up (app dev container + attached services on one network).
  Validates ports. By default the app-layer opens a shell after; `--no-shell`
  suppresses the app's shell-open (the CLI itself doesn't spawn terminals — it
  reports the exec command; see §6 shell). The human hint is that same exec, `-w` included. Each `up` also gives `home/.claude/settings.json`
  `attribution: {commit: "", pr: ""}` if it has no `attribution` key (§9).
  Its output carries `stale_agent_copy` (a host path) when the project's
  `home/.local/bin/claude` exists (§6 `update`); it is never deleted.
- `bardolier down <name> [--no-handoff] [--stacks]` — stop + remove this project's containers.
  Data persists. Writes the handoff note first (§12) unless `--no-handoff`.
  Stacks keep running unless `--stacks`, which `stack down`s each
  (`stopped_stacks`). A joined network (§6 Networks) is left in place.
- `bardolier delete <name> [--force] [--purge]` — remove containers, then the
  project dir. Prompts unless `--force`. Releases the project's ports. The
  project's data is INSIDE the directory (§3), so removing the directory
  destroys it and "keep the data" cannot mean anything — there is no
  `--keep-data`. A project whose `data/`, `home/` or any `stacks/<name>/volumes/` holds anything fails
  `PROJECT_HAS_DATA`, naming what would go and its size; `--purge` is the only
  way through. `--force` governs the prompt, never the data. The unedited
  `home/.claude/settings.json` default `up` writes does not count as data.
  A joined network is left in place; only the dev container leaves it.

### Services
- `bardolier service add <project> <svc>` — attach; assign host port; regenerate
  compose. An unreadable root degrades allocation rather than blocking it (§5)
  and names it in `degraded_roots`. Errors `PROJECT_RUNNING`,
  `SERVICE_ATTACHED`, `SERVICE_UNKNOWN`, `STACK_INVALID` (a linked stack's
  service already has the name, §6 Stacks).
- `bardolier service remove <project> <svc>` — detach; regenerate compose; **keep
  `data/<svc>`** (it becomes an orphan of this project). Release the host port.
  Errors `PROJECT_RUNNING`, `SERVICE_NOT_ATTACHED`.
- `bardolier service list <project>` — attached services + resolved host ports.

### Ports
- `bardolier port add <project> <name> --container-port <n>` — declare an extra
  port (§5.1); assign its host port; regenerate compose. Same offline-root
  degrading as `service add` (§5). Errors
  `PROJECT_RUNNING`, `EXTRA_PORT_ATTACHED`.
- `bardolier port remove <project> <name>` — remove it; regenerate compose;
  release the host port. Errors `PROJECT_RUNNING`, `EXTRA_PORT_NOT_ATTACHED`.
- `bardolier port list <project>` — declared extra ports + resolved host ports.

### Stacks
The owner's own compose files, hosted per project (`INTENT.md`, "Arbitrary
compose"). Compose project `bardolier_<project>-<name>`; every call passes `-p`,
`--project-directory`, `--env-file stacks/<name>/stack.env` (so no `.env` in
`work/` can steer it), `-f compose.yml` and, at `up`, `-f derived.yml`.
- `bardolier stack add <project> <name> --file <f> [--project-dir <folder>]
  [--env-file <f>]` — validate, allocate (§5), copy, persist. Validation reads
  `docker compose config --format json --no-interpolate` plus the raw YAML and
  lists every problem at once under `STACK_INVALID`, each naming its service
  and fix: a port with no host side, a range, or a variable; a published port
  on a service with more than one replica; `network_mode: host`; an external
  network, volume, secret or config; a volume driver other than `local`, or
  `driver_opts`; `include:` or `extends: file:`; and any path (bind source,
  `env_file`, build context, secret/config file) outside the project folder or
  built from a variable — which also refuses a `docker.sock` bind. Paths inside
  `work/` are allowed and returned as `work_reads`: the agent can write to
  them. Errors `STACK_EXISTS`, `STACK_INVALID`, `STACK_CHANGED`.
- `bardolier stack update <project> <name> --file <f> [--env-file <f>]
  [--force]` — validate, show a unified diff, confirm unless `--force`, replace.
  Ports per §5. Errors `STACK_RUNNING`, `STACK_NOT_FOUND`, `STACK_INVALID`,
  `STACK_CHANGED`.
- Both take `--dry-run` and `--expect <sha256>`. `--dry-run` runs every check
  the real run does and writes nothing; its output adds `dry_run: true` and
  `file_sha256`, and like `adopt` never reports a new host port (`ports` lists
  only those kept). `update --dry-run` needs no `--force`. `--expect` refuses
  `STACK_CHANGED`, writing nothing, unless the file's bytes still hash to the
  value given; the bytes hashed are the bytes stored.
- `bardolier stack up <project> <name>` — nothing starts until: the root is
  mounted (Docker would otherwise create bind sources on the internal disk);
  the file re-validates against the interpolated model; missing images are
  pulled and `build:` services built; every recorded port is bindable
  (`PORT_UNAVAILABLE`). Then `derived.yml` is rendered (§9) and `compose up -d`
  run. A service not up afterwards is `STACK_PARTIAL` naming it, the stack left
  as Compose left it. Idempotent.
- `bardolier stack down <project> <name>` — `compose down`; data and images kept.
- `bardolier stack remove <project> <name>` — down with `--rmi local`; each
  pulled image is then removed unless a container uses it (Docker refuses).
  Ports are released, the link network removed, and the definition deleted; a
  non-empty `volumes/` stays as the orphan `<project>/stacks/<name>` (Volumes,
  below), and `delete` counts it as data. A linked stack needs the dev
  container stopped (`PROJECT_RUNNING`), which holds the network.
- `bardolier stack link <project> <name> [--off]` — the stack opts in to (or,
  with `--off`, out of) the network `bardolier_<project>-<name>_link`, which the
  dev container also joins (§9). Refused while the stack or the dev container
  runs; applies at the next `up` and `stack up`, each of which creates the
  network if missing. While linked, no stack service may share a name with
  `dev`, an attached service, or a service of another linked stack: Compose
  aliases each by name, so `link`, `stack update` and `service add` refuse a
  clash with `STACK_INVALID`, naming both sides. Not isolation either way:
  published ports stay reachable from the dev container through
  `host.docker.internal`.
- `bardolier stack list <project>` — name, state (`running | stopped |
  partial`), `failed_services`, ports. A one-shot service that exited 0 counts as up.
- Stacks run independently of the dev container. `down --stacks` also stops the
  project's; `down-all` and `eject` refuse while any runs (`STACK_RUNNING`,
  naming them) unless `--stacks`. `delete` takes each out of Docker as
  `stack remove` does; `move` and `clone --with-content` refuse while one runs.

### Networks
Named networks that belong to an outside Compose project, which the dev container
joins without bardolier hosting that project (`INTENT.md`, "Outside networks").
- `bardolier network join <project> <network> [--internal] [--subnet <cidr>]
  [--alias <name>]...` — records or replaces the entry (§4.2); `--off` removes
  it. Both are refused while the dev container runs (`PROJECT_RUNNING`) and apply
  at the next `up`. Names starting `bardolier_`, the project's own
  `bardolier-<project>_default`, and Docker's `bridge`/`host`/`none` are refused
  (`INVALID_ARGUMENT`). If the network already exists with other options, it is
  `NETWORK_MISMATCH` now, as at `up`. An alias is checked against every other
  project that joins the same network, offline roots through their index (§5): a
  clash with its alias, with `dev`, or with a `bardolier-<p>` container name is
  `NETWORK_CLASH`, naming both sides. The outside stack's own names can't be
  seen; `env.md` says so (§10).
- `bardolier network list <project>` — each entry, whether the network exists
  (null without Docker), and whether it matches (`differences`).
- `up` creates a missing network with exactly the recorded options and no
  labels, so no sweep can match it; one that exists with other options fails
  `NETWORK_MISMATCH`, naming each option and both values, before anything
  starts. **No path removes a joined network**, even one bardolier created:
  not `down`, `delete`, `eject`, `down-all`, `teardown` or `stack remove`.
  `clone` keeps the entries but drops the aliases (`aliases_dropped`), which
  would clash. Not isolation: an internal network has no gateway, so the dev
  container keeps its internet through `default`, and on Docker Desktop any
  container reaches published host ports through `host.docker.internal`.

### Deps
- `bardolier deps add <project> <package...>` — declare one or more apt package
  names; the derived image (§9) is built at the next `up`. Errors
  `PROJECT_RUNNING`, `PACKAGE_ATTACHED`, `INVALID_ARGUMENT`.
- `bardolier deps remove <project> <package...>` — undeclare them; the next `up`
  reverts to the plain base image (or a smaller derived one) if it was the
  last package. Errors `PROJECT_RUNNING`, `PACKAGE_NOT_ATTACHED`.
- `bardolier deps list <project>` — declared packages + the image the dev
  container builds/runs from. Manifest-only, no daemon consulted.

### Shell
- `bardolier shell <name> [--print] [--root]` — for a running project, resolves the
  dev container and returns the exec invocation: `{ "container": "...", "exec":
  ["docker","exec","-it","<c>","sh","-c","command -v zsh >/dev/null && exec zsh || exec bash"] }`
  (zsh with oh-my-zsh, bash for an image not yet rebuilt; `--print` quotes it for pasting; with `-w /work/<work_folder>` before `-it` when
  the manifest records one and that directory exists, §10). The **app** spawns the terminal; the
  CLI only names the command (`--print` prints it in human mode). Errors
  `PROJECT_STOPPED`.
  `--root` swaps in `-u root -e HOME=/root` ahead of `-w`/`-it` — same
  container, same checks; `HOME` is reset so root's dotfiles stay out of the dev
  user's `$HOME`. The shell script starts with an `echo` to stderr warning that `/root`
  and anything installed are lost at the next `down`, naming `deps add <project>`. It is
  ephemeral: nothing installed while root survives a `down`. Anything meant to persist belongs in
  `extra_packages` (Deps, above).

### Volumes / disk
- `bardolier volumes orphaned` — array of `{ name, kind, path, size_bytes,
  size_human, last_project }` for everything ours nothing claims. Two `kind`s:
  a `directory` under some project's `data/` whose key its manifest no longer
  attaches — named `<project>/<key>`, needing only that one root readable,
  with no labels and no cross-root reasoning (a removed stack's kept folder
  is one too, named `<project>/stacks/<name>`) — and a named `volume`, now only
  the shared toolchain caches plus whatever an older layout left behind, which
  needs every root's claims. An unreadable root folds in its root index for
  the volume half (§5, §8); one that has never been indexed cannot
  be guessed at safely, so its cache claims are omitted rather than risked —
  `directory` orphans are unaffected, and `unverified_roots` names which root
  was skipped and why. Errors `SSD_NOT_MOUNTED` (no root readable at all).
- `bardolier volumes rm <name>` — reclaim one orphan of either kind, by its name
  or (for a directory) its path; confirm unless `--force`. Errors
  `VOLUME_IN_USE` if still claimed.

### Lifecycle / SSD
- `bardolier down-all [--stacks]` — stop + remove all bardolier containers, across every root.
  Containers don't belong to a root, so this stays global. A running stack
  refuses it (`STACK_RUNNING`) unless `--stacks`, which stops every stack
  first (`stopped_stacks`). Joined networks stay, here and in `eject`.
- `bardolier eject [<root> | --all] [--stacks]` — `--stacks` passes to `down-all`. The volume is derived from the named root's
  path (the last ancestor directory sharing its `st_dev`); there is no
  `ssd_volume` key that could disagree with it. `[<root>]` may be omitted only
  when exactly one configured root is a mounted, removable volume
  (`diskutil info -plist`); otherwise its absence is `INVALID_ARGUMENT` naming
  every configured root, unless `--all` is given.
  - **`--all`** ejects every mounted, removable root instead of guessing among
    them — a plain internal-disk root is never a candidate, `--all` or not.
    `down-all` runs once, then each candidate is unmounted independently and
    **best-effort**: one disk still held by an Xcode is that disk's problem
    alone, and must not cost the user an eject on a second, clean one. The
    payload is `{ stopped, results: [{ root, volume, ejected, holders,
    docker_stopped, message? }] }` — one entry per candidate, in configured
    order, `ejected: false` naming what blocked it rather than throwing.
    Nothing is forced on any of them. Mutually exclusive with `<root>`
    (`INVALID_ARGUMENT`). Zero candidates is `EJECT_NOT_APPLICABLE` naming
    `down-all`, before anything is stopped.
  - **Not removable → `EJECT_NOT_APPLICABLE`, immediately**, before anything is
    stopped, naming `bardolier down-all` as the command to run instead. A root on
    the internal disk is a first-class mode (§8), and `diskutil eject`-ing `/`
    is not a smaller version of ejecting — it is the wrong command.
  - **The root's index is reconciled first** (§8) — the last instant
    it is guaranteed readable, and precisely the moment a user takes this path
    before a drive goes away.
  - Otherwise: `down-all` → host holders (`lsof`) → `diskutil eject`. Held
    means `EJECT_BLOCKED` with `{ holders: [...] }`. **Never forced.**
  - **A holder is something the user can act on.** The container runtime and the
    OS volume agents — `mds`/`mds_stores` above all, which map an indexed volume
    for as long as it is mounted — are excluded, because counting them makes the
    command refuse forever with nothing to quit. They are DiskArbitration
    clients, so the `diskutil eject` that follows is itself the request to let
    go; a dissenter's PID and name are parsed out of the refusal into the same
    `holders` array, reduced to its last path component first (recent macOS
    reports a full executable path). A blocked eject therefore always names
    something, including root processes unprivileged `lsof` cannot see.
  - **The runtime has a third answer.** Docker Desktop shares `/Volumes` into
    its VM and holds descriptors for as long as that VM lives: nothing to quit,
    no retry that works. When that alone refused, `eject` offers to stop the
    engine (`docker desktop stop`) and try again — via `--stop-docker` or the
    prompt. Declining is `EJECT_BLOCKED`, `reason: "runtime-holds-volume"`, the
    runtime named in `holders`, and the command to run. Success reports
    `docker_stopped`. Not a force: nothing is unmounted from under anything, and
    `docker desktop start` puts the engine back.
  - **Then wait for the signal, not the command.** `docker desktop stop` returns
    before the VM helper holding `/Volumes` is torn down, so `eject` polls `lsof`
    until the runtime is off the volume (bounded, 15s), unmounts, and retries a
    runtime dissent a couple more times. A spent budget is `EJECT_BLOCKED`,
    `reason: "runtime-holds-volume-after-stop"` — no engine left to stop, so it
    never re-advises the flag just used. If the runtime has let go and the
    unmount still fails, that refusal is somebody else's and is relayed as it
    came.
- `bardolier doctor` — environment check: Docker running, every configured root's
  readable state (the `ssd` finding, id frozen — `ok` is false only when *none*
  is readable), base images present, catalogue valid. Structured findings; a
  useful first call for the app on launch. The `ssd` finding carries a `roots`
  array with per-root `mounted`/`removable` (null when unmounted — nothing to
  ask `diskutil`), so the app can tell an actual SSD from an internal-disk root
  instead of calling both "SSD". `doctor` also reconciles every readable
  root's index (§8) — free, since it already walks them — and a
  `ports` finding reports a port or name held in two roots at once (the
  collision §5 promises is a finding, not a repair), skipped `ok: true` unless
  every configured root answered live. A `cli` finding reports
  whether `bardolier` resolves in the conventional bin directories `bardolier
  install` uses — the question a Finder-launched app is actually asking,
  independent of whatever PATH the terminal running `doctor` happens to have.
- `bardolier install [--bin-dir <dir>] [--force]` — link `bardolier`
  and `bdlr` onto a bin directory a Finder-launched menu-bar app can also find
  (`BardolierExecutable.swift`'s search, §15): `--bin-dir` if given, else the
  first of the conventional directories (`/opt/homebrew/bin`,
  `/usr/local/bin`, `~/.local/bin`, `~/.npm-global/bin`, `~/bin`) that exists
  and is writable, falling back to creating `~/.local/bin` if none does. Links
  to `cli/bin/bardolier.js`'s real path, not a copy, so they stay correct
  after every edit. A dangling link from an earlier install is replaced
  without asking; anything else occupying the path needs `--force`; a
  directory in the way is refused either way. Reports the node version
  running the install against `cli/package.json`'s `engines.node`, and
  whether `bardolier` now resolves under `<bin-dir>` with no shell PATH — the
  same check `doctor`'s `cli` finding makes. Errors: `INSTALL_NO_WRITABLE_DIR`
  (no usable directory, explicit or conventional), `INSTALL_PATH_OCCUPIED`
  (something else is at the path and `--force` was not given, or it is a
  directory).
- `bardolier teardown [--images] [--force]` — the inverse of the README's
  Install section, minus the one thing it never promised to be reversible:
  project data. In order — `down-all --stacks`, then every link network (never a
  joined one, which carries no label); every `bardolier`/`bdlr` link this
  checkout owns, across every conventional bin directory, the same
  conservatism `install`'s own linking uses (a real file, or a symlink
  pointing elsewhere, is left alone); then the config directory
  (`~/.config/bardolier` or `$BARDOLIER_CONFIG`'s directory — `config.yml` and
  the root index both live there). **`--images`** additionally removes the
  base images present (`bardolier-web`, `bardolier-ios`, `bardolier-and`) —
  opt-in, since they are multi-gigabyte but fully re-downloadable (`bardolier
  build` remakes them from scratch), and every image Compose built for a stack;
  left alone by default. Confirms unless
  `--force`, and refuses to guess under `--json` with no terminal to ask
  (`INVALID_ARGUMENT`), the same pattern as `delete` and `volumes rm`. Never
  touches a project directory, a named service/cache volume, or a configured
  root's contents. A daemon-less Docker degrades the same way `down-all`
  does — reported, not a failure — and still removes the links and config.

### Roots

`roots` is list-valued (§8), which `config set` cannot edit — the same reason
`catalogue` and `config get|set` got their own commands.

- `bardolier root add <path> [--name <name>]` — register a root; `--name` defaults
  to the path's basename. Names and paths must each be unique across the list.
  Errors: `INVALID_ARGUMENT` (unusable name), `CONFIG_INVALID` (collision).
- `bardolier root remove <name>` — forget a root. Never touches the directory or
  anything in it: bookkeeping, not deletion. `roots` is never empty (§8), so
  removing the only configured root is refused rather than silently
  rematerialising the built-in default in its place — add a replacement first.
  Errors: `INVALID_ARGUMENT` (unknown name, or the only root).
- `bardolier root list` — every configured root, in order, with whether it is
  currently readable. `roots[0]` is the default `new` targets.

### Images
- `bardolier build [--archetype <a>] [--claude-code-version <v>]` — build base
  image(s) with host UID/GID build args. No arg builds all archetypes' bases.
  Claude Code defaults to the publisher's current release, looked up by the
  CLI and passed as an exact `X.Y.Z` (so Docker's cache misses exactly when a
  release is new) and checksum-verified against the publisher's manifest;
  `--claude-code-version <X.Y.Z>` pins one instead and skips the lookup. Every
  image built carries the labels `bardolier.managed=1` and
  `bardolier.claude_code=<X.Y.Z>`. Errors: `INVALID_ARGUMENT` for a malformed
  version, `RELEASE_LOOKUP_FAILED`.
- `bardolier update` — the only way Claude Code and OS packages move.
  Toolchains (Swift, Gradle, the Android SDK, uv, Node, …) stay fixed `ARG`
  pins and move only by a code change; `up` never checks for or applies an
  update. In order: rebuild every base image that exists locally with
  `--pull --no-cache` and the current release; rebuild, `--no-cache`, the
  derived image of every distinct `(base_image, extra_packages)` set on a
  readable root (an unreadable root is named in `skipped_roots`, and its
  projects rebuild at their next `up`); `docker pull` each attached service's
  catalogue image by its exact tag (patches, never a new major); for each
  stack, `compose pull` its images as the file names them (a moving tag moves,
  by the owner's choice) and rebuild its `build:` services with `--pull
  --no-cache`, reporting a file Compose cannot read in `stacks[].skipped`;
  remove the images these superseded and untagged `bardolier.managed` images, each only if
  it has no tag left and no container uses it. A running container is
  untouched and switches at its next `up` after a `down` (§7
  `update_pending`). A failed step stops the
  command with nothing rolled back; every step is safe to re-run. Output also
  lists `stale_agent_copies`: a Claude Code self-installed in a project's
  `home/.local/bin/claude`, which can shadow the image's — named, never
  deleted. Errors `DOCKER_UNAVAILABLE`, `INVALID_ARGUMENT`, `RELEASE_LOOKUP_FAILED`,
  `CONFIG_INVALID`.
- `bardolier update --check` — read-only: per base image, whether it is
  present, the Claude Code it was built with and when, against the current
  release (`null` when the release server is unreachable — not an error).

### App support

Commands that exist because the app asked, under §1 ("if the app needs
something, a CLI command grows to provide it"). Additive: no existing schema
changed to accommodate them.

- `bardolier catalogue` — every service type the catalogue defines, with image,
  container port and host-port BAND START (an assigned port comes from a
  manifest), plus which `services.yml` answered and which step of §4.1's chain it
  came from. The app's Services submenu and New-project window render this
  instead of keeping a copy of the catalogue. Errors: `CONFIG_INVALID`.
- `bardolier config get` — the effective configuration (§8): defaults, then file,
  then environment, plus the file path and which env vars overrode a value.
  Errors: `CONFIG_INVALID`.
- `bardolier config set <key> <value>` — set one single-valued §8 key
  (`catalogue_path`, `terminal`); an empty value clears it. Paths are expanded on
  the way in, keys written in a stable order, and the effective config reported
  after the write. Never validates that a path exists — a root is routinely
  absent, and refusing to record where it will be would make the setting
  unusable exactly when it is needed. `roots` is list-valued: see Roots, above.
  Errors: `INVALID_ARGUMENT`, `CONFIG_INVALID`.

## 7. `status` JSON schema (the app's primary contract)

```json
{
  "ssd": { "mounted": true, "root": "/Volumes/ssd/claude-projects" }, // default root's path (roots[0])
  "roots": [                          // every configured root; additive
    // last_indexed (additive): null while mounted (reconciled by
    // this very call) or never indexed; an ISO timestamp for an unreadable
    // root that has been seen before.
    { "name": "ssd", "path": "/Volumes/ssd/claude-projects", "mounted": true, "last_indexed": null }
  ],
  "docker": { "available": true },
  "projects": [
    {
      "name": "myapp",
      "archetype": "web",
      "state": "running",              // running | stopped | partial
      "root": "ssd",                    // configured root's name; additive
      "work_dir": "/Volumes/ssd/claude-projects/myapp/work", // §3; additive
      // update_pending (additive): running on an image `update` has since
      // replaced; false when stopped. stale_agent_copy (additive): home holds
      // a self-installed Claude Code (§6 update).
      "update_pending": false,
      "stale_agent_copy": false,
      "services": [
        {
          "key": "postgres",
          "display": "PostgreSQL",
          "state": "running",          // running | stopped
          "host_port": 5433,
          "container_port": 5432,
          "connection_hint": "postgresql://localhost:5433"
        }
      ],
      "dev_container": "bardolier-myapp",   // null if stopped
      "app_port": 3000,                 // dev-server host port (§9); null if none
      "app_url": "http://localhost:3000", // null alongside it
      "extra_ports": [                  // named ports beyond app_port (§5.1)
        { "name": "notebook", "host_port": 8888, "container_port": 8888,
          "url": "http://localhost:8888" }
      ],
      "stacks": [                       // §6 Stacks; [] for none; additive
        { "name": "prod", "state": "running",  // running | stopped | partial
          "failed_services": [], "linked": false,
          "ports": [{ "service": "api", "container_port": 8080, "host_port": 8080 }] }
      ]
    }
  ],
  "orphaned_volumes": [                 // kind/path are additive; older clients ignore them
    { "name": "oldapp/postgres", "kind": "directory",
      "path": "/Volumes/ssd/claude-projects/oldapp/data/postgres",
      "size_bytes": 20971520, "size_human": "20 MB", "last_project": "oldapp" }
  ]
}
```

Schema stability is the contract. Additive changes only once the app ships.

## 8. Configuration

- `~/.config/bardolier/config.yml`, on the internal disk — it must be readable
  when every root is absent, so `doctor`/`status` can say so. Keys: `roots`
  (§3 — ordered `{ name, path }`, `roots[0]` the default `new` targets, names
  and paths each unique), `catalogue_path`, `terminal` (the app's shell-open
  preference, kept here for a single source).
- No `ssd_volume` key: a root's mount point is derived from its
  `path` by walking `st_dev` boundaries, so the two can never disagree.
- `$BARDOLIER_ROOT` REPLACES `roots` wholesale
  with a single root named after the path's basename — one variable, so a
  done-check stays hermetic with a temp dir.
- `roots` is list-valued and not settable through `config set`; see
  `bardolier root add | remove | list` (§6). The app never edits the file itself,
  so precedence and path expansion have one implementation.
- **A root's path may be any local directory** — an external SSD is not
  required, and the default when nothing is configured is one root at
  `~/bardolier-projects`, since a published tool must not assume `/Volumes/ssd`
  exists. Only `eject` assumes a removable volume, and it is simply unavailable
  (`EJECT_NOT_APPLICABLE`) otherwise; `down-all` is the equivalent in that mode.
- **The root index**: `<dirname(config.yml)>/root-index/<sha256(root.path)[:12]>.json`
  — one file per root, keyed by path so a rename keeps its history. Holds each
  project's name, archetype, base image, every host port it holds and its
  joined networks' aliases, the last time that root was readable — never the
  manifest itself, and never read for anything but §5's uniqueness questions
  and §6's alias clash. Disposable: deleting the
  directory only costs bardolier its memory of an offline root, exactly the
  state a root that has never been indexed is already in. Written
  write-through at every manifest write and by a full rescan wherever
  `status`/`doctor`/`eject` already walks the root; never polled.

## 9. Compose generation rules

- **Deterministic and idempotent** for a given manifest (stable ordering, no
  spurious diffs). Rendered on every `new`, `up` and service/port/deps change —
  never patched, and never read back for facts, so a hand edit is lost rather
  than honoured. Writes go through `workspace.ts`, which skips a write whose
  bytes already match the file on disk: determinism made observable.
- One user-defined network per project; services and dev container attached.
  A linked stack adds its `bardolier_<project>-<name>_link` network, declared
  `external` on both sides: `dev` lists `default` and each link; `derived.yml`
  adds the link to every stack service, repeating the service's own networks
  (an override list would otherwise drop the implicit `default`). A joined
  network (§6 Networks) switches `dev` to the map form — `default`, each link,
  then each joined network with its `aliases` — and is declared `external: true`
  with `name:`. Absent otherwise, so a project that links and joins nothing is unchanged.
- **A stack's `derived.yml`** (§6 Stacks) follows the same "never read back"
  rule, and uses absolute paths only (relative ones resolve against the
  project directory). Per service: `container_name: !reset null`, and
  `ports: !override` publishing each owner port on its allocated host port with
  the owner's `host_ip`. Every volume becomes a bind: a named volume to
  `volumes/<volume>/`, shared by the services that name it; an anonymous one,
  or an image `VOLUME` path the file leaves unmounted, to
  `volumes/_paths/<service>/<path>` — read by `docker image inspect` after
  pull/build, so a built image's inherited `VOLUME` is bound too.
- **Image selection**: the dev container's `image:` is
  `<base_image>:latest` when `extra_packages` is empty, else the
  content-addressed `bardolier-deps-<base_image>:<hash>`, `hash` being a short
  sha256 of the base image plus the sorted package list — so two projects
  declaring the same pair resolve to one tag and share one build (`deps.ts`).
  `up` builds it before `docker compose up`; Compose references a local tag and
  never builds one itself.
- **Four RELATIVE binds on the dev container** — resolved against the compose
  file's own directory, so the file holds no absolute path and the project stays
  a self-contained, relocatable folder — `move` (§6) is how it relocates one:
  `./work` → `/work` (also `working_dir`),
  `./data` → `/data` **read-only**, `./local` → `/local`, `./home` →
  `CONTAINER_HOME`. Plus `sleep infinity`. `/data` is read-only because writing
  a live data directory from a second container corrupts it; the service that
  owns one mounts the same bytes read-write.
- `platform:` only when the archetype's base image is pinned to one architecture
  (§4.3), so it starts the way `build` built it. The shared cache volume only
  when the image declares one (§4.3), mounted at the image's own path and
  declared `external: true` — Compose must neither create nor claim what every
  project on that image shares; `up` creates it, labelled `bardolier.role: cache`.
  Both keys are absent otherwise: an existing project's file must not change.
- **`$HOME` is the `./home` bind**, at the images' shared `CONTAINER_HOME`.
  `down` removes the container, so a home in its writable layer would lose the
  shell history, the dotfiles and the agent's login on every stop. It is PER
  PROJECT, not shared like the toolchain cache: Claude Code files its sessions by
  working directory and every dev container works in `/work`, so one shared home
  would make `claude --continue` resume whichever project ran last. Being inside
  the project directory attributes it — no label, and `delete` takes it with the
  folder. `up` gives `home/.claude/settings.json` `attribution: {commit: "", pr: ""}`
  when it has no `attribution` key, and leaves an existing key alone.
- **`environment:` in Compose's LIST form**, naming the host variables the
  container may inherit (the agent's credentials, git's identity). A bare name
  (no `=`) passes a value through when the environment running `compose up` has
  one and leaves it UNSET otherwise; `${NAME:-}` would inject an empty
  credential — a failing login instead of a prompt. Fixed and sorted, so the
  file is byte-identical on a Mac holding every token and one holding none. `up`
  fills the `GIT_*` names from the host's own `git config`, so a commit made in
  the container is attributed to the human rather than failing on an unset
  `user.email`.
- **Services**: image from the catalogue, `./data/<catalogue key>` bound at the
  catalogue's `mount`, `host_port:container_port` published, env interpolated
  (`{project}` → name).
- The top-level `volumes:` block is therefore the shared toolchain cache and
  nothing else, absent entirely for an image that declares none. A project owns
  no named volume.
- **The dev container publishes only its archetype's dev server**
  (`ARCHETYPE_APP_PORT`; `web` → 3000) plus any extra ports declared on it
  (§5.1). `app_port` is a service-like allocation: fixed inside the container so
  every project's server config is identical, allocated from a host band so two
  web projects cannot clash, assigned once and persisted (§5), with `PORT` set to
  the fixed side. A project predating the field is assigned one on its next `up`,
  the only moment its manifest is being written anyway. These are the only
  exceptions to "a host port is a debugging tap": a browser on the Mac, or a
  native client outside the project, cannot join the Docker network. Extra ports
  get no such retrofit — `port add` writes both sides at once — and publish after
  `app_port`, sorted by name.

## 10. Seeded files (by `new`)

Seven files under `work/<name>/`, so other repositories can be cloned into `work/`
beside the project without clashing. The folder is recorded as `work_folder` in
`project.yml` (§4.2) and is never inferred from file contents. `shell` and the handoff
(§12) start the agent in `/work/<work_folder>` when it is recorded and the directory
exists, else `/work`, because Claude Code loads `CLAUDE.md` from its starting directory
and above. A project with no `work_folder` (made before this layout) stays in `/work`;
add the field by hand to move it. `new`, `adopt` and a shape `clone` record their own
name; `clone --with-content` keeps the source's value, as its sessions and absolute paths
are filed under that folder.

- `CLAUDE.md` — minimal: names the six docs and who owns each (`product.md` and
  `dev-principles.md`: owner-edited, the agent proposes; `spec.md`, `architecture.md` and `design.md`:
  the agent keeps current; `env.md`: generated), says what each is for, and says to read
  them only when a task needs them.
- `docs/env.md` — the environment, in terms that reproduce it **without**
  bardolier: base OS, toolchain versions (read from the bundled Dockerfile's
  `ARG` pins, so they cannot drift; not Claude Code's, as builds default to the current release), how to reach Python (through uv, when the image ships it), `extra_packages`, the `/work` `/data` `/local`
  `$HOME` filesystem, attached services (image, in-network `name:port`, env) and the Services rule with its exceptions,
  joined networks (options and aliases; names there belong to an outside stack that may be down; `dev` is
  ambiguous there; not isolation), the
  published dev-server and extra ports as container ports, and the archetype
  boundary. Never a host port (machine-specific), and bardolier appears only in a
  one-line footer linking its repository. Deterministic for a manifest, catalogue
  and image; refreshed on request by `env --write` (§6).
- `docs/product.md` — a placeholder for what the project is meant to build.
- `docs/dev-principles.md` — generic coding and process guidelines.
- `docs/spec.md` — placeholder for what the system does in detail: features with behaviour, rules,
  edge cases and acceptance criteria, data, errors, open questions. `product.md` says why; this says what.
- `docs/architecture.md` — placeholder for stack, structure, interfaces and a decisions table.
- `docs/design.md` — placeholder for visual design, interaction, voice and copy; deleted,
  with its `CLAUDE.md` line, if the project has no UI.

Seeds are written once and bardolier never rewrites them (except `env.md`'s
refresh); the seeded `CLAUDE.md` says who edits each. `adopt` writes a seed only where the copy has no file at that path.
`clone --with-content` writes none, and re-renders the kept folder's `env.md` for the clone
only if bardolier wrote it (the rule `env --write` uses); a repo's own file stays.

No `.gitignore` and no `.dockerignore`: there is no repo root to seed
— bardolier's own files sit above `work/`, inside no working tree; the seeds in `work/<name>/` are ordinary repo files — and nothing takes
a build context from a project directory (`deps.ts` builds from a generated
context under the config dir).

## 11. Testing expectations

- The full lifecycle is drivable and assertable from the terminal with `--json`
  before any app work: new → add service → up → shell command resolves → status
  shows ports → down → remove service → orphan appears → reclaim → delete →
  eject (holder-blocked and clear paths).
- Port allocation has unit coverage: uniqueness, stability across restart,
  band assignment, host-squat detection.
- **Checks are named for what they cover, not for when they were written.**
  `test/<name>-done-check.sh` drives one function from the terminal — services,
  ports, eject, roots, images — each building its own temp root and config, so
  it runs alone and in any order; `test/regression.sh` runs them all, cheapest
  first. The TypeScript suites in `test/<name>.test.ts` mirror the same split.

## 12. The handoff note (by `down`)

A project resumed after three weeks is a project whose state has been forgotten.
`down` is the one moment when everything needed to describe that state is still
true and still reachable, so the note is written there, into
`<project>/.bardolier/handoff.md`, and nowhere else.

- **Two sources, failing independently.** The repositories, via `git` on the
  host: `work/` may hold several (§3), so every direct subdirectory that is a
  working tree is reported — branch, recent commits, what is uncommitted — and a
  project with none says so. And the agent's own account, via
  `claude --print --continue` run INSIDE the dev container (in the project's
  `work_folder`, §10, else `/work`), the half that knows
  what was being
  *attempted*; no git archaeology recovers that.
- **Written before `compose down`.** The session lives in the dev container and
  dies with it; asking afterwards is asking nobody. `--continue` resolves
  correctly only because each project has its own `$HOME` (§9).
- **Best-effort is the contract.** No container, no agent, no session, no
  credentials, a timeout, a read-only disk: each degrades the note or skips it,
  and none fails the `down` — a stop that refused because it could not write a
  memo would be worse than a tool that never wrote memos. A non-zero exit or
  empty output is reported as such, not pasted under the heading as a summary.
- **Appended, newest at the bottom; never rewritten or dropped.** A quiet "just
  said hello" session must not destroy a substantive entry above it, and
  `.bardolier/` sits above `work/`, inside no repository (§3), so there is no git
  history underneath to fall back on.
- `--no-handoff` skips it. `delete` always passes it — there is no point
  summarising a project a second before its directory is removed.
