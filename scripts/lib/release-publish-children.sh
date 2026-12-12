#!/usr/bin/env bash
# Shared owner for trusted release child dispatch, approval, and completion.
set -euo pipefail

openclaw_npm_expected_workflow_ref="${GITHUB_REF}"
openclaw_npm_expected_workflow_sha="${PARENT_WORKFLOW_SHA}"
openclaw_npm_run_attempt=""

if [[ "${RELEASE_TAG:-}" == *-alpha.* || "${RELEASE_NPM_DIST_TAG:-}" == alpha || "${GITHUB_REF}" == *tideclaw/alpha/* ]]; then
  echo "Alpha releases are retired; use a beta prerelease." >&2
  return 1 2>/dev/null || exit 1
fi

# Read-only gh calls retry transient API failures; mutations never retry here.
gh_read() {
  local attempt output status stderr_file
  local retryable='HTTP[^0-9]*(5[0-9]{2}|429)|rate limit|timeout|timed out|connection|EOF|TLS'
  if [[ "$1" == --accepted-run ]]; then
    # GitHub can return 404 just after returning the exact run ID from dispatch.
    retryable+='|HTTP[^0-9]*404'
    shift
  fi
  # Child watchers run concurrently; each read owns its diagnostic file.
  stderr_file="$(mktemp "${RUNNER_TEMP:-/tmp}/gh-read-stderr.XXXXXX")" || return 1
  for attempt in 1 2 3 4; do
    if output="$(gh "$@" 2>"$stderr_file")"; then
      rm -f "$stderr_file"
      printf '%s\n' "$output"
      return 0
    else
      status=$?
    fi
    if [[ "$attempt" == 4 ]] || ! grep -Eiq "$retryable" "$stderr_file"; then
      cat "$stderr_file" >&2
      rm -f "$stderr_file"
      return "$status"
    fi
    echo "::warning::gh read failed transiently (attempt ${attempt}); retrying." >&2
    sleep $((5 * 2 ** (attempt - 1)))
  done
}

record_postpublish_diagnostics() {
  CHILD_PLUGIN_NPM_RUN_ID="${plugin_npm_run_id:-${CHILD_PLUGIN_NPM_RUN_ID:-}}" \
    CHILD_PLUGIN_CLAWHUB_RUN_ID="${plugin_clawhub_run_id:-${CHILD_PLUGIN_CLAWHUB_RUN_ID:-}}" \
    CHILD_PLUGIN_CLAWHUB_BOOTSTRAP_RUN_ID="${plugin_clawhub_bootstrap_run_id:-${CHILD_PLUGIN_CLAWHUB_BOOTSTRAP_RUN_ID:-}}" \
    CHILD_OPENCLAW_NPM_RUN_ID="${openclaw_npm_run_id:-${CHILD_OPENCLAW_NPM_RUN_ID:-}}" \
    node --import "${GITHUB_WORKSPACE}/.release-harness/scripts/tsx.mjs" \
      "${GITHUB_WORKSPACE}/.release-harness/scripts/lib/release-beta-verifier.ts" "$1" \
    || echo "Warning: postpublish diagnostics unavailable; primary result unchanged." >&2
}

print_release_resume_command() {
  local accepted_run="${1:-}" inputs_json command release_version guidance
  inputs_json="$(jq -ce '.inputs | select(type == "object")' "$GITHUB_EVENT_PATH")" || return 1
  guidance="Prepared button releases recover through a new Release Button run with the same prepared artifact. For direct publication, reconcile any dispatched core child's outcome before retrying. Use these frozen inputs only after confirming no publisher accepted the package."
  if [[ -z "$(jq -r '.prepared_plugins // empty' <<< "$inputs_json")" ]]; then
    accepted_run="${accepted_run:-$(jq -r '.openclaw_npm_resume_run_id // empty' <<< "$inputs_json")}"
    if [[ -n "$accepted_run" ]]; then
      inputs_json="$(jq -c --arg run "$accepted_run" '.openclaw_npm_resume_run_id = $run' <<< "$inputs_json")" || return 1
      release_version="$(jq -er '.tag | ltrimstr("v")' <<< "$inputs_json")" || return 1
      guidance="Resume from original core npm run ${accepted_run}. Until the exact version is visible, the command only reads npm. Retry the read after propagation; do not start a new publish."
    fi
  fi
  printf -v command 'printf %%s %q | gh workflow run openclaw-release-publish.yml --repo %q --ref %q --json' \
    "$inputs_json" "$GITHUB_REPOSITORY" "$GITHUB_REF_NAME"
  if [[ -n "${release_version:-}" ]]; then
    printf -v command 'npm view --prefer-online --registry=https://registry.npmjs.org %q version && %s' \
      "openclaw@${release_version}" "$command"
  fi
  printf 'Release recovery command:\n%s\n' "$command"
  {
    printf '\n### Resume publication\n\n'
    printf '%s\n' "$guidance"
    printf '```bash\n%s\n```\n' "$command"
  } >> "$GITHUB_STEP_SUMMARY"
}

is_stable_release() {
  [[ "${RELEASE_NPM_DIST_TAG}" != "extended-stable" && "${RELEASE_TAG}" != *"-beta."* ]]
}

is_android_release() {
  [[ "${RELEASE_NPM_DIST_TAG}" != "extended-stable" && "${RELEASE_TAG}" =~ ^v[0-9]{4}\.[1-9][0-9]*\.[1-9][0-9]*(-[1-9][0-9]*)?$ ]]
}

resolve_child_workflow_ref() {
  local workflow_full_ref="$1"

  if [[ "${workflow_full_ref}" =~ ^refs/tags/(release-publish/[a-f0-9]{12}-[1-9][0-9]*)$ ]]; then
    # Request validation already proves this is the exact live
    # lightweight tag; dispatch revalidates it immediately before use.
    printf '%s\n' "${BASH_REMATCH[1]}"
    return 0
  fi

  if [[ "${workflow_full_ref}" == *tideclaw/alpha/* ]]; then
    echo "Alpha releases are retired; use protected release-publish tooling for a beta prerelease." >&2
    return 1
  fi

  echo "Publish children require the parent to run from a protected release-publish tag." >&2
  return 1
}

verify_child_run_sha() {
  local workflow="$1"
  local run_id="$2"
  local expected_sha="$3"
  local run_json child_head_sha child_url attempt

  run_json=""
  for attempt in $(seq 1 12); do
    if run_json="$(gh_read run view --repo "$GITHUB_REPOSITORY" "$run_id" --json headSha,url 2>/dev/null)"; then
      child_head_sha="$(printf '%s' "$run_json" | jq -r '.headSha // ""')"
      if [[ -n "$child_head_sha" ]]; then
        break
      fi
    fi
    if [[ "$attempt" != "12" ]]; then
      sleep 5
    fi
  done

  child_head_sha="$(printf '%s' "$run_json" | jq -r '.headSha // ""' 2>/dev/null || true)"
  child_url="$(printf '%s' "$run_json" | jq -r '.url // ""' 2>/dev/null || true)"
  if [[ "$child_head_sha" != "$expected_sha" ]]; then
    echo "${workflow} child run ${run_id} used workflow SHA ${child_head_sha:-<missing>}, expected ${expected_sha}: ${child_url}" >&2
    gh run cancel --repo "$GITHUB_REPOSITORY" "$run_id" >/dev/null 2>&1 || true
    return 1
  fi
}

cleanup_clawhub_children() {
  local run_id run_json failed=0
  for run_id in "${RELEASE_CLAWHUB_RUN_ID:-${CHILD_PLUGIN_CLAWHUB_RUN_ID:-}}" "${RELEASE_CLAWHUB_BOOTSTRAP_RUN_ID:-${CHILD_PLUGIN_CLAWHUB_BOOTSTRAP_RUN_ID:-}}" "${CHILD_CLAWHUB_RECOVERY_RUN_ID:-}"; do
    [[ -n "$run_id" ]] || continue
    run_json="$(gh_read api "repos/${GITHUB_REPOSITORY}/actions/runs/${run_id}")" || { failed=1; continue; }
    [[ "$(jq -r '.status' <<< "$run_json")" != completed ]] || continue
    # A cancel request does not end a job waiting on an environment gate
    # (Plugin ClawHub New's clawhub-plugin-bootstrap); reject it first.
    reject_pending_deployments "$run_id"
    if ! gh run cancel --repo "$GITHUB_REPOSITORY" "$run_id"; then
      echo "::warning::Could not cancel ClawHub child ${run_id}; inspect https://github.com/${GITHUB_REPOSITORY}/actions/runs/${run_id}." >&2
      failed=1
    fi
  done
  return "$failed"
}

reject_pending_deployments() {
  local run_id="$1" pending_json env_id error hint
  local endpoint="repos/${GITHUB_REPOSITORY}/actions/runs/${run_id}/pending_deployments"
  if ! pending_json="$(gh_read api "$endpoint")"; then
    echo "::notice::Could not read pending deployments for child ${run_id}; continuing cancellation." >&2
    return 0
  fi
  while IFS= read -r env_id; do
    if ! error="$(gh api -X POST "$endpoint" -F "environment_ids[]=${env_id}" -f state=rejected \
      -f comment="Superseded release child; rejected by publish parent ${GITHUB_RUN_ID}/${GITHUB_RUN_ATTEMPT}" 2>&1 >/dev/null)"; then
      hint="$(print_child_cancel_hint "$run_id" "$env_id" 2>&1)"
      echo "::warning::Child ${run_id} gate rejection failed (${error}); ${hint}" >&2
      echo "- Child ${run_id} gate rejection failed; ${hint}" >> "$GITHUB_STEP_SUMMARY"
    fi
  done < <(jq -r '.[].environment.id' <<< "$pending_json")
}

release_child_has_no_active_jobs() {
  local jobs_json
  jobs_json="$(gh_read run view --repo "$GITHUB_REPOSITORY" "$1" --json jobs)" || return 1
  jq -e '.jobs | length > 0 and all(.status != "in_progress")' <<< "$jobs_json" >/dev/null
}

cleanup_waiting_npm_children() {
  local run_id run_json failed=0
  for run_id in "${CHILD_PLUGIN_NPM_RUN_ID:-}" "${CHILD_OPENCLAW_NPM_RUN_ID:-}"; do
    [[ -n "$run_id" ]] || continue
    run_json="$(gh_read api "repos/${GITHUB_REPOSITORY}/actions/runs/${run_id}")" || { failed=1; continue; }
    [[ "$(jq -r '.status' <<< "$run_json")" != completed ]] || continue
    release_child_has_no_active_jobs "$run_id" || continue
    gh run cancel --repo "$GITHUB_REPOSITORY" "$run_id" >&2 || failed=1
  done
  return "$failed"
}

print_child_cancel_hint() {
  local endpoint="repos/${GITHUB_REPOSITORY}/actions/runs/$1/pending_deployments"
  echo "Inspect https://github.com/${GITHUB_REPOSITORY}/actions/runs/$1. GET ${endpoint} for environment IDs; needs a reviewer: gh api -X POST ${endpoint} -F 'environment_ids[]=${2:-<id>}' -f state=rejected -f comment='Reject stale release gate'; gh run cancel --repo ${GITHUB_REPOSITORY} $1." >&2
}

sweep_superseded_children() {
  local workflow="$1" run_state runs run run_id title tuple parent_id parent_attempt parent_json run_json hint
  local parent_started_at="" deadline=$((SECONDS + ${RELEASE_CHILD_SWEEP_TIMEOUT_SECONDS:-300}))
  release_active_children=""
  if [[ "$workflow" == plugin-npm-release.yml ]]; then
    # Plugin npm titles carry no parent tuple. Reclaim them only while no other
    # core publish parent is live, so a waiting child's owner is necessarily terminal.
    # The protected workflow names detached ClawHub runs explicitly; they never
    # own npm children and must not prevent reclamation of an old npm slot.
    for run_state in requested action_required waiting pending queued in_progress; do
      runs="$(gh_read run list --repo "$GITHUB_REPOSITORY" --workflow openclaw-release-publish.yml \
        --status "$run_state" --limit 1000 --json databaseId,displayTitle,headBranch)" || return 1
      if jq -e --arg id "$GITHUB_RUN_ID" '
        length >= 1000 or any(.[]; (.databaseId | tostring) != $id and
          (((.displayTitle // "") | startswith("ClawHub registry update [")) and
           ((.headBranch // "") | test("^release-publish/[a-f0-9]{12}-[1-9][0-9]*$")) | not))
      ' <<< "$runs" >/dev/null; then
        echo "Another publish parent is live; leaving waiting plugin npm children to it." >&2
        return 0
      fi
    done
    parent_json="$(gh_read api "repos/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}")" || return 1
    parent_started_at="$(jq -er '.run_started_at | strings' <<< "$parent_json")" || return 1
  fi
  for run_state in requested action_required waiting pending queued in_progress; do
    runs="$(gh_read run list --repo "$GITHUB_REPOSITORY" --workflow "$workflow" \
      --status "$run_state" --limit 1000 --json databaseId,displayTitle,headBranch,url,createdAt)" || return 1
    # A capped inventory cannot prove that a new publisher has a free slot.
    [[ "$(jq 'length' <<< "$runs")" -lt 1000 ]] || return 1
    while IFS= read -r run; do
      run_id="$(jq -r '.databaseId' <<< "$run")"
      title="$(jq -r '.displayTitle // ""' <<< "$run")"
      release_active_children+="${run}"$'\n'
      if [[ "$workflow" == plugin-npm-release.yml ]]; then
        [[ "$title" == "Plugin NPM Release ["*"] ${TARGET_SHA}" &&
          "$run_id" != "${CHILD_PLUGIN_NPM_RUN_ID:-}" && "$run_id" != "${plugin_npm_run_id:-}" ]] || continue
        jq -e --arg started "$parent_started_at" '.createdAt < $started' <<< "$run" >/dev/null || continue
      else
        tuple="${title#"${workflow} [${RELEASE_TAG:-}] publish parent="}"
        [[ "$tuple" =~ ^([1-9][0-9]*)/([1-9][0-9]*)$ && "$tuple" != "${GITHUB_RUN_ID}/${GITHUB_RUN_ATTEMPT}" ]] || continue
        parent_id="${BASH_REMATCH[1]}" parent_attempt="${BASH_REMATCH[2]}"
      fi
      run_json="$(gh_read api "repos/${GITHUB_REPOSITORY}/actions/runs/${run_id}")" || return 1
      jq -e --arg repo "$GITHUB_REPOSITORY" --arg workflow ".github/workflows/${workflow}" \
        --arg title "$title" --arg id "$run_id" --arg started "$parent_started_at" '
        (.id | tostring) == $id and .repository.full_name == $repo and .head_repository.full_name == $repo and
        .event == "workflow_dispatch" and (.path | split("@")[0]) == $workflow and
        .actor.login == "github-actions[bot]" and .display_title == $title and
        ($started == "" or (.created_at | strings) < $started)
      ' <<< "$run_json" >/dev/null || continue
      if [[ "$(jq -r '.status' <<< "$run_json")" == completed ]]; then
        release_active_children="${release_active_children%"${run}"$'\n'}"
        continue
      fi
      release_child_has_no_active_jobs "$run_id" || continue
      if [[ "$workflow" != plugin-npm-release.yml ]]; then
        parent_json="$(gh_read api "repos/${GITHUB_REPOSITORY}/actions/runs/${parent_id}")" || return 1
        # Correlation is not authority: preserve live or successful parents,
        # except an earlier attempt of this same parent run.
        jq -e --arg repo "$GITHUB_REPOSITORY" --arg id "$parent_id" --argjson attempt "$parent_attempt" \
          --arg current "$GITHUB_RUN_ID" --argjson current_attempt "$GITHUB_RUN_ATTEMPT" '
          (.id | tostring) == $id and .repository.full_name == $repo and .head_repository.full_name == $repo and
          .event == "workflow_dispatch" and (.path | split("@")[0]) == ".github/workflows/openclaw-release-publish.yml" and
          (if $id == $current then .run_attempt == $current_attempt and $attempt < $current_attempt
           else .run_attempt == $attempt and .status == "completed" and
             (.conclusion == "failure" or .conclusion == "cancelled" or .conclusion == "timed_out") end)
        ' <<< "$parent_json" >/dev/null || continue
      fi
      reject_pending_deployments "$run_id"
      gh run cancel --repo "$GITHUB_REPOSITORY" "$run_id" >&2 || echo "::warning::Child ${run_id} cancellation request failed." >&2
      # GitHub cancellation is asynchronous; share one budget across all children.
      while true; do
        run_json="$(gh_read api "repos/${GITHUB_REPOSITORY}/actions/runs/${run_id}")" || return 1
        [[ "$(jq -r '.status' <<< "$run_json")" != completed ]] || break
        if (( SECONDS >= deadline )); then
          hint="Superseded ${workflow} child cancellation unconfirmed. $(print_child_cancel_hint "$run_id" 2>&1)"
          echo "::warning::${hint}" >&2
          echo "- ${hint}" >> "$GITHUB_STEP_SUMMARY"
          # Only core npm has a per-run publish slot and a live-parent check
          # immediately before publication; the plugin slots remain occupied.
          if [[ "$workflow" != openclaw-npm-release.yml ]]; then
            echo "Publisher slot for ${workflow} remains occupied; refusing before child dispatch." >&2
            return 1
          fi
          break
        fi
        sleep 5
      done
      release_active_children="${release_active_children%"${run}"$'\n'}"
      if [[ "$(jq -r '.status' <<< "$run_json")" == completed ]]; then
        echo "- Reclaimed superseded ${workflow} child: https://github.com/${GITHUB_REPOSITORY}/actions/runs/${run_id}" >> "$GITHUB_STEP_SUMMARY"
      fi
    done < <(jq -c --arg status "$run_state" '.[] + {status: $status}' <<< "$runs")
  done
}

require_clawhub_dispatch_available() {
  local workflow_ref="$1" workflow="${2:-plugin-clawhub-release.yml}"
  local run run_id title branch
  sweep_superseded_children "$workflow" || return 1
  while IFS= read -r run; do
    [[ -n "$run" ]] || continue
    run_id="$(jq -r '.databaseId' <<< "$run")"
    title="$(jq -r '.displayTitle // ""' <<< "$run")"
    branch="$(jq -r '.headBranch // ""' <<< "$run")"
    if [[ "$title" != "${workflow} [${RELEASE_TAG:-}] publish parent="* ]] &&
      [[ "$title" == "${workflow} ["*"] publish parent="* || "$title" == "${workflow} ["*"] validation parent="* || "$branch" != "$workflow_ref" || "$workflow" == plugin-clawhub-new.yml ]]; then
      # Only the normal publisher retains the unidentified same-ref slot guard.
      continue
    fi
    echo "ClawHub dispatch blocked by $(jq -r '.status' <<< "$run") run: $(jq -r '.url' <<< "$run")" >&2
    echo "Either wait for that run, or reject its pending deployment and cancel it." >&2
    print_child_cancel_hint "$run_id"
    return 1
  done <<< "$release_active_children"
}

report_child_dispatch_unknown() {
  local workflow="$1" workflow_ref="$2" reason="$3" message
  message="Child dispatch acceptance unknown (${reason}): parent=${GITHUB_RUN_ID}/${GITHUB_RUN_ATTEMPT}, parent_workflow=openclaw-release-publish.yml, parent_ref=${GITHUB_REF}, workflow=${workflow}, ref=${workflow_ref}. Hold publication and manually reconcile the original parent attempt and workflow dispatch before any retry; do not blindly redispatch."
  echo "::error::${message}" >&2
  echo "- ${message}" >> "$GITHUB_STEP_SUMMARY"
}

dispatch_workflow_at_ref() {
  local workflow_ref="$1"
  local expected_sha="$2"
  shift 2
  local workflow="$1"
  shift

  local dispatch_body dispatch_response encoded_workflow_ref field key resolved_workflow_sha run_id run_url value
  encoded_workflow_ref="$(jq -rn --arg value "$workflow_ref" '$value | @uri')"
  resolved_workflow_sha="$(
    gh_read api "repos/${GITHUB_REPOSITORY}/commits/${encoded_workflow_ref}" \
      --jq '.sha | select(test("^[a-f0-9]{40}$"))'
  )"
  if [[ "$resolved_workflow_sha" != "$expected_sha" ]]; then
    echo "Child workflow ref ${workflow_ref} resolved to ${resolved_workflow_sha}, expected ${expected_sha}; refusing dispatch." >&2
    exit 1
  fi

  local inputs_json='{}'
  while (( $# > 0 )); do
    if [[ "$1" != "-f" && "$1" != "--raw-field" && "$1" != "-F" && "$1" != "--field" ]]; then
      echo "Unsupported workflow dispatch argument for ${workflow}: $1" >&2
      exit 1
    fi
    if (( $# < 2 )) || [[ "$2" != *=* ]]; then
      echo "Workflow dispatch fields must use key=value syntax for ${workflow}." >&2
      exit 1
    fi
    field="$2"
    shift 2
    key="${field%%=*}"
    value="${field#*=}"
    inputs_json="$(jq -cn \
      --argjson inputs "$inputs_json" \
      --arg key "$key" \
      --arg value "$value" \
      '$inputs + {($key): $value}')"
  done

  # Carry the exact reviewed exception through the existing publication dispatch owner.
  case "$workflow" in
    openclaw-release-publish.yml|openclaw-npm-release.yml|plugin-npm-release.yml|plugin-clawhub-release.yml|plugin-clawhub-new.yml|plugin-clawhub-recovery.yml)
      if [[ -n "${FAST_TRACK_REQUEST_JSON:-}" ]]; then
        inputs_json="$(jq -ce --arg approval "$FAST_TRACK_REQUEST_JSON" '
          if has("fast_track_request") and .fast_track_request != $approval then
            error("Child fast-track request differs from the parent")
          else . + {fast_track_request: $approval} end' <<< "$inputs_json")" || return 1
      fi
      ;;
  esac

  dispatch_body="$(jq -cn \
    --arg ref "$workflow_ref" \
    --argjson inputs "$inputs_json" \
    '{ref: $ref, inputs: $inputs}')"
  # Ref and asset queries can outlive native qualification. Check the attested
  # approval's exact native attempt after those reads and immediately before POST.
  if [[ "$workflow" == "android-release.yml" ]]; then
    node "${BASH_SOURCE[0]%/*}/../android-native-ci.mjs" \
      "${RUNNER_TEMP}/android-release-approval/approval.json" || return 1
  fi
  # API 2026-03-10 removed return_run_details and always returns the
  # workflow_run_id, API run_url, and browser html_url in a 200 response.
  if [[ "$workflow" == plugin-npm-release.yml && "$(jq -r '.prepared_artifact // ""' <<< "$inputs_json")" != "" ]]; then
    # Reauthenticate Q after all ref/field work, at the existing dispatch owner.
    PREPARED_NPM_ARTIFACT="$(jq -r '.prepared_artifact' <<< "$inputs_json")" \
      PREPARED_NPM_FRV_RUN_ID="$(jq -r '.full_release_validation_run_id // ""' <<< "$inputs_json")" \
      PREPARED_NPM_FRV_RUN_ATTEMPT="$(jq -r '.full_release_validation_run_attempt // ""' <<< "$inputs_json")" \
      PREPARED_NPM_SELECTION_MODE="$(jq -r '.publish_scope' <<< "$inputs_json")" \
      PREPARED_NPM_PLUGINS="$(jq -r '.plugins // ""' <<< "$inputs_json")" \
      PREPARED_NPM_DIST_TAG="$(jq -r '.npm_dist_tag // "default"' <<< "$inputs_json")" \
      node "${BASH_SOURCE[0]%/*}/../plugin-npm-prepared-release.mjs" authorize \
        --source-sha "$(jq -r '.ref' <<< "$inputs_json")" || return 1
  fi
  dispatch_response="$(printf '%s' "$dispatch_body" | gh api \
    --method POST \
    -H "Accept: application/vnd.github+json" \
    -H "X-GitHub-Api-Version: 2026-03-10" \
    "repos/${GITHUB_REPOSITORY}/actions/workflows/${workflow}/dispatches" \
    --input -)" || {
      report_child_dispatch_unknown "$workflow" "$workflow_ref" "POST failed"
      return 1
    }
  run_id="$(printf '%s' "$dispatch_response" | jq -er '.workflow_run_id | tostring | select(test("^[1-9][0-9]*$"))')" || {
    report_child_dispatch_unknown "$workflow" "$workflow_ref" "response has no valid workflow_run_id"
    return 1
  }
  # Record acceptance before optional metadata or awaited verification can fail.
  # This observation is not approval authority; SHA verification still gates use.
  local output_key="" env_key=""
  case "$workflow" in
    openclaw-release-publish.yml) output_key=detached_clawhub_run_id; env_key=RELEASE_DETACHED_CLAWHUB_RUN_ID ;;
    plugin-npm-release.yml) output_key=plugin_npm_run_id; env_key=CHILD_PLUGIN_NPM_RUN_ID ;;
    plugin-clawhub-release.yml) output_key=plugin_clawhub_run_id; env_key=RELEASE_CLAWHUB_RUN_ID ;;
    plugin-clawhub-recovery.yml) output_key=clawhub_recovery_run_id; env_key=CHILD_CLAWHUB_RECOVERY_RUN_ID ;;
    plugin-clawhub-new.yml) output_key=plugin_clawhub_bootstrap_run_id; env_key=RELEASE_CLAWHUB_BOOTSTRAP_RUN_ID ;;
    openclaw-npm-release.yml) output_key=openclaw_npm_run_id; env_key=CHILD_OPENCLAW_NPM_RUN_ID ;;
  esac
  if [[ -n "$output_key" && -n "${GITHUB_OUTPUT:-}" ]]; then
    echo "${output_key}=${run_id}" >> "$GITHUB_OUTPUT" || return 1
  fi
  if [[ -n "$env_key" && -n "${GITHUB_ENV:-}" ]]; then
    echo "${env_key}=${run_id}" >> "$GITHUB_ENV" || return 1
  fi
  run_url="https://github.com/${GITHUB_REPOSITORY}/actions/runs/${run_id}"
  echo "- ${workflow}: accepted run \`${run_id}\` from \`${workflow_ref}\` (${run_url}); workflow SHA verification pending" >> "$GITHUB_STEP_SUMMARY" || return 1
  run_url="$(printf '%s' "$dispatch_response" | jq -r '.html_url | select(type == "string" and length > 0)' 2>/dev/null)" || run_url=""
  run_url="${run_url:-https://github.com/${GITHUB_REPOSITORY}/actions/runs/${run_id}}"
  verify_child_run_sha "$workflow" "$run_id" "$expected_sha" || return 1

  echo "Dispatched ${workflow} from ${workflow_ref} at ${expected_sha}: ${run_url}" >&2
  {
    echo "- ${workflow}: dispatched from \`${workflow_ref}\` at \`${expected_sha}\` (${run_url})"
  } >> "$GITHUB_STEP_SUMMARY"
  printf '%s\n' "${run_id}"
}

dispatch_workflow() {
  dispatch_workflow_at_ref "$CHILD_WORKFLOW_REF" "$PARENT_WORKFLOW_SHA" "$@"
}

verify_bootstrap_workflow_sha() {
  local approved_ref approved_sha
  approved_ref="$(jq -er '.bootstrap.ref | select(type == "string" and length > 0)' "${CLAWHUB_PLAN_PATH}")"
  approved_sha="$(jq -er '.bootstrapWorkflowSha | select(test("^[a-f0-9]{40}$"))' "${CLAWHUB_PLAN_PATH}")"
  [[ "${approved_ref}" == "${CHILD_WORKFLOW_REF}" ]] || {
    echo "Approved ClawHub bootstrap workflow ref ${approved_ref} does not match protected child workflow ref ${CHILD_WORKFLOW_REF}." >&2
    exit 1
  }
  [[ "${approved_sha}" == "${PARENT_WORKFLOW_SHA}" ]] || {
    echo "Approved ClawHub bootstrap workflow SHA ${approved_sha} does not match parent workflow SHA ${PARENT_WORKFLOW_SHA}." >&2
    exit 1
  }
  printf '%s\n' "${approved_sha}"
}

print_pending_deployments() {
  local workflow="$1"
  local run_id="$2"
  local pending_json

  pending_json="$(gh_read api -X GET "repos/${GITHUB_REPOSITORY}/actions/runs/${run_id}/pending_deployments" 2>/dev/null || true)"
  if [[ -z "${pending_json}" ]] || ! printf '%s' "${pending_json}" | jq -e 'length > 0' >/dev/null 2>&1; then
    return 0
  fi

  echo "${workflow} pending environment approval:"
  while IFS=$'\t' read -r env_id env_name can_approve; do
    echo "- env=${env_name} canApprove=${can_approve}"
    echo "  approve: gh api -X POST repos/${GITHUB_REPOSITORY}/actions/runs/${run_id}/pending_deployments -F 'environment_ids[]=${env_id}' -f state=approved -f comment='Approve release gate'"
  done < <(printf '%s' "${pending_json}" | jq -r '.[] | [.environment.id, .environment.name, .current_user_can_approve] | @tsv')
}

# Returns 0 after a matching approval, 1 when no gate is ready yet, and 2 for
# identity or mutation failures that must not be retried as "pending".
approve_pending_deployments() {
  local workflow="$1"
  local run_id="$2"
  local expected_sha="$3"
  local pending_json approved

  if ! verify_child_run_sha "$workflow" "$run_id" "$expected_sha"; then
    echo "${workflow}: refusing environment approval because the child workflow SHA is not approved." >&2
    return 2
  fi

  if ! pending_json="$(gh_read api -X GET "repos/${GITHUB_REPOSITORY}/actions/runs/${run_id}/pending_deployments" 2>/dev/null)"; then
    return 1
  fi
  if [[ -z "${pending_json}" ]] || ! printf '%s' "${pending_json}" | jq -e 'length > 0' >/dev/null 2>&1; then
    return 1
  fi

  approved=0
  while IFS=$'\t' read -r env_id env_name; do
    if [[ -z "${env_id}" ]]; then
      continue
    fi
    echo "${workflow}: approving pending environment ${env_name} (${env_id})"
    if ! gh api -X POST "repos/${GITHUB_REPOSITORY}/actions/runs/${run_id}/pending_deployments" \
      -F "environment_ids[]=${env_id}" \
      -f state=approved \
      -f comment="Approve child release gate after parent release approval" >/dev/null; then
      echo "${workflow}: failed to approve pending environment ${env_name} (${env_id})." >&2
      return 2
    fi
    approved=1
  done < <(printf '%s' "${pending_json}" | jq -r '
    .[] | select(.current_user_can_approve == true) |
    [.environment.id, .environment.name] | @tsv')

  if [[ "${approved}" == "1" ]]; then
    if ! verify_child_run_sha "$workflow" "$run_id" "$expected_sha"; then
      return 2
    fi
    echo "${workflow}: approved available pending environment gates"
    return 0
  fi
  return 1
}

print_failed_run_summary() {
  local run_id="$1"
  local failed_json

  failed_json="$(gh_read run view --repo "$GITHUB_REPOSITORY" "$run_id" --json jobs \
    --jq '.jobs[] | select(.status == "completed" and .conclusion != "success" and .conclusion != "skipped") | {databaseId, name, conclusion, url}' || true)"
  if [[ -z "${failed_json}" ]]; then
    return 0
  fi

  echo "Failed child job summary:"
  printf '%s\n' "${failed_json}"
  while IFS=$'\t' read -r job_id job_name; do
    if [[ -z "${job_id}" ]]; then
      continue
    fi
    echo "--- ${job_name} (${job_id}) log tail ---"
    gh run view --repo "$GITHUB_REPOSITORY" "$run_id" --job "${job_id}" --log 2>/dev/null |
      tail -200 || true
  done < <(printf '%s\n' "${failed_json}" | jq -r '[.databaseId, .name] | @tsv' 2>/dev/null || true)
}

wait_for_run() {
  local workflow="$1"
  local run_id="$2"
  local expected_sha="$3"
  local started_job="${4:-}"
  local approve_environments="${5:-true}"
  local wait_for_terminal="${6:-false}"
  local status conclusion url updated_at created_at duration_seconds duration_label last_state failed_json approval_status run_json jobs_json started_jobs state

  if ! verify_child_run_sha "$workflow" "$run_id" "$expected_sha"; then
    return 1
  fi

  last_state=""
  while true; do
    run_json="$(gh_read run view --repo "$GITHUB_REPOSITORY" "$run_id" --json status,url,updatedAt)"
    status="$(printf '%s' "$run_json" | jq -r '.status')"
    if [[ "$status" == "completed" ]]; then
      break
    fi
    jobs_json="$(gh_read run view --repo "$GITHUB_REPOSITORY" "$run_id" --json jobs --jq '.jobs' || true)"
    # Job-level continue-on-error preserves the run conclusion, not raw job results.
    # Only this notification is optional; publication and admission failures still block.
    failed_json="$(jq -c --arg workflow "$workflow" '
      [.[] | select(.status == "completed" and .conclusion != "success" and .conclusion != "skipped")
        | select(($workflow == "openclaw-npm-release.yml" and
          .name == "Notify Windows of published Gateway packages" and
          (.conclusion == "failure" or .conclusion == "timed_out" or .conclusion == "cancelled")) | not)]
    ' <<< "${jobs_json}")" || return 1
    if [[ -n "${failed_json}" ]] && jq -e 'length > 0' <<< "$failed_json" >/dev/null; then
      echo "${workflow} has failed jobs before the workflow completed: https://github.com/${GITHUB_REPOSITORY}/actions/runs/${run_id}" >&2
      jq '.[] | {name, conclusion, url}' <<< "$failed_json" >&2 || true
      if [[ "$wait_for_terminal" != "true" ]]; then
        print_failed_run_summary "${run_id}"
        return 1
      fi
    fi
    if [[ -n "${started_job}" && -n "${jobs_json}" ]]; then
      started_jobs="$(jq -c --arg name "${started_job}" '[.[] | select(.name == $name)]' <<< "${jobs_json}")" || return 1
      if jq -e 'length > 1' <<< "${started_jobs}" >/dev/null; then
        echo "${workflow} has ambiguous ${started_job} jobs." >&2
        return 1
      fi
      # The publisher can advance independently once its job starts.
      if jq -e 'length == 1 and (.[0].status == "in_progress" or (.[0].status == "completed" and .[0].conclusion == "success"))' <<< "${started_jobs}" >/dev/null; then
        verify_child_run_sha "$workflow" "$run_id" "$expected_sha" || return 1
        echo "${workflow} ${started_job} started: https://github.com/${GITHUB_REPOSITORY}/actions/runs/${run_id}"
        return 0
      fi
    fi
    url="$(printf '%s' "$run_json" | jq -r '.url')"
    updated_at="$(printf '%s' "$run_json" | jq -r '.updatedAt')"
    state="${status}:${updated_at}"
    if [[ "$state" != "$last_state" ]]; then
      echo "${workflow} still ${status} (updated ${updated_at}): ${url}"
      if [[ "${approve_environments}" == "true" ]]; then
        print_pending_deployments "${workflow}" "${run_id}"
      fi
      last_state="$state"
    fi
    # The deployment gate can appear after the run first reports
    # waiting without changing updatedAt. Retry every poll so that
    # propagation lag cannot strand an approved release.
    if [[ "${approve_environments}" == "true" ]]; then
      approval_status=0
      approve_pending_deployments "${workflow}" "${run_id}" "${expected_sha}" ||
        approval_status=$?
      if (( approval_status > 1 )); then
        return 1
      fi
    fi
    sleep 30
  done

  if ! verify_child_run_sha "$workflow" "$run_id" "$expected_sha"; then
    return 1
  fi
  run_json="$(gh_read run view --repo "$GITHUB_REPOSITORY" "$run_id" --json conclusion,url,createdAt,updatedAt)"
  conclusion="$(printf '%s' "$run_json" | jq -r '.conclusion')"
  url="$(printf '%s' "$run_json" | jq -r '.url')"
  created_at="$(printf '%s' "$run_json" | jq -r '.createdAt')"
  updated_at="$(printf '%s' "$run_json" | jq -r '.updatedAt')"
  duration_seconds="$(
    CREATED_AT="${created_at}" UPDATED_AT="${updated_at}" node --input-type=module -e '
      const created = Date.parse(process.env.CREATED_AT ?? "");
      const updated = Date.parse(process.env.UPDATED_AT ?? "");
      const seconds = Number.isFinite(created) && Number.isFinite(updated)
        ? Math.max(0, Math.round((updated - created) / 1000)) : "";
      process.stdout.write(String(seconds) + "\n");
    '
  )"
  if [[ -n "${duration_seconds}" ]]; then
    duration_label="$((duration_seconds / 60))m$(printf '%02d' $((duration_seconds % 60)))s"
  else
    duration_label="unknown duration"
  fi
  echo "${workflow} finished with ${conclusion} in ${duration_label}: ${url}"
  {
    echo "- ${workflow}: ${conclusion} in ${duration_label} (${url})"
  } >> "$GITHUB_STEP_SUMMARY"
  if [[ "$conclusion" != "success" ]]; then
    print_failed_run_summary "${run_id}"
    return 1
  fi
}

wait_for_run_background() {
  local workflow="$1"
  local run_id="$2"
  local expected_sha="$3"
  local result_file="$4"
  local approve_environments="${5:-true}"
  (
    if wait_for_run "${workflow}" "${run_id}" "${expected_sha}" "" "${approve_environments}"; then
      printf 'success\n' > "${result_file}"
    else
      printf 'failure\n' > "${result_file}"
    fi
  ) &
  wait_run_pid="$!"
}

guard_existing_public_release() {
  local release_json release_body release_body_file

  if [[ "${PUBLISH_OPENCLAW_NPM}" != "true" ]]; then
    return 0
  fi
  if ! release_json="$(gh_read release view "${RELEASE_TAG}" --repo "$GITHUB_REPOSITORY" --json isDraft,body 2>/dev/null)"; then
    return 0
  fi
  release_body="$(printf '%s' "${release_json}" | jq -er '.body | strings')" || return 1
  assert_initial_release_body "${release_body}" || return 1
  if [[ "$(printf '%s' "${release_json}" | jq -r '.isDraft')" == "true" ]]; then
    return 0
  fi

  release_body_file="${RUNNER_TEMP}/existing-public-release-body.md"
  printf '%s' "${release_body}" > "${release_body_file}"
  if ! canonical_release_body_matches "${release_body_file}"; then
    echo "Public release notes are no longer canonical; refusing to overwrite them." >&2
    return 1
  fi
  if [[ "${release_body}" != "$(cat "${prepared_release_notes_file}")" ]] &&
    ! grep -Fqx -- "- release SHA: \`${TARGET_SHA}\`" "${release_body_file}"; then
    echo "Public release verification does not match release SHA ${TARGET_SHA}." >&2
    return 1
  fi
  # A partial public release is resumable. The upload owner compares existing
  # immutable evidence and attaches missing assets after registry verification.
  echo "- GitHub release: resuming canonical public page; evidence will be verified and completed" >> "$GITHUB_STEP_SUMMARY"
}

resolve_openclaw_npm_publish_state() {
  local artifact_name manifest_dir manifest_path manifest_sha manifest_tarball_sha published_sha published_tarball_path published_tarball_url release_version
  local resume_state resume_url provenance_path published_sha512

  openclaw_npm_already_published="false"
  if [[ "${PUBLISH_OPENCLAW_NPM}" != "true" ]]; then
    return 0
  fi

  release_version="${RELEASE_TAG#v}"
  if ! npm view --prefer-online "openclaw@${release_version}" version >/dev/null 2>&1; then
    if [[ -n "${OPENCLAW_NPM_RESUME_RUN_ID:-}" ]]; then
      echo "Cannot read openclaw@${release_version} from npm yet; original run ${OPENCLAW_NPM_RESUME_RUN_ID} is pinned. Wait for verified registry readback before resuming; do not start a new publish." >&2
      return 1
    fi
    return 0
  fi

  # A published core package means a prior publish run already got
  # that far. Resume is only safe when the registry serves the exact
  # tarball this tag's preflight built; the same version from any
  # other artifact is immutable on npm and needs a correction tag.
  artifact_name="${PREFLIGHT_ARTIFACT_NAME:-openclaw-npm-preflight-${RELEASE_TAG}}"
  manifest_dir="${RUNNER_TEMP}/openclaw-npm-resume-preflight"
  rm -rf "${manifest_dir}"
  mkdir -p "${manifest_dir}"
  gh run download "${PREFLIGHT_ARTIFACT_RUN_ID}" \
    --repo "${GITHUB_REPOSITORY}" \
    --name "${artifact_name}" \
    --dir "${manifest_dir}"
  manifest_path="${manifest_dir}/preflight-manifest.json"
  manifest_sha="$(jq -er '.releaseSha' "${manifest_path}")"
  manifest_tarball_sha="$(jq -er '.tarballSha256' "${manifest_path}")"
  if [[ "${manifest_sha}" != "${TARGET_SHA}" ]]; then
    echo "openclaw@${release_version} is already on npm but preflight ${PREFLIGHT_ARTIFACT_RUN_ID} was built from ${manifest_sha}, not ${TARGET_SHA}; refusing to resume." >&2
    exit 1
  fi
  published_tarball_url="$(npm view "openclaw@${release_version}" dist.tarball)"
  published_tarball_path="${manifest_dir}/published.tgz"
  # Keep registry identity verification bounded if a connected
  # tarball endpoint stops transferring during a release resume.
  curl -fsSL \
    --connect-timeout 10 \
    --max-time 120 \
    --retry 3 \
    --retry-max-time 180 \
    -o "${published_tarball_path}" "${published_tarball_url}"
  published_sha="$(sha256sum "${published_tarball_path}" | awk '{print $1}')"
  if [[ "${published_sha}" != "${manifest_tarball_sha}" ]]; then
    {
      echo "openclaw@${release_version} is already published on npm but its tarball does not match this tag's preflight artifact."
      echo "Published sha256: ${published_sha}"
      echo "Preflight tarballSha256: ${manifest_tarball_sha}"
      echo "Cut a correction tag instead of resuming this publish."
    } >&2
    exit 1
  fi

  provenance_path="${manifest_dir}/npm-provenance.json"
  curl -fsSL --connect-timeout 10 --max-time 60 --max-filesize 4194304 \
    "https://registry.npmjs.org/-/npm/v1/attestations/openclaw@${release_version}" \
    -o "${provenance_path}"
  published_sha512="$(sha512sum "${published_tarball_path}" | awk '{print $1}')"
  resume_state="$(node --import "${GITHUB_WORKSPACE}/.release-harness/scripts/tsx.mjs" "${GITHUB_WORKSPACE}/.release-harness/scripts/openclaw-npm-resume-run.mts" \
    --repo "${GITHUB_REPOSITORY}" \
    --run-id "${OPENCLAW_NPM_RESUME_RUN_ID}" \
    --version "${release_version}" \
    --tarball-sha512 "${published_sha512}" \
    --provenance-file "${provenance_path}")"
  OPENCLAW_NPM_RESUME_RUN_ID="$(printf '%s' "${resume_state}" | jq -er '.runId')"
  echo "openclaw_npm_resume_run_id=${OPENCLAW_NPM_RESUME_RUN_ID}" >> "$GITHUB_OUTPUT"
  openclaw_npm_run_attempt="$(printf '%s' "${resume_state}" | jq -er '.runAttempt')"
  echo "openclaw_npm_resume_run_attempt=${openclaw_npm_run_attempt}" >> "$GITHUB_OUTPUT"
  resume_url="$(printf '%s' "${resume_state}" | jq -er '.url')"
  openclaw_npm_expected_workflow_ref="$(printf '%s' "${resume_state}" | jq -er '.workflowRef')"
  openclaw_npm_expected_workflow_sha="$(printf '%s' "${resume_state}" | jq -er '.workflowSha')"

  openclaw_npm_already_published="true"
  echo "openclaw@${release_version} is already published on npm with this tag's preflight tarball; resuming from ${resume_url}."
}

resolve_clawhub_release_plan() {
  clawhub_plan_path="${CLAWHUB_PLAN_PATH}"
  test -s "${clawhub_plan_path}"

  echo "Resolved OpenClaw release ClawHub dispatch plan:"
  cat "${clawhub_plan_path}"

  clawhub_workflow_ref="$(jq -r '.clawHubWorkflowRef' "${clawhub_plan_path}")"
  normal_plugins="$(jq -r '.summary.normalPlugins' "${clawhub_plan_path}")"
  bootstrap_plugins="$(jq -r '.summary.bootstrapPlugins' "${clawhub_plan_path}")"
  missing_trusted_plugins="$(jq -r '.summary.missingTrustedPlugins' "${clawhub_plan_path}")"
  normal_plugin_count="$(jq -r '.summary.normalCount' "${clawhub_plan_path}")"
  bootstrap_plugin_count="$(jq -r '.summary.bootstrapCount' "${clawhub_plan_path}")"
  missing_trusted_plugin_count="$(jq -r '.summary.missingTrustedPublisherCount' "${clawhub_plan_path}")"

  {
    echo "### ClawHub release plan"
    echo
    echo "- Normal OIDC candidates: \`${normal_plugin_count}\`"
    echo "- Bootstrap/repair candidates: \`${bootstrap_plugin_count}\`"
    echo "- Existing-package trusted-publisher repairs: \`${missing_trusted_plugin_count}\`"
    if [[ -n "${normal_plugins}" ]]; then
      echo "- Normal plugins: \`${normal_plugins}\`"
    fi
    if [[ -n "${bootstrap_plugins}" ]]; then
      echo "- Bootstrap/repair plugins: \`${bootstrap_plugins}\`"
    fi
    if [[ -n "${missing_trusted_plugins}" ]]; then
      echo "- Trusted-publisher repair plugins: \`${missing_trusted_plugins}\`"
    fi
  } >> "$GITHUB_STEP_SUMMARY"
}

append_clawhub_dispatch_args() {
  local target="$1"
  while IFS=$'\t' read -r key value; do
    clawhub_dispatch_args+=(-f "${key}=${value}")
  done < <(jq -r --arg target "${target}" '.[$target].inputs | to_entries[] | [.key, .value] | @tsv' "${clawhub_plan_path}")
}

# Rendering and canonical readback must use the same frozen notice context.
run_github_release_notes() {
  local regular_stable_version="" notice_body_file="" release_json
  local -a render_args=(
    --root "${GITHUB_WORKSPACE}" --ref "${TARGET_SHA}"
    --publication-tooling-root "${GITHUB_WORKSPACE}/.release-harness"
    --tag "${RELEASE_TAG}" --repository "${GITHUB_REPOSITORY}"
    "$@"
  )
  if [[ "${RELEASE_NPM_DIST_TAG:-}" == "extended-stable" ]]; then
    render_args+=(--main-package-version "$(jq -er '.version | strings' "${GITHUB_WORKSPACE}/.release-harness/package.json")")
    if [[ -f "${RUNNER_TEMP}/release-notes.md" ]]; then
      # Preparation already froze Latest. Reuse it across later workflow steps.
      notice_body_file="${RUNNER_TEMP}/release-notes.md"
    elif release_json="$(gh_read release view "${RELEASE_TAG}" --repo "${GITHUB_REPOSITORY}" --json isDraft,body 2>/dev/null)" &&
      [[ "$(printf '%s' "${release_json}" | jq -r .isDraft)" == false ]]; then
      # A fresh recovery keeps the public notice even after Latest has advanced.
      notice_body_file="${RUNNER_TEMP}/existing-public-release-body.md"
      printf '%s' "${release_json}" | jq -er '.body | strings' > "${notice_body_file}" || return 1
      assert_initial_release_body "$(cat "${notice_body_file}")" || return 1
    fi
    if [[ -n "${notice_body_file}" ]]; then
      render_args+=(--notice-body "${notice_body_file}")
    else
      regular_stable_version="$(gh_read api "repos/${GITHUB_REPOSITORY}/releases/latest" --jq .tag_name)" || return 1
      render_args+=(--regular-stable-version "${regular_stable_version#v}")
    fi
    if [[ -n "${RETIRED_LINE_PUBLICATION_REASON:-}" ]]; then
      render_args+=(--retired-line-reason "${RETIRED_LINE_PUBLICATION_REASON}")
    fi
  fi
  node --import "${GITHUB_WORKSPACE}/.release-harness/scripts/tsx.mjs" "${GITHUB_WORKSPACE}/.release-harness/scripts/render-github-release-notes.mts" \
    "${render_args[@]}"
}

render_github_release_notes() {
  local output_file="$1"
  local verification_file="${2:-}"
  local metadata_file="${3:-}"
  local -a render_args=(
    --output "${output_file}"
  )

  if [[ -n "${verification_file}" ]]; then
    render_args+=(--verification-file "${verification_file}")
    if [[ "${RELEASE_EVIDENCE_MODE}" != "authorized-beta-focused-v1" && -f "${FULL_RELEASE_VALIDATION_MANIFEST_DIR:-}/full-release-validation-manifest.json" ]]; then
      render_args+=(--validation-manifest "${FULL_RELEASE_VALIDATION_MANIFEST_DIR}/full-release-validation-manifest.json")
    fi
  fi
  if [[ -n "${metadata_file}" ]]; then
    render_args+=(--metadata-output "${metadata_file}")
  fi
  run_github_release_notes "${render_args[@]}"
}

verify_release_tag_target() {
  local direct_sha peeled_sha remote_refs remote_sha
  remote_refs="$(git ls-remote --tags origin \
    "refs/tags/${RELEASE_TAG}" \
    "refs/tags/${RELEASE_TAG}^{}")"
  direct_sha="$(printf '%s\n' "${remote_refs}" |
    awk -v ref="refs/tags/${RELEASE_TAG}" '$2 == ref { print $1 }')"
  peeled_sha="$(printf '%s\n' "${remote_refs}" |
    awk -v ref="refs/tags/${RELEASE_TAG}^{}" '$2 == ref { print $1 }')"
  remote_sha="${peeled_sha:-${direct_sha}}"
  if [[ -z "${remote_sha}" ]]; then
    echo "Release tag ${RELEASE_TAG} no longer exists on origin." >&2
    exit 1
  fi
  if [[ -n "${SIGNED_RELEASE_TAG_OBJECT_SHA:-}" && "${direct_sha}" != "${SIGNED_RELEASE_TAG_OBJECT_SHA}" ]]; then
    echo "Release tag ${RELEASE_TAG} changed after signature verification: expected tag object ${SIGNED_RELEASE_TAG_OBJECT_SHA}, found ${direct_sha:-<missing>}." >&2
    exit 1
  fi
  if [[ "${remote_sha}" != "${TARGET_SHA}" ]]; then
    echo "Release tag ${RELEASE_TAG} moved: expected ${TARGET_SHA}, found ${remote_sha}." >&2
    exit 1
  fi
}

canonical_release_body_matches() {
  local body_file="$1"
  local -a verify_args=(
    --verify-body "$body_file"
  )
  if [[ "${RELEASE_EVIDENCE_MODE}" != "authorized-beta-focused-v1" && -f "${FULL_RELEASE_VALIDATION_MANIFEST_DIR:-}/full-release-validation-manifest.json" ]] && grep -q '^### Release verification$' "$body_file"; then
    verify_args+=(--validation-manifest "${FULL_RELEASE_VALIDATION_MANIFEST_DIR}/full-release-validation-manifest.json")
  fi
  run_github_release_notes "${verify_args[@]}"
}

assert_initial_release_body() {
  if [[ "$1" == *'<!-- openclaw-release-publication:docs-v1 -->'* ]]; then
    echo "Release body belongs to post-docs publication; the initial publisher cannot overwrite it." >&2
    return 1
  fi
}

create_or_update_github_release() {
  local existing_body existing_body_file existing_state release_version title latest_arg prerelease_arg
  verify_release_tag_target
  release_version="${RELEASE_TAG#v}"
  title="openclaw ${release_version}"

  prerelease_arg="--prerelease=false"
  latest_arg="--latest=false"
  if [[ "${RELEASE_TAG}" == *"-beta."* ]]; then
    prerelease_arg="--prerelease"
  elif [[ "${RELEASE_NPM_DIST_TAG}" == "latest" ]]; then
    latest_arg="--latest"
  fi

  if existing_state="$(gh_read release view "${RELEASE_TAG}" --repo "$GITHUB_REPOSITORY" --json isDraft,body 2>/dev/null)"; then
    existing_body="$(printf '%s' "${existing_state}" | jq -er '.body | strings')" || return 1
    assert_initial_release_body "${existing_body}" || return 1
    # A public page only reaches this call after
    # guard_existing_public_release accepted it as canonical; leave
    # it untouched so a failed resume cannot strip its verification
    # proof before the proof append re-runs.
    if [[ "$(printf '%s' "${existing_state}" | jq -r '.isDraft')" != "true" ]]; then
      existing_body_file="${RUNNER_TEMP}/existing-public-release-notes.md"
      printf '%s' "$(printf '%s' "${existing_state}" | jq -r '.body')" > "${existing_body_file}"
      if canonical_release_body_matches "${existing_body_file}"; then
        echo "- GitHub release: existing public page left untouched until proof append" >> "$GITHUB_STEP_SUMMARY"
        return 0
      fi
      echo "Public release notes are no longer canonical; refusing to overwrite them." >&2
      return 1
    fi
    # Latest promotion is invalid while this existing release remains a draft.
    verify_release_tag_target || return 1
    gh release edit "${RELEASE_TAG}" --repo "$GITHUB_REPOSITORY" \
      --title "${title}" \
      --notes-file "${prepared_release_notes_file}" \
      "${prerelease_arg}"
  else
    verify_release_tag_target || return 1
    gh release create "${RELEASE_TAG}" --repo "$GITHUB_REPOSITORY" \
      --verify-tag \
      --draft \
      --title "${title}" \
      --notes-file "${prepared_release_notes_file}" \
      "${prerelease_arg}" \
      "${latest_arg}"
  fi
  echo "- GitHub release draft: https://github.com/${GITHUB_REPOSITORY}/releases/tag/${RELEASE_TAG}" >> "$GITHUB_STEP_SUMMARY"
}

verify_android_release_asset_contract() {
  local actual_android_assets actual_digest expected_android_assets expected_digest expected_hash release_json verify_dir
  local -a required_assets=(
    "OpenClaw-Android.apk"
    "OpenClaw-Android-SHA256SUMS.txt"
  )

  release_json="$(gh_read release view "${RELEASE_TAG}" --repo "${GITHUB_REPOSITORY}" --json assets,url)" || return 1
  expected_android_assets="$(printf '%s\n' "${required_assets[@]}" | jq -R . | jq -sc 'sort')"
  actual_android_assets="$(printf '%s' "${release_json}" | jq -c '
    [.assets[]? | select(.name | startswith("OpenClaw-Android")) | .name] | sort
  ')"
  if [[ "${actual_android_assets}" != "${expected_android_assets}" ]]; then
    echo "Stable release Android asset names do not match the canonical contract." >&2
    return 1
  fi

  verify_dir="${RUNNER_TEMP}/openclaw-android-release-contract"
  rm -rf "${verify_dir}"
  mkdir -p "${verify_dir}"
  gh release download "${RELEASE_TAG}" \
    --repo "${GITHUB_REPOSITORY}" \
    --pattern "OpenClaw-Android.apk" \
    --pattern "OpenClaw-Android-SHA256SUMS.txt" \
    --dir "${verify_dir}" || return 1
  (
    cd "${verify_dir}"
    sha256sum --strict --check OpenClaw-Android-SHA256SUMS.txt
  ) || return 1
  expected_hash="$(awk '$2 == "OpenClaw-Android.apk" { print $1 }' "${verify_dir}/OpenClaw-Android-SHA256SUMS.txt")"
  if [[ ! "${expected_hash}" =~ ^[a-f0-9]{64}$ ]]; then
    echo "Android checksum manifest does not contain the canonical APK entry." >&2
    return 1
  fi
  expected_digest="sha256:${expected_hash}"
  actual_digest="$(printf '%s' "${release_json}" | jq -r '.assets[]? | select(.name == "OpenClaw-Android.apk") | .digest // empty')"
  if [[ "${actual_digest}" != "${expected_digest}" ]]; then
    echo "Android release APK digest does not match its checksum manifest." >&2
    return 1
  fi
  # Explicit guard: this function doubles as an `if` predicate, where
  # bash suppresses errexit, so a failed attestation must not fall
  # through to the summary echo.
  gh attestation verify "${verify_dir}/OpenClaw-Android.apk" \
    --repo "${GITHUB_REPOSITORY}" \
    --signer-workflow "${GITHUB_REPOSITORY}/.github/workflows/android-release.yml" \
    --source-ref "refs/tags/${RELEASE_TAG}" \
    --deny-self-hosted-runners || return 1
  echo "- Android APK asset contract: verified" >> "${GITHUB_STEP_SUMMARY}"
}

dispatch_linux_mirror() {
  local parent_ref="$1" parent_full_ref="$2" parent_sha="$3" parent_run="$4" parent_attempt="$5"
  local mirror_run_id
  jq -n --arg tag "$RELEASE_TAG" --arg sha "$TARGET_SHA" \
    '{tag: $tag, sourceSha: $sha, state: "dispatch-unconfirmed", mirrorVerified: false}' \
    > "$RUNNER_TEMP/linux-mirror-dispatch.json"
  [[ "$parent_full_ref" == "refs/tags/$parent_ref" ]] || return 1
  verify_release_tag_target || return 1
  node "${BASH_SOURCE[0]%/*}/../release-tooling-identity.mjs" verify \
    --repository "$GITHUB_REPOSITORY" \
    --workflow-ref "$parent_ref" --workflow-full-ref "$parent_full_ref" --workflow-sha "$parent_sha" \
    --release-publish-run-id "$parent_run" --release-publish-run-attempt "$parent_attempt" \
    --release-publish-ref "$parent_ref" --release-publish-full-ref "$parent_full_ref" \
    --release-publish-parent-state-policy active-or-success || return 1
  mirror_run_id="$(dispatch_workflow_at_ref "$parent_ref" "$parent_sha" linux-app-mirror.yml \
    -f release_tag="$RELEASE_TAG" -f source_sha="$TARGET_SHA" -f tooling_sha="$parent_sha" \
    -f release_publish_run_id="$parent_run" -f release_publish_run_attempt="$parent_attempt")" || return 1
  jq --arg runId "$mirror_run_id" '. + {state: "dispatched", childRunId: $runId}' \
    "$RUNNER_TEMP/linux-mirror-dispatch.json" > "$RUNNER_TEMP/linux-mirror-dispatch.next.json" || return 1
  mv "$RUNNER_TEMP/linux-mirror-dispatch.next.json" "$RUNNER_TEMP/linux-mirror-dispatch.json" || return 1
  echo "- Legacy Linux bridge: dispatched, not yet verified. Follow https://github.com/${GITHUB_REPOSITORY}/actions/runs/${mirror_run_id}; cancellation, queue overflow, timeout, or failed readback requires reconciliation." >> "$GITHUB_STEP_SUMMARY"
}

dispatch_linux_release_assets() {
  local release_train release_json workflow_sha request_run_id publication_state
  local request_page requests existing_request
  release_train="$(node --input-type=module - "${BASH_SOURCE[0]%/*}/release-version.mjs" "${RELEASE_TAG}" <<'NODE'
import { pathToFileURL } from "node:url";
const { parseReleaseVersion, classifyReleaseTrain } = await import(pathToFileURL(process.argv[2]).href);
const tag = process.argv[3];
const parsed = tag.startsWith("v") ? parseReleaseVersion(tag.slice(1)) : null;
console.log(parsed && tag === `v${parsed.version}` ? classifyReleaseTrain(parsed) : "invalid");
NODE
  )" || return 1
  if [[ "${release_train}" != "stable" || "${RELEASE_NPM_DIST_TAG}" == "extended-stable" ]]; then
    return 0
  fi
  jq -n --arg tag "$RELEASE_TAG" --arg sourceSha "$TARGET_SHA" '{tag: $tag, sourceSha: $sourceSha, state: "dispatch-unconfirmed"}' \
    > "$RUNNER_TEMP/linux-dispatch.json"
  release_json="$(gh_read release view "$RELEASE_TAG" --repo "$GITHUB_REPOSITORY" --json isDraft,isPrerelease)" || return 1
  if ! jq -e '.isDraft == false and .isPrerelease == false' <<< "$release_json" >/dev/null; then
    echo "Linux release requests require a published stable GitHub release." >&2
    return 1
  fi
  verify_release_tag_target || return 1
  publication_state="$(node "${BASH_SOURCE[0]%/*}/../linux-updater-manifest.mjs" status \
    --tag "$RELEASE_TAG" --repository "$GITHUB_REPOSITORY" \
    --output "$RUNNER_TEMP/linux-release-completion")" || return 1
  if [[ "$(jq -er '.state' <<< "$publication_state")" == published &&
        "$(jq -r '.needsUpdaterPublication' <<< "$publication_state")" != true &&
        "$(jq -r '.needsChannelPublication' <<< "$publication_state")" == false ]]; then
    jq -n --arg tag "$RELEASE_TAG" --arg sourceSha "$TARGET_SHA" '{tag: $tag, sourceSha: $sourceSha, state: "published-assets-reused"}' \
      > "$RUNNER_TEMP/linux-dispatch.json"
    echo "- Linux: existing same-tag AppImage, Debian package, signed updater manifest, and checksums verified; no build requested." >> "$GITHUB_STEP_SUMMARY"
    return 0
  fi
  # A successful request hands ownership to the independent Linux builder.
  # Search every page without API filters, whose results stop at 1,000 runs.
  for ((request_page=1; ; request_page++)); do
    requests="$(gh_read api "repos/${GITHUB_REPOSITORY}/actions/workflows/linux-app-release-request.yml/runs?per_page=100&page=${request_page}")" || return 1
    existing_request="$(jq -c --arg title "Linux App Release Request [${RELEASE_TAG}] desktop=" '
      first(.workflow_runs[] | select(
        .head_branch == "main" and .event == "workflow_dispatch" and
        (.display_title == ($title + "false") or .display_title == ($title + "true")) and
        (.status != "completed" or .conclusion == "success")
      )) // empty' <<< "$requests")" || return 1
    if [[ -n "$existing_request" || "$(jq '.workflow_runs | length' <<< "$requests")" -lt 100 ]]; then
      break
    fi
  done
  if [[ -n "$existing_request" ]]; then
    request_run_id="$(jq -r '.id' <<< "$existing_request")"
    jq --arg tag "$RELEASE_TAG" --arg sourceSha "$TARGET_SHA" \
      '{tag: $tag, sourceSha: $sourceSha, state: "request-reused", requestRunId: (.id | tostring), requestRunAttempt: (.run_attempt | tostring), workflowSha: .head_sha}' \
      <<< "$existing_request" > "$RUNNER_TEMP/linux-dispatch.json"
    echo "- Linux: existing same-tag request reused; no duplicate build requested. Request: https://github.com/${GITHUB_REPOSITORY}/actions/runs/${request_run_id}; inspect Linux App Release for publication status and recovery." >> "$GITHUB_STEP_SUMMARY"
    return 0
  fi
  workflow_sha="$(gh_read api "repos/${GITHUB_REPOSITORY}/git/ref/heads/main" \
    --jq '.object.sha | select(test("^[a-f0-9]{40}$"))')" || return 1
  verify_release_tag_target || return 1
  # The request belongs to current main; its existing workflow_run builder
  # validates the title, exact main SHA, release ancestry, and signing trust.
  request_run_id="$(dispatch_workflow_at_ref main "$workflow_sha" linux-app-release-request.yml \
    -f tag="$RELEASE_TAG" -f desktop-test-bundles=false)" || return 1
  jq -n --arg tag "$RELEASE_TAG" --arg sourceSha "$TARGET_SHA" --arg requestRunId "$request_run_id" --arg workflowSha "$workflow_sha" \
    '{tag: $tag, sourceSha: $sourceSha, state: "request-dispatched", requestRunId: $requestRunId, requestRunAttempt: "1", workflowSha: $workflowSha}' \
    > "$RUNNER_TEMP/linux-dispatch.json"
  echo "- Linux: dispatched, awaiting builder admission; release processing is pending and verified existing bundles will be reused. Request: https://github.com/${GITHUB_REPOSITORY}/actions/runs/${request_run_id}; publication: https://github.com/${GITHUB_REPOSITORY}/actions/workflows/linux-app-release.yml" >> "$GITHUB_STEP_SUMMARY"
}

promote_windows_release_assets() {
  if ! is_stable_release || [[ -z "${WINDOWS_NODE_TAG}" && -z "${WINDOWS_NODE_INSTALLER_DIGESTS}" ]]; then
    return 0
  fi
  if [[ -z "${WINDOWS_NODE_TAG}" || -z "${WINDOWS_NODE_INSTALLER_DIGESTS}" ]]; then
    echo "Windows promotion requires both an exact source tag and approved installer digests." >&2
    return 1
  fi
  windows_node_run_id="$(dispatch_workflow windows-node-release.yml \
    -f release_publish_run_id="${RELEASE_PUBLISH_RUN_ID}" \
    -f release_publish_run_attempt="${RELEASE_PUBLISH_RUN_ATTEMPT}" \
    -f tag="${RELEASE_TAG}" \
    -f windows_node_tag="${WINDOWS_NODE_TAG}" \
    -f expected_installer_digests="${WINDOWS_NODE_INSTALLER_DIGESTS}")" || return 1
  # Native promotion owns its terminal evidence; do not join it back into
  # the npm/Docker publisher after the GitHub release has been finalized.
  echo "- Windows Hub: detached; completion and failure evidence at https://github.com/${GITHUB_REPOSITORY}/actions/runs/${windows_node_run_id}" >> "$GITHUB_STEP_SUMMARY"
}

promote_android_release_asset() {
  if ! is_android_release; then
    return 0
  fi
  # Retry-safe: the asset contract is the done-condition, so a prior
  # publish run's verified APK promotion is reused instead of
  # re-running the Android child workflow.
  if verify_android_release_asset_contract >/dev/null 2>&1; then
    android_release_note="- Android APK: previously published assets verified; https://github.com/${GITHUB_REPOSITORY}/releases/download/${RELEASE_TAG}/OpenClaw-Android.apk"
    echo "${android_release_note}" >> "${GITHUB_STEP_SUMMARY}"
    return 0
  fi

  android_release_run_id="$(dispatch_workflow_at_ref "${RELEASE_TAG}" "${TARGET_SHA}" android-release.yml \
    -f tag="${RELEASE_TAG}" \
    -f release_publish_run_id="${GITHUB_RUN_ID}" \
    -f release_publish_run_attempt="${GITHUB_RUN_ATTEMPT}" \
    -f release_publish_branch="${PARENT_WORKFLOW_BRANCH}" \
    -f release_publish_full_ref="${PARENT_WORKFLOW_FULL_REF}" \
    -f release_publish_workflow_sha="${PARENT_WORKFLOW_SHA}" \
    -f release_target_sha="${TARGET_SHA}" \
    -f direct_release_recovery=false)" || return 1
  android_release_note="- Android APK publication dispatched (completion not awaited): https://github.com/${GITHUB_REPOSITORY}/actions/runs/${android_release_run_id}"
  echo "${android_release_note}" >> "${GITHUB_STEP_SUMMARY}"
}

upload_dependency_evidence_release_asset() {
  local release_version download_dir asset_path asset_name artifact_name
  release_version="${RELEASE_TAG#v}"
  download_dir="${RUNNER_TEMP}/openclaw-release-dependency-evidence-asset"
  asset_name="openclaw-${release_version}-dependency-evidence.zip"
  asset_path="${RUNNER_TEMP}/${asset_name}"
  artifact_name="${PREFLIGHT_ARTIFACT_NAME:-openclaw-npm-preflight-${RELEASE_TAG}}"

  rm -rf "${download_dir}" "${asset_path}"
  mkdir -p "${download_dir}"
  gh run download "${PREFLIGHT_ARTIFACT_RUN_ID}" \
    --repo "${GITHUB_REPOSITORY}" \
    --name "${artifact_name}" \
    --dir "${download_dir}"

  if [[ "$(jq -r '.version' "${download_dir}/preflight-manifest.json")" == "4" ]]; then
    # Reauthenticate the exact approved build-only artifact, not just packet presence.
    BUILD_ONLY_NPM_DIR="$download_dir" node --input-type=module <<'NODE' || return 1
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isBuildOnlyNpmPreflight, SEALED_NPM_PREFLIGHT_SCHEMA, verifyBuildOnlyNpmLocks } from './.release-harness/scripts/npm-prepared-bundle.mjs';
import { verifyNpmPreflightPublicationLineage } from './.release-harness/scripts/npm-preflight-tooling-identity.mjs';
const env = process.env;
const manifest = JSON.parse(readFileSync(`${env.FULL_RELEASE_VALIDATION_MANIFEST_DIR}/full-release-validation-manifest.json`, 'utf8'));
const bytes = readFileSync(`${env.BUILD_ONLY_NPM_DIR}/preflight-manifest.json`);
const npm = JSON.parse(bytes);
const descriptor = manifest.publicationArtifacts?.npmPreflight;
if (!isBuildOnlyNpmPreflight(npm) || descriptor?.schema !== SEALED_NPM_PREFLIGHT_SCHEMA ||
    createHash('sha256').update(bytes).digest('hex') !== descriptor.manifestSha256 ||
    npm.npmDistTag !== env.RELEASE_NPM_DIST_TAG) throw new Error('Invalid build-only dependency-evidence identity.');
await verifyNpmPreflightPublicationLineage({ manifest, fastTrackRequest: env.FAST_TRACK_REQUEST_JSON,
  repository: env.GITHUB_REPOSITORY, sourceSha: env.TARGET_SHA, toolingSha: npm.producer.workflowSha,
  publisherSha: env.PARENT_WORKFLOW_SHA, publisherFullRef: env.PARENT_WORKFLOW_FULL_REF,
  producerRunId: npm.producer.runId, producerRunAttempt: npm.producer.runAttempt });
if (npm.npmDistTag !== 'beta') {
  verifyBuildOnlyNpmLocks(env.BUILD_ONLY_NPM_DIR, npm, env.RELEASE_TAG, env.TARGET_SHA);
}
NODE
    if [[ "$RELEASE_NPM_DIST_TAG" == "beta" ]]; then
      echo "- Dependency validation evidence: skipped by the exact approved build-only release" >> "$GITHUB_STEP_SUMMARY"
      return 0
    fi
  fi
  if [[ ! -d "${download_dir}/dependency-evidence" ]]; then
    echo "Dependency evidence is missing from OpenClaw npm preflight artifact." >&2
    find "${download_dir}" -maxdepth 2 -type f -print >&2 || true
    exit 1
  fi

  (
    cd "${download_dir}"
    export TZ=UTC
    find dependency-evidence -type f -exec touch -t 198001010000 {} +
    find dependency-evidence -type f -print | LC_ALL=C sort | zip -X -q "${asset_path}" -@
  )
  attach_or_verify_release_asset "${asset_path}" "${asset_name}" zip-tree
  echo "- Dependency evidence asset: \`${asset_name}\`" >> "$GITHUB_STEP_SUMMARY"
}

release_evidence_zip_trees_match() {
  local source_path="$1"
  local existing_path="$2"
  python3 "${GITHUB_WORKSPACE}/.release-harness/scripts/compare-release-evidence-zip.py" \
    "${source_path}" "${existing_path}"
}

attach_or_verify_release_asset() {
  local source_path="$1"
  local asset_name="$2"
  local comparison_mode="${3:-exact}"
  local existing_dir="${RUNNER_TEMP}/openclaw-release-existing-assets/${asset_name}"
  local existing_path="${existing_dir}/${asset_name}"

  case "${comparison_mode}" in
    exact | zip-tree) ;;
    *)
      echo "Unknown release evidence comparison mode: ${comparison_mode}" >&2
      exit 1
      ;;
  esac

  if gh_read release view "${RELEASE_TAG}" --repo "${GITHUB_REPOSITORY}" --json assets |
    jq -e --arg name "${asset_name}" 'any(.assets[]?; .name == $name)' >/dev/null; then
    rm -rf "${existing_dir}"
    mkdir -p "${existing_dir}"
    gh release download "${RELEASE_TAG}" --repo "${GITHUB_REPOSITORY}" \
      --pattern "${asset_name}" --dir "${existing_dir}"
    if cmp --silent "${source_path}" "${existing_path}"; then
      return
    fi
    if [[ "${comparison_mode}" == "zip-tree" ]] &&
      release_evidence_zip_trees_match "${source_path}" "${existing_path}"; then
      return
    fi
    echo "Existing release evidence asset ${asset_name} differs from this release run." >&2
    exit 1
  fi

  verify_release_tag_target || return 1
  gh release upload "${RELEASE_TAG}" "${source_path}#${asset_name}" --repo "${GITHUB_REPOSITORY}"
}

replace_release_asset() {
  local source_path="$1"
  local asset_name="$2"
  # Postpublish evidence embeds this run's id, so resumable retries
  # regenerate it; the newest verification replaces the asset while
  # prior copies persist as workflow artifacts.
  verify_release_tag_target || return 1
  gh release upload "${RELEASE_TAG}" "${source_path}#${asset_name}" \
    --repo "${GITHUB_REPOSITORY}" --clobber
}

upload_release_evidence_assets() {
  local release_version manifest_path evidence_path manifest_asset evidence_asset
  release_version="${RELEASE_TAG#v}"
  evidence_path="${POSTPUBLISH_EVIDENCE_DIR}/release-postpublish-evidence.json"
  evidence_asset="openclaw-${release_version}-postpublish-evidence.json"

  if [[ "${RELEASE_EVIDENCE_MODE}" == "authorized-beta-focused-v1" ]]; then
    manifest_path="${FOCUSED_RELEASE_EVIDENCE_DIR}/evidence.json"
    manifest_asset="openclaw-${release_version}-authorized-focused-evidence.json"
  else
    manifest_path="${FULL_RELEASE_VALIDATION_MANIFEST_DIR}/full-release-validation-manifest.json"
    manifest_asset="openclaw-${release_version}-release-manifest.json"
  fi
  if [[ ! -f "${manifest_path}" ]]; then
    echo "Release evidence is missing for mode ${RELEASE_EVIDENCE_MODE}: ${manifest_path}." >&2
    exit 1
  fi
  if [[ ! -f "${evidence_path}" ]]; then
    echo "Postpublish release evidence is missing from ${POSTPUBLISH_EVIDENCE_DIR}." >&2
    exit 1
  fi

  if [[ -n "${FAST_TRACK_REQUEST_JSON:-}" ]]; then
    local approval_asset="openclaw-${release_version}-fast-track-approval.json"
    printf '%s\n' "$FAST_TRACK_REQUEST_JSON" > "${RUNNER_TEMP}/${approval_asset}"
    (cd "${RUNNER_TEMP}" && sha256sum "$approval_asset" > "${approval_asset}.sha256")
    attach_or_verify_release_asset "${RUNNER_TEMP}/${approval_asset}" "$approval_asset"
    attach_or_verify_release_asset "${RUNNER_TEMP}/${approval_asset}.sha256" "${approval_asset}.sha256"
  fi

  cp "${manifest_path}" "${RUNNER_TEMP}/${manifest_asset}"
  cp "${evidence_path}" "${RUNNER_TEMP}/${evidence_asset}"
  (
    cd "${RUNNER_TEMP}"
    sha256sum "${manifest_asset}" > "${manifest_asset}.sha256"
    sha256sum "${evidence_asset}" > "${evidence_asset}.sha256"
  )

  attach_or_verify_release_asset "${RUNNER_TEMP}/${manifest_asset}" "${manifest_asset}"
  attach_or_verify_release_asset \
    "${RUNNER_TEMP}/${manifest_asset}.sha256" \
    "${manifest_asset}.sha256"
  replace_release_asset "${RUNNER_TEMP}/${evidence_asset}" "${evidence_asset}"
  replace_release_asset \
    "${RUNNER_TEMP}/${evidence_asset}.sha256" \
    "${evidence_asset}.sha256"
  {
    echo "- Immutable release evidence: \`${manifest_asset}\`"
    echo "- Postpublish evidence (latest verification): \`${evidence_asset}\`"
  } >> "$GITHUB_STEP_SUMMARY"
}

wait_for_core_npm_visibility() {
  local version="${RELEASE_TAG#v}" selector="${RELEASE_NPM_DIST_TAG}" started=$SECONDS
  local deadline=$((SECONDS + ${RELEASE_NPM_VISIBILITY_TIMEOUT_SECONDS:-3600})) document state last_state=""
  while true; do
    state="registry unavailable"
    if document="$(curl -fsSL --connect-timeout 10 --max-time 60 \
      -H 'Accept: application/vnd.npm.install-v1+json' -H 'Cache-Control: no-cache' https://registry.npmjs.org/openclaw)"; then
      state="$(jq -cr --arg version "$version" --arg selector "$selector" \
        '{versionVisible: (.versions[$version] != null), selectorVersion: (."dist-tags"[$selector] // null)}' <<< "$document" 2>/dev/null)" || state="invalid registry document"
      if jq -e --arg version "$version" '.versionVisible == true and .selectorVersion == $version' <<< "$state" >/dev/null 2>&1; then
        echo "- npm registry: openclaw@${version} visible under ${selector} after $((SECONDS - started))s" >> "$GITHUB_STEP_SUMMARY"
        return 0
      fi
    fi
    if [[ "$state" != "$last_state" ]]; then
      echo "Waiting for openclaw@${version} under ${selector}: ${state}" >&2
      last_state="$state"
    fi
    if (( SECONDS >= deadline )); then
      echo "npm visibility deadline exhausted for openclaw@${version} under ${selector}: ${state}" >&2
      return 1
    fi
    sleep 15
  done
}

sync_npm_beta_floor() {
  [[ "${RELEASE_NPM_DIST_TAG}" == latest ]] || return 0
  local repo="${RELEASE_LEDGER_REPOSITORY:-openclaw/releases}" response run_id run_url reason
  local started=$SECONDS last_progress=$SECONDS last_status="" status
  local deadline=$((SECONDS + ${RELEASE_NPM_DIST_TAG_SYNC_TIMEOUT_SECONDS:-3000}))
  local manual="run gh workflow run openclaw-npm-dist-tags.yml --repo ${RELEASE_LEDGER_REPOSITORY:-openclaw/releases} --ref main -f mode=sync_beta_to_stable before verification"
  reason="release-ledger token unavailable"
  if [[ -n "${RELEASE_LEDGER_TOKEN:-}" ]]; then
    reason="release-ledger dispatch failed"
    if response="$(GH_TOKEN="$RELEASE_LEDGER_TOKEN" gh api --method POST \
      -H 'X-GitHub-Api-Version: 2026-03-10' "repos/${repo}/actions/workflows/openclaw-npm-dist-tags.yml/dispatches" \
      --input - <<< '{"ref":"main","inputs":{"mode":"sync_beta_to_stable"}}')" &&
      run_id="$(jq -er '.workflow_run_id | tostring | select(test("^[1-9][0-9]*$"))' <<< "$response")"; then
      run_url="https://github.com/${repo}/actions/runs/${run_id}"
      while true; do
        if ! response="$(GH_TOKEN="$RELEASE_LEDGER_TOKEN" gh_read --accepted-run api "repos/${repo}/actions/runs/${run_id}")"; then
          reason="could not confirm the accepted sync run's status (${run_url}); inspect that run before resuming publication"
          echo "::error::npm beta floor: ${reason}" >&2
          echo "- npm beta floor: ${reason}" >> "$GITHUB_STEP_SUMMARY"
          return 1
        fi
        status="$(jq -r '.status' <<< "$response")"
        if [[ "$status" != "$last_status" ]] || (( SECONDS - last_progress >= 300 )); then
          echo "npm beta floor sync: ${run_url} status=${status} elapsed=$((SECONDS - started))s" >&2
          last_status="$status" last_progress=$SECONDS
        fi
        if [[ "$status" == completed ]]; then
          if [[ "$(jq -r '.conclusion' <<< "$response")" == success ]]; then
            echo "- npm beta floor: synced (${run_url})" >> "$GITHUB_STEP_SUMMARY"
            return 0
          fi
          reason="sync concluded $(jq -r '.conclusion' <<< "$response") (${run_url})"
          break
        fi
        if (( SECONDS >= deadline )); then
          reason="parent's own sync run is still in progress (${run_url}); status=${status} after $((SECONDS - started))s; verification was not judged against it. Inspect that run before resuming publication"
          echo "::error::npm beta floor: ${reason}" >&2
          echo "- npm beta floor: ${reason}" >> "$GITHUB_STEP_SUMMARY"
          return 1
        fi
        sleep 15
      done
    fi
  fi
  echo "::warning::npm beta floor: ${reason}; ${manual}" >&2
  echo "- npm beta floor: ${reason}; ${manual}" >> "$GITHUB_STEP_SUMMARY"
}

verify_published_release() {
  local release_version evidence_path canonical_evidence_path
  local expected_attempt expected_id run_attempt run_id run_label run_url target_sha
  local validation_file validation_binding workflow_ref verifier
  local -a verify_args

  release_version="${RELEASE_TAG#v}"
  canonical_evidence_path="${POSTPUBLISH_EVIDENCE_DIR}/release-postpublish-evidence.json"
  evidence_path="${POSTPUBLISH_EVIDENCE_DIR}/release-postpublish-evidence.pending.json"
  mkdir -p "${POSTPUBLISH_EVIDENCE_DIR}"
  if [[ -e "${canonical_evidence_path}" || -L "${canonical_evidence_path}" ]]; then
    echo "Postpublish success evidence already exists; use a fresh invocation output directory." >&2
    return 1
  fi

  verify_args=(
    "${release_version}"
    --tag "${RELEASE_TAG}"
    --dist-tag "${RELEASE_NPM_DIST_TAG}"
    --repo "${GITHUB_REPOSITORY}"
    --release-sha "${TARGET_SHA}"
    --workflow-ref "${CHILD_WORKFLOW_REF}"
    --skip-clawhub
    --plugin-npm-run "${plugin_npm_run_id}"
    --evidence-out "${evidence_path}"
    --skip-github-release
  )
  # Resumed publications retain the original publisher, whose tooling identity
  # can differ from the current parent and plugin workflows.
  if [[ -n "${openclaw_npm_run_id// }" ]]; then
    verify_args+=(--openclaw-npm-run "${openclaw_npm_run_id}")
  fi
  if [[ -n "${PLUGINS// }" ]]; then
    verify_args+=(--plugins "${PLUGINS}")
  fi
  if [[ -n "${NPM_TELEGRAM_RUN_ID// }" ]]; then
    verify_args+=(--npm-telegram-run "${NPM_TELEGRAM_RUN_ID}")
  fi

  if [[ -n "${FAST_TRACK_REQUEST_JSON:-}" ]]; then
    verify_args+=(--full-release-validation-run "$FULL_RELEASE_VALIDATION_RUN_ID")
  fi

  verifier="release-verify-beta.ts"
  if [[ "${PUBLISH_OPENCLAW_NPM}" == "true" ]]; then
    verifier="release-verify-publish.ts"
    verify_args+=(
      --postpublish-verifier
      "${GITHUB_WORKSPACE}/.release-harness/scripts/openclaw-npm-postpublish-verify.ts"
    )
  fi

  OPENCLAW_NPM_EXPECTED_WORKFLOW_REF="${openclaw_npm_expected_workflow_ref}" \
    OPENCLAW_NPM_EXPECTED_WORKFLOW_SHA="${openclaw_npm_expected_workflow_sha}" \
    OPENCLAW_NPM_EXPECTED_RUN_ATTEMPT="${openclaw_npm_run_attempt}" \
    node --import "${GITHUB_WORKSPACE}/.release-harness/scripts/tsx.mjs" \
      "${GITHUB_WORKSPACE}/.release-harness/scripts/${verifier}" \
      "${verify_args[@]}"

  record_postpublish_diagnostics binding-start
  if [[ "${RELEASE_EVIDENCE_MODE}" == "authorized-beta-focused-v1" ]]; then
    validation_file="${FOCUSED_RELEASE_EVIDENCE_DIR}/evidence.json"
    run_id="$(jq -er '.producer.runId | select(type == "string" and test("^[1-9][0-9]*$"))' "${validation_file}")"
    run_attempt="$(jq -er '.producer.runAttempt | select(type == "number" and . >= 1) | tostring' "${validation_file}")"
    workflow_ref="$(jq -er '.producer.workflowRef | select(type == "string" and length > 0)' "${validation_file}")"
    target_sha="$(jq -er '.candidate.sha | select(type == "string" and test("^[a-f0-9]{40}$"))' "${validation_file}")"
    expected_id="${FOCUSED_RELEASE_EVIDENCE_RUN_ID}"
    expected_attempt="${FOCUSED_RELEASE_EVIDENCE_RUN_ATTEMPT}"
    run_label="Authorized Beta Focused Validation"
  else
    validation_file="${FULL_RELEASE_VALIDATION_MANIFEST_DIR}/full-release-validation-manifest.json"
    validation_binding="$(node --input-type=module - "${validation_file}" <<'NODE'
import { readFileSync } from 'node:fs';
import { releaseEvidenceProducerTuple } from './.release-harness/scripts/lib/release-evidence-identity.mjs';
const manifest = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const producer = releaseEvidenceProducerTuple(manifest);
const { runId, runAttempt } = producer;
const recovered = producer !== manifest;
console.log(JSON.stringify({
  runId: recovered && typeof runId === 'number' ? String(runId) : runId,
  runAttempt: recovered && typeof runAttempt === 'number' ? String(runAttempt) : runAttempt,
  workflowRef: recovered ? producer.workflowHeadBranch : manifest.workflowRef,
  targetSha: manifest.targetSha,
}));
NODE
)"
    run_id="$(jq -er '.runId | select(type == "string" and length > 0)' <<< "${validation_binding}")"
    run_attempt="$(jq -er '.runAttempt | select(type == "string" and test("^[1-9][0-9]*$"))' <<< "${validation_binding}")"
    workflow_ref="$(jq -er '.workflowRef | select(type == "string" and length > 0)' <<< "${validation_binding}")"
    target_sha="$(jq -er '.targetSha | select(type == "string" and test("^[a-f0-9]{40}$"))' <<< "${validation_binding}")"
    expected_id="${FULL_RELEASE_VALIDATION_RUN_ID}"
    expected_attempt="${FULL_RELEASE_VALIDATION_RUN_ATTEMPT}"
    run_label="Full Release Validation"
  fi
  if [[ "${run_id}" != "${expected_id}" ||
    "${run_attempt}" != "${expected_attempt}" ||
    "${target_sha}" != "${TARGET_SHA}" ]]; then
    echo "Release validation evidence changed after prepublish validation." >&2
    exit 1
  fi
  run_url="https://github.com/${GITHUB_REPOSITORY}/actions/runs/${run_id}"
  jq \
    --arg release_publish_run_id "$GITHUB_RUN_ID" \
    --arg validation_label "${run_label}" \
    --arg validation_run_id "${run_id}" \
    --arg validation_run_attempt "${run_attempt}" \
    --arg validation_target_sha "${target_sha}" \
    --arg validation_url "${run_url}" \
    --arg validation_workflow_ref "${workflow_ref}" '
      ([.workflowRuns[]? | select(.label == $validation_label)] | first // {}) as $validation |
      .releasePublishRunId = $release_publish_run_id |
      .workflowRuns = ((.workflowRuns // []) | map(select(.label != $validation_label))) + [{
        id: $validation_run_id,
        label: $validation_label,
        runAttempt: $validation_run_attempt,
        targetSha: $validation_target_sha,
        url: $validation_url,
        workflowRef: $validation_workflow_ref
      } + ($validation | {conclusion} | with_entries(select(.value != null)))]
    ' \
    "${evidence_path}" > "${evidence_path}.next"
  # Expose a success receipt only after both verifier and parent binding pass.
  # The no-clobber link also refuses a stale receipt without deleting history.
  ln "${evidence_path}.next" "${canonical_evidence_path}"
  record_postpublish_diagnostics binding-success
  echo "postpublish_evidence_ready=true" >> "$GITHUB_OUTPUT"
  {
    echo "- Postpublish verification: passed"
    echo "- Postpublish evidence: \`${canonical_evidence_path}\`"
  } >> "$GITHUB_STEP_SUMMARY"
}

append_release_proof_to_github_release() {
  local release_version proof_file notes_file metadata_file evidence_path tarball integrity telegram_line clawhub_line android_line
  local current_body
  current_body="$(gh_read release view "${RELEASE_TAG}" --repo "$GITHUB_REPOSITORY" --json body --jq '.body')" || return 1
  assert_initial_release_body "${current_body}" || return 1

  release_version="${RELEASE_TAG#v}"
  proof_file="${RUNNER_TEMP}/release-verification.md"
  notes_file="${RUNNER_TEMP}/release-notes-with-proof.md"
  metadata_file="${RUNNER_TEMP}/release-notes-with-proof.json"
  evidence_path="${POSTPUBLISH_EVIDENCE_DIR}/release-postpublish-evidence.json"
  tarball="$(jq -er '.openclawNpmTarball | select(type == "string" and length > 0)' "${evidence_path}")"
  integrity="$(jq -er '.openclawNpmIntegrity | select(type == "string" and length > 0)' "${evidence_path}")"

  if [[ -n "${NPM_TELEGRAM_RUN_ID// }" ]]; then
    telegram_line="- npm Telegram beta E2E: https://github.com/${GITHUB_REPOSITORY}/actions/runs/${NPM_TELEGRAM_RUN_ID}"
  else
    telegram_line="- npm Telegram beta E2E: not supplied"
  fi
  clawhub_line="- ClawHub registry update: independent publication; see the release publish run summary for its status."
  if [[ "$RELEASE_NPM_DIST_TAG" == extended-stable ]]; then
    clawhub_line="- ClawHub: not published for extended-stable releases."
  fi
  android_line="${android_release_note}"
  proof_label="full release validation"
  proof_run_id="${FULL_RELEASE_VALIDATION_RUN_ID}"
  if [[ "${RELEASE_EVIDENCE_MODE}" == "authorized-beta-focused-v1" ]]; then
    proof_label="authorized beta focused validation"
    proof_run_id="${FOCUSED_RELEASE_EVIDENCE_RUN_ID}"
  fi

  RELEASE_PROOF_FILE="${proof_file}" \
    RELEASE_VERSION="${release_version}" \
    RELEASE_TAG="${RELEASE_TAG}" \
    RELEASE_SHA="${TARGET_SHA}" \
    RELEASE_REPO="${GITHUB_REPOSITORY}" \
    RELEASE_TARBALL="${tarball}" \
    RELEASE_INTEGRITY="${integrity}" \
    RELEASE_PUBLISH_RUN_ID="${GITHUB_RUN_ID}" \
    PREFLIGHT_ARTIFACT_RUN_ID="${PREFLIGHT_ARTIFACT_RUN_ID}" \
    RELEASE_VALIDATION_LABEL="${proof_label}" \
    RELEASE_VALIDATION_RUN_ID="${proof_run_id}" \
    PLUGIN_NPM_RUN_ID="${plugin_npm_run_id}" \
    OPENCLAW_NPM_RUN_ID="${openclaw_npm_run_id}" \
    OPENCLAW_NPM_RUN_ATTEMPT="${openclaw_npm_run_attempt}" \
    CLAWHUB_LINE="${clawhub_line}" \
    TELEGRAM_LINE="${telegram_line}" \
    ANDROID_LINE="${android_line}" \
    node --input-type=module <<'NODE'
import { writeFileSync } from "node:fs";

const proofFile = process.env.RELEASE_PROOF_FILE;
if (!proofFile) {
  throw new Error("Missing release proof file path.");
}

const section = [
  "### Release verification",
  "",
  `- npm package: https://www.npmjs.com/package/openclaw/v/${process.env.RELEASE_VERSION}`,
  `- registry tarball: ${process.env.RELEASE_TARBALL}`,
  `- integrity: \`${process.env.RELEASE_INTEGRITY}\``,
  `- release SHA: \`${process.env.RELEASE_SHA}\``,
  `- full release CI report: https://github.com/openclaw/releases/blob/main/evidence/${process.env.RELEASE_VERSION}/release-evidence.md`,
  `- release publish: https://github.com/${process.env.RELEASE_REPO}/actions/runs/${process.env.RELEASE_PUBLISH_RUN_ID}`,
  `- npm preflight: https://github.com/${process.env.RELEASE_REPO}/actions/runs/${process.env.PREFLIGHT_ARTIFACT_RUN_ID}`,
  `- ${process.env.RELEASE_VALIDATION_LABEL}: https://github.com/${process.env.RELEASE_REPO}/actions/runs/${process.env.RELEASE_VALIDATION_RUN_ID}`,
  `- plugin npm publish: https://github.com/${process.env.RELEASE_REPO}/actions/runs/${process.env.PLUGIN_NPM_RUN_ID}`,
  process.env.CLAWHUB_LINE,
  // Resumed publishes cite the original npm publisher.
  ...(process.env.OPENCLAW_NPM_RUN_ID
    ? [
        `- OpenClaw npm publish: https://github.com/${process.env.RELEASE_REPO}/actions/runs/${process.env.OPENCLAW_NPM_RUN_ID}${process.env.OPENCLAW_NPM_RUN_ATTEMPT ? `/attempts/${process.env.OPENCLAW_NPM_RUN_ATTEMPT}` : ""}`,
      ]
    : []),
  process.env.TELEGRAM_LINE,
  ...(process.env.ANDROID_LINE ? [process.env.ANDROID_LINE] : []),
].join("\n");

writeFileSync(proofFile, section);
NODE

  render_github_release_notes "${notes_file}" "${proof_file}" "${metadata_file}"
  # Re-read immediately before this independent body writer. A docs publication
  # may have completed since the initial publication/resume guard ran.
  current_body="$(gh_read release view "${RELEASE_TAG}" --repo "$GITHUB_REPOSITORY" --json body --jq '.body')" || return 1
  assert_initial_release_body "${current_body}" || return 1
  verify_release_tag_target || return 1
  gh release edit "${RELEASE_TAG}" --repo "$GITHUB_REPOSITORY" --notes-file "${notes_file}"
  if jq -e '.verificationIncluded == true' "${metadata_file}" >/dev/null; then
    echo "- Release proof: appended to GitHub release" >> "$GITHUB_STEP_SUMMARY"
  else
    echo "::warning::Release verification proof omitted because the canonical release notes already reach GitHub's body limit."
    echo "- Release proof: omitted from body at GitHub limit; immutable evidence remains attached" >> "$GITHUB_STEP_SUMMARY"
  fi
}
