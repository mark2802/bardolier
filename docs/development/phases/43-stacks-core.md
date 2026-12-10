# Phase 43 — Stacks: add, update, up, down, remove

**Goal:** a project can host the owner's own compose files as **stacks** (`INTENT.md`,
"Arbitrary compose"). Each is attributed to its project, keeps every byte under the project on its
root, publishes only allocated ports, and can be removed without leaving anything in Docker. The
mechanics are proven by phase 42's findings. This phase accepts only the shapes proven there and
refuses everything else. A project with no stacks renders byte-identical compose and status output.

**Layout and model.** `<project>/stacks/<name>/` holds `compose.yml` (the owner's file, verbatim,
never edited), `stack.env` (copied from `--env-file`, else empty), `derived.yml` (rendered at every
`stack up`, never read back) and `volumes/`. The dev container never mounts `stacks/`.
`project.yml` gains:

```yaml
stacks:
  prod:
    project_dir: myapp          # folder under work/ that relative paths resolve against; absent = the stack folder
    ports:                      # sorted; one per published port, assigned once, stable for life (§5)
      - { service: api, container_port: 8080, protocol: tcp, host_port: 8080 }
```

Stack names match `^[a-z0-9]+$`. The Compose project is `bardolier_<project>-<name>`: the `_`
keeps it distinct from every project's `bardolier-<project>`, and a separator-free stack name
keeps two stacks from colliding. Every Compose call passes `-p`, `--project-directory`,
`--env-file stacks/<name>/stack.env` (so no `.env` in `work/` can steer the stack), `-f compose.yml`
and `-f derived.yml`.

**Validation** (`add` and `update`, on `docker compose config --format json --no-interpolate` plus
the raw YAML for `include`/`extends`). Every problem is listed at once under `STACK_INVALID`, each
naming the service and the fix:
- Ports: no host side, a range, `${…}` in the published side, or a published port on a service
  with `replicas`/`scale` above 1.
- `network_mode: host`; external networks or volumes; a volume with a non-local driver or `driver_opts`.
- `include:` or `extends: file:`.
- Any path outside the project folder (bind sources, `env_file`, build contexts, `secrets`/`configs`
  files). A stack must leave with its project. This also refuses a `docker.sock` bind.

Not refused, but returned as `work_reads[]` in the output: every path the stack resolves inside
`work/`, which the agent can write to.

**Ports** (§5). Each published port is allocated from the owner's number upward: the first port
unassigned in every manifest or root index and unbound on the host. `update` keeps the allocation of
every `(service, container_port, protocol)` still present, allocates new ones and releases dropped
ones. The root index needs no change: its port question already covers whatever the manifests record.

**Commands** (`cli/src/commands/stack.ts`; every Docker call goes through `ctx.docker`):
- `stack add <project> <name> --file <f> [--project-dir <folder>] [--env-file <f>]`: validate,
  allocate, copy, persist. Errors `STACK_EXISTS`, `STACK_INVALID`, `PROJECT_NOT_FOUND`.
- `stack update <project> <name> --file <f> [--env-file <f>]`: validate, show a unified diff
  of the old and new file, confirm unless `--force` (`ctx.confirm`), then replace. Refused while running.
- `stack up <project> <name>`. Checks come first, with nothing started:
  1. The root is mounted, because Docker would otherwise create the missing bind sources on the internal disk.
  2. Missing images are pulled and `build:` services built.
  3. Every recorded host port is bindable (`PORT_UNAVAILABLE`).

  Then `derived.yml` is rendered and the stack started with `compose up -d`. A service that
  fails afterwards gives `STACK_PARTIAL` naming it, with the stack left as Compose left it.
- `stack down <project> <name>`: `compose down`; data and images are kept.
- `stack remove <project> <name>`: down, then `--rmi local`. Pulled images are removed only when no
  container uses them, the `update` rule. Ports are released and the definition deleted.
  `volumes/` stays as an orphan that `volumes orphaned` reports as `<project>/stacks/<name>`.
- `stack list <project>`: name, state (`running | stopped | partial`), ports.

**`derived.yml`** uses absolute paths only (phase 42 found that relative ones resolve into the work dir):
- Per service, `container_name: !reset null` and `ports: !override`, keeping each port's `host_ip`.
- Every volume becomes a bind under `volumes/`:
  - A named volume goes to `volumes/<volume>/`, shared by every service that names it.
  - A compose anonymous volume, or an image `VOLUME` path the owner left unmounted, goes to
    `volumes/_paths/<service>/<path>`. Image paths are read with `docker image inspect` after
    pull/build, so a built image's inherited `VOLUME` is included.

**Until phase 44:**
- `delete`, `move`, `clone` and `teardown` refuse a project with stacks (`PROJECT_HAS_STACKS`).
- `down-all` and `eject` refuse while any stack runs (`STACK_RUNNING`, naming them).
- Stacks get no shared network with the dev container.

**Status** (§7, additive): `projects[].stacks: [{ name, state, failed_services, ports: [{ service,
container_port, host_port }] }]`, empty for a project with none.

**Specs:** `cli-spec.md` §3 (layout), §4.2 (`stacks`), §5 (stack ports), §6 (new Stacks section),
§7, and §9 ("never read back" applies to `derived.yml`). New error codes: `STACK_EXISTS`,
`STACK_NOT_FOUND`, `STACK_INVALID`, `STACK_RUNNING`, `STACK_PARTIAL`, `PROJECT_HAS_STACKS`.

**Non-goals:**
- Phase 44: a shared network, `--stacks` on `down`/`down-all`/`eject`, lifecycle integration, and
  stack images in `update`.
- Phase 45: app UI.
- Not planned: profiles selection, and lifting any refusal without a real project that needs it.

**Done-check:** `npm run test:quiet` covers validation (one fixture per refusal), port
allocation/retention across `update`, derived-file rendering from stubbed image inspection, and
byte-identical compose/status for a project with no stacks. A new `test/stacks-done-check.sh`
(Docker) runs a fixture stack on a temp root through add → up → down → up → remove. It asserts the
following, with a Docker snapshot at the end matching the one at the start:
- Invariant 1: no new volume in `docker volume ls`.
- Invariant 5: data survives `down`.
- Invariant 4: ports are unchanged across `update`.
- Invariant 3: `remove` keeps `volumes/`.
- Invariant 7: `compose.yml` stays byte-identical to the input.
