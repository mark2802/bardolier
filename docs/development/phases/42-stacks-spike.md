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
