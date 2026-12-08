# Phase 44 — Stacks: shared network and lifecycle

**Goal:** lift phase 43's stopgaps. A stack can opt in to a network the dev container also joins
(`INTENT.md`, "Arbitrary compose": "separate network unless the stack opts in"). Every lifecycle
command learns what to do with a stack instead of refusing (`PROJECT_HAS_STACKS`). `update`
refreshes stack images. Invariants this phase must keep: 1 (no stack byte off the root), 3 (stopping
or deleting a stack's data only when the owner named it), 4 (ports survive every command here),
and 7 (`compose.yml` is never edited). A project with no linked stack renders byte-identical compose.

**Shared network (opt-in).** `project.yml` gains `stacks.<name>.linked: true`. It is absent when false.
- `stack link <project> <name> [--off]` sets or clears it. Refused while the stack or the project's
  dev container runs (`STACK_RUNNING`, `PROJECT_RUNNING`): the change applies at the next `up` of each.
- The network is `bardolier_<project>-<name>_link`, labelled `bardolier.stack=<project>/<name>`.
  bardolier creates it and both sides declare it `external`, so either side can come up first:
  `up` and `stack up` each create it if missing.
- The project's compose gives `dev` `networks: [default, <link>]` for each linked stack. `derived.yml`
  adds the link network to every stack service. It also adds `default` when the owner's service
  declares no `networks:`, because an override would otherwise drop the implicit one.
- Compose aliases every service by its name on every network it joins, so a clash would make
  `postgres` resolve to either container. While linked, a stack service name may not equal `dev`, an
  attached service key, or a service in another linked stack. `stack link`, `stack update` of a linked
  stack and `service add` refuse a clash with `STACK_INVALID`, naming both sides.
- The link network is removed by `link --off`, `stack remove`, `delete` and `teardown`. Removing a
  linked stack needs the dev container stopped (`PROJECT_RUNNING`), since it holds the network. Linking
  is still not isolation, and unlinked ports stay reachable through `host.docker.internal` (phase 42).

**`--stacks` on stop commands.** Stacks run independently of the dev container.
- `down <project>` leaves them running. With `--stacks` it also runs `stack down` on each, after
  the handoff note.
- `down-all` and `eject` (including `--all`) still refuse with `STACK_RUNNING` by default. With `--stacks`,
  they stop every running stack first. The output lists `stopped_stacks` either way, empty when none.

**Lifecycle** (each lifts its `PROJECT_HAS_STACKS` refusal):
- `delete`: a non-empty `stacks/<name>/volumes/` counts as data for `PROJECT_HAS_DATA`, as `data/`
  and `home/` do; the rest of a stack folder does not. `--purge` is still the only way through. Before removing the folder, each
  stack is taken down as `stack remove` does (`--rmi local`, then pulled images no container uses),
  and its link network is removed. Afterwards Docker matches the snapshot taken before the stacks were added.
- `move`: refused while any of the project's stacks runs (`STACK_RUNNING`), as for the dev
  container. Nothing else changes: `derived.yml` holds absolute paths but is re-rendered at every
  `stack up`, and the Compose project name does not depend on the root.
- `clone`: stacks travel only with `--with-content`, because their paths resolve into a `work/` that a
  plain clone does not copy. Then the whole `stacks/` folder is copied byte for byte, every stack
  port is allocated fresh upward from the source's (§5), `linked` is kept, and `PROJECT_RUNNING` extends to running stacks.
  Without it, the output's `stacks_skipped` names each stack left behind.
- `teardown`: its `down-all` stops stacks too (teardown already confirms), and every `bardolier.stack`
  network is removed. `--images` also removes images that stack builds tagged. It never touches `volumes/`.

**`update`** gains a step after the catalogue pulls. For each stack on a readable root, `compose pull`
fetches the owner's image references as written, and `compose build --pull --no-cache` rebuilds its
`build:` services. A moving tag like `:latest` moves here, by the owner's choice of tag. A running stack
is untouched and switches at its next `stack down`/`stack up`. Superseded images follow the existing
rule (no tag left, no container using it). Stacks on an unreadable root are named in `skipped_roots`.

**Status** (§7, additive): `projects[].stacks[].linked`.

**Specs:** `cli-spec.md` §4.2 (`linked`), §6 (Stacks: `link`, removing the "Until phase 44"
bullet; `down`, `down-all`, `eject`, `delete`, `move`, `clone`, `teardown`, `update`), §7 and §9 (the
link network on both sides). No new error codes.

**Non-goals:**
- Phase 45: app UI, including the menu bar's `--stacks` prompt on eject.
- Not planned: `up --stacks`, per-service linking, aliases that would let clashing names coexist,
  and `update --check` for stack images.

**Done-check:** `npm run test:quiet` covers:
- Byte-identical project compose unless a stack is linked.
- The `networks` override, with and without owner `networks:`.
- One clash fixture per source (`dev`, an attached service, another linked stack).
- `delete` counting `volumes/` as data.
- `clone` skipping stacks by default and copying them with fresh ports under `--with-content`.
- `update` re-pulling a stack's images and rebuilding its `build:` services. The Docker check leaves
  this out, because `update` also rebuilds the host's base images.

`test/stacks-done-check.sh` (Docker) extends to cover:
- Link, up both sides: `dev` resolves the stack's service by name. Unlink, up again: it does not.
- `down --stacks` and `down-all --stacks` stop the stack, and its data survives.
- `move` between two temp roots, then `stack up`: the same ports, and the data is intact.
- `delete --purge` leaves `docker ps -a`, `volume ls`, `network ls` and `image ls` matching the
  snapshot from before `stack add`, apart from pulled images.
