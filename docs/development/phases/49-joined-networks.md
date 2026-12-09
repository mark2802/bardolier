# Phase 49 — The dev container joins named external networks

**Decided** in `INTENT.md` (Outside networks, 2026-12-09): the network belongs to an outside
Compose project, and bardolier joins it without hosting that project.

**Goal:** an outside stack runs on the host with tiered networks. Its `data` tier is `shared-data`:
`--internal`, on 10.250.1.0/24. The stack's API recognises callers by that subnet. A project's dev
container joins that tier and reaches the stack's services by name. Related repos are each their
own bardolier project, and each dev container joins the same network under its own alias
(`dev-worker`), so the stack's services can reach it. `stack link` doesn't fit, because the
stack isn't a bardolier stack.

**Manifest** (§4.2): a new `networks` map, sorted by key and absent when empty. Its options are
limited to the two that case needs.
```yaml
networks:
  shared-data:                # the Docker network's exact name, not prefixed
    internal: true            # absent = false
    subnet: 10.250.1.0/24     # absent = Docker picks one
    aliases: [dev-worker]     # extra DNS names for the dev container; absent = none
```
Names that start with `bardolier_` are refused, as is the project's own network: those belong
to bardolier.

**Commands** (§6, a new *Networks* group, modelled on `stack link`):
- `network join <project> <network> [--internal] [--subnet <cidr>] [--alias <name>]...` records
  or replaces the entry. `--off` removes it. Both are refused while the dev container runs
  (`PROJECT_RUNNING`) and apply at the next `up`. If the network already exists, its options are
  checked now as well as at `up`.
- `network list <project> [--json]` shows each entry and whether the network exists and matches.
- An alias is checked against the other bardolier projects that join the same network, using the
  root index so that offline roots count too. A clash with another project's alias, with `dev`,
  or with `bardolier-<p>` is refused with `NETWORK_CLASH`, naming both sides. The stack's own
  service names can't be seen, so `env.md` says so.

**Behaviour:**
- **`up` creates the network if it's missing.** It runs `docker network create` with exactly the
  recorded options and no labels, so `teardown`'s link-label sweep can never match it. Docker
  access goes through Context.
- **A network that exists with other options is refused.** `up` fails with
  `NETWORK_MISMATCH`, naming the network, each option that differs, and both values. Nothing
  starts.
- **Compose** (§9): `dev` uses the map form of `networks`, `default` plus each joined network
  with its `aliases`. Each joined network is declared `external: true` with `name:`. The file is
  unchanged for projects that join nothing.
- **No path removes a joined network**, even one bardolier created: not `down`, `delete`,
  `eject`, `down-all`, `teardown` or `stack remove`. Removing a project only disconnects its dev
  container.
- **Default route:** an internal network has no gateway, so the dev container keeps its internet
  through `default`. Docker's Compose docs say this for a service on both kinds of network.
- **`clone`** keeps the network entries but drops the aliases, which would clash, and says so in
  its output. Attached services and the project network are unchanged.

**`env.md`**, building on phase 48:
- A "Joined networks" section lists each network, its options and the dev container's aliases.
- The section says names on these networks belong to an outside stack that may be down.
- It says `dev` is ambiguous there, so other containers should use the alias.
- It says that on Docker Desktop any container reaches published host ports through
  `host.docker.internal`, so joining isn't isolation.
- The Services exceptions list gets a line for joined networks.

**Schemas and specs:**
- Schemas: `project`, `root-index` and the new `network-list`.
- cli-spec: §4.2, §6 (Networks, plus a sentence each in the down/delete/eject/teardown
  bullets), §9 and §10.
- The app doesn't change: `network list --json` is the contract.

**Done-check** (`test/networks.test.ts` against stubs, and `test/networks-done-check.sh`, a Docker
leg that needs the owner's go-ahead):
- Unit tests, against stubs: the render is byte-stable; clashes, a mismatch and `--off` are all
  handled; `bardolier_` names are refused; `clone` drops the aliases.
- In Docker, `up` on a fixture that joins `bdlrtest-data` (`--internal`, 10.250.99.0/24):
  - From inside, a container on that network resolves by name, `curl -sf https://example.com`
    succeeds, and `getent hosts <alias>` resolves from a second container on the network.
  - `docker network inspect` shows `Internal=true` and the subnet.
  - After `down`, `delete` and `teardown`, the network still exists.
  - A pre-created non-internal `bdlrtest-data` makes `up` fail with `NETWORK_MISMATCH`.
- Owner's acceptance test on a real project with an outside stack.
