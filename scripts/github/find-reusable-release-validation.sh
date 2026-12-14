#!/usr/bin/env bash
# Bash 5.3+ can deadlock writing heredoc pipes on macOS before the reader starts.
if [[ ${OSTYPE:-} == darwin* && $BASH != /bin/bash ]] && ((BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 3))); then
  exec /bin/bash "$0" "$@"
fi
set -euo pipefail

# Finds a prior green Full Release Validation run for the exact target SHA or
# for its immediate product-equivalent predecessor. Cross-SHA reuse is limited
# to a descendant whose complete tree delta is the selected release changelog; package/install
# proof still runs against the release SHA after that changelog is committed.
# Always exits 0 with reuse=true/false; callers fail open to a full validation.

REPO="${GH_REPO:-}"
WORKFLOW_FILE="full-release-validation.yml"
TARGET_SHA=""
VERIFIER_WORKFLOW_SHA=""
VERIFIER_SOURCE_SHA=""
WORKFLOW_REF=""
QUALIFICATION_ADMISSION_JSON=""
QUALIFICATION_INPUTS_JSON=""
TRUSTED_WORKFLOW_REF=""
TRUSTED_WORKFLOW_FULL_REF=""
TRUSTED_WORKFLOW_SHA=""
RELEASE_PROFILE=""
RUN_RELEASE_SOAK="false"
INPUTS_JSON=""
REPO_DIR="."
MAX_CANDIDATES=12
PREVIEW=false
GH_BIN="${OPENCLAW_GH_BIN:-gh}"
GITHUB_OUTPUT_FILE="${GITHUB_OUTPUT:-}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PREFLIGHT="${SCRIPT_DIR}/../release-preflight.mjs"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
VALIDATOR="${OPENCLAW_RELEASE_CI_SUMMARY_VALIDATOR:-${REPO_ROOT}/scripts/release-ci-summary.mjs}"

usage() {
  cat >&2 <<'EOF'
Usage: find-reusable-release-validation.sh --target-sha <sha> --workflow-sha <sha> \
  --workflow-ref <release-ci/sha12-timestamp> \
  [--trusted-workflow-ref <main|release-publish/sha12-run>] \
  [--trusted-workflow-full-ref <refs/heads/main|refs/tags/release-publish/sha12-run>] \
  [--trusted-workflow-sha <sha>] \
  [--verifier-source-sha <sha>] \
  --qualification-admission-json <json> --qualification-inputs-json <json> \
  --release-profile <beta|stable|full> --inputs-json <json> \
  [--run-release-soak <true|false>] [--repo <owner/repo>] [--repo-dir <path>] \
  [--workflow <file>] [--max-candidates <n>] [--github-output <file>] [--preview]

Scans recent successful Full Release Validation runs for an exact-target
validation manifest whose recorded lane-selection inputs match --inputs-json
and whose normalized strict-v4 phased evidence is accepted by the current trusted-main
verifier identified by --verifier-source-sha (defaults to --workflow-sha).
Candidate qualification requires independently admitted exact C/Q/P and inputs.
The admitted producer workflow SHA
remains independent. A descendant target may reuse product validation only
when GitHub proves the entire delta is the selected release changelog. Writes reuse=true plus
evidence_* outputs when found; reuse=false otherwise. Preview authenticates prior
evidence but cannot authenticate a new admission; it prints a forecast only.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target-sha)
      TARGET_SHA="${2:-}"
      shift 2
      ;;
    --workflow-sha)
      VERIFIER_WORKFLOW_SHA="${2:-}"
      shift 2
      ;;
    --workflow-ref)
      WORKFLOW_REF="${2:-}"
      shift 2
      ;;
    --verifier-source-sha)
      VERIFIER_SOURCE_SHA="${2:-}"
      shift 2
      ;;
    --qualification-admission-json)
      QUALIFICATION_ADMISSION_JSON="${2:-}"
      shift 2
      ;;
    --qualification-inputs-json)
      QUALIFICATION_INPUTS_JSON="${2:-}"
      shift 2
      ;;
    --trusted-workflow-ref)
      TRUSTED_WORKFLOW_REF="${2:-}"
      shift 2
      ;;
    --trusted-workflow-full-ref)
      TRUSTED_WORKFLOW_FULL_REF="${2:-}"
      shift 2
      ;;
    --trusted-workflow-sha)
      TRUSTED_WORKFLOW_SHA="${2:-}"
      shift 2
      ;;
    --release-profile)
      RELEASE_PROFILE="${2:-}"
      shift 2
      ;;
    --run-release-soak)
      RUN_RELEASE_SOAK="${2:-}"
      shift 2
      ;;
    --inputs-json)
      INPUTS_JSON="${2:-}"
      shift 2
      ;;
    --repo)
      REPO="${2:-}"
      shift 2
      ;;
    --repo-dir)
      REPO_DIR="${2:-}"
      shift 2
      ;;
    --workflow)
      WORKFLOW_FILE="${2:-}"
      shift 2
      ;;
    --max-candidates)
      MAX_CANDIDATES="${2:-}"
      shift 2
      ;;
    --preview)
      PREVIEW=true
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

gh_api() {
  "$GH_BIN" api "$@" --header "Cache-Control: max-age=0"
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

no_reuse() {
  if [[ "$PREVIEW" == true ]]; then
    printf "Evidence reuse preview: start fresh — %s\n" "$1"
    exit 0
  fi
  echo "[evidence-reuse] no reuse: $1" >&2
  write_output reuse false
  write_output reuse_reason "$1"
  exit 0
}

if [[ ! "$TARGET_SHA" =~ ^[0-9a-f]{40}$ ]]; then
  echo "Expected --target-sha to be a full lowercase commit SHA; got: ${TARGET_SHA}" >&2
  exit 2
fi
if [[ ! "$VERIFIER_WORKFLOW_SHA" =~ ^[0-9a-f]{40}$ ]]; then
  echo "Expected --workflow-sha to be a full lowercase commit SHA; got: ${VERIFIER_WORKFLOW_SHA}" >&2
  exit 2
fi
TRUSTED_WORKFLOW_REF="${TRUSTED_WORKFLOW_REF:-main}"
TRUSTED_WORKFLOW_FULL_REF="${TRUSTED_WORKFLOW_FULL_REF:-refs/heads/main}"
VERIFIER_SOURCE_SHA="${VERIFIER_SOURCE_SHA:-${VERIFIER_WORKFLOW_SHA}}"
TRUSTED_WORKFLOW_SHA="${TRUSTED_WORKFLOW_SHA:-${VERIFIER_SOURCE_SHA}}"
if [[ ! "$TRUSTED_WORKFLOW_SHA" =~ ^[0-9a-f]{40}$ ]]; then
  echo "Expected --trusted-workflow-sha to be a full lowercase commit SHA; got: ${TRUSTED_WORKFLOW_SHA}" >&2
  exit 2
fi
if [[ "$TRUSTED_WORKFLOW_SHA" != "$VERIFIER_SOURCE_SHA" ]]; then
  no_reuse "trusted workflow SHA does not match verifier source SHA"
fi
qualification_args=()
if [[ "$PREVIEW" == true ]]; then
  if [[ -n "$GITHUB_OUTPUT_FILE" ]]; then
    echo "Evidence reuse preview cannot write workflow outputs" >&2
    exit 2
  fi
elif ! jq -e 'type == "object"' <<< "$QUALIFICATION_ADMISSION_JSON" >/dev/null 2>&1 ||
  ! jq -e 'type == "object"' <<< "$QUALIFICATION_INPUTS_JSON" >/dev/null 2>&1; then
  no_reuse "qualification reuse requires authenticated candidate admission and inputs"
else
  qualification_args=(--qualification-reuse-json "$(jq -nc \
    --arg candidateSha "$TARGET_SHA" --arg qualificationSha "$VERIFIER_WORKFLOW_SHA" \
    --arg workflowRef "$WORKFLOW_REF" \
    --argjson descriptor "$QUALIFICATION_ADMISSION_JSON" \
    --argjson inputs "$QUALIFICATION_INPUTS_JSON" \
    '{candidateSha: $candidateSha, qualificationSha: $qualificationSha, workflowRef: $workflowRef, descriptor: $descriptor, inputs: $inputs}')")
fi
expected_release_ref="release-ci/${VERIFIER_WORKFLOW_SHA:0:12}-"
if [[ ! "$WORKFLOW_REF" =~ ^release-ci/[0-9a-f]{12}-[1-9][0-9]*$ ]] ||
  [[ "$WORKFLOW_REF" != "$expected_release_ref"* ]]; then
  no_reuse "workflow ref is not a canonical SHA-pinned release ref"
fi
if [[ -z "$REPO" ]]; then
  echo "Expected --repo <owner/repo> or GH_REPO." >&2
  exit 2
fi
if [[ "$RUN_RELEASE_SOAK" != "true" && "$RUN_RELEASE_SOAK" != "false" ]]; then
  echo "Expected --run-release-soak to be true or false; got: ${RUN_RELEASE_SOAK}" >&2
  exit 2
fi
case "$RELEASE_PROFILE" in
  beta|stable|full) ;;
  *) no_reuse "unknown release profile ${RELEASE_PROFILE}" ;;
esac
expected_inputs=""
if ! expected_inputs="$(jq -Sc 'if type == "object" then . else error("expected object") end' <<< "$INPUTS_JSON" 2>/dev/null)" || [[ -z "$expected_inputs" ]]; then
  echo "Expected --inputs-json to be a JSON object of lane-selection inputs." >&2
  exit 2
fi

if [[ "$TRUSTED_WORKFLOW_REF" == "main" ]]; then
  if [[ "$TRUSTED_WORKFLOW_FULL_REF" != "refs/heads/main" ]]; then
    no_reuse "trusted main workflow full ref is invalid"
  fi
  workflow_lineage=""
  if ! workflow_lineage="$(
    gh_api "repos/${REPO}/compare/${TRUSTED_WORKFLOW_SHA}...main"
  )"; then
    no_reuse "could not verify workflow SHA against trusted main"
  fi
  if ! jq -e \
    --arg workflow_sha "$TRUSTED_WORKFLOW_SHA" '
      (.status == "ahead" or .status == "identical")
      and .merge_base_commit.sha == $workflow_sha
    ' <<< "$workflow_lineage" >/dev/null; then
    no_reuse "workflow SHA is not on trusted main lineage"
  fi
elif [[ "$TRUSTED_WORKFLOW_REF" =~ ^release-publish/([0-9a-f]{12})-[1-9][0-9]*$ ]] &&
  [[ "$TRUSTED_WORKFLOW_FULL_REF" == "refs/tags/${TRUSTED_WORKFLOW_REF}" ]] &&
  [[ "$TRUSTED_WORKFLOW_REF" == "release-publish/${TRUSTED_WORKFLOW_SHA:0:12}-"* ]]; then
  trusted_tag_json=""
  if ! trusted_tag_json="$(
    gh_api "repos/${REPO}/git/ref/tags/${TRUSTED_WORKFLOW_REF}"
  )"; then
    no_reuse "could not verify protected trusted workflow tag"
  fi
  if ! jq -e \
    --arg workflow_sha "$TRUSTED_WORKFLOW_SHA" '
      .object.type == "commit"
      and .object.sha == $workflow_sha
    ' <<< "$trusted_tag_json" >/dev/null; then
    no_reuse "protected trusted workflow tag moved or is not lightweight"
  fi
else
  no_reuse "trusted workflow identity is not main or an exact protected tag"
fi

# Exact-target reuse still requires internally consistent version stamps
# (for example package.json must agree with the macOS plist).
if ! (cd "$REPO_DIR" && env -u NODE_OPTIONS node "$PREFLIGHT" --macos-versions-only >&2); then
  no_reuse "target version metadata is inconsistent"
fi

runs_json=""
if ! runs_json="$(
  gh_api -X GET "repos/${REPO}/actions/workflows/${WORKFLOW_FILE}/runs" \
    -F status=success -F event=workflow_dispatch -F per_page="$MAX_CANDIDATES" \
    --jq '[.workflow_runs[] | {id}]'
)"; then
  no_reuse "could not list prior successful validation runs"
fi

run_count="$(jq 'length' <<< "$runs_json")"
if [[ "$run_count" == "0" ]]; then
  no_reuse "no prior successful validation runs"
fi

reuse_request="$(jq -nc \
  --arg targetSha "$TARGET_SHA" \
  --arg releaseProfile "$RELEASE_PROFILE" \
  --arg runReleaseSoak "$RUN_RELEASE_SOAK" \
  --argjson validationInputs "$expected_inputs" \
  '{targetSha: $targetSha, releaseProfile: $releaseProfile, runReleaseSoak: $runReleaseSoak, validationInputs: $validationInputs}')"

for ((index = 0; index < run_count; index += 1)); do
  run_id="$(jq -r ".[${index}].id" <<< "$runs_json")"
  validation_record=""
  if ! validation_record="$(
    node "$VALIDATOR" \
      --validate-run "$run_id" \
      --repo "$REPO" \
      --reuse-request-json "$reuse_request" \
      --trusted-workflow-ref "$TRUSTED_WORKFLOW_REF" \
      --trusted-workflow-full-ref "$TRUSTED_WORKFLOW_FULL_REF" \
      --trusted-workflow-sha "$TRUSTED_WORKFLOW_SHA" \
      --verifier-source-sha "$VERIFIER_SOURCE_SHA" \
      --verifier-source-file "$VALIDATOR" \
      "${qualification_args[@]}" \
      --json
  )"; then
    validator_error="$(
      jq -r '
        if (.error | type) == "string" then
          .error
          | gsub("[\\r\\n\\t ]+"; " ")
          | gsub("^ +| +$"; "")
          | if length > 500 then .[0:497] + "..." else . end
        else
          empty
        end
      ' <<< "$validation_record" 2>/dev/null || true
    )"
    if [[ -n "$validator_error" ]]; then
      echo "[evidence-reuse] run ${run_id}: shared evidence validator rejected the run: ${validator_error}; skipping" >&2
    else
      echo "[evidence-reuse] run ${run_id}: shared evidence validator rejected the run; skipping" >&2
    fi
    continue
  fi
  if ! jq -e \
    --arg repo "$REPO" \
    --arg run_id "$run_id" \
    --arg trusted_workflow_full_ref "$TRUSTED_WORKFLOW_FULL_REF" \
    --arg trusted_workflow_ref "$TRUSTED_WORKFLOW_REF" \
    --arg verifier_sha "$VERIFIER_SOURCE_SHA" '
      . as $record
      | .schema == "openclaw.release-validation-evidence/v4"
      and .valid == true
      and .repository == $repo
      and .producerOnTrustedMainLineage == false
      and .trustedWorkflowRef == $trusted_workflow_ref
      and .trustedWorkflowFullRef == $trusted_workflow_full_ref
      and .directRoot == true
      and .evidenceReuse == null
      and .rerunGroup == "all"
      and .controls.performanceReportPublication == "artifact-only"
      and .conclusions.current == "success"
      and .conclusions.root == "success"
      and (.current == .root)
      and (.root.runId | tostring) == $run_id
      and (.root.workflowSha | type == "string" and test("^[0-9a-f]{40}$"))
      and (.root.targetSha | type == "string" and test("^[0-9a-f]{40}$"))
      and (.root.artifact.digest | type == "string" and test("^sha256:[0-9a-f]{64}$"))
      and all($record.current, $record.root;
        . as $parent
        | .producerOnTrustedMainLineage == false
        and .workflowRefType == "branch"
        and .workflowPath == ".github/workflows/full-release-validation.yml"
        and .workflowFullRef == ("refs/heads/" + .workflowRef)
        and .workflowQualifiedPath ==
          (".github/workflows/full-release-validation.yml@" + .workflowFullRef)
        and (
          .workflowRunPath == ".github/workflows/full-release-validation.yml"
          or .workflowRunPath == .workflowQualifiedPath
        )
        and .manifestVersion == 4
        and .workflowRefProof == "candidate-owned-admission-v1"
        and .targetSha == $record.qualificationAdmission.request.candidateSha
        and .workflowSha == $record.qualificationAdmission.request.qualificationSha
        and (.workflowRef | test("^release-ci/[0-9a-f]{12}-[1-9][0-9]*$"))
        and (.workflowRef | startswith("release-ci/\($parent.workflowSha[0:12])-"))
      )
      and (.verifier.schemaVersion == 3)
      and (.verifier.sourceSha == $verifier_sha)
      and .qualification.kind == "direct"
      and ([.children[].role] | sort) ==
        ([.qualificationAdmission.coverage.children[].key] | sort)
      and ([.children[].runId] | length == (unique | length))
      and ([.children[]
        | select(.role == "productPerformance")
        | .reportPublication] ==
          (if .validationInputs.coveragePolicy == "npm-beta-v1" then [] else ["artifact-only"] end))
      and all(.children[];
        .status == "completed"
        and .workflowSha == $record.root.workflowSha
        and (.sourceParentRunId | tostring) == $run_id
      )
    ' <<< "$validation_record" >/dev/null 2>&1; then
    echo "[evidence-reuse] run ${run_id}: normalized evidence is not a strict direct-root full validation; skipping" >&2
    continue
  fi

  prior_profile="$(jq -r '.releaseProfile // ""' <<< "$validation_record")"
  if [[ "$prior_profile" != "$RELEASE_PROFILE" ]]; then
    echo "[evidence-reuse] run ${run_id}: profile ${prior_profile} differs from ${RELEASE_PROFILE}; skipping" >&2
    continue
  fi
  # Lane selection (provider, mode, filters, package specs) changes what the
  # prior run proved; only exact-match manifests are reusable. Manifests
  # written before validationInputs existed never match.
  manifest_inputs="$(jq -Sc '.validationInputs // empty' <<< "$validation_record")"
  if [[ -z "$manifest_inputs" || ( "$manifest_inputs" != "$expected_inputs" && "$(jq -r '.reuseSelection.policy' <<< "$validation_record")" != stable-qualified-beta-final-v1 ) ]]; then
    echo "[evidence-reuse] run ${run_id}: validation inputs differ from the current request; skipping" >&2
    continue
  fi
  prior_soak="$(jq -r '.runReleaseSoak // false' <<< "$validation_record")"
  if [[ "$prior_soak" != "$RUN_RELEASE_SOAK" ]]; then
    echo "[evidence-reuse] run ${run_id}: soak ${prior_soak} differs from ${RUN_RELEASE_SOAK}; skipping" >&2
    continue
  fi

  prior_sha="$(jq -r '.root.targetSha' <<< "$validation_record")"
  # The strict verifier owns comparison and source-blob reads. Consume only its
  # bounded, destination-bound selection, never a full comparison in the environment.
  if ! delta_json="$(jq -ce --arg target "$TARGET_SHA" '
    .reuseSelection | select(.targetSha == $target and (.policy | type == "string")
      and (.changedPaths | type == "array"))' <<< "$validation_record")"; then
    if jq -e 'has("reuseSelection")' <<< "$validation_record" >/dev/null; then
      echo "[evidence-reuse] run ${run_id}: verifier returned an invalid reuse selection; skipping" >&2
      continue
    fi
    # Retained admissions may pin an older P independently of this Q wrapper.
    # Preserve their exact/changelog reuse contract, not the new promotion policy.
    if [[ "$prior_sha" == "$TARGET_SHA" ]]; then
      delta_json='{"policy":"exact-target-full-validation-v1","changedPaths":[]}'
    else
      selected_version="$(jq -r '.manifest.candidateBinding.package.version // .validationInputs.targetVersion // ""' <<< "$validation_record")"
      if ! delta_json="$(gh_api "repos/${REPO}/compare/${prior_sha}...${TARGET_SHA}" \
        --jq '{status, merge_base_commit: {sha: .merge_base_commit.sha}, files: [.files[] | {filename, status, previous_filename}]}' | \
        RELEASE_BASE_SHA="$prior_sha" RELEASE_SELECTED_VERSION="$selected_version" \
        node --input-type=module -e '
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const { classifyReleaseEvidenceComparison } = await import(pathToFileURL(process.argv[1]));
process.stdout.write(JSON.stringify(classifyReleaseEvidenceComparison(JSON.parse(readFileSync(0, "utf8")), {
  baseSha: process.env.RELEASE_BASE_SHA, version: process.env.RELEASE_SELECTED_VERSION,
})));
' "$REPO_ROOT/scripts/full-release-validation-policy.mjs")"; then
        echo "[evidence-reuse] run ${run_id}: legacy verifier target is not a changelog-only descendant; skipping" >&2
        continue
      fi
    fi
  fi
  evidence_policy="$(jq -r '.policy' <<< "$delta_json")"
  changed_paths="$(jq -c '.changedPaths' <<< "$delta_json")"

  if [[ "$PREVIEW" == true ]]; then
    if ! jq -e --arg q "$VERIFIER_WORKFLOW_SHA" --arg c "$TARGET_SHA" '
      .root.workflowSha == $q or ($q == $c and .root.workflowSha == .root.targetSha)
    ' <<< "$validation_record" >/dev/null; then
      echo "[evidence-reuse] run ${run_id}: prior qualification tooling differs from the current request; skipping" >&2
      continue
    fi
    printf "Evidence reuse preview: reuse run %s (%s), pending authenticated admission\n" "$run_id" "$evidence_policy"
    exit 0
  fi
  run_url="$(jq -r '.root.url' <<< "$validation_record")"
  echo "[evidence-reuse] reusing ${evidence_policy} run ${run_id} (${run_url}) for ${TARGET_SHA}" >&2
  write_output reuse true
  write_output evidence_run_id "$run_id"
  write_output evidence_root_run_id "$run_id"
  write_output evidence_run_url "$run_url"
  write_output evidence_sha "$prior_sha"
  write_output evidence_policy "$evidence_policy"
  write_output changed_path_count "$(jq 'length' <<< "$changed_paths")"
  write_output changed_paths "$changed_paths"
  write_output evidence_manifest "$(jq -c '.manifest' <<< "$validation_record")"
  exit 0
done

no_reuse "no prior validation run covers ${TARGET_SHA}"
