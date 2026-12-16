#!/bin/bash


can_refresh_stopped_gateway() {

    if "$1" gateway install --stage-only --update-executor check </dev/null >/dev/null 2>&1; then
        return 0
    fi
    printf "Leaving the stopped Gateway's service files unchanged. Check them with: %q gateway status --deep\n" "$1" >&2
    return 1
}

validate_git_checkout() {
    local repo_dir="$1"
    if [[ ! -e "$repo_dir/.git" ]]; then
        [[ ! -d "$repo_dir" || -z "$(ls -A "$repo_dir" 2>/dev/null || true)" ]] && return 0
        installer_error "Git install dir exists but is not a git repo: ${repo_dir}. Choose the checkout root containing .git or a new empty directory, then retry."
        return 1
    fi


    if git --git-dir="$repo_dir/.git" --work-tree="$repo_dir" rev-parse --verify --quiet 'HEAD^{commit}' >/dev/null 2>&1; then
        return 0
    fi
    installer_error "Git checkout has no commit: ${repo_dir}. Move or remove this incomplete checkout, then retry."
    return 1
}

detect_downloader() {
    if command -v curl &> /dev/null; then
        DOWNLOADER="curl"
        return 0
    fi
    if command -v wget &> /dev/null; then
        DOWNLOADER="wget"
        return 0
    fi
    installer_error "Missing downloader (curl or wget required)"
    exit 1
}

download_file() {
    local url="$1"
    local output="$2"
    local redirect_mode="${3:-follow}"
    if [[ -z "$DOWNLOADER" ]]; then
        detect_downloader
    fi
    if [[ "$DOWNLOADER" == "curl" ]]; then
        if [[ "$redirect_mode" == "deny" ]]; then
            curl -fsSL --max-redirs 0 --proto '=https' --tlsv1.2 \
                --connect-timeout "$UPDATE_NETWORK_TIMEOUT_SECONDS" \
                --speed-limit 1 --speed-time "$UPDATE_NETWORK_TIMEOUT_SECONDS" \
                --retry 3 --retry-delay 1 --retry-connrefused \
                -o "$output" "$url"
            return
        fi

        curl -fsSL --proto '=https' --tlsv1.2 \
            --connect-timeout "$UPDATE_NETWORK_TIMEOUT_SECONDS" \
            --speed-limit 1 --speed-time "$UPDATE_NETWORK_TIMEOUT_SECONDS" \
            --retry 3 --retry-delay 1 --retry-connrefused \
            -o "$output" "$url"
        return
    fi
    if [[ "$redirect_mode" == "deny" ]]; then
        wget -q --max-redirect=0 --https-only --secure-protocol=TLSv1_2 --tries=3 --timeout="$UPDATE_NETWORK_TIMEOUT_SECONDS" -O "$output" "$url"
        return
    fi
    wget -q --https-only --secure-protocol=TLSv1_2 --tries=3 --timeout="$UPDATE_NETWORK_TIMEOUT_SECONDS" -O "$output" "$url"
}

warn_node_security_patch() {
    local version="${1#v}" major minor patch
    [[ "${NODE_SECURITY_WARNING_PRINTED:-0}" != 1 ]] || return 0
    [[ "$version" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+) ]] || return 0
    major="${BASH_REMATCH[1]}" minor="${BASH_REMATCH[2]}" patch="${BASH_REMATCH[3]}"
    if { ((major == 24)) && { ((minor < 22)) || ((minor == 22 && patch < 1)); }; } ||
        { ((major == 26)) && { ((minor < 12)) || ((minor == 12 && patch < 1)); }; }; then
        printf '%s\n' "SECURITY WARNING: Node.js ${version} may trust TLS certificates signed with keys compromised in the October 2026 eMudhra incident. Upgrade to Node 24.22.1+ on the 24.x line or Node 26.12.1+. Continuing with this compatible runtime." >&2
        NODE_SECURITY_WARNING_PRINTED=1
    fi
    return 0
}

node_binary_has_safe_sqlite() {
    local node_bin="$1"
    "$node_bin" -e '
        const { DatabaseSync } = require("node:sqlite");
        const db = new DatabaseSync(":memory:");
        try {
            const value = db.prepare("SELECT sqlite_version() AS version").get()?.version;
            const match = typeof value === "string" ? /^(\d+)\.(\d+)\.(\d+)$/.exec(value) : null;
            const major = Number(match?.[1]);
            const minor = Number(match?.[2]);
            const patch = Number(match?.[3]);
            const safe =
                major > 3 ||
                (major === 3 &&
                    (minor > 51 ||
                        (minor === 51 && patch >= 3) ||
                        (minor === 50 && patch >= 7) ||
                        (minor === 44 && patch >= 6)));
            const text = "a\u0000b\u0000";
            const bytes = Buffer.from(text, "utf8");
            const json = JSON.stringify({ value: text });
            db.exec("CREATE TABLE probe (text_value TEXT, blob_value BLOB, json_value TEXT)");
            db.prepare("INSERT INTO probe VALUES (?, ?, ?)").run(text, bytes, json);
            const row = db.prepare("SELECT text_value, blob_value, json_value FROM probe").get();
            const textSafe = typeof row?.text_value === "string" && row.text_value.length === text.length && Buffer.from(row.text_value, "utf8").equals(bytes);
            const blobSafe = row?.blob_value instanceof Uint8Array && Buffer.from(row.blob_value).equals(bytes);
            const jsonSafe = row?.json_value === json && JSON.parse(row.json_value).value === text;
            if (!textSafe) {
                console.error("Node " + process.versions.node + ": node:sqlite truncates TEXT at embedded NUL (nodejs/node#61954); use 24.16+/26.1+ or a build with the fix");
            } else if (!blobSafe || !jsonSafe) {
                console.error("Node " + process.versions.node + ": node:sqlite NUL round-trip capability check failed; use 24.16+/26.1+ or a build with the fix");
            } else if (!safe) {
                console.error("Node " + process.versions.node + ": SQLite " + value + " is not WAL-reset-safe");
            }
            if (!safe || !textSafe || !blobSafe || !jsonSafe) process.exitCode = 1;
        } finally {
            db.close();
        }
    ' --no-warnings >/dev/null
}

node_binary_sqlite_version() {
    local node_bin="$1"
    local version
    version="$("$node_bin" -e '
        const { DatabaseSync } = require("node:sqlite");
        const db = new DatabaseSync(":memory:");
        try {
            process.stdout.write(String(db.prepare("SELECT sqlite_version() AS version").get()?.version ?? "unknown"));
        } finally {
            db.close();
        }
    ' 2>/dev/null || true)"
    printf '%s\n' "${version:-unavailable}"
}

resolve_npm_config_path() {
    local raw="$1"
    if [[ -z "$raw" || "$raw" == "null" || "$raw" == "undefined" ]]; then
        return 1
    fi
    if [[ "$raw" == \~/* && -n "${HOME:-}" ]]; then
        printf '%s\n' "${HOME}/${raw#"~/"}"
        return 0
    fi
    if [[ "$raw" == "\${HOME}/"* && -n "${HOME:-}" ]]; then
        printf '%s\n' "${HOME}/${raw#"\${HOME}/"}"
        return 0
    fi
    printf '%s\n' "$raw"
}

npm_config_file_has_key() {
    local file="$1"
    local key="$2"
    [[ -f "$file" ]] || return 1
    grep -Eiq "^[[:space:]]*${key}[[:space:]]*=" "$file"
}

npm_command_path() {
    local npm_cmd="$1"
    local npm_path="$npm_cmd"
    if [[ "$npm_path" != */* ]]; then
        npm_path="$(command -v "$npm_cmd" 2>/dev/null)" || return 1
    fi
    if command -v node >/dev/null 2>&1; then
        node -e 'const fs = require("node:fs"); console.log(fs.realpathSync(process.argv[1]));' "$npm_path" 2>/dev/null && return 0
    fi
    printf '%s\n' "$npm_path"
}

npm_builtin_config_path() {
    local npm_cmd="$1"
    local npm_path
    npm_path="$(npm_command_path "$npm_cmd")" || return 1
    local npm_root
    npm_root="$(cd "$(dirname "$npm_path")/.." >/dev/null 2>&1 && pwd -P)" || return 1
    printf '%s\n' "${npm_root}/npmrc"
}

npm_config_has_raw_key() {
    local npm_cmd="$1"
    local key="$2"
    local project_dir="${3:-}"
    local raw=""
    local file=""
    local -a files=()

    if [[ -n "$project_dir" ]]; then
        files+=("${project_dir}/.npmrc")
    fi

    raw="${NPM_CONFIG_USERCONFIG:-${npm_config_userconfig:-}}"
    if [[ -n "$raw" ]]; then
        file="$(resolve_npm_config_path "$raw" 2>/dev/null || true)"
        [[ -n "$file" ]] && files+=("$file")
    elif [[ -n "${HOME:-}" ]]; then
        files+=("${HOME}/.npmrc")
    fi

    raw="${NPM_CONFIG_GLOBALCONFIG:-${npm_config_globalconfig:-}}"
    if [[ -n "$raw" ]]; then
        file="$(resolve_npm_config_path "$raw" 2>/dev/null || true)"
        [[ -n "$file" ]] && files+=("$file")
    fi

    raw="$(env -u NPM_CONFIG_BEFORE -u npm_config_before -u NPM_CONFIG_MIN_RELEASE_AGE -u npm_config_min_release_age -u npm_config_min-release-age "$npm_cmd" config get globalconfig --global 2>/dev/null || true)"
    file="$(resolve_npm_config_path "$raw" 2>/dev/null || true)"
    [[ -n "$file" ]] && files+=("$file")

    file="$(npm_builtin_config_path "$npm_cmd" 2>/dev/null || true)"
    [[ -n "$file" ]] && files+=("$file")

    for file in "${files[@]}"; do
        if npm_config_file_has_key "$file" "$key"; then
            return 0
        fi
    done
    return 1
}

npm_freshness_flag() {
    local npm_cmd="$1"
    local freshness_flag="--min-release-age=0"
    local min_release_age=""
    min_release_age="$(env -u NPM_CONFIG_BEFORE -u npm_config_before "$npm_cmd" config get min-release-age --global 2>/dev/null || true)"
    if npm_config_has_raw_key "$npm_cmd" "min-release-age"; then
        freshness_flag="--min-release-age=0"
    elif [[ -z "$min_release_age" || "$min_release_age" == "null" || "$min_release_age" == "undefined" ]]; then
        local before_value=""
        before_value="$(env -u NPM_CONFIG_MIN_RELEASE_AGE -u npm_config_min_release_age -u npm_config_min-release-age "$npm_cmd" config get before --global 2>/dev/null || true)"
        if [[ -n "$before_value" && "$before_value" != "null" && "$before_value" != "undefined" ]]; then
            freshness_flag="--before=$(date -u '+%Y-%m-%dT%H:%M:%S.000Z')"
        fi
    fi
    printf '%s\n' "$freshness_flag"
}

npm_lifecycle_allow_arg() {
    local npm_cmd="$1" spec="$2" npm_cwd="${3:-$PWD}" exact_identity="${4:-}" version="" output=""
    if ! version="$("$npm_cmd" --version --global 2>/dev/null)"; then
        installer_npm_version_error "$npm_cmd"
        return 1
    fi
    output="$(installer_node - "$version" "$spec" "$npm_cwd" "$exact_identity" <<'NODE'
const path = require("node:path");
const [versionOutput, spec, cwd, exactIdentity] = process.argv.slice(2);
const version = versionOutput.trim().split(/\r?\n/).at(-1) ?? "";
const parsed = version.match(/^[vV]?(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/);
const fail = (message) => { process.stderr.write(`${message}\n`); process.exit(1); };
if (!parsed) fail("Unable to determine npm version; no package changes were made.");
if (+parsed[1] < 12 && (+parsed[1] !== 11 || +parsed[2] < 16)) process.exit(0);
const normalized = spec.trim();
const unaliased = normalized.toLowerCase().startsWith("openclaw@") ? normalized.slice(9).trim() : normalized;
const explicit = (value) => /\.(?:tgz|tar\.gz)$/i.test(value) || value.includes("://") || value.includes("#") || /^(?:file|github|git\+(?:ssh|https|http|file)|npm):/i.test(value);
let identity = !normalized || explicit(normalized) || explicit(unaliased) || /^\.{1,2}(?:[\\/]|$)/.test(unaliased) || path.isAbsolute(normalized) || path.isAbsolute(unaliased) ? unaliased : "openclaw";
const alias = /^npm:/i.test(identity);
if (alias) identity = /^npm:(@[^/]+\/[^@]+|[^@]+?)(?:@.*)?$/i.exec(identity)?.[1] ?? "";
const filePrefix = /^file:/i.test(identity) ? "file:" : "";
const archivePath = identity.slice(filePrefix.length);
const gitShorthand = !/^~[\\/]/.test(identity) && /^[^./@\s:#][^/\s:@#]*\/[^/\s:@#]+(?:#[\s\S]*)?$/.test(identity);
const localArchive = !alias && !gitShorthand && /\.(?:tgz|tar\.gz|tar)$/i.test(archivePath) && (filePrefix || path.isAbsolute(archivePath) || !/^[a-z][a-z0-9+.-]*:/i.test(archivePath));
let absoluteArchive = "";
if (localArchive) {
  const npmPath = process.platform === "win32" ? archivePath.replaceAll("\\", "/") : archivePath;
  // Escape raw paths before URL normalization so literal %, #, and ? retain their identity.
  let fileUrl = `file:${encodeURI(npmPath).replace(/[?#]/g, encodeURIComponent)}`;
  fileUrl = fileUrl.replace(/^file:\/\/(?=[^/])/, "file:/").replace(/^file:\/{1,3}(?=\.\.?(?:\/|$))/, "file:");
  const specPath = decodeURIComponent(new URL(fileUrl).pathname);
  let resolvedPath = decodeURIComponent(new URL(fileUrl, `${require("node:url").pathToFileURL(path.resolve(cwd || process.cwd())).href}/`).pathname);
  if (process.platform === "win32") resolvedPath = resolvedPath.replace(/^\/+([a-z]:\/)/i, "$1");
  absoluteArchive = /^\/~(?:\/|$)/.test(specPath) ? path.resolve(require("node:os").homedir(), specPath.slice(3)) : path.resolve(cwd || process.cwd(), resolvedPath);
}
// Tarballs match the absolute npm resolved identity; directory links accept relative paths.
// Keep the npm 11 comma-path identity: its advisory/strict decision stays npm-owned.
if (absoluteArchive && (+parsed[1] >= 12 || !absoluteArchive.includes(","))) identity = `${filePrefix}${absoluteArchive}`;
else {
  const relative = cwd && path.isAbsolute(identity) ? path.relative(cwd, identity) || "." : "";
  if (relative) identity = path.isAbsolute(relative) || relative === "." || relative === ".." || relative.startsWith(`..${path.sep}`) ? relative : `.${path.sep}${relative}`;
}
if (exactIdentity) identity = exactIdentity;
if (!identity || identity.includes(",")) fail(`npm cannot allow lifecycle scripts for install target '${spec}'; use a package URL or local path without commas.`);
process.stdout.write(`--allow-scripts=${identity}\n`);
NODE
)" || return 1
    printf '%s' "$output"
}

set_pnpm_cmd() {
    PNPM_CMD=("$@")
}

run_pnpm() (
    local repo_dir="$PWD"
    if [[ "${1:-}" == "-C" ]]; then
        repo_dir="$2"
        shift 2
    fi
    cd "$repo_dir" || return 1


    env COREPACK_ENABLE_DOWNLOAD_PROMPT=0 PATH="${PNPM_CMD[0]%/*}:$PATH" \
      NPM_CONFIG_WORKSPACE_DIR="$PWD" npm_config_workspace_dir="$PWD" \
      PNPM_CONFIG_LOCKFILE_DIR="$PWD" pnpm_config_lockfile_dir="$PWD" \
      "${PNPM_CMD[@]}" "$@"
)

should_prefer_offline_pnpm_install() {
    local project_dir="${1:-$PWD}"
    [[ -z "${PNPM_CONFIG_PREFER_OFFLINE+x}" && -z "${pnpm_config_prefer_offline+x}" ]] || return 1
    local configured=""
    configured="$(run_pnpm -C "$project_dir" config get prefer-offline 2>/dev/null)" || return 1
    [[ -z "$configured" || "$configured" == "undefined" || "$configured" == "null" ]]
}



installer_npm_view() {
    installer_npm view "$@" --global --no-json
}

is_published_npm_version() {
    local value="${1:-}"
    [[ "$value" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?(\+[a-zA-Z0-9.-]+)?$ ]] || return 1

    [[ ! "$(to_lowercase_ascii "$value")" =~ \.(tgz|tar|tar\.gz)$ ]]
}

resolve_git_openclaw_ref() {
    local requested="${OPENCLAW_VERSION:-latest}"
    local resolved_version=""
    local beta_channel=0

    # --beta must steer the git ref the same way it steers the npm and Bun engine
    # channels, or a git install silently builds the stable release (or main)
    # despite the user asking for the beta channel. Only the implicit --beta flag
    # falls back to latest/main on a miss; an explicit OPENCLAW_VERSION=beta is a
    # pinned channel ref the user chose and must pass through unchanged. An
    # explicit `--version latest` is a deliberate stable request and is likewise
    # not rewritten to beta (OPENCLAW_VERSION_EXPLICIT set by install.sh).
    if [[ "${USE_BETA:-0}" == "1" && -z "${OPENCLAW_VERSION_EXPLICIT:-}" && ( -z "$requested" || "$requested" == "latest" ) ]]; then
        requested=beta
        beta_channel=1
    fi

    case "$requested" in
        ""|latest|next|beta)
            resolved_version="$(installer_npm_view "openclaw" "dist-tags.${requested:-latest}" 2>/dev/null || true)"
            if [[ "$beta_channel" == "1" ]] && ! is_published_npm_version "$resolved_version"; then
                # Documented channel contract: --beta is "beta if available,
                # else latest" — the same fallback the npm and Bun engine
                # channels apply. Never hand checkout the literal "beta": no
                # such git ref exists, so the install would fail outright.
                resolved_version="$(installer_npm_view "openclaw" "dist-tags.latest" 2>/dev/null || true)"
                if is_published_npm_version "$resolved_version"; then
                    # Report the selection, not the install target: a dirty
                    # existing checkout skips the update, so "falling back"
                    # would overpromise the stable release being installed.
                    printf 'Warning: could not resolve the beta release tag; selecting the latest stable release.\n' >&2
                fi
            fi
            if is_published_npm_version "$resolved_version"; then
                echo "v${resolved_version}"
            elif [[ -n "${1:-}" ]]; then
                installer_error "Could not find the requested OpenClaw release. Check your connection or specify a Git commit with --version." >&2
                return 1
            elif [[ -z "$requested" || "$requested" == "latest" || "$beta_channel" == "1" ]]; then
                # npm is not installed yet (or the registry lookup failed): a
                # git install has no release tag to pin. Surface the failed
                # lookup instead of silently checking out unreleased main, and
                # tell the user how to get back onto a release (install
                # Node/npm and retry, or pass a known release tag with
                # --version). The resolver only reports which ref it selects;
                # the installer states the resulting target (unreleased main)
                # only where the checkout decision actually applies it, so a
                # dirty existing checkout that skips the update is not
                # misdescribed as installing unreleased code.
                printf 'Warning: could not resolve the %s release tag (npm registry lookup failed); selecting the main branch. To install a release instead, install Node.js/npm and retry, or rerun with --version <release-tag>.\n' "${requested:-latest}" >&2
                echo "main"
            else
                echo "$requested"
            fi
            return 0
            ;;
        [0-9]*.[0-9]*.[0-9]*)
            echo "v${requested}"
            return 0
            ;;
        *)
            echo "$requested"
            return 0
            ;;
    esac
}

verify_git_rebase_recovery() {
    local repo_dir="$1"
    local expected_head="$2"
    local expected_status="$3"
    local git_dir

    git_dir="$(git -C "$repo_dir" rev-parse --absolute-git-dir)" || return 1
    if [[ -d "$git_dir/rebase-merge" || -d "$git_dir/rebase-apply" ]]; then
        git -C "$repo_dir" rebase --abort >/dev/null 2>&1 || return 1
    fi

    [[ "$(git -C "$repo_dir" rev-parse --verify HEAD 2>/dev/null)" == "$expected_head" ]] &&
        [[ "$(git -C "$repo_dir" status --porcelain=v1 --untracked-files=all 2>/dev/null)" == "$expected_status" ]] &&
        [[ ! -d "$git_dir/rebase-merge" && ! -d "$git_dir/rebase-apply" ]]
}

probe_git_remote_ref() {
    local repo_dir="$1" ref="$2" attempt diagnostic probe_status
    for attempt in 1 2 3; do
        if diagnostic="$(git -C "$repo_dir" ls-remote --exit-code origin "$ref" "${ref}^{}" 2>&1)"; then
            printf '%s\n' "$diagnostic"
            return 0
        else
            probe_status=$?
        fi

        (( probe_status != 2 )) || return 2

        printf '%s\n' "$diagnostic" | sed -E \
            -e 's#[[:alpha:]][[:alnum:]+.-]*://[^[:space:]]+#[redacted-url]#g' \
            -e 's/([Aa][Uu][Tt][Hh][Oo][Rr][Ii][Zz][Aa][Tt][Ii][Oo][Nn]|[Cc][Oo][Oo][Kk][Ii][Ee]):.*/\1: [redacted]/g' \
            -e 's/(gh[pousr]_[[:alnum:]_]+|github_pat_[[:alnum:]_]+)/[redacted]/g' >&2
        if (( attempt == 3 )) || printf '%s\n' "$diagnostic" | grep -Eqi \
            'Authentication failed|Permission denied|Host key verification failed|could not read (Username|Password)|certificate verification failed|SSL certificate problem' ||
            ! printf '%s\n' "$diagnostic" | grep -Eqi \
            'Could not resolve (host|proxy)|Failed to connect|Connection.*(timed out|reset|closed|refused)|timed out|Network is unreachable|No route to host|Broken pipe|TLS connection was non-properly terminated|Empty reply from server|Send failure|Recv failure|GnuTLS recv error|Error in the pull function|SSL_ERROR_SYSCALL|transfer closed with|HTTP/2 stream .*not closed cleanly|RPC failed; curl (5|6|7|18|28|35|52|55|56|92)( |$)|requested URL returned error: (408|429|5[0-9][0-9])'; then
            return "$probe_status"
        fi
        printf 'Retrying Git ref lookup (%s/3)\n' "$((attempt + 1))" >&2
        sleep "$attempt"
    done
}

select_git_install_revision() {
    local repo_dir="$1" ref="$2" revision="$3"
    if [[ -n "${4:-}" ]]; then
        revision="$(git -C "$repo_dir" rev-parse --verify "${revision}^{commit}")" || return 1
        update_running_git_gateway "$4" "$5" "$revision" || return 1
    fi
    if [[ "$ref" != main ]]; then
        installer_step "Checking out ${ref}" git -C "$repo_dir" checkout --detach "$revision"
    fi
}

checkout_git_openclaw_ref() {
    local repo_dir="$1" ref="$2"
    local original_head="" original_status="" branch_worktree=""
    local namespaces=(heads tags)

    GIT_REF_KIND=""

    [[ -n "$ref" ]] || return 0



    if [[ "$ref" =~ ^[[:xdigit:]]{40}$ ]]; then
        if ! GIT_NO_LAZY_FETCH=1 git -C "$repo_dir" cat-file -e "$ref" 2>/dev/null; then
            if ! installer_step "Fetching requested commit" git -C "$repo_dir" fetch --no-tags origin "$ref"; then
                installer_error "Could not fetch requested git commit: ${ref}"
                return 1
            fi
        fi
        if ! git -C "$repo_dir" rev-parse --verify --quiet "${ref}^{commit}" >/dev/null; then
            installer_error "Requested git version is not a commit: ${ref}"
            return 1
        fi
        select_git_install_revision "$repo_dir" "$ref" "$ref" "${3:-}" "${4:-}" || return 1
        GIT_REF_KIND="immutable"
        return 0
    fi

    if [[ "$ref" == "main" ]]; then
        if [[ "$(git -C "$repo_dir" symbolic-ref --quiet HEAD || true)" != "refs/heads/main" ]]; then
            branch_worktree="$(git -C "$repo_dir" branch --list main --format='%(worktreepath)')"
        fi
        installer_step "Fetching requested version" git -C "$repo_dir" fetch --no-tags origin "refs/heads/main:refs/remotes/origin/main"
        local checkout_args=(main)
        local main_ref=refs/heads/main
        if [[ -n "$branch_worktree" ]]; then
            checkout_args=(--detach refs/heads/main)
        elif ! git -C "$repo_dir" show-ref --verify --quiet refs/heads/main; then
            checkout_args=(-b main refs/remotes/origin/main)
            main_ref=refs/remotes/origin/main
        fi
        if [[ "${gateway_before_install:-}" == verify-release ]]; then
            if [[ "$GIT_UPDATE" == 1 ]] && ! git -C "$repo_dir" merge-base --is-ancestor origin/main "$main_ref"; then
                if ! git -C "$repo_dir" merge-base --is-ancestor "$main_ref" origin/main; then
                    installer_error "Local main has diverged. Retry with --version and the Git commit already running."
                    return 1
                fi
                main_ref=refs/remotes/origin/main
            fi
            select_git_install_revision "$repo_dir" "$ref" "$main_ref" "${3:-}" "${4:-}" || return 1
        fi
        installer_step "Checking out main" git -C "$repo_dir" checkout "${checkout_args[@]}"
        if [[ "$GIT_UPDATE" == "1" ]]; then
            if ! original_head="$(git -C "$repo_dir" rev-parse --verify HEAD 2>/dev/null)" ||
               ! original_status="$(git -C "$repo_dir" status --porcelain=v1 --untracked-files=all 2>/dev/null)"; then
                installer_error "Could not record repository state before updating from origin/main"
                return 1
            fi
            if ! installer_step "Updating repository" git -C "$repo_dir" rebase origin/main; then
                if verify_git_rebase_recovery "$repo_dir" "$original_head" "$original_status"; then
                    installer_error "Could not update repository from origin/main; the checkout was restored to its pre-update state"
                else
                    installer_error "Could not update repository from origin/main; checkout recovery was not verified. Run git -C \"$repo_dir\" rebase --abort and inspect the checkout before retrying"
                fi
                return 1
            fi
        fi
        if [[ "${gateway_before_install:-}" != verify-release ]]; then
            select_git_install_revision "$repo_dir" "$ref" HEAD "${3:-}" "${4:-}" || return 1
        fi
        GIT_REF_KIND="moving"
        return 0
    fi



    if [[ "$ref" == v[0-9]* ]]; then
        namespaces=(tags heads)
    fi

    local namespace="" remote_refs=""
    local probe_status=0
    for namespace in "${namespaces[@]}"; do
        if remote_refs="$(probe_git_remote_ref "$repo_dir" "refs/${namespace}/${ref}")"; then
            if [[ "$namespace" == "heads" ]]; then
                installer_step "Fetching requested version" git -C "$repo_dir" fetch --no-tags origin "refs/heads/${ref}:refs/remotes/origin/${ref}"
                select_git_install_revision "$repo_dir" "$ref" "refs/remotes/origin/$ref" "${3:-}" "${4:-}" || return 1
                GIT_REF_KIND="moving"
            else
                local tag_depth="" tag_commit=""
                tag_commit="$(printf '%s\n' "$remote_refs" | awk -v ref="refs/tags/${ref}" '$2 == ref { direct=$1 } $2 == ref"^{}" { peeled=$1 } END { print peeled ? peeled : direct }')"


                if [[ "$(git -C "$repo_dir" rev-parse --is-shallow-repository)" == true ]] &&
                    ! GIT_NO_LAZY_FETCH=1 git -C "$repo_dir" cat-file -e "${tag_commit}^{commit}" 2>/dev/null; then
                    tag_depth="--depth=1"
                fi
                installer_step "Fetching requested version" git -C "$repo_dir" fetch --no-tags origin "refs/tags/${ref}:refs/tags/${ref}" ${tag_depth:+"$tag_depth"}
                if ! git -C "$repo_dir" rev-parse --verify --quiet "refs/tags/${ref}^{commit}" >/dev/null; then
                    installer_error "Requested git version is not a commit: ${ref}"
                    return 1
                fi
                select_git_install_revision "$repo_dir" "$ref" "refs/tags/${ref}" "${3:-}" "${4:-}" || return 1
                GIT_REF_KIND="immutable"
            fi
            return 0
        else
            probe_status=$?
        fi
        if (( probe_status != 2 )); then
            installer_error "Could not resolve requested git ref: ${ref}"
            return 1
        fi
    done

    installer_error "Requested git version not found: ${ref}"
    return 1
}

git_install_checkout_status() {
    local repo_dir="$1" status
    shift
    status="$(git -C "$repo_dir" status --porcelain "$@")" || return $?
    printf '%s\n' "$status" | sed '/^?? \.openclaw-launcher$/d'
}

classify_git_install_checkout() {
    local repo_dir="$1" ref="$2" status
    GIT_REF_KIND=""
    if [[ "$ref" =~ ^[[:xdigit:]]{40}$ ]]; then
        if ! status="$(git_install_checkout_status "$repo_dir" --untracked-files=normal)"; then
            installer_error "Cannot install commit $ref: could not check the checkout for local changes."
            return 1
        fi
        [[ -z "$status" ]] && return 0
        installer_error "Cannot install commit $ref: the checkout has local changes. Commit or stash them (including untracked files), or choose a clean --git-dir."
        return 1
    fi
    [[ -n "$(git_install_checkout_status "$repo_dir" 2>/dev/null || true)" ]] || return 0
    if git -C "$repo_dir" symbolic-ref --quiet HEAD >/dev/null; then
        GIT_REF_KIND="moving"
    else
        GIT_REF_KIND="immutable"
    fi
}

# True when a resolved git ref installs unreleased `main` because the requested
# release could not be resolved, rather than because the user asked for `main`.
# The resolver reports the failed lookup and selects `main`; only the caller
# that actually applies that ref knows it will build unreleased code, so this
# keeps the "unreleased" warning out of a dirty existing checkout that skips the
# update.
git_ref_selects_unreleased_main() {
    local ref="$1" requested="${2:-latest}"
    [[ "$ref" == "main" && "$requested" != "main" ]]
}

activate_git_checkout_cli() {
    local node_bin="$1" repo_dir="$2" before_activation="${3:-}" wrapper="${4:-}"
    if [[ -d "$wrapper" ]]; then
        installer_error "Cannot install the OpenClaw command at $wrapper because it is a directory."
        return 1
    fi
    if ! OPENCLAW_RELEASE_LAUNCHER_FORWARDED=1 "$node_bin" "$repo_dir/dist/entry.js" --version >/dev/null 2>&1; then
        installer_error "Git replacement failed CLI verification"
        return 1
    fi
    if [[ -n "$before_activation" ]]; then "$before_activation" "$node_bin" "$repo_dir" || return $?; fi
    if [[ -n "$wrapper" ]]; then publish_executable_wrapper "$wrapper" "$node_bin" "$repo_dir/dist/entry.js" || return 1; fi
    [[ "${5:-}" != forwarding ]] || return 0
    rm -f "$repo_dir/.openclaw-launcher" || return $?
    if [[ -d "$repo_dir/.git" ]]; then
        rm -f "$repo_dir/.git/openclaw-launcher" || return $?
    fi
}

git_install_lockfile_flag() {
    if [[ "$1" == "moving" ]]; then
        echo "--no-frozen-lockfile"
    else
        echo "--frozen-lockfile"
    fi
}

publish_git_clone_staging() {
    local source="$1" target="$2" preserve_target="$3"
    if [[ "$preserve_target" == 0 ]]; then
        if [[ -e "$target" || -L "$target" ]]; then
            echo "Git install dir appeared while cloning: ${target}" >&2
            return 1
        fi
        mv "$source" "$target"
        return
    fi
    if [[ ! -d "$target" || -L "$target" || "$(ls -A "$target")" != "$(basename "$source")" ]]; then
        echo "Git install dir appeared while cloning: ${target}" >&2
        return 1
    fi
    local entry name git_entry="" moved_count=0 publish_failed=0 rollback_failed=0 recovery
    local -a entries=() moved=()
    while IFS= read -r entry; do
        name="${entry##*/}"
        if [[ "$name" == ".git" ]]; then
            git_entry="$name"
        else
            entries+=("$name")
        fi
    done < <(find "$source" -mindepth 1 -maxdepth 1 -print)

    [[ -n "$git_entry" ]] && entries+=("$git_entry")
    if (( ${#entries[@]} > 0 )); then
        for name in "${entries[@]}"; do
            if ! mv "${source}/${name}" "${target}/${name}"; then
                publish_failed=1
                break
            fi
            moved+=("$name")
            moved_count=$((moved_count + 1))
        done
    fi
    if (( publish_failed == 0 )) && rmdir "$source"; then
        return 0
    fi
    while (( moved_count > 0 )); do
        moved_count=$((moved_count - 1))
        mv "${target}/${moved[$moved_count]}" "${source}/${moved[$moved_count]}" || rollback_failed=1
    done
    if (( rollback_failed != 0 )); then
        recovery="$source"
        mv "$source" "${source}.recovery" && recovery="${source}.recovery"
        echo "Could not publish or fully roll back the cloned checkout at ${target}; recovery files remain at ${recovery}" >&2
    fi
    return 1
}

clone_git_checkout_transactionally() {
    local repo_url="$1"
    local repo_dir="$2"
    shift 2

    local parent_dir staging_dir clone_status=0 preserve_repo_dir=0
    parent_dir="$(dirname "$repo_dir")"
    mkdir -p "$parent_dir"
    parent_dir="$(cd "$parent_dir" && pwd -P)"
    if [[ -d "$repo_dir" && -z "$(ls -A "$repo_dir" 2>/dev/null || true)" ]]; then
        preserve_repo_dir=1
        repo_dir="$(cd "$repo_dir" && pwd -P)"
        staging_dir="$(mktemp -d "${repo_dir}/.openclaw-clone.XXXXXX")"
    else
        repo_dir="${parent_dir}/$(basename "$repo_dir")"
        staging_dir="$(mktemp -d "${parent_dir}/.openclaw-clone.XXXXXX")"
    fi
    TMPFILES+=("$staging_dir")

    installer_step "Cloning OpenClaw" git clone "$@" "$repo_url" "$staging_dir" || clone_status=$?
    if (( clone_status != 0 )); then
        return "$clone_status"
    fi


    if ! publish_git_clone_staging "$staging_dir" "$repo_dir" "$preserve_repo_dir"; then
        installer_clone_error "$repo_dir"
    fi
}

repo_pnpm_spec() {
    local repo_dir="$1"
    local package_json="${repo_dir}/package.json"

    if [[ ! -f "$package_json" ]]; then
        return 1
    fi

    installer_node -e 'const fs = require("node:fs"); const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); if (typeof pkg.packageManager === "string") process.stdout.write(pkg.packageManager);' "$package_json"
}

to_lowercase_ascii() {

    printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]'
}

is_openclaw_source_package_install_spec() {
    local value="${1:-}"
    local normalized_value=""
    normalized_value="$(to_lowercase_ascii "$value")"
    normalized_value="${normalized_value#openclaw@}"

    [[ "$normalized_value" == "main" ]] && return 0
    [[ "$normalized_value" =~ ^github:openclaw/openclaw($|[#/]) ]] && return 0

    normalized_value="${normalized_value#git+}"
    [[ "$normalized_value" =~ ^https?://github\.com/openclaw/openclaw(\.git)?($|[?#]) ]] && return 0
    [[ "$normalized_value" =~ ^ssh://git@github\.com[:/]openclaw/openclaw(\.git)?($|[?#]) ]] && return 0
    [[ "$normalized_value" =~ ^git://github\.com/openclaw/openclaw(\.git)?($|[?#]) ]] && return 0
    [[ "$normalized_value" =~ ^git@github\.com:openclaw/openclaw(\.git)?($|[?#]) ]] && return 0
    return 1
}

is_root() {
    [[ "$(id -u)" -eq 0 ]]
}
