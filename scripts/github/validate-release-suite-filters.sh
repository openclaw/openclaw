#!/usr/bin/env bash

normalize_release_suite_filter() {
  local raw="$1"
  local normalized=""
  local token
  while IFS= read -r token; do
    [[ -z "$token" ]] && continue
    normalized+="${normalized:+,}${token}"
  done < <(printf '%s\n' "$raw" | tr '[:upper:]' '[:lower:]' | tr ',[:space:]' '\n')
  printf '%s' "$normalized"
}

validate_release_suite_filters() {
  local rerun_group="$1"
  local raw_scenario_filter="$2"
  local raw_cross_os_suite_filter="$3"
  local dispatch_scope="$4"
  local scenario_filter
  local cross_os_suite_filter
  local qa_filter_seen=false
  local -a suite_scenarios=()
  local token

  case "$dispatch_scope" in
    controller)
      case "$rerun_group" in
        all|build-only|ci|plugin-prerelease|install-smoke|cross-os|windows-node|qa-suites|qa-docker|package|qualified-package|qa-parity|qa-live|npm-telegram|performance) ;;
        *)
          echo "controller rerun_group is invalid: ${rerun_group}." >&2
          return 1
          ;;
      esac
      ;;
    release-checks)
      case "$rerun_group" in
        all|install-smoke|cross-os|windows-node|qa-suites|qa-docker|package|qualified-package|qa|qa-parity|qa-live) ;;
        *)
          echo "release-checks rerun_group is invalid: ${rerun_group}." >&2
          return 1
          ;;
      esac
      ;;
    *)
      echo "release suite filter dispatch scope is invalid: ${dispatch_scope}." >&2
      return 1
      ;;
  esac

  scenario_filter="$(normalize_release_suite_filter "$raw_scenario_filter")"
  cross_os_suite_filter="$(normalize_release_suite_filter "$raw_cross_os_suite_filter")"
  if [[ -n "$raw_scenario_filter" && -z "$scenario_filter" ]]; then
    echo "scenario_filter must contain at least one scenario." >&2
    return 1
  fi
  if [[ -n "$raw_cross_os_suite_filter" && -z "$cross_os_suite_filter" ]]; then
    echo "cross_os_suite_filter must contain at least one suite selector." >&2
    return 1
  fi
  if [[ -n "$cross_os_suite_filter" && "$rerun_group" != "cross-os" && "$rerun_group" != "all" ]]; then
    echo "cross_os_suite_filter requires rerun_group=all or cross-os; received ${rerun_group}." >&2
    return 1
  fi

  if [[ -n "$cross_os_suite_filter" && "$rerun_group" == "all" ]]; then
    node --input-type=module - "$(dirname "${BASH_SOURCE[0]}")/../lib/cross-os-release-checks/suite-filter.mjs" "$cross_os_suite_filter" <<'NODE' || return 1
import { pathToFileURL } from 'node:url';
const { hasRequiredCrossOsSuites } = await import(pathToFileURL(process.argv[2]));
if (!hasRequiredCrossOsSuites(process.argv[3])) {
  throw new Error('all-group cross_os_suite_filter requires all Linux, Windows, and macOS cross-OS suites');
}
NODE
  fi

  if [[ -n "$scenario_filter" ]]; then
    local -a filter_tokens=()
    IFS=',' read -r -a filter_tokens <<< "$scenario_filter"
    for token in "${filter_tokens[@]}"; do
      case "$token" in
        qa-live|qa-live-all|qa-all|\
        qa-live-non-slack|qa-non-slack|non-slack|no-slack|without-slack|\
        qa-live-matrix|qa-matrix|matrix|\
        qa-live-buzz|qa-buzz|buzz|\
        qa-live-telegram|qa-telegram|telegram|\
        qa-live-discord|qa-discord|discord|\
        qa-live-whatsapp|qa-whatsapp|whatsapp|\
        qa-live-slack|qa-slack|slack)
          qa_filter_seen=true
          ;;
        *)
          suite_scenarios+=("$token")
          ;;
      esac
    done
  fi

  if [[ "$qa_filter_seen" == "true" && "$rerun_group" != "qa" && "$rerun_group" != "qa-live" ]]; then
    echo "QA live lanes in scenario_filter require rerun_group=qa or qa-live; received ${rerun_group}." >&2
    return 1
  fi
  if [[ "${#suite_scenarios[@]}" -gt 0 && "$rerun_group" != "qa-suites" ]]; then
    echo "QA Lab scenario IDs in scenario_filter require rerun_group=qa-suites; received ${rerun_group}." >&2
    return 1
  fi


  # shellcheck disable=SC2034
  RELEASE_FILTER_SCENARIO_FILTER="$scenario_filter"
  # shellcheck disable=SC2034
  RELEASE_FILTER_CROSS_OS_SUITE_FILTER="$cross_os_suite_filter"
  # shellcheck disable=SC2034
  RELEASE_FILTER_SUITE_SCENARIOS="$(IFS=,; printf '%s' "${suite_scenarios[*]-}")"
  # shellcheck disable=SC2034
  RELEASE_FILTER_QA_FILTER_SEEN="$qa_filter_seen"
}
