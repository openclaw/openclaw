#!/usr/bin/env bash
set -euo pipefail
proof="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$proof/../../.." && pwd)"
cd "$root"
base=${1:-b8a245633447a9d3816a97213020be0af41570af}
head=$(git rev-parse HEAD)
preparation=$(node "$proof/prepare.mjs" --base "$base" --head "$head")
printf '%s\n' "$preparation"
prepared=$(printf '%s\n' "$preparation" | node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(0, "utf8")).preparedDirectory)')
RESTART_ORDERING_EXECUTION=authorized-frozen-pair bash "$proof/driver.sh" --base "$base" --head "$head" --prepared "$prepared"
