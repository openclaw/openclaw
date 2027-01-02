# shellcheck source=scripts/pr-lib/github.sh
source "$(cd "${BASH_SOURCE[0]%/*}" && pwd -P)/github.sh" || return 1

# shellcheck source=scripts/pr-lib/host-tools.sh
source "${BASH_SOURCE[0]%/*}/host-tools.sh" || return 1

# Shell-local operation state, never inherited freshness from the environment.
unset PR_MAIN_SHA
PR_MAIN_SHA=""
unset PR_GH_WRITER_LOGIN PR_GH_WRITER_CONTEXT PR_OBSERVATION PR_HEAD_OBSERVATION
unset PR_REPOSITORY_URL PR_REPOSITORY_SELECTOR PR_REPOSITORY_HOST

repo_root() {
  # The entrypoint freezes this identity before a linked wrapper can delete
  # its source directory. Post-removal checks must use the same owner.
  # Bash 5.1/5.2 reuse the pre-trap status for bare return inside EXIT traps.
  # Preserve the actual lookup/output status so lock teardown can finish.
  if [ -n "${canonical_repo_root:-}" ]; then
    printf '%s\n' "$canonical_repo_root"
    return "$?"
  fi
  # Resolve canonical repository root from git common-dir so wrappers work
  # the same from main checkout or any linked worktree.
  local base_dir
  local common_git_dir
  base_dir="${script_parent_dir:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"

  if common_git_dir=$(pr_git -C "$base_dir" rev-parse --path-format=absolute --git-common-dir 2>/dev/null); then
    (cd "$(dirname "$common_git_dir")" && pwd)
    return "$?"
  fi

  # Fallback for environments where git common-dir is unavailable.
  (cd "$base_dir/.." && pwd)
}

show_pr_workspace() {
  local root state
  root=$(repo_root) || return 1
  state=$(pr_worktree_state "$root/.worktrees/pr-$1" "" entry) || return 1
  node - "$root" "$state" <<'EOF_WORKSPACE'
const path = require("node:path");
const [canonicalRoot, stateJson] = process.argv.slice(2);
const state = JSON.parse(stateJson);
const artifactDirectory = path.join(state.path, ".local");
process.stdout.write(JSON.stringify({
  canonicalRoot,
  commonGitDir: state.common,
  worktree: state.path,
  artifactDirectory,
  reviewJson: path.join(artifactDirectory, "review.json"),
}) + "\n");
EOF_WORKSPACE
}

ensure_gh_api_auth() {
  local context login
  # Keep credential selection in non-exported process memory; never record it in artifacts.
  printf -v context '%s\037' "${OPENCLAW_GH_BIN:-}" "${GH_HOST:-}" "${GH_CONFIG_DIR:-}" \
    "${GH_TOKEN:-}" "${GITHUB_TOKEN:-}" "${GH_ENTERPRISE_TOKEN:-}" "${GITHUB_ENTERPRISE_TOKEN:-}"
  if [ -n "${PR_GH_WRITER_LOGIN:-}" ] && [ "${PR_GH_WRITER_CONTEXT:-}" = "$context" ]; then
    return 0
  fi
  PR_GH_WRITER_LOGIN=""
  login=$(pr_gh_writer_login) || return 1
  PR_GH_WRITER_CONTEXT="$context"
  PR_GH_WRITER_LOGIN="$login"
}

ensure_full_pr_worktree_checkout() {
  local sparse_checkout
  # An unset key (exit 1) is normal; other Git failures must not skip materialization.
  sparse_checkout=$(pr_git config --bool core.sparseCheckout 2>/dev/null) || [ "$?" -eq 1 ] || return 1
  if [ "$sparse_checkout" = "true" ]; then
    # Prepare gates build the whole repository. Inherited sparse settings can
    # omit tracked transitive inputs and turn healthy PRs into false failures.
    pr_git sparse-checkout disable
  fi
}

refuse_review_transition() {
  local pr="$1"
  local reason="$2"
  echo "Refusing scripts/pr transition for PR #$pr: $reason" >&2
  pr_git status --short >&2
  return 1
}

# Foreground pipelines join Git readers and propagate failures through pipefail;
# process substitutions can outlive a successful guard and discard reader failures.
require_no_foreign_untracked() {
  local pr="$1"
  local file
  pr_git ls-files --others --exclude-standard -z |
    while IFS= read -r -d '' file; do
      case "$file" in .local|.local/*) continue ;; esac
      refuse_review_transition "$pr" "untracked files are not owned by scripts/pr."
      return 1
    done
}

require_no_ignored_transition_paths() {
  local pr="$1"
  local source="$2"
  local target="$3"
  local file
  # Keep ls-files' literal subtree matching: check-ignore on a directory misses
  # ignored descendants that restore would delete. Bound argv; skip empty diffs.
  pr_git diff --name-only --no-renames -z "$source" "$target" |
    while IFS= read -r -d '' file; do
      case "$file" in
        .local|.local/*)
          refuse_review_transition "$pr" "the journaled transition touches the reserved .local artifact namespace."
          return 1
          ;;
      esac
      printf ':(literal)%s\0' "$file"
      # A file or symlink ancestor would also be replaced; ordinary directories
      # may contain unrelated ignored data and must not widen the query.
      while [[ "$file" == */* ]]; do
        file=${file%/*}
        if [ -L "$file" ] || { [ -e "$file" ] && [ ! -d "$file" ]; }; then
          printf ':(literal)%s\0' "$file"
        fi
      done
    done |
    xargs -0 -r -s 32768 "${OPENCLAW_PR_GIT:-${GIT_EXEC:-git}}" ls-files --others --ignored --exclude-standard -z -- |
    while IFS= read -r -d '' file; do
      refuse_review_transition "$pr" "ignored file '$file' would be overwritten by the journaled transition."
      return 1
    done
}

validate_review_transition_state() {
  local pr="$1"
  local source="$2"
  local target="$3"
  local current
  current=$(pr_git rev-parse HEAD)
  if { [ "$current" != "$source" ] && [ "$current" != "$target" ]; } ||
    [ -n "$(pr_git ls-files -u)" ]
  then
    refuse_review_transition "$pr" "the journaled transition state is ambiguous."
    return 1
  fi
  require_no_ignored_transition_paths "$pr" "$source" "$target" || return 1

  node "$(dirname "${BASH_SOURCE[0]}")/review-transition-state.mjs" "$source" "$target" || {
    refuse_review_transition "$pr" "the index or working tree contains unowned transition state."
    return 1
  }
}

write_review_transition_journal() {
  local pr="$1"
  local source="$2"
  local target="$3"
  local mode="$4"
  local branch="$5"
  local binding="${6:-}"
  mkdir -p .local
  local journal=.local/review-transition.json
  local pending
  pending=$(mktemp "$journal.XXXXXX") || return 1
  if jq -cn --argjson pr "$pr" --arg source "$source" --arg target "$target" \
    --arg mode "$mode" --arg branch "$branch" --arg binding "$binding" \
    '{version:1,pr:$pr,source:$source,target:$target,mode:$mode,branch:(if $mode == "branch" or $mode == "prep" then $branch else null end)} +
      (if $mode == "prep" then {binding:$binding} else {} end)' \
    >"$pending" && mv "$pending" "$journal"
  then
    return 0
  fi
  rm -f "$pending"
  return 1
}

validate_prep_baseline_transition() {
  local command="$1" pr="$2" source="$3" target="$4" branch="$5"
  local root observation archive helper
  helper="$(dirname "${BASH_SOURCE[0]}")/baseline-refresh.mjs"
  root=$(repo_root) || return 1
  # Replay once before observing live authority. The private facts stay in this
  # recovery invocation; retry must reconstruct them from the admitted journal.
  PREP_TRANSITION_FACTS=$(node "$helper" validate-transition \
    "$pr" "$source" "$target" "$branch" "$root" "$PR_OPERATION_LOCK_REF" "$PR_OPERATION_LOCK_OWNER_OID" "${PR_MAIN_SHA:-}") || return 1
  validate_review_transition_state "$pr" "$source" "$target" || return 1
  observation=$(cat .local/pr-meta.json) || return 1
  archive=$(printf '%s' "$PREP_TRANSITION_FACTS" | jq -er '.binding | @base64d | fromjson | .archive') || return 1
  revalidate_baseline_publication "$pr" "$observation" "$source" "$archive" || return 1
  if printf '%s' "$PREP_TRANSITION_FACTS" | jq -e '.binding | @base64d | fromjson | .version == 2 and .purpose == "proof"' >/dev/null; then
    require_proof_publication_custody "$pr" proof || return 1
  fi
  if [ "$command" = install-transition ]; then
    PREP_TRANSITION_FACTS=$(printf '%s' "$PREP_TRANSITION_FACTS" | node "$helper" install-transition \
      "$pr" "$source" "$target" "$branch" "$root" "$PR_OPERATION_LOCK_REF" "$PR_OPERATION_LOCK_OWNER_OID") || return 1
  else
    check_prep_baseline_transition check-transition "$pr" "$source" "$target" "$branch" || return 1
  fi
}

check_prep_baseline_transition() {
  local command="$1" pr="$2" source="$3" target="$4" branch="$5" root
  root=$(repo_root) || return 1
  printf '%s' "$PREP_TRANSITION_FACTS" | node "$(dirname "${BASH_SOURCE[0]}")/baseline-refresh.mjs" \
    "$command" "$pr" "$source" "$target" "$branch" "$root" "$PR_OPERATION_LOCK_REF" "$PR_OPERATION_LOCK_OWNER_OID"
}

prefetch_review_transition_objects() {
  # Path-based restore fetches cold blobs individually. Refetch skips Git's
  # local-history negotiation; bounded batches keep each fetch small. Retain
  # one restore because directory/file replacements can span path batches.
  GIT_NO_LAZY_FETCH=1 pr_git rev-list --objects --missing=print --no-object-names \
    --quiet --max-count=1 "$1" |
    {
      local oid
      local batch=()
      while IFS= read -r oid; do
        case "$oid" in \?*) batch+=("${oid#?}") ;; *) continue ;; esac
        if [ "${#batch[@]}" -eq 1024 ]; then
          printf '%s\n' "${batch[@]}" |
            fetch_canonical_ref "${batch[0]}" --stdin --refetch --no-write-fetch-head || return 1
          batch=()
        fi
      done
      if [ "${#batch[@]}" -gt 0 ]; then
        printf '%s\n' "${batch[@]}" |
          fetch_canonical_ref "${batch[0]}" --stdin --refetch --no-write-fetch-head || return 1
      fi
    }
}

recover_review_transition() {
  local pr="$1"
  local journal=.local/review-transition.json
  [ -e "$journal" ] || return 0

  # A correction continuation retires metadata only. It must not enter the
  # baseline transition's source/index restoration or branch movement path.
  if [ "$(jq -r .mode "$journal")" = correction ]; then
    recover_correction_continuation "$pr"
    return $?
  fi

  local fields source target mode branch PREP_TRANSITION_FACTS
  fields=$(jq -er --argjson pr "$pr" '
    select(type == "object" and
      (if .mode == "prep" then (keys | sort) == ["binding","branch","mode","pr","source","target","version"] and (.binding | type == "string")
       else (keys | sort) == ["branch","mode","pr","source","target","version"] end))
    | select(.version == 1 and .pr == $pr)
    | select((.source | type == "string" and test("^[0-9a-f]{40}$")) and (.target | type == "string" and test("^[0-9a-f]{40}$")))
    | select((.mode == "detached" and .branch == null) or ((.mode == "branch" or .mode == "prep") and (.branch | type == "string")))
    | [.source,.target,.mode,(.branch // "")] | @tsv
  ' "$journal" 2>/dev/null) || {
    refuse_review_transition "$pr" "the transition journal is invalid."
    return 1
  }
  IFS=$'\t' read -r source target mode branch <<<"$fields"
  if ! GIT_NO_LAZY_FETCH=1 pr_git cat-file -e "$source^{commit}" 2>/dev/null ||
    ! GIT_NO_LAZY_FETCH=1 pr_git cat-file -e "$target^{commit}" 2>/dev/null ||
    { [ "$mode" = "branch" ] && [ "$branch" != "temp/pr-$pr" ]; } ||
    { [ "$mode" = "prep" ] && [ "$branch" != "pr-$pr-prep" ]; }
  then
    refuse_review_transition "$pr" "the transition journal names an invalid endpoint or branch."
    return 1
  fi

  # Network preparation precedes the existing admission immediately before writes.
  prefetch_review_transition_objects "$target" || return 1
  validate_review_transition_state "$pr" "$source" "$target" || return 1
  if [ "$mode" = prep ]; then
    validate_prep_baseline_transition install-transition "$pr" "$source" "$target" "$branch" || return 1
  fi
  # Restore can write files before committing its index. Rebuild the validated
  # source index so replay also owns source-only files left after index deletion.
  if [ "$mode" = prep ]; then
    check_prep_baseline_transition check-transition "$pr" "$source" "$target" "$branch" || return 1
  fi
  pr_git read-tree "$source" || return 1
  if [ "$mode" = prep ]; then
    check_prep_baseline_transition restore-transition "$pr" "$source" "$target" "$branch" || return 1
  fi
  if ! pr_git diff --quiet "$source" "$target"; then
    pr_git diff --name-only --no-renames -z "$source" "$target" |
      pr_runtime_phase git-restore pr_git --literal-pathspecs restore --source="$target" --staged --worktree \
        --pathspec-from-file=- --pathspec-file-nul || return 1
  fi
  if [ "$(pr_git write-tree)" != "$(pr_git rev-parse "$target^{tree}")" ] || ! pr_git diff --quiet; then
    refuse_review_transition "$pr" "the tracked tree did not reach the journaled target."
    return 1
  fi
  if [ "$mode" = prep ]; then
    validate_prep_baseline_transition finalize-transition "$pr" "$source" "$target" "$branch" || return 1
    if [ "$(pr_git rev-parse "refs/heads/$branch")" = "$source" ]; then
      pr_git update-ref --no-deref "refs/heads/$branch" "$target" "$source" || return 1
    fi
  elif [ "$mode" = "branch" ]; then
    GIT_NO_LAZY_FETCH=1 pr_runtime_phase git-checkout pr_git checkout -B "$branch" "$target" || return 1
  else
    GIT_NO_LAZY_FETCH=1 pr_runtime_phase git-checkout pr_git checkout --detach "$target" || return 1
  fi

  local actual_branch
  actual_branch=$(pr_git branch --show-current)
  if [ "$(pr_git rev-parse HEAD)" != "$target" ] || ! pr_git diff --quiet || ! pr_git diff --cached --quiet ||
    { [ "$mode" = "branch" ] && [ "$actual_branch" != "$branch" ]; } ||
    { [ "$mode" = "prep" ] && [ "$actual_branch" != "$branch" ]; } ||
    { [ "$mode" = "detached" ] && [ -n "$actual_branch" ]; } ||
    ! require_no_foreign_untracked "$pr"
  then
    refuse_review_transition "$pr" "the journaled transition did not complete cleanly."
    return 1
  fi
  rm -f "$journal"
}

review_transition_recover() {
  local pr="$1" plan="$2" seal="$3"
  # Containment-only entry must not replay the transition we are repairing.
  enter_worktree "$pr" false true || return 1
  mark_pr_operation_side_effects_started || return 1
  node "$(dirname "${BASH_SOURCE[0]}")/review-transition-recovery.mjs" \
    "$pr" "$plan" "$seal" "$(repo_root)" "$PR_OPERATION_LOCK_REF" "$PR_OPERATION_LOCK_OWNER_OID" \
    "$PR_WORKFLOW_SOURCE_REVISION" "$PR_WORKFLOW_BINDING_OID"
}

recover_missing_worktree() {
  local mode="$1" pr="$2" plan="$3" seal="$4" root state
  # Containment-only entry must not replay a transition, fetch, or replace refs.
  enter_worktree "$pr" false true || return 1
  root=$(repo_root) || return 1
  state=$(pr_worktree_state "$PWD" "" entry) || return 1
  merge_outcome_load_local "$pr" || return 1
  # Native cleanup runs after the completion comment, before phase complete.
  [ -n "$MERGE_OUTCOME_OID" ] && printf '%s\n' "$MERGE_OUTCOME_RECORD" |
    jq -e '.version == 1 and (.phase == "merged" or .phase == "commented" or .phase == "complete") and .accepted == true' >/dev/null || {
      echo "Worktree recovery requires a validated accepted merge outcome." >&2
      return 1
    }
  mark_pr_operation_side_effects_started || return 1
  # Do not retain a shell cwd in the damaged checkout during holder admission.
  cd "$root" || return 1
  node "$(dirname "${BASH_SOURCE[0]}")/worktree-recovery.mjs" \
    "$mode" "$pr" "$plan" "$seal" "$root" "$PR_OPERATION_LOCK_REF" \
    "$PR_OPERATION_LOCK_OWNER_OID" "$PR_WORKFLOW_SOURCE_REVISION" \
    "$PR_WORKFLOW_BINDING_OID" "$MERGE_OUTCOME_OID" "$state"
}

checkout_pr_worktree_target() {
  local pr="$1"
  local target_ref="$2"
  local branch="${3:-}"
  recover_review_transition "$pr" || return 1
  if [ -n "$(pr_git ls-files -u)" ] || ! pr_git diff --quiet || ! pr_git diff --cached --quiet ||
    ! require_no_foreign_untracked "$pr"
  then
    refuse_review_transition "$pr" "foreign state blocks a new transition."
    return 1
  fi

  local source target mode=detached
  source=$(pr_git rev-parse HEAD) || return 1
  # A lazy commit fetch sends no haves and can download all reachable history.
  # Acquire missing commits through the filtered, negotiating source owner first.
  target=$(GIT_NO_LAZY_FETCH=1 pr_git rev-parse --verify "$target_ref^{commit}" 2>/dev/null) || {
    fetch_canonical_ref "$target_ref" --no-write-fetch-head || return 1
    target=$(GIT_NO_LAZY_FETCH=1 pr_git rev-parse --verify "$target_ref^{commit}") || return 1
  }
  require_no_ignored_transition_paths "$pr" "$source" "$target" || return 1
  [ -z "$branch" ] || mode=branch
  write_review_transition_journal "$pr" "$source" "$target" "$mode" "$branch" || return 1
  recover_review_transition "$pr"
}

fetch_canonical_ref() {
  local refspec="$1" root source
  shift
  root=$(repo_root) || return 1
  # Resolve relative URLs at the canonical root; ignore worktree origin/refmaps.
  source=$(pr_git -C "$root" remote get-url origin) || return 1
  fetch_source_with_canonical_promisor "$source" "$refspec" "$@"
}

fetch_source_with_canonical_promisor() {
  local source="$1" refspec="$2" root git_dir promisor filter=""
  shift 2
  root=$(repo_root) || return 1
  git_dir=$(pr_git rev-parse --absolute-git-dir) || return 1
  # Other PRs and ordinary fetches own shared refs and the root FETCH_HEAD.
  # Automatic maintenance can prune unrelated worktree metadata, even on fetch.
  set -- fetch --no-auto-maintenance --no-tags --refmap= "$@" "$source" "$refspec"
  promisor=$(pr_git -C "$root" config --bool remote.origin.promisor) || [ "$?" -eq 1 ] || return 1
  if [ "$promisor" = true ]; then
    filter=$(pr_git -C "$root" config --get remote.origin.partialclonefilter) || [ "$?" -eq 1 ] || return 1
    if [ -n "$filter" ]; then
      # Literal URLs lose origin's filter; --filter would persist a new remote.
      # Without a filter the pack is not a promisor pack, and Git's connectivity
      # check then parses every promisor object in the repository.
      # Project the canonical promisor settings only for this fetch.
      set -- "--config-env=remote.$source.promisor=PR_CANONICAL_FETCH_PROMISOR" \
        "--config-env=remote.$source.partialclonefilter=PR_CANONICAL_FETCH_FILTER" "$@"
    fi
  fi
  PR_CANONICAL_FETCH_PROMISOR="$promisor" PR_CANONICAL_FETCH_FILTER="$filter" \
    pr_runtime_phase git-fetch pr_git -C "$root" --git-dir="$git_dir" "$@"
}

fetch_canonical_main() {
  if [ -n "${1:-}" ]; then
    fetch_canonical_ref "+refs/heads/main:$1" --no-write-fetch-head
  else
    fetch_canonical_ref refs/heads/main
  fi
}

published_pr_objects_present() (
  local head="$1" predecessor="$2" commits parents missing
  local -a revisions
  export GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL=
  [ "$(pr_git --no-lazy-fetch rev-parse --verify HEAD)" = "$head" ] || return 1
  parents=$(pr_run_bounded pr_git --no-lazy-fetch log --no-show-signature --no-decorate \
    --no-notes --format='%H %P' --first-parent --max-count=33 "$head" -- 2>/dev/null) || return 1
  commits=$(printf '%s\n' "$parents" | awk -v predecessor="$predecessor" -v main="$PR_MAIN_SHA" '
    $1 == predecessor { found = 1; exit }
    NF != 2 && !(NF == 3 && $3 == main) { exit 1 }
    { printf "%s ", $1 }
    END { if (!found) exit 1 }
  ') || return 1
  [ -n "$commits" ] || return 1
  IFS=' ' read -r -a revisions <<< "$commits"
  missing=$(pr_run_bounded pr_git --no-lazy-fetch rev-list --objects --no-walk --quiet \
    --missing=print "${revisions[@]}" -- 2>/dev/null) && [ -z "$missing" ]
)

published_pr_ref_is_idle() {
  local common gitdir
  common=$(pr_git rev-parse --path-format=absolute --git-common-dir) || return 1
  for gitdir in "$common" "$common"/worktrees/*; do
    [ ! -e "$gitdir/rebase-merge" ] && [ ! -e "$gitdir/rebase-apply" ] &&
      [ ! -e "$gitdir/BISECT_START" ] || return 1
  done
}

fetch_pr_head() {
  local pr="$1" expected_sha="$2" destination="${3:-}" published_from="${5:-}"
  if ! [[ "$expected_sha" =~ ^[0-9a-f]{40}$ ]]; then
    echo "PR head acquisition requires a full lowercase commit SHA for #$pr." >&2
    return 1
  fi
  case "$destination" in
    ""|"refs/heads/pr-$pr") ;;
    *) echo "Invalid PR head acquisition destination for #$pr: $destination" >&2; return 1 ;;
  esac

  local before after observed_sha before_identity after_identity refspec fetched_sha
  before="${4:-}"
  [ -n "$before" ] || before=$(read_pr_observation "$pr") || return 1
  use_pr_observation "$pr" "$before" || return 1
  observed_sha=$(pr_view_string_field "$before" headRefOid "$pr") || return 1
  pr_view_string_field "$before" headRefName "$pr" >/dev/null || return 1
  if [ "$observed_sha" != "$expected_sha" ]; then
    echo "PR head changed before acquisition (expected $expected_sha, live $observed_sha). Re-run review-init." >&2
    return 1
  fi
  before_identity=$(printf '%s\n' "$before" | pr_identity_json '{number,url,baseRepository,baseRefName,headRefName,headRefOid,headRepository,headRepositoryOwner}' -cS) || return 1
  refspec="$expected_sha"
  [ -z "$destination" ] || refspec="+$expected_sha:$destination"
  local reused=false local_ref="" current_ref="" visibility_status=0
  if [ -n "$destination" ]; then
    pr_git config --get-regexp '^(fetch|transfer)\.hiderefs$' >/dev/null 2>&1 || visibility_status=$?
    if [ "$visibility_status" -eq 1 ]; then
      local_ref=$(GIT_NO_LAZY_FETCH=1 pr_git --no-lazy-fetch for-each-ref \
        --format='%(refname) %(objectname) %(objecttype) %(symref)' "$destination" 2>/dev/null) || local_ref=""
      if [ "$local_ref" = "$destination $expected_sha commit " ]; then
        GIT_NO_LAZY_FETCH=1 pr_git branch --force --no-track \
          "${destination#refs/heads/}" "$expected_sha" || return 1
        reused=true
      elif [[ "$published_from" =~ ^[0-9a-f]{40}$ ]] &&
        [ "$local_ref" = "$destination $published_from commit " ] &&
        published_pr_objects_present "$expected_sha" "$published_from" && published_pr_ref_is_idle; then
        current_ref=$(GIT_NO_LAZY_FETCH=1 pr_git --no-lazy-fetch for-each-ref \
          --format='%(refname) %(objectname) %(objecttype) %(symref)%09%(worktreepath)' "$destination") || return 1
        if [ "${current_ref%%$'\t'*}" != "$local_ref" ]; then
          echo "Local PR ref changed during acquisition for #$pr. Re-run review-init." >&2
          return 1
        fi
        if [ "$current_ref" = "$local_ref"$'\t' ]; then
          GIT_NO_LAZY_FETCH=1 pr_git update-ref --no-deref -m 'publish prepared PR head' \
            "$destination" "$expected_sha" "$published_from" || return 1
          reused=true
        fi
      fi
    fi
  fi
  if [ "$reused" = false ]; then
    # GitHub's pull/head projection can lag live PR metadata and the branch.
    # Preserve canonical filtering and errors when source acquisition is needed.
    fetch_canonical_ref "$refspec" --no-write-fetch-head || return 1
  fi
  fetched_sha=$(GIT_NO_LAZY_FETCH=1 pr_git rev-parse --verify "${destination:-$expected_sha}^{commit}") || return 1
  if [ "$fetched_sha" != "$expected_sha" ]; then
    echo "PR head changed while fetching it (expected $expected_sha, fetched $fetched_sha)." >&2
    return 1
  fi
  after=$(read_pr_observation "$pr") || return 1
  after_identity=$(printf '%s\n' "$after" | pr_identity_json '{number,url,baseRepository,baseRefName,headRefName,headRefOid,headRepository,headRepositoryOwner}' -cS) || return 1
  if [ "$after_identity" != "$before_identity" ]; then
    echo "PR head changed during acquisition for #$pr. Re-run review-init." >&2
    return 1
  fi
  use_pr_observation "$pr" "$after" || return 1
  PR_HEAD_OBSERVATION="$after"
}

refresh_main_snapshot() {
  # The PR lock owns this worktree's FETCH_HEAD, not the shared origin/main ref.
  # Capture immediately; PR-head acquisition leaves this checkpoint unchanged.
  PR_MAIN_SHA=""
  local sha
  fetch_canonical_main || return 1
  sha=$(pr_git rev-parse --verify 'FETCH_HEAD^{commit}') || return 1
  PR_MAIN_SHA="$sha"
}

provision_pr_worktree() {
  local root="$1" pr="$2" seed_sha="$3" provisioner_dir
  provisioner_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P) || return 1
  # Runtime code and workspace aliases follow the wrapper's selected trust anchor.
  # Pass current shell lock facts; the adapter consumes the owner's live predicate.
  (
    # The trusted wrapper pins installed packages; caller module-dir overrides
    # must not redirect this source loader or reconcile its dependency links.
    unset PNPM_CONFIG_MODULES_DIR pnpm_config_modules_dir npm_config_modules_dir
    # Bind startup diagnostics and descendants as well as explicit store calls.
    OPENCLAW_STATE_DIR="$root/.local/pr-state" \
      TSX_TSCONFIG_PATH="$provisioner_dir/../../tsconfig.json" \
      node --import "$provisioner_dir/../tsx.mjs" "$provisioner_dir/worktree-provision.mts" \
        "$root" "$pr" "$seed_sha" "$PR_OPERATION_LOCK_REF" "$PR_OPERATION_LOCK_OWNER_OID"
  ) || return 1
}

enter_worktree() {
  # OR-list callers disable errexit throughout this function; guard required steps explicitly.
  local pr="$1"
  local reset_to_main="${2:-false}" existing_only="${3:-false}"
  local invoke_cwd
  invoke_cwd="$PWD"
  local root
  root=$(repo_root) || return 1

  if [ "$invoke_cwd" != "$root" ]; then
    echo "Detected non-root invocation cwd=$invoke_cwd, using canonical root $root"
  fi

  cd "$root" || return 1
  ensure_gh_api_auth || { PR_MAIN_SHA=""; return 1; }
  # Existing-only entry is validation. Fetch/transition-capable entry retains
  # the normal sticky ownership contract before any possible mutation.
  local expected_review_state="${PR_EXISTING_REVIEW_WORKTREE_STATE:-}"
  if [ "$existing_only" = false ] && [ -z "$expected_review_state" ]; then
    mark_pr_operation_side_effects_started || return 1
  fi

  local dir="$root/.worktrees/pr-$pr"
  local resolved_parent resolved_dir state registration initialized_sha=""
  state=$(pr_worktree_state "$dir" "" entry) || return $?
  resolved_dir=$(printf '%s\n' "$state" | jq -r '.path') || return $?
  registration=$(worktree_registration_state "$resolved_dir") || return $?
  if [ -n "$expected_review_state" ]; then
    if [ "$state" != "$expected_review_state" ] || [ "$registration" != registered ] ||
      ! printf '%s\n' "$state" | jq -e '.present' >/dev/null; then
      echo "Existing-only review setup refused: could not verify that the PR #$pr checkout remained unchanged after qualification. Inspect the checkout and operation state." >&2
      return 1
    fi
  elif [ "$registration" != registered ] ||
    ! printf '%s\n' "$state" | jq -e '.present' >/dev/null; then
    case "$existing_only" in
      review)
        echo "Existing-only review setup requires a registered PR #$pr worktree; no checkout was created." >&2
        return 1
        ;;
      true)
        echo "Publisher resume requires the retained registered PR worktree; no checkout was created." >&2
        return 1
        ;;
    esac
    if [ "$registration" = registered ] ||
      printf '%s\n' "$state" | jq -e '.present or .admin != ""' >/dev/null; then
      echo "Removing exact stale PR worktree .worktrees/pr-$pr"
    fi
    remove_worktree_if_present "$dir" || return $?
    # Cold bootstrap needs one extra fetch before private FETCH_HEAD exists.
    # Initialize fully before the next network wait so interruption is retryable.
    # The PR lock owns this existing temp branch, not shared origin/main or FETCH_HEAD.
    PR_MAIN_SHA=""
    fetch_canonical_main "refs/heads/temp/pr-$pr" || return 1
    local seed_sha
    seed_sha=$(GIT_NO_LAZY_FETCH=1 pr_git -C "$root" rev-parse --verify "refs/heads/temp/pr-$pr^{commit}") || return 1
    provision_pr_worktree "$root" "$pr" "$seed_sha" || return 1
    resolved_parent=$(resolve_existing_dir_path "$(dirname "$dir")") || return 1
    resolved_dir="$resolved_parent/pr-$pr"
    initialized_sha=$(pr_git -C "$dir" rev-parse --verify HEAD) || return 1
    state=$(pr_worktree_state "$dir" "" entry) || return $?
    registration=$(worktree_registration_state "$resolved_dir") || return $?
    [ "$registration" = registered ] || return 1
  fi

  cd "$resolved_dir" || return 1

  # Containment, not repair: every mutation below runs against ambient cwd, so
  # prove Git resolves it to this worktree before any branch moves. A directory
  # that is not a worktree lets discovery escape up into the shared canonical
  # checkout, where a sibling session's branch would be clobbered.
  local actual_toplevel actual_identity expected_identity
  actual_toplevel=$(resolve_existing_dir_path "$(pr_git rev-parse --path-format=absolute --show-toplevel 2>/dev/null)" 2>/dev/null || true)
  actual_identity=$(pr_git rev-parse --path-format=absolute --git-dir --git-common-dir) || return $?
  expected_identity=$(printf '%s\n' "$state" | jq -r '.admin, .common') || return $?
  if [ "$actual_toplevel" != "$resolved_dir" ] || [ "$actual_identity" != "$expected_identity" ]; then
    echo "Refusing scripts/pr operation for PR #$pr: expected worktree $resolved_dir, Git resolved ${actual_toplevel:-no repository}; scripts/pr refuses to mutate the shared canonical checkout." >&2
    return 1
  fi

  if [ "$existing_only" = review ]; then
    # Read the first PR metadata from the canonical root. Keep the locked
    # snapshot for the next guarded entry.
    cd "$root" || return 1
    PR_EXISTING_REVIEW_WORKTREE_STATE="$state"
  fi
  [ "$existing_only" = false ] || return 0
  if [ -n "$expected_review_state" ]; then
    mark_pr_operation_side_effects_started || return 1
  fi

  [ -n "$PR_MAIN_SHA" ] || refresh_main_snapshot || return 1
  recover_review_transition "$pr" || return 1
  ensure_full_pr_worktree_checkout || return 1
  # Explicit resets still validate foreign state, even when the seed matches.
  # Otherwise a new temp branch needs a transition only if main moved.
  if [ "$reset_to_main" = true ] ||
    { [ -n "$initialized_sha" ] && [ "$initialized_sha" != "$PR_MAIN_SHA" ]; }; then
    checkout_pr_worktree_target "$pr" "$PR_MAIN_SHA" "temp/pr-$pr" || return 1
  fi
  mkdir -p .local
}

verify_pr_metadata_identity() {
  local pr="$1" before="$2" after="$3" before_identity after_identity head_before head_after
  head_before=$(pr_view_string_field "$before" headRefOid "$pr") || return 1
  head_after=$(pr_view_string_field "$after" headRefOid "$pr") || return 1
  if [ "$head_before" != "$head_after" ]; then
    echo "PR head changed while collecting file metadata for #$pr (started at $head_before, ended at $head_after). Retry review initialization." >&2
    return 1
  fi
  local identity_filter='
    select(.number == $pr and (.url | type == "string") and
      all(.baseRefOid,.headRefOid; type == "string" and test("^[0-9a-f]{40}$")) and
      all(.baseRefName,.headRefName; type == "string" and length > 0)) |
    {number,url,baseRefOid,headRefOid,baseRefName,headRefName,headRepository,headRepositoryOwner}'
  before_identity=$(printf '%s\n' "$before" | pr_identity_json "$identity_filter" -ceS --argjson pr "$pr") || return 1
  if ! after_identity=$(printf '%s\n' "$after" | pr_identity_json "$identity_filter" -ceS --argjson pr "$pr") ||
    [ "$before_identity" != "$after_identity" ]; then
    echo "PR base/head or repository identity changed or became unavailable while collecting file metadata for #$pr. Retry review initialization." >&2
    return 1
  fi
}

pr_meta_json() {
  local pr="$1"
  local revalidate="${2:-true}"
  local metadata expected_file_count actual_file_count head_before head_after_json
  local repo_json repo_nwo repo_url identity_filter identity_before
  metadata=$(read_pr_view_json "$pr" "number,title,state,isDraft,author,baseRefName,baseRefOid,baseRepository,headRefName,headRefOid,headRepository,headRepositoryOwner,isCrossRepository,url,body,labels,assignees,changedFiles,additions,deletions,files") || return 1
  repo_json=$(printf '%s\n' "$metadata" | jq -c .baseRepository) || return 1
  if ! repo_nwo=$(printf '%s\n' "$repo_json" | jq -er '.nameWithOwner | select(type == "string" and test("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"))') ||
    ! repo_url=$(printf '%s\n' "$repo_json" | jq -er --arg repo "$repo_nwo" '.url | select(type == "string" and test("^https://[A-Za-z0-9.-]+/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$") and endswith("/" + $repo))'); then
    echo "Invalid base repository identity for PR #$pr." >&2
    return 1
  fi
  # Pin the base repository, not the fork's headRepository. Keep the exact
  # observed base/head pair; neither a local main ref nor a newer snapshot is a substitute.
  identity_filter='
    select(.number == $pr and .url == ($repo_url + "/pull/" + ($pr | tostring)))
    | select(all(.baseRefOid, .headRefOid; type == "string" and test("^[0-9a-f]{40}$")))
    | select(all(.baseRefName, .headRefName; type == "string" and length > 0))
    | {number,url,baseRefOid,headRefOid,baseRefName,headRefName,headRepository,headRepositoryOwner}'
  head_before=$(pr_view_string_field "$metadata" "headRefOid" "$pr" "Retry review initialization.") || return 1
  if ! identity_before=$(printf '%s\n' "$metadata" | jq -ceS --argjson pr "$pr" --arg repo_url "$repo_url" "$identity_filter"); then
    echo "Invalid PR identity for #$pr: expected $repo_url/pull/$pr and complete base/head OIDs and refs." >&2
    return 1
  fi
  if ! expected_file_count=$(printf '%s\n' "$metadata" | jq -er '.changedFiles | if type == "number" and . >= 0 and . == floor then . else error("invalid changed file count") end' 2>/dev/null); then
    echo "Invalid PR metadata for #$pr: changedFiles must be a non-negative integer." >&2
    return 1
  fi

  # The REST adapter collects all file pages; unavailable data is never an empty diff.
  if ! printf '%s\n' "$metadata" | jq -e '
    def count: type == "number" and . >= 0 and . == floor;
    .changedFiles as $count | .files
    | type == "array" and length <= $count
      and all(.[]; (.path | type == "string" and length > 0)
        and (.additions | count) and (.deletions | count))
      and (map(.path) | length == (unique | length))
  ' >/dev/null 2>&1; then
    echo "Invalid PR file metadata for #$pr: files must be an explicit array of unique valid entries consistent with changedFiles; null or missing files are unavailable." >&2
    return 1
  fi

  if [ "$revalidate" = true ]; then
    head_after_json=$(GH_REPO="$repo_url" read_pr_observation "$pr") || return 1
    verify_pr_metadata_identity "$pr" "$metadata" "$head_after_json" || return 1
  fi

  if ! actual_file_count=$(
    printf '%s\n' "$metadata" | jq -er '
      .files
      | if all(.[]; .changeType | type == "string" and length > 0)
      then length else error("invalid or duplicate file entries") end'
  ); then
    echo "Invalid paginated PR file metadata for #$pr: expected unique valid file entries." >&2
    return 1
  fi
  if [ "$actual_file_count" -ne "$expected_file_count" ]; then
    echo "Incomplete PR file metadata for #$pr: expected $expected_file_count changed files, received $actual_file_count from paginated REST." >&2
    return 1
  fi

  printf '%s\n' "$metadata" | jq -c '.'
}

write_pr_meta_files() {
  local json="$1"

  # A fresh hosted review must not destroy the incoming identity still bound to
  # a retained correction. Finish and verify the snapshot before either write.
  local archive="" artifact
  for artifact in .local/pr-meta.json .local/pr-meta.env .local/review.json .local/review.md; do
    [ -e "$artifact" ] || [ -L "$artifact" ] || continue
    if [ ! -f "$artifact" ] || [ -L "$artifact" ]; then
      echo "Cannot retain review identity at $artifact: expected a regular file." >&2
      return 1
    fi
    if [ -z "$archive" ]; then
      archive=$(mktemp -d .local/review-evidence.XXXXXX) || return 1
    fi
    cp -p "$artifact" "$archive/" || return 1
    cmp -s "$artifact" "$archive/${artifact##*/}" || return 1
  done

  printf '%s\n' "$json" > .local/pr-meta.json || return 1

  # Security: shell-escape all values with printf %q to prevent command injection
  # via malicious branch names containing $() or backticks. See GHSA-xxxx-xxxx-xxxx.
  local pr_number pr_url pr_author pr_base pr_head pr_head_sha
  local pr_head_repo pr_head_repo_url pr_head_owner pr_head_repo_name
  pr_number=$(printf '%s\n' "$json" | jq -r .number)
  pr_url=$(printf '%s\n' "$json" | jq -r .url)
  pr_author=$(printf '%s\n' "$json" | jq -r .author.login)
  pr_base=$(printf '%s\n' "$json" | jq -r .baseRefName)
  pr_head=$(printf '%s\n' "$json" | jq -r .headRefName)
  pr_head_sha=$(printf '%s\n' "$json" | jq -r .headRefOid)
  pr_head_repo=$(printf '%s\n' "$json" | jq -r .headRepository.nameWithOwner)
  pr_head_repo_url=$(printf '%s\n' "$json" | jq -r '.headRepository.url // ""')
  pr_head_owner=$(printf '%s\n' "$json" | jq -r '.headRepositoryOwner.login // ""')
  pr_head_repo_name=$(printf '%s\n' "$json" | jq -r '.headRepository.name // ""')

  printf '%s=%q\n' \
    PR_NUMBER "$pr_number" \
    PR_URL "$pr_url" \
    PR_AUTHOR "$pr_author" \
    PR_BASE "$pr_base" \
    PR_HEAD "$pr_head" \
    PR_HEAD_SHA "$pr_head_sha" \
    PR_HEAD_REPO "$pr_head_repo" \
    PR_HEAD_REPO_URL "$pr_head_repo_url" \
    PR_HEAD_OWNER "$pr_head_owner" \
    PR_HEAD_REPO_NAME "$pr_head_repo_name" \
    > .local/pr-meta.env
}

list_pr_worktrees() {
  local root
  root=$(repo_root)
  cd "$root"

  local dir
  local found=false
  for dir in .worktrees/pr-*; do
    [ -d "$dir" ] || continue
    found=true
    local pr
    if ! pr=$(pr_number_from_worktree_dir "$dir"); then
      printf 'UNKNOWN\t%s\tUNKNOWN\t(unparseable)\t\n' "$dir"
      continue
    fi
    local info
    info=$(pr_gh pr view "$pr" --json state,title,url --jq '[.state, .title, .url] | @tsv') || {
      [ "$?" -ne 75 ] || return 1
      info=$'UNKNOWN\t(unavailable)\t'
    }
    printf '%s\t%s\t%s\n' "$pr" "$dir" "$info"
  done

  if [ "$found" = "false" ]; then
    echo "No PR worktrees found."
  fi
}

# Explicit task closeout uses the same repository/operation and removal owners
# as PR GC. It never adopts a branch or manufactures an external merge receipt.
gc_finalized_task() (
  local dry_run="$1" pr="$2" selected="$3" head="$4" task="$5" socket="$6" thread_count="$7"
  shift 7
  local root helper state plan observation lock_ref="" lock_oid="" status=0
  root=$(repo_root) || return 1
  helper="${BASH_SOURCE[0]%/*}/finalized-task.mjs"
  cd "$root" || return 1

  if [ "$dry_run" = true ]; then
    # A dry-run does not acquire, retire, or recover a native operation lock.
    local existing
    existing=$(pr_git for-each-ref --format='%(refname)' -- "refs/openclaw/pr-operation-locks/$pr" 2>&1) || return 1
    [ -z "$existing" ] || { echo "Preserving task resources: native PR operation requires recovery or release." >&2; return 1; }
  else
    try_acquire_pr_operation_lock "$pr" || return 1
    lock_ref="$PR_OPERATION_LOCK_REF"
    lock_oid="$PR_OPERATION_LOCK_OWNER_OID"
    trap release_pr_operation_lock EXIT
  fi

  require_finalized_pr() {
    observation=$(read_pr_view_json "$pr" "number,url,state,headRefOid,baseRepository") || return 1
    use_pr_observation "$pr" "$observation" || return 1
    node "$helper" merged-pr "$root" "$pr" "$head" "$observation" || return 1
    merge_outcome_load_local "$pr" || return 1
    if [ -n "$MERGE_OUTCOME_OID" ]; then
      printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -e '.phase == "complete"' >/dev/null || {
        echo "Preserving task resources: unresolved native merge/completion; use merge recovery." >&2
        return 1
      }
    fi
  }
  require_finalized_pr || return 1
  if [ -n "$selected" ]; then
    state=$(pr_worktree_state "$selected" "" task-cleanup) || return 1
  else
    state='{}'
  fi
  plan=$(node "$helper" inspect "$root" "$state" "$pr" "$head" "$task" "$socket" "$thread_count" "$@") || return 1
  if [ "$dry_run" = true ]; then
    printf '%s\n' "$plan" | jq -r '.artifacts[] | if .identity == "" then "already absent artifact \(.path)" else "would remove artifact \(.path) (recursive; symlink targets preserved)" end'
    printf '%s\n' "$plan" | jq -r 'select(.worktree != "") | if .worktreeIdentity == "" then "already absent worktree \(.worktree)" else "would remove worktree \(.worktree) (HEAD \(.head); branches preserved)" end'
    return 0
  fi

  # Session reads are awaited by the inspector. Refresh PR/native operation
  # facts before destructive work, and again before native worktree removal.
  require_finalized_pr || return 1
  node "$helper" remove-artifacts "$plan" "$lock_ref" "$lock_oid" || return 1
  if [ -n "$selected" ]; then
    require_finalized_pr || return 1
    node "$helper" verify "$plan" "$lock_ref" "$lock_oid" || return 1
    selected=$(printf '%s\n' "$plan" | jq -r '.worktree') || return 1
    remove_worktree_if_present "$selected" false "$head" "$pr" || status=$?
    if [ "$status" -ne 0 ]; then
      echo "Task closeout incomplete: selected artifacts above were removed; worktree retained at $selected." >&2
      return "$status"
    fi
    if printf '%s\n' "$plan" | jq -e '.worktreeIdentity == ""' >/dev/null; then
      echo "already absent worktree $selected; branches preserved"
    else
      echo "removed worktree $selected; branches preserved"
    fi
  fi
)

# Explicit selections authorize these current refs, not a historical branch
# incarnation inferred from its reserved name or retained ancestry.
gc_orphan_pr_refs() (
  local key
  [ -z "${GIT_CONFIG+x}" ] || { echo "Orphan-ref recovery refuses inherited GIT_CONFIG." >&2; return 1; }
  for key in GIT_DIR GIT_COMMON_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_ATTR_SOURCE GIT_GRAFT_FILE; do
    [ -z "${!key:-}" ] || { echo "Orphan-ref recovery refuses inherited $key." >&2; return 1; }
  done
  # Prove physical history without replacement refs or legacy graft files.
  export GIT_NO_REPLACE_OBJECTS=1
  local dry_run="$1" pr="$2" expected="$3"
  shift 3
  local root graft existing lock_ref="" lock_oid=""
  local MERGE_OUTCOME_REF MERGE_OUTCOME_OID MERGE_OUTCOME_RECORD MERGE_REPO
  local MERGE_REPO_URL MERGE_REPO_HOST MERGE_REPO_NAME MERGE_TRANSPORT MERGE_ENTRY_OBSERVATION
  root=$(repo_root) || return 1
  cd "$root" || return 1
  graft=$(pr_git rev-parse --git-path info/grafts) || return 1
  if [ -e "$graft" ] || [ -L "$graft" ]; then
    echo "Orphan-ref recovery refuses legacy graft metadata." >&2
    return 1
  fi
  if [ "$dry_run" = true ]; then
    existing=$(pr_git for-each-ref --format='%(refname)' -- "refs/openclaw/pr-operation-locks/$pr" 2>&1) || return 1
    [ -z "$existing" ] || { echo "Preserving orphan refs: native PR operation requires recovery or release." >&2; return 1; }
  else
    try_acquire_pr_operation_lock "$pr" || return 1
    lock_ref="$PR_OPERATION_LOCK_REF"
    lock_oid="$PR_OPERATION_LOCK_OWNER_OID"
    trap release_pr_operation_lock EXIT
  fi
  merge_outcome_init "$pr" || return 1
  [ "$MERGE_OUTCOME_OID" = "$expected" ] &&
    printf '%s\n' "$MERGE_OUTCOME_RECORD" | jq -e '
      .version == 1 and .accepted == true and (.phase | IN("merged","commented","complete"))
    ' >/dev/null || { echo "Preserving orphan refs: select the exact accepted version-1 merged receipt." >&2; return 1; }
  merge_outcome_read_remote "$pr" true || return 1
  printf '%s\n%s\n' "$MERGE_OUTCOME_RECORD" "$MERGE_REMOTE_OBSERVATION" | jq -se '
    .[0] as $record | .[1].pr |
    .state == "MERGED" and .id == $record.prId and .baseRefName == $record.base and
    .headRefOid == ($record.headDrift.mergedHead // $record.head) and .mergeCommit.oid == $record.landed
  ' >/dev/null || { echo "Preserving orphan refs: live merged PR identity differs from the receipt." >&2; return 1; }
  node "${BASH_SOURCE[0]%/*}/orphan-refs.mjs" "$root" "$pr" "$expected" "$dry_run" "$lock_ref" "$lock_oid" "$@"
)

gc_pr_worktrees() {
  local dry_run="${1:-false}" selected_pr="${2:-}"
  [ -z "$selected_pr" ] || is_canonical_pr_number "$selected_pr" || return 2
  local root
  root=$(repo_root)
  cd "$root"

  local dir
  local removed=0 selected_status=0
  # Select before locks or remote reads: scoped cleanup must not observe sibling PRs.
  local directories=(".worktrees/pr-$selected_pr")
  [ -n "$selected_pr" ] || directories=(.worktrees/pr-*)
  for dir in "${directories[@]}"; do
    [ -d "$dir" ] || continue
    [ -z "$selected_pr" ] || selected_status=1
    local pr
    if ! pr=$(pr_number_from_worktree_dir "$dir"); then
      echo "skipping $dir (could not parse PR number)"
      continue
    fi
    local lock_status=0
    try_acquire_pr_operation_lock "$pr" || lock_status=$?
    if [ "$lock_status" -ne 0 ]; then
      if [ "$lock_status" -eq 1 ]; then
        echo "skipping $dir (PR #$pr has an active scripts/pr operation)"
      elif [ -n "$PR_OPERATION_LOCK_BLOCKED_OID" ]; then
        echo "skipping $dir (PR #$pr operation lock is $PR_OPERATION_LOCK_BLOCKED_REASON)"
        print_pr_operation_lock_recovery_guidance "$pr"
      else
        echo "skipping $dir (PR #$pr operation lock state is indeterminate)"
      fi
      continue
    fi
    # A failed clone has no review state or PR registration. Retire only its
    # directory, even while the PR is open; keep branches for a native retry.
    local checkout_state
    if checkout_state=$(pr_worktree_state "$dir" "" entry) &&
      printf '%s\n' "$checkout_state" | jq -e '.failedTemplateClone' >/dev/null; then
      if remove_worktree_if_present "$dir" "$dry_run"; then
        if [ "$dry_run" = true ]; then
          echo "would remove $dir (failed template clone)"
        else
          echo "removed $dir (failed template clone)"
        fi
        removed=$((removed + 1))
        selected_status=0
      fi
      release_pr_operation_lock
      continue
    fi
    local state
    state=$(pr_gh pr view "$pr" --json state --jq .state) || {
      [ "$?" -ne 75 ] || { release_pr_operation_lock; return 1; }
      state=UNKNOWN
    }
    case "$state" in
      MERGED|CLOSED)
        if ! require_worktree_cleanup_evidence "$dir"; then
          echo "skipping $dir (merge evidence preserved)"
        elif [ "$dry_run" = "true" ]; then
          if remove_worktree_if_present "$dir" true; then
            echo "would remove $dir (PR #$pr state=$state)"
            removed=$((removed + 1))
            selected_status=0
          else
            echo "skipping $dir (cleanup incomplete)"
          fi
        elif cleanup_pr_worktree "$dir"; then
          echo "removed $dir (PR #$pr state=$state)"
          removed=$((removed + 1))
          selected_status=0
        else
          if [ "$PR_WORKTREE_CLEANUP_REMOVED" = true ]; then
            echo "removed $dir (PR #$pr state=$state); local branch cleanup incomplete"
            removed=$((removed + 1))
          else
            echo "skipping $dir (cleanup incomplete)"
          fi
        fi
        ;;
    esac
    release_pr_operation_lock
  done

  if [ "$removed" -eq 0 ]; then
    if [ "$dry_run" = "true" ]; then
      echo "No merged/closed PR worktrees eligible for removal."
    else
      echo "No merged/closed PR worktrees removed."
    fi
  fi
  return "$selected_status"
}

pr_number_from_worktree_dir() {
  local dir="$1"
  local basename=${dir##*/}
  local token=${basename#pr-}
  [ "$basename" != "$token" ] || return 1
  is_canonical_pr_number "$token" || return 1
  printf '%s\n' "$token"
}
