#!/usr/bin/env bash
set -euo pipefail
# Run-only negative controls for the systemd wrapper release repair.
repo=$PWD
artifacts="$repo/.artifacts/systemd-wrapper-regressions"
mkdir -p "$artifacts"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
main_base=61f05c0e7aedf779d94d6982a27ea1b7518809ad
release_base=baf10b4c25f60e0326e5003e86be2caad268d64a
release_fixed=5bc53a842a73a644a058884cb83870a02e99aaee
git fetch --depth=1 origin "$main_base" "$release_base" "$release_fixed"
for pair in "main-base:$main_base" "release-base:$release_base" "release-fixed:$release_fixed"; do
  name=${pair%%:*}
  sha=${pair#*:}
  mkdir "$scratch/$name"
  git archive "$sha" | tar -x -C "$scratch/$name"
done
# Install each snapshot's complete workspace links, including the UI config imports.
for snapshot in main-base release-base release-fixed; do
  (cd "$scratch/$snapshot" && pnpm install --frozen-lockfile)
done
cp src/update/cli.system-service.test.ts "$scratch/main-base/src/update/cli.system-service.test.ts"
cp "$scratch/release-fixed/src/update/cli.system-service.test.ts" "$scratch/release-base/src/update/cli.system-service.test.ts"
cp "$scratch/release-fixed/src/update/prepare-failure.test.ts" "$scratch/release-base/src/update/prepare-failure.test.ts"
red() {
  local name=$1 directory=$2 file=$3 config=$4 title=$5 evidence=$6 result
  set +e
  (cd "$directory" && node scripts/run-vitest.mjs run --config "$config" "$file" --maxWorkers=1 -t "$title") > "$artifacts/$name.log" 2>&1
  result=$?
  set -e
  cat "$artifacts/$name.log"
  test "$result" -ne 0
  grep -Fq "$evidence" "$artifacts/$name.log"
  printf '%s: expected failure observed\n' "$name" | tee -a "$artifacts/results.txt"
}
red main-wrapper-red "$scratch/main-base" src/update/cli.system-service.test.ts test/vitest/vitest.unit.config.ts 'unrecognized other-account launcher' 'root reached state setup'
red release-wrapper-red "$scratch/release-base" src/update/cli.system-service.test.ts test/vitest/vitest.unit.config.ts 'unrecognized other-account launcher' 'root reached state setup'
red release-diagnostic-red "$scratch/release-base" src/update/prepare-failure.test.ts test/vitest/vitest.infra.config.ts 'records the cause of a long' 'preparation lock failed'
node scripts/run-vitest.mjs run --config test/vitest/vitest.unit.config.ts src/update/cli.system-service.test.ts src/cli/update-cli/update-command-admit.service-account.test.ts --maxWorkers=1 2>&1 | tee "$artifacts/main-green.log"
node scripts/run-vitest.mjs run --config test/vitest/vitest.daemon.config.ts src/daemon/systemd-service-files.scope.test.ts --maxWorkers=1 2>&1 | tee "$artifacts/main-reader-green.log"
(cd "$scratch/release-fixed" && node scripts/run-vitest.mjs run --config test/vitest/vitest.unit.config.ts src/update/cli.system-service.test.ts src/cli/update-cli/update-command-admit.service-account.test.ts --maxWorkers=1) 2>&1 | tee "$artifacts/release-green.log"
(cd "$scratch/release-fixed" && node scripts/run-vitest.mjs run --config test/vitest/vitest.infra.config.ts src/update/prepare-failure.test.ts --maxWorkers=1 -t 'records the cause of a long') 2>&1 | tee "$artifacts/release-diagnostic-green.log"
(cd "$scratch/release-fixed" && node scripts/run-vitest.mjs run --config test/vitest/vitest.daemon.config.ts src/daemon/systemd-service-files.scope.test.ts --maxWorkers=1) 2>&1 | tee "$artifacts/release-reader-green.log"
pnpm exec oxfmt --check src/cli/update-cli/update-command-admit-service-account.ts src/update/cli-system-service.ts src/update/cli.system-service.test.ts src/daemon/systemd-service-files.scope.test.ts scripts/e2e/lib/upgrade-survivor/native-systemd.mjs docs/install/updating.md
node scripts/run-oxlint.mjs --tsconfig tsconfig.json src/cli/update-cli/update-command-admit-service-account.ts src/update/cli-system-service.ts src/update/cli.system-service.test.ts src/daemon/systemd-service-files.scope.test.ts
printf 'All focused positive controls passed.\n' | tee -a "$artifacts/results.txt"
