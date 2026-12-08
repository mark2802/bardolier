#!/usr/bin/env bash
# Hosted compose stacks (§6 Stacks, phase 43): add → up → down → update → up →
# remove on a temp root, against the real daemon, ending with Docker exactly as
# it started. Each INTENT invariant the phase could break is asserted by name.
#
#   bash test/stacks-done-check.sh
#   BARDOLIER_SKIP_DOCKER=1 …    skip (validation is covered by test/stacks.test.ts)
#   VERBOSE=1 …                  print every passing line
set -uo pipefail

source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
sandbox

head "Stacks against the real daemon"
if ! docker_ready; then summary "Stacks"; exit 0; fi

PROJECT=bardolier_demo-prod
BASE=busybox:1.36.1
cleanup() {
  docker compose -p "$PROJECT" down --remove-orphans --rmi local >/dev/null 2>&1 || true
  sandbox_cleanup
}
trap cleanup EXIT

snapshot() { # containers, volumes, networks and images, one sorted list
  { docker ps -a --format 'c {{.Names}}'; docker volume ls --format 'v {{.Name}}'
    docker network ls --format 'n {{.Name}}'; docker images --format 'i {{.Repository}}:{{.Tag}} {{.ID}}'; } | sort
}
HAD_BASE=0; docker image inspect "$BASE" >/dev/null 2>&1 && HAD_BASE=1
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
DELETE="$($BARDOLIER delete demo --force --purge --json 2>/dev/null)"
json_assert "$DELETE" "d.error.code === 'PROJECT_HAS_STACKS'" \
  && ok "delete refuses a project with stacks (until phase 44)" || bad "delete did not refuse PROJECT_HAS_STACKS"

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
DOWNALL="$($BARDOLIER down-all --json 2>/dev/null)"
json_assert "$DOWNALL" "d.error.code === 'STACK_RUNNING' && d.error.details.stacks[0] === 'demo/prod'" \
  && ok "down-all refuses while the stack runs, naming it (until phase 44)" || bad "down-all did not refuse STACK_RUNNING"

docker exec "${PROJECT}-db-1" sh -c 'echo kept > /data/marker' || bad "could not write into the stack"

# ── down, update, up ──────────────────────────────────────────────────────────
DOWN="$($BARDOLIER stack down demo prod --json)" || bad "stack down exited non-zero"
schema_assert stack-down "$DOWN" && ok "stack down --json matches stack-down.schema.json" || bad "stack down output does not match its schema"
[ "$(cat "$STORED/volumes/data/marker" 2>/dev/null)" = "kept" ] \
  && ok "INTENT 5: data survives down, on the root" || bad "the stack's data did not survive down"

sed 's|      - "127.0.0.1:18080:8080"|      - "127.0.0.1:18080:8080"\n      - "18090:8090"|' "$TMP/src/compose.yml" > "$TMP/src/compose2.yml"
UPDATE="$($BARDOLIER stack update demo prod --file "$TMP/src/compose2.yml" --force --json)" || bad "stack update exited non-zero"
schema_assert stack-update "$UPDATE" && ok "stack update --json matches stack-update.schema.json" || bad "stack update output does not match its schema"
json_assert "$UPDATE" "d.ports.find((p) => p.container_port === 8080).host_port === $PORT && d.added_ports.length === 1" \
  && ok "INTENT 4: the existing port is unchanged across update; the new one is allocated" || bad "update moved a port"
cmp -s "$TMP/src/compose2.yml" "$STORED/compose.yml" \
  && ok "INTENT 7: the updated compose.yml is byte-identical to its input" || bad "the stored compose.yml differs after update"

$BARDOLIER stack up demo prod >/dev/null || bad "the second stack up failed"
[ "$(docker exec "${PROJECT}-db-1" cat /data/marker 2>/dev/null)" = "kept" ] \
  && ok "the data is back after down → up" || bad "the data did not come back"
[ "$(docker volume ls -q | sort)" = "$VOLUMES_BEFORE" ] \
  && ok "INTENT 1: still no new volume after the second up" || bad "the second up created a volume"

# ── remove ────────────────────────────────────────────────────────────────────
REMOVE="$($BARDOLIER stack remove demo prod --json)" || bad "stack remove exited non-zero"
schema_assert stack-remove "$REMOVE" && ok "stack remove --json matches stack-remove.schema.json" || bad "stack remove output does not match its schema"
[ "$(cat "$STORED/volumes/data/marker" 2>/dev/null)" = "kept" ] && [ ! -e "$STORED/compose.yml" ] \
  && ok "INTENT 3: remove keeps volumes/ and drops the definition" || bad "remove lost the data or kept the definition"
[ "$(manifest_field demo "Object.keys(m.stacks ?? {}).length")" = "0" ] \
  && ok "the manifest no longer holds the stack or its ports" || bad "project.yml still records the stack"
json_assert "$($BARDOLIER volumes orphaned --json)" "d.orphaned.some((o) => o.name === 'demo/stacks/prod')" \
  && ok "volumes orphaned reports demo/stacks/prod" || bad "the kept volumes/ is not reported as an orphan"

# The fixture's base image was this check's to pull; put back one the machine already had.
[ "$HAD_BASE" = "1" ] && docker pull -q "$BASE" >/dev/null 2>&1
[ "$(snapshot)" = "$BEFORE" ] \
  && ok "Docker's containers, volumes, networks and images match the start" || bad "Docker differs from the start: $(diff <(echo "$BEFORE") <(snapshot) | grep '^[<>]' | head -5 | tr '\n' ' ')"

summary "Stacks"
