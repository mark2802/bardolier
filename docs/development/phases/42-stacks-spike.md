# Phase 42 — Stacks spike: prove the Compose mechanics

**Goal:** before any stack code exists, prove on this Mac (Docker Desktop, a project on an
external root) the mechanisms that `INTENT.md`'s "Arbitrary compose" decision depends on.
The decision: the owner's compose file is stored outside the dev container and is never
rendered or edited, bardolier derives what it changes, and all stack data lives under the
project on its root. Phase 43 (`stack add/list/up/down`) designs from these answers.
No code under `cli/`.

**Setup:** a scratch project folder on the external root, standing in for
`<project>/stacks/<name>/` with the owner's `compose.yml`, plus a `work/<repo>/` holding a
Dockerfile. Run as `docker compose -p <project>-<stack> --project-directory <work dir>
-f compose.yml -f <derived file>`. Fixtures: a service with a named volume, an image whose
`VOLUME` line the file leaves unmounted (e.g. `postgres` with no `volumes:`), a `build:` service,
published ports including one with `127.0.0.1:`, a `container_name:`, and an `env_file:`.

**Questions, each answered pass/fail with the commands and output that show it:**

1. **Named volumes become binds.** The derived file maps each named volume's target path to a
   folder under the stack (`volumes:` merges by container path). Pass: data lands on the SSD;
   `docker volume ls` shows nothing new, so an unused top-level declaration creates no volume;
   data survives `down`/`up`. If it fails, test the local-driver bind (`driver_opts: {type: none,
   o: bind, device: …}`), including what happens after a `move` and when the root is unmounted.
2. **Image `VOLUME` paths.** Read them with `docker image inspect` (`.Config.Volumes`) after
   pull/build and bind each unmounted one the same way. Pass: no anonymous volume is created.
3. **Ports and `container_name` are replaced, not appended.** Try `!override`/`!reset` in the
   derived file. The fallback is running the resolved model from
   `docker compose config --no-interpolate`, which must write no interpolated secret to disk.
   Pass: the published host port is exactly the allocated one, `host_ip` is kept, and no fixed
   container name remains.
4. **Paths.** With a stored copy and `--project-directory`, confirm `build:`, `env_file:` and
   relative binds resolve against the work dir, and find what the derived file's own paths resolve
   against (absolute paths are acceptable in a file re-derived on every `up`). Record which
   relative binds land under `work/`: the agent can read those, and phase 43 must show them at `add`.
5. **Attribution and removal.** Containers, networks and built images carry the `-p` name.
   `down` keeps data and images; `down --rmi local` removes built images only and leaves pulled
   ones. Pass: after removal, `docker ps -a`, `docker volume ls` and `docker image ls` match the
   before-snapshot, apart from pulled images.
6. **Opt-in network.** The dev container joins a stack's network as an external network declared
   in its own compose, and stops resolving the stack's names when the declaration is removed.

**Deliverable:** a **Findings** section appended to this file, giving each question's verdict,
the minimal derived-file shape that worked, and anything that changes the plan. That includes
any question that fails and pushes a choice back to the owner.

**Non-goals:** no `cli/` or app code, no catalogue change, no CI check (the spike needs Docker
and a mounted external root). Scratch containers, images and folders are removed afterwards;
question 5's snapshot shows they are gone.

**Done-check:** every question has a verdict backed by recorded output, and the post-spike Docker
snapshot matches the pre-spike one.

## Findings (2026-12-08, Docker Desktop 28.4.0, Compose v2.39.4, project on ExtremeSSD)

Everything passed with an override file (`-f compose.yml -f derived.yml`); the
`config --no-interpolate` fallback is not needed (it would also have been safe:
it does not inline `env_file` values, while plain `config` does).

1. **Pass.** Re-mapping a named volume's target to an absolute bind put the data on the SSD;
   the unused top-level `cachedata:` created no volume; Redis and Postgres data survived
   `down`/`up`. The local-driver fallback was not needed.
2. **Pass, with a sequencing rule.** Unbound image `VOLUME` paths create one *new* anonymous volume
   per `up` and orphan the old one, and anonymous volumes carry no Compose label, so they cannot be
   attributed afterwards; prevention is the only cure. A **built** image inherits its base's `VOLUME`
   (`FROM redis` → `/data`), so the order is pull/build → `image inspect` → derive → `up`. With every
   path bound, up/down/up created zero volumes.
3. **Pass.** `ports: !override` replaced the list and `container_name: !reset null` removed the
   name. `!override` replaces the whole entry, so the derived port must copy the owner's `host_ip`.
4. **Pass.** `build:` context, `env_file:` and relative binds resolve against `--project-directory`
   (the work dir), and **so do relative paths in the derived file**: it must use absolute paths.
   Docker creates a missing bind source (`create_host_path: true`), so `stack up` needs `up`'s
   root-mounted check, or an unmounted root could gain directories on the internal disk.
5. **Pass.** Containers, the network and the built image carry `com.docker.compose.project`.
   `down` kept the bound data; `down --rmi local` removed the built image and left pulled ones.
   Afterwards containers, images, networks and volumes matched the before-snapshot.
6. **Pass.** Declaring the stack's network as `external` on the dev side gave name resolution;
   removing the declaration and re-`up`ing took it away.

**Changes to the plan:**
- **A separate network is not isolation.** From an unconnected container, `host.docker.internal`
  reached the stack's published ports, *including one bound to `127.0.0.1`*. A stack that must be
  unreachable (evhub's real data) must publish no ports, or rely on credentials the dev container
  lacks. `stack add` and `status` should say which ports the dev container can reach.
- Anything a stack resolves against the work dir (`env_file`, relative binds) is readable by the
  agent. `stack add` lists those, and a host-only secrets file must sit outside `work/`.
