# Phase 46 — Stacks: add and update from the menu bar

**Goal:** a stack can be added and updated from the app, not only from the terminal. Phase 45 left
authoring out because the owner must read `STACK_INVALID`'s problem list and `update`'s diff before
consenting, and under `--json` the CLI offers no preview. This phase adds that preview to the CLI,
then builds the app on it. The app stays a thin client. It never reads `compose.yml` or `stack.env`.
The CLI validates, diffs and copies.

**CLI** (`commands/stack.ts`, `cli-spec.md` §6 Stacks):
- `stack add` and `stack update` gain `--dry-run`. It runs every check the real run does: name free
  or stack present, stack stopped for `update`, file and `--project-dir` valid, link clashes. It
  then reports the plan and writes nothing: no manifest change, no `stacks/<name>/` folder, no port
  held. Problems fail as they would for real, with `STACK_INVALID` listing every one.
- The dry-run output has the real run's shape plus `dry_run: true`, as `adopt` does. It includes
  `work_reads`, `diff` and `env_replaced` (for `update`), and `file_sha256`. Following `adopt`, it
  **never reports a new host port**, because one could go stale before the real run. `ports` lists
  only the ports the stack already has and keeps. New ports appear in the real run's output.
- `update --dry-run` needs no `--force` under `--json`. That is the preview phase 45 was missing.
- Both commands gain `--expect <sha256>`. The real run refuses with a new code, **`STACK_CHANGED`**,
  and writes nothing if the file's bytes no longer hash to the value the owner reviewed. The picked
  file often sits in `work/`, where the agent can write between preview and consent.
- Schemas: `stack-add` and `stack-update` gain `dry_run` and `file_sha256`. `errors.ts` gains
  `STACK_CHANGED`. A run without the new flags produces byte-identical output.

**App** (`BardolierClient.swift`, `BardolierModels.swift`, `StacksPanel.swift`):
- The client gains `stackAdd(project:name:file:projectDir:envFile:dryRun:expect:)` and `stackUpdate(…)`,
  which pass `--force` only together with `--expect`. `BardolierError` decodes `STACK_INVALID`'s
  `details.problems` (`service`, `problem`, `fix`) and gives `STACK_CHANGED` a message.
- `ProjectRow` always offers `Stacks…`. It shows the running count only when there are stacks. This
  supersedes phase 45's "a project with none has no row".
- `StacksPanel` gains **Add stack…** and, per row, **Update…**. Update is disabled with a reason
  while the stack runs: "Stop `<name>` to update it."
- **`StackFormPanel`** (**MANUAL: new Swift file**) has these fields: a name field (add only), a
  compose file picker (`NSOpenPanel`, `.yml`/`.yaml`), an optional "build from" folder picker
  opening at the project's `work/` (sending the folder's name; the CLI refuses anything else, and
  `update` keeps the recorded one), and an optional env file picker.
  - **Review** runs `--dry-run`. It shows the problems one per line with their fix, or the plan:
    the `work_reads` paths under the warning "the agent can edit these, and the stack reads them",
    the kept ports and, for `update`, the diff in a scrolling monospace view, plus "stack.env will
    be replaced" when that applies.
  - **Add** or **Replace** is enabled only after a clean review. It runs the real command with
    `--expect <file_sha256>`. On `STACK_CHANGED`, the form returns to Review. The success notice
    lists the allocated ports.
  - Changing any field clears the review.

**Specs:** `cli-spec.md` §2 (errors), §6 Stacks; `app-spec.md` §6.1 (drop "stay in the terminal"),
§15.

**Non-goals:** editing or viewing compose in the app; reading `stack.env`; linking at add time
(`Link` already exists); stack templates or catalogue entries; a preview for `--env-file` contents.

**Done-check:**
- `test/stacks.test.ts`:
  - `add --dry-run` and `update --dry-run` leave `project.yml`, `stacks/` and the root index
    byte-identical.
  - Each reports the same `STACK_INVALID` problems as the real run.
  - `update --dry-run --json` succeeds without `--force`.
  - A mismatched `--expect` fails `STACK_CHANGED` and writes nothing.
  - No dry-run output carries a new host port.
- `test/app-models.test.ts`: `MIRRORS` rows for the new `stack-add` and `stack-update` fields, and a
  Swift case for `STACK_CHANGED`.
- `test/app-done-check.sh`:
  - `StackFormPanel.swift` exists and spawns no `Process`.
  - `--force` reaches `stackUpdate` only alongside `expect`.
  - `ProjectRow` offers `Stacks…` for a project with no stacks.
