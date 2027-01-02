# shellcheck source=scripts/pr-lib/github.sh
source "$(cd "${BASH_SOURCE[0]%/*}" && pwd -P)/github.sh" || return 1

set_review_mode() {
  local mode="$1"
  # Security: shell-escape values to prevent command injection when sourced.
  {
    printf '%s=%q\n' \
      REVIEW_MODE "$mode" \
      REVIEW_MODE_SET_AT "$(date -u +%Y-%m-%dT%H:%M:%SZ)" || return 1
    if [ "$mode" = main ]; then
      printf '%s=%q\n' REVIEW_PR_NUMBER "$2" REVIEW_BASELINE_SHA "$3" || return 1
    fi
  } > .local/review-mode.env
}

review_artifacts_helper_path() {
  local scripts_dir="${script_parent_dir:-}"
  if [ -z "$scripts_dir" ]; then
    scripts_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
  fi
  printf '%s/pr-lib/review-artifacts.mjs\n' "$scripts_dir"
}

review_claim() {
  local pr="$1"
  # Claim logs are per-PR review state: keeping them in the PR worktree leaves the
  # shared canonical checkout with no scripts/pr-owned .local, so a stray artifact
  # there can never be mistaken for this flow's output. Claiming still works on a
  # cold PR because enter_worktree provisions both the worktree and .local.
  enter_worktree "$pr" false || return 1

  local reviewer=""
  local max_attempts=3
  local attempt

  for attempt in $(seq 1 "$max_attempts"); do
    local user_log
    user_log=".local/review-claim-user-attempt-$attempt.log"

    if reviewer=$(pr_gh_writer_login 2>"$user_log"); then
      printf "%s\n" "$reviewer" >"$user_log"
      break
    elif [ "$?" -eq 75 ]; then
      cat "$user_log" >&2
      return 1
    fi

    echo "Claim reviewer lookup failed (attempt $attempt/$max_attempts)."
    print_relevant_log_excerpt "$user_log"

    if [ "$attempt" -lt "$max_attempts" ]; then
      sleep 2
    fi
  done

  if [ -z "$reviewer" ]; then
    echo "Failed to resolve reviewer login after $max_attempts attempts."
    return 1
  fi

  for attempt in $(seq 1 "$max_attempts"); do
    local claim_log
    claim_log=".local/review-claim-assignee-attempt-$attempt.log"

    if pr_gh_plain assign-reviewer "$pr" "$reviewer" >"$claim_log" 2>&1; then
      echo "review claim succeeded: @$reviewer assigned to PR #$pr"
      return 0
    elif [ "$?" -eq 75 ]; then
      cat "$claim_log" >&2
      return 1
    fi

    echo "Claim assignee update failed (attempt $attempt/$max_attempts)."
    print_relevant_log_excerpt "$claim_log"

    if [ "$attempt" -lt "$max_attempts" ]; then
      sleep 2
    fi
  done

  echo "Failed to assign @$reviewer to PR #$pr after $max_attempts attempts."
  return 1
}

review_checkout_main() {
  local pr="$1"
  enter_worktree "$pr" false || return 1
  mark_pr_operation_side_effects_started
  checkout_pr_worktree_target "$pr" "$PR_MAIN_SHA" || return 1
  set_review_mode main "$pr" "$PR_MAIN_SHA" || return 1

  echo "review mode set to main baseline"
  echo "branch=$(pr_git branch --show-current)"
  echo "head=$(pr_git rev-parse --short HEAD)"
}

review_checkout_pr() {
  local pr="$1"
  enter_worktree "$pr" false || return 1
  mark_pr_operation_side_effects_started
  require_artifact .local/pr-meta.env
  local expected_sha
  expected_sha=$(source .local/pr-meta.env; printf '%s\n' "${PR_HEAD_SHA:-}")
  fetch_pr_head "$pr" "$expected_sha" "refs/heads/pr-$pr" || return 1
  checkout_pr_worktree_target "$pr" "pr-$pr" || return 1
  set_review_mode pr || return 1

  echo "review mode set to PR head"
  echo "branch=$(pr_git branch --show-current)"
  echo "head=$(pr_git rev-parse --short HEAD)"
}

review_guard() {
  local pr="$1"
  enter_worktree "$pr" false || return 1
  require_artifact .local/review-mode.env
  require_artifact .local/pr-meta.env
  require_artifact .local/pr-meta.json

  # Only native artifacts supply review identity; an inherited value cannot fill
  # a missing receipt field or silently relabel candidate test evidence.
  unset REVIEW_MODE REVIEW_PR_NUMBER REVIEW_BASELINE_SHA PR_NUMBER PR_HEAD_SHA
  # shellcheck disable=SC1091
  source .local/review-mode.env || return 1
  # shellcheck disable=SC1091
  source .local/pr-meta.env || return 1

  if [ "${PR_NUMBER:-}" != "$pr" ]; then
    echo "Review guard failed: .local/pr-meta.env describes PR #${PR_NUMBER:-unknown}, not #$pr. Re-run: scripts/pr review-init $pr"
    exit 1
  fi

  if ! [[ "${PR_HEAD_SHA:-}" =~ ^[0-9a-f]{40}$ ]] ||
    [ "$(GIT_NO_LAZY_FETCH=1 pr_git cat-file -t "$PR_HEAD_SHA" 2>/dev/null)" != commit ] ||
    ! jq -e --arg pr "$pr" --arg head "$PR_HEAD_SHA" \
      '(.number | tostring) == $pr and .headRefOid == $head' .local/pr-meta.json >/dev/null 2>&1
  then
    echo "Review guard failed: invalid or mismatched candidate identity in .local/pr-meta.env/.json. Re-run: scripts/pr review-init $pr"
    exit 1
  fi

  local branch
  branch=$(pr_git branch --show-current)
  local head_sha
  head_sha=$(pr_git rev-parse HEAD)

  case "${REVIEW_MODE:-}" in
    main)
      # The selected review baseline survives later main refreshes. PR_MAIN_SHA
      # remains the fresh operation checkpoint for preparation and publication.
      if [ "${REVIEW_PR_NUMBER:-}" != "$pr" ] ||
        ! [[ "${REVIEW_BASELINE_SHA:-}" =~ ^[0-9a-f]{40}$ ]] ||
        [ "$(GIT_NO_LAZY_FETCH=1 pr_git cat-file -t "$REVIEW_BASELINE_SHA" 2>/dev/null)" != commit ]
      then
        echo "Review guard failed: invalid main-baseline receipt. Re-run: scripts/pr review-checkout-main $pr"
        exit 1
      fi
      if [ "$head_sha" != "$REVIEW_BASELINE_SHA" ]; then
        echo "Review guard failed: expected HEAD at recorded main baseline ($REVIEW_BASELINE_SHA), got $head_sha"
        exit 1
      fi
      ;;
    pr)
      if [ "$head_sha" != "$PR_HEAD_SHA" ]; then
        echo "Review guard failed: expected HEAD at PR_HEAD_SHA ($PR_HEAD_SHA), got $head_sha"
        exit 1
      fi
      ;;
    *)
      echo "Review guard failed: unknown review mode '${REVIEW_MODE:-}'"
      exit 1
      ;;
  esac

  echo "review guard passed"
  echo "mode=$REVIEW_MODE"
  echo "branch=$branch"
  echo "head=$head_sha"
}

review_artifact_stamp_matches() {
  jq -e --argjson number "$1" --arg head "$2" \
    '.pr.number == $number and .pr.headSha == $head' .local/review.json >/dev/null 2>&1
}

review_artifacts_init() {
  local pr="$1"
  enter_worktree "$pr" false || return 1
  init_review_artifacts_for_checkout "$pr"
}

init_review_artifacts_for_checkout() {
  local pr="$1"
  require_artifact .local/pr-meta.env || return 1
  require_artifact .local/pr-meta.json || return 1

  mark_pr_operation_side_effects_started || return 1

  local meta_number head_sha
  meta_number=$(jq -r '.number' .local/pr-meta.json) || return 1
  head_sha=$(jq -r '.headRefOid' .local/pr-meta.json) || return 1
  # Bash regex, not rg: this guard runs inside fork-PR CI test harnesses on
  # GitHub-hosted runners without ripgrep, where a missing rg (exit 127) would
  # misreport a valid head SHA as an identity mismatch.
  if [ "$meta_number" != "$pr" ] || ! [[ "$head_sha" =~ ^[0-9a-f]{40}$ ]]; then
    echo "Review artifacts init failed: .local/pr-meta.json describes PR #$meta_number at '$head_sha', not PR #$pr. Re-run: scripts/pr review-init $pr"
    exit 1
  fi

  if [ -f .local/review.json ] &&
    pr_runtime_phase review-artifact-stamp-check review_artifact_stamp_matches "$meta_number" "$head_sha"
  then
    echo "review artifacts already stamped for PR #$meta_number at $head_sha"
    echo "file=.local/review.json (rendered summary: review-validate-artifacts)"
    return 0
  fi

  local helper template
  helper=$(review_artifacts_helper_path) || return 1
  template=$(
    pr_runtime_phase review-artifact-template node "$helper" template "$meta_number" "$head_sha"
  ) || return 1

  # Artifacts on disk were authored for another PR or a superseded head. Keep them
  # instead of deleting: a mid-review head change is legitimate and the prose is
  # worth salvaging, but only a freshly stamped template may gate this landing.
  # mktemp -d allocates the archive slot atomically so a retry, a concurrent init,
  # or a repeated clock second cannot overwrite an earlier preserved review.
  local superseded_dir="" ext
  for ext in json md; do
    [ -f ".local/review.$ext" ] || continue
    if [ -z "$superseded_dir" ]; then
      mkdir -p .local/superseded || return 1
      superseded_dir=$(mktemp -d ".local/superseded/$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX") || return 1
    fi
    mv ".local/review.$ext" "$superseded_dir/review.$ext" || return 1
    echo "moved aside .local/review.$ext -> $superseded_dir/review.$ext (not authored for PR #$meta_number at $head_sha)"
  done

  # A failed write must leave no partially stamped template for retry.
  local stamp
  stamp=$(mktemp ".local/.review-json.XXXXXX") || return 1
  if ! printf '%s\n' "$template" > "$stamp" ||
    [ -d .local/review.json ] ||
    ! mv -f -- "$stamp" .local/review.json; then
    rm -f -- "$stamp"
    return 1
  fi

  echo "review artifact templates are ready"
  echo "file=.local/review.json (rendered summary: review-validate-artifacts)"
}

validate_review_artifact_data() {
  # pr-meta.json is the identity authority the review artifacts are stamped against,
  # so it must itself be anchored: review_guard binds pr-meta.env to the guarded PR
  # and the checked-out head, and this ties pr-meta.json to pr-meta.env. Without it a
  # wholly foreign but self-consistent .local set still gates the landing.
  local meta_number meta_head
  meta_number=$(jq -r '.number' .local/pr-meta.json)
  meta_head=$(jq -r '.headRefOid' .local/pr-meta.json)
  if ! (
    # shellcheck disable=SC1091
    source .local/pr-meta.env
    [ "$meta_number" = "${PR_NUMBER:-}" ] && [ "$meta_head" = "${PR_HEAD_SHA:-}" ]
  ); then
    echo "Review artifact identity mismatch: .local/pr-meta.json describes PR #$meta_number at $meta_head, which does not match .local/pr-meta.env. Re-run: scripts/pr review-init"
    return 1
  fi

  if ! node "$(review_artifacts_helper_path)" validate \
    .local/review.json \
    .local/pr-meta.json
  then
    return 1
  fi
}

require_ready_review_recommendation() {
  if ! jq -e '.recommendation == "READY FOR /prepare-pr"' .local/review.json >/dev/null; then
    echo "PR preparation requires a validated READY FOR /prepare-pr review recommendation."
    return 1
  fi
}

require_correction_review_recommendation() {
  if ! jq -e '.recommendation == "NEEDS WORK" and
    any(.findings[]; .severity == "BLOCKER" or .severity == "IMPORTANT")' \
    .local/review.json >/dev/null; then
    echo "Correction preparation requires a validated NEEDS WORK review with actionable findings."
    return 1
  fi
}

run_prepared_correction_review() (
  local pr="$1" command="$2"
  require_artifact .local/prep-context.env || return 1
  local PREP_REVIEW_MODE="" PREP_INCOMING_JSON_OID=""
  local PREP_BASELINE_REFRESH_HEAD="" PREP_BASELINE_REFRESH_OID=""
  local PR_NUMBER="" PR_HEAD_SHA_BEFORE="" PREP_BRANCH=""
  # shellcheck disable=SC1091
  source .local/prep-context.env || return 1
  if [ "$PREP_REVIEW_MODE" != correction ] || [ "$PR_NUMBER" != "$pr" ] ||
    [ -z "$PREP_INCOMING_JSON_OID" ] ||
    [ -z "$PREP_BRANCH" ]; then
    echo "Missing exact incoming review binding; run prepare-correction-init first." >&2
    return 1
  fi
  local head branch_head
  head=$(pr_git rev-parse HEAD) || return 1
  branch_head=$(pr_git rev-parse "refs/heads/$PREP_BRANCH") || return 1
  if [ "$head" != "$branch_head" ]; then
    echo "Correction review requires the current preparation branch." >&2
    return 1
  fi
  validate_review_artifact_data || return 1
  local acceptance=.local/pending-proof-acceptance.json
  if { [ "$command" = validate ] || [ "$command" = validate-preflight ]; } &&
    { [ -e "$acceptance" ] || [ -L "$acceptance" ]; }; then
    local PUSH_PREP_HEAD_SHA="" PUSH_LOCAL_PREP_HEAD_SHA="" PUSH_PURPOSE=""
    local PR_HEAD_SHA_AFTER_PUSH="" PUSHED_FROM_SHA="" PUSH_REPLACED_HOSTED_ANCESTRY=""
    local PUSH_REVIEW_OID="" PUSH_PENDING_FINDINGS=""
    if [ ! -f "$acceptance" ] || [ -L "$acceptance" ] ||
      ! read_prep_publication_result .local/prepare-push-result.env ||
      [ "$PUSH_PURPOSE" != proof ] || [ "$PUSH_PREP_HEAD_SHA" != "$head" ]; then
      echo "Pending proof acceptance requires a regular acceptance file and the exact native proof publication receipt." >&2
      return 1
    fi
    set -- "$pr" "$command" "${PR_WORKFLOW_SOURCE_REVISION:-}" "${PR_WORKFLOW_BINDING_OID:-}" \
      "$PUSH_REVIEW_OID" "$PUSH_PENDING_FINDINGS"
  fi
  OPENCLAW_PR_CAPTURED_MAIN="${PR_MAIN_SHA:-}" node "$(dirname "$(review_artifacts_helper_path)")/correction-review.mjs" \
    "$command" "$pr" "$PR_HEAD_SHA_BEFORE" "$head" \
    "$PREP_INCOMING_JSON_OID" "$PREP_BASELINE_REFRESH_HEAD" "$PREP_BASELINE_REFRESH_OID" "${@:3}"
)

require_proof_publication_review() {
  run_prepared_correction_review "$1" "${2:-proof-publication}" \
    "$PR_WORKFLOW_SOURCE_REVISION" "$PR_WORKFLOW_BINDING_OID"
}

require_prepared_review() {
  local pr="$1" mode=ready
  validate_review_artifact_data || return 1
  if [ -s .local/prep-context.env ]; then
    mode=$(
      unset PREP_REVIEW_MODE
      # shellcheck disable=SC1091
      source .local/prep-context.env || exit 1
      printf '%s\n' "${PREP_REVIEW_MODE:-ready}"
    ) || return 1
  fi
  case "$mode" in
    ready) require_ready_review_recommendation ;;
    correction) run_prepared_correction_review "$pr" validate ;;
    *) echo "Unknown preparation review mode: $mode" >&2; return 1 ;;
  esac
}

read_prepared_ci_failure() (
  local PREP_REVIEW_MODE=ready review_path=.local/review.json
  [ ! -s .local/prep-context.env ] || source .local/prep-context.env || return 1
  case "$PREP_REVIEW_MODE" in
    ready) ;;
    correction) review_path=.local/correction-review.json ;;
    *) return 1 ;;
  esac
  jq -c '.tests.preExistingCi // empty' "$review_path"
)

# A correction's review authority must survive every awaited admission read.
# Normal READY preparation keeps its existing contract; the nonempty snapshot
# also detects loss of correction mode during an operation.
correction_review_snapshot() (
  local pr="$1" purpose="${2:-qualified}" PREP_REVIEW_MODE=""
  [ -s .local/prep-context.env ] || return 0
  source .local/prep-context.env || return 1
  [ "$PREP_REVIEW_MODE" = correction ] || return 0
  case "$purpose" in
    qualified) require_prepared_review "$pr" >/dev/null || return 1 ;;
    proof) require_proof_publication_review "$pr" >/dev/null || return 1 ;;
    *) return 1 ;;
  esac
  local receipt oid
  for receipt in \
    .local/prep-context.env .local/pr-meta.json .local/pr-meta.env \
    .local/review.json \
    .local/correction-review.json \
    .local/correction-incoming-review.json \
    .local/pending-proof-acceptance.json \
    .local/prepare-baseline.json \
    .local/prep.env .local/prepare-push-result.env .local/prepare-sync-result.env; do
    oid=absent
    if [ -e "$receipt" ] || [ -L "$receipt" ]; then
      [ -f "$receipt" ] && [ ! -L "$receipt" ] || return 1
      oid=$(pr_git hash-object --no-filters -- "$receipt") || return 1
    else
      case "$receipt" in
        # Preserve the fixed snapshot inventory for ordinary baseline admission.
        .local/pending-proof-acceptance.json) continue ;;
        .local/prep.env|.local/prepare-push-result.env|.local/prepare-sync-result.env|.local/prepare-baseline.json) ;;
        *) return 1 ;;
      esac
    fi
    printf '%s %s\n' "$receipt" "$oid"
  done
)

# Incoming succession validates retained review bytes without review_guard:
# that guard can recover a journal or change the checkout through enter_worktree.
incoming_workflow_review_snapshot() (
  local pr="$1" head="$2" tree="$3" review="$4" snapshot
  local PR_NUMBER="" PR_HEAD_SHA="" REVIEW_MODE=""
  snapshot=$(pr_batch_wrapper_git workflow-ready-snapshot "$canonical_repo_root" "$pr" "$PWD" "$head" "$tree" "$review" incoming) || return 1
  source .local/pr-meta.env || return 1
  source .local/review-mode.env || return 1
  [ "$PR_NUMBER" = "$pr" ] && [ "$PR_HEAD_SHA" = "$head" ] && [ "$REVIEW_MODE" = pr ] || {
    echo "Incoming workflow succession requires the exact ordinary PR review." >&2; return 1;
  }
  validate_review_artifact_data && require_ready_review_recommendation || return 1
  printf '%s\n' "$snapshot"
)

# READY succession is deliberately narrower than ordinary preparation: no
# incoming-only review, local/hosted alias, correction or pending-proof authority.
ready_workflow_review_snapshot() (
  local pr="$1" head="$2" tree="$3" review="$4"
  local PR_NUMBER="" PR_HEAD="" PR_HEAD_SHA_BEFORE="" PREP_BRANCH="" PREP_REVIEW_MODE=""
  local PREP_INCOMING_JSON_OID="" PREP_BASELINE_REFRESH_HEAD="" PREP_BASELINE_REFRESH_OID=""
  local REVIEW_MODE="" PR_HEAD_SHA="" prepared_branch
  for receipt in prep-context.env pr-meta.env review-mode.env prep.env; do
    [ -f ".local/$receipt" ] && [ ! -L ".local/$receipt" ] || return 1
  done
  source .local/prep-context.env || return 1
  [ "$PR_NUMBER" = "$pr" ] && [ "$PREP_REVIEW_MODE" = ready ] &&
    [ "$PR_HEAD_SHA_BEFORE" = "$head" ] &&
    [ -z "$PREP_INCOMING_JSON_OID$PREP_BASELINE_REFRESH_HEAD$PREP_BASELINE_REFRESH_OID" ] || {
    echo "READY workflow succession requires exact ordinary preparation identity." >&2; return 1;
  }
  prepared_branch="$PR_HEAD"
  PR_NUMBER="" PR_HEAD=""
  source .local/pr-meta.env || return 1
  source .local/review-mode.env || return 1
  [ "$PR_NUMBER" = "$pr" ] && [ "$PR_HEAD_SHA" = "$head" ] &&
    [ "$PR_HEAD" = "$prepared_branch" ] && [ "$REVIEW_MODE" = pr ] &&
    [ "$(pr_git rev-parse HEAD)" = "$head" ] &&
    [ "$(pr_git branch --show-current)" = "$PREP_BRANCH" ] || {
    echo "READY workflow succession requires the same reviewed, prepared and hosted candidate." >&2; return 1;
  }
  pr_git verify-commit "$head" >/dev/null 2>&1 || return 1
  (
    local PR_NUMBER="" PR_HEAD="" PR_HEAD_SHA_BEFORE="" PREP_HEAD_SHA="" LOCAL_PREP_HEAD_SHA=""
    source .local/prep.env || return 1
    [ "$PR_NUMBER" = "$pr" ] && [ "$PR_HEAD" = "$prepared_branch" ] &&
      [ "$PR_HEAD_SHA_BEFORE" = "$head" ] && [ "$PREP_HEAD_SHA" = "$head" ] &&
      [ "$LOCAL_PREP_HEAD_SHA" = "$head" ]
  ) || { echo "READY succession requires exact completed preparation, without commit aliases." >&2; return 1; }
  validate_review_artifact_data && require_ready_review_recommendation || return 1
  pr_batch_wrapper_git workflow-ready-snapshot "$canonical_repo_root" "$pr" "$PWD" "$head" "$tree" "$review"
)

correction_review_snapshot_with_publication() {
  # Derive the successor from retained authority, not a fresh post-push snapshot
  # that could accidentally admit unrelated review or receipt changes.
  local snapshot="$1" result_path="$2" result_oid="$3" path oid found=false
  case "$result_path" in
    .local/prepare-push-result.env|.local/prepare-sync-result.env) ;;
    *) echo "Correction publication requires a named preparation receipt." >&2; return 1 ;;
  esac
  while read -r path oid; do
    if [ "$path" = "$result_path" ]; then
      oid="$result_oid"
      found=true
    fi
    printf '%s %s\n' "$path" "$oid"
  done <<< "$snapshot"
  [ "$found" = true ]
}

verify_correction_review_snapshot() {
  local pr="$1" expected="$2" current
  [ -n "$expected" ] || return 0
  current=$(correction_review_snapshot "$pr" "${3:-qualified}") || return 1
  if [ "$expected" != "$current" ]; then
    echo "Correction review authority changed during admission; no publication or merge is authorized." >&2
    return 1
  fi
}

# Pure local admission: malformed or unfinished input must not start a fetch or
# leave an operation lock behind. This does not establish remote freshness.
review_artifact_preflight() (
  local pr="$1" ready="${2:-false}" root state target
  root=$(common_repo_root) || return 1
  state=$(pr_worktree_state "$root/.worktrees/pr-$pr" "" entry) || return 1
  target=$(printf '%s\n' "$state" | jq -er 'select(.present == true) | .path') || {
    echo "Missing PR review worktree. Run: scripts/pr review-init $pr"
    return 1
  }
  cd "$target" || return 1
  require_artifact .local/review.json || return 1
  require_artifact .local/pr-meta.json || return 1
  require_artifact .local/pr-meta.env || return 1
  node "$(review_artifacts_helper_path)" validate .local/review.json .local/pr-meta.json || return 1
  if [ "$(jq -r '.number' .local/pr-meta.json)" != "$pr" ]; then
    echo "Review artifact identity mismatch: expected PR #$pr. Re-run scripts/pr review-init $pr"
    return 1
  fi
  case "$ready" in
    true) require_ready_review_recommendation || return 1 ;;
    correction) require_correction_review_recommendation || return 1 ;;
    prepared)
      # Ordinary READY remains sufficient. A truthful incoming NEEDS WORK may
      # reach merge only through the exact correction owner's local validation.
      if ! jq -e '.recommendation == "READY FOR /prepare-pr"' .local/review.json >/dev/null; then
        run_prepared_correction_review "$pr" validate-preflight >/dev/null || return 1
      fi
      ;;
  esac
)

review_validate_artifacts() {
  local pr="$1"
  # Callers use an OR-list to keep pre-mutation failures reversible; Bash disables
  # errexit within that context, so every artifact and exact-head guard must propagate.
  review_artifact_preflight "$pr" "${2:-false}" || return 1
  review_guard "$pr" || return 1
  require_artifact .local/review.json || return 1
  require_artifact .local/pr-meta.json || return 1

  if [ "${REVIEW_MODE:-}" != "pr" ]; then
    echo "Review artifact validation requires the reviewed PR head, not main-baseline mode."
    return 1
  fi

  validate_review_artifact_data || return 1

  echo "review artifacts validated"
  print_review_stdout_summary
}

review_tests() {
  local pr="$1"
  shift
  if [ "$#" -lt 1 ]; then
    echo "Usage: scripts/pr review-tests <PR> <test-file> [<test-file> ...]"
    exit 2
  fi

  review_guard "$pr" || return 1

  local test_mode="$REVIEW_MODE" candidate_sha="$PR_HEAD_SHA"
  local main_checkpoint_sha="$PR_MAIN_SHA" baseline_sha="${REVIEW_BASELINE_SHA:-}" test_head
  test_head=$(pr_git rev-parse HEAD) || return 1

  local target
  for target in "$@"; do
    if [ ! -f "$target" ]; then
      echo "Missing test target file: $target"
      exit 1
    fi
  done

  mark_pr_operation_side_effects_started
  bootstrap_deps_if_needed

  local run_log=".local/review-tests-run.log"
  run_quiet_logged "pnpm test" "$run_log" pnpm test -- "$@"

  local missing_run=()
  for target in "$@"; do
    local base
    base=$(basename "$target")
    if ! rg -F -q "$target" "$run_log" && ! rg -F -q "$base" "$run_log"; then
      missing_run+=("$target")
    fi
  done

  if [ "${#missing_run[@]}" -gt 0 ]; then
    echo "These requested targets were not observed in vitest run output:"
    printf ' - %s\n' "${missing_run[@]}"
    exit 1
  fi

  # Security: shell-escape values to prevent command injection when sourced.
  {
    printf '%s=%q\n' \
      REVIEW_TESTS_AT "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
      REVIEW_TEST_TARGET_COUNT "$#" \
      REVIEW_TEST_PR_NUMBER "$pr" \
      REVIEW_TEST_MAIN_CHECKPOINT_SHA "$main_checkpoint_sha" \
      REVIEW_TEST_CANDIDATE_SHA "$candidate_sha" \
      REVIEW_TEST_HEAD_SHA "$test_head" \
      REVIEW_TEST_MODE "$test_mode" || return 1
    if [ "$test_mode" = main ]; then
      printf '%s=%q\n' REVIEW_TEST_BASELINE_SHA "$baseline_sha" || return 1
    fi
  } > .local/review-tests.env || return 1

  echo "review tests passed and were observed in output"
}

review_init() {
  local pr="$1" review_target="${2:-main}"
  local json pr_url reset_to_main=true
  if [ "$review_target" = pr ]; then
    reset_to_main=false
  fi
  # Metadata reads are read-only, so fetching before the side-effect marker keeps a
  # transient GitHub failure inside the lock's auto-release window.
  json=$(pr_meta_json "$pr" false) || return 1

  enter_worktree "$pr" "$reset_to_main" || return 1
  if [ "$(printf '%s\n' "$json" | jq -r .baseRefOid)" != "$PR_MAIN_SHA" ]; then
    # Cold provisioning can outlive the metadata's base. Collect a new snapshot
    # before acquisition rather than compare files from different main states.
    json=$(pr_meta_json "$pr" false) || return 1
  fi
  pr_url=$(printf '%s\n' "$json" | jq -r .url)

  local expected_sha detached_sha=""
  expected_sha=$(pr_view_string_field "$json" headRefOid "$pr") || return 1
  if [ "$review_target" = pr ]; then
    local source_ref
    source_ref=$(pr_git rev-parse --symbolic-full-name HEAD) || return 1
    if [ "$source_ref" = "refs/heads/pr-$pr" ]; then
      # Fetch cannot update a checked-out PR branch. Detach in place through
      # the recovered transition so setup does not have to visit main.
      checkout_pr_worktree_target "$pr" HEAD || return 1
      detached_sha=$(pr_git rev-parse --verify HEAD) || return 1
    fi
  fi
  fetch_pr_head "$pr" "$expected_sha" "refs/heads/pr-$pr" "$json" || return 1
  verify_pr_metadata_identity "$pr" "$json" "$PR_HEAD_OBSERVATION" || return 1
  if [ "$review_target" = pr ]; then
    if [ "$detached_sha" != "$expected_sha" ]; then
      checkout_pr_worktree_target "$pr" "$expected_sha" || return 1
    fi
    # Checkout can wait on missing objects. Check live identity again before
    # publishing metadata and artifacts for the candidate we just checked out.
    local live_observation
    live_observation=$(read_pr_observation "$pr") || return 1
    verify_pr_metadata_identity "$pr" "$json" "$live_observation" || return 1
  fi
  local mb
  mb=$(pr_git merge-base "$PR_MAIN_SHA" "$expected_sha") || return 1
  write_pr_meta_files "$json" || return 1

  # Security: shell-escape values to prevent command injection when sourced.
  printf '%s=%q\n' \
    PR_NUMBER "$pr" \
    MERGE_BASE "$mb" \
    REVIEW_STARTED_AT "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    > .local/review-context.env || return 1
  set_review_mode "$review_target" "$pr" "$PR_MAIN_SHA" || return 1
  if [ "$review_target" = pr ]; then
    init_review_artifacts_for_checkout "$pr" || return 1
  fi

  printf '%s\n' "$json" | jq '{number,title,url,state,isDraft,author:.author.login,base:.baseRefName,head:.headRefName,headSha:.headRefOid,headRepo:.headRepository.nameWithOwner,additions,deletions,files:.changedFiles}'
  echo "worktree=$PWD"
  echo "pr_url=$pr_url"
  echo "merge_base=$mb"
  echo "branch=$(pr_git branch --show-current)"
  echo "wrote=.local/pr-meta.json .local/pr-meta.env .local/review-context.env .local/review-mode.env"
  if [ "$review_target" = pr ]; then
    echo "Candidate is checked out. Run scripts/pr review-checkout-main $pr only to inspect the baseline in the worktree."
    echo "Guard before writeout: scripts/pr review-guard $pr"
    return 0
  fi
  cat <<EOF_GUIDE
Review guidance:
- Inspect main baseline: scripts/pr review-checkout-main $pr
- Inspect PR head:      scripts/pr review-checkout-pr $pr
- Guard before writeout: scripts/pr review-guard $pr
EOF_GUIDE
}
