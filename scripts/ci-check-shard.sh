#!/usr/bin/env bash

if [[ ${OSTYPE:-} == darwin* && $BASH != /bin/bash ]] && ((BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 3))); then
  exec /bin/bash "$0" "$@"
fi
set -euo pipefail
source .ci-harness/scripts/ci-collect-checks.sh
has_package_script() {
  node -e '
    const scripts = require("./package.json").scripts ?? {};
    process.exit(Object.hasOwn(scripts, process.argv[1]) ? 0 : 1);
  ' "$1"
}
if [ -n "${NARROW_CHECK_PATHS_JSON:-}" ] &&
  { [ -n "${CI_CORE_TYPE_GRAPHS_JSON:-}" ] || [ -n "${CI_TYPE_GRAPHS_JSON:-}" ]; } &&
  { [ "$TASK" = "test-types" ] || [ "$TASK" = "prod-types" ]; }; then
  source .ci-harness/scripts/ci-static-step.sh tsgo
  if [ -n "${CI_CORE_TYPE_GRAPHS_JSON:-}" ] && [ "$CI_CORE_TYPE_GRAPHS_JSON" != "[]" ]; then
    core_type_command=(node scripts/run-tsgo-core-test-shards.mjs)
    if [ "$CI_CORE_TYPE_CONCURRENCY" = "2" ]; then
      core_type_command=(env -u OPENCLAW_LOCAL_CHECK "${core_type_command[@]}")
    fi
    run_static_check "${core_type_command[@]}" \
      --ci-graphs-json "$CI_CORE_TYPE_GRAPHS_JSON" --concurrency "$CI_CORE_TYPE_CONCURRENCY"
  fi
  if [ -n "${CI_TYPE_GRAPHS_JSON:-}" ] && [ "$CI_TYPE_GRAPHS_JSON" != "[]" ]; then
    run_static_check node scripts/run-tsgo-core-test-shards.mjs --ci-graphs-json "$CI_TYPE_GRAPHS_JSON"
  fi
  finish_static_checks
fi
run_architecture_guards() {
  run_check import-cycles pnpm check:import-cycles
  if [[ "${RUN_PR_MADGE_IMPORT_CYCLES:-false}" == "true" ]]; then
    run_check madge-import-cycles env GOGC="${GOGC:-30}" GOMEMLIMIT="${GOMEMLIMIT:-3GiB}" pnpm check:madge-import-cycles
  fi
  if [[ "${RUN_PR_KYSELY_GUARDRAILS:-false}" == "true" ]]; then
    run_check kysely pnpm lint:kysely
  fi
}
case "$TASK" in
  guards)
    if [ -z "${NARROW_CHECK_PATHS_JSON:-}" ]; then
      run_check conflict-markers pnpm check:no-conflict-markers
      if has_package_script "check:doctor-deprecation-registry"; then
        run_check doctor-deprecation-registry pnpm check:doctor-deprecation-registry
      elif [[ "$FROZEN_TARGET" == "true" ]]; then
        echo "[skip] frozen target predates the wall-clock doctor deprecation registry guard"
      else
        echo "Current CI targets must provide the check:doctor-deprecation-registry package script." >&2
        exit 1
      fi
    fi
    run_check tool-display pnpm tool-display:check
    run_check host-env-policy pnpm check:host-env-policy:swift
    if has_package_script "check:browser-inspect-script:swift"; then
      run_check browser-inspect-script pnpm check:browser-inspect-script:swift
    elif [[ "$FROZEN_TARGET" == "true" ]]; then
      echo "[skip] frozen target predates the browser inspect Swift script guard"
    else
      echo "Current CI targets must provide the check:browser-inspect-script:swift package script." >&2
      exit 1
    fi
    if has_package_script "check:ios-theme-palettes:swift"; then
      run_check ios-theme-palettes pnpm check:ios-theme-palettes:swift
    elif [[ "$FROZEN_TARGET" == "true" ]]; then
      echo "[skip] frozen target predates the iOS theme palette guard"
    else
      echo "Current CI targets must provide the check:ios-theme-palettes:swift package script." >&2
      exit 1
    fi
    if has_package_script "check:temp-path-guardrails"; then
      run_check temp-path-guardrails pnpm check:temp-path-guardrails
    elif [[ "$FROZEN_TARGET" == "true" ]]; then
      echo "[skip] frozen target predates the temp path guardrails"
    else
      echo "Current CI targets must provide the check:temp-path-guardrails package script." >&2
      exit 1
    fi
    if [[ "$FROZEN_TARGET" == "true" ]]; then
      run_check duplicates pnpm dup:check:coverage
    else
      run_check duplicates pnpm dup:check
    fi
    if has_package_script "check:coercion-helpers"; then
      run_check coercion-helpers pnpm check:coercion-helpers
    elif [[ "$HISTORICAL_TARGET" == "true" ]]; then
      echo "[skip] historical target predates the coercion-helper declaration guard"
    else
      echo "Current CI targets must provide the check:coercion-helpers package script." >&2
      exit 1
    fi
    if [ -n "$CHECKOUT_BASE_SHA" ]; then
      test "$(git rev-parse refs/remotes/origin/ci-ratchet-base^{commit})" = "$CHECKOUT_BASE_SHA"
      run_check test-temp-creations node scripts/report-test-temp-creations.mjs --base "$CHECKOUT_BASE_SHA" --head HEAD --no-merge-base
    fi
    run_check dependency-patches pnpm deps:patches:check
    if [[ "${GITHUB_EVENT_NAME:-}" == "pull_request" ]]; then
      time run_check database-first-legacy-stores pnpm check:database-first-legacy-stores --base "$CHECKOUT_BASE_SHA"
    fi
    run_check webhook-body-read pnpm lint:webhook:no-low-level-body-read
    run_check pairing-store-group pnpm lint:auth:no-pairing-store-group
    run_check pairing-account-scope pnpm lint:auth:pairing-account-scope
    if [[ "${SPLIT_PR_GUARDS:-false}" != "true" ]]; then
      run_architecture_guards
    fi
    ;;
  guards-architecture)
    run_architecture_guards
    ;;
  npm-lock)
    if [[ "$SKIP_NPM_LOCK" == "true" ]]; then
      echo "No npm-lock package changes detected; dependency setup skipped."
      exit 0
    fi
    if [[ -n "$CHECKOUT_BASE_SHA" ]] &&
      has_package_script "deps:npm-lock:check:changed"; then
      test "$(git rev-parse refs/remotes/origin/ci-ratchet-base^{commit})" = "$CHECKOUT_BASE_SHA"
      pnpm deps:npm-lock:check:changed --base "$CHECKOUT_BASE_SHA" --head HEAD
    elif has_package_script "deps:npm-lock:check"; then
      pnpm deps:npm-lock:check
    elif [[ "$HISTORICAL_TARGET" != "true" ]]; then
      echo "Current CI targets must provide the deps:npm-lock:check package script." >&2
      exit 1
    else
      echo "[skip] historical target predates the transient npm lock contract"
    fi
    ;;
  bundled-channel-config-metadata)
    pnpm check:bundled-channel-config-metadata
    ;;
  prod-types)
    pnpm tsgo:prod
    ;;
  lint)
    lint_args=(--threads=8)
    hosted_extension_stripe=""
    if [ "$HOSTED_RUNNER_STRIPES" = "true" ]; then
      lint_args=(--only=extensions --only=scripts --threads=1)
      if [ "$RELEASE_GATE" = "true" ]; then
        lint_args=(--only=scripts --threads=1)
      elif [ "$RUNNER_PROFILE" = "hybrid" ] && [ "$FROZEN_TARGET" != "true" ]; then
        lint_args=(--only=scripts --threads=1)
      elif [ "$RUNNER_PROFILE" = "github" ] &&
        grep -q -- '--extension-stripe' scripts/run-oxlint-shards.mts 2>/dev/null; then
        hosted_extension_stripe="6/6"
        lint_args=(--only=scripts --threads=1)
      fi
    elif [ "$(nproc)" -lt 8 ]; then
      lint_args=(--threads=1)
    fi
    if [ "$FROZEN_TARGET" = "true" ] &&
      { [ "$HOSTED_RUNNER_STRIPES" = "true" ] || [ "$(nproc)" -lt 8 ]; }; then
      export GOMAXPROCS=2
      export GOGC=30 GOMEMLIMIT=3GiB
    fi
    if [[ ! -f scripts/run-oxlint-shards.mts ]]; then
      run_check lint pnpm lint
    else
      if [ -n "$hosted_extension_stripe" ]; then
        run_check extension-lint node --import tsx scripts/run-oxlint-shards.mts \
          --only=extensions --extension-stripe="$hosted_extension_stripe" --threads=1
      fi
      if [ "$RUN_CONTROL_UI_I18N" = "true" ] || [ "$RUN_UI_TESTS" = "true" ]; then
        run_check lint pnpm lint "${lint_args[@]}"
      else
        echo "[skip] changed scope cannot affect control-UI i18n catalogs"
        run_check lint node --import tsx scripts/run-oxlint-shards.mts "${lint_args[@]}"
      fi
    fi
    if [ "$FORMAT_CHECK" = "true" ]; then
      run_check formatting pnpm format:check
    fi
    ;;
  dependencies)
    release_evidence_entry='"scripts/generate-dependency-release-evidence.mts!"'
    if [[
      "$FROZEN_TARGET" == "true" &&
      -f scripts/generate-dependency-release-evidence.mts &&
      -f config/knip.config.ts
    ]] && ! grep -Fq "$release_evidence_entry" config/knip.config.ts; then
      RELEASE_EVIDENCE_ENTRY="$release_evidence_entry" node --input-type=module -e '
        import { readFileSync, writeFileSync } from "node:fs";
        const configPath = "config/knip.config.ts";
        const marker = "const repositoryScriptEntries = [";
        const source = readFileSync(configPath, "utf8");
        // Pre-refactor frozen configs ignore scripts/** wholesale, so
        // they need no synthetic executable-root registration.
        if (!source.includes(marker)) process.exit(0);
        writeFileSync(configPath, source.replace(
          marker,
          `${marker}\n  ${process.env.RELEASE_EVIDENCE_ENTRY},`,
        ));
      '
    fi
    # The older deadcode:report command omitted unused files. Admit only
    # the target's combined-report capability, never its script name alone.
    if node -e '
      const command = require("./package.json").scripts?.["deadcode:report"];
      process.exit(command === "node --import ./scripts/tsx.mjs scripts/check-deadcode-exports.mts --all" ? 0 : 1);
    '; then
      pnpm deadcode:report
    elif has_package_script "deadcode:dependencies" &&
      has_package_script "deadcode:unused-files"; then
      dc_scripts=(deadcode:dependencies deadcode:unused-files)
      if has_package_script "deadcode:exports"; then
        dc_scripts+=(deadcode:exports)
      elif [[ "$HISTORICAL_TARGET" != "true" ]]; then
        echo "Current CI targets must provide the deadcode:exports package script." >&2
        exit 1
      fi
      if [ "$(nproc)" -lt 8 ]; then
        dc_failures=0
        for dc in "${dc_scripts[@]}"; do
          if ! pnpm "$dc"; then
            echo "::error title=${dc} failed::${dc} failed"
            dc_failures=1
          fi
        done
        if [ "$dc_failures" -ne 0 ]; then
          exit 1
        fi
      else
        dc_pids=()
        dc_logs=()
        for dc in "${dc_scripts[@]}"; do
          dc_log="$(mktemp -t deadcode-log.XXXXXX)"
          dc_logs+=("$dc_log")
          pnpm "$dc" >"$dc_log" 2>&1 &
          dc_pids+=($!)
        done
        dc_failures=0
        for i in "${!dc_scripts[@]}"; do
          if wait "${dc_pids[$i]}"; then
            echo "[ok] ${dc_scripts[$i]}"
          else
            echo "::error title=${dc_scripts[$i]} failed::${dc_scripts[$i]} failed"
            dc_failures=1
          fi
          cat "${dc_logs[$i]}"
        done
        if [ "$dc_failures" -ne 0 ]; then
          exit 1
        fi
      fi
    elif [[ "$HISTORICAL_TARGET" == "true" ]] && has_package_script "deadcode:ci"; then
      pnpm deadcode:ci
    else
      echo "Target does not provide a supported deadcode check." >&2
      exit 1
    fi
    ;;
  test-types)
    root_covered=false
    if [ "$HOSTED_RUNNER_STRIPES" = "true" ] &&
      grep -q -- '--stripe' scripts/run-tsgo-core-test-shards.mts 2>/dev/null; then
      if [ "$PAIR_CORE_TYPE_STRIPES" = "true" ]; then
        run_check core-test-types env -u OPENCLAW_LOCAL_CHECK node scripts/run-tsgo-core-test-shards.mjs --stripe "5/5" --concurrency 2
      elif grep -q -- '--root-stripe' scripts/run-tsgo-core-test-shards.mts; then
        root_covered=true
      fi
      run_check extension-test-types pnpm tsgo:extensions:test
    elif [ -n "${CHANGED_CORE_TEST_PATHS_JSON:-}" ]; then
      run_check core-test-types env -u OPENCLAW_LOCAL_CHECK node scripts/run-tsgo-core-test-shards.mjs --changed-paths-json "$CHANGED_CORE_TEST_PATHS_JSON" --concurrency 2
      run_check extension-test-types pnpm tsgo:extensions:test
    else
      run_check test-types pnpm check:test-types
      if node -e '
        const scripts = require("./package.json").scripts ?? {};
        process.exit(/tsgo:test:root/.test(scripts["tsgo:test"] ?? "") ? 0 : 1);
      '; then
        root_covered=true
      fi
    fi
    if has_package_script "tsgo:scripts"; then
      run_check script-types pnpm tsgo:scripts
    elif [[ "$HISTORICAL_TARGET" != "true" ]]; then
      echo "Current CI targets must provide the tsgo:scripts package script." >&2
      exit 1
    fi
    if [ "$root_covered" != "true" ]; then
      if has_package_script "tsgo:test:root"; then
        run_check root-test-types pnpm tsgo:test:root
      elif [[ "$HISTORICAL_TARGET" != "true" ]]; then
        echo "Current CI targets must provide the tsgo:test:root package script." >&2
        exit 1
      fi
    fi
    ;;
  *)
    echo "Unsupported check task: $TASK" >&2
    exit 1
    ;;
esac
finish_checks
