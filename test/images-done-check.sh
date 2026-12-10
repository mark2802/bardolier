#!/usr/bin/env bash
# The base image: the §4.3 map complete, the build-arg contract, the shared
# toolchain cache, and a real project built and tested inside it — including
# the Python half of `bardolier-web`.
#
#   bash test/images-done-check.sh
#   BARDOLIER_SKIP_DOCKER=1 …    offline assertions only
#   VERBOSE=1 …                  print every passing line
set -uo pipefail

source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
sandbox

track bardolier-pyweb
track_volume bardolier-pyweb-home

# ── 1. The §4.3 map is complete ───────────────────────────────────────────────
head "1. Every archetype has a base image (§4.3)"

if node --input-type=module -e "
  import assert from 'node:assert/strict'
  import { baseImages } from './cli/src/images.ts'
  for (const image of baseImages()) {
    assert.ok(image.dockerfile, image.image + ' has no Dockerfile')
  }
" 2>/dev/null; then
  ok "every base image has a Dockerfile on disk"
else
  bad 'a base image declared in §4.3 has no Dockerfile — build would report it unavailable'
fi

if npm test >/dev/null 2>&1; then ok "npm test — including test/images.test.ts"; else bad "npm test"; fi
if npm run typecheck >/dev/null 2>&1; then ok "npm run typecheck"; else bad "npm run typecheck"; fi

# ── 2. The images themselves ──────────────────────────────────────────────────
head "2. Base images"

if ! docker_ready; then
  summary "Images"
  exit 0
fi
ok "the Docker daemon responded"

# The host identity is the whole reason `build` exists rather than `docker build`.
HOST_UID="$(id -u)"
HOST_GID="$(id -g)"
if BUILD="$($BARDOLIER build --archetype web --json 2>/dev/null)" \
  && json_assert "$BUILD" "d.uid === $HOST_UID && d.gid === $HOST_GID"; then
  ok "build passes this Mac's uid/gid ($HOST_UID:$HOST_GID) as build args"
else
  bad "build did not report the host identity"
fi

# ── 3. Nothing in the repo attempts a host-only step ──────────────────────────
head "3. The boundary holds in the tooling too (CLAUDE.md)"

# Naming these tools in a comment is the boundary being written down; running
# one is the boundary being broken. So: strip comments first.
OFFENDERS="$(
  { find cli/src -name '*.ts'; ls cli/images/*/Dockerfile; } | while read -r file; do
    sed -e 's|//.*$||' -e 's|#.*$||' -e 's|^[[:space:]]*\*.*$||' "$file" \
      | grep -nE 'xcodebuild|xcrun|simctl' | sed "s|^|${file}:|" || true
  done
)"
if [ -n "$OFFENDERS" ]; then
  bad "something in the CLI or the images runs a host-only Xcode tool:"
  printf '%s\n' "$OFFENDERS" | sed 's/^/      /'
else
  ok "no code in the CLI or the base images invokes xcodebuild, xcrun or simctl"
fi

# ── 4. Build bardolier-web fresh, so this Dockerfile is the one running ─────────
head "4. bardolier-web, rebuilt with uv"

printf '    building bardolier-web (fast — a Node image)\n'
if $BARDOLIER build --archetype web >"$TMP/build.log" 2>&1; then
  ok "bardolier-web:latest built from cli/images/bardolier-web/Dockerfile"
else
  bad "\`bardolier build --archetype web\` failed:"
  tail -8 "$TMP/build.log" | sed 's/^/      /'
fi

# ── 5. A web project, up, with uv inside ──────────────────────────────────────
head "5. A Python API alongside the React frontend, in one dev container"

$BARDOLIER new pybits --archetype web >/dev/null || bad "\`bardolier new --archetype web\` failed"
DIR="$MOUNTED/pybits"

if grep -q "bardolier-uv-cache:/cache/uv" "$DIR/docker-compose.yml" && grep -q "external: true" "$DIR/docker-compose.yml"; then
  ok "the compose file mounts the shared uv cache as an external volume (§4.3, §9)"
else
  bad "the web project's compose file does not mount bardolier-uv-cache as an external volume"
fi

if grep -qi "proxy" "$DIR/work/pybits/docs/env.md"; then
  ok "its seeded env.md says how a second process is reached (proxy, not a second port)"
else
  bad "the seeded env.md is missing the proxy-not-a-second-port note"
fi

if $BARDOLIER up pybits --no-shell >/dev/null 2>&1; then
  ok "bardolier up pybits"
else
  bad "bardolier up pybits failed"
fi

if docker volume inspect bardolier-uv-cache >/dev/null 2>&1; then
  ok "bardolier up created the shared uv cache volume"
  ROLE="$(docker volume inspect bardolier-uv-cache --format '{{index .Labels "bardolier.role"}}' 2>/dev/null)"
  if [ "$ROLE" = "cache" ]; then
    ok "labelled bardolier.role=cache, so the orphan scan knows it belongs to no project"
  else
    bad "the cache volume is labelled '$ROLE' — the volume scan would misattribute it"
  fi
else
  bad "bardolier up did not create bardolier-uv-cache"
fi

CONTAINER="$($BARDOLIER status pybits --json 2>/dev/null | node -e "
  let s = ''
  process.stdin.on('data', (c) => (s += c)).on('end', () => {
    const d = JSON.parse(s)
    process.stdout.write(d.projects[0]?.dev_container ?? '')
  })
")"
in_c() { docker exec "$CONTAINER" bash -lc "$1"; }

if [ -n "$CONTAINER" ]; then
  if UVV="$(in_c 'uv --version 2>&1')"; then
    ok "the container has uv: $UVV"
  else
    bad "no working uv in the web container"
  fi

  if in_c 'NODE_PATH=$(npm root -g) node -e "require(\"playwright\").chromium.launch().then((b) => b.close())"' >/dev/null 2>&1; then
    ok "headless Chromium launches via the pinned Playwright"
  else
    bad "headless chromium.launch() failed in the web container"
  fi
  if in_c 'command -v xvfb-run >/dev/null && NODE_PATH=$(npm root -g) xvfb-run -a node -e "require(\"playwright\").chromium.launch({ headless: false }).then((b) => b.close())"' >/dev/null 2>&1; then
    ok "headed Chromium launches under xvfb-run"
  else
    bad "headed chromium (xvfb-run) failed in the web container"
  fi

  # Phase 47: trixie, Node 26, Corepack, the PGDG source, ~/.local/bin last on PATH.
  # sh -c, not in_c: Debian's /etc/profile resets PATH for `bash -l`, dropping npm-global.
  in_sh() { docker exec "$CONTAINER" sh -c "$1"; }
  pin() { sed -n "s/^ARG $1=//p" cli/images/bardolier-web/Dockerfile; }
  in_sh '. /etc/os-release && [ "$VERSION_CODENAME" = trixie ]' && ok "the web base is Debian trixie" || bad "/etc/os-release is not trixie"
  NODEV="$(in_sh 'node --version' 2>&1)"
  case "$NODEV" in v26.*) ok "node is $NODEV" ;; *) bad "node is '$NODEV', not v26.x" ;; esac
  COREV="$(in_sh 'corepack --version' 2>&1)"
  [ "$COREV" = "$(pin COREPACK_VERSION)" ] && ok "corepack is the pin, $COREV" || bad "corepack is '$COREV', not $(pin COREPACK_VERSION)"
  PWV="$(in_sh 'playwright --version' 2>&1)"
  [ "$PWV" = "Version $(pin PLAYWRIGHT_VERSION)" ] && ok "playwright is the pin ($PWV)" || bad "playwright is '$PWV', not $(pin PLAYWRIGHT_VERSION)"
  if in_sh 'mkdir -p /work/pm && cd /work/pm && echo "{\"packageManager\":\"pnpm@10.24.0\"}" > package.json && pnpm --version' 2>&1 | grep -qx '10.24.0'; then
    ok "pnpm resolves from a packageManager field, with no prompt"
  else
    bad "pnpm did not resolve from packageManager: pnpm@10.24.0"
  fi
  in_sh 'test -d "$HOME/.cache/node/corepack"' && ok "Corepack's download landed in \$HOME" || bad "no Corepack cache under \$HOME"
  in_sh '! command -v psql' >/dev/null 2>&1 && ok "no psql in the base" || bad "psql is installed in the base image"
  # Captured first: under pipefail, grep -q closing the pipe early would fail the pipeline.
  POLICY="$(docker run --rm -u 0 --entrypoint sh bardolier-web:latest -c 'apt-get update -qq >/dev/null && apt-cache policy postgresql-client-18' 2>&1)"
  if grep -q 'apt.postgresql.org.*trixie-pgdg' <<<"$POLICY"; then
    ok "postgresql-client-18 has a PGDG candidate"
  else
    bad "postgresql-client-18 has no candidate from trixie-pgdg"
  fi
  docker exec "$CONTAINER" sh -c 'mkdir -p "$HOME/.local/bin" && printf "#!/bin/sh\necho local-ok\n" > "$HOME/.local/bin/p47-tool" && chmod +x "$HOME/.local/bin/p47-tool" && cp "$HOME/.local/bin/p47-tool" "$HOME/.local/bin/claude"'
  [ "$(docker exec "$CONTAINER" sh -c p47-tool 2>&1)" = local-ok ] && ok "a tool in \$HOME/.local/bin runs from docker exec … sh -c" || bad "\$HOME/.local/bin is not on PATH for sh -c"
  CLAUDE_AT="$(docker exec "$CONTAINER" sh -c 'command -v claude' 2>&1)"
  [ "$CLAUDE_AT" = /usr/local/bin/claude ] && ok "the image's claude wins over a copy in \$HOME/.local/bin" || bad "command -v claude is '$CLAUDE_AT'"
  docker exec "$CONTAINER" sh -c 'rm -f "$HOME/.local/bin/p47-tool" "$HOME/.local/bin/claude"; rm -rf /work/pm'

  # Phase 51: the bundled status line, fed the JSON Claude Code sends, in a git fixture.
  SL_OUT="$(docker exec "$CONTAINER" sh -c 'rm -rf /tmp/p51 && git init -q -b p51-branch /tmp/p51 \
    && printf "%s" "{\"model\":{\"display_name\":\"P51Model\"},\"workspace\":{\"current_dir\":\"/tmp/p51\"},\"context_window\":{\"used_percentage\":42}}" \
    | /usr/local/share/bardolier/statusline.sh; rm -rf /tmp/p51' 2>&1)"
  case "$SL_OUT" in
    *P51Model*ctx:42%*) [[ "$SL_OUT" == *p51-branch* ]] && ok "the status line shows model, branch and ctx:" || bad "status line has no branch: $SL_OUT" ;;
    *) bad "the status line script printed: $SL_OUT" ;;
  esac

  # zsh really starts for the dev user (the argv tests only compare strings).
  if in_c 'test ! -e ~/.zshrc'; then
    ZSH_OUT="$(docker exec "$CONTAINER" zsh -ic 'print -r -- "$(id -u):$ZSH:${+functions[omz]}"' </dev/null 2>&1)"
    case "$ZSH_OUT" in
      *newuser*|*"configuration function"*|*"This is the Z Shell"*) bad "zsh showed its first-run menu: $ZSH_OUT" ;;
      0:*) bad "zsh ran as root, not the dev user: $ZSH_OUT" ;;
      *:/usr/local/share/oh-my-zsh:1) ok "zsh starts for the dev user with oh-my-zsh loaded, no first-run menu" ;;
      *) bad "zsh did not load oh-my-zsh: $ZSH_OUT" ;;
    esac
    in_c 'test -e ~/.zshrc' && ok "the first zsh creates ~/.zshrc" || bad "~/.zshrc was not created"
    AUDIT="$(docker exec "$CONTAINER" zsh -ic compaudit </dev/null 2>&1)"
    [ -z "$AUDIT" ] && ok "compaudit is silent (no insecure completion directories)" || bad "compaudit reported: $AUDIT"
  else
    skip "~/.zshrc already exists — cannot show the first-run behaviour"
  fi

  if [ "${PHASE11_QUICK:-0}" = "1" ]; then
    skip "PHASE11_QUICK=1 — skipped uv python install and the offline-cache proof"
  else
    printf '    uv python install 3.12 (first run downloads an interpreter)\n'
    if in_c 'uv python install 3.12 >/dev/null 2>&1 && uv run --python 3.12 python3 -c "print(2 + 2)"' \
        >"$TMP/uv-python.log" 2>&1 && grep -q '^4$' "$TMP/uv-python.log"; then
      ok "uv python install + uv run actually execute Python 3.12"
    else
      bad "uv python install/run failed:"
      tail -5 "$TMP/uv-python.log" | sed 's/^/      /'
    fi

    if in_c 'test -n "$(find /cache/uv/python -mindepth 1 -maxdepth 1 2>/dev/null)"'; then
      ok "the managed Python interpreter landed in the shared volume, not under /work"
    else
      bad "UV_PYTHON_INSTALL_DIR holds nothing — the interpreter is not where the volume is"
    fi

    if in_c 'cd /work && uv venv >/dev/null 2>&1 && uv pip install --python .venv six >/dev/null 2>&1'; then
      ok "a project venv installs a real package via uv"
    else
      bad "uv venv / uv pip install failed in the container"
    fi

    if in_c 'test -n "$(find /cache/uv -maxdepth 1 -name "*.lock" -o -maxdepth 2 -type d -name wheels 2>/dev/null)"' \
        || in_c 'du -sh /cache/uv 2>/dev/null | grep -qv "^0"'; then
      ok "the wheel cache is populated in the shared volume"
    else
      bad "/cache/uv looks empty after a real install"
    fi

    # The offline proof: a second, unrelated project reuses the warm cache.
    $BARDOLIER new pybits2 --archetype web >/dev/null || bad "second \`bardolier new\` failed"
    $BARDOLIER up pybits2 --no-shell >/dev/null 2>&1 || bad "bardolier up pybits2 failed"
    CONTAINER2="$($BARDOLIER status pybits2 --json 2>/dev/null | node -e "
      let s = ''
      process.stdin.on('data', (c) => (s += c)).on('end', () => {
        const d = JSON.parse(s)
        process.stdout.write(d.projects[0]?.dev_container ?? '')
      })
    ")"
    if [ -n "$CONTAINER2" ] && docker exec "$CONTAINER2" bash -lc \
        'cd /work && uv venv >/dev/null 2>&1 && uv pip install --python .venv --offline six >/dev/null 2>&1'; then
      ok "a second, unrelated project installs the same package --offline: the cache is shared"
    else
      bad "the second project could not install six --offline — the cache did not carry over"
    fi
    $BARDOLIER down pybits2 >/dev/null 2>&1 || true
    $BARDOLIER delete pybits2 --force >/dev/null 2>&1 || true
  fi
fi

$BARDOLIER down pybits >/dev/null 2>&1 || true

# Phase 47: the package sets existing projects declare build on the new base.
# postgresql-client-18 alone first: with the plain metapackage beside it,
# pg_wrapper would run PGDG's newest major instead.
DERIVED_TAGS=()
derived() { # derived <label> <package...> — declare, up, and say whether it built
  local label="$1"; shift
  if $BARDOLIER deps add pybits "$@" >/dev/null 2>&1 && $BARDOLIER up pybits --no-shell >"$TMP/derived.log" 2>&1; then
    ok "a derived image of $label builds on the new base"
    DERIVED_TAGS+=("$(docker inspect -f '{{.Config.Image}}' "$CONTAINER" 2>/dev/null)")
  else
    bad "the derived image of $label did not build:"
    tail -5 "$TMP/derived.log" | sed 's/^/      /'
    return 1
  fi
}
if derived "postgresql-client-18" postgresql-client-18; then
  PGD="$(docker exec "$CONTAINER" pg_dump --version 2>&1)"
  case "$PGD" in *" 18."*) ok "pg_dump is 18: $PGD" ;; *) bad "pg_dump --version is '$PGD', not 18" ;; esac
fi
$BARDOLIER down pybits >/dev/null 2>&1 || true
$BARDOLIER deps remove pybits postgresql-client-18 >/dev/null 2>&1 || bad "deps remove pybits failed"
if [ "${IMAGES_QUICK:-0}" = "1" ]; then
  skip "IMAGES_QUICK=1 — skipped the existing projects' package sets (chromium is large)"
else
  derived "16fit's and cookiegate's sets" postgresql-client chromium python3 python3-pip
  $BARDOLIER down pybits >/dev/null 2>&1 || true
  $BARDOLIER deps remove pybits postgresql-client chromium python3 python3-pip >/dev/null 2>&1 || bad "deps remove pybits failed"
fi

# Derived images are gigabytes each and nothing reuses this check's.
if [ "${#DERIVED_TAGS[@]}" -gt 0 ]; then docker rmi "${DERIVED_TAGS[@]}" >/dev/null 2>&1 || true; fi

# ── 6. `update` (phase 41) ────────────────────────────────────────────────────
head "6. update: a running project keeps its image, the next start takes the new one"

if [ "${IMAGES_QUICK:-0}" = "1" ]; then
  skip "IMAGES_QUICK=1 — skipped \`update\` (a --no-cache rebuild of every base image built here)"
else
  $BARDOLIER up pybits --no-shell >/dev/null 2>&1 || bad "\`up pybits\` failed before the update"
  printf '    updating (--pull --no-cache: every base image built on this machine)\n'
  if UPDATE="$($BARDOLIER update --json 2>"$TMP/update.err")"; then
    schema_assert update "$UPDATE" && ok "update --json validates against update.schema.json" || bad "update output does not match its schema"
    json_assert "$UPDATE" "d.bases.find((b) => b.image === 'bardolier-web').status === 'updated'" \
      && ok "bardolier-web was rebuilt" || bad "bardolier-web was not rebuilt: $UPDATE"
  else
    bad "\`bardolier update\` failed:"
    tail -8 "$TMP/update.err" | sed 's/^/      /'
  fi

  STATUS="$($BARDOLIER status pybits --json)"
  json_assert "$STATUS" "d.projects[0].update_pending === true" \
    && ok "the running project is update_pending, and was not restarted" || bad "pybits should be update_pending after update"

  CHECK="$($BARDOLIER update --check --json)"
  schema_assert update-check "$CHECK" || bad "update --check output does not match its schema"
  WANT="$(node -e "const d = JSON.parse(process.argv[1]); process.stdout.write(d.images.find((i) => i.image === 'bardolier-web').claude_code_version ?? '')" "$CHECK")"
  GOT="$(docker run --rm bardolier-web:latest claude --version 2>"$TMP/version.err")"
  CODE=$?
  case "$GOT" in
    "$WANT"*) ok "a fresh container runs the Claude Code update --check reports ($WANT)" ;;
    *)
      bad "update --check says $WANT, the image runs ${GOT:-nothing} (exit $CODE):"
      tail -8 "$TMP/version.err" | sed 's/^/      /'
      ;;
  esac

  $BARDOLIER down pybits >/dev/null 2>&1 || true
  $BARDOLIER up pybits --no-shell >/dev/null 2>&1 || bad "\`up pybits\` failed after the update"
  STATUS="$($BARDOLIER status pybits --json)"
  json_assert "$STATUS" "d.projects[0].update_pending === false" \
    && ok "after down and up it runs the refreshed image" || bad "pybits is still update_pending after down + up"
  $BARDOLIER down pybits >/dev/null 2>&1 || true
fi

# ── Summary ───────────────────────────────────────────────────────────────────
summary "Images"
