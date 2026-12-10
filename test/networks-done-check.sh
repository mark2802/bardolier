#!/usr/bin/env bash
# Joined outside networks (§6 Networks, phase 49) against the real daemon: `up`
# creates `bdlrtest-data` as recorded, names resolve both ways on it, the
# internet stays reachable, no path removes it, and a mismatch stops `up`.
# Unit coverage is test/networks.test.ts.
#
#   bash test/networks-done-check.sh
#   BARDOLIER_SKIP_DOCKER=1 …    skip
#   VERBOSE=1 …                  print every passing line
set -uo pipefail

source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
sandbox
# `teardown` removes its config directory whole; keep the root out of it.
export BARDOLIER_CONFIG="$TMP/cfg/config.yml"
mkdir -p "$TMP/cfg"

head "Joined networks against the real daemon"
if ! docker_ready; then summary "Networks"; exit 0; fi
# `teardown` below runs `down-all`, which removes every running `bardolier-*` container.
if host_bardolier_running; then
  skip "bardolier containers are running on this host — skipping so down-all cannot remove them"
  summary "Networks"; exit 0
fi
ensure_image bardolier-web

NET=bdlrtest-data
SUBNET=10.250.99.0/24
PEER=bdlrtest-peer
if docker network inspect "$NET" >/dev/null 2>&1; then bad "$NET already exists — remove it and rerun"; summary "Networks"; exit 1; fi
cleanup() {
  docker rm -f "$PEER" bardolier-netcheck bardolier-netmm >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  sandbox_cleanup
}
trap cleanup EXIT

$BARDOLIER new netcheck --archetype library >/dev/null
OUT="$($BARDOLIER network join netcheck "$NET" --internal --subnet "$SUBNET" --alias dev-netcheck --json)"
schema_assert network-join "$OUT" && ok "network join --json matches its schema" || bad "network join output: $OUT"

if $BARDOLIER up netcheck --no-shell --json >/dev/null 2>&1; then ok "up with a joined network"; else bad "up failed"; fi
[ "$(docker network inspect -f '{{.Internal}}' "$NET" 2>/dev/null)" = "true" ] && ok "Internal=true" || bad "$NET is not internal"
[ "$(docker network inspect -f '{{range .IPAM.Config}}{{.Subnet}}{{end}}' "$NET" 2>/dev/null)" = "$SUBNET" ] && ok "subnet $SUBNET" || bad "$NET subnet differs"
[ -z "$(docker network inspect -f '{{range $k, $v := .Labels}}{{$k}}{{end}}' "$NET" 2>/dev/null)" ] && ok "created with no labels" || bad "$NET carries labels"

docker run -d --name "$PEER" --network "$NET" bardolier-web:latest sleep infinity >/dev/null
docker exec bardolier-netcheck getent hosts "$PEER" >/dev/null 2>&1 && ok "dev resolves $PEER by name" || bad "dev cannot resolve $PEER"
docker exec "$PEER" getent hosts dev-netcheck >/dev/null 2>&1 && ok "a second container resolves the alias dev-netcheck" || bad "alias does not resolve from $PEER"
docker exec bardolier-netcheck curl -sf -o /dev/null https://example.com && ok "internet reachable through default" || bad "curl https://example.com failed from dev"
LIST="$($BARDOLIER network list netcheck --json)"
json_assert "$LIST" 'd.networks[0].exists === true && d.networks[0].matches === true' && ok "network list: exists, matches" || bad "network list: $LIST"
docker rm -f "$PEER" >/dev/null 2>&1

$BARDOLIER down netcheck --no-handoff >/dev/null 2>&1
docker network inspect "$NET" >/dev/null 2>&1 && ok "survives down" || bad "down removed $NET"
$BARDOLIER delete netcheck --force --purge --json >/dev/null 2>&1
docker network inspect "$NET" >/dev/null 2>&1 && ok "survives delete" || bad "delete removed $NET"
# Not the CLI: real `teardown` also unlinks the owner's installed `bardolier`; no bin dirs here.
node --input-type=module -e "
  import { runTeardown } from './cli/src/commands/teardown.ts'
  import { createContext } from './cli/src/context.ts'
  await runTeardown(createContext(), { images: false, force: true, json: true }, [])
" >/dev/null 2>&1 || bad "teardown failed"
docker network inspect "$NET" >/dev/null 2>&1 && ok "survives teardown" || bad "teardown removed $NET"

docker network rm "$NET" >/dev/null # missing at join, so join records it; then someone else makes it
$BARDOLIER new netmm --archetype library >/dev/null
$BARDOLIER network join netmm "$NET" --internal --subnet "$SUBNET" >/dev/null
docker network create "$NET" >/dev/null
ERR="$($BARDOLIER up netmm --no-shell --json 2>/dev/null)"
json_assert "$ERR" 'd.error.code === "NETWORK_MISMATCH" && /internal/.test(d.error.message) && /subnet/.test(d.error.message)' \
  && ok "a pre-created non-internal $NET: NETWORK_MISMATCH naming each option" || bad "up on a mismatch: $ERR"
docker container inspect bardolier-netmm >/dev/null 2>&1 && bad "a container started despite the mismatch" || ok "nothing started"

summary "Networks"
