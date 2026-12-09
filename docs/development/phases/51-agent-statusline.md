# Phase 51 — A default Claude Code status line in the dev container

**Goal:** Claude Code in a project's dev container shows the owner's host status line: model,
folder, git branch, context used and the 5h/7d rate limits. The container's `$HOME` is the
project's `home/`, so the host's `~/.claude` never reaches it. Today each project would need its
own copy of the status line. A project that sets its own `statusLine` keeps it.

**Image** (`cli/images/bardolier-web/`):
- `statusline.sh` sits beside the Dockerfile, which is the build context. It's the host script
  as it stands, and it needs only `bash`, `jq` and `git`, all already in the image.
- The Dockerfile `COPY`s it to `/usr/local/share/bardolier/statusline.sh`, mode 0755. It changes
  only through the image: `update` rebuilds with `--no-cache`, so an edit to the script ships at
  the next `bardolier update`.

**Settings** (`cli/src/agent-settings.ts`, called by `up` as today):
- Before this phase, `ensureAttributionDefault` added one missing key to
  `home/.claude/settings.json`. It becomes `ensureAgentDefaults`, which adds each missing key from
  a fixed list and never touches a key that's present:
  - `attribution: {commit: "", pr: ""}`, unchanged.
  - `statusLine: {type: "command", command: "test -x /usr/local/share/bardolier/statusline.sh && exec /usr/local/share/bardolier/statusline.sh"}`.
    The guard matters on an image built before this phase, which has no script: there the line
    stays blank rather than showing an error, until the next `update`.
- The JSON keeps its current shape (two-space indent, trailing newline) and adds keys in list
  order. The file is still written by `up`, not seeded by `new`, so a fresh project's `home/`
  stays empty.

**`delete`'s data check** (`isUntouchedDefault`, used by `layout.ts`): it accepts exactly the
texts `up` has ever written as a whole file. Those are the old attribution-only default and the
new two-key default. An attribution-only file left from before this phase gains `statusLine` at
its next `up`, and stays "not data" either way. Anything else in `home/` is still data.

**Specs:** cli-spec §6 `up` and `delete`, and §9's `home/.claude/settings.json` paragraph: "the
agent defaults (attribution, status line), each added only when its key is absent". §4.3/§6
Images gains one line for the bundled script. `env.md` and the app don't change.

**Tests** (`test/agent-settings.test.ts`):
- In an empty `home/`, `up` writes both keys.
- A file holding only `attribution` gains `statusLine`, and an existing `statusLine` is left
  byte-identical.
- Unreadable or non-object JSON is still left alone.
- `isUntouchedDefault` is true for both defaults and false once a key has been edited.
- In `lifecycle`: `delete` on a fresh project that has been up only is still not refused with
  `PROJECT_HAS_DATA`.

**Done-check:**
- `npm run test:quiet` and the `agent-settings` suite pass.
- In `images-done-check.sh`, web leg: run the script in the container with sample JSON on
  stdin. The output contains the model name, `ctx:` and the branch of a git fixture.
- Owner's check: after `update` and `up`, a project's Claude session shows the status line.
