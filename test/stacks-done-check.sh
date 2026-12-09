#!/usr/bin/env bash
# Hosted compose stacks (§6 Stacks, phases 43-44): add → up → down-all --stacks →
# move → update → up → link → remove → add → delete, across two temp roots,
# against the real daemon, ending with Docker exactly as it started. Each INTENT
# invariant the phases could break is asserted by name.
#
#   bash test/stacks-done-check.sh
#   BARDOLIER_SKIP_DOCKER=1 …    skip (validation is covered by test/stacks.test.ts)
#   VERBOSE=1 …                  print every passing line
set -uo pipefail

source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
sandbox

head "Stacks against the real daemon"
if ! docker_ready; then summary "Stacks"; exit 0; fi
# `down-all` below removes every running `bardolier-*` container the sandbox doesn't name.
if host_bardolier_running; then
  skip "bardolier containers are running on this host — skipping so down-all cannot remove them"
  summary "Stacks"; exit 0
fi

PROJECT=bardolier_demo-prod
BASE=busybox:1.36.1
LINK="${PROJECT}_link"
CACHE=bardolier-uv-cache
cleanup() {
  docker rm -f bardolier-demo >/dev/null 2>&1 || true
  for p in "$PROJECT" bardolier_demo-again; do docker compose -p "$p" down --remove-orphans --rmi local >/dev/null 2>&1 || true; done
  docker network rm "$LINK" >/dev/null 2>&1 || true
  sandbox_cleanup
}
trap cleanup EXIT

snapshot() { # containers, volumes, networks and images, one sorted list
  { docker ps -a --format 'c {{.Names}}'; docker volume ls --format 'v {{.Name}}'
    docker network ls --format 'n {{.Name}}'; docker images --format 'i {{.Repository}}:{{.Tag}} {{.ID}}'; } | sort
}
HAD_BASE=0; docker image inspect "$BASE" >/dev/null 2>&1 && HAD_BASE=1
HAD_CACHE=0; docker volume inspect "$CACHE" >/dev/null 2>&1 && HAD_CACHE=1
# Two roots, so `move` has somewhere to go.
ROOT_B="$TMP/ssd2/claude-projects"; mkdir -p "$ROOT_B"
unset BARDOLIER_ROOT
printf 'roots:\n  - { name: a, path: "%s" }\n  - { name: b, path: "%s" }\n' "$MOUNTED" "$ROOT_B" > "$BARDOLIER_CONFIG"
BEFORE="$(snapshot)"
VOLUMES_BEFORE="$(docker volume ls -q | sort)"

$BARDOLIER new demo --archetype library >/dev/null
APP="$MOUNTED/demo/work/repo/app"
mkdir -p "$APP" "$TMP/src"
printf 'FROM %s\nVOLUME /cache\nCMD ["httpd", "-f", "-p", "8080", "-h", "/cache"]\n' "$BASE" > "$APP/Dockerfile"
cat > "$TMP/src/compose.yml" <<EOF
# the owner's file, never edited
services:
  db:
    image: $BASE
    command: ["sh", "-c", "while true; do sleep 1; done"]
    container_name: fixed-db
    volumes:
      - data:/data
  web:
    build: ./app
    ports:
      - "127.0.0.1:18080:8080"
volumes:
  data:
EOF
STORED="$MOUNTED/demo/stacks/prod"

# ── add ───────────────────────────────────────────────────────────────────────
ADD="$($BARDOLIER stack add demo prod --file "$TMP/src/compose.yml" --project-dir repo --json)" || bad "stack add exited non-zero"
schema_assert stack-add "$ADD" && ok "stack add --json matches stack-add.schema.json" || bad "stack add output does not match its schema"
PORT="$(json_value "$ADD" 'd.ports[0].host_port')"
json_assert "$ADD" "d.ports.length === 1 && d.ports[0].service === 'web' && d.ports[0].host_port >= 18080" \
  && ok "the published port is allocated from the owner's 18080 upward ($PORT)" || bad "stack add allocated the wrong ports"
json_assert "$ADD" "d.work_reads.some((p) => p.endsWith('/work/repo/app'))" \
  && ok "the build context under work/ is listed as readable by the agent" || bad "work_reads does not name the build context"
cmp -s "$TMP/src/compose.yml" "$STORED/compose.yml" \
  && ok "INTENT 7: compose.yml is byte-identical to the input" || bad "the stored compose.yml differs from the input"

# ── up ────────────────────────────────────────────────────────────────────────
UP="$($BARDOLIER stack up demo prod --json)" || bad "stack up exited non-zero: $UP"
schema_assert stack-up "$UP" && ok "stack up --json matches stack-up.schema.json" || bad "stack up output does not match its schema"
json_assert "$UP" "d.state === 'running'" && ok "the stack is running" || bad "stack up did not report running"
tcp_connect "$PORT" && ok "the allocated port $PORT answers" || bad "nothing answers on port $PORT"
docker ps --format '{{.Names}}' | grep -qx fixed-db \
  && bad "the owner's container_name survived" || ok "container_name is reset: containers are attributed by -p"
[ -d "$STORED/volumes/data" ] && [ -d "$STORED/volumes/_paths/web/cache" ] \
  && ok "the named volume and the built image's inherited VOLUME are bound under the stack" || bad "volumes/ is missing a bind"
[ "$(docker volume ls -q | sort)" = "$VOLUMES_BEFORE" ] \
  && ok "INTENT 1: no new volume in \`docker volume ls\`" || bad "a Docker volume was created"
STATUS="$($BARDOLIER status demo --json)"
schema_assert status "$STATUS" && json_assert "$STATUS" "d.projects[0].stacks[0].state === 'running'" \
  && ok "status reports the stack running" || bad "status does not report the stack"
docker exec "${PROJECT}-db-1" sh -c 'echo kept > /data/marker' || bad "could not write into the stack"
MOVE="$($BARDOLIER move demo --root b --json 2>/dev/null)"
json_assert "$MOVE" "d.error.code === 'STACK_RUNNING'" \
  && ok "move refuses while a stack runs" || bad "move did not refuse STACK_RUNNING: $MOVE"

# ── down-all --stacks, stack down, move ───────────────────────────────────────
DOWNALL="$($BARDOLIER down-all --json 2>/dev/null)"
json_assert "$DOWNALL" "d.error.code === 'STACK_RUNNING' && d.error.details.stacks[0] === 'demo/prod'" \
  && ok "down-all refuses while the stack runs, naming it" || bad "down-all did not refuse STACK_RUNNING"
DOWNALL="$($BARDOLIER down-all --stacks --json)" || bad "down-all --stacks exited non-zero"
schema_assert down-all "$DOWNALL" && json_assert "$DOWNALL" "d.stopped_stacks.length === 1 && d.stopped_stacks[0] === 'demo/prod'" \
  && ok "down-all --stacks stops the stack and says so" || bad "down-all --stacks did not stop the stack: $DOWNALL"
[ "$(cat "$STORED/volumes/data/marker" 2>/dev/null)" = "kept" ] \
  && ok "INTENT 5: data survives down-all --stacks, on the root" || bad "the stack's data did not survive"
DOWN="$($BARDOLIER stack down demo prod --json)" || bad "stack down exited non-zero"
schema_assert stack-down "$DOWN" && json_assert "$DOWN" "d.already_stopped" \
  && ok "stack down --json matches its schema; the stack was already stopped" || bad "stack down output is wrong: $DOWN"

$BARDOLIER move demo --root b --json >/dev/null || bad "move exited non-zero"
STORED="$ROOT_B/demo/stacks/prod"
[ "$(cat "$STORED/volumes/data/marker" 2>/dev/null)" = "kept" ] \
  && ok "move carries the stack and its data to the other root" || bad "the stack did not move with its project"

# ── update, up ────────────────────────────────────────────────────────────────

sed 's|      - "127.0.0.1:18080:8080"|      - "127.0.0.1:18080:8080"\n      - "18090:8090"|' "$TMP/src/compose.yml" > "$TMP/src/compose2.yml"
UPDATE="$($BARDOLIER stack update demo prod --file "$TMP/src/compose2.yml" --force --json)" || bad "stack update exited non-zero"
schema_assert stack-update "$UPDATE" && ok "stack update --json matches stack-update.schema.json" || bad "stack update output does not match its schema"
json_assert "$UPDATE" "d.ports.find((p) => p.container_port === 8080).host_port === $PORT && d.added_ports.length === 1" \
  && ok "INTENT 4: the existing port is unchanged across update; the new one is allocated" || bad "update moved a port"
cmp -s "$TMP/src/compose2.yml" "$STORED/compose.yml" \
  && ok "INTENT 7: the updated compose.yml is byte-identical to its input" || bad "the stored compose.yml differs after update"

$BARDOLIER stack up demo prod >/dev/null || bad "the second stack up failed"
[ "$(docker exec "${PROJECT}-db-1" cat /data/marker 2>/dev/null)" = "kept" ] \
  && ok "the data is back after down → move → up" || bad "the data did not come back"
tcp_connect "$PORT" && ok "INTENT 4: the port survives move and update ($PORT)" || bad "nothing answers on $PORT after move"
[ "$(docker volume ls -q | sort)" = "$VOLUMES_BEFORE" ] \
  && ok "INTENT 1: still no new volume after the second up" || bad "the second up created a volume"
DOWN="$($BARDOLIER down demo --stacks --no-handoff --json)" || bad "down --stacks exited non-zero"
schema_assert down "$DOWN" && json_assert "$DOWN" "d.stopped_stacks[0] === 'demo/prod'" \
  && ok "down --stacks stops the project's stack" || bad "down --stacks did not stop the stack: $DOWN"

# ── link (needs the base image for a dev container) ───────────────────────────
resolves() { docker exec bardolier-demo getent hosts web >/dev/null 2>&1; }
if docker image inspect bardolier-web:latest >/dev/null 2>&1; then
  LINKED="$($BARDOLIER stack link demo prod --json)" || bad "stack link exited non-zero"
  schema_assert stack-link "$LINKED" && ok "stack link --json matches stack-link.schema.json" || bad "stack link output does not match its schema"
  $BARDOLIER up demo --no-shell >/dev/null || bad "up of a linked project failed"
  $BARDOLIER stack up demo prod >/dev/null || bad "stack up of a linked stack failed"
  resolves && ok "linked: the dev container resolves the stack's \`web\` by name" || bad "the dev container cannot resolve web"
  $BARDOLIER down demo --stacks --no-handoff >/dev/null || bad "down --stacks failed"
  $BARDOLIER stack link demo prod --off >/dev/null || bad "stack link --off failed"
  docker network inspect "$LINK" >/dev/null 2>&1 && bad "the link network outlived --off" || ok "link --off removes the network"
  $BARDOLIER up demo --no-shell >/dev/null && $BARDOLIER stack up demo prod >/dev/null || bad "up after unlinking failed"
  resolves && bad "unlinked, the dev container still resolves web" || ok "unlinked: the dev container no longer resolves web"
  $BARDOLIER down demo --stacks --no-handoff >/dev/null || bad "down --stacks failed"
else
  skip "no bardolier-web:latest — skipping the link leg (\`bardolier build --archetype web\`)"
fi

# ── remove ────────────────────────────────────────────────────────────────────
REMOVE="$($BARDOLIER stack remove demo prod --json)" || bad "stack remove exited non-zero"
schema_assert stack-remove "$REMOVE" && ok "stack remove --json matches stack-remove.schema.json" || bad "stack remove output does not match its schema"
[ "$(cat "$STORED/volumes/data/marker" 2>/dev/null)" = "kept" ] && [ ! -e "$STORED/compose.yml" ] \
  && ok "INTENT 3: remove keeps volumes/ and drops the definition" || bad "remove lost the data or kept the definition"
[ "$(manifest_field demo "Object.keys(m.stacks ?? {}).length" "$ROOT_B")" = "0" ] \
  && ok "the manifest no longer holds the stack or its ports" || bad "project.yml still records the stack"
json_assert "$($BARDOLIER volumes orphaned --json)" "d.orphaned.some((o) => o.name === 'demo/stacks/prod')" \
  && ok "volumes orphaned reports demo/stacks/prod" || bad "the kept volumes/ is not reported as an orphan"

# ── delete takes a live stack out of Docker ───────────────────────────────────
$BARDOLIER stack add demo again --file "$TMP/src/compose.yml" --project-dir repo >/dev/null || bad "the second stack add failed"
$BARDOLIER stack link demo again >/dev/null || bad "linking the second stack failed"
$BARDOLIER stack up demo again >/dev/null || bad "the second stack's up failed"
DELETE="$($BARDOLIER delete demo --force --json 2>/dev/null)"
json_assert "$DELETE" "d.error.code === 'PROJECT_HAS_DATA'" \
  && ok "INTENT 3: delete refuses while a stack's volumes/ holds data" || bad "delete did not refuse PROJECT_HAS_DATA: $DELETE"
$BARDOLIER delete demo --force --purge --json >/dev/null || bad "delete --purge exited non-zero"
[ ! -e "$ROOT_B/demo" ] && ok "delete --purge removes the project and its stacks" || bad "the project folder survived delete"

# The fixture's base image was this check's to pull; put back one the machine already had.
[ "$HAD_BASE" = "1" ] && docker pull -q "$BASE" >/dev/null 2>&1
# The shared toolchain cache is `up`'s to create and is kept on purpose; drop one this check made.
[ "$HAD_CACHE" = "0" ] && docker volume rm "$CACHE" >/dev/null 2>&1
[ "$(snapshot)" = "$BEFORE" ] \
  && ok "Docker's containers, volumes, networks and images match the start" || bad "Docker differs from the start: $(diff <(echo "$BEFORE") <(snapshot) | grep '^[<>]' | head -5 | tr '\n' ' ')"

summary "Stacks"
