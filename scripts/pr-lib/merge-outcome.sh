# shellcheck source=scripts/pr-lib/github.sh
source "$(cd "${BASH_SOURCE[0]%/*}" && pwd -P)/github.sh" || return 1

# One elapsed clock for bounded admission; fixtures replace these two boundaries.
pr_merge_now() { printf '%s\n' "$SECONDS"; }
pr_merge_sleep() { sleep "$1"; }
pr_merge_pause() {
  local remaining=$(( $1 - $(pr_merge_now) )) delay="$2"
  [ "$remaining" -gt 0 ] || return 1
  [ "$delay" -le "$remaining" ] || delay="$remaining"
  pr_merge_sleep "$delay"
}

# The local outcome outlives the process lock and all disposable prepare artifacts.
# These private commits retain the actual head/main/landed objects as parents;
# textual OIDs in a blob alone would not keep historical proof alive through GC.
merge_outcome_stop() {
  echo "Merge outcome: $*" >&2
  local ref_state=unavailable ref_status=0 root capture_state=unavailable captures=true
  if GIT_NO_LAZY_FETCH=1 pr_git symbolic-ref -q "$MERGE_OUTCOME_REF" >/dev/null 2>&1 ||
    GIT_NO_LAZY_FETCH=1 pr_git show-ref --verify --quiet "$MERGE_OUTCOME_REF" 2>/dev/null; then
    ref_state=present
  else
    ref_status=$?
    [ "$ref_status" -ne 1 ] || ref_state=absent
  fi
  if root=$(repo_root) && [ -d "$root" ]; then
    local worktree="$root/.worktrees/pr-${MERGE_OUTCOME_REF##*/}"
    if [ ! -e "$worktree" ] || { [ -r "$worktree/.local" ] && [ -x "$worktree/.local" ]; }; then
      capture_state=absent
      if [ -e "$worktree/.local/merge-output.log" ] || [ -L "$worktree/.local/merge-output.log" ]; then
        capture_state=present
      fi
      if ! has_worktree_merge_output "$worktree"; then captures=false; fi
    fi
  fi
  printf 'Local outcome ref %s: %s\nLegacy .local/merge-output.log: %s\n' \
    "$MERGE_OUTCOME_REF" "$ref_state" "$capture_state" >&2
  if [ "${MERGE_ADMISSION_ACTIVE:-false}" = true ] && [ "$ref_state" = absent ] &&
    [ "$capture_state" = absent ] && [ "$captures" = false ]; then
    echo "Confirmed pre-dispatch abort: no merge request was sent by this attempt. Next: rerun merge-run; if the operation lock was retained, first run its exact lock-recover command after verifying no child tools remain." >&2
  else
    echo 'Next: investigate the retained outcome. Follow contributing/reference/scripts/merge-recovery.md for reconciliation or explicit recovery. No automatic merge retry.' >&2
  fi
  return 1
}

# This runs only after rejection. REST and local merge-tree output explain the
# failure; neither replaces the pinned observation or grants dispatch authority.
merge_outcome_diagnose() {
  local pr="$1" observed="$2" expected="${3:-null}" status_expected="${4:-}" mergeable_expected="${5:-}"
  local head="${PREP_HEAD_SHA:-}" rest main rest_status=0
  [ -n "$head" ] || head=$(printf '%s\n' "${MERGE_OUTCOME_RECORD:-null}" | jq -r '.head // empty')
  printf '%s\n%s\n' "$observed" "${recovery_record:-null}" | jq -rs --arg head "$head" --argjson expected "$expected" \
    --arg status "$status_expected" --arg mergeable "$mergeable_expected" '
    select(length == 2) | .[1] as $recovery | .[0] |
    def mismatch($field; $actual; $wanted):
      if $actual != $wanted then "Merge precondition \($field): observed=\($actual|tojson); expected=\($wanted|tojson)" else empty end;
    . as $actual |
    (if $expected == null then {pr:{state:"OPEN",headRefOid:$head,baseRefName:"main",isDraft:false,
      mergeable:(if .pr.mergeable == "CONFLICTING" then "MERGEABLE|UNKNOWN" else .pr.mergeable end),
      autoMergeRequest:null,isInMergeQueue:false}} |
      if $recovery == null then . else .pr.id=$recovery.prId end
     else $expected end |
     if $status == "" then . else .pr.mergeStateStatus=$status end |
     if $mergeable == "" then . else .pr.mergeable=$mergeable end) as $wanted |
    (if $wanted | has("main") then mismatch("main"; $actual.main; $wanted.main) else empty end),
    ($wanted.pr | to_entries[] | mismatch(.key; $actual.pr[.key]; .value))
  ' >&2 || true
  rest=$(pr_gh_plain api --hostname "$MERGE_REPO_HOST" "repos/$MERGE_REPO_NAME/pulls/$pr" \
    --jq '{mergeable,mergeable_state}' 2>&1) || rest_status=$?
  # Preserve bounded quota diagnostics while keeping other raw API errors private.
  if [ "$rest_status" -eq 75 ] || [ "$rest_status" -eq 77 ]; then
    printf '%s\n' "$rest" >&2
  fi
  if [ "$rest_status" -eq 0 ] &&
    printf '%s\n' "$rest" | jq -e 'has("mergeable") and (.mergeable == null or (.mergeable|type) == "boolean") and (.mergeable_state|type) == "string"' >/dev/null 2>&1; then
    printf '%s\n' "$rest" | jq -r --arg pr "$pr" \
      '"REST pulls/\($pr): mergeable=\(.mergeable|tojson); mergeable_state=\(.mergeable_state|tojson) (diagnostic only)"' >&2
  else
    rest=null
    echo "REST pulls/$pr: mergeable/mergeable_state unavailable (diagnostic only)" >&2
  fi
  if printf '%s\n' "$observed" | jq -e --argjson rest "$rest" \
    '.pr.mergeStateStatus == "DIRTY" or .pr.mergeable == "CONFLICTING" or $rest.mergeable_state == "dirty"' >/dev/null; then
    main=$(printf '%s\n' "$observed" | jq -r '.main // empty')
    GIT_NO_LAZY_FETCH=1 node --input-type=module -e '
      import { spawnSync } from "node:child_process";
      const [main, head] = process.argv.slice(1);
      const git = (args) => spawnSync(process.env.OPENCLAW_PR_GIT || process.env.GIT_EXEC || "git", args, { encoding: "utf8", timeout: 5000 });
      if ([main, head].every((oid) => /^[0-9a-f]{40}$/.test(oid) && git(["cat-file", "-e", `${oid}^{commit}`]).status === 0)) {
        const result = git(["merge-tree", "--write-tree", "--name-only", "--no-messages", main, head]);
        const paths = result.status === 1 ? result.stdout.trim().split("\n").slice(1).filter(Boolean) : [];
        if (paths.length) {
          for (const path of paths) console.error(`Conflicting path: ${path}`);
          process.exit(0);
        }
      }
      console.error("Conflicts exist; conflicting paths unavailable from the local main/prepared-head comparison.");
    ' -- "$main" "$head" || echo "Conflicts exist; local path diagnostics unavailable." >&2
  fi
  return 0
}

merge_outcome_repo_identity() {
  # Historical outcomes contain node IDs and CLI adapters' numeric database IDs.
  # Remote initialization binds either shape to the authoritative repository.
  jq -ce '
    . as $repo | select((.id | (type == "string" and length > 0) or type == "number") and
      (.nameWithOwner | test("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")) and
      (.url | test("^https://[A-Za-z0-9.-]+/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$") and endswith("/" + $repo.nameWithOwner)))
  '
}

merge_outcome_init() {
  local pr="$1" authority identities
  is_canonical_pr_number "$pr" || return 1
  MERGE_OUTCOME_REF="refs/openclaw/pr-merge-outcomes/$pr"
  pr_observe "$pr" || return 1
  MERGE_ENTRY_OBSERVATION="$PR_OBSERVATION"
  authority=$(printf '%s\n' "$MERGE_ENTRY_OBSERVATION" | jq -ce '.baseRepository' |
    merge_outcome_repo_identity) || { merge_outcome_stop "invalid authoritative repository identity"; return 1; }
  MERGE_REPO_URL=$(printf '%s\n' "$authority" | jq -r .url)
  MERGE_REPO_HOST="${MERGE_REPO_URL#https://}"
  MERGE_REPO_HOST="${MERGE_REPO_HOST%%/*}"
  MERGE_REPO_NAME=$(printf '%s\n' "$authority" | jq -r .nameWithOwner)
  identities=$(printf '%s\n' "$authority" | jq -ce '
    select((.id | type == "string" and length > 0) and
      (.databaseId | type == "number" and . > 0 and floor == .)) |
    [{id,nameWithOwner,url},{id:.databaseId,nameWithOwner,url}]
  ') || { merge_outcome_stop "invalid authoritative repository identity"; return 1; }
  merge_outcome_load_local "$pr" || return 1
  if [ -n "$MERGE_OUTCOME_OID" ]; then
    # Keep the historical object unchanged across recovery's exact provenance check.
    MERGE_REPO=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -ce --argjson identities "$identities" '
      .repo | select(. == $identities[0] or . == $identities[1])
    ') || { merge_outcome_stop "retained repository identity does not match authoritative repository"; return 1; }
    MERGE_TRANSPORT=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r '.transport // "graphql"') || return 1
  else
    MERGE_REPO=$(printf '%s\n' "$identities" | jq -c '.[0]') || return 1
  fi
}

# Use the same jq predicate for acceptance at intent composition and reload.
merge_outcome_jq_definitions() {
  printf '%s\n' '
    def oid: type == "string" and test("^[0-9a-f]{40}$");
    def fork_repository($base):
      (.id | type == "number" and floor == . and . > 0) and (.id | tostring) != ($base.id | tostring) and
      (.nameWithOwner | test("\\A[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+\\z")) and
      (.nameWithOwner | ascii_downcase) != ($base.nameWithOwner | ascii_downcase) and
      .url == (($base.url | rtrimstr($base.nameWithOwner)) + .nameWithOwner);
    def valid_pending_proof_acceptance:
      if has("pendingProofAcceptance") then . as $record |
        (.pendingProofAcceptance |
          keys == ["findings","headSha","kind","reviewOid","treeOid","version"] and
          .version == 1 and .kind == "maintainer-accepted-pending-proof" and
          .headSha == $record.head and .headSha == $record.localHead and
          (.reviewOid | oid) and (.treeOid | oid) and
          (.findings | type == "array" and length > 0 and
            all(.[]; keys == ["id","reason"] and (.id | test("^[A-Za-z0-9_.-]+$")) and
              (.reason | type == "string" and (test("[\\p{Cc}\\p{Zl}\\p{Zp}]") | not) and
                test("[^\\p{Zs}\\p{Cf}]"))) and
            (map(.id) | length == (unique | length))))
      else true end;
  '
}

merge_retention_transition() {
  jq -es --arg prior "$1" '.[0] as $before | .[1] as $after |
    $before.version == 2 and $after.version == 2 and
    (if $before.attempt != $after.attempt then
      def identity: del(.main,.attempt,.previous,.recovery,.workflowRecovery);
      ($before | identity) == ($after | identity) and
      ($before | .phase == "intent" and .accepted == false and (has("transport") | not)) and
      $after.recovery.outcome == $prior and $after.recovery.attempt == $before.attempt and
      $after.workflowRecovery.binding == $before.retention.binding.oid and
      $after.recovery.providerRejection.kind == "github-base-modified-graphql"
    else
      ($before | del(.phase,.accepted,.landed,.asyncMerge,.previous)) ==
        ($after | del(.phase,.accepted,.landed,.asyncMerge,.previous)) and
      ({intent:["intent","merged"],merged:["commenting","commented"],
        commenting:["commented"],commented:["commented","retained"],retained:["retained"]}[$before.phase] |
        index($after.phase) != null)
    end)'
}

# Cleanup validates retained proof locally (Git 2.45+ prevents lazy fetch). Admission also
# supplies the freshly resolved repository identity; local validity is not reconciliation.
merge_outcome_load_local() {
  local pr="$1" expected_repo="${2:-null}"
  is_canonical_pr_number "$pr" || return 1
  MERGE_OUTCOME_REF="refs/openclaw/pr-merge-outcomes/$pr"
  MERGE_OUTCOME_OID=""
  MERGE_OUTCOME_RECORD=""
  if GIT_NO_LAZY_FETCH=1 pr_git symbolic-ref -q "$MERGE_OUTCOME_REF" >/dev/null 2>&1; then
    merge_outcome_stop "symbolic outcome ref; inspect without deleting it"
    return 1
  fi
  local ref_status=0
  if MERGE_OUTCOME_OID=$(GIT_NO_LAZY_FETCH=1 pr_git rev-parse --verify "$MERGE_OUTCOME_REF" 2>/dev/null); then
    local parents retained
    [ "$(GIT_NO_LAZY_FETCH=1 pr_git cat-file -t "$MERGE_OUTCOME_OID")" = commit ] || { merge_outcome_stop "outcome ref is not a commit"; return 1; }
    MERGE_OUTCOME_RECORD=$(GIT_NO_LAZY_FETCH=1 pr_git show "$MERGE_OUTCOME_OID:outcome.json" | jq -ce \
      --argjson repo "$expected_repo" --argjson pr "$pr" "$(merge_outcome_jq_definitions)"'
      def attempt: type == "string" and test("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$");
      def recovery:
        if has("recovery") then . as $record | .recovery |
          type == "object" and
          (((keys - ["preDispatchRefusal","providerRejection","staleHeadRetirement","asyncFailure"]) == ["actor","attempt","outcome","reason"]) or
           ((keys - ["preDispatchRefusal","providerRejection","staleHeadRetirement","asyncFailure"]) == ["actor","attempt","outcome","reason","replacementHead"] and
            (.replacementHead | oid) and .replacementHead == $record.head)) and
          ([.preDispatchRefusal,.providerRejection,.staleHeadRetirement,.asyncFailure] |
            map(select(. != null)) | length <= 1) and
          (if has("preDispatchRefusal") then (.preDispatchRefusal | type == "object") else true end) and
          (if has("providerRejection") then (.providerRejection | type == "object") and
            (has("replacementHead") | not) and
            (($record.route == "admin" and $record.priorCiAdmin.dispatchTransport == "rest") or
             ($record.version == 2 and ($record | has("transport") | not) and
              .providerRejection.kind == "github-base-modified-graphql"))
           else true end) and
          (if has("staleHeadRetirement") then (.staleHeadRetirement | type == "object") and
            has("replacementHead") and ($record.route | IN("auto", "immediate")) and
            ($record | has("priorCiAdmin") | not)
           else true end) and
          (if has("asyncFailure") then $record.route == "immediate" and
            (has("replacementHead") | not) and (.asyncFailure |
              keys == ["message","sha","status","uuid"] and (.uuid | attempt) and
              .status == "failed" and .sha == null and (.message | type == "string"))
           else true end) and
          (.outcome | oid) and (.attempt | attempt) and
          (.actor | type == "string" and length > 0) and .reason == "explicit-operator-recovery"
        else true end;
      def retention:
        . as $record |
        if .version == 1 then (has("retention") | not) and (has("previous") | not) and .phase != "retained"
        else .version == 2 and .route == "immediate" and .method == "squash" and
          ((keys - ["version","repo","pr","prId","base","head","localHead","main","method","route",
            "attempt","phase","accepted","landed","transport","asyncMerge","recovery",
            "pendingProofAcceptance","retention","previous","workflowRecovery"]) == []) and
          (if has("workflowRecovery") or has("recovery") then
            .workflowRecovery.binding == .retention.binding.oid and .previous != null and
            .recovery.providerRejection.kind == "github-base-modified-graphql"
           else true end) and
          .phase != "complete" and (has("priorCiAdmin") | not) and (has("headDrift") | not) and
          (has("previous") and (.previous == null or (.previous | oid))) and
          (.retention | keys == ["binding","localRefs","nativeHead","nativeIdentity","nativeTree","remote"] and
            .nativeHead == $record.localHead and (.nativeTree | oid) and
            (.nativeIdentity | type == "string" and test("^[0-9]+:[0-9]+$")) and
            (.binding | keys == ["oid","ref"] and (.oid | oid) and
              .ref == ("refs/openclaw/pr-workflow-bindings/" + ($record.pr | tostring))) and
            (.localRefs | keys == ["pr-\($record.pr)","pr-\($record.pr)-prep","temp/pr-\($record.pr)"] and
              all(.[]; . == null or oid)) and
            (.remote | keys == ["head","protection","ref","repository"] and .head == $record.head and
              (.ref | type == "string" and startswith("refs/heads/")) and
              (.repository | keys == ["id","nameWithOwner","url"]) and
              (.repository as $remote | .protection |
                . == {kind:"auto-delete-disabled"} or . == {kind:"classic"} or
                (keys == ["kind","ruleset"] and .kind == "ruleset" and
                  (.ruleset | type == "number" and floor == . and . > 0)) or
                (keys == ["kind","writer"] and .kind == "fork-writer-no-push" and
                  (.writer | type == "string" and test("\\A[A-Za-z0-9][A-Za-z0-9_-]*(?:\\[bot\\])?\\z")) and
                  ($remote | fork_repository($record.repo))))))
        end;
      select(retention and ($repo == null or .repo == $repo) and .pr == $pr and .base == "main" and
        (.prId | type == "string" and length > 0) and (.head | oid) and (.main | oid) and
        (if has("localHead") then (.localHead | oid) else true end) and
        (.attempt | attempt) and recovery and valid_pending_proof_acceptance and
        (if has("workflowAdmission") then
          (.workflowAdmission | keys == ["binding","from","to"] and all(.[]; oid))
         else true end) and
        (if has("workflowRecovery") then has("recovery") and
          (.workflowRecovery | keys == ["binding","from","to"] and all(.[]; oid))
         else true end) and
        (if has("workflowRetirement") then has("cancellation") and
          (.workflowRetirement | keys == ["binding","from","to"] and all(.[]; oid))
         else true end) and
        (if has("cancellation") then . as $record | .route == "auto" and
          (.cancellation |
            (if has("observedHead") then keys == ["actor","observedHead","outcome","state"] and
              $record.accepted == true and .state == "confirmed" and
              (.observedHead | oid) and .observedHead != $record.head
             else keys == ["actor","outcome","state"] end) and (.outcome | oid) and
            (.actor | type == "string" and length > 0) and (.state | IN("requested","confirmed")))
         else true end) and
        (if has("headDrift") then . as $record | .route == "auto" and .accepted == true and
          (has("cancellation") | not) and .phase != "intent" and
          (.headDrift | keys == ["actor","mergedHead","outcome"] and
            (.outcome | oid) and (.mergedHead | oid) and .mergedHead != $record.head and
            (.actor | type == "string" and length > 0))
         else true end) and
        (if has("legacyRefusal") then (has("recovery") | not) and (.legacyRefusal |
          keys == ["actor","files","head","kind","preparedBase"] and
          .kind == "gh-2.98-pre-dispatch-refusal" and (.actor | type == "string" and length > 0) and
          (.head | oid) and (.preparedBase | oid) and
          (.files | keys == ["gates.env","merge-output.log","prep.env","prep.md"] and all(.[]; oid)))
         else true end) and
        (.method == "squash" or .method == "merge" or .method == "rebase") and
        (.route == "immediate" or .route == "admin" or .route == "auto" or .route == "queue") and
        (if has("transport") then .transport == "rest" and .method == "squash" and
          (.route == "immediate" or (.route == "admin" and .priorCiAdmin.dispatchTransport == "rest")) else true end) and
        (if has("priorCiAdmin") then . as $record | .route == "admin" and .method == "squash" and
          (.priorCiAdmin | .version == 1 and .head == $record.head and .pr == $record.pr and
            .repository == $record.repo.nameWithOwner and (.priorHead | oid) and
            (.evidenceSha256 | test("^[0-9a-f]{64}$")) and (.deltaSha256 | test("^[0-9a-f]{64}$")) and
            (.actor | type == "string" and length > 0) and
            (if .changeKind == "pre-existing-failure" then (.testedMerge | oid) else true end)) else true end) and
        (if has("forkSource") then . as $record | .version == 1 and .route == "admin" and
          .method == "squash" and .priorCiAdmin.dispatchTransport == "rest" and
          (.forkSource | keys == ["ref","repository"] and (.ref | type == "string" and startswith("refs/heads/")) and
            (.repository | keys == ["id","nameWithOwner","url"] and fork_repository($record.repo)))
         else true end) and
        (if has("admittedFork") then . as $record | .version == 1 and
          (.admittedFork | keys == ["head","ref","repository","repositoryNodeId"] and .head == $record.head and
            (.ref | type == "string" and startswith("refs/heads/") and length > 11) and
            (.repositoryNodeId | type == "string" and length > 0 and . != $record.repo.id) and
            (.repository | keys == ["id","nameWithOwner","url"] and fork_repository($record.repo)) and
            (($record | has("forkSource") | not) or {repository,ref} == $record.forkSource))
         else true end) and
        (if has("forkRefusalRecovery") then has("forkSource") and (has("recovery") | not) and
          (.forkRefusalRecovery | (keys - ["workflow"]) == ["actor","attempt","outcome"] and
            (.outcome | oid) and (.attempt | attempt) and (.actor | type == "string" and length > 0) and
            (if has("workflow") then (.workflow | keys == ["binding","from","to"] and all(.[]; oid)) else true end))
         else true end) and
        (if has("forkDispatchRefusal") then has("forkSource") and .accepted == false
         else true end) and
        (.accepted | type == "boolean") and
        (if has("asyncMerge") then . as $record |
          .transport == "rest" and .route == "immediate" and .method == "squash" and
          (.asyncMerge | keys == ["message","sha","status","uuid"] and
            (.message | type == "string" and length <= 4096) and
            (.uuid == null or (.uuid | attempt)) and
            (if .status == "submitting" then .uuid == null and $record.accepted == false
             else $record.accepted == true and (.status | IN("pending","merged","enqueued","failed")) and
               (if .status == "pending" then (.uuid | attempt) else true end) end) and
            (if .status == "merged" then (.sha | oid) else .sha == null end))
         else true end) and
        (if .phase == "intent" then .landed == null else
          (.phase == "merged" or .phase == "commenting" or .phase == "commented" or .phase == "complete" or .phase == "retained") and (.landed | oid) end))
    ') || { merge_outcome_stop "corrupt or mismatched retained record"; return 1; }
    printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -c .repo | merge_outcome_repo_identity >/dev/null || {
      merge_outcome_stop "invalid retained repository identity"; return 1;
    }
    parents=$(GIT_NO_LAZY_FETCH=1 pr_git cat-file commit "$MERGE_OUTCOME_OID" | awk 'NF == 0 {exit} $1 == "parent" {printf "%s ", $2}') || return 1
    if jq -e 'has("forkDispatchRefusal")' <<< "$MERGE_OUTCOME_RECORD" >/dev/null; then
      merge_outcome_verify_fork_refusal_record "$MERGE_OUTCOME_OID" || return 1
    fi
    if jq -e 'has("forkRefusalRecovery")' <<< "$MERGE_OUTCOME_RECORD" >/dev/null; then
      retained=$(jq -er .forkRefusalRecovery.outcome <<< "$MERGE_OUTCOME_RECORD") || return 1
      merge_outcome_verify_fork_refusal "$retained" "git:$MERGE_OUTCOME_OID" || return 1
    fi
    if [ "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .version)" = 2 ]; then
      local previous previous_record
      previous=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r '.previous // empty') || return 1
      if [ -n "$previous" ]; then
        case " $parents " in *" $previous "*) ;; *) merge_outcome_stop "retention predecessor is not retained"; return 1 ;; esac
        previous_record=$(GIT_NO_LAZY_FETCH=1 pr_git show "$previous:outcome.json") || return 1
        printf '%s\n%s\n' "$previous_record" "$MERGE_OUTCOME_RECORD" | merge_retention_transition "$previous" >/dev/null || {
          merge_outcome_stop "retention metadata or phase changed"; return 1;
        }
      else
        printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -e '.phase == "intent" and .accepted == false' >/dev/null || {
          merge_outcome_stop "retention outcome has no original intent"; return 1;
        }
      fi
      printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -c .retention.remote.repository | merge_outcome_repo_identity >/dev/null || return 1
      pr_git check-ref-format "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .retention.remote.ref)" || return 1
      [ "$(GIT_NO_LAZY_FETCH=1 pr_git rev-parse "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .retention.nativeHead)^{tree}")" = \
        "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .retention.nativeTree)" ] || return 1
    fi
    for retained in $(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r '[.head,.main,.landed,.localHead,.legacyRefusal.head,.legacyRefusal.preparedBase,.priorCiAdmin.priorHead,.priorCiAdmin.testedMerge,.headDrift.mergedHead,.cancellation.observedHead,(if .version == 2 then (.retention.binding.oid,.retention.localRefs[]) else empty end),.workflowRecovery.binding,.workflowRecovery.from,.workflowRecovery.to] | .[] | select(. != null)'); do
      case " $parents " in *" $retained "*) ;; *) merge_outcome_stop "record does not retain required commit $retained"; return 1 ;; esac
      GIT_NO_LAZY_FETCH=1 pr_git cat-file -e "$retained^{commit}" || { merge_outcome_stop "required historical commit $retained is unavailable"; return 1; }
    done
    local workflow_field workflow_proof workflow_binding workflow_from workflow_to
    for workflow_field in workflowAdmission workflowRetirement forkRefusalRecovery.workflow; do
      workflow_proof=$(jq -c --arg field "$workflow_field" 'getpath($field | split(".")) // empty' <<< "$MERGE_OUTCOME_RECORD") || return 1
      [ -n "$workflow_proof" ] || continue
      # Older bound writers preserve unknown fields and their predecessor, but
      # do not add new provenance fields as direct parents. Ancestry retains it.
      IFS=$'\t' read -r workflow_binding workflow_from workflow_to < <(jq -r '[.binding,.from,.to] | @tsv' <<< "$workflow_proof")
      for retained in "$workflow_binding" "$workflow_from" "$workflow_to"; do
        GIT_NO_LAZY_FETCH=1 pr_git merge-base --is-ancestor "$retained" "$MERGE_OUTCOME_OID" || {
          merge_outcome_stop "unretained $workflow_field provenance"; return 1;
        }
      done
      pr_batch_wrapper_git workflow-history "$canonical_repo_root" "$pr" "$workflow_binding" "$workflow_from" >/dev/null &&
        GIT_NO_LAZY_FETCH=1 pr_git merge-base --is-ancestor "$workflow_from" "$workflow_to" || {
        merge_outcome_stop "invalid retained $workflow_field provenance"; return 1;
      }
    done
    if printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -e 'has("workflowRecovery")' >/dev/null; then
      local workflow_binding workflow_from workflow_to
      IFS=$'\t' read -r workflow_binding workflow_from workflow_to < <(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r '.workflowRecovery | [.binding,.from,.to] | @tsv')
      pr_batch_wrapper_git workflow-history "$canonical_repo_root" "$pr" "$workflow_binding" "$workflow_from" >/dev/null &&
        GIT_NO_LAZY_FETCH=1 pr_git merge-base --is-ancestor "$workflow_from" "$workflow_to" || {
        merge_outcome_stop "invalid retained workflow recovery provenance"; return 1;
      }
    fi
    if printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -e 'has("legacyRefusal")' >/dev/null; then
      local name expected actual
      while IFS=$'\t' read -r name expected; do
        actual=$(GIT_NO_LAZY_FETCH=1 pr_git rev-parse "$MERGE_OUTCOME_OID:legacy-refusal/$name") || return 1
        [ "$actual" = "$expected" ] && [ "$(GIT_NO_LAZY_FETCH=1 pr_git cat-file -t "$actual")" = blob ] || {
          merge_outcome_stop "legacy refusal bytes are not retained"; return 1;
        }
      done < <(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r '.legacyRefusal.files | to_entries[] | [.key,.value] | @tsv')
    fi
    local local_head head local_tree head_tree
    local_head=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r '.localHead // empty') || return 1
    if [ -n "$local_head" ]; then
      head=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .head) || return 1
      local_tree=$(GIT_NO_LAZY_FETCH=1 pr_git rev-parse "$local_head^{tree}") || return 1
      head_tree=$(GIT_NO_LAZY_FETCH=1 pr_git rev-parse "$head^{tree}") || return 1
      [ "$local_tree" = "$head_tree" ] || { merge_outcome_stop "local and hosted prepared trees differ"; return 1; }
    fi
    if printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -e 'has("recovery")' >/dev/null; then
      local original
      retained=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .recovery.outcome)
      if ! GIT_NO_LAZY_FETCH=1 pr_git merge-base --is-ancestor "$retained" "$MERGE_OUTCOME_OID" ||
        ! original=$(GIT_NO_LAZY_FETCH=1 pr_git show "$retained:outcome.json") ||
        ! printf '%s\n%s\n' "$original" "$MERGE_OUTCOME_RECORD" | jq -se '
          select(length == 2) | .[1] as $next | .[0] |
          .phase == "intent" and
          (if has("forkDispatchRefusal") then
             ($next.recovery | keys == ["actor","attempt","outcome","reason"]) and
             .forkSource != null and .forkSource == $next.forkSource and
             .head == $next.head and .attempt != $next.attempt and $next.route == "admin"
           elif $next.version == 2 then
             .version == 2 and .accepted == false and .route == "immediate" and (has("transport") | not) and
             .head == $next.head and .retention == $next.retention and .attempt != $next.attempt
           elif $next.recovery.providerRejection != null then
             .accepted == false and .route == "admin" and $next.route == "admin" and
             .priorCiAdmin.dispatchTransport == "rest" and .head == $next.head
           elif $next.recovery.asyncFailure != null then
             .accepted == true and .route == "immediate" and .transport == "rest" and
             .head == $next.head and .asyncMerge == $next.recovery.asyncFailure
           elif $next.recovery.staleHeadRetirement != null then
             .accepted == false and .route == "admin" and ($next.route | IN("auto", "immediate")) and
             .priorCiAdmin.dispatchTransport == "rest" and
             $next.recovery.replacementHead == $next.head and .head != $next.head
           elif $next.route == "admin" then
             .route == "auto" and .method == "squash" and .cancellation.state == "confirmed" and
             $next.priorCiAdmin.dispatchTransport == "rest" and
             $next.recovery.preDispatchRefusal == null and
             $next.recovery.replacementHead == $next.head
           else
             ((.accepted == false and (.route == "immediate" or
                (.route == "auto" and $next.recovery.preDispatchRefusal != null))) or
              (.route == "auto" and .cancellation.state == "confirmed")) and
             $next.route == "immediate" and (.head == $next.head or $next.recovery.replacementHead == $next.head)
           end) and
          .repo == $next.repo and .pr == $next.pr and .prId == $next.prId and
          .base == $next.base and .method == $next.method and .attempt == $next.recovery.attempt
        ' >/dev/null; then
        merge_outcome_stop "invalid or unretained operator recovery provenance"; return 1
      fi
      if jq -e 'has("forkDispatchRefusal")' <<< "$original" >/dev/null; then
        merge_outcome_verify_fork_refusal "$retained" "git:$MERGE_OUTCOME_OID" || return 1
      fi
    fi
    if printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -e '.recovery.providerRejection != null' >/dev/null; then
      local provider_rejection original
      retained=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .recovery.outcome)
      original=$(GIT_NO_LAZY_FETCH=1 pr_git show "$retained:outcome.json") || return 1
      provider_rejection=$(printf '%s\n' "$original" | node "${BASH_SOURCE[0]%/*}/merge-prior-ci.mjs" provider-rejection "$retained" "git:$MERGE_OUTCOME_OID") || return 1
      [ "$provider_rejection" = "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -c '.recovery.providerRejection')" ] || {
        merge_outcome_stop "invalid retained provider rejection qualification"; return 1;
      }
    fi
    if printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -e '.recovery.staleHeadRetirement != null' >/dev/null; then
      local stale_head_retirement original replacement_head
      retained=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .recovery.outcome)
      original=$(GIT_NO_LAZY_FETCH=1 pr_git show "$retained:outcome.json") || return 1
      replacement_head=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .recovery.replacementHead) || return 1
      stale_head_retirement=$(printf '%s\n' "$original" | node "${BASH_SOURCE[0]%/*}/merge-prior-ci.mjs" \
        stale-head-retirement "$retained" "$replacement_head" "git:$MERGE_OUTCOME_OID") || return 1
      [ "$stale_head_retirement" = "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -c '.recovery.staleHeadRetirement')" ] || {
        merge_outcome_stop "invalid retained stale-head retirement qualification"; return 1;
      }
    fi
    if printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -e '.recovery.preDispatchRefusal != null' >/dev/null; then
      local qualified_refusal original
      retained=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .recovery.outcome)
      original=$(GIT_NO_LAZY_FETCH=1 pr_git show "$retained:outcome.json") || return 1
      qualified_refusal=$(node "${BASH_SOURCE[0]%/*}/merge-pre-dispatch-refusal.mjs" "git:$MERGE_OUTCOME_OID" "$retained" "$original") || return 1
      [ "$qualified_refusal" = "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -c '.recovery.preDispatchRefusal')" ] || {
        merge_outcome_stop "invalid retained pre-dispatch qualification"; return 1;
      }
    fi
    if printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -e 'has("cancellation")' >/dev/null; then
      retained=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .cancellation.outcome)
      if ! GIT_NO_LAZY_FETCH=1 pr_git merge-base --is-ancestor "$retained" "$MERGE_OUTCOME_OID" ||
        ! { GIT_NO_LAZY_FETCH=1 pr_git show "$retained:outcome.json" || exit 1; printf '\n%s\n' "$MERGE_OUTCOME_RECORD"; } | jq -se '
          select(length == 2) | .[1] as $next | .[0] |
          .phase == "intent" and .route == "auto" and (has("cancellation") | not) and
          .accepted == $next.accepted and
          .repo == $next.repo and .pr == $next.pr and .prId == $next.prId and
          .base == $next.base and .head == $next.head and .main == $next.main and
          .method == $next.method and .attempt == $next.attempt and
          (if $next.cancellation.observedHead != null then .recovery == $next.recovery else true end)
        ' >/dev/null; then
        merge_outcome_stop "invalid or unretained auto cancellation provenance"; return 1
      fi
    fi
    if printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -e 'has("headDrift")' >/dev/null; then
      retained=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .headDrift.outcome)
      if ! GIT_NO_LAZY_FETCH=1 pr_git merge-base --is-ancestor "$retained" "$MERGE_OUTCOME_OID" ||
        ! { GIT_NO_LAZY_FETCH=1 pr_git show "$retained:outcome.json" || exit 1; printf '\n%s\n' "$MERGE_OUTCOME_RECORD"; } | jq -se '
          select(length == 2) | .[1] as $next | .[0] |
          .phase == "intent" and .route == "auto" and .accepted == true and
          (has("cancellation") | not) and (has("headDrift") | not) and
          .repo == $next.repo and .pr == $next.pr and .prId == $next.prId and
          .base == $next.base and .head == $next.head and .main == $next.main and
          .method == $next.method and .attempt == $next.attempt
        ' >/dev/null; then
        merge_outcome_stop "invalid or unretained head-drift receipt provenance"; return 1
      fi
      if ! GIT_NO_LAZY_FETCH=1 pr_git merge-base --is-ancestor \
        "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .head)" "$(merge_outcome_receipt_head)"; then
        merge_outcome_stop "retained merged head does not descend from the retained auto head"; return 1
      fi
    fi
  else
    GIT_NO_LAZY_FETCH=1 pr_git show-ref --verify --quiet "$MERGE_OUTCOME_REF" 2>/dev/null || ref_status=$?
    [ "$ref_status" -eq 1 ] || { merge_outcome_stop "unreadable outcome ref"; return 1; }
  fi
}

merge_outcome_verify_fork_refusal() {
  node "${BASH_SOURCE[0]%/*}/merge-prior-ci.mjs" fork-dispatch-refusal "$@" >/dev/null
}

merge_outcome_verify_fork_refusal_record() {
  node "${BASH_SOURCE[0]%/*}/merge-prior-ci.mjs" fork-refusal-record "$@" >/dev/null
}

merge_outcome_record_fork_refusal() {
  local gate="$1" refused
  refused=$(jq -ce --arg intent "$MERGE_OUTCOME_OID" --arg gate "$gate" '
    select(.phase == "intent" and .accepted == false and .forkSource != null) |
    .forkDispatchRefusal={intent:$intent,gate:$gate}' <<< "$MERGE_OUTCOME_RECORD") || return 1
  merge_outcome_write "$refused" || return 1
  merge_outcome_fork_refusal_guidance
}

merge_outcome_fork_refusal_guidance() {
  local workflow="" reason="${1:-Native fork admin check refused before dispatch.}"
  if jq -e '.workflowAdmission != null or .workflowRecovery != null or .forkRefusalRecovery.workflow != null' <<< "$MERGE_OUTCOME_RECORD" >/dev/null; then
    workflow=" --current-workflow"
  fi
  echo "$reason After investigation, retry only with fresh admission: scripts/pr merge-recover ${MERGE_OUTCOME_REF##*/} $MERGE_OUTCOME_OID --confirmed-operator-recovery --admin-evidence <path> --confirmed-operator-admin$workflow" >&2
  return 1
}

merge_outcome_verify_fork_intent() {
  local record="$1" pr="$2" attempt="$3" proof="$4" version=1 head resources reader=retention-select
  [ -n "$proof" ] || version=2
  [ "$MERGE_OUTCOME_REF" = "refs/openclaw/pr-merge-outcomes/$pr" ] &&
    head=$(jq -er --argjson pr "$pr" --arg attempt "$attempt" --argjson version "$version" --argjson entry "$MERGE_ENTRY_OBSERVATION" '
      select($entry.isCrossRepository == true and .pr == $pr and .head == $entry.headRefOid and
        .version == $version and .phase == "intent" and .accepted == false and .attempt == $attempt and
        (if .version == 2 then .method == "squash" and .route == "immediate" and
           (.previous == null or (.previous == .recovery.outcome and .recovery.providerRejection.kind == "github-base-modified-graphql"))
         else (.route | IN("immediate","auto","queue")) end)) | .head' <<< "$record") || {
      merge_outcome_stop "fork proof does not match the admitted merge intent"; return 1;
    }
  if [ "$version" = 1 ]; then
    merge_outcome_default_fork_proof "$pr" "$head" "$proof" >/dev/null
  else
    resources=$(jq -ce .retention <<< "$record") || return 1
    if jq -e '(.transport // "graphql") == "graphql" and .retention.remote.protection.kind == "fork-writer-no-push"' <<< "$record" >/dev/null; then
      reader=retention-sync
    fi
    merge_retention_verify "$pr" "$resources" "$head" "$reader"
  fi
}

merge_outcome_write() {
  local fork_pr="" fork_attempt="" fork_proof=""
  if [ "$1" = fork-intent ]; then
    fork_pr="$2" fork_attempt="$3" fork_proof="$4"
    shift 4
  fi
  local record="$1" blob tree next parent entries capture expected_oid
  shift
  if [ -n "${MERGE_OUTCOME_RECORD:-}" ] && [ "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .version)" = 2 ]; then
    printf '%s\n%s\n' "$MERGE_OUTCOME_RECORD" "$record" | merge_retention_transition "$MERGE_OUTCOME_OID" >/dev/null || {
      merge_outcome_stop "retention metadata or phase changed"; return 1;
    }
  fi
  if [ "$(printf '%s\n' "$record" | jq -r .version)" = 2 ]; then
    record=$(printf '%s\n' "$record" | jq -c --arg previous "$MERGE_OUTCOME_OID" '.previous = (if $previous == "" then null else $previous end)') || return 1
  fi
  mark_pr_operation_side_effects_started || return 1
  local parents=()
  for parent in $(printf '%s\n' "$record" | jq -r '[.head,.main,.landed,.localHead,.legacyRefusal.head,.legacyRefusal.preparedBase,.priorCiAdmin.priorHead,.priorCiAdmin.testedMerge,.headDrift.mergedHead,.cancellation.observedHead,(if .version == 2 then (.retention.binding.oid,.retention.localRefs[]) else empty end),.workflowRecovery.binding,.workflowRecovery.from,.workflowRecovery.to,.workflowAdmission.binding,.workflowAdmission.from,.workflowAdmission.to,.workflowRetirement.binding,.workflowRetirement.from,.workflowRetirement.to,.forkRefusalRecovery.workflow.binding,.forkRefusalRecovery.workflow.from,.forkRefusalRecovery.workflow.to] | unique | .[] | select(. != null)'); do
    parents+=(-p "$parent")
  done
  [ -z "$MERGE_OUTCOME_OID" ] || parents+=(-p "$MERGE_OUTCOME_OID")
  blob=$(printf '%s\n' "$record" | pr_git hash-object -w --stdin) || return 1
  entries=$(printf '100644 blob %s\toutcome.json\n' "$blob")
  local capture_entries="" legacy_tree
  if printf '%s\n' "$record" | jq -e 'has("legacyRefusal")' >/dev/null; then
    for capture in "$@"; do
      [ -f "$capture" ] && [ ! -L "$capture" ] || { merge_outcome_stop "cannot retain non-regular capture $capture"; return 1; }
      blob=$(pr_git hash-object -w --no-filters -- "$capture") || return 1
      if [ "$blob" != "$(printf '%s\n' "$record" | jq -r --arg name "${capture##*/}" '.legacyRefusal.files[$name]')" ]; then
        merge_outcome_stop "legacy evidence changed before retention"; return 1
      fi
      capture_entries+="$(printf '100644 blob %s\t%s' "$blob" "${capture##*/}")"$'\n'
    done
  else
    local entry metadata mode type name expected allowed_new="" allowed_path="" prior_attempt=""
    local root pr worktree
    local i j found expected_count
    local prior_names=() prior_blobs=() supplied_names=() supplied_blobs=()
    if [ -n "$MERGE_OUTCOME_OID" ]; then
      while IFS= read -r -d '' entry; do
        metadata="${entry%%$'\t'*}"
        name="${entry#*$'\t'}"
        case "$name" in
          merge-output.log | merge-output.*.log) ;;
          *) continue ;;
        esac
        read -r mode type blob <<<"$metadata"
        [ "$mode" = 100644 ] && [ "$type" = blob ] &&
          [ "$(GIT_NO_LAZY_FETCH=1 pr_git cat-file -t "$blob")" = blob ] || {
          merge_outcome_stop "retained merge capture must be a regular root blob"; return 1;
        }
        prior_names+=("$name")
        prior_blobs+=("$blob")
      done < <(GIT_NO_LAZY_FETCH=1 pr_git ls-tree -z "$MERGE_OUTCOME_OID")
    fi
    for capture in "$@"; do
      [ -f "$capture" ] && [ ! -L "$capture" ] || {
        merge_outcome_stop "cannot retain non-regular capture $capture"; return 1;
      }
      name="${capture##*/}"
      case "$name" in
        merge-output.log | merge-output.*.log) ;;
        *) merge_outcome_stop "cannot retain unknown merge capture $name"; return 1 ;;
      esac
      for i in "${!supplied_names[@]}"; do
        [ "${supplied_names[$i]}" != "$name" ] || {
          merge_outcome_stop "duplicate merge capture $name"; return 1;
        }
      done
      supplied_names+=("$name")
      supplied_blobs+=("$(pr_git hash-object -w --no-filters -- "$capture")") || return 1
    done
    if [ -n "$MERGE_OUTCOME_OID" ]; then
      prior_attempt=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .attempt) || return 1
      if printf '%s\n%s\n' "$record" "$MERGE_OUTCOME_RECORD" | jq -se --arg outcome "$MERGE_OUTCOME_OID" '
          select(length == 2) | .[1] as $prior | select($prior | has("forkDispatchRefusal") | not) | .[0] |
          (.recovery != null and
            ((.phase == "intent" and .recovery.outcome == $outcome and
                .recovery.attempt == $prior.attempt) or
             ($prior.recovery != null and $prior.phase == "intent" and
                .attempt == $prior.attempt and .recovery == $prior.recovery and
                (((has("cancellation") | not) and
                  ((.accepted == true and $prior.accepted == false) or .phase != "intent")) or
                 (.phase == "intent" and .accepted == $prior.accepted and
                  .route == "auto" and .route == $prior.route and .method == $prior.method and
                  .cancellation.outcome == $outcome and
                  (.cancellation.state == "requested" or
                   (.cancellation.state == "confirmed" and .accepted == true and
                    ($prior | has("cancellation") | not) and
                    (.cancellation.observedHead | type == "string" and test("^[0-9a-f]{40}$")) and
                    .cancellation.observedHead != .head))))))) or
          (.forkRefusalRecovery != null and .forkRefusalRecovery == $prior.forkRefusalRecovery and
            $prior.phase == "intent" and $prior.accepted == false and .attempt == $prior.attempt and
            (.accepted == true or .phase != "intent")) or
          (.recovery == null and $prior.recovery == null and $prior.phase == "intent" and
            .phase == "intent" and .route == "auto" and
            .cancellation.outcome == $outcome and .attempt == $prior.attempt)
        ' >/dev/null; then
        allowed_new="merge-output.$prior_attempt.log"
        for name in ${prior_names[@]+"${prior_names[@]}"}; do
          [ "$name" != "$allowed_new" ] || allowed_new=""
        done
      fi
    fi
    if [ "$#" -eq 0 ] && [ -n "$allowed_new" ]; then
      root=$(repo_root) || return 1
      pr=$(printf '%s\n' "$record" | jq -er '.pr | select(type == "number" and . > 0 and floor == .) | tostring') || return 1
      [ "$pr" = "${MERGE_OUTCOME_REF##*/}" ] || {
        merge_outcome_stop "merge capture owner does not match the retained outcome"; return 1;
      }
      worktree="$root/.worktrees/pr-$pr"
      [ -d "$worktree/.local" ] && [ ! -L "$worktree" ] && [ ! -L "$worktree/.local" ] || {
        merge_outcome_stop "missing native PR worktree capture owner"; return 1;
      }
      allowed_path="$worktree/.local/$allowed_new"
      [ -f "$allowed_path" ] && [ ! -L "$allowed_path" ] || {
        merge_outcome_stop "missing regular merge capture $allowed_new"; return 1;
      }
      supplied_names=(${prior_names[@]+"${prior_names[@]}"} "$allowed_new")
      supplied_blobs=(${prior_blobs[@]+"${prior_blobs[@]}"} "$(pr_git hash-object -w --no-filters -- "$allowed_path")") || return 1
    elif [ "$#" -eq 0 ]; then
      supplied_names=(${prior_names[@]+"${prior_names[@]}"})
      supplied_blobs=(${prior_blobs[@]+"${prior_blobs[@]}"})
    fi
    expected_count="${#prior_names[@]}"
    [ -z "$allowed_new" ] || expected_count=$((expected_count + 1))
    [ "${#supplied_names[@]}" -eq "$expected_count" ] || {
      merge_outcome_stop "merge capture set changed before retention"; return 1;
    }
    for i in "${!prior_names[@]}"; do
      found=""
      for j in "${!supplied_names[@]}"; do
        if [ "${supplied_names[$j]}" = "${prior_names[$i]}" ]; then
          found="$j"
          break
        fi
      done
      [ -n "$found" ] && [ "${supplied_blobs[$found]}" = "${prior_blobs[$i]}" ] || {
        merge_outcome_stop "merge capture changed before retention: ${prior_names[$i]}"; return 1;
      }
    done
    if [ -n "$allowed_new" ]; then
      found=""
      for j in "${!supplied_names[@]}"; do
        if [ "${supplied_names[$j]}" = "$allowed_new" ]; then
          found="$j"
          break
        fi
      done
      [ -n "$found" ] || { merge_outcome_stop "missing merge capture $allowed_new"; return 1; }
    fi
    for i in "${!supplied_names[@]}"; do
      capture_entries+="$(printf '100644 blob %s\t%s' "${supplied_blobs[$i]}" "${supplied_names[$i]}")"$'\n'
    done
    if printf '%s\n' "$record" | jq -e '(.recovery.providerRejection // .recovery.staleHeadRetirement) != null' >/dev/null; then
      while IFS=$'\t' read -r name expected; do
        found=""
        for i in "${!supplied_names[@]}"; do
          if [ "${supplied_names[$i]}" = "$name" ]; then
            found="$i"
            break
          fi
        done
        [ -n "$found" ] && [ "${supplied_blobs[$found]}" = "$expected" ] || {
          merge_outcome_stop "qualified recovery capture changed before retention: $name"; return 1;
        }
      done < <(printf '%s\n' "$record" | jq -r '(.recovery.providerRejection // .recovery.staleHeadRetirement).files | to_entries[] | [.key,.value] | @tsv')
    fi
  fi
  if printf '%s\n' "$record" | jq -e 'has("legacyRefusal")' >/dev/null; then
    if [ -n "$MERGE_OUTCOME_OID" ]; then
      legacy_tree=$(GIT_NO_LAZY_FETCH=1 pr_git rev-parse "$MERGE_OUTCOME_OID:legacy-refusal") || return 1
    else
      legacy_tree=$(printf '%s' "$capture_entries" | pr_git mktree) || return 1
    fi
    entries+=$'\n'"$(printf '040000 tree %s\tlegacy-refusal' "$legacy_tree")"
  elif [ -n "$capture_entries" ]; then
    entries+=$'\n'"${capture_entries%$'\n'}"
  fi
  if printf '%s\n' "$record" | jq -e '.recovery.preDispatchRefusal != null' >/dev/null; then
    local refusal_tree refusal_entries="" refusal_name refusal_blob expected_blob
    if [ -n "$MERGE_OUTCOME_OID" ] && GIT_NO_LAZY_FETCH=1 pr_git cat-file -e "$MERGE_OUTCOME_OID:pre-dispatch-refusal" 2>/dev/null; then
      refusal_tree=$(GIT_NO_LAZY_FETCH=1 pr_git rev-parse "$MERGE_OUTCOME_OID:pre-dispatch-refusal") || return 1
    else
      [ -n "${MERGE_REFUSAL_DIRECTORY:-}" ] || { merge_outcome_stop "missing qualified refusal evidence"; return 1; }
      while IFS=$'\t' read -r refusal_name expected_blob; do
        capture="$MERGE_REFUSAL_DIRECTORY/$refusal_name"
        [ -f "$capture" ] && [ ! -L "$capture" ] || return 1
        refusal_blob=$(pr_git hash-object -w --no-filters -- "$capture") || return 1
        [ "$refusal_blob" = "$expected_blob" ] || { merge_outcome_stop "refusal evidence changed before retention"; return 1; }
        refusal_entries+="$(printf '100644 blob %s\t%s' "$refusal_blob" "$refusal_name")"$'\n'
      done < <(printf '%s\n' "$record" | jq -r '.recovery.preDispatchRefusal.files | to_entries[] | [.key,.value] | @tsv')
      refusal_tree=$(printf '%s' "$refusal_entries" | pr_git mktree) || return 1
    fi
    entries+=$'\n'"$(printf '040000 tree %s\tpre-dispatch-refusal' "$refusal_tree")"
  fi
  tree=$(printf '%s\n' "$entries" | pr_git mktree) || return 1
  next=$(printf 'Native PR merge outcome\n' | pr_git -c commit.gpgsign=false commit-tree "$tree" "${parents[@]}") || return 1
  if jq -e 'has("forkDispatchRefusal")' <<< "$record" >/dev/null; then
    merge_outcome_verify_fork_refusal_record "$next" .local || return 1
  elif jq -e 'has("forkDispatchRefusal")' <<< "${MERGE_OUTCOME_RECORD:-null}" >/dev/null &&
    jq -e '.phase == "intent"' <<< "$record" >/dev/null; then
    merge_outcome_verify_fork_refusal "$MERGE_OUTCOME_OID" "git:$next" .local || return 1
  fi
  expected_oid="$MERGE_OUTCOME_OID"
  [ -n "$expected_oid" ] || expected_oid=$(pr_operation_lock_zero_oid) || return 1
  if [ "${retained_graphql:-false}" = true ] && [ "$MERGE_OUTCOME_OID" = "$recovery_oid" ]; then
    verify_retained_graphql_recovery "${MERGE_OUTCOME_REF##*/}" || return 1
    if [ -z "$fork_pr" ]; then
      merge_retention_verify "${MERGE_OUTCOME_REF##*/}" "$retention_resources" "$PREP_HEAD_SHA" "$retention_reader" || return 1
    fi
  fi
  if [ -n "$fork_pr" ]; then
    merge_outcome_verify_fork_intent "$record" "$fork_pr" "$fork_attempt" "$fork_proof" || return 1
  fi
  if pr_git symbolic-ref -q "$MERGE_OUTCOME_REF" >/dev/null 2>&1 ||
    ! pr_git update-ref --no-deref "$MERGE_OUTCOME_REF" "$next" "$expected_oid"; then
    merge_outcome_stop "outcome owner changed; preserved successor, no dispatch or completion action"
    return 1
  fi
  MERGE_OUTCOME_OID="$next"
  MERGE_OUTCOME_RECORD="$record"
}

merge_rest() {
  local mode="$1" pr="$2" repo="${MERGE_REPO:-}"
  shift 2
  if [ "$mode" = observe ] && [ "${MERGE_ADMISSION_ACTIVE:-false}" = true ] && [ "${MERGE_USE_CRABBOX_ADMIN_BYPASS:-false}" = false ]; then
    if [ "${MERGE_USE_PRIOR_CI_ADMIN:-false}" = true ]; then
      mode=observe-prior-ci
    else
      mode=observe-admission
    fi
  fi
  # Merge stdin belongs to the dispatch envelope, not repository discovery.
  [ "$mode" != merge ] || [ -n "$repo" ] || return 1
  [ -n "$repo" ] || repo=$(pr_gh_plain repo view --json id,nameWithOwner,url) || return 1
  node "${BASH_SOURCE[0]%/*}/merge-rest.mjs" "$mode" "$repo" "$pr" "$@"
}

merge_outcome_dispatch_squash() (
  set -o pipefail
  local payload
  # Match gh's noninteractive --squash --body-file payload. Omit the headline:
  # GitHub owns the default, including repository settings and the PR suffix.
  payload=$(printf '%s\n%s\n' "$MERGE_OUTCOME_RECORD" "$1" | jq -cse '
    .[1] as $body | .[0] |
    select(.phase == "intent" and .accepted == false and .method == "squash" and
      .route == "immediate" and (.transport // "graphql") == "graphql") |
    {query:"mutation PullRequestMerge($input:MergePullRequestInput!){mergePullRequest(input:$input){clientMutationId}}",
     variables:{input:{pullRequestId:.prId,expectedHeadOid:.head,mergeMethod:"SQUASH",
       commitBody:($body.base64 | @base64d)}}}
  ') || return 1
  printf '%s\n' "$payload" | pr_gh_plain api graphql --hostname "$MERGE_REPO_HOST" --input -
)

merge_outcome_dispatch_async() {
  local result
  result=$(printf '%s\n%s\n' "$3" "$MERGE_OBSERVATION" | jq -cse '
    if length != 2 then error("merge dispatch envelope requires 2 JSON texts")
    else {bodySnapshot:.[0],expectedObservation:.[1]} end
  ' | merge_rest merge "$1" "$2") || return 1
  # Recovery retains this child's capture with the acknowledgement, so finish
  # stdout before recording it; later writes would invalidate retained evidence.
  printf '%s\n' "$result"
  # Retain the server UUID before polling. Process loss must never turn an
  # acknowledged asynchronous request into permission to submit another PUT.
  merge_outcome_write "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -c --argjson result "$result" \
    '.accepted=true | .asyncMerge=$result')" || return 1
}

merge_outcome_dispatch_prior_ci_squash() (
  local payload
  payload=$(printf '%s\n%s\n' "$MERGE_OUTCOME_RECORD" "$1" | jq -cse --arg title "$2" '
    .[1] as $body | .[0] |
    select(.phase == "intent" and .accepted == false and .method == "squash" and
      .route == "admin" and .priorCiAdmin.head == .head) |
    {sha:.head,merge_method:"squash",commit_message:($body.base64 | @base64d),commit_title:$title}
  ') || return 1
  printf '%s\n' "$payload" | pr_gh_plain api --hostname "$MERGE_REPO_HOST" \
    "repos/$MERGE_REPO_NAME/pulls/$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .pr)/merge" \
    --method PUT --input -
)

merge_read() {
  local mode="$1" pr="$2" repo="${3:-${MERGE_REPO_URL:-}}" first="${MERGE_TRANSPORT:-rest}" second response status query checks_err checks_error
  if [ "$mode" = projection ] && [ "${MERGE_PRIOR_CI_REST_OBSERVATION:-false}" = true ]; then
    first=rest
  fi
  if [ "$mode" = observe ] && [ "${MERGE_PRIOR_CI_REST_OBSERVATION:-false}" = true ] &&
    [ "${MERGE_USE_PRIOR_CI_ADMIN:-false}" = true ]; then
    # This complete read reports policy/check facts; prior-CI admission still owns their verdict.
    response=$(merge_rest observe-prior-ci "$pr") || return 1
    if ! printf '%s\n' "$response" | jq -e '. == {restUnavailable:true}' >/dev/null 2>&1; then
      printf '%s\n' "$response" | jq -c '{transport:"rest",payload:.}'
      return
    fi
    if [ "${MERGE_ADMISSION_ACTIVE:-false}" = true ]; then
      merge_outcome_stop "merged PR receipt became unavailable during active prior-CI admission" >&2
      return 1
    fi
    # Only the absent merged-receipt field permits this mode to return unavailable.
    # Postdispatch reconciliation may change readers, never repeat the mutation.
    first=graphql
  fi
  if [ "$first" = rest ]; then second=graphql; else second=rest; fi
  local transport
  for transport in "$first" "$second"; do
    status=0
    if [ "$transport" = rest ]; then
      if [ "${MERGE_RETENTION_SYNC_REQUIRED:-false}" = true ] && [ -z "${MERGE_OUTCOME_OID:-}" ]; then
        merge_outcome_stop "writer-specific fork retention requires synchronous GraphQL $mode evidence; no intent recorded" >&2; return 1
      fi
      response=$(merge_rest "$mode" "$pr") || return 1
      if printf '%s\n' "$response" | jq -e '. == {restUnavailable:true}' >/dev/null 2>&1; then
        continue
      fi
    else
      case "$mode" in
        checks)
          checks_err=$(mktemp) || return 1
          local checks_args=(pr checks "$pr" --required --json name,bucket,state)
          [ -z "$repo" ] || checks_args+=(--repo "$repo")
          response=$(pr_gh_quota_read "${checks_args[@]}" 2>"$checks_err") || status=$?
          checks_error=$(cat "$checks_err")
          rm -f "$checks_err"
          # gh reports an empty required set with exit 1. Normalize only this
          # invocation's exact diagnostic, independently of prior REST output.
          if [ "$status" -eq 1 ]; then
            case "$checks_error" in
              "no required checks reported on the '"*"' branch")
                response='[]'; status=0; checks_error="" ;;
            esac
          fi
          [ -z "$checks_error" ] || printf '%s\n' "$checks_error" >&2
          ;;
        observe|projection)
          query='query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){id databaseId url nameWithOwner ref(qualifiedName:"refs/heads/main"){target{oid}} pullRequest(number:$number){id number url state headRefOid baseRefName isDraft mergeCommit{oid} autoMergeRequest{mergeMethod} isInMergeQueue isMergeQueueEnabled mergeable mergeStateStatus}}}'
          ;;
        preview)
          query='query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){headRefOid author{login __typename} isMergeQueueEnabled viewerMergeBodyText(mergeType:SQUASH) viewerMergeHeadlineText(mergeType:SQUASH)}}}'
          ;;
        *) return 2 ;;
      esac
      if [ "$mode" != checks ]; then
        response=$(pr_gh_quota_read api graphql --hostname "$MERGE_REPO_HOST" -H 'Cache-Control: max-age=0' \
          -f owner="${MERGE_REPO_NAME%/*}" -f name="${MERGE_REPO_NAME#*/}" -F number="$pr" \
          -f "query=$query") || return 1
      fi
      [ "$status" -eq 0 ] || [ "$status" -eq 8 ] || return "$status"
      if pr_gh_quota_exhausted "$response"; then continue; fi
    fi
    printf '%s\n' "$response" | jq -c --arg transport "$transport" '{transport:$transport,payload:.}' || return 1
    return "$status"
  done
  echo "Neither GitHub transport can provide $mode evidence; preserve any retained request for reconciliation." >&2
  return 1
}

merge_wait_for_projection() {
  local pr="$1" deadline="$2" delay="$3" label="${4:-mergeability}" response projection
  while true; do
    if ! pr_merge_pause "$deadline" "$delay"; then
      merge_outcome_stop "$label remained UNKNOWN through the 60s settle limit; stopped before intent/dispatch"
      return 1
    fi
    [ "$delay" -ge 8 ] || delay=$((delay * 2))
    # GraphQL's complete observation is already one request; only REST needs a cheap hint.
    if [ "${MERGE_TRANSPORT:-rest}" != rest ] && [ "${MERGE_PRIOR_CI_REST_OBSERVATION:-false}" != true ]; then
      MERGE_PROJECTION_DELAY="$delay"
      return 0
    fi
    response=$(merge_read projection "$pr") || {
      merge_outcome_stop "mergeability hint is unavailable; stopped before intent/dispatch"
      return 1
    }
    projection=$(printf '%s\n' "$response" | jq -ce '
      select(.payload.errors == null) | .payload.data.repository.pullRequest |
      {mergeable,mergeStateStatus} |
      select((.mergeable | IN("MERGEABLE", "CONFLICTING", "UNKNOWN")) and
        (.mergeStateStatus | type == "string" and length > 0))
    ') || {
      merge_outcome_stop "mergeability hint is invalid; stopped before intent/dispatch"
      return 1
    }
    if printf '%s\n' "$projection" | jq -e '.mergeable == "UNKNOWN" or .mergeStateStatus == "UNKNOWN"' >/dev/null; then
      continue
    fi
    if [ "$(pr_merge_now)" -ge "$deadline" ]; then
      merge_outcome_stop "$label exceeded the 60s settle limit; stopped before intent/dispatch"
      return 1
    fi
    # A hint only wakes the caller's complete snapshot and authority checks.
    MERGE_PROJECTION_DELAY="$delay"
    return 0
  done
}

merge_outcome_normalize() {
  local response="$1"
  printf '%s\n' "$response" | jq -ce --argjson repo "$MERGE_REPO" --argjson pr "$2" '
    .transport as $transport | .payload |
    def oid: type == "string" and test("^[0-9a-f]{40}$");
    select(.errors == null) | . as $response | .data.repository |
    # Initialization binds the retained typed ID to the authoritative pair. Recheck
    # that identity along with the exact name and URL on every remote observation.
    select(.url == $repo.url and .nameWithOwner == $repo.nameWithOwner and
      ($repo.id == .id or $repo.id == .databaseId) and (.ref.target.oid | oid)) |
    {main:.ref.target.oid, pr:(.pullRequest |
      {id,number,url,state,headRefOid,baseRefName,isDraft,mergeCommit,autoMergeRequest,
       isInMergeQueue,isMergeQueueEnabled,mergeable,mergeStateStatus})} +
      {transport:$transport} + (if $transport == "rest" then {restPolicy:$response.restPolicy} else {} end) |
    select(.pr.number == $pr and (.pr.id | type == "string" and length > 0) and
      .pr.url == ($repo.url + "/pull/" + ($pr|tostring)) and
      (.pr.headRefOid | oid) and
      (.pr.baseRefName | type == "string" and length > 0) and
      (.pr.isDraft | type == "boolean") and (.pr.isInMergeQueue | type == "boolean") and
      (.pr.isMergeQueueEnabled | type == "boolean") and
      (.pr.mergeable == "MERGEABLE" or .pr.mergeable == "CONFLICTING" or .pr.mergeable == "UNKNOWN") and
      (.pr.mergeStateStatus | type == "string" and length > 0) and (.pr | has("autoMergeRequest")) and
      (.pr.autoMergeRequest == null or (.pr.autoMergeRequest.mergeMethod | IN("SQUASH","MERGE","REBASE"))) and
      (.pr | has("mergeCommit")) and
      (if .pr.state == "MERGED" then (.pr.mergeCommit.oid | oid) else
        (.pr.state == "OPEN" or .pr.state == "CLOSED") and .pr.mergeCommit == null end))
  '
}

merge_outcome_read_remote() {
  local response observation before main previous proof_started local_only="${2:-false}"
  # Keep timing in the caller's shell without adding it to retained observations.
  MERGE_REMOTE_LOCAL_PROOF_SECONDS=0
  response=$(merge_read observe "$1") || return 1
  MERGE_REMOTE_PROJECTION_AT=$(pr_merge_now)
  observation=$(merge_outcome_normalize "$response" "$1") || return 1
  if [ "${MERGE_USE_PRIOR_CI_ADMIN:-false}" = true ] &&
    [ "$(printf '%s\n' "$observation" | jq -r .transport)" = rest ] &&
    { [ "${MERGE_PRIOR_CI_REST_OBSERVATION:-false}" = true ] ||
      { [ "${MERGE_ADMISSION_ACTIVE:-false}" = true ] && [ "${MERGE_USE_CRABBOX_ADMIN_BYPASS:-false}" = false ]; }; }; then
    before=$(printf '%s\n' "$response" | jq -er '.payload.mainBefore | select(type == "string" and test("^[0-9a-f]{40}$"))') || return 1
    main=$(printf '%s\n' "$observation" | jq -r .main) || return 1
    if [ "${MERGE_ADMISSION_ACTIVE:-false}" = true ] &&
      [ "${MERGE_USE_CRABBOX_ADMIN_BYPASS:-false}" = false ] &&
      [ "$(printf '%s\n' "$observation" | jq -r .pr.state)" = OPEN ]; then
      previous="${MERGE_OBSERVED_MAIN:-$PR_MAIN_SHA}"
      if [ -z "${MERGE_OBSERVED_MAIN:-}" ] && [ -n "${MERGE_OBSERVATION:-}" ]; then
        previous=$(printf '%s\n' "$MERGE_OBSERVATION" | jq -er .main) || return 1
      fi
      # Consume transient read boundaries before emitting normalized/retained facts.
      proof_started=$(pr_merge_now)
      verify_merge_main_advance "$previous" "$before" "$local_only" >&2 || return 1
      [ "$before" = "$main" ] || verify_merge_main_advance "$before" "$main" "$local_only" >&2 || return 1
      MERGE_REMOTE_LOCAL_PROOF_SECONDS=$(( $(pr_merge_now) - proof_started ))
    elif [ "$(printf '%s\n' "$observation" | jq -r .pr.state)" != MERGED ] && [ "$before" != "$main" ]; then
      merge_outcome_stop "main changed while reading evidence outside active prior-CI admission" >&2
      return 1
    fi
  fi
  MERGE_REMOTE_OBSERVATION="$observation"
}

merge_outcome_require_commit() {
  local oid="$1" role="$2"
  # Older Git ignores GIT_NO_LAZY_FETCH; reject it before any object lookup.
  if ! pr_run_bounded pr_git --no-lazy-fetch --version >/dev/null 2>&1; then
    echo "Merge outcome: commit acquisition requires Git with --no-lazy-fetch support (Git 2.45+); check OPENCLAW_PR_GIT." >&2
    return 1
  fi
  # Fetch immutable objects only. Do not replace a pinned observation with the
  # moving origin/main tracking ref or FETCH_HEAD. The URL is the repository the
  # observation names, which origin need not be; blobs stay lazily fetched from origin.
  if ! GIT_NO_LAZY_FETCH=1 pr_git --no-lazy-fetch cat-file -e "$oid^{commit}" 2>/dev/null; then
    fetch_source_with_canonical_promisor "$MERGE_REPO_URL" "$oid" --no-write-fetch-head || { merge_outcome_stop "cannot fetch authoritative $role $oid"; return 1; }
  fi
  GIT_NO_LAZY_FETCH=1 pr_git --no-lazy-fetch cat-file -e "$oid^{commit}"
}

merge_outcome_require_main() {
  merge_outcome_require_commit "$1" main
}

merge_outcome_receipt_head() {
  printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r '.headDrift.mergedHead // .head'
}

merge_outcome_observe() {
  local main proof_started
  merge_outcome_read_remote "$1" || {
    merge_outcome_stop "PR/main metadata: observed=unavailable or invalid; expected=authoritative valid snapshot"; return 1;
  }
  MERGE_OBSERVATION="$MERGE_REMOTE_OBSERVATION"
  MERGE_TRANSPORT=$(printf '%s\n' "$MERGE_OBSERVATION" | jq -r '.transport') || return 1
  main=$(printf '%s\n' "$MERGE_OBSERVATION" | jq -r .main) || return 1
  proof_started=$(pr_merge_now)
  merge_outcome_require_main "$main" || return 1
  MERGE_REMOTE_LOCAL_PROOF_SECONDS=$((MERGE_REMOTE_LOCAL_PROOF_SECONDS + $(pr_merge_now) - proof_started))
  if [ "${MERGE_ADMISSION_ACTIVE:-false}" = true ]; then
    MERGE_OBSERVED_MAIN="$main"
    if [ "${MERGE_USE_PRIOR_CI_ADMIN:-false}" = true ] && [ "$MERGE_TRANSPORT" = rest ]; then
      MERGE_PRIOR_CI_REST_OBSERVATION=true
    fi
  fi
}

verify_merge_main_advance() {
  local previous="$1" main="$2" local_only="${3:-false}"
  [ "$main" != "$previous" ] || [ "$main" != "$PR_MAIN_SHA" ] || return 0
  if [ "${OPENCLAW_PR_STRICT_DRIFT:-}" = 1 ]; then
    merge_outcome_stop "main changed during observation (OPENCLAW_PR_STRICT_DRIFT=1)"; return 1
  fi
  if [ "$local_only" = true ]; then
    # The CLI switch fails closed on Git versions that ignore the environment variable.
    local GIT_NO_LAZY_FETCH=1 revision role git_diagnostic git_exit missing_main="" missing_diagnostic="" query_output query_error
    export GIT_NO_LAZY_FETCH
    for role in previous-main reread-main verified-main; do
      case "$role" in
        previous-main) revision="$previous" ;;
        reread-main) revision="$main" ;;
        verified-main) revision="$PR_MAIN_SHA" ;;
      esac
      if git_diagnostic=$(pr_git --no-lazy-fetch cat-file -e "$revision^{commit}" 2>&1 >/dev/null); then
        continue
      else
        git_exit=$?
      fi
      # Redact complete bounded input before clipping; never print raw reporting failures.
      git_diagnostic=$(
        unset PNPM_CONFIG_MODULES_DIR pnpm_config_modules_dir npm_config_modules_dir
        printf '%s' "$git_diagnostic" | TSX_TSCONFIG_PATH="$script_parent_dir/../tsconfig.json" \
          node --import "$script_parent_dir/tsx.mjs" --input-type=module -e '
        import { pathToFileURL } from "node:url";
        const chunks = [];
        let bytes = 0;
        for await (const chunk of process.stdin) {
          bytes += chunk.length;
          if (bytes <= 8192) chunks.push(chunk);
          else chunks.length = 0;
        }
        let diagnostic = "[Git diagnostic exceeded 8192 bytes]";
        if (bytes <= 8192) {
          const { redactSensitiveText } = await import(pathToFileURL(process.argv[1]).href);
          diagnostic = redactSensitiveText(Buffer.concat(chunks).toString("utf8"), { mode: "tools" })
            .replace(/\s+/g, " ").trim().slice(0, 512) || "[Git produced no diagnostic]";
        }
        process.stdout.write(JSON.stringify(diagnostic));
        ' "$script_parent_dir/../src/logging/redact.ts" 2>/dev/null
      ) || git_diagnostic='"[Git diagnostic unavailable]"'
      if [ "${4:-}" = requalify-prior-ci ] && [ "$role" = reread-main ] && [ "$main" != "$previous" ]; then
        # A failed peeled lookup alone also means corruption or denied access.
        # Only Git's successful raw-object missing response can invalidate this round.
        query_error=$(mktemp .local/merge-main-query.XXXXXX) || return 1
        if query_output=$(printf '%s\n' "$main" | pr_git --no-lazy-fetch cat-file --batch-check='%(objectname) %(objecttype)' 2>"$query_error") &&
          [ ! -s "$query_error" ] && [ "$query_output" = "$main missing" ]; then
          missing_main="$main"
          missing_diagnostic="role=$role oid=$revision git-exit=$git_exit diagnostic=$git_diagnostic"
        fi
        rm -f "$query_error" || return 1
        [ -z "$missing_main" ] || continue
      fi
      merge_outcome_stop "final prior-CI main cannot be verified with local-only Git; role=$role oid=$revision git-exit=$git_exit diagnostic=$git_diagnostic; no fetch after authority verification"
      return 1
    done
    if [ -n "$missing_main" ]; then
      # Both old pins passed before the caller may leave the local-only window.
      MERGE_PRIOR_CI_REMATERIALIZE_MAIN="$missing_main"
      echo "Prior-CI local-only main unavailable: $missing_diagnostic; returning to pre-authority qualification without intent/dispatch" >&2
      return 75
    fi
  else
    merge_outcome_require_main "$previous" || return 1
    merge_outcome_require_main "$main" || return 1
  fi
  if ! pr_git merge-base --is-ancestor "$previous" "$main" ||
    ! pr_git merge-base --is-ancestor "$PR_MAIN_SHA" "$main"; then
    merge_outcome_stop "main must advance from both observed and verified main"; return 1
  fi
  # The fixed CI/security proof remains bound to its verified main ancestor.
  # Prove the new composition without changing the pinned intent/audit anchor.
  verify_merge_candidate_tree "$main" "$PREP_HEAD_SHA"
}

merge_outcome_stable() {
  local reread="$MERGE_OBSERVATION" main previous_main observation_attempt=0 settling=false local_only="${2:-false}"
  local main_floor="${4:-}" supplied="${5:-}" before="${6:-}"
  local settle_start="" settle_deadline="" settle_delay=2 prior_ci_round=false projection_at
  local local_proof_seconds proof_started
  if [ "${3:-}" = requalify-prior-ci ] && [ "${MERGE_USE_PRIOR_CI_ADMIN:-false}" = true ]; then
    prior_ci_round=true
    settling="${MERGE_PRIOR_CI_SETTLING:-false}"
    settle_delay="${MERGE_PRIOR_CI_UNKNOWN_DELAY:-2}"
  fi
  while true; do
    # Consume this round's fresh projection before applying a carried deadline.
    if { [ "$prior_ci_round" = true ] && [ "$observation_attempt" -gt 0 ] && [ -n "${MERGE_PRIOR_CI_UNKNOWN_START:-}" ] &&
      [ "$(pr_merge_now)" -ge "$((MERGE_PRIOR_CI_UNKNOWN_START + 60))" ]; } ||
      { [ "$prior_ci_round" = false ] && [ "$settling" = true ] && [ "$(pr_merge_now)" -ge "$settle_deadline" ]; }; then
      merge_outcome_diagnose "$1" "$reread" "$MERGE_OBSERVATION"
      merge_outcome_stop "mergeability recalculation remained UNKNOWN through the 60s settle limit after $observation_attempt observations; stopped before intent/dispatch"
      return 1
    fi
    observation_attempt=$((observation_attempt + 1))
    if [ -n "$supplied" ]; then
      reread="$supplied"
      projection_at=$(pr_merge_now)
      local_proof_seconds=0
    else
      merge_outcome_read_remote "$1" "$local_only" || {
        merge_outcome_stop "observation reread: observed=unavailable or invalid; expected=authoritative PR/main metadata"; return 1;
      }
      reread="$MERGE_REMOTE_OBSERVATION"
      projection_at="$MERGE_REMOTE_PROJECTION_AT"
      local_proof_seconds="$MERGE_REMOTE_LOCAL_PROOF_SECONDS"
    fi
    if { [ "$prior_ci_round" = true ] && [ -n "${MERGE_PRIOR_CI_UNKNOWN_START:-}" ] &&
      [ "$projection_at" -ge "$((MERGE_PRIOR_CI_UNKNOWN_START + 60))" ]; } ||
      { [ "$prior_ci_round" = false ] && [ "$settling" = true ] && [ "$projection_at" -ge "$settle_deadline" ]; }; then
      merge_outcome_diagnose "$1" "$reread" "$MERGE_OBSERVATION"
      merge_outcome_stop "mergeability recalculation exceeded the 60s settle limit after $observation_attempt observations; stopped before intent/dispatch"
      return 1
    fi
    if [ "$prior_ci_round" = true ]; then
      # A timely known projection closes this episode even if its main needs fetching.
      if printf '%s\n' "$reread" | jq -e '.pr.mergeable == "UNKNOWN" or .pr.mergeStateStatus == "UNKNOWN"' >/dev/null; then
        [ -n "$MERGE_PRIOR_CI_UNKNOWN_START" ] || MERGE_PRIOR_CI_UNKNOWN_START="$projection_at"
        MERGE_PRIOR_CI_SETTLING=true
        settle_start="$MERGE_PRIOR_CI_UNKNOWN_START"
        settle_deadline=$((settle_start + 60))
      else
        MERGE_PRIOR_CI_UNKNOWN_START=""
        MERGE_PRIOR_CI_UNKNOWN_DELAY=2
      fi
    fi
    # Admission advances a separate verified cursor; the intent/audit main stays
    # pinned. Retained outcomes never acquire fresh dispatch authority here.
    if [ "${MERGE_ADMISSION_ACTIVE:-false}" = true ]; then
      if [ "${MERGE_USE_PRIOR_CI_ADMIN:-false}" = true ] &&
        [ "$(printf '%s\n' "$reread" | jq -r .transport)" = rest ]; then
        MERGE_PRIOR_CI_REST_OBSERVATION=true
      fi
      previous_main="${MERGE_OBSERVED_MAIN:-$(printf '%s\n' "$MERGE_OBSERVATION" | jq -r .main)}"
      if printf '%s\n' "$reread" | jq -e --argjson observed "$MERGE_OBSERVATION" \
        --arg previous "$previous_main" --argjson settling "$settling" '
        def facts: del(.main,.pr.mergeable,.pr.mergeStateStatus);
        (if .transport != $observed.transport then
           (facts | del(.transport,.restPolicy)) == ($observed | facts | del(.transport,.restPolicy))
         else facts == ($observed | facts) end) and
        .pr.state == "OPEN" and .pr.isDraft == false and
        ((.pr.mergeable == $observed.pr.mergeable and .pr.mergeStateStatus == $observed.pr.mergeStateStatus) or
         (($settling or .main != $previous) and
          $observed.pr.mergeable == "MERGEABLE" and $observed.pr.mergeStateStatus != "UNKNOWN" and
          (.pr.mergeable | IN("UNKNOWN", "MERGEABLE"))))
      ' >/dev/null; then
        main=$(printf '%s\n' "$reread" | jq -r .main) || return 1
        # A caller-held floor tightens ancestry without consuming the new tip's
        # first projection observation. Later settling reads follow the cursor.
        local proof_main="${main_floor:-$previous_main}" advance_result=0
        proof_started=$(pr_merge_now)
        if [ -n "$before" ] && [ "$before" != "$main" ]; then
          verify_merge_main_advance "$proof_main" "$before" "$local_only" "${3:-}" || advance_result=$?
          [ "$advance_result" -ne 0 ] || proof_main="$before"
        fi
        if [ "$advance_result" -eq 0 ]; then
          verify_merge_main_advance "$proof_main" "$main" "$local_only" "${3:-}" || advance_result=$?
        fi
        local_proof_seconds=$((local_proof_seconds + $(pr_merge_now) - proof_started))
        # UNKNOWN budgets remote settlement; local Git proof still counts toward
        # the separate wall-clock authority deadline.
        if [ "$prior_ci_round" = true ] && [ -n "$MERGE_PRIOR_CI_UNKNOWN_START" ]; then
          MERGE_PRIOR_CI_UNKNOWN_START=$((MERGE_PRIOR_CI_UNKNOWN_START + local_proof_seconds))
          settle_start="$MERGE_PRIOR_CI_UNKNOWN_START"
          settle_deadline=$((settle_start + 60))
        elif [ "$prior_ci_round" = false ] && [ "$settling" = true ]; then
          settle_start=$((settle_start + local_proof_seconds))
          settle_deadline=$((settle_deadline + local_proof_seconds))
        fi
        if [ "$advance_result" -ne 0 ]; then
          if [ "$advance_result" -eq 75 ] && [ -n "${MERGE_PRIOR_CI_REMATERIALIZE_MAIN:-}" ]; then
            MERGE_PRIOR_CI_REMATERIALIZE_PREVIOUS="$proof_main"
            return 75
          fi
          return 1
        fi
        MERGE_PRIOR_CI_REMATERIALIZE_MAIN=""
        main_floor=""
        MERGE_OBSERVED_MAIN="$main"
        if printf '%s\n' "$reread" | jq -e '.pr.mergeable == "UNKNOWN" or .pr.mergeStateStatus == "UNKNOWN"' >/dev/null; then
          if [ "$prior_ci_round" = false ] && [ "$settling" = false ]; then
            # The initial read is not part of the UNKNOWN settlement window.
            settle_start=$((projection_at + local_proof_seconds))
            settle_deadline=$((settle_start + 60))
          fi
          settling=true
          MERGE_PRIOR_CI_RECALCULATED=true
          # The in-process snapshot already ended with live authority. Any wait
          # discards it; the caller must collect a fresh snapshot on the next round.
          [ -z "$supplied" ] || return 76
          [ "$observation_attempt" -ne 1 ] || echo "Waiting for mergeability recalculation (60s limit; 2s, 4s, then 8s backoff)."
          merge_wait_for_projection "$1" "$settle_deadline" "$settle_delay" "mergeability recalculation" || return 1
          settle_delay="$MERGE_PROJECTION_DELAY"
          [ "$prior_ci_round" = false ] || MERGE_PRIOR_CI_UNKNOWN_DELAY="$settle_delay"
          continue
        fi
        verify_merge_route_projection "$1" "$reread" "$route" "${strict_immediate_admission:-false}" || return 1
        if ! printf '%s\n' "$reread" | jq -e --argjson observed "$MERGE_OBSERVATION" '
          .pr.mergeable == $observed.pr.mergeable and .pr.mergeStateStatus == $observed.pr.mergeStateStatus
        ' >/dev/null; then
          MERGE_PRIOR_CI_RECALCULATED=true
        fi
        MERGE_OBSERVATION=$(printf '%s\n' "$reread" | jq -c \
          --arg main "$(printf '%s\n' "$MERGE_OBSERVATION" | jq -r .main)" '.main=$main') || return 1
        MERGE_TRANSPORT=$(printf '%s\n' "$reread" | jq -r .transport) || return 1
        [ "$prior_ci_round" = false ] || MERGE_PRIOR_CI_SETTLING=false
        return 0
      fi
    fi
    break
  done
  # Cancelling auto does not admit a merge. Keep its identity, request and policy
  # facts pinned while GitHub recalculates these read-only merge projections.
  if { [ "${3:-}" = cancel-auto ] || [ "${3:-}" = cancel-auto-observed ]; } &&
    printf '%s\n' "$reread" | jq -e --argjson observed "$MERGE_OBSERVATION" '
    del(.pr.mergeable,.pr.mergeStateStatus) == ($observed | del(.pr.mergeable,.pr.mergeStateStatus))
  ' >/dev/null; then
    MERGE_OBSERVATION="$reread"
    return 0
  fi
  if [ "${3:-}" = cancel-auto-observed ]; then
    merge_outcome_stop "observed-head retirement requires stable transport, policy, and PR/main facts"
    return 1
  fi
  [ "$reread" = "$MERGE_OBSERVATION" ] && return 0
  # Both APIs bind the same PR/main facts. Compare REST policy evidence whenever
  # both reads support it; GraphQL admission relies on GitHub's policy enforcement.
  if printf '%s\n' "$reread" | jq -e --argjson observed "$MERGE_OBSERVATION" '
    .transport != $observed.transport and
    del(.transport,.restPolicy) == ($observed | del(.transport,.restPolicy))
  ' >/dev/null; then
    MERGE_OBSERVATION="$reread"
    MERGE_TRANSPORT=$(printf '%s\n' "$reread" | jq -r '.transport') || return 1
    return 0
  fi
  # Only finish an already-proven MERGED receipt; this never admits a future merge.
  # Keep both snapshots pinned: later forward work cannot restart historical proof.
  if printf '%s\n' "$reread" | jq -e --argjson observed "$MERGE_OBSERVATION" '
    .pr.state == "MERGED" and .pr == $observed.pr
  ' >/dev/null; then
    main=$(printf '%s\n' "$reread" | jq -r .main)
    merge_outcome_require_main "$main" || return 1
    pr_git merge-base --is-ancestor "$(printf '%s\n' "$MERGE_OBSERVATION" | jq -r .main)" "$main" && return 0
  fi
  printf 'Merge stability observation: %s\nMerge stability reread: %s\n' \
    "$MERGE_OBSERVATION" "$reread" >&2
  merge_outcome_diagnose "$1" "$reread" "$MERGE_OBSERVATION"
  merge_outcome_stop "PR or main changed during observation; investigate before selecting reconciliation or explicit recovery"
}

merge_outcome_verify_landed() {
  local pr="$1" head="$2" landed method route parent="" source_base tree
  MERGE_LANDED=""
  MERGE_LANDED_PARENT=""
  MERGE_LANDED_TREE=""
  landed=$(printf '%s\n' "$MERGE_OBSERVATION" | jq -r .pr.mergeCommit.oid)
  pr_git merge-base --is-ancestor "$landed" "$(printf '%s\n' "$MERGE_OBSERVATION" | jq -r .main)" || {
    local observed_main main_local=false landed_local=false
    observed_main=$(printf '%s\n' "$MERGE_OBSERVATION" | jq -r .main) || return 1
    if GIT_NO_LAZY_FETCH=1 pr_git cat-file -e "$observed_main^{commit}" 2>/dev/null; then
      main_local=true
    fi
    if GIT_NO_LAZY_FETCH=1 pr_git cat-file -e "$landed^{commit}" 2>/dev/null; then
      landed_local=true
    fi
    printf 'Merge receipt objects: main=%s main_local=%s landed=%s landed_local=%s\n' \
      "$observed_main" "$main_local" "$landed" "$landed_local" >&2
    merge_outcome_stop "reported landed commit is unavailable or not reachable from authoritative main"; return 1;
  }
  method=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .method)
  route=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .route)
  local merge_inputs=()
  if [ "$method" = rebase ] || [ "$route" = queue ]; then
    # A rebase's final parent can be a rewritten prefix; queue policy can rebase
    # regardless of requested method. Anchor the whole source delta at its fork,
    # not recorded main (which may already contain a cherry-picked prefix).
    source_base=$(pr_git merge-base --all "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .main)" "$head") &&
      [[ "$source_base" =~ ^[0-9a-f]{40}$ ]] || {
      merge_outcome_stop "require one source fork base between retained main/head for $method/$route; base missing, unavailable, or ambiguous"; return 1;
    }
    merge_inputs=(--merge-base="$source_base" "$landed" "$head")
  else
    if [ "$method" = squash ] && [ "$(pr_git cat-file commit "$landed" | awk 'NF == 0 {exit} $1 == "parent" {count++} END {print count+0}')" -ne 1 ]; then
      merge_outcome_stop "landed commit shape does not match the retained squash method (expected one parent)"; return 1
    fi
    parent=$(pr_git rev-parse "$landed^1") || return 1
    if [ "$method" = merge ] && ! pr_git merge-base --is-ancestor "$head" "$landed"; then
      merge_outcome_stop "landed merge does not retain prepared-head ancestry"; return 1
    fi
    merge_inputs=("$parent" "$head")
  fi
  tree=$(pr_git merge-tree --write-tree ${merge_inputs[@]+"${merge_inputs[@]}"}) || {
    merge_outcome_stop "cannot reconstruct $method/$route landed tree at $landed"; return 1;
  }
  [ "$tree" = "$(pr_git rev-parse "$landed^{tree}")" ] || {
    merge_outcome_stop "landed tree does not match the prepared source ($method/$route)"; return 1;
  }
  MERGE_LANDED="$landed"
  MERGE_LANDED_PARENT="$parent"
  MERGE_LANDED_TREE="$tree"
}

merge_outcome_reconcile() {
  local pr="$1" head state landed phase
  local async_uuid async_result async_status_error=false
  async_uuid=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r \
    'select(.phase == "intent" and .asyncMerge.status == "pending") | .asyncMerge.uuid // empty') || return 1
  if [ -n "$async_uuid" ]; then
    head=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .head) || return 1
    if async_result=$(merge_rest merge-result "$pr" "$async_uuid" "$head"); then
      if [ "$async_result" != "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -c .asyncMerge)" ]; then
        merge_outcome_write "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -c --argjson result "$async_result" '.asyncMerge=$result')" || return 1
      fi
    else
      # Results expire after 24 hours. A fresh PR/tree receipt can still prove
      # completion, but a missing result never permits another submission.
      async_status_error=true
    fi
  fi
  merge_outcome_observe "$pr" || return 1
  head=$(merge_outcome_receipt_head)
  if ! printf '%s\n%s\n' "$MERGE_OBSERVATION" "$MERGE_OUTCOME_RECORD" | jq -se --arg head "$head" '
    select(length == 2) | .[1] as $record | .[0] |
    .pr.id == $record.prId and .pr.headRefOid == $head and .pr.baseRefName == $record.base
  ' >/dev/null; then
    if printf '%s\n%s\n' "$MERGE_OBSERVATION" "$MERGE_OUTCOME_RECORD" | jq -se '
      select(length == 2) | .[1] as $record | .[0] |
      $record.route == "auto" and $record.accepted == true and $record.phase == "intent" and
      .pr.state == "MERGED" and .pr.id == $record.prId and .pr.baseRefName == $record.base and
      .pr.headRefOid != $record.head
    ' >/dev/null; then
      echo "If the branch was pushed after the accepted auto request and GitHub merged the pushed head, inspect the PR timeline and main history, then record that receipt: scripts/pr merge-recover $pr $MERGE_OUTCOME_OID --confirmed-operator-recovery --merged-head $(printf '%s\n' "$MERGE_OBSERVATION" | jq -r .pr.headRefOid)" >&2
    fi
    merge_outcome_stop "PR identity/head/base drift from the retained attempt"; return 1
  fi
  if [ "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .version)" = 2 ] &&
    printf '%s\n%s\n' "$MERGE_OUTCOME_RECORD" "$MERGE_OBSERVATION" | jq -es '
      .[0].asyncMerge.status == "enqueued" or .[1].pr.isInMergeQueue or .[1].pr.autoMergeRequest != null' >/dev/null; then
    merge_outcome_stop "retention dispatch entered auto/queue; retained unresolved, no resubmission"; return 1
  fi
  state=$(printf '%s\n' "$MERGE_OBSERVATION" | jq -r .pr.state)
  phase=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .phase)
  if [ "$state" != MERGED ]; then
    merge_outcome_stable "$pr" || return 1
    if [ "$phase" = intent ] && [ "$state" = OPEN ] &&
      printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -e '.asyncMerge != null' >/dev/null; then
      if [ "$async_status_error" = true ]; then
        merge_outcome_stop "async result unavailable or expired; request $async_uuid remains retained; no resubmission"
        return 1
      fi
      case "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .asyncMerge.status)" in
        pending|merged)
          echo "ASYNC MERGE PENDING for PR #$pr; request ${async_uuid:-already-completed}, expected head $head; PR merge not yet verified."
          echo "Run scripts/pr merge-run $pr again to poll and reconcile only; no new merge request."
          return 0 ;;
        failed|enqueued)
          printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r '.asyncMerge | "Async merge result: \(.status): \(.message)"' >&2
          merge_outcome_stop "async direct merge did not complete; inspect the retained result; no resubmission"
          return 1 ;;
      esac
    fi
    if [ "$phase" = intent ] && [ "$state" = OPEN ] &&
      printf '%s\n' "$MERGE_OBSERVATION" | jq -e '.pr.isInMergeQueue or .pr.autoMergeRequest != null' >/dev/null; then
      echo "AUTO/QUEUE PENDING for PR #$pr; not merged. Retained expected head $head; no re-arm, cancellation, or immediate fallback."
      echo "Run scripts/pr merge-run $pr again to reconcile only; inspect GitHub queue/auto status if it does not complete."
      [ "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .accepted)" = true ] && return 0
    fi
    if [ "$state" = OPEN ] && [ "$phase" = intent ] &&
      jq -e '.forkSource != null and .accepted == false' <<< "$MERGE_OUTCOME_RECORD" >/dev/null &&
      jq -e '.pr.isInMergeQueue == false and .pr.autoMergeRequest == null' <<< "$MERGE_OBSERVATION" >/dev/null; then
      if jq -e 'has("forkDispatchRefusal")' <<< "$MERGE_OUTCOME_RECORD" >/dev/null; then
        merge_outcome_fork_refusal_guidance
        return 1
      fi
      local root worktree
      if root=$(repo_root) && worktree="$root/.worktrees/pr-$pr" &&
        [ -d "$worktree" ] && [ ! -L "$worktree" ] && [ ! -L "$root/.worktrees" ] &&
        ( cd "$worktree" && node "$script_parent_dir/pr-lib/merge-prior-ci.mjs" \
          provider-rejection "$MERGE_OUTCOME_OID" .local <<< "$MERGE_OUTCOME_RECORD" ) >/dev/null 2>&1; then
        merge_outcome_fork_refusal_guidance "GitHub rejected the fork admin request: base branch modified (HTTP 405)."
        return 1
      fi
    fi
    merge_outcome_stop "prior dispatch unresolved (state=$state, phase=$phase); OPEN, process death, head changes, and elapsed time do not prove non-execution"
    return 1
  fi
  landed=$(printf '%s\n' "$MERGE_OBSERVATION" | jq -r .pr.mergeCommit.oid)
  if ! printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -e --arg landed "$landed" \
    '.asyncMerge.status != "merged" or .asyncMerge.sha == $landed' >/dev/null; then
    merge_outcome_stop "async merge commit differs from the authoritative PR receipt"; return 1
  fi
  merge_outcome_verify_landed "$pr" "$head" || return 1
  landed="$MERGE_LANDED"
  merge_outcome_stable "$pr" || return 1
  if [ "$phase" = intent ]; then
    merge_outcome_write "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -c --arg landed "$landed" '.phase="merged" | .landed=$landed')" || return 1
  elif [ "$landed" != "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .landed)" ]; then
    merge_outcome_stop "remote merge receipt differs from the retained receipt"; return 1
  fi
  if [ -n "$MERGE_LANDED_PARENT" ] &&
    [ "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .method)" = squash ] &&
    [ "$MERGE_LANDED_TREE" = "$(pr_git rev-parse "$MERGE_LANDED_PARENT^{tree}")" ]; then
    echo "Warning: recorded squash has no net change at its landed parent ($landed). Inspect main/PR history; receipt retained, no resubmission or automatic revert." >&2
  fi
  if printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -e 'has("headDrift")' >/dev/null; then
    echo "MERGED pushed head $head (retained auto head $(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .head)) as $landed; receipt retained at $MERGE_OUTCOME_REF."
  elif jq -e 'has("forkDispatchRefusal")' <<< "$MERGE_OUTCOME_RECORD" >/dev/null; then
    echo "MERGED exact prepared head $head as $landed. This attempt sent no merge request; receipt retained at $MERGE_OUTCOME_REF."
  else
    echo "MERGED exact attempted head $head as $landed; receipt retained at $MERGE_OUTCOME_REF."
  fi
}

# GitHub checks the auto-merge head only at submission; a collaborator push keeps
# it armed. The operator confirms the head GitHub merged after inspecting the timeline.
merge_outcome_accept_head_drift() {
  local pr="$1" expected_oid="$2" merged_head="$3" head actor landed
  if [ "$expected_oid" != "$MERGE_OUTCOME_OID" ] ||
    ! printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -e '
      .phase == "intent" and .route == "auto" and .accepted == true and (has("cancellation") | not)
    ' >/dev/null; then
    merge_outcome_stop "head-drift receipt requires the exact current retained accepted non-queue auto intent without a cancellation record"; return 1
  fi
  head=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .head)
  if [ "$merged_head" = "$head" ]; then
    merge_outcome_stop "selected merged head equals the retained auto head; use scripts/pr merge-run for ordinary reconciliation"; return 1
  fi
  merge_outcome_observe "$pr" || return 1
  if ! printf '%s\n%s\n' "$MERGE_OBSERVATION" "$MERGE_OUTCOME_RECORD" | jq -se --arg merged "$merged_head" '
    select(length == 2) | .[1] as $record | .[0] |
    .pr.id == $record.prId and .pr.baseRefName == $record.base and
    .pr.state == "MERGED" and .pr.headRefOid == $merged
  ' >/dev/null; then
    merge_outcome_stop "head-drift receipt requires the MERGED PR with retained identity/base and the explicitly selected merged head as its authoritative head"; return 1
  fi
  merge_outcome_require_commit "$merged_head" "merged head" || return 1
  if ! pr_git merge-base --is-ancestor "$head" "$merged_head"; then
    merge_outcome_stop "selected merged head does not strictly descend from the retained auto head"; return 1
  fi
  actor=$(pr_gh_writer_login "$MERGE_REPO_HOST") || return 1
  [ -n "$actor" ] || { merge_outcome_stop "cannot identify the operator recovery actor"; return 1; }
  merge_outcome_verify_landed "$pr" "$merged_head" || return 1
  landed="$MERGE_LANDED"
  merge_outcome_stable "$pr" || return 1
  merge_outcome_write "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -c \
    --arg actor "$actor" --arg outcome "$expected_oid" --arg merged "$merged_head" --arg landed "$landed" \
    '.phase="merged" | .landed=$landed | .headDrift={actor:$actor,outcome:$outcome,mergedHead:$merged}')" || return 1
  echo "MERGED pushed head $merged_head (retained auto head $head) as $landed; head-drift receipt retained at $MERGE_OUTCOME_REF."
  merge_outcome_print_cleanup_guidance "$pr"
}

merge_outcome_cancel_auto() {
  local pr="$1" expected_oid="$2" observed_head="${3:-}" actor root capture
  local observation_mode=cancel-auto
  if [ "$expected_oid" != "$MERGE_OUTCOME_OID" ] ||
    ! printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -e '
      .phase == "intent" and .route == "auto"
    ' >/dev/null; then
    merge_outcome_stop "auto cancellation requires the exact retained auto intent"; return 1
  fi
  if [ -n "$observed_head" ]; then
    observation_mode=cancel-auto-observed
    if ! printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -e --arg head "$observed_head" '
      .accepted == true and (has("cancellation") | not) and .head != $head
    ' >/dev/null || ! GIT_NO_LAZY_FETCH=1 pr_git cat-file -e "$observed_head^{commit}" 2>/dev/null; then
      merge_outcome_stop "observed-head retirement requires an accepted uncancelled auto intent and a different locally available commit"; return 1
    fi
  fi
  merge_outcome_observe "$pr" || return 1
  if [ -n "$observed_head" ]; then
    if ! printf '%s\n%s\n' "$MERGE_OBSERVATION" "$MERGE_OUTCOME_RECORD" | jq -se --arg head "$observed_head" '
      select(length == 2) | .[1] as $record | .[0] |
      .pr.id == $record.prId and .pr.headRefOid == $head and .pr.baseRefName == $record.base and
      .pr.state == "OPEN" and .pr.autoMergeRequest == null and
      .pr.isInMergeQueue == false and .pr.isMergeQueueEnabled == false
    ' >/dev/null; then
      merge_outcome_stop "observed-head retirement requires the selected open PR/head/base and an absent non-queue auto request"; return 1
    fi
  elif [ "$(printf '%s\n' "$MERGE_OBSERVATION" | jq -r .pr.state)" = MERGED ]; then
    merge_outcome_resume "$pr"
    return
  elif ! printf '%s\n%s\n' "$MERGE_OBSERVATION" "$MERGE_OUTCOME_RECORD" | jq -se '
    select(length == 2) | .[1] as $record | .[0] |
    .pr.id == $record.prId and .pr.headRefOid == $record.head and .pr.baseRefName == $record.base and
    .pr.state == "OPEN" and .pr.isInMergeQueue == false and .pr.isMergeQueueEnabled == false and
    (.pr.autoMergeRequest == null or
     .pr.autoMergeRequest.mergeMethod == ($record.method | ascii_upcase))
  ' >/dev/null; then
    merge_outcome_stop "auto cancellation requires the original open PR/head/base and matching non-queue request"; return 1
  fi
  if ! printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -e 'has("cancellation")' >/dev/null; then
    actor=$(pr_gh_writer_login "$MERGE_REPO_HOST") || return 1
    [ -n "$actor" ] || return 1
    local captures=()
    root=$(repo_root) || return 1
    for capture in "$root/.worktrees/pr-$pr/.local/merge-output.log" "$root/.worktrees/pr-$pr"/.local/merge-output.*.log; do
      [ -e "$capture" ] || [ -L "$capture" ] || continue
      [ -f "$capture" ] && [ ! -L "$capture" ] || { merge_outcome_stop "cannot retain non-regular capture $capture"; return 1; }
      captures+=("$capture")
    done
    merge_outcome_stable "$pr" false "$observation_mode" || return 1
    if [ -n "$observed_head" ]; then
      # A requested receipt would prevent reconciliation if the changed head merged
      # during observation. Publish only the final retirement, without dispatch.
      merge_outcome_write "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -c \
        --arg actor "$actor" --arg outcome "$expected_oid" --arg head "$observed_head" \
        '.cancellation={actor:$actor,outcome:$outcome,state:"confirmed",observedHead:$head}')" ${captures[@]+"${captures[@]}"} || return 1
      echo "Auto request retirement confirmed at observed head $observed_head for PR #$pr; no merge requested. Retained outcome: $MERGE_OUTCOME_OID"
      echo "Repair, review, and prepare the intended head before explicit merge-recover with this outcome OID."
      return 0
    fi
    # Retain retirement intent without rewriting the original acknowledgment.
    # A lost cancellation reply remains observation-only on retry.
    merge_outcome_write "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -c --arg actor "$actor" --arg outcome "$expected_oid" \
      --argjson workflow "${PR_WORKFLOW_RECOVERY_PROVENANCE:-null}" \
      '.cancellation={actor:$actor,outcome:$outcome,state:"requested"} |
       if $workflow == null then . else .workflowRetirement=$workflow end')" ${captures[@]+"${captures[@]}"} || return 1
    if printf '%s\n' "$MERGE_OBSERVATION" | jq -e '.pr.autoMergeRequest != null' >/dev/null; then
      pr_gh_plain api graphql --hostname "$MERGE_REPO_HOST" \
        -f "id=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .prId)" \
        -f 'query=mutation($id:ID!){disablePullRequestAutoMerge(input:{pullRequestId:$id}){pullRequest{id}}}' ||
        echo "Auto cancellation response uncertain; reconciling without another cancellation request." >&2
      merge_outcome_observe "$pr" || return 1
      if [ "$(printf '%s\n' "$MERGE_OBSERVATION" | jq -r .pr.state)" = MERGED ]; then
        merge_outcome_resume "$pr"
        return
      fi
    fi
  fi
  if ! printf '%s\n%s\n' "$MERGE_OBSERVATION" "$MERGE_OUTCOME_RECORD" | jq -se '
    select(length == 2) | .[1] as $record | .[0] |
    .pr.id == $record.prId and .pr.headRefOid == $record.head and .pr.baseRefName == $record.base and
    .pr.state == "OPEN" and .pr.autoMergeRequest == null and
    .pr.isInMergeQueue == false and .pr.isMergeQueueEnabled == false
  ' >/dev/null; then
    merge_outcome_stop "auto cancellation unresolved; preserve the retained attempt, do not replace the head or repeat cancellation"; return 1
  fi
  merge_outcome_stable "$pr" false cancel-auto || return 1
  if [ "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .cancellation.state)" != confirmed ]; then
    merge_outcome_write "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -c \
      --argjson workflow "${PR_WORKFLOW_RECOVERY_PROVENANCE:-null}" \
      '.cancellation.state="confirmed" |
       if $workflow == null then . else .workflowRetirement=$workflow end')" || return 1
  fi
  echo "Auto request retirement confirmed for PR #$pr; no merge requested. Retained outcome: $MERGE_OUTCOME_OID"
  echo "Repair, review, and prepare the intended head before explicit merge-recover with this outcome OID."
}

merge_outcome_find_comment() {
  local pr="$1" comments marker matches
  MERGE_COMPLETION_COMMENT_URL=""
  marker="<!-- openclaw-merge:$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .attempt) -->"
  comments=$(pr_gh_plain issue-comments "$MERGE_REPO_NAME" "$MERGE_REPO_HOST" "$pr") || return 1
  matches=$(printf '%s\n' "$comments" | jq -ce --arg marker "$marker" \
    '[.[][] | select(.body | contains($marker))] | if length <= 1 then . else error("ambiguous completion marker") end') || return 1
  if [ "$matches" != '[]' ]; then
    MERGE_COMPLETION_COMMENT_URL=$(printf '%s\n' "$matches" | jq -er '.[0].html_url | select(type == "string" and length > 0)') || return 1
  fi
}

merge_outcome_comment_body() {
  local pr="$1" head landed method route label ci_url
  head=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .head) || return 1
  landed=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .landed) || return 1
  if jq -e 'has("forkDispatchRefusal")' <<< "$MERGE_OUTCOME_RECORD" >/dev/null; then
    printf 'Verified that prepared head [%s](%s/pull/%s/commits/%s) landed as commit [%s](%s/commit/%s). This attempt sent no merge request: a local check stopped it before dispatch.' \
      "$head" "$MERGE_REPO_URL" "$pr" "$head" "$landed" "$MERGE_REPO_URL" "$landed"
    return
  fi
  method=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .method) || return 1
  route=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .route) || return 1
  if [ "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .version)" = 2 ]; then
    printf 'Merged; native checkout, local refs, workflow binding and original remote branch retained. Cleanup was not performed.\n\n'
  fi
  case "$route:$method" in
    admin:*)
      if printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -e 'has("priorCiAdmin")' >/dev/null; then
        if [ "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .priorCiAdmin.changeKind)" = pre-existing-failure ]; then
          label="explicitly authorized admin squash with attributed pre-existing CI failures"
        else
          label="explicitly authorized admin squash with prior CI and scoped validation"
        fi
      else
        label="admin squash with trusted Crabbox infrastructure proof"
      fi
      ;;
    queue:*) label="merge queue (requested $method)" ;;
    auto:*) label="squash auto-merge" ;;
    immediate:merge) label="merge commit" ;;
    *) label="$method" ;;
  esac
  printf 'Merged via %s.\n\n- Prepared head SHA: [%s](%s/pull/%s/commits/%s)\n- Landed commit: [%s](%s/commit/%s)' \
    "$label" "$head" "$MERGE_REPO_URL" "$pr" "$head" "$landed" "$MERGE_REPO_URL" "$landed"
  if printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -e 'has("headDrift")' >/dev/null; then
    local merged_head
    merged_head=$(merge_outcome_receipt_head) || return 1
    printf '\n- Merged head after push: [%s](%s/pull/%s/commits/%s). The branch was pushed after the auto-merge request and GitHub merged the pushed head; the operator confirmed this receipt after inspecting the PR timeline. Wrapper review and preparation bind the prepared head; GitHub branch protection admitted the pushed head.' \
      "$merged_head" "$MERGE_REPO_URL" "$pr" "$merged_head"
  fi
  if [ "$route" = admin ] && printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -e 'has("priorCiAdmin")' >/dev/null; then
    ci_url=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -er '
      def positive: type == "number" and . > 0 and floor == .;
      . as $record | .priorCiAdmin | select(
        (.changeKind | IN("pre-existing-failure","conflict-resolution")) and
        (.runId | positive) and (.runAttempt | positive) and
        .ciUrl == ($record.repo.url + "/actions/runs/" + (.runId|tostring) + "/attempts/" + (.runAttempt|tostring))) |
      .ciUrl
    ') || { merge_outcome_stop "incomplete retained prior-CI completion evidence"; return 1; }
    if printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -e '.priorCiAdmin | has("primaryCi")' >/dev/null; then
      local primary_ci_url
      primary_ci_url=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -er '
        def positive: type == "number" and . > 0 and floor == .;
        . as $record | .priorCiAdmin.primaryCi |
        select((.runId | positive) and (.runAttempt | positive)) |
        $record.repo.url + "/actions/runs/" + (.runId|tostring) + "/attempts/" + (.runAttempt|tostring)
      ') || { merge_outcome_stop "incomplete retained primary-CI completion evidence"; return 1; }
      printf '\n- Artifact-build failure with successful primary CI: failed artifact run %s; successful primary run %s.\n- Exact prepared head: `%s`; unchanged failure inputs and optional check attribution retained as operator evidence.' "$ci_url" "$primary_ci_url" "$head"
    elif [ "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .priorCiAdmin.changeKind)" = pre-existing-failure ]; then
      printf '\n- CI with explicitly attributed pre-existing failures: %s\n- Exact prepared head: `%s`; source attribution and independent qualification retained as operator evidence. Cancelled jobs remain unrun coverage. No current-head CI success is claimed.' "$ci_url" "$head"
    else
      printf '\n- Prior successful CI: %s\n- Subsequent conflict changes: reviewed at `%s`; scoped validation retained as operator evidence. No current-head CI success is claimed.' "$ci_url" "$head"
    fi
  fi
}

merge_outcome_post_comment() {
  local pr="$1" body="$2" response comment_status=0
  body+=$'\n\n'"<!-- openclaw-merge:$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .attempt) -->"
  # Persist intent before POST: an interrupted or lost reply is lookup-only on recovery.
  merge_outcome_write "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -c '.phase="commenting"')" || return 1
  # Use the successful receipt observation's transport. Never replay a lost write
  # response through the other API; the retained marker owns reconciliation.
  if [ "${MERGE_TRANSPORT:-rest}" = graphql ]; then
    response=$(pr_gh_plain api graphql --hostname "$MERGE_REPO_HOST" \
      -f subject="$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .prId)" -f "body=$body" \
      -f 'query=mutation($subject:ID!,$body:String!){addComment(input:{subjectId:$subject,body:$body}){commentEdge{node{url}}}}') || comment_status=$?
    MERGE_COMPLETION_COMMENT_URL=$(printf '%s\n' "$response" | jq -er 'select(.errors == null) | .data.addComment.commentEdge.node.url | select(type == "string" and length > 0)') || comment_status=1
  else
    MERGE_COMPLETION_COMMENT_URL=$(pr_gh_plain api --hostname "$MERGE_REPO_HOST" --method POST \
      "repos/$MERGE_REPO_NAME/issues/$pr/comments" --raw-field "body=$body" --jq '.html_url // empty') || comment_status=$?
  fi
  if [ "$comment_status" -ne 0 ] ||
    [ -z "$MERGE_COMPLETION_COMMENT_URL" ]; then
    echo "Merge confirmed; completion comment outcome uncertain. No second POST or cleanup. Run scripts/pr merge-run $pr for read-only reconciliation."
    return 1
  fi
  merge_outcome_write "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -c '.phase="commented"')"
}

merge_outcome_same_repository_ref() {
  local pr="$1" head="$2" current ref
  current=$(read_pr_observation "$pr") || return 1
  ref=$(jq -er --argjson entry "$MERGE_ENTRY_OBSERVATION" --argjson repo "$MERGE_REPO" --argjson pr "$pr" --arg head "$head" '
    def identity: {number,url,baseRepository,baseRefName,headRefName,headRefOid,headRepository,isCrossRepository};
    .baseRepository as $base |
    select(identity == ($entry | identity) and .number == $pr and .url == ($repo.url + "/pull/" + ($pr | tostring)) and
      ($base | {id,nameWithOwner,url} == $repo or {id:.databaseId,nameWithOwner,url} == $repo) and
      ($base.id | type == "string" and length > 0) and .baseRefName == "main" and .isCrossRepository == false and
      (.headRepository | {id,nameWithOwner,url}) == ($base | {id,nameWithOwner,url}) and .headRefOid == $head and
      .headRefName != .baseRefName and (.headRefName | type == "string" and length > 0 and (test("[[:cntrl:]]") | not))) |
    "refs/heads/" + .headRefName' <<< "$current") || return 1
  pr_git check-ref-format "$ref" && printf '%s\n' "$ref"
}

merge_outcome_bind_completion_fork() {
  MERGE_COMPLETION_FORK=$(jq -c --argjson inline "${1:-null}" '
    .admittedFork // ($inline | del(.protection)) // .forkSource // empty' <<< "$MERGE_OUTCOME_RECORD") || return 1
  [ -z "$MERGE_COMPLETION_FORK" ] || jq -e '.isCrossRepository == true' <<< "$MERGE_ENTRY_OBSERVATION" >/dev/null || {
    merge_outcome_stop "cannot verify the original contributor fork; completion remains pending"; return 1;
  }
}

merge_outcome_matches_acquired_head() {
  jq -e --argjson entry "$MERGE_ENTRY_OBSERVATION" --argjson source "${MERGE_COMPLETION_FORK:-null}" '
    .head == $entry.headRefOid and .ref == ("refs/heads/" + $entry.headRefName) and
    .repository.nameWithOwner == $entry.headRepository.nameWithOwner and .repository.url == $entry.headRepository.url and
    ($entry.headRepository.id | type == "string" and length > 0) and
    ($entry.isCrossRepository == ($entry.headRepository.id != $entry.baseRepository.id)) and
    ($entry.isCrossRepository == (.repository.id != $entry.baseRepository.databaseId)) and
    .repositoryNodeId == $entry.headRepository.id and
    ($source == null or (.ownership == "fork" and .repository == $source.repository and .ref == $source.ref and
      (($source | has("repositoryNodeId") | not) or .repositoryNodeId == $source.repositoryNodeId)))
  ' <<< "$1" >/dev/null
}

merge_outcome_verify_completion_fork() {
  local pr="$1" MERGE_COMPLETION_FORK head remote
  merge_outcome_bind_completion_fork "${2:-null}" || return 1
  [ -n "$MERGE_COMPLETION_FORK" ] || return 0
  head=$(merge_outcome_receipt_head) || return 1
  remote=$(merge_rest head-ownership "$pr" "$head") && merge_outcome_matches_acquired_head "$remote" || {
    merge_outcome_stop "cannot verify the original contributor fork; completion remains pending"; return 1;
  }
}

merge_outcome_default_fork_proof() {
  local pr="$1" head="$2" expected="${3:-null}" remote
  remote=$(merge_rest retention "$pr" "$head") &&
    merge_outcome_matches_acquired_head "$remote" &&
    jq -ce --argjson expected "$expected" '
      select((.protection.kind | IN("auto-delete-disabled","classic","ruleset")) and
        ($expected == null or . == $expected))
    ' <<< "$remote" || {
      merge_outcome_stop "cannot verify the original contributor fork and its pinned retention proof; writer-specific proof is only eligible for explicit --retain-resources on immediate squash" >&2
      return 1
    }
}

merge_retention_resources() {
  local pr="$1" head="$2" root path binding refs='{}' branch oid status native_head native_tree native_identity remote
  root=$(repo_root) || return 1
  path="$root/.worktrees/pr-$pr"
  [ -d "$path" ] && [ ! -L "$path" ] &&
    [ "$(worktree_registration_state "$path")" = registered ] || {
      merge_outcome_stop "retention requires the original registered native checkout"; return 1;
    }
  native_identity=$(pr_worktree_state "$path" | jq -er .identity) || return 1
  native_head=$(pr_git -C "$path" rev-parse HEAD) || return 1
  native_tree=$(pr_git -C "$path" rev-parse HEAD^{tree}) || return 1
  binding=$(pr_git rev-parse --verify "refs/openclaw/pr-workflow-bindings/$pr") || return 1
  for branch in "pr-$pr" "pr-$pr-prep" "temp/pr-$pr"; do
    status=0
    oid=""
    pr_git show-ref --quiet --verify "refs/heads/$branch" || status=$?
    [ "$status" -le 1 ] || return "$status"
    [ "$status" -ne 0 ] || oid=$(pr_git rev-parse --verify "refs/heads/$branch") || return 1
    refs=$(printf '%s\n' "$refs" | jq -c --arg branch "$branch" --arg oid "$oid" '.[$branch] = (if $oid == "" then null else $oid end)') || return 1
  done
  remote=$(merge_rest "${3:-retention}" "$pr" "$head") || return 1
  merge_outcome_matches_acquired_head "$remote" || { merge_outcome_stop "retention no longer matches the acquired PR head repository or ref"; return 1; }
  jq -cn --argjson remote "$remote" --argjson refs "$refs" --arg head "$native_head" --arg tree "$native_tree" \
    --arg identity "$native_identity" --arg binding "$binding" --arg ref "refs/openclaw/pr-workflow-bindings/$pr" \
    '{remote:($remote | del(.repositoryNodeId)),localRefs:$refs,nativeHead:$head,nativeTree:$tree,nativeIdentity:$identity,binding:{ref:$ref,oid:$binding}}'
}

merge_retention_verify() {
  local pr="$1" expected="$2" head="$3" actual
  actual=$(merge_retention_resources "$pr" "$head" "${4:-retention}") || return 1
  printf '%s\n%s\n' "$expected" "$actual" | jq -es '.[0] == .[1]' >/dev/null || {
    merge_outcome_stop "retained resources or deletion policy changed; no reset or recreation"; return 1;
  }
}

merge_retention_complete() {
  local pr="$1" phase expected head body mode=retention-select MERGE_COMPLETION_COMMENT_URL
  phase=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .phase) || return 1
  expected=$(jq -ce 'select(.phase | IN("merged","commenting","commented","retained")) | .retention' <<< "$MERGE_OUTCOME_RECORD") || return 1
  if jq -e --argjson entry "$MERGE_ENTRY_OBSERVATION" '
    .remote.protection.kind == "fork-writer-no-push" or
    (.remote.protection.kind == "ruleset" and $entry.isCrossRepository == true)
  ' <<< "$expected" >/dev/null; then
    mode=retained-fork
    expected=$(jq -c 'del(.remote.protection)' <<< "$expected") || return 1
  fi
  head=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .head) || return 1
  merge_retention_verify "$pr" "$expected" "$head" "$mode" || return 1
  if [ "$phase" = retained ]; then
    echo "Merge confirmed; resources retained for PR #$pr. No cleanup or binding retirement."
    return 0
  fi
  merge_outcome_find_comment "$pr" || return 1
  if [ -n "$MERGE_COMPLETION_COMMENT_URL" ]; then
    merge_outcome_write "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -c '.phase="commented"')" || return 1
  elif [ "$phase" = merged ]; then
    body=$(merge_outcome_comment_body "$pr") || return 1
    merge_outcome_post_comment "$pr" "$body" || return 1
  else
    merge_outcome_stop "retention completion comment missing or uncertain; no second POST"; return 1
  fi
  merge_retention_verify "$pr" "$expected" "$head" "$mode" || return 1
  merge_outcome_write "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -c '.phase="retained"')" || return 1
  echo "Merge confirmed; resources retained for PR #$pr. Cleanup was not performed."
}

merge_outcome_require_cleanup_absent() {
  local pr="$1" root worktrees branch head ref remote ref_status=0
  root=$(repo_root) || return 1
  worktrees=$(pr_git worktree list --porcelain) || return 1
  if [ -e "$root/.worktrees/pr-$pr" ] || [ -L "$root/.worktrees/pr-$pr" ] ||
    printf '%s\n' "$worktrees" | grep -Fxq "worktree $root/.worktrees/pr-$pr"; then
    echo "Completion requires the native worktree to be absent; inspect its ownership before cleanup." >&2
    return 1
  fi
  for branch in "temp/pr-$pr" "pr-$pr" "pr-$pr-prep"; do
    ref_status=0
    pr_git show-ref --verify --quiet "refs/heads/$branch" || ref_status=$?
    [ "$ref_status" -eq 1 ] || { echo "Completion requires local branch $branch to be absent; no deletion attempted." >&2; return 1; }
  done
  head=$(merge_outcome_receipt_head) || return 1
  if jq -e '.isCrossRepository == true' <<< "$MERGE_ENTRY_OBSERVATION" >/dev/null; then
    remote=$(merge_rest head-ownership "$pr" "$head") &&
      jq -e '.ownership == "fork"' <<< "$remote" >/dev/null && merge_outcome_matches_acquired_head "$remote" || {
        merge_outcome_stop "cannot verify the original contributor fork; completion remains pending"; return 1;
      }
    return 0
  fi
  ref=$(merge_outcome_same_repository_ref "$pr" "$head") || { merge_outcome_stop "cannot verify exact PR head ownership; never delete a fork branch"; return 1; }
  ref_status=0
  pr_remote_branch_sha "$MERGE_REPO_URL.git" "${ref#refs/heads/}" >/dev/null || ref_status=$?
  [ "$ref_status" -eq 2 ] || { echo "Completion requires authoritative remote branch absence; no deletion attempted." >&2; return 1; }
}

retire_pr_workflow_binding() {
  [ -n "${PR_WORKFLOW_BINDING_OID:-}" ] || return 0
  [ "$PR_WORKFLOW_PR" = "$1" ] || return 1
  pr_batch_wrapper_git workflow-retire "$canonical_repo_root" "$1" "$PR_WORKFLOW_BINDING_OID" "${PR_WORKFLOW_TRUST_ANCHOR:-refs/remotes/origin/main}" || return 1
  PR_WORKFLOW_BINDING_OID=""
}

merge_complete() {
  local pr="$1" expected_oid="$2" phase body="" audit
  local MERGE_OUTCOME_REF MERGE_OUTCOME_OID MERGE_OUTCOME_RECORD MERGE_REPO
  local MERGE_REPO_URL MERGE_REPO_HOST MERGE_REPO_NAME MERGE_OBSERVATION MERGE_ENTRY_OBSERVATION
  local MERGE_COMPLETION_COMMENT_URL MERGE_COMPLETION_FORK=""
  merge_outcome_init "$pr" || return 1
  if [ "$MERGE_OUTCOME_OID" != "$expected_oid" ] ||
    ! printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -e '.phase != "intent"' >/dev/null; then
    merge_outcome_stop "completion requires the exact verified merge receipt; reconcile pending intent first"
    return 1
  fi
  merge_outcome_reconcile "$pr" || return 1
  if [ "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .version)" = 2 ]; then
    merge_retention_complete "$pr"
    return
  fi
  phase=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .phase) || return 1
  if [ "$phase" = complete ]; then
    [ -z "${PR_WORKFLOW_BINDING_OID:-}" ] || merge_outcome_verify_completion_fork "$pr" || return 1
    retire_pr_workflow_binding "$pr" || return 1
    echo "merge-complete already complete for PR #$pr; no side effects."
    return 0
  fi
  if [ "$phase" = merged ] && [ "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .route)" = admin ]; then
    if ! printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -e 'has("priorCiAdmin")' >/dev/null; then
      echo "Delayed admin completion requires retained prior-CI evidence; preserve the original audit and receipt for owner review." >&2
      return 1
    fi
    audit=$(read_admin_landing_parent_audit \
      "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .landed)" \
      "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .main)") || return 1
    body=$(merge_outcome_comment_body "$pr") || return 1
    printf -v body '%s\n- Reconstructed after merge landing-parent audit: %s (main recorded for this attempt `%s`, actual parent `%s`). No original at-landing audit is claimed.' \
      "$body" "$(printf '%s\n' "$audit" | jq -r .status)" \
      "$(printf '%s\n' "$audit" | jq -r .expectedParentSha)" \
      "$(printf '%s\n' "$audit" | jq -r .actualParentSha)"
    # Prove the historical audit before asking the owner to remove source/evidence.
    echo "Reconstructed after merge landing-parent audit: $(printf '%s\n' "$audit" | jq -c .)"
  fi
  # Delayed completion only observes cleanup; it never deletes recreated resources.
  merge_outcome_bind_completion_fork || return 1
  merge_outcome_require_cleanup_absent "$pr" || return 1
  merge_outcome_find_comment "$pr" || return 1
  if [ -n "$MERGE_COMPLETION_COMMENT_URL" ]; then
    merge_outcome_write "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -c '.phase="commented"')" || return 1
  elif [ "$phase" = merged ]; then
    [ -n "$body" ] || body=$(merge_outcome_comment_body "$pr") || return 1
    merge_outcome_post_comment "$pr" "$body" || return 1
  else
    echo "Completion comment is missing or uncertain; no second POST. Inspect the recorded attempt marker." >&2
    return 1
  fi
  merge_outcome_require_cleanup_absent "$pr" || return 1
  merge_outcome_stable "$pr" || return 1
  merge_outcome_write "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -c '.phase="complete"')" || return 1
  retire_pr_workflow_binding "$pr" || return 1
  echo "merge-complete complete for PR #$pr"
  echo "completion comment: $MERGE_COMPLETION_COMMENT_URL"
}

merge_outcome_print_cleanup_guidance() {
  local pr="$1"
  echo "Never delete a contributor fork branch: delayed completion checks remote absence only for a verified same-repository head."
  echo "After checking ownership and releasing the checkout's session cwd, run from the persistent checkout with a qualified wrapper."
  echo "Replace the placeholder path with its absolute path. See contributing/reference/scripts/merge-recovery.md#delayed-completion."
  printf '/path/to/qualified-checkout/scripts/pr gc --pr %s &&\n' "$pr"
  printf '%s\n' "  pr_cleanup_outcome=\$(git rev-parse --verify refs/openclaw/pr-merge-outcomes/$pr) &&"
  printf '%s\n' "  /path/to/qualified-checkout/scripts/pr merge-complete $pr \"\$pr_cleanup_outcome\" --confirmed-operator-completion"
}

merge_outcome_resume() {
  local pr="$1" phase MERGE_COMPLETION_COMMENT_URL
  merge_outcome_reconcile "$pr" || return 1
  phase=$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .phase)
  [ "$phase" != intent ] || return 0
  if [ "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -r .version)" = 2 ]; then
    merge_retention_complete "$pr"
    return
  fi
  if [ "$phase" = commenting ]; then
    merge_outcome_verify_completion_fork "$pr" || return 1
    # Absence never permits a second POST: the first response may have been lost.
    if merge_outcome_find_comment "$pr" && [ -n "$MERGE_COMPLETION_COMMENT_URL" ]; then
      echo "Completion comment observed: $MERGE_COMPLETION_COMMENT_URL"
      merge_outcome_write "$(printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -c '.phase="commented"')" || return 1
    fi
  fi
  if [ "$phase" = complete ]; then
    [ -z "${PR_WORKFLOW_BINDING_OID:-}" ] || merge_outcome_verify_completion_fork "$pr" || return 1
    echo "merge-run already complete for PR #$pr; no side effects."
    retire_pr_workflow_binding "$pr" || return 1
  else
    echo "Merge confirmed; completion pending. Recovery does not repeat comment POST or cleanup. Inspect the completion marker in PR comments and any remaining .worktrees/pr-$pr/local branches; verify their ownership before manual cleanup."
    if [ "$phase" != commenting ] || [ -n "$MERGE_COMPLETION_COMMENT_URL" ]; then
      merge_outcome_print_cleanup_guidance "$pr"
    fi
  fi
}
