# Phase 50 — Drop the `ios` and `android` archetypes and images

**Decided** in `INTENT.md` (Native apps, 2026-12-09). The archetype and `base_image` enums are
part of the `project.yml` format, which is why the decision had to land there first.

**Goal:** bardolier stops offering containers for native apps, because native apps are built on
the host laptop.
- `bardolier-ios` can only edit, run swiftlint and run Foundation-only tests, because Linux Swift
  has no UIKit or SwiftUI.
- `bardolier-and` runs emulated as amd64, because Google ships aapt2 for x86_64 Linux only. It
  also can't reach an emulator.

Two alternatives were rejected on 2026-12-09: a macOS VM (Virtualization.framework or Tart) and a
native arm64 Android image. As of that date, no project uses either archetype and neither image
is built.

**Model:**
- `cli/src/model/archetype.ts` becomes `ARCHETYPES = web | library`, `BASE_IMAGES =
  bardolier-web`.
- A manifest that still says `ios` or `android`, or names `bardolier-ios` or `bardolier-and`,
  fails validation. The error names the field and suggests `library`. Nothing converts it
  silently. The same applies to the root index.

**Removals:**
- `cli/images/bardolier-ios/` and `cli/images/bardolier-and/`.
- In `cli/src/images.ts`: the `linux/amd64` platform pin and the `bardolier-gradle-cache` entry in
  `IMAGE_CACHE`. Also remove their uses in `build`, `up`, `update`, `compose.ts` and `volumes.ts`.
  The platform plumbing goes completely, because no image needs a pin any more.
- `scaffold.ts`: the per-archetype `BOUNDARY` text, and the `TOOL_LABEL`/`BASE_OS` entries for
  Swift, SwiftLint, JDK, Gradle and the Android platform.
- The `doctor` base-image list, including `test/fixtures/doctor.example.json`.

**Schemas and app:**
- These schemas carry the enum and must change: `project`, `new`, `adopt`, `clone`, `list`,
  `status`, `build` and `root-index`.
- In `BardolierModels.swift`, the archetype enum drops the two cases.
- **MANUAL:** rebuild the app (`npm run setup:app`).

**Docs:**
- cli-spec: §4.3, the shared toolchain caches paragraph and §6 Images.
- app-spec: wherever it lists archetypes.
- Migration guide: remove the `ios`/`android` branches. A native repo becomes `library` (for
  editing only) or stays on the host.
- CONTRIBUTING.md and CLAUDE.md: remove the Android/Gradle half of the environment boundary.
  CLAUDE.md shrinks.

**Tests:**
- Update these suites: `images` (both the suite and the done-check), `compose`, `layout`,
  `update`, `contracts`, `deps`, `lifecycle`, `status`, `naming-done-check` and
  `agent-done-check`.
- Add one case: a manifest with `archetype: ios` fails with the new error.

**Done-check:**
- Outside `docs/development/archive/`, `docs/development/phases/` and
  `docs/development/retrospective.md`, `git grep -i -E 'bardolier-(ios|and)|gradle|android'`
  finds nothing. About 44 files match today.
- `npm run typecheck` passes.
- `regression.sh` passes. Its Docker legs need the owner's go-ahead first.
