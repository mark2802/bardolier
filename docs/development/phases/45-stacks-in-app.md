# Phase 45 — Stacks in the menu bar

**Goal:** a project's stacks (phases 43–44) can be seen and run from the app, and every app path
that phase 44 gave a `--stacks` choice asks for it instead of failing. The app is still a thin
client (`INTENT.md`: "the app spawns nothing but `bardolier`"). The CLI does not change: every
schema used here is frozen, and the app decodes it. A project with no stacks shows the same menu
as today.

**Scope: run, not author.** The app starts, stops, links and removes stacks. `stack add` and
`stack update` stay in the terminal. Writing a stack means fixing `STACK_INVALID` problem lists and
reading `update`'s diff, and under `--json` the CLI offers no diff preview: `update` without
`--force` is `INVALID_ARGUMENT`. App support for authoring would need a CLI preview first. That
belongs to a later phase, if a real project needs it.

**Models and client** (`BardolierModels.swift`, `BardolierClient.swift`):
- `ProjectStack { name, state, failedServices, linked, ports }` and `ProjectStackPort`. They hang
  off `BardolierProject.stacks`, which defaults to `[]` when absent. `state` is a `BardolierToken`.
- `StackUpOutput`, `StackDownOutput`, `StackLinkOutput`, `StackRemoveOutput`. `DownOutput`,
  `DownAllOutput`, `EjectOutput` and `EjectAllOutput` gain an optional `stoppedStacks`.
  `CloneOutput` gains an optional `stacksSkipped`.
- `stackUp`, `stackDown`, `stackLink(off:)` and `stackRemove` each add `--force` where the CLI
  asks for confirmation. `down`, `downAll` and `eject` gain `stacks: Bool`, default `false`.
- `BardolierError` gives a message for every `STACK_*` code. `STACK_PARTIAL` names
  `details.failed_services`. `STACK_RUNNING` names `details.stacks`.

**Menu** (`ProjectRow`):
- A project with stacks gets a `Stacks…` row after `Services…`. Its title counts the running stacks,
  e.g. "Stacks (1 running)". A project with none has no row. The project's dot still shows the dev
  container only.
- While any of the project's stacks runs, `Stop` gains a sibling, `Stop with stacks`, which calls
  `down --stacks`. Plain `Stop` keeps the CLI default and leaves the stacks running.

**`StacksPanel`** (**MANUAL: new Swift file**) has one row per stack, from `status`:
- A state dot. `partial` lists the failed services as help.
- A `linked` badge.
- Each port, with its host port click-to-copy. `status` gives a stack port no connection hint, and the
  app composes none.
- `Start`/`Stop`.
- `Link`/`Unlink`. It is disabled with a reason while the stack or the dev container runs: "Stop
  `<x>` to change the link; it applies at the next start."
- `Remove…`. Its confirmation names the stack and says its data stays in Reclaim disk. A linked stack
  is disabled with a reason while the dev container runs.

`STACK_PARTIAL` is a failure, not a notice (§13). Its banner names the failed services, and the
row keeps showing them from `status` while the stack stays partial. No disabled reason is invented beyond what `status` shows. Anything else is a CLI
refusal, relayed verbatim.

**Close all & eject** (§10). The app never passes `--stacks` unasked. On `STACK_RUNNING`,
`EjectPanel` names `details.stacks` and offers `Stop stacks & close all`, or `Stop stacks & eject`
(also for `--all`). This is consent, as with `Stop Docker & eject`. The success notice lists
`stopped_stacks` when there are any.

**Other panels:**
- `ClonePanel` disables `--with-content` with a reason while a stack of the source runs. Its
  success notice names `stacks_skipped`.
- `MovePanel` disables `Move` with a reason while a stack runs.
- `Delete…`'s confirmation says the project's stacks are removed with it. `PROJECT_HAS_DATA`
  already counts their data.

**Specs:** `app-spec.md` §2 (responsibilities), §5 (menu), a new §6.1 (Stacks panel), §8.1, §8.2,
§10 and §15.

**Non-goals:**
- `stack add`/`update` and `stack list` (status already carries it).
- Logs, per-service controls, and `up --stacks`.
- Warning that a linked stack is not isolation. That is the CLI's text and the owner's choice.

**Done-check:** `test/app-models.test.ts` and `test/app-done-check.sh`:
- `MIRRORS` rows for `status` `$defs/project` `stacks` items, `stack-up`, `stack-down`, `stack-link`
  and `stack-remove`, in both directions.
- Every `STACK_*` code in `errors.ts` has a Swift case.
- `StacksPanel.swift` exists, spawns no `Process`, and calls only `store.stack*` → `client.stack*`.
- `MenuPanel` has `.stacks(project:)`. `ProjectRow` offers `Stacks…` only when `stacks` is non-empty.
- `stacks: true` reaches `downAll`/`eject` only from the `STACK_RUNNING` branch of `EjectPanel`,
  and `down` only from `Stop with stacks`.
- `Link`/`Unlink` and the `Move`/`--with-content` controls carry a disabled reason while the
  relevant container runs.
- `bardolier status --json` for a fixture project with a stack validates from the app sandbox.
