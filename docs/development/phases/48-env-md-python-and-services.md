# Phase 48 — `env.md`: Python through uv, and the Services rule's exceptions

**Goal:** two corrections to the `env.md` template in `scaffold.ts`. Both change the same
template and the same `env` tests, so they land together.

1. **Python.** Agents in a container keep concluding that Python isn't available, because
   `bardolier-web` has no `python3` on `PATH`. The Toolchain line `uv (manages Python installs;
   no system Python)` says that Python is missing, but not how to get it.
2. **Services.** The paragraph still says "**Connect by name** … never wire application code to
   `localhost:<port>`", with no exceptions. That text dates from the first seeding (a6e122a).
   Agents read it as a blanket rule, but §5.1, §9 and §6 stacks now declare exceptions.

**Template** (`cli/src/scaffold.ts`, `envMd`):
- **Toolchain.** Images that ship uv get one note after the version list: Python comes from uv,
  not a system `python3`. Run `uv run python …` or `uv run --script`, and `uv python install <v>`
  for a specific version. Interpreters go into the shared uv cache, so they survive `down`.
  Whether an image ships uv is decided by `UV_VERSION` appearing in `imageToolchain`, so the note
  can't drift from the Dockerfile. The `TOOL_LABEL` entry shrinks to `uv`.
- **Services.** The rule applies to **backing services**: application code reaches them by
  `name:port` on the network, never through a published host port. The paragraph then lists the
  exceptions. Each line appears only when it applies:
  - *Dev server (only when the archetype has `app_port`).* Inside the container,
    `localhost:$PORT` is fine to hit, e.g. with curl. A host browser or a native client reaches it
    through the published port.
  - *Extra ports (only when `extra_ports` is set).* These are published for a host-side client.
  - *Stacks (always one line).* A **linked** stack's services are reached by name. An unlinked
    stack's services are reached through `host.docker.internal:<published port>`.
- `env.md` takes no new input: stacks are described by rule, not listed. That keeps §10's promise
  that the file is "deterministic for a manifest, catalogue and image". `envMd` is the only place
  that renders this text.

**Specs:**
- cli-spec §5, the paragraph ending "`CLAUDE.md` states this": it is `env.md` now, and the
  sentence names the exceptions by section.
- cli-spec §10: the `env.md` bullet adds "how to reach Python" and "the Services rule with its
  exceptions" to what the file describes.

**Existing projects** keep their current `env.md` until the owner runs `env --write`. That
command rewrites only a file bardolier wrote (§10), and the phase doesn't run it.

**Tests** (`test/env.test.ts`):
- A web project's `env.md` contains `uv run` and `python`, and doesn't claim a system
  `python3`.
- A web project with an extra port has a line for each exception: the dev server, the extra port
  and stacks.
- A `library` project has no dev-server line.
- The rendered output is byte-identical across two runs.

**Done-check:** `npm run test:quiet` and the `env` suite pass.
`bardolier env <web project with an extra port>` prints every exception and the uv commands.
