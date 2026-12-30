export const AGENT_GIT_SANDBOX_BIN = "/openclaw/git-tools";
export const AGENT_GIT_SANDBOX_SCRIPT = "/tmp/openclaw-agent-git/git";

export const RESOLVE_AGENT_GIT = `
remaining=$PATH
while :; do
  entry=\${remaining%%:*}
  case $entry in (/*) ;; (*) entry=$PWD/\${entry:-.} ;; esac
  candidate=$entry/git
  if [ "$entry" != "$wrapper_bin" ] && [ -f "$candidate" ] && [ -x "$candidate" ]; then
    # Reject scripts and symlinks to wrappers without executing candidates.
    magic=$(command -p od -An -tx1 -N4 "$candidate" 2>/dev/null)
    set -- $magic
    case "$*" in
      ('7f 45 4c 46'|'ce fa ed fe'|'cf fa ed fe'|'fe ed fa ce'|'fe ed fa cf'|'ca fe ba be'|'be ba fe ca'|'ca fe ba bf'|'bf ba fe ca')
        printf '%s\\n' "$candidate"
        exit 0 ;;
    esac
  fi
  case $remaining in (*:*) remaining=\${remaining#*:} ;; (*) exit 0 ;; esac
done
`;

const SHARED_PACK_DEFAULTS = `
        case $remote_settings in *'
core.packedgitwindowsize '*) ;;
          *) set -- -c core.packedGitWindowSize=32m "$@" ;;
        esac
        case $remote_settings in *'
core.packedgitlimit '*) ;;
          *) set -- -c core.packedGitLimit=256m "$@" ;;
        esac
`;

export const AGENT_GIT_SHIM = `
if [ ! -x "$git" ]; then
  wrapper_bin=\${0%/*}
  git=$(${RESOLVE_AGENT_GIT})
  if [ -z "$git" ]; then
    echo 'OpenClaw: no native Git executable found. Install Git, then retry.' >&2
    exit 127
  fi
fi
is_full_object_id() {
  case $1 in *[!0-9a-fA-F]*) return 1 ;; esac
  case \${#1} in 40|64) return 0 ;; *) return 1 ;; esac
}
is_probe() {
  command=
  prepare_history=
  custom_exec_path=
  no_lazy_fetch=
  filter_fetch=
  projection_fetch=
  fetch_stdin=
  fetch_history=
  ref_walk=
  multiple_fetch=
  explicit_filter=
  unfiltered_fetch=
  fetch_filter=
  fetch_depth=
  bundle_fetch=
  shallow_change=
  argument_count=$#
  while [ "$#" -gt 0 ]; do
    global_count=$((argument_count - $#))
    case $1 in
      -C|-c|--git-dir|--work-tree|--namespace|--config-env) [ "$#" -ge 2 ] || return 1; shift 2 ;;
      -C*|-c*) shift ;;
      --no-lazy-fetch) no_lazy_fetch=1; shift ;;
      --exec-path=*) custom_exec_path=1; shift ;;
      --*) shift ;;
      -p|-P) shift ;;
      fetch|pull)
        command=$1
        shift
        fetch_remote=
        all_fetch=
        skip_value=
        fetch_separator=
        while [ "$#" -gt 0 ]; do
          arg=$1; shift
          if [ "$skip_value" = 1 ]; then skip_value=; continue; fi
          case $fetch_separator:$arg in
            :-?*) ;;
            *)
              if [ -z "$fetch_remote" ]; then
                fetch_remote=$arg
              else
                case $arg in
                  tag|*:?*) fetch_history=1 ;;
                  *)
                    source_oid=\${arg#+}
                    if is_full_object_id "\${source_oid%:}"; then fetch_history=1; fi ;;
                esac
              fi
              continue ;;
          esac
          case $arg in
            --|--end-of-options)
              if [ "$command" = fetch ]; then fetch_separator=$((argument_count - $#)); fi
              continue ;;
            --recurse-submodules) continue ;;
            --?*)
              name=\${arg%%=*}
              for option in --depth --deepen --shallow-since --shallow-exclude --unshallow --update-shallow; do
                case $option in "$name"*) shallow_change=1 ;; esac
              done
              case --stdin in "$name"*) fetch_stdin=1 ;; esac
              case --no-stdin in "$name"*) fetch_stdin= ;; esac
              case --filter in "$name"*) explicit_filter=1; unfiltered_fetch= ;; esac
              case --no-filter in "$name"*) explicit_filter=1; unfiltered_fetch=1 ;; esac
              case --all in "$name"*) all_fetch=1 ;; esac
              case --no-all in "$name"*) all_fetch=0 ;; esac
              case --multiple in "$name"*) multiple_fetch=1 ;; esac
              case --no-multiple in "$name"*) multiple_fetch= ;; esac
              case $arg in *=*) continue ;; esac
              if [ "$command" = pull ]; then
                case --jobs in "$name"*) continue ;; esac
              fi
              for option in --upload-pack --jobs --depth --shallow-since --shallow-exclude --deepen --submodule-prefix --recurse-submodules-default --refmap --server-option --negotiation-tip --negotiation-restrict --negotiation-include --filter --strategy --strategy-option --cleanup; do
                case $option in "$name"*) skip_value=1 ;; esac
              done ;;
            -?*)
              case $command in
                fetch) flags=\${arg%%[jo]*} ;;
                pull) flags=\${arg%%[jorsSX]*} ;;
              esac
              case $flags in *m*) multiple_fetch=1 ;; esac
              case $command:\${arg#"$flags"} in
                fetch:[jo]|pull:[osX]) skip_value=1 ;;
              esac ;;
          esac
        done
        [ "$all_fetch" = 1 ] && multiple_fetch=1
        projection_fetch=1
        case $fetch_remote in https://github.com/*|git@github.com:*|ssh://git@github.com/*) filter_fetch=1 ;; esac
        return 1 ;;
      for-each-ref)
        shift
        if sorts_all_refs_by_date "$@"; then ref_walk=1; command=for-each-ref; fi
        return 1 ;;
      bundle)
        [ "$#" -ge 3 ] && [ "$2" = verify ] || return 1
        shift 2
        bundle_separator=
        for arg do
          case $bundle_separator:$arg in
            *:-|*:/dev/stdin|*:/dev/fd/*|*:/proc/self/fd/*) command=; return 1 ;;
            :--) bundle_separator=1 ;;
            :-*) ;;
            *) command=bundle ;;
          esac
        done
        return 1 ;;
      commit|worktree) command=$1; return 1 ;;
      cat-file)
        prepare_history=1
        shift
        for arg do case $arg in -e|-t) return 0 ;; esac; done
        return 1 ;;
      rev-parse)
        # Batch records are line-delimited; newline arguments retain native handling.
        prepare_history=1
        shift
        for arg do
          case $arg in --verify) return 0 ;; *'
'*) prepare_history= ;; esac
        done
        return 1 ;;
      merge-base)
        prepare_history=1
        probe_kind=ancestor
        shift
        for arg do case $arg in --is-ancestor) return 0 ;; esac; done
        return 1 ;;
      show|diff|log|grep|merge-tree|rev-list|restore|checkout|switch|reset|merge|rebase|cherry-pick|revert|blame|show-branch|archive|ls-tree|format-patch|diff-tree|diff-index|read-tree)
        command=$1; prepare_history=1; return 1 ;;
      *) return 1 ;;
    esac
  done
  return 1
}
sorts_all_refs_by_date() {
  date_sort=
  ref_excluded=
  ref_stdin=
  while [ "$#" -gt 0 ]; do
    arg=$1; shift
    case $arg in
      --|--end-of-options) [ "$#" -eq 0 ] || return 1; break ;;
      -s|-p) continue ;;
      --?*) ;;
      *) return 1 ;;
    esac
    name=\${arg%%=*}
    negate=
    case $name in --no-?*) negate=1; name=--\${name#--no-} ;; esac
    # Match unique option prefixes. A pattern or an unknown option stays direct.
    option=
    for flag in --format --count --sort --exclude --color --omit-empty --ignore-case --include-root-refs --shell --perl --python --tcl --stdin --start-after --contains; do
      case $flag in "$name"*) [ -z "$option" ] || return 1; option=$flag ;; esac
    done
    case $option in
      --format|--count|--sort|--exclude)
        if [ "$negate" = 1 ]; then
          [ "$option" != --sort ] || date_sort=
          [ "$option" != --exclude ] || ref_excluded=
          continue
        fi
        case $arg in
          *=*) field=\${arg#*=} ;;
          *) [ "$#" -gt 0 ] || return 1; field=$1; shift ;;
        esac
        [ "$option" != --exclude ] || ref_excluded=1
        if [ "$option" = --sort ]; then
          field=\${field#-}
          case $field in version:*|v:*) field=\${field#*:} ;; esac
          field=\${field#'*'}
          case \${field%%:*} in committerdate|authordate|creatordate|taggerdate) date_sort=1 ;; esac
        fi ;;
      --stdin) if [ "$negate" = 1 ]; then ref_stdin=; else ref_stdin=1; fi ;;
      --color|--ignore-case|--omit-empty|--include-root-refs|--shell|--perl|--python|--tcl) ;;
      *) return 1 ;;
    esac
  done
  [ "$date_sort" = 1 ] && [ -z "$ref_stdin$ref_excluded" ]
}
read_fetch_url() {
  # Keep trailing path newlines. Remove just Git's line ending and our sentinel.
  url=$("$git" "$@" && printf .) || return 1
  url=\${url%??}
}
resolve_fetch_path() {
  local_path=
  case $url in /*) local_path=$url ;; *)
    case \${url%%:*} in "$url"|*/*)
      if [ -z "$fetch_cwd" ]; then
        if [ "$command" = pull ]; then
          fetch_cwd=$("$git" "$@" rev-parse --show-toplevel) || return 1
        else
          fetch_cwd=$("$git" "$@" -c 'alias.openclaw-fetch-cwd=!pwd -P' openclaw-fetch-cwd) || return 1
        fi
      fi
      local_path=$fetch_cwd/$url ;;
    esac ;;
  esac
}
is_fetch_bundle() {
  [ -n "$local_path" ] && [ -f "$local_path" ] &&
    "$git" "$@" bundle list-heads "$local_path" >/dev/null 2>&1
}
query_repository() {
  query=$1; shift
  tail_count=$(($# - global_count))
  prefix_count=$global_count
  while [ "$prefix_count" -gt 0 ]; do
    set -- "$@" "$1"
    shift
    prefix_count=$((prefix_count - 1))
  done
  shift "$tail_count"
  case $query in
    projection) "$git" "$@" config --bool --get openclaw.projection 2>/dev/null ;;
    pre_commit_hook) "$git" "$@" rev-parse --path-format=absolute --git-path hooks/pre-commit 2>/dev/null ;;
    hooks) "$git" "$@" rev-parse --path-format=absolute --git-path hooks 2>/dev/null ;;
    hooks_setting) "$git" "$@" config --path --get core.hooksPath 2>/dev/null ;;
    target_hooks) "$git" "$@" ls-tree --full-tree --name-only "$worktree_target" -- "$hooks_setting/post-checkout" "$hooks_setting/post-index-change" 2>/dev/null ;;
    checkout_settings) "$git" "$@" config --name-only --get-regexp '^(core[.](sparsecheckout|autocrlf|eol|symlinks)$|hook[.]|includeif[.]|filter[.])' 2>/dev/null ;;
    common) "$git" "$@" rev-parse --path-format=absolute --git-common-dir 2>/dev/null ;;
    shared)
      common=$("$git" "$@" rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || return 1
      for linked in "$common"/worktrees/*/gitdir; do
        if [ -f "$linked" ]; then return 0; fi
      done
      return 1 ;;
    blobless)
      remote_settings=$("$git" "$@" config --get-regexp '^(remote\\..*\\.(url|promisor|partialclonefilter)|core[.](sparsecheckout|packedgitwindowsize|packedgitlimit)|extensions[.]partialclone|log[.]follow|diff[.]submodule)$' 2>/dev/null) || return 1
      remote_settings="
$remote_settings
"
      case $remote_settings in *'.partialclonefilter blob:none
'*) ;; *) return 1 ;; esac ;;
    branch_destination)
      destination=$("$git" "$@" check-ref-format --branch "$branch_name" 2>/dev/null) || return 1
      ! "$git" "$@" show-ref --verify --quiet -- "refs/heads/$destination" 2>/dev/null ;;
    branch_move|detached_move)
      # Leaving a detached HEAD can walk every ref to warn about unreachable commits.
      current=$(GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL= "$git" "$@" rev-parse --revs-only HEAD --symbolic-full-name HEAD -- 2>/dev/null) || return 1
      case $current in *'
HEAD') ;; *) return 1 ;; esac
      if [ "$query" = branch_move ]; then
        [ "$current" != "$branch_tip
HEAD" ] || return 1
        "$git" "$@" check-ref-format --allow-onelevel "$branch_tip" >/dev/null 2>&1 || return 1
        checkout_target=$(query_repository resolve "$@") || return 1
      fi
      case $checkout_target in
        *[A-F]*) checkout_target=$(printf '%s' "$checkout_target" | command -p tr ABCDEF abcdef) || return 1 ;;
      esac
      [ "$current" != "$checkout_target
HEAD" ] ;;
    checkout_blobs)
      legacy_promisor=\${remote_settings##*'
extensions.partialclone '}
      legacy_promisor=\${legacy_promisor%%'
'*}
      origin_seen= origin_filter= alternate_first=
      while IFS= read -r setting; do
        case $setting in
          remote.*'.promisor '*)
            enabled=\${setting##*'.promisor '}
            case $enabled in
              [Tt][Rr][Uu][Ee]|[Yy][Ee][Ss]|[Oo][Nn]) ;;
              *) enabled=$(printf '%d' "\${enabled%[kKmMgG]}" 2>/dev/null) && [ "$enabled" != 0 ] || continue ;;
            esac ;;
        esac
        case $setting in
          core.sparsecheckout|'core.sparsecheckout '*) return 1 ;;
          'remote.origin.partialclonefilter '*) origin_seen=1; origin_filter=\${setting#* } ;;
          remote.origin.promisor|'remote.origin.promisor '*) origin_seen=1 ;;
          remote./*|"remote.$legacy_promisor.partialclonefilter "*|"remote.$legacy_promisor.promisor"|"remote.$legacy_promisor.promisor "*) ;;
          remote.*'.partialclonefilter '*|remote.*.promisor|remote.*'.promisor '*)
            if [ -z "$origin_seen" ] || [ "$legacy_promisor" = origin ]; then alternate_first=1; fi ;;
        esac
      done <<EOF
$remote_settings
EOF
      [ "$origin_filter" = blob:none ] && [ "$alternate_first" = 1 ] || return 1
      changes=$(GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL= "$git" "$@" diff-index --cached --raw --no-abbrev --no-renames --no-relative --no-ext-diff --no-textconv --no-color "\${checkout_target}^{commit}" -- 2>/dev/null) || return 1
      printf '%s\\n' "$changes" | awk '$1 ~ /^:(100[0-7][0-7][0-7]|120000)$/ && !seen[$3]++ { print $3 }'
      ;;
    log_follow) "$git" "$@" config --bool --get log.follow 2>/dev/null ;;
    register_remotes)
      fetch_cwd=
      bundle_remote=
      single_remote=
      if [ "$command" = fetch ] && [ "$explicit_filter" = 1 ] && [ -z "$fetch_remote" ] &&
          [ -z "$all_fetch" ] && [ "$("$git" "$@" config --bool --get fetch.all)" = true ]; then
        IFS=' .' read -r git_label version_label major minor release <<EOF
$("$git" version)
EOF
        if [ "$major" -gt 2 ] || { [ "$major" = 2 ] && [ "$minor" -ge 44 ]; }; then
          all_fetch=1
        fi
      fi
      if [ -n "$fetch_remote" ] && [ "$all_fetch" != 1 ] && [ "$multiple_fetch" != 1 ] &&
          ! "$git" "$@" config --get-all "remotes.$fetch_remote" >/dev/null 2>&1; then
        single_remote=1
      fi
      # A source path may contain newlines. Keep it out of the remote name list.
      direct_remote=
      case $single_remote:$command:$fetch_remote in
        1:fetch:*|1:pull:/*) direct_remote=$fetch_remote; remotes= ;;
        *)
          remotes=$("$git" "$@" remote) || return 1
          if [ "$single_remote" = 1 ]; then
            case "
$remotes
" in *"
$fetch_remote
"*) ;;
              *) remotes="$remotes
$fetch_remote" ;;
            esac
          fi ;;
      esac
      if [ "$command" = fetch ] && [ "$explicit_filter" = 1 ]; then
        if [ "$all_fetch" = 1 ]; then
          [ -z "$fetch_remote" ] || return 0
          skip_all=$("$git" "$@" config --bool --get-regexp '^remote\\..*\\.(skipfetchall|skipdefaultupdate)$')
          while IFS= read -r remote; do
            [ -n "$remote" ] || continue
            skip=
            while IFS= read -r setting; do
              case $setting in
                "remote.$remote.skipfetchall "*|"remote.$remote.skipdefaultupdate "*) skip=\${setting##* } ;;
              esac
            done <<EOF
$skip_all
EOF
            [ "$skip" != true ] || continue
            [ -z "$bundle_remote" ] || return 0
            bundle_remote=$remote
          done <<EOF
$remotes
EOF
          remotes=$bundle_remote
        elif [ -z "$fetch_remote" ]; then
          read_fetch_url "$@" ls-remote --get-url || return 1
          resolve_fetch_path "$@" || return 1
          if is_fetch_bundle "$@"; then
            bundle_fetch=1
            return 0
          fi
        elif [ "$single_remote" = 1 ]; then
          bundle_remote=$fetch_remote
        fi
      fi
      while [ -n "$direct_remote" ] || IFS= read -r remote; do
        if [ -n "$direct_remote" ]; then
          remote=$direct_remote
          direct_remote=
        fi
        [ -n "$remote" ] || continue
        read_fetch_url "$@" ls-remote --get-url -- "$remote" || return 1
        resolve_fetch_path "$@" || return 1
        if is_fetch_bundle "$@"; then
          [ "$remote" != "$bundle_remote" ] || bundle_fetch=1
          if [ "$command" = fetch ] && [ "$single_remote" = 1 ] && [ -z "$fetch_stdin" ]; then
            ref_walk=bundle
          fi
          continue
        fi
        case $remote in
          /*)
            # Git rejects promisor names starting with /, leaving filtered blobs unreachable.
            [ "$single_remote" = 1 ] && [ "$remote" = "$fetch_remote" ] || continue
            if [ "$explicit_filter" = 1 ]; then
              echo 'OpenClaw: Git cannot use an absolute path as a promisor. Use a named remote with --filter.' >&2
              return 1
            fi
            if [ "$command" = fetch ] && [ -z "$fetch_stdin" ] && [ -d "$local_path" ]; then
              ref_walk=1
            fi
            continue ;;
          -*)
            echo 'OpenClaw: prefix a repository path that starts with a dash with ./ so Git can fetch missing objects from it.' >&2
            return 1 ;;
        esac
        if [ -n "$local_path" ] && [ "$local_path" != "$url" ]; then
          raw_url=$url
          case $prepared_show_fetch:$remote_settings in 1:*|*"
remote.$remote.url "*)
            # Git uses the first URL, before any insteadOf substitution. Swap NUL
            # and LF so head selects a complete value even across embedded lines.
            raw_url=$("$git" "$@" config --null --get-all "remote.$remote.url" |
              LC_ALL=C command -p tr '\\n\\000' '\\000\\n' |
              command -p head -n 1 | LC_ALL=C command -p tr '\\000' '\\n' && printf .) || return 1
            [ "$raw_url" != . ] || return 1
            raw_url=\${raw_url%??} ;;
          esac
          "$git" "$@" config --local --fixed-value --replace-all "remote.$remote.url" "$local_path" "$raw_url" || return 1
        fi
        [ "$prepared_show_fetch:$remote" != 1:origin ] || continue
        for setting in promisor:true partialclonefilter:blob:none; do
          key=remote.$remote.\${setting%%:*}
          value=\${setting#*:}
          case $remote_settings in *"
$key "*)
            actual=\${remote_settings##*"
$key "}
            actual=\${actual%%"
"*}
            [ "$actual" = "$value" ] && continue ;;
          esac
          "$git" "$@" config --local "$key" "$value" || return 1
        done
      done <<EOF
$remotes
EOF
      ;;
    objects) GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL= exec "$git" "$@" cat-file --batch-check='%(objectname) %(objecttype)' 2>/dev/null ;;
    missing_blobs)
      # Unlike cat-file on older Git, missing=print never hydrates these blob roots.
      present=$(GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL= "$git" "$@" rev-list --objects --no-walk --ignore-missing --missing=print --stdin 2>/dev/null <<EOF
$missing
EOF
      ) || return 1
      printf '%s\\n--\\n%s\\n' "$present" "$missing" | awk '
        $0 == "--" { candidates=1; next }
        candidates { if (!seen[$1]) print $1; next }
        { seen[$1]=1 }
      '
      ;;
    resolve) GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL= exec "$git" "$@" rev-parse --verify --end-of-options "$revision" 2>/dev/null ;;
    revisions)
      marker='HEAD^{commit}'
      while :; do
        case $revisions in *"$marker"*) marker="$marker^{commit}" ;; *) break ;; esac
      done
      set -- "$@" rev-parse --revs-only --no-flags --symbolic --end-of-options
      while IFS= read -r expression; do set -- "$@" "$expression"; done <<EOF
$revisions
EOF
      resolved=$(GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL= "$git" "$@" "$marker" 2>/dev/null) || return 1
      [ "\${resolved##*
}" = "$marker" ] ;;
    revision)
      if [ -z "$revision_marker" ]; then
        revision_format=$("$git" "$@" rev-parse --show-object-format 2>/dev/null) || return 1
        case $revision_format in
          sha256) revision_marker=0000000000000000000000000000000000000000000000000000000000000000 ;;
          *) revision_marker=0000000000000000000000000000000000000000 ;;
        esac
      fi
      resolved=$(GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL= "$git" "$@" rev-parse --revs-only --no-flags --end-of-options "$revision" "$revision_marker" 2>/dev/null) || return 1
      # A path consumes the marker too; a valid revision leaves it as the last ID.
      [ "\${resolved##*
}" = "$revision_marker" ] ;;
    fetch|fetch_blobs|fetch_checkout_blobs)
      # A have commit implies its blobs exist. For known missing blobs that can
      # suppress explicit wants; blob-only roots need no history negotiation.
      case $query in
        fetch)
          if [ "$log_repository" != shared ]; then
            ${SHARED_PACK_DEFAULTS}
          fi
          set -- "$@" -c fetch.negotiationAlgorithm=consecutive fetch --filter=blob:none ;;
        fetch_blobs) set -- "$@" -c fetch.negotiationAlgorithm=noop fetch --filter=blob:none ;;
        fetch_checkout_blobs) set -- "$@" fetch --refetch --no-prune --no-prune-tags --no-write-commit-graph --refmap= ;;
      esac
      GIT_NO_LAZY_FETCH=1 "$git" "$@" --quiet --no-tags --no-write-fetch-head --no-auto-maintenance --recurse-submodules=no origin --stdin <<EOF
$missing
EOF
      ;;
    history_blobs|history_paths)
      [ "$query" != history_paths ] || set -- "$@" -c core.quotePath=false
      # Raw changes include both sides of range/limit boundaries without opening blobs.
      [ "$blob_literal" != 1 ] || set -- "$@" --no-literal-pathspecs
      case $blob_verb in
        grep) set -- "$@" rev-list --objects --no-walk --missing=print ;;
        diff) set -- "$@" diff ;;
        merge-tree) set -- "$@" diff -c ;;
        log) set -- "$@" log ;;
        blame) set -- "$@" -c log.follow=false log -m --root --remove-empty ;;
        *) set -- "$@" log -m ;;
      esac
      while IFS= read -r arg; do [ -z "$arg" ] || set -- "$@" "$arg"; done <<EOF
$blob_args
EOF
      if [ "$blob_verb" != grep ]; then
        set -- "$@" --format= --no-patch --raw --no-abbrev --no-renames --no-relative --no-ext-diff --no-textconv --color=never
      fi
      [ "$query" != history_paths ] || set -- "$@" --full-diff --diff-filter=D
      set -- "$@" --
      while IFS= read -r arg; do [ -z "$arg" ] || set -- "$@" "$arg"; done <<EOF
$blob_paths
EOF
      (
        set -- "$git" "$@"
        if [ "$blob_verb" = blame ]; then
          # Sparse history can consume the budget before Git emits a raw record.
          read_blame_clock || exit 1
          remaining=$((blame_deadline - blame_now))
          [ "$remaining" -gt 0 ] || exit 1
          if [ -n "$blame_timeout" ]; then
            set -- "$blame_timeout" -k 1 "$remaining" "$@"
          else
            cpu_limit=$(ulimit -S -t)
            if [ "$cpu_limit" = unlimited ] || [ "$cpu_limit" -gt "$remaining" ]; then
              ulimit -S -t "$remaining" || exit 1
            fi
          fi
        fi
        GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL= "$@" 2>/dev/null && echo complete
      ) | LC_ALL=C awk -v query="$query" -v stream="$stream_history" -v recover="$recover_history" '
        function add(oid, mode) {
          if (mode == "160000" || oid ~ /^0+$/) return
          if (stream) { print oid; return }
          if (seen[oid]++) return
          if (++count > 2048 || (bytes += length(oid) + 1) > 131072) { overflow=1; exit }
        }
        !stream { if ((scanned += length($0) + 1) > 8388608) { overflow=1; exit } }
        /^\\?/ { add(substr($1, 2), "100644") }
        /^:+[0-7]+ / {
          if (query == "history_paths") {
            path = substr($0, index($0, "\\t") + 1)
            # Git-quoted names cannot enter the line-delimited pathspec batch.
            if (path ~ /^"/) exit
            add(":(top,literal)" path, substr($1, 2))
          } else {
            parents = match($0, /[0-7]/) - 1
            for (i=1; i<=parents+1; i++)
              add($(parents+1+i), i == 1 ? substr($1, parents+1) : $i)
          }
        }
        /^complete$/ { complete=1 }
        END {
          if (!complete) print (overflow && recover ? "overflow" : "skip")
          else if (!stream) for (oid in seen) print oid
        }
      '
      ;;
  esac
}
blob_arguments() {
  blob_args=
  blob_paths=
  blob_literal=
  blob_expression=
  blob_patch=
  blob_pickaxe=
  blob_limits=
  blob_pattern=
  blob_separator=
  shift "$global_count"
  blob_verb=$1; shift
  case $blob_verb in
    merge-tree)
      [ "$1" != --trivial-merge ] || shift
      [ "$#" = 3 ] || return 1
      for tree do
        case $tree in ''|-*|^*|*..*|*:*|*^@*|*^!*|*^-*) return 1 ;; esac
      done
      blob_args="$3
$1
$2"
      return 0 ;;
    show)
      # A path-history batch also serves repeated show rev:path reads from loops.
      [ "$#" = 1 ] || return 1
      case $1 in -*|:*) return 1 ;; *:*) ;; *) return 1 ;; esac
      blob_expression=$1
      blob_args="HEAD
\${1%%:*}"
      blob_paths=\${1#*:}
      case $blob_paths in
        ./*|../*) blob_paths=":(literal)$blob_paths" ;;
        *) blob_paths=":(top,literal)$blob_paths" ;;
      esac
      blob_literal=1
      return 0 ;;
    blame) blob_patch=1 ;;
    log) ;;
    diff|grep) blob_patch=1 ;;
    *) return 1 ;;
  esac
  while [ "$#" -gt 0 ]; do
    arg=$1; shift
    if [ "$blob_separator" = 1 ]; then
      blob_paths="$blob_paths$arg
"
      continue
    fi
    if [ "$blob_verb" = blame ]; then
      case $arg in --porcelain|--line-porcelain|--incremental|--show-name|--show-number|--show-email|-p|-t|-l|-s|-n|-f|-e) continue ;; esac
    fi
    if [ "$blob_verb" = grep ]; then
      case $arg in
        -e) [ "$#" -gt 0 ] || return 1; shift; blob_pattern=1; continue ;;
        -e?*|--regexp=*) blob_pattern=1; continue ;;
        -n|-i|-I|-v|-w|-l|-L|-q|-h|-H|-G|-E|-F|-P|--all-match|--and|--or|--not|'('|')') continue ;;
        -*) ;;
        *) if [ "$blob_pattern" != 1 ]; then blob_pattern=1; continue; fi ;;
      esac
    fi
    case $arg in
      --) blob_separator=1; continue ;;
      -p|--patch|--stat|--stat=*|--numstat|--patch-with-stat) blob_patch=1; continue ;;
      --no-patch|-s) blob_patch=; continue ;;
      -S|-G)
        [ "$#" -gt 0 ] || return 1
        shift; blob_pickaxe=1; continue ;;
      -S?*|-G?*) blob_pickaxe=1; continue ;;
      --pickaxe-regex|--pickaxe-all) continue ;;
      --format=*|--pretty=*|--oneline|--color=*|--no-color) continue ;;
      -n|--max-count|--skip)
        [ "$blob_verb" = log ] && [ "$#" -gt 0 ] || return 1
        blob_limits="$blob_limits$arg
$1
"; shift; continue ;;
      --max-count=*|--skip=*|-[0-9]*) blob_limits="$blob_limits$arg
"; continue ;;
      --since|--until|--after|--before)
        [ "$blob_verb" = log ] && [ "$#" -gt 0 ] || return 1
        blob_args="$blob_args$arg
$1
"; shift; continue ;;
      -L)
        [ "$blob_verb" = blame ] && [ "$#" -gt 0 ] || return 1
        shift; continue ;;
      --since=*|--until=*|--after=*|--before=*|--first-parent|--all|--branches|--tags|--remotes|--not|--reverse|--no-merges|--merges)
        [ "$blob_verb" = log ] || return 1 ;;
      -*) return 1 ;;
    esac
    if [ "$blob_verb" = blame ] && [ "$#" = 0 ]; then
      blob_paths=$arg
    else
      blob_args="$blob_args$arg
"
    fi
  done
  # Pickaxe counts matching commits, so limits cannot bound the content scan.
  [ "$blob_pickaxe" = 1 ] || blob_args="$blob_args$blob_limits"
  [ "$blob_patch$blob_pickaxe" != "" ] || return 1
  if [ "$blob_verb" = blame ]; then
    [ -n "$blob_paths" ] || return 1
    blob_paths=":(literal)\${blob_paths%'
'}"
    blob_literal=1
  fi
  [ "$blob_verb" != grep ] || [ -n "$blob_args" ] || return 1
  return 0
}
prepare_content_search() {
  # Pickaxe discovery drops result limits. A zero count needs no blobs.
  if [ "$command" = log ] && [ -n "$log_limit" ] && [ "$log_limit" -eq 0 ] 2>/dev/null; then
    return 0
  fi
  prepare_blobs "$@"
  [ "$?" != 42 ] || run_history_with_miss_handler "$@"
  if [ "$prepared_blobs" = 1 ]; then
    GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL= "$git" "$@"
    finish_content_search "$?"
  fi
}
pace_shared_walk() {
  [ -z "\${OPENCLAW_GIT_LOG_ACTIVE-}" ] && [ ! -e /dev/fd/9 ] || return 0
  run_shared_walk "$@" 9<"$common"
}
run_shared_walk() {
  log_wait=30
  if command -p -v flock >/dev/null 2>&1; then
    command -p flock -x -w "$log_wait" 9 2>/dev/null || return 1
  else
    command -p lockf -s -t "$log_wait" 9 2>/dev/null || return 1
  fi
  export OPENCLAW_GIT_LOG_ACTIVE=1
  if [ "$command" = log ]; then prepare_content_search "$@"; fi
  exec "$git" "$@"
}
shared_blobless_repository() {
  case $log_repository in shared) return 0 ;; other) return 1 ;; esac
  query_repository blobless "$@" && query_repository shared "$@"
}
fetch_missing_blobs() {
  missing=$(query_repository missing_blobs "$@") || return 1
  [ -n "$missing" ] || return 0
  query_repository fetch_blobs "$@" 2>/dev/null
}
prepare_blobs() {
  stream_history=
  recover_history=
  [ "$no_lazy_fetch" != 1 ] || return 0
  case \${GIT_NO_LAZY_FETCH:-} in 1|true|yes|on) return 0 ;; esac
  # Log arguments that are implicit paths retain their native handling.
  [ "$verb" != log ] || [ "$unresolved_revision" != 1 ] || return 0
  # This portable shell helper uses line-delimited arguments and object IDs.
  for arg do case $arg in *'
'*) return 0 ;; esac; done
  blob_arguments "$@" || return 0
  if [ -n "$blob_expression" ]; then
    object=$(query_repository objects "$@" <<EOF
$blob_expression
EOF
    )
    case $object in *' missing'|'') ;; *) return 0 ;; esac
  fi
  shared_blobless_repository "$@" || return 0
  if [ "$blob_verb" = log ] && [ -n "$blob_paths" ]; then
    case $remote_settings in *'
log.follow'*)
      # Implicit follow has the same native contract as unsupported --follow.
      [ "$(query_repository log_follow "$@")" != true ] || return 0 ;;
    esac
  fi
  case $blob_verb in show|merge-tree) ;; *) prepared_blobs=1 ;; esac
  (
    if [ "$blob_verb" = blame ]; then
      if [ -r /proc/uptime ]; then
        read_blame_clock() { IFS=. read -r blame_now fraction < /proc/uptime; }
      else
        read_blame_clock() { blame_now=$(command -p date +%s); }
      fi
      read_blame_clock || return 0
      blame_deadline=$((blame_now + 5))
      blame_timeout=$(command -p -v timeout)
      # Rename detection needs content. Follow deleted-path candidates in the
      # same commits offline first, including earlier names across rename chains.
      while :; do
        paths=$(query_repository history_paths "$@")
        case $paths in skip) return 0 ;; '') break ;; esac
        paths=$(printf '%s\\n%s\\n' "$blob_paths" "$paths" | LC_ALL=C awk '
          NF && !seen[$0]++ {
            if (++count > 2048 || (bytes += length($0) + 1) > 131072) { bounded=1; exit }
            rows[count]=$0
          }
          END { if (bounded) print "skip"; else for (i=1; i<=count; i++) print rows[i] }
        ')
        [ "$paths" != skip ] || return 0
        [ "$paths" != "$blob_paths" ] || break
        blob_paths=$paths
      done
    fi
    if [ "$blob_verb" = log ] && [ "$blob_pickaxe" = 1 ] && [ -n "$blob_paths" ] && [ -z "$custom_exec_path" ]; then
      recover_history=1
    fi
    candidates=$(query_repository history_blobs "$@")
    if [ -z "$candidates" ] && [ "$blob_verb" = blame ]; then
      # An unchanged range still needs its endpoint content. Let Git expand the
      # range, then read the last path change reachable from its positive tip.
      revisions=$(printf %s "$blob_args")
      query_repository revisions "$@" || return 0
      blob_args=$(printf '%s\\n' "$resolved" | awk 'substr($0, 1, 1) != "^" { print; exit }')
      blob_args="$blob_args
-n
1"
      candidates=$(query_repository history_blobs "$@")
    fi
    case $candidates in ''|skip) return 0 ;; overflow) return 42 ;; esac
    missing=$candidates
    missing=$(query_repository missing_blobs "$@")
    [ -n "$missing" ] || return 0
    lock_history_blobs || return 0
    fetch_missing_blobs "$@" || :
  )
}
lock_history_blobs() {
  # Serialize across linked worktrees, then inspect the objects under the lock:
  # overlapping callers fetch only the part not already supplied by the leader.
  lock=$common/openclaw-history-blobs.lock
  attempts=0
  until mkdir "$lock" 2>/dev/null; do
    attempts=$((attempts + 1))
    [ "$attempts" -lt 300 ] || return 1
    # A large live batch may exceed thirty seconds; do not start lazy fetches
    # beside it. An ownerless lock stops waiting after thirty seconds.
    if read -r owner 2>/dev/null < "$lock/pid"; then
      if kill -0 "$owner" 2>/dev/null; then
        attempts=0
      else
        rm -f "$lock/pid"
        rmdir "$lock" 2>/dev/null && continue
      fi
    fi
    sleep 0.1
  done
  trap 'rm -f "$lock/pid"; rmdir "$lock" 2>/dev/null' 0
  trap 'exit 1' HUP INT TERM
  echo $$ > "$lock/pid"
}
prepare_history_on_miss() (
  read_history_value cwd && cd "$value" || return 1
  for key in GIT_DIR GIT_WORK_TREE GIT_IMPLICIT_WORK_TREE GIT_CONFIG_PARAMETERS GIT_ALLOW_PROTOCOL; do
    if [ -f "$history_scratch/$key" ]; then
      read_history_value "$key" || return 1
      export "$key=$value"
    else
      unset "$key"
    fi
  done
  {
    IFS= read -r global_count || return 1
    while IFS= read -r arg; do set -- "$@" "$arg"; done
  } < "$history_scratch/arguments"
  blob_arguments "$@" || return 1
  query_repository shared "$@" || return 1
  stream_history=1
  query_repository history_blobs "$@" > "$history_scratch/candidates" || return 1
  [ "$(tail -n 1 "$history_scratch/candidates")" != skip ] || return 1
  split -a 6 -l 16384 "$history_scratch/candidates" "$history_scratch/batch-" || return 1
  lock_history_blobs || return 1
  for batch in "$history_scratch"/batch-*; do
    [ -f "$batch" ] || return 1
    missing=$(LC_ALL=C sort -u "$batch") || return 1
    fetch_missing_blobs "$@" || return 1
  done
)
save_history_environment() {
  [ -z "$2" ] || printf '%s' "$3" > "$history_scratch/$1"
}
read_history_value() {
  value=$(cat "$history_scratch/$1" && printf '.') || return 1
  value=\${value%.}
}
run_history_with_miss_handler() {
  history_bin=\${0%/*}
  case $history_bin in /*) ;; *) history_bin=$PWD/$history_bin ;; esac
  [ -x "$history_bin/git" ] || return 1
  native_exec_path=$("$git" --exec-path) || return 1
  history_scratch=$(mktemp -d "\${TMPDIR:-/tmp}/openclaw-history.XXXXXXXX") || return 1
  case $history_scratch in /*) ;; *) history_scratch=$PWD/$history_scratch ;; esac
  trap 'rm -rf "$history_scratch"' 0
  trap 'exit 1' HUP INT TERM
  case $history_scratch in *:*) return 1 ;; esac
  printf '%s\\n' "$global_count" "$@" > "$history_scratch/arguments" || return 1
  printf '%s' "$PWD" > "$history_scratch/cwd" || return 1
  printf '%s' "$native_exec_path" > "$history_scratch/exec-path" || return 1
  printf '%s' "$PATH" > "$history_scratch/path" || return 1
  save_history_environment GIT_DIR "\${GIT_DIR+x}" "\${GIT_DIR-}" || return 1
  save_history_environment GIT_WORK_TREE "\${GIT_WORK_TREE+x}" "\${GIT_WORK_TREE-}" || return 1
  save_history_environment GIT_IMPLICIT_WORK_TREE "\${GIT_IMPLICIT_WORK_TREE+x}" "\${GIT_IMPLICIT_WORK_TREE-}" || return 1
  save_history_environment GIT_CONFIG_PARAMETERS "\${GIT_CONFIG_PARAMETERS+x}" "\${GIT_CONFIG_PARAMETERS-}" || return 1
  save_history_environment GIT_ALLOW_PROTOCOL "\${GIT_ALLOW_PROTOCOL+x}" "\${GIT_ALLOW_PROTOCOL-}" || return 1
  ln -s "$history_bin/git" "$history_scratch/git" || return 1
  GIT_EXEC_PATH=$history_scratch PATH=$native_exec_path:$PATH \\
    GIT_ALLOW_PROTOCOL= "$git" "$@"
  finish_content_search "$?"
}
is_lazy_blob_fetch() {
  case $#:\${10:-} in 9:|10:--quiet) ;; *) return 1 ;; esac
  case $1:$2:$3:$5:$6:$7:$8:$9 in
    -c:fetch.negotiationAlgorithm=noop:fetch:--no-tags:--no-write-fetch-head:--recurse-submodules=no:--filter=blob:none:--stdin) return 0 ;;
    *) return 1 ;;
  esac
}
filter_local_prefetch() {
  [ "\${#chunk}" -le 131072 ] || return 1
  format=$("$git" rev-parse --show-object-format 2>/dev/null) || return 1
  case $format in sha1) width=40 ;; sha256) width=64 ;; *) return 1 ;; esac
  probes=$(printf '%s' "$chunk" | LC_ALL=C command -p awk -v width="$width" '
    NR > 2048 || length($0) != width || /[^0-9a-f]/ { exit 1 }
    { print "--disambiguate=" $0 }
  ') || return 1
  [ -n "$probes" ] || return 1
  # Full hex IDs avoid fetching missing cat-file inputs on older Git or
  # expanding trees in rev-list. A full SHA-256 batch can exceed ARG_MAX.
  present=$(printf '%s\\n' "$probes" | GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL= command -p xargs -n 256 "$git" rev-parse 2>/dev/null) || return 1
  if [ -n "$present" ]; then
    checked=$(printf '%s\\n' "$present" | GIT_NO_REPLACE_OBJECTS=1 GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL= "$git" cat-file --batch-check='%(objectname) %(objecttype)' 2>/dev/null) || return 1
    expected=$(printf '%s\\n' "$present" | LC_ALL=C command -p awk '{ print $0, "blob" }') || return 1
    [ "$checked" = "$expected" ] || return 1
  fi
  printf '%s\\n--\\n%s' "$present" "$chunk" | LC_ALL=C command -p awk '
    $0 == "--" { checking=1; next }
    checking { if (!seen[$0]) print; next }
    { seen[$0]=1 }
  '
}
handle_prefetch_git() {
  common=$GIT_EXEC_PATH/.common-$PPID
  PATH=\${PATH#"$GIT_EXEC_PATH":}
  unset GIT_EXEC_PATH
  if is_lazy_blob_fetch "$@" && [ -L "$common" ]; then
    chunk=$(
      count=0
      while [ "$count" -le 2048 ] && IFS= read -r oid; do
        printf '%s\\n' "$oid"
        count=$((count + 1))
      done
      printf .
    ) || exit 1
    chunk=\${chunk%.}
    if missing=$(filter_local_prefetch); then
      [ -n "$missing" ] || exit 0
      # Git can walk every ref to check connectivity. Only wait after consuming the batch.
      printf '%s\\n' "$missing" | {
        command=fetch
        pace_shared_walk "$@"
        exec "$git" "$@"
      }
      exit $?
    fi
    { printf '%s' "$chunk"; command -p cat; } | "$git" "$@"
    exit $?
  fi
  exec "$git" "$@"
}
handle_history_fetch() {
  history_scratch=$GIT_EXEC_PATH
  read_history_value exec-path || exit 1
  GIT_EXEC_PATH=$value
  read_history_value path || exit 1
  PATH=$value
  export GIT_EXEC_PATH PATH
  if is_lazy_blob_fetch "$@"; then
    if mkdir "$history_scratch/attempted" 2>/dev/null; then
      cat > "$history_scratch/request" || exit 1
      prepare_history_on_miss
      missing=$(cat "$history_scratch/request") || exit 1
      global_count=0
      if pending=$(query_repository missing_blobs) && [ -z "$pending" ]; then exit 0; fi
    fi
    exit 1
  fi
  exec "$git" "$@"
}
case $0 in
  */openclaw-history.????????/git)
    if [ "$0" = "\${GIT_EXEC_PATH:-}/git" ]; then handle_history_fetch "$@"; fi ;;
esac

append_revision_roots() {
  arg=$1
  traverse=
  case \${arg%%:*} in
    *...*) left=\${arg%%...*}; right=\${arg#*...}; traverse=1 ;;
    *..*) left=\${arg%%..*}; right=\${arg#*..} ;;
    *) left=$arg; right= ;;
  esac
  for revision in "$left" "$right"; do
    revision=\${revision#^}
    # Plain endpoints print IDs; three-dot ranges traverse both endpoints.
    if [ "$verb" = rev-parse ]; then
      case $revision in *:*|*^*|*~*) ;; *) [ "$traverse" = 1 ] || continue ;; esac
    fi
    revision=\${revision%%:*}
    revision=\${revision%%[~^]*}
    case $revision in '') continue ;; *[[:space:]]*) unresolved_revision=1; continue ;; esac
    revisions="$revisions$revision
"
  done
}
revision_roots() {
  revisions=
  revision_separator=
  shift "$global_count"
  verb=$1; shift
  [ "$verb" != merge-tree ] || return 0
  if [ "$verb" = grep ]; then
    # Its first positional argument is a pattern, not a revision.
    return
  fi
  while [ "$#" -gt 0 ]; do
    arg=$1; shift
    # Strip common no-argument diff flags from a clustered pickaxe option.
    case $verb:$arg in
      log:-[abmpPrRsuwWz]*[GS]*)
        while :; do
          case $arg in
            -[abmpPrRsuwWz]*) arg=-\${arg#-?} ;;
            *) break ;;
          esac
        done ;;
    esac
    case $verb:$arg in
      log:--source) continue ;;
      log:--no-walk|log:--no-walk=*) log_tips=1; continue ;;
      log:--do-walk) log_tips=; continue ;;
      log:--all) wide_walk=1; continue ;;
      log:--stdin) log_direct=1; continue ;;
      log:-[0-9]*) log_limit=\${arg#-}; continue ;;
      log:-n[0-9]*|log:-n[-+][0-9]*) log_limit=\${arg#-n}; continue ;;
      log:--max-count=*) log_limit=\${arg#*=}; continue ;;
      log:-n|log:--max-count)
        [ "$#" -gt 0 ] || break
        log_limit=$1; shift; continue ;;
      log:--) [ "$#" -eq 0 ] || log_filtered=1; break ;;
      log:--decorate-refs|log:--decorate-refs-exclude|log:--ignore-matching-lines|log:-I|log:--skip-to|log:--rotate-to)
        [ "$#" -gt 0 ] && shift; continue ;;
      log:--no-min-parents) log_min_parents=; continue ;;
      log:--no-max-parents) log_max_parents=; continue ;;
      log:--merges) log_min_parents=1; continue ;;
      log:--min-parents=*)
        if [ "\${arg#*=}" -le 0 ] 2>/dev/null; then log_min_parents=; else log_min_parents=1; fi
        continue ;;
      log:--no-merges) log_max_parents=1; continue ;;
      log:--max-parents=*)
        if [ "\${arg#*=}" -lt 0 ] 2>/dev/null; then log_max_parents=; else log_max_parents=1; fi
        continue ;;
      log:--since-as-filter|log:--since-as-filter=*|log:--until|log:--until=*|log:--before|log:--before=*) log_filtered=1 ;;
      log:--grep|log:--grep=*|log:--author|log:--author=*|log:--committer|log:--committer=*|log:-G*|log:-S*) log_filtered=1 ;;
      checkout:-b|checkout:-B|switch:-c|switch:-C|merge:-m|merge:-F|cherry-pick:-m|revert:-m|show:-n|rev-list:-n)
        [ "$#" -gt 0 ] && shift; continue ;;
      cat-file:blob|cat-file:tree|cat-file:commit|cat-file:tag) continue ;;
      rev-parse:--sq-quote|rev-parse:--parseopt|diff:--no-index|archive:--remote|archive:--remote=*) revisions=; return ;;
      archive:--format|ls-tree:--format|format-patch:-o|format-patch:--cc) [ "$#" -gt 0 ] && shift; continue ;;
      restore:-S|merge:-S|rebase:-S|cherry-pick:-S|revert:-S) continue ;;
    esac
    case $arg in
      --) break ;;
      --source|--onto) [ "$#" -gt 0 ] || break; arg=$1; shift ;;
      --source=*|--onto=*) arg=\${arg#*=} ;;
      -s)
        if [ "$verb" != restore ]; then
          case $verb in merge|rebase) [ "$#" -gt 0 ] && shift ;; esac
          continue
        fi
        [ "$#" -gt 0 ] || break; arg=$1; shift ;;
      -s*) [ "$verb" = restore ] || continue; arg=\${arg#-s} ;;
      --grep|--grep-reflog|--author|--committer|--since|--since-as-filter|--until|--after|--before|--max-count|--max-count-oldest|--max-age|--min-age|--skip|--output|--output-directory|--path|--pathspec-from-file|--date|--encoding|--diff-filter|--find-object|--strategy|--strategy-option|--message|--file|--mainline|--glob|--exclude|--exclude-hidden|--create|--force-create|--conflict|--contents|--ignore-revs-file|--default|--git-path|--resolve-git-dir|--exec|--into-name|--subject-prefix|--signature|--signature-file|--suffix|--to|--in-reply-to|--add-header|--prefix|--src-prefix|--dst-prefix|--line-prefix|--anchored|--word-diff-regex|-G|-S|-L|-O|-X|--orphan)
        [ "$#" -gt 0 ] && shift; continue ;;
      -*) continue ;;
      *) [ "$verb" != restore ] || continue ;;
    esac
    if [ "$verb" = rev-parse ]; then
      revisions="$revisions$revision_separator$arg"
      revision_separator='
'
    else
      append_revision_roots "$arg"
    fi
  done
}
prepare_roots() {
  missing=
  [ -n "$revisions" ] || return 0
  # Inspect raw types so present blob/tree arguments remain ordinary content reads.
  objects=$(query_repository objects "$@" <<EOF
$revisions
EOF
  ) || return 0
  while read -r revision kind; do
    [ "$kind" = missing ] || continue
    oid=$(query_repository resolve "$@") || { unresolved_revision=1; continue; }
    if [ -z "$missing" ]; then
      shared_blobless_repository "$@" || return 0
      missing=$oid
    else
      missing="$missing
$oid"
    fi
  done <<EOF
$objects
EOF
  [ -n "$missing" ] || return 0
  if query_repository fetch "$@"; then
    case $verb in checkout|switch) prepare_checkout_blobs "$@" ;; esac
    return 0
  fi
  echo 'OpenClaw: could not fetch the requested object from origin with history negotiation; command not run. Fetch it explicitly from the remote that owns it, then retry.' >&2
  return 1
}
prepare_commits() {
  revision_marker=
  unresolved_revision=
  [ "$log_repository" != shared ] || revision_roots "$@"
  [ "$no_lazy_fetch" != 1 ] || return 0
  case \${GIT_NO_LAZY_FETCH:-} in 1|true|yes|on) return 0 ;; esac
  [ "$log_repository" = shared ] || revision_roots "$@"
  if [ "$verb" = grep ] && blob_arguments "$@"; then
    while IFS= read -r arg; do append_revision_roots "$arg"; done <<EOF
$blob_args
EOF
  fi
  [ "$verb" = rev-parse ] || { prepare_roots "$@"; return $?; }
  [ -n "$revisions" ] || return 0
  query_repository revisions "$@" && return 0
  expressions=$revisions
  while IFS= read -r revision; do
    query_repository revision "$@" && continue
    expression=$revision
    revisions=
    append_revision_roots "$expression"
    prepare_roots "$@" || return 1
    [ -n "$missing" ] || break
    revision=$expression
    query_repository revision "$@" || break
  done <<EOF
$expressions
EOF
}
two_object_diff_stat() {
  [ "$command" = diff ] || return 1
  shift "$global_count"
  [ "$#" = 4 ] && [ "$2" = --stat ] && is_full_object_id "$3" && is_full_object_id "$4"
}
zero_context_show() {
  [ "$command" = show ] || return 1
  shift "$global_count"
  shift
  # Only opt in a single full object ID with an explicit zero-context patch.
  # Unknown options may consume the next argument or suppress the patch.
  show_zero=
  show_oid=
  for arg do
    case $arg in
      -U0|--unified=0) show_zero=1 ;;
      --format=*|--pretty=*|--no-color|-p|--patch) ;;
      *)
        [ -z "$show_oid" ] && is_full_object_id "$arg" || return 1
        show_oid=1 ;;
    esac
  done
  [ "$show_zero$show_oid" = 11 ]
}
detached_target() {
  shift "$global_count"
  [ "$#" = 3 ] || return 1
  case $1:$2 in (checkout:--detach|switch:--detach|switch:-d) ;; (*) return 1 ;; esac
  is_full_object_id "$3" || return 1
  checkout_target=$3
}
branch_start() {
  shift "$global_count"
  [ "$#" = 4 ] || return 1
  case $1:$2 in
    switch:-c|switch:--create|checkout:-b) ;;
    *) return 1 ;;
  esac
  case $3 in ''|-*) return 1 ;; esac
  case $4 in ''|-*|HEAD|@) return 1 ;; esac
  branch_name=$3 branch_tip=$4 revision=$4^{commit}
}
prepare_checkout_blobs() {
  [ -z "\${GIT_NO_LAZY_FETCH:-}" ] || return 0
  detached_target "$@" && [ "$checkout_target" = "$missing" ] || return 0
  missing=$(query_repository checkout_blobs "$@") || return 0
  [ -n "$missing" ] || return 0
  missing=$(query_repository missing_blobs "$@") || return 0
  [ -n "$missing" ] || return 0
  query_repository fetch_checkout_blobs "$@" 2>/dev/null || :
}
check_shared_shallow() {
  # Both the primary checkout and its linked worktrees share this shallow file.
  if query_repository shared "$@"; then
    echo 'OpenClaw: shallow-changing fetch/pull would alter history shared by linked worktrees; command not run. Fetch without shallow options for new tips. For older history, use gh api repos/<owner>/<repo>/commits/<sha> or gh api repos/<owner>/<repo>/compare/<base>...<head>; for local history, ask the operator to repair the managed base with openclaw doctor --fix, then retry git log.' >&2
    return 1
  fi
}
fetch_defaults() {
  if [ "$prepared_show_fetch" = 1 ] ||
      { query_repository blobless "$@" && query_repository shared "$@"; }; then
    if [ "$unfiltered_fetch" = 1 ]; then
      echo 'OpenClaw: unfiltered fetch would add ordinary packs to the shared partial clone; command not run. Fetch with --filter=blob:none instead.' >&2
      return 1
    fi
    query_repository register_remotes "$@" || return 1
    # Git can walk all refs for an object ID or a ref update even with an inherited filter.
    if [ "$command" = fetch ] && [ "$single_remote" = 1 ] && [ -n "$explicit_filter$fetch_history" ] &&
        [ -z "$fetch_stdin$ref_walk" ]; then
      ref_walk=1
    fi
  elif [ "$command" = pull ]; then
    return 0
  elif [ "$(query_repository projection "$@")" = true ]; then
    [ "$multiple_fetch" = 1 ] && return 0
    [ "$shallow_change" = 1 ] || fetch_depth=64
    [ "$explicit_filter" = 1 ] || fetch_filter=blob:none
  elif [ "$filter_fetch" = 1 ] && [ "$explicit_filter" != 1 ] && query_repository blobless "$@"; then
    fetch_filter=blob:none
  fi
}
finish_content_search() {
  [ "$1" = 0 ] && exit 0
  [ "$blob_verb" = grep ] && [ "$1" = 1 ] && exit 1
  echo 'OpenClaw: content search could not finish within the shared partial-clone blob budget; command stopped without lazy fetching. Add a narrower pathspec after --, use git grep on specific revisions, or set a --since bound (a revision range for blame), then retry.' >&2
  exit 2
}
prepare_prefetch_helpers() {
  native_exec_path=$("$git" --exec-path) || return 1
  case $native_exec_path in /|*:*) return 1 ;; /*) ;; *) return 1 ;; esac
  helper_dir=$(command -p mktemp -d "\${TMPDIR:-/tmp}/openclaw-prefetch.XXXXXXXX") || return 1
  trap 'command -p rm -rf -- "$helper_dir"' 0
  trap 'exit 1' HUP INT TERM
  case $helper_dir in *:*) return 1 ;; /*) ;; *) return 1 ;; esac
  if [ -d "$native_exec_path" ]; then
    command -p ln -s "$native_exec_path"/* "$helper_dir/" || return 1
    if [ -L "$helper_dir/git" ]; then command -p rm "$helper_dir/git" || return 1; fi
  fi
  command -p ln -s "$0" "$helper_dir/git"
}
check_local_prefetch() {
  [ -z "$custom_exec_path$no_lazy_fetch\${GIT_EXEC_PATH-}\${GIT_NO_LAZY_FETCH-}" ] || return 0
  case $0 in /*/git) ;; *) return 0 ;; esac
  shared_blobless_repository "$@" || return 0
  if [ "$command" = commit ]; then
    hook=$(query_repository pre_commit_hook "$@") && [ -f "$hook" ] && [ -x "$hook" ] || return 0
  fi
  if prepare_prefetch_helpers; then
    GIT_EXEC_PATH=$helper_dir PATH=$native_exec_path:$PATH \\
      /bin/sh -c '
        command -p ln -s "$1" "$GIT_EXEC_PATH/.common-$$" 2>/dev/null || :
        shift
        exec "$@"
      ' sh "$common" "$git" "$@"
  else
    "$git" "$@"
  fi
  exit "$?"
}
worktree_destination() {
  case $global_count:$1 in 0:*) worktree_base= ;; 2:-C) worktree_base=$2 ;; *) return 1 ;; esac
  [ -z "\${GIT_DIR-}\${GIT_WORK_TREE-}\${GIT_COMMON_DIR-}\${GIT_INDEX_FILE-}\${GIT_ATTR_SOURCE-}\${GIT_LITERAL_PATHSPECS-}\${GIT_CONFIG-}" ] || return 1
  shift "$((global_count + 1))"
  [ "\${1-}" = add ] || return 1
  shift
  worktree_path=
  worktree_quiet=
  worktree_target=
  worktree_operands=0
  while [ "$#" -gt 0 ]; do
    case $1 in
      -q|--quiet) worktree_quiet=--quiet ;;
      -f|--force|--track|--no-track) ;;
      -d|--detach) worktree_target=\${worktree_target:-HEAD} ;;
      -b|-B) [ "$#" -ge 2 ] || return 1; worktree_target=\${worktree_target:-HEAD}; shift ;;
      ''|-*) return 1 ;;
      *)
        worktree_operands=$((worktree_operands + 1))
        if [ "$worktree_operands" -gt 1 ]; then worktree_target=$1; else worktree_path=\${1%/}; fi ;;
    esac
    shift
  done
  case $worktree_operands:$worktree_path in 1:?*|2:?*) ;; *) return 1 ;; esac
  [ -n "$worktree_target" ] || return 1
  case $worktree_path in /*) ;; *) worktree_path=\${worktree_base:-.}/$worktree_path ;; esac
  case $worktree_path in /*) ;; *) worktree_path=$PWD/$worktree_path ;; esac
  [ ! -e "$worktree_path" ] && [ ! -L "$worktree_path" ]
}
worktree_template() {
  command -p -v btrfs >/dev/null 2>&1 || return 1
  common=$(query_repository common "$@") && [ -d "$common/worktrees" ] || return 1
  hooks=$(query_repository hooks "$@") && [ ! -x "$hooks/post-checkout" ] && [ ! -x "$hooks/post-index-change" ] || return 1
  hooks_setting=$(query_repository hooks_setting "$@")
  case $hooks_setting in
    ''|/*) ;;
    .*|*/.*) return 1 ;;
    *) target_hooks=$(query_repository target_hooks "$@") && [ -z "$target_hooks" ] || return 1 ;;
  esac
  template_name=$(
    cd "$common/worktrees" 2>/dev/null || exit 1
    command -p ls -t $(command -p grep -l '/\\.templates/[0-9a-f-]*/\\.git$' */gitdir 2>/dev/null | command -p sed 's/gitdir$/index/') 2>/dev/null |
      command -p head -n 1
  )
  case $template_name in ?*/index) ;; *) return 1 ;; esac
  template_index=$common/worktrees/$template_name
  template=$(command -p cat "\${template_index%/index}/gitdir" 2>/dev/null) || return 1
  template=\${template%/.git}
  case $(command -p stat -f -c %T "$template" 2>/dev/null):$(command -p stat -c %i "$template" 2>/dev/null) in
    btrfs:256) ;; *) return 1 ;;
  esac
  [ ! -s "$common/info/attributes" ] || return 1
  for attributes in GIT_ATTR_GLOBAL GIT_ATTR_SYSTEM; do
    attributes=$("$git" -C "$template" var "$attributes" 2>/dev/null)
    case $?:$attributes in 0:?*) [ ! -s "$attributes" ] || return 1 ;; 1:) ;; *) return 1 ;; esac
  done
  template_settings=$(query_repository checkout_settings "$@"; global_count=2; query_repository checkout_settings -C "$template")
  case $template_settings in
    '') ;;
    *core.*|*hook.*|*includeif.*) return 1 ;;
    *)
      "$git" -C "$template" grep --cached -q 'filter=' -- ':(glob)**/.gitattributes' 2>/dev/null
      [ "$?" = 1 ] || return 1 ;;
  esac
  ! "$git" -C "$template" ls-files --eol -- ':(attr:!eol)' ':(attr:-eol)' 2>/dev/null | command -p grep -Eq '^i/lf +w/(crlf|mixed)'
}
worktree_git() {
  "$git" -C "$worktree_path" --git-dir="$worktree_path/.git" --work-tree="$worktree_path" "$@"
}
compatible_worktree() {
  template_access=$(command -p ls -ldn "$template" | command -p awk '{ print $1, $3, $4 }')
  worktree_access=$(command -p ls -ldn "$worktree_path" | command -p awk '{ print $1, $3, $4 }')
  case $template_access in *+*) return 1 ;; "$worktree_access") ;; *) return 1 ;; esac
  worktree_git diff-index --cached --quiet HEAD -- ':(glob)**/.gitattributes' 2>/dev/null
}
fill_worktree() {
  worktree_index=$(worktree_git rev-parse --path-format=absolute --git-path index) || return 1
  if command -p cp "$template_index" "$worktree_index" 2>/dev/null && compatible_worktree &&
      command -p btrfs subvolume snapshot "$template" "$worktree_snapshot" >/dev/null 2>&1 &&
      [ ! -e "$template_index.lock" ] && command -p cmp -s "$template_index" "$worktree_index" &&
      command -p rm -f "$worktree_snapshot/.git" &&
      command -p cp "$worktree_path/.git" "$worktree_snapshot/.git" &&
      command -p rm "$worktree_path/.git" && command -p rmdir "$worktree_path" &&
      command -p mv "$worktree_snapshot" "$worktree_path"; then
    return 0
  fi
  if [ ! -e "$worktree_path/.git" ] && [ -f "$worktree_snapshot/.git" ]; then
    command -p mkdir -p "$worktree_path" && command -p cp "$worktree_snapshot/.git" "$worktree_path/.git"
  fi
  command -p rm -f "$worktree_index"
  return 1
}
discard_worktree() {
  command -p rm -rf -- "$worktree_snapshot"
  [ -n "$worktree_added" ] || return 0
  command -p rm -rf -- "$worktree_path"
  "$git" -C "$common" worktree remove --force "$worktree_path" >/dev/null 2>&1
}
add_worktree() {
  worktree_destination "$@" && worktree_template "$@" || return 0
  prefix_count=$((global_count + 2))
  tail_count=$(($# - prefix_count))
  while [ "$prefix_count" -gt 0 ]; do
    set -- "$@" "$1"; shift; prefix_count=$((prefix_count - 1))
  done
  set -- "$@" --no-checkout
  while [ "$tail_count" -gt 0 ]; do
    set -- "$@" "$1"; shift; tail_count=$((tail_count - 1))
  done
  worktree_added=
  worktree_snapshot=$worktree_path.openclaw-$$
  [ ! -e "$worktree_snapshot" ] || exit 1
  trap discard_worktree 0
  worktree_stopped=
  trap 'worktree_stopped=1' HUP INT TERM
  "$git" "$@" || exit "$?"
  worktree_added=1
  trap 'exit 1' HUP INT TERM
  [ -z "$worktree_stopped" ] || exit 1
  worktree_filled=
  if fill_worktree; then worktree_filled=1; fi
  worktree_git reset --hard --no-recurse-submodules $worktree_quiet || exit "$?"
  [ -z "$worktree_filled" ] || worktree_git clean -ffdxq || exit "$?"
  worktree_added=
  exit 0
}
case $0 in
  */openclaw-prefetch.????????/git)
    if [ "$0" = "\${GIT_EXEC_PATH-}/git" ]; then handle_prefetch_git "$@"; fi ;;
esac
prepared_show_fetch=
case \${OPENCLAW_GIT_LOG_ACTIVE-} in
  show:*)
    show_pid=\${OPENCLAW_GIT_LOG_ACTIVE#show:}
    unset OPENCLAW_GIT_LOG_ACTIVE
    if [ "$show_pid:\${4-}" = "\${PPID:-0}:origin" ] && is_lazy_blob_fetch "$@"; then prepared_show_fetch=1; fi ;;
esac
if ! is_probe "$@"; then
  if [ "$prepare_history" = 1 ] || [ "$command" = bundle ]; then
    log_repository=
    wide_walk=
    log_direct=
    log_limit=
    log_filtered=
    log_min_parents=
    log_max_parents=
    log_tips=
    if detached_target "$@" && query_repository detached_move "$@"; then wide_walk=1; fi
    if [ "$command" = log ] || [ "$command" = bundle ] || [ "$wide_walk" = 1 ] ||
        zero_context_show "$@" || two_object_diff_stat "$@"; then
      if shared_blobless_repository "$@"; then
        log_repository=shared
        before_pack_defaults=$#
        ${SHARED_PACK_DEFAULTS}
        global_count=$((global_count + $# - before_pack_defaults))
      else
        log_repository=other
      fi
    fi
    if [ "$command" = bundle ]; then
      verb=bundle
      wide_walk=1
    else
      prepare_commits "$@" || exit 2
    fi
    # Preparation may have fetched the start commit. Leave unknown names to Git without waiting.
    if branch_start "$@" && query_repository branch_move "$@" &&
        shared_blobless_repository "$@" && query_repository branch_destination "$@"; then
      ${SHARED_PACK_DEFAULTS}
      pace_shared_walk "$@"
    fi
    if [ -n "$log_limit" ] && [ "$log_limit" -ge 0 ] 2>/dev/null; then
      if [ -z "$log_filtered$log_min_parents$log_max_parents" ] || [ "$log_limit" -eq 0 ]; then log_direct=1; fi
    fi
    if [ "$log_repository" = shared ] && [ "$wide_walk" = 1 ] &&
        [ -z "$log_tips$log_direct" ]; then
      pace_shared_walk "$@"
    fi
    case $verb in log|blame|show|diff|merge-tree|grep) prepare_content_search "$@" ;; esac
  fi
  if [ "$command" = worktree ]; then add_worktree "$@"; fi
  case $command in commit|rebase|merge) check_local_prefetch "$@" ;; esac
  if [ "$projection_fetch" = 1 ]; then fetch_defaults "$@" || exit 2; fi
  if [ "$shallow_change" = 1 ] || [ -n "$fetch_depth" ]; then
    check_shared_shallow "$@" || exit 2
  fi
  if [ -n "$fetch_filter$fetch_depth$bundle_fetch" ]; then
    prefix_count=$((global_count + 1))
    if [ "$bundle_fetch" = 1 ]; then
      prefix_count=$#
      [ -z "$fetch_separator" ] || prefix_count=$((fetch_separator - 1))
    fi
    tail_count=$(($# - prefix_count))
    while [ "$prefix_count" -gt 0 ]; do
      set -- "$@" "$1"; shift; prefix_count=$((prefix_count - 1))
    done
    [ -z "$fetch_filter" ] || set -- "$@" "--filter=$fetch_filter"
    [ -z "$fetch_depth" ] || set -- "$@" "--depth=$fetch_depth"
    [ "$bundle_fetch" != 1 ] || set -- "$@" --no-filter
    while [ "$tail_count" -gt 0 ]; do
      set -- "$@" "$1"; shift; tail_count=$((tail_count - 1))
    done
  fi
  if [ "$ref_walk" = bundle ]; then
    ${SHARED_PACK_DEFAULTS}
    pace_shared_walk "$@"
  elif [ "$ref_walk" = 1 ]; then
    if [ "$command" = fetch ] || { query_repository blobless "$@" && query_repository shared "$@"; }; then
      pace_shared_walk "$@"
    fi
  fi
  if [ "$command:$log_repository" = show:shared ] && [ -z "\${OPENCLAW_GIT_LOG_ACTIVE-}" ]; then
    origin_promisor=\${remote_settings##*"
remote.origin.promisor "}
    origin_filter=\${remote_settings##*"
remote.origin.partialclonefilter "}
    case $origin_promisor:$origin_filter in true"
"*:blob:none"
"*)
      case $remote_settings in *'
diff.submodule '*) ;;
        *) export OPENCLAW_GIT_LOG_ACTIVE=show:$$ ;;
      esac ;;
    esac
  fi
  exec "$git" "$@"
fi
# Older Git ignores GIT_NO_LAZY_FETCH; transport denial still keeps probes offline.
GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL= "$git" "$@"
result=$?
if [ "$result" -ne 0 ] && { [ "$result" -ne 1 ] || [ "$probe_kind" != ancestor ]; }; then
  echo 'OpenClaw: Git probe ran offline. If the commit is missing, fetch explicitly with a known local common tip: git fetch origin <sha> --negotiation-tip=origin/main; or use gh api repos/<owner>/<repo>/commits/<sha> (compare/<base>...<head> for ancestry). Then retry. Content reads such as git show still hydrate blobs normally.' >&2
fi
exit "$result"
`;
