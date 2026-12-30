#!/usr/bin/env bash

if [[ ${OSTYPE:-} == darwin* && $BASH != /bin/bash ]] && ((BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 3))); then
  exec /bin/bash "$0" "$@"
fi
set -euo pipefail

REMOTE_URL="${OPENCLAW_REF_REMOTE:-https://github.com/openclaw/openclaw.git}"
REF=""
EXPECTED_SHA=""
FALLBACK_OK=0
BRANCH_TIP_TIMEOUT_SECONDS=""
GITHUB_OUTPUT_FILE="${GITHUB_OUTPUT:-}"

usage() {
  cat >&2 <<'EOF'
Usage: resolve-openclaw-ref.sh --ref <ref> [--expected-sha <sha>] [--fallback-ok] [--branch-tip-timeout-seconds <seconds>] [--github-output <file>]

Fast-resolves OpenClaw branch and tag refs with git ls-remote. Full SHAs
require fallback validation unless a branch tip is confirmed. The optional
probe is disabled by default; supply 1 to 999 seconds to enable it.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --ref)
      REF="${2:-}"
      shift 2
      ;;
    --expected-sha)
      EXPECTED_SHA="${2:-}"
      shift 2
      ;;
    --branch-tip-timeout-seconds)
      if [[ ! "${2:-}" =~ ^[1-9][0-9]{0,2}$ ]]; then
        echo "Branch-tip timeout must be 1 to 999 seconds." >&2
        exit 2
      fi
      BRANCH_TIP_TIMEOUT_SECONDS="$2"
      shift 2
      ;;
    --fallback-ok)
      FALLBACK_OK=1
      shift
      ;;
    --github-output)
      GITHUB_OUTPUT_FILE="${2:-}"
      shift 2
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage
      exit 2
      ;;
  esac
done

trim() {
  local value="$1"
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  printf '%s' "$value"
}

write_output() {
  local key="$1"
  local value="$2"
  if [[ -n "$GITHUB_OUTPUT_FILE" ]]; then
    printf '%s=%s\n' "$key" "$value" >> "$GITHUB_OUTPUT_FILE"
  else
    printf '%s=%s\n' "$key" "$value"
  fi
}

lower_sha() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]'
}

resolve_unique_remote_ref() {
  local refspec
  for refspec in "$@"; do
    [[ -n "$refspec" ]] || continue
    local raw=""
    local stderr_file=""
    local status=0
    stderr_file="$(mktemp)"
    set +e
    raw="$(git ls-remote "$REMOTE_URL" "$refspec" 2>"$stderr_file")"
    status="$?"
    set -e
    if [[ "$status" -ne 0 ]]; then
      local stderr=""
      stderr="$(cat "$stderr_file")"
      rm -f "$stderr_file"
      if [[ "$refspec" == *"^{}" && "$stderr" == *"fatal: no tag message?"* ]]; then
        continue
      fi
      [[ -z "$stderr" ]] || printf '%s\n' "$stderr" >&2
      return 3
    fi
    rm -f "$stderr_file"
    local match=""
    local match_count=0
    local line=""
    while IFS= read -r line; do
      [[ -n "$line" ]] || continue
      match_count=$((match_count + 1))
      if [[ "$match_count" -eq 1 ]]; then
        match="$line"
      fi
    done < <(printf '%s\n' "$raw" | awk 'NF {print $1}' | awk '!seen[$0]++')
    if [[ "$match_count" -eq 0 ]]; then
      continue
    fi
    if [[ "$match_count" -ne 1 ]]; then
      return 2
    fi
    printf '%s\n' "$match"
    return 0
  done
  return 1
}

read_remote_match() {
  local output=""
  local status=0
  set +e
  output="$(resolve_unique_remote_ref "$@")"
  status="$?"
  set -e
  case "$status" in
    0)
      printf '%s\n' "$output"
      ;;
    1)
      ;;
    2)
      echo "Ref resolved to multiple remote matches." >&2
      exit 1
      ;;
    *)
      exit 1
      ;;
  esac
}

REF="$(trim "$REF")"
EXPECTED_SHA="$(trim "$EXPECTED_SHA")"
if [[ -z "$REF" ]] || [[ "$REF" == -* ]]; then
  echo "Expected a branch, tag, or full commit SHA; got: ${REF}" >&2
  exit 1
fi
if [[ -n "$EXPECTED_SHA" ]] && [[ ! "$EXPECTED_SHA" =~ ^[0-9a-fA-F]{40}$ ]]; then
  echo "Expected --expected-sha to be a full commit SHA; got: ${EXPECTED_SHA}" >&2
  exit 1
fi

if [[ "$REF" =~ ^[0-9a-fA-F]{40}$ ]]; then
  if [[ -n "$EXPECTED_SHA" ]] && [[ "$(lower_sha "$REF")" != "$(lower_sha "$EXPECTED_SHA")" ]]; then
    echo "Ref SHA ${REF} does not match expected SHA ${EXPECTED_SHA}." >&2
    exit 1
  fi
  sha="$(lower_sha "$REF")"
  write_output sha "$sha"
  write_output ref_kind sha
  if [[ -n "$BRANCH_TIP_TIMEOUT_SECONDS" ]] &&
    timeout --signal=KILL "${BRANCH_TIP_TIMEOUT_SECONDS}s" git ls-remote --heads "$REMOTE_URL" |
      awk -v sha="$sha" '("oid:" $1) == ("oid:" sha) && $2 ~ /^refs\/heads\// { found = 1 } END { exit !found }'; then
    write_output fast true
    write_output fallback false
  else
    write_output fast false
    write_output fallback true
  fi
  exit 0
fi

match=""
if [[ "$REF" == refs/tags/* ]]; then
  match="$(read_remote_match "${REF}^{}" "$REF")"
elif [[ "$REF" == refs/* ]]; then
  match="$(read_remote_match "$REF")"
else
  branch_match="$(read_remote_match "refs/heads/${REF}")"
  tag_match="$(read_remote_match "refs/tags/${REF}^{}" "refs/tags/${REF}")"
  if [[ -n "$branch_match" && -n "$tag_match" ]]; then
    echo "Ref resolved ambiguously as both branch and tag: ${REF}" >&2
    exit 1
  elif [[ -n "$branch_match" ]]; then
    match="$branch_match"
    ref_kind=branch
  elif [[ -n "$tag_match" ]]; then
    match="$tag_match"
    ref_kind=tag
  fi
fi

if [[ -n "$match" ]]; then
  resolved="$(lower_sha "$match")"
  if [[ -n "$EXPECTED_SHA" ]] && [[ "$resolved" != "$(lower_sha "$EXPECTED_SHA")" ]]; then
    echo "Ref ${REF} resolved to ${resolved}, expected ${EXPECTED_SHA}." >&2
    exit 1
  fi
  if [[ -z "${ref_kind:-}" ]]; then
    if [[ "$REF" == refs/tags/* ]]; then
      ref_kind=tag
    elif [[ "$REF" == refs/heads/* ]]; then
      ref_kind=branch
    else
      ref_kind=ref
    fi
  fi
  write_output sha "$resolved"
  write_output ref_kind "$ref_kind"
  write_output fast true
  write_output fallback false
  exit 0
fi

if [[ "$FALLBACK_OK" -eq 1 ]]; then
  write_output sha "$EXPECTED_SHA"
  write_output ref_kind unknown
  write_output fast false
  write_output fallback true
  exit 0
fi

echo "Failed to resolve OpenClaw ref: ${REF}" >&2
exit 1
