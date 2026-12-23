#!/usr/bin/env bash
#
# A node leaves the cluster while Redis is unreachable: the other nodes must
# stay, and save their new topology once Redis is back. They used to leave too,
# one after the other (#3288).
#
# Runs on a test cluster that is already up, whose nodes it recreates with a
# longer heartbeat. Takes the compose options that started this cluster:
#
#   .ci/scripts/test-redis-interruption.sh -f .ci/test-cluster-8.yml
#
# Leaves a cluster of two nodes behind: run it last.

set -euo pipefail

COMPOSE=(docker compose "$@" -f .ci/test-cluster-slow-heartbeat.yml)
REDIS_PASSWORD="${REDIS_PASSWORD:-0123456789}"

fail() {
  echo "::error::$1"
  for node in kuzzle_node_1 kuzzle_node_2 kuzzle_node_3; do
    echo "::group::logs $node"
    "${COMPOSE[@]}" logs --no-color --tail 200 "$node" || true
    echo "::endgroup::"
  done
  exit 1
}

# The size of the topology each ID card in Redis lists, itself not included,
# on one line: "2 2 2" for three nodes that all know each other.
topologies() {
  "${COMPOSE[@]}" exec -T -e REDISCLI_AUTH="$REDIS_PASSWORD" redis redis-cli --raw eval "
    local sizes = {}
    for _, key in ipairs(redis.call('smembers', KEYS[1])) do
      local card = redis.call('get', key)
      if card then table.insert(sizes, #cjson.decode(card).topology) end
    end
    return table.concat(sizes, ' ')" 1 '{cluster/node}/id-cards-index' 2>/dev/null || true
}

wait_topologies() {
  local expected="$1" timeout="$2" found=""

  for _ in $(seq 1 "$timeout"); do
    found="$(topologies)"
    if [ "$found" == "$expected" ]; then
      return 0
    fi
    sleep 1
  done

  fail "Expected ID cards with topologies of size '$expected', found '$found'"
}

wait_log() {
  local node="$1" pattern="$2" timeout="$3"

  for _ in $(seq 1 "$timeout"); do
    # Not `grep -q`: it closes the pipe early, which `pipefail` reports
    if "${COMPOSE[@]}" logs --no-color "$node" | grep -E "$pattern" > /dev/null; then
      return 0
    fi
    sleep 1
  done

  fail "$node did not log '$pattern'"
}

echo "Starting three nodes with a longer heartbeat..."
"${COMPOSE[@]}" stop kuzzle_node_prod
"${COMPOSE[@]}" up -d --no-deps --force-recreate kuzzle_node_1 kuzzle_node_2 kuzzle_node_3

for node in kuzzle_node_1 kuzzle_node_2 kuzzle_node_3; do
  wait_log "$node" "Kuzzle .*is ready" 180
done
wait_topologies "2 2 2" 30

echo "Interrupting Redis, and stopping a node meanwhile..."
# Redis saves its data when it stops, ID cards included
"${COMPOSE[@]}" stop redis
"${COMPOSE[@]}" kill -s SIGTERM kuzzle_node_3

# Without it, the nodes did not learn about the departure during the
# interruption, and the rest proves nothing
for node in kuzzle_node_1 kuzzle_node_2; do
  wait_log "$node" "Could not save the cluster topology" 5
done

"${COMPOSE[@]}" start redis

echo "Waiting for the two other nodes to save their topology..."
wait_topologies "1 1" 30

for node in kuzzle_node_1 kuzzle_node_2; do
  if [ -z "$("${COMPOSE[@]}" ps -q --status running "$node")" ]; then
    fail "$node left the cluster with kuzzle_node_3"
  fi
done

echo "The two other nodes stayed in the cluster."
