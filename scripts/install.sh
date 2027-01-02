#!/bin/bash


if [[ ${OSTYPE:-} == darwin* && $BASH != /bin/bash ]] && ((BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 3))); then
  if (return 0 2>/dev/null); then
    printf '%s\n' 'Run this installer with /bin/bash on macOS instead of sourcing it.' >&2
    return 1
  fi
  case "${BASH_SOURCE[0]:-}" in
    ""|bash|-bash|/dev/stdin)

      OPENCLAW_INSTALLER_REEXEC_FILE="$(mktemp "${TMPDIR:-/tmp}/openclaw-installer.XXXXXX")" || exit 1
      export OPENCLAW_INSTALLER_REEXEC_FILE
      trap 'rm -f -- "$OPENCLAW_INSTALLER_REEXEC_FILE"' EXIT
      { printf '#!/bin/bash\n'; cat; } > "$OPENCLAW_INSTALLER_REEXEC_FILE" || exit 1
      exec /bin/bash "$OPENCLAW_INSTALLER_REEXEC_FILE" "$@"
      ;;
    *) exec /bin/bash "$0" "$@" ;;
  esac
fi

set -euo pipefail



umask go-w



# BEGIN GENERATED UPDATE NETWORK BUDGET
# Source: src/infra/update-network-budget.ts; regenerate: node scripts/generate-update-network-budget.mjs
UPDATE_NETWORK_TIMEOUT_SECONDS=300
# END GENERATED UPDATE NETWORK BUDGET



if [[ -n "${OPENCLAW_INSTALLER_REEXEC_FILE:-}" && "${BASH_SOURCE[0]:-}" == "$OPENCLAW_INSTALLER_REEXEC_FILE" ]]; then
  rm -f -- "$OPENCLAW_INSTALLER_REEXEC_FILE"
fi
unset OPENCLAW_INSTALLER_REEXEC_FILE


# shellcheck source=scripts/install-policy.sh
source "${BASH_SOURCE[0]%${BASH_SOURCE[0]##*/}}./install-policy.sh"

installer_node() { node "$@"; }
installer_npm() { npm "$@"; }
installer_step() { run_quiet_step "$@"; }
installer_error() { ui_error "$@"; }
installer_npm_version_error() {
    echo "Unable to determine npm version from ${1}; no package changes were made." >&2
    echo "Support: https://community.openclaw.ai/" >&2
}
installer_clone_error() {
    ui_error "Could not publish the cloned checkout: ${1}"
    ui_info "Inspect the destination for partial files, move it or choose another --git-dir, then retry."
    return 1
}




BOLD='\033[1m'
ACCENT='\033[38;2;255;77;77m'
# shellcheck disable=SC2034
ACCENT_BRIGHT='\033[38;2;255;110;110m'
INFO='\033[38;2;136;146;176m'
SUCCESS='\033[38;2;0;229;204m'
WARN='\033[38;2;255;176;32m'
ERROR='\033[38;2;230;57;70m'
MUTED='\033[38;2;90;100;128m'
NC='\033[0m'

DEFAULT_TAGLINE="All your chats, one OpenClaw."
NODE_DEFAULT_MAJOR=26


NODE_BREW_FORMULA="node"


NODE_LINUX_DEFAULT_MAJOR=24

NODE_24_MIN_MINOR=16
NODE_24_MIN_PATCH=0
NODE_26_MIN_MINOR=1
NODE_26_MIN_PATCH=0
NODE_SUPPORTED_VERSION_LABEL="24.16.0+ on 24.x or 26.1.0+"

ORIGINAL_PATH="${PATH:-}"

TMPFILES=()
OPENCLAW_BIN_BACKUP_TARGET=""
OPENCLAW_BIN_BACKUP_PATH=""
OPENCLAW_BIN_BACKUP_CANDIDATE=""
OPENCLAW_BIN_BACKUP_DISCARD=0
NPM_GATEWAY_RELEASE=""
cleanup_tmpfiles() {
    if [[ "$(type -t restore_openclaw_bin_backup 2>/dev/null || true)" == "function" ]]; then
        restore_openclaw_bin_backup || true
    fi
    local f
    for f in "${TMPFILES[@]:-}"; do
        rm -rf "$f" 2>/dev/null || true
    done
}
installer_cleanup_shell_depth="$BASH_SUBSHELL"
trap 'if [[ "$BASH_SUBSHELL" == "$installer_cleanup_shell_depth" ]]; then cleanup_tmpfiles; fi' EXIT

abort_install_int() {
    cleanup_tmpfiles
    echo ""
    ui_warn "Installation interrupted"
    exit 130
}
abort_install_term() {
    cleanup_tmpfiles
    echo ""
    ui_warn "Installation terminated"
    exit 143
}
trap abort_install_int INT
trap abort_install_term TERM

mktempfile() {
    local output_var="${1:?output variable required}" f
    f="$(mktemp)"


    TMPFILES+=("$f")
    printf -v "$output_var" '%s' "$f"
}

resolve_openclaw_effective_home() {
    local openclaw_home="${OPENCLAW_HOME:-}"
    if [[ -z "$openclaw_home" ]]; then
        echo "$HOME"
        return
    fi
    if [[ "$openclaw_home" == "~" ]]; then
        echo "$HOME"
        return
    fi
    if [[ "$openclaw_home" == \~/* ]]; then
        echo "${HOME}${openclaw_home:1}"
        return
    fi
    echo "$openclaw_home"
}

resolve_openclaw_user_path() {
    local input="$1"
    local effective_home
    effective_home="$(resolve_openclaw_effective_home)"
    if [[ "$input" == "~" ]]; then
        echo "$effective_home"
    elif [[ "$input" == \~/* ]]; then
        echo "${effective_home}${input:1}"
    elif [[ "$input" == /* ]]; then
        echo "$input"
    else
        echo "$PWD/$input"
    fi
}

DOWNLOADER=""


validate_downloaded_script() {
    local file="$1" url="$2"
    if [[ ! -s "$file" ]]; then
        ui_error "Downloaded script is empty: ${url}"
        return 1
    fi



    local raw_magic
    raw_magic="$(od -An -tx1 -N2 "$file" | tr -d ' ')"
    if [[ "$raw_magic" != "2321" ]]; then
        ui_error "Downloaded file does not look like a shell script (no shebang): ${url}"
        return 1
    fi
}

download_validated_script() {
    local url="$1" output="$2"


    download_file "$url" "$output" deny || return 1
    validate_downloaded_script "$output" "$url"
}

run_remote_bash() {
    local url="$1"
    local tmp
    mktempfile tmp
    download_validated_script "$url" "$tmp" || return 1
    /bin/bash "$tmp"
}

GUM_VERSION="${OPENCLAW_GUM_VERSION:-2.0.2}"
GUM=""
GUM_STATUS="skipped"
GUM_REASON=""
LAST_NPM_INSTALL_CMD=""

is_non_interactive_shell() {
    if [[ "${NO_PROMPT:-0}" == "1" ]]; then
        return 0
    fi
    if [[ ! -t 0 || ! -t 1 ]]; then
        return 0
    fi
    return 1
}





needs_stdin_isolation() {
    [[ ! -t 0 ]] || [[ "${NO_PROMPT:-0}" == "1" ]]
}

has_controlling_tty() {
    if [[ ! -r /dev/tty || ! -w /dev/tty ]]; then
        return 1
    fi
    if ! { : </dev/tty; } 2>/dev/null; then
        return 1
    fi
    return 0
}

has_visible_prompt_output() {
    [[ -t 1 ]]
}




controlling_tty_path() {
    local name=""
    name="$(ps -o tty= -p $$ 2>/dev/null | tr -d '[:space:]')" || true
    if [[ -n "$name" && -c "/dev/$name" && -r "/dev/$name" && -w "/dev/$name" ]]; then
        echo "/dev/$name"
    else
        echo "/dev/tty"
    fi
}

resolve_subprocess_stdin_path() {
    local prompt_output_visible="${1:-0}"
    if [[ "${NO_PROMPT:-0}" == "1" ]]; then
        echo "/dev/null"
        return 0
    fi
    if ! needs_stdin_isolation; then
        return 1
    fi
    if has_controlling_tty && [[ "$prompt_output_visible" == "1" ]]; then
        controlling_tty_path
    else
        echo "/dev/null"
    fi
}

run_with_safe_stdin() {
    local stdin_path=""
    local prompt_output_visible=0
    if has_visible_prompt_output; then
        prompt_output_visible=1
    fi
    if stdin_path="$(resolve_subprocess_stdin_path "$prompt_output_visible")"; then
        "$@" < "$stdin_path"
    else
        "$@"
    fi
}

gum_is_tty() {
    if [[ -n "${NO_COLOR:-}" ]]; then
        return 1
    fi
    if [[ "${TERM:-dumb}" == "dumb" ]]; then
        return 1
    fi
    if [[ -t 2 || -t 1 ]]; then
        return 0
    fi
    if has_controlling_tty; then
        return 0
    fi
    return 1
}

gum_detect_os() {
    case "$(uname -s 2>/dev/null || true)" in
        Darwin) echo "Darwin" ;;
        Linux) echo "Linux" ;;
        *) echo "unsupported" ;;
    esac
}

gum_detect_arch() {
    case "$(uname -m 2>/dev/null || true)" in
        x86_64|amd64) echo "x86_64" ;;
        arm64|aarch64) echo "arm64" ;;
        i386|i686) echo "i386" ;;
        armv7l|armv7) echo "armv7" ;;
        armv6l|armv6) echo "armv6" ;;
        *) echo "unknown" ;;
    esac
}

verify_sha256sum_file() {
    local checksums="$1"
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum --ignore-missing -c "$checksums" >/dev/null 2>&1
        return $?
    fi
    if command -v shasum >/dev/null 2>&1; then
        shasum -a 256 --ignore-missing -c "$checksums" >/dev/null 2>&1
        return $?
    fi
    return 1
}

bootstrap_gum_temp() {
    GUM=""
    GUM_STATUS="skipped"
    GUM_REASON=""

    if is_non_interactive_shell; then
        GUM_REASON="non-interactive shell (auto-disabled)"
        return 1
    fi

    if ! gum_is_tty; then
        GUM_REASON="terminal does not support gum UI"
        return 1
    fi

    if command -v gum >/dev/null 2>&1; then
        GUM="gum"
        GUM_STATUS="found"
        GUM_REASON="already installed"
        return 0
    fi

    if ! command -v tar >/dev/null 2>&1; then
        GUM_REASON="tar not found"
        return 1
    fi

    local os arch asset base gum_tmpdir gum_path
    os="$(gum_detect_os)"
    arch="$(gum_detect_arch)"
    if [[ "$os" == "unsupported" || "$arch" == "unknown" ]]; then
        GUM_REASON="unsupported os/arch ($os/$arch)"
        return 1
    fi

    asset="gum_${GUM_VERSION}_${os}_${arch}.tar.gz"
    base="https://github.com/charmbracelet/gum/releases/download/v${GUM_VERSION}"

    gum_tmpdir="$(mktemp -d)"
    TMPFILES+=("$gum_tmpdir")

    ui_info "Preparing spinner support"
    if ! download_file "${base}/${asset}" "$gum_tmpdir/$asset"; then
        GUM_REASON="download failed"
        return 1
    fi

    ui_info "Verifying spinner support download"
    if ! download_file "${base}/checksums.txt" "$gum_tmpdir/checksums.txt"; then
        GUM_REASON="checksum unavailable or failed"
        return 1
    fi

    if ! (cd "$gum_tmpdir" && verify_sha256sum_file "checksums.txt"); then
        GUM_REASON="checksum unavailable or failed"
        return 1
    fi

    if ! tar -xzf "$gum_tmpdir/$asset" -C "$gum_tmpdir" >/dev/null 2>&1; then
        GUM_REASON="extract failed"
        return 1
    fi

    gum_path="$(find "$gum_tmpdir" -type f -name gum 2>/dev/null | head -n1 || true)"
    if [[ -z "$gum_path" ]]; then
        GUM_REASON="gum binary missing after extract"
        return 1
    fi

    chmod +x "$gum_path" >/dev/null 2>&1 || true
    if [[ ! -x "$gum_path" ]]; then
        GUM_REASON="gum binary is not executable"
        return 1
    fi

    GUM="$gum_path"
    GUM_STATUS="installed"
    GUM_REASON="temp, verified"
    return 0
}

print_gum_status() {
    case "$GUM_STATUS" in
        found)
            ui_success "gum available (${GUM_REASON})"
            ;;
        installed)
            ui_success "gum bootstrapped (${GUM_REASON}, v${GUM_VERSION})"
            ;;
        *)
            if [[ -n "$GUM_REASON" && "$GUM_REASON" != "non-interactive shell (auto-disabled)" ]]; then
                ui_info "gum skipped (${GUM_REASON})"
            fi
            ;;
    esac
}

print_installer_banner() {
    if [[ -n "$GUM" ]]; then
        local title tagline hint card
        title="$("$GUM" style --foreground "#ff4d4d" --bold "🦞 OpenClaw Installer")"
        tagline="$("$GUM" style --foreground "#8892b0" "$TAGLINE")"
        hint="$("$GUM" style --foreground "#5a6480" "modern installer mode")"
        card="$(printf '%s\n%s\n%s' "$title" "$tagline" "$hint")"
        "$GUM" style --border rounded --border-foreground "#ff4d4d" --padding "1 2" "$card"
        echo ""
        return
    fi

    echo -e "${ACCENT}${BOLD}"
    echo "  🦞 OpenClaw Installer"
    echo -e "${NC}${INFO}  ${TAGLINE}${NC}"
    echo ""
}

detect_os_or_die() {
    OS="unknown"
    if [[ "$OSTYPE" == "darwin"* ]]; then
        OS="macos"
    elif [[ "$OSTYPE" == "linux"* ]] || [[ -n "${WSL_DISTRO_NAME:-}" ]]; then
        OS="linux"
    fi

    if [[ "$OS" == "unknown" ]]; then
        ui_error "Unsupported operating system"
        echo "This installer supports macOS and Linux (including WSL)."
        echo "For Windows, use: iwr -useb https://openclaw.ai/install.ps1 | iex"
        exit 1
    fi

    ui_success "Detected: $OS"
}

ui_info() {
    local msg="$*"
    if [[ -n "$GUM" ]]; then
        "$GUM" log --level info "$msg"
    else
        echo -e "${MUTED}·${NC} ${msg}"
    fi
}

ui_warn() {
    local msg="$*"
    if [[ -n "$GUM" ]]; then
        "$GUM" log --level warn "$msg"
    else
        echo -e "${WARN}!${NC} ${msg}"
    fi
}

ui_success() {
    local msg="$*"
    if [[ -n "$GUM" ]]; then
        local mark
        mark="$("$GUM" style --foreground "#00e5cc" --bold "✓")"
        echo "${mark} ${msg}"
    else
        echo -e "${SUCCESS}✓${NC} ${msg}"
    fi
}

ui_error() {
    local msg="$*"$'\nSupport: https://community.openclaw.ai/'
    if [[ -n "$GUM" ]]; then
        "$GUM" log --level error "$msg"
    else
        printf '%b✗%b %s\n' "${ERROR}" "${NC}" "${msg}"
    fi
}

INSTALL_STAGE_TOTAL=3
INSTALL_STAGE_CURRENT=0

configure_install_stage_total() {
    INSTALL_STAGE_TOTAL=3
    if [[ "${VERIFY_INSTALL:-0}" == "1" ]]; then
        INSTALL_STAGE_TOTAL=4
    fi
}

ui_section() {
    local title="$1"
    if [[ -n "$GUM" ]]; then
        "$GUM" style --bold --foreground "#ff4d4d" --padding "1 0" "$title"
    else
        echo ""
        echo -e "${ACCENT}${BOLD}${title}${NC}"
    fi
}

ui_stage() {
    local title="$1"
    INSTALL_STAGE_CURRENT=$((INSTALL_STAGE_CURRENT + 1))
    ui_section "[${INSTALL_STAGE_CURRENT}/${INSTALL_STAGE_TOTAL}] ${title}"
}

ui_kv() {
    local key="$1"
    local value="$2"
    if [[ -n "$GUM" ]]; then
        local key_part value_part
        key_part="$("$GUM" style --foreground "#5a6480" --width 20 "$key")"
        value_part="$("$GUM" style --bold "$value")"
        "$GUM" join --horizontal "$key_part" "$value_part"
    else
        echo -e "${MUTED}${key}:${NC} ${value}"
    fi
}

ui_panel() {
    local content="$1"
    if [[ -n "$GUM" ]]; then
        "$GUM" style --border rounded --border-foreground "#5a6480" --padding "0 1" "$content"
    else
        echo "$content"
    fi
}

show_install_plan() {
    local detected_checkout="$1"
    local git_dir="${2:-$GIT_DIR}"

    ui_section "Install plan"
    ui_kv "OS" "$OS"
    ui_kv "Install method" "$INSTALL_METHOD"
    ui_kv "Requested version" "$OPENCLAW_VERSION"
    if [[ "$USE_BETA" == "1" ]]; then
        ui_kv "Beta channel" "enabled"
    fi
    if [[ "$INSTALL_METHOD" == "git" ]]; then
        ui_kv "Git directory" "$git_dir"
        ui_info "Git installs compile OpenClaw locally. For a prebuilt installation on a small host, use --install-method npm."
        ui_kv "Git update" "$GIT_UPDATE"
    fi
    if [[ -n "$detected_checkout" ]]; then
        ui_kv "Detected checkout" "$detected_checkout"
    fi
    if [[ "$DRY_RUN" == "1" ]]; then
        ui_kv "Dry run" "yes"
        if command -v node >/dev/null 2>&1; then
            ui_kv "Node.js" "on PATH; check compatibility ($NODE_SUPPORTED_VERSION_LABEL) and install if needed"
        else
            ui_kv "Node.js" "not on PATH; look for a compatible runtime or install one"
        fi
        if ! command -v git >/dev/null 2>&1; then
            ui_kv "Git" "not on PATH; install Git"
        elif [[ "$OS" == macos && "$INSTALL_METHOD" == git ]]; then
            ui_kv "Git" "check that Git works and install it if needed"
        fi
        if [[ "$OS" == macos ]] && ! command -v brew >/dev/null 2>&1; then
            ui_kv "Homebrew" "install if needed for Node.js or Git"
        fi
        if [[ "$INSTALL_METHOD" == git ]]; then
            ui_kv "OpenClaw" "build from the Git checkout and install the CLI wrapper"
        else
            ui_kv "OpenClaw" "install globally with npm"
        fi
    fi
    if [[ "$NO_ONBOARD" == "1" ]]; then
        ui_kv "Onboarding" "skipped"
    elif [[ "$DRY_RUN" == "1" ]]; then
        ui_kv "Onboarding" "start only if unconfigured and interactive"
    fi
}

show_footer_links() {
    local faq_url="https://docs.openclaw.ai/help/faq"
    if [[ -n "$GUM" ]]; then
        local content
        content="$(printf '%s\n%s\n%s' "Need help?" "FAQ: ${faq_url}" "Support: https://community.openclaw.ai/")"
        ui_panel "$content"
    else
        echo ""
        echo -e "FAQ: ${INFO}${faq_url}${NC}"
        echo "Support: https://community.openclaw.ai/"
    fi
}

ui_celebrate() {
    local msg="$1"
    if [[ -n "$GUM" ]]; then
        "$GUM" style --bold --foreground "#00e5cc" "$msg"
    else
        echo -e "${SUCCESS}${BOLD}${msg}${NC}"
    fi
}

is_shell_function() {
    local name="${1:-}"
    [[ -n "$name" ]] && declare -F "$name" >/dev/null 2>&1
}

is_gum_raw_mode_failure() {
    local err_log="$1"
    [[ -s "$err_log" ]] || return 1
    grep -Eiq 'setrawmode|inappropriate ioctl' "$err_log"
}

run_with_spinner() {
    local title="$1"
    shift

    if [[ -n "$GUM" ]] && gum_is_tty && ! is_shell_function "${1:-}"; then
        local gum_err gum_out
        mktempfile gum_err
        mktempfile gum_out
        local gum_status=0
        if needs_stdin_isolation; then
            "$GUM" spin --spinner dot --title "$title" -- "$@" < /dev/null >"$gum_out" 2>"$gum_err" || gum_status=$?
        else
            "$GUM" spin --spinner dot --title "$title" -- "$@" >"$gum_out" 2>"$gum_err" || gum_status=$?
        fi
        if is_gum_raw_mode_failure "$gum_err" || is_gum_raw_mode_failure "$gum_out"; then
            GUM=""
            GUM_STATUS="skipped"
            GUM_REASON="gum raw mode unavailable"
            ui_warn "Spinner unavailable in this terminal; continuing without spinner"
            if needs_stdin_isolation; then
                "$@" < /dev/null
            else
                "$@"
            fi
            return $?
        fi
        if [[ "$gum_status" -eq 0 ]]; then
            if [[ -s "$gum_out" ]]; then
                cat "$gum_out"
            fi
            return 0
        fi
        if [[ -s "$gum_err" ]]; then
            cat "$gum_err" >&2
        fi
        return "$gum_status"
    fi

    if needs_stdin_isolation; then
        "$@" < /dev/null
    else
        "$@"
    fi
}



run_quiet_step() {
    local title="$1"
    shift

    if [[ "$VERBOSE" == "1" ]]; then
        run_with_spinner "$title" "$@" < /dev/null
        return $?
    fi

    local log
    mktempfile log
    local cmd_exit=0

    if [[ -n "$GUM" ]] && gum_is_tty && ! is_shell_function "${1:-}"; then
        local cmd_quoted=""
        local log_quoted=""
        printf -v cmd_quoted '%q ' "$@"
        printf -v log_quoted '%q' "$log"
        run_with_spinner "$title" bash -c "${cmd_quoted}</dev/null >${log_quoted} 2>&1" || cmd_exit=$?
        if (( cmd_exit == 0 )); then
            return 0
        fi
    else

        ui_info "${title}"
        "$@" < /dev/null >"$log" 2>&1 || cmd_exit=$?
        if (( cmd_exit == 0 )); then
            return 0
        fi
    fi

    ui_error "${title} failed — re-run with --verbose for details"
    if [[ -s "$log" ]]; then
        tail -n 80 "$log" >&2 || true
    fi
    return "$cmd_exit"
}

run_required_step() {
    local title="$1"
    shift
    if run_quiet_step "$title" "$@"; then
        return 0
    fi
    exit 1
}

begin_openclaw_bin_backup() {
    local target="$1" candidate="$2" discard="${3:-0}" backup=""
    [[ -z "$OPENCLAW_BIN_BACKUP_PATH" ]] || return 0
    [[ -e "$target" || -L "$target" ]] || return 0
    backup="$(mktemp "${target}.openclaw-backup.XXXXXX")" || return 1
    rm -f "$backup" || return 1
    OPENCLAW_BIN_BACKUP_TARGET="$target"
    OPENCLAW_BIN_BACKUP_PATH="$backup"
    OPENCLAW_BIN_BACKUP_CANDIDATE="$candidate"
    OPENCLAW_BIN_BACKUP_DISCARD="$discard"
    if ! mv "$target" "$backup"; then
        OPENCLAW_BIN_BACKUP_TARGET=""
        OPENCLAW_BIN_BACKUP_PATH=""
        OPENCLAW_BIN_BACKUP_CANDIDATE=""
        OPENCLAW_BIN_BACKUP_DISCARD=0
        return 1
    fi
}

is_npm_openclaw_shim() {
    local target="$1" launcher="$2" staged_launcher="${3:-}"
    if [[ -L "$target" ]]; then
        local link_target=""
        link_target="$(readlink "$target" 2>/dev/null || true)"
        [[ "$link_target" == "$launcher" ]] && return 0
        if [[ -z "$staged_launcher" ]]; then
            [[ "$link_target" == *"/node_modules/openclaw/openclaw.mjs" ]]
            return
        fi
        [[ "$link_target" == /* ]] || link_target="${target%/*}/$link_target"
        [[ "$link_target" == */openclaw/openclaw.mjs &&
            "${link_target%/openclaw/openclaw.mjs}" -ef "${launcher%/openclaw/openclaw.mjs}" ]]
        return
    fi

    [[ -z "$staged_launcher" && -f "$target" ]] && grep -Fq "/node_modules/openclaw/openclaw.mjs" "$target"
}

restore_openclaw_bin_backup() {
    local target="$OPENCLAW_BIN_BACKUP_TARGET" backup="$OPENCLAW_BIN_BACKUP_PATH"
    [[ -n "$backup" && ( -e "$backup" || -L "$backup" ) ]] || return 0
    if [[ -e "$target" || -L "$target" ]]; then
        is_npm_openclaw_shim "$target" "$OPENCLAW_BIN_BACKUP_CANDIDATE" || return 1
        rm -f "$target" || return 1
    fi
    mv "$backup" "$target" || return 1
    OPENCLAW_BIN_BACKUP_TARGET=""
    OPENCLAW_BIN_BACKUP_PATH=""
    OPENCLAW_BIN_BACKUP_CANDIDATE=""
    OPENCLAW_BIN_BACKUP_DISCARD=0
}

commit_openclaw_bin_backup() {
    local backup="$OPENCLAW_BIN_BACKUP_PATH"
    [[ -n "$backup" ]] || return 0
    if [[ "$OPENCLAW_BIN_BACKUP_DISCARD" == "1" ]]; then
        rm -f "$backup" || return 1
    else
        ui_info "Preserved previous openclaw command at ${backup}"
    fi
    OPENCLAW_BIN_BACKUP_TARGET=""
    OPENCLAW_BIN_BACKUP_PATH=""
    OPENCLAW_BIN_BACKUP_CANDIDATE=""
    OPENCLAW_BIN_BACKUP_DISCARD=0
}

extract_openclaw_conflict_path() {
    local log="$1"
    local path=""
    path="$(sed -n 's/.*File exists: //p' "$log" | head -n1)"
    if [[ -z "$path" ]]; then
        path="$(sed -n 's/.*EEXIST: file already exists, //p' "$log" | head -n1)"
    fi
    if [[ -n "$path" ]]; then
        echo "$path"
        return 0
    fi
    return 1
}

cleanup_openclaw_bin_conflict() {
    local bin_path="$1"
    if [[ -z "$bin_path" || ( ! -e "$bin_path" && ! -L "$bin_path" ) ]]; then
        return 1
    fi
    local npm_bin=""
    npm_bin="$(npm_global_bin_dir 2>/dev/null || true)"
    if [[ -n "$npm_bin" && "$bin_path" != "$npm_bin/openclaw" ]]; then
        case "$bin_path" in
            "/opt/homebrew/bin/openclaw"|"/usr/local/bin/openclaw")
                ;;
            *)
                return 1
                ;;
        esac
    fi
    local npm_root=""
    npm_root="$(npm root -g 2>/dev/null || true)"
    [[ -n "$npm_root" ]] || return 1
    begin_openclaw_bin_backup "$bin_path" "${npm_root%/}/openclaw/openclaw.mjs" 0 || return 1
    ui_info "Moved existing openclaw command aside for npm retry"
}

cleanup_npm_stale_rename_dirs() {
    local npm_root="" stale="" found=0
    npm_root="$(npm root -g 2>/dev/null || true)"
    [[ -n "$npm_root" && "$npm_root" == *node_modules* ]] || return 1
    for stale in "$npm_root"/.openclaw-*; do
        [[ -d "$stale" && ! -L "$stale" ]] || continue
        found=1
        rm -rf "$stale" || return 1
    done
    (( found == 0 )) || ui_info "Removed interrupted npm rename directories"
}

npm_log_indicates_missing_build_tools() {
    local log="$1"
    if [[ -z "$log" || ! -f "$log" ]]; then
        return 1
    fi

    grep -Eiq "(not found: make|make: command not found|cmake: command not found|CMAKE_MAKE_PROGRAM is not set|Could not find CMAKE|gyp ERR! find Python|no developer tools were found|is not able to compile a simple test program|Failed to build llama\\.cpp|It seems that \"make\" is not installed in your system|It seems that the used \"cmake\" doesn't work properly)" "$log"
}


is_arch_linux() {
    if [[ -f /etc/os-release ]]; then
        local os_id
        os_id="$(grep -E '^ID=' /etc/os-release 2>/dev/null | cut -d'=' -f2 | tr -d '"' || true)"
        case "$os_id" in
            arch|manjaro|endeavouros|arcolinux|garuda|archarm|cachyos|archcraft)
                return 0
                ;;
        esac

        local os_id_like
        os_id_like="$(grep -E '^ID_LIKE=' /etc/os-release 2>/dev/null | cut -d'=' -f2 | tr -d '"' || true)"
        if [[ "$os_id_like" == *arch* ]]; then
            return 0
        fi
    fi
    return 1
}

is_opensuse() {
    grep -Eq '^ID="?opensuse(-leap|-tumbleweed)?"?$' /etc/os-release 2>/dev/null
}

is_alpine_linux() {
    if [[ -f /etc/alpine-release ]]; then
        return 0
    fi
    if [[ -f /etc/os-release ]]; then
        local os_id os_id_like
        os_id="$(grep -E '^ID=' /etc/os-release 2>/dev/null | cut -d'=' -f2 | tr -d '"' || true)"
        os_id_like="$(grep -E '^ID_LIKE=' /etc/os-release 2>/dev/null | cut -d'=' -f2 | tr -d '"' || true)"
        if [[ "$os_id" == "alpine" || "$os_id_like" == *alpine* ]]; then
            return 0
        fi
    fi
    return 1
}

apt_get() {
    if is_root; then
        env DEBIAN_FRONTEND="${DEBIAN_FRONTEND:-noninteractive}" NEEDRESTART_MODE="${NEEDRESTART_MODE:-a}" apt-get "$@"
    else
        sudo env DEBIAN_FRONTEND="${DEBIAN_FRONTEND:-noninteractive}" NEEDRESTART_MODE="${NEEDRESTART_MODE:-a}" apt-get "$@"
    fi
}

apt_get_update() {
    apt_get update -qq
}

apt_get_install() {
    apt_get install -y -qq \
        -o Dpkg::Options::=--force-confdef \
        -o Dpkg::Options::=--force-confold \
        "$@"
}

install_build_tools_linux() {
    require_sudo



    if command -v apt-get &> /dev/null; then
        run_quiet_step "Updating package index" apt_get_update
        run_quiet_step "Installing build tools" apt_get_install build-essential python3 make g++ cmake
        return
    fi

    local -a build_tools_cmd=()
    if command -v pacman &> /dev/null && is_arch_linux; then
        build_tools_cmd=(pacman -Sy --noconfirm base-devel python make cmake gcc)
    elif command -v zypper &> /dev/null && is_opensuse; then
        build_tools_cmd=(zypper --non-interactive install --no-recommends gcc-c++ make cmake python3)
    elif command -v dnf &> /dev/null; then
        build_tools_cmd=(dnf install -y -q gcc gcc-c++ make cmake python3)
    elif command -v yum &> /dev/null; then
        build_tools_cmd=(yum install -y -q gcc gcc-c++ make cmake python3)
    elif command -v apk &> /dev/null && is_alpine_linux; then
        build_tools_cmd=(apk add --no-cache build-base python3 cmake)
    else
        ui_warn "Could not detect package manager for auto-installing build tools"
        return 1
    fi

    is_root || build_tools_cmd=(sudo "${build_tools_cmd[@]}")



    run_quiet_step "Installing build tools" "${build_tools_cmd[@]}"
}

install_build_tools_macos() {
    local ok=true

    if ! xcode-select -p >/dev/null 2>&1; then
        ui_info "Installing Xcode Command Line Tools (required for make/clang)"
        xcode-select --install >/dev/null 2>&1 || true
        if ! xcode-select -p >/dev/null 2>&1; then
            ui_warn "Xcode Command Line Tools are not ready yet"
            ui_info "Complete the installer dialog, then re-run this installer"
            ok=false
        fi
    fi

    if ! command -v cmake >/dev/null 2>&1; then
        if command -v brew >/dev/null 2>&1; then
            run_quiet_step "Installing cmake" brew install cmake
        else
            ui_warn "Homebrew not available; cannot auto-install cmake"
            ok=false
        fi
    fi

    if ! command -v make >/dev/null 2>&1; then
        ui_warn "make is still unavailable"
        ok=false
    fi
    if ! command -v cmake >/dev/null 2>&1; then
        ui_warn "cmake is still unavailable"
        ok=false
    fi

    [[ "$ok" == "true" ]]
}

auto_install_build_tools_for_npm_failure() {
    local log="$1"
    if ! npm_log_indicates_missing_build_tools "$log"; then
        return 1
    fi

    ui_warn "Detected missing native build tools; attempting automatic setup"
    if [[ "$OS" == "linux" ]]; then
        install_build_tools_linux || return 1
    elif [[ "$OS" == "macos" ]]; then
        install_build_tools_macos || return 1
    else
        return 1
    fi
    ui_success "Build tools setup complete"
    return 0
}

verify_npm_lifecycle_completed() {
    local npm_cmd="$1" npm_root=""
    shift
    npm_root="$("$npm_cmd" root -g "$@" 2>/dev/null | awk 'NF { value = $0 } END { print value }')" || true
    [[ -n "$npm_root" ]] || { echo "Unable to resolve npm global root after install." >&2; return 1; }
    [[ ! -e "${npm_root%/}/openclaw/.openclaw-lifecycle-pending" && ! -e "${npm_root%/}/openclaw/dist/openclaw-install-guard" ]] || {
      echo "OpenClaw lifecycle scripts did not complete; refusing installer success." >&2
      return 1
    }
}

run_npm_global_install() {
    local spec="$1"
    local log="$2"
    shift 2
    local npm_cmd="" lifecycle_arg=""
    npm_cmd="$(npm_command_path npm)" || { echo "npm not found on PATH; no package changes were made." >&2; return 1; }
    local npm_cwd="$PWD"
    lifecycle_arg="$(npm_lifecycle_allow_arg "$npm_cmd" "$spec" "$npm_cwd")" || return 1

    local freshness_flag
    freshness_flag="$(npm_freshness_flag "$npm_cmd")"

    local -a cmd
    cmd=(env -u NPM_CONFIG_BEFORE -u npm_config_before -u NPM_CONFIG_MIN_RELEASE_AGE -u npm_config_min_release_age -u npm_config_min-release-age "$npm_cmd" --loglevel "$NPM_LOGLEVEL")
    cmd+=(--no-fund --no-audit "$freshness_flag" install -g "$@")
    [[ -z "$lifecycle_arg" ]] || cmd+=("$lifecycle_arg")
    cmd+=("$spec")
    local cmd_display=""
    printf -v cmd_display '%q ' "${cmd[@]}"
    LAST_NPM_INSTALL_CMD="${cmd_display% }"

    local install_status=0
    if [[ "$VERBOSE" == "1" ]]; then
        "${cmd[@]}" < /dev/null 2>&1 | tee "$log" || install_status=$?
    elif [[ -n "$GUM" ]] && gum_is_tty; then
        local cmd_quoted=""
        local log_quoted=""
        printf -v cmd_quoted '%q ' "${cmd[@]}"
        printf -v log_quoted '%q' "$log"
        run_with_spinner "Installing OpenClaw package" bash -c "${cmd_quoted}</dev/null >${log_quoted} 2>&1" || install_status=$?
    else
        ui_info "Installing OpenClaw package"
        "${cmd[@]}" < /dev/null >"$log" 2>&1 || install_status=$?
    fi
    (( install_status == 0 )) || return "$install_status"
}

publish_macos_npm_package() {
    local candidate="$1" live="$2" exchange previous
    exchange="$(/usr/bin/osascript -l JavaScript -e '
function run(paths) {
    const volume = $.NSURL.fileURLWithPath(paths[2]), supported = Ref();
    if (!volume.getResourceValueForKeyError(supported, $.NSURLVolumeSupportsSwapRenamingKey, null) ||
        !ObjC.unwrap(supported[0])) return "unsupported";
    ObjC.bindFunction("renamex_np", ["int", ["char *", "char *", "unsigned int"]]);
    if ($.renamex_np(paths[0], paths[1], 2) !== 0) throw Error("Could not exchange the installed packages");
}' "$candidate" "$live" "${live%/*}")" || return 1
    [[ "$exchange" == unsupported ]] || return 0



    previous="$(mktemp -d "${live%/*}/.openclaw.previous.XXXXXXXX")" || return 1
    if ! /usr/bin/osascript -l JavaScript -e '
function run(paths) {
    const [candidate, live, previous, parent] = paths;
    const volume = $.NSURL.fileURLWithPath(parent), supported = Ref();
    const exclusive = volume.getResourceValueForKeyError(supported, $.NSURLVolumeSupportsExclusiveRenamingKey, null) &&
        Boolean(ObjC.unwrap(supported[0]));
    if (exclusive) ObjC.bindFunction("renamex_np", ["int", ["char *", "char *", "unsigned int"]]);
    function moveIfAbsent(source, destination) {
        return exclusive ? $.renamex_np(source, destination, 4) === 0 :
            $.NSFileManager.defaultManager.moveItemAtPathToPathError(source, destination, null);
    }
    if (!moveIfAbsent(live, previous)) throw Error("Could not retain the installed package");
    if (!moveIfAbsent(candidate, live)) {
        moveIfAbsent(previous, live);
        throw Error("Could not publish the staged package");
    }
}' "$candidate" "$live" "$previous/openclaw" "${live%/*}"; then
        if [[ -e "$previous/openclaw" || -L "$previous/openclaw" ]]; then
            ui_error "Could not restore the previous OpenClaw package. It is at $previous/openclaw"
            exit 1
        fi
        rmdir "$previous"
        return 1
    fi
    TMPFILES+=("$previous")
}

run_verified_npm_global_install() {
    local npm_cmd="" npm_root="" live="" stage="" candidate="" globalconfig=""
    npm_cmd="$(npm_command_path npm)" || return 1
    if [[ "${OS:-}" == macos ]]; then
        npm_root="$("$npm_cmd" root -g)" || return 1
        [[ "$npm_root" == /* ]] || return 1
        live="${npm_root%/}/openclaw"
    fi
    if [[ -z "$live" || ! -d "$live" ]]; then
        run_npm_global_install "$1" "$2" && verify_npm_lifecycle_completed "$npm_cmd"
        return $?
    fi

    if [[ -z "${gateway_status_before:-}" ]]; then
        capture_gateway_status_before_install "$live" "$live/openclaw.mjs"
    fi



    stage="$(mktemp -d "${npm_root%/}/.openclaw.install.XXXXXXXX")" || return 1
    TMPFILES+=("$stage")


    local probe_prefix=/openclaw-npm-config-probe other_config owner_prefix
    globalconfig="$("$npm_cmd" config get globalconfig --global --prefix "$probe_prefix")" || return 1
    if [[ "$globalconfig" == "$probe_prefix/etc/npmrc" ]]; then
        other_config="$("$npm_cmd" config get globalconfig --global --prefix "$probe_prefix/other")" || return 1
        if [[ "$other_config" != "$globalconfig" ]]; then
            owner_prefix="$("$npm_cmd" prefix --global --globalconfig "$stage/no-npmrc")" || return 1
            [[ "$owner_prefix" == /* ]] || return 1
            globalconfig="${owner_prefix%/}/etc/npmrc"
        fi
    fi
    local -a destination=(--prefix "$stage" --globalconfig "$globalconfig")
    run_npm_global_install "$1" "$2" "${destination[@]}" || return 1
    verify_npm_lifecycle_completed "$npm_cmd" "${destination[@]}" || return 1
    candidate="$stage/lib/node_modules/openclaw"
    if [[ -L "$candidate" ]]; then

        node -e 'const fs=require("node:fs"), path=require("node:path"), link=process.argv[1];
const target=path.resolve(path.dirname(link), fs.readlinkSync(link));
fs.unlinkSync(link); fs.symlinkSync(target, link);' "$candidate" || return 1
    fi


    mkdir "$stage/cli-home" || return 1

    node -e 'require("node:fs").symlinkSync(process.execPath, process.argv[1])' "$stage/node" || return 1
    env -i HOME="$stage/cli-home" TMPDIR="$stage/cli-home" PATH="$stage:$PATH" \
        OPENCLAW_DISABLE_CLI_STARTUP_HELP_FAST_PATH=1 "$candidate/openclaw.mjs" --help >/dev/null || return 1
    local release=""
    if [[ -s "$gateway_status_before" ]]; then
        release="$(node -e '
const fs = require("node:fs"), path = require("node:path");
const [statusFile, live, candidate] = process.argv.slice(1);
let service, port;
try { ({service, port} = JSON.parse(fs.readFileSync(statusFile, "utf8"))); } catch {}
if (service?.loaded && service.targetRole !== "diagnostic-only" && service.runtime?.status === "running" &&
    service.layout?.packageRootReal === fs.realpathSync(live)) {
  let buildId;
  try {
    const value = require(path.join(candidate, "dist/build-info.json")).buildId;
    if (typeof value === "string") buildId = value.trim();
  } catch {}
  if (buildId && buildId.length <= 96) {
    process.stdout.write(JSON.stringify({buildId}));
  } else if (Number.isSafeInteger(service.runtime.pid) && service.runtime.pid > 1) {
    const stat = fs.statSync(candidate, {bigint: true}), pid = service.runtime.pid;
    const sockets = port?.listeners ?? [];
    const listeners = sockets.every(l => Number.isSafeInteger(l.pid) && l.pid > 1)
      ? sockets.filter(l => l.pid === pid || l.ppid === pid).map(l => l.pid) : [];
    process.stdout.write(JSON.stringify({directory: [stat.dev, stat.ino].join(":"), pid, listeners}));
  }
}' "$gateway_status_before" "$live" "$candidate")" || return 1
    fi
    ensure_openclaw_bin_link "$candidate/openclaw.mjs" || return 1
    publish_macos_npm_package "$candidate" "$live" || return 1
    if [[ -n "$release" ]]; then
        NPM_GATEWAY_RELEASE="$release"
        VERIFY_INSTALL=1
    fi
}

extract_npm_debug_log_path() {
    local log="$1"
    local path=""
    path="$(sed -n -E 's/.*A complete log of this run can be found in:[[:space:]]*//p' "$log" | tail -n1)"
    if [[ -n "$path" ]]; then
        echo "$path"
        return 0
    fi

    path="$(grep -Eo '/[^[:space:]]+_logs/[^[:space:]]+debug[^[:space:]]*\.log' "$log" | tail -n1 || true)"
    if [[ -n "$path" ]]; then
        echo "$path"
        return 0
    fi

    return 1
}

extract_first_npm_error_line() {
    local log="$1"
    grep -E 'npm (ERR!|error)|ERR!' "$log" | head -n1 || true
}

extract_npm_error_code() {
    local log="$1"
    sed -n -E 's/^npm (ERR!|error) code[[:space:]]+([^[:space:]]+).*$/\2/p' "$log" | head -n1
}

extract_npm_error_syscall() {
    local log="$1"
    sed -n -E 's/^npm (ERR!|error) syscall[[:space:]]+(.+)$/\2/p' "$log" | head -n1
}

extract_npm_error_errno() {
    local log="$1"
    sed -n -E 's/^npm (ERR!|error) errno[[:space:]]+(.+)$/\2/p' "$log" | head -n1
}

print_npm_failure_diagnostics() {
    local spec="$1"
    local log="$2"
    local debug_log=""
    local first_error=""
    local error_code=""
    local error_syscall=""
    local error_errno=""

    ui_warn "npm install failed for ${spec}"
    if [[ -n "${LAST_NPM_INSTALL_CMD}" ]]; then
        echo "  Command: ${LAST_NPM_INSTALL_CMD}"
    fi


    error_code="$(extract_npm_error_code "$log")"
    if [[ -n "$error_code" ]]; then
        echo "  npm code: ${error_code}"
    fi

    error_syscall="$(extract_npm_error_syscall "$log")"
    if [[ -n "$error_syscall" ]]; then
        echo "  npm syscall: ${error_syscall}"
    fi

    error_errno="$(extract_npm_error_errno "$log")"
    if [[ -n "$error_errno" ]]; then
        echo "  npm errno: ${error_errno}"
    fi

    debug_log="$(extract_npm_debug_log_path "$log" || true)"
    if [[ -n "$debug_log" ]]; then
        echo "  npm debug log: ${debug_log}"
    fi

    first_error="$(extract_first_npm_error_line "$log")"
    if [[ -n "$first_error" ]]; then
        echo "  First npm error: ${first_error}"
    fi
}

install_openclaw_npm() {
    local spec="$1"
    local log
    mktempfile log
    if ! run_verified_npm_global_install "$spec" "$log"; then
        local attempted_build_tool_fix=false
        if auto_install_build_tools_for_npm_failure "$log"; then
            attempted_build_tool_fix=true
            ui_info "Retrying npm install after build tools setup"
            if run_verified_npm_global_install "$spec" "$log"; then
                ui_success "OpenClaw npm package installed"
                return 0
            fi
        fi

        print_npm_failure_diagnostics "$spec" "$log"

        if [[ "$VERBOSE" != "1" ]]; then
            if [[ "$attempted_build_tool_fix" == "true" ]]; then
                ui_warn "npm install still failed after build tools setup; showing last log lines"
            else
                ui_warn "npm install failed; showing last log lines"
            fi
            tail -n 80 "$log" >&2 || true
        fi

        if grep -q "ENOTEMPTY: directory not empty, rename .*openclaw" "$log"; then
            ui_warn "npm left stale directory; cleaning and retrying"
            cleanup_npm_stale_rename_dirs || return 1
            if run_verified_npm_global_install "$spec" "$log"; then
                ui_success "OpenClaw npm package installed"
                return 0
            fi
            return 1
        fi
        if grep -q "EEXIST" "$log"; then
            local conflict=""
            conflict="$(extract_openclaw_conflict_path "$log" || true)"
            if [[ -n "$conflict" ]] && cleanup_openclaw_bin_conflict "$conflict"; then
                if run_verified_npm_global_install "$spec" "$log"; then
                    ui_success "OpenClaw npm package installed"
                    return 0
                fi
                return 1
            fi
            ui_error "npm failed because an openclaw binary already exists"
            if [[ -n "$conflict" ]]; then
                ui_info "Remove or move ${conflict}, then retry"
            fi
            ui_info "Or rerun with: npm install -g --force ${spec}"
        fi
        return 1
    fi
    ui_success "OpenClaw npm package installed"
    return 0
}

TAGLINES=()
TAGLINES+=("Your terminal just grew claws—type something and let the bot pinch the busywork.")
TAGLINES+=("Welcome to the command line: where dreams compile and confidence segfaults.")
TAGLINES+=("I run on caffeine, JSON5, and the audacity of \"it worked on my machine.\"")
TAGLINES+=("Gateway online—please keep hands, feet, and appendages inside the shell at all times.")
TAGLINES+=("I speak fluent bash, mild sarcasm, and aggressive tab-completion energy.")
TAGLINES+=("One CLI to rule them all, and one more restart because you changed the port.")
TAGLINES+=("Your .env is showing; don't worry, I'll pretend I didn't see it.")
TAGLINES+=("I'll do the boring stuff while you dramatically stare at the logs like it's cinema.")
TAGLINES+=("I'm not saying your workflow is chaotic... I'm just bringing a linter and a helmet.")
TAGLINES+=("Type the command with confidence—nature will provide the stack trace if needed.")
TAGLINES+=("I don't judge, but your missing API keys are absolutely judging you.")
TAGLINES+=("I can grep it, git blame it, and gently roast it—pick your coping mechanism.")
TAGLINES+=("Hot reload for config, cold sweat for deploys.")
TAGLINES+=("I'm the assistant your terminal demanded, not the one your sleep schedule requested.")
TAGLINES+=("I keep secrets like a vault... unless you print them in debug logs again.")
TAGLINES+=("Automation with claws: minimal fuss, maximal pinch.")
TAGLINES+=("If you're lost, run doctor; if you're brave, run prod; if you're wise, run tests.")
TAGLINES+=("Your task has been queued; your dignity has been deprecated.")
TAGLINES+=("I'm not magic—I'm just extremely persistent with retries and coping strategies.")
TAGLINES+=("It's not \"failing,\" it's \"discovering new ways to configure the same thing wrong.\"")
TAGLINES+=("I read logs so you can keep pretending you don't have to.")
TAGLINES+=("If something's on fire, I can't extinguish it—but I can write a beautiful postmortem.")
TAGLINES+=("I'll refactor your busywork like it owes me money.")
TAGLINES+=("Say \"stop\" and I'll stop—say \"ship\" and we'll both learn a lesson.")
TAGLINES+=("I'm the reason your shell history looks like a hacker-movie montage.")
TAGLINES+=("I'm like tmux: confusing at first, then suddenly you can't live without me.")
TAGLINES+=("I can run local, remote, or purely on vibes—results may vary with DNS.")
TAGLINES+=("If you can describe it, I can probably automate it—or at least make it funnier.")
TAGLINES+=("Your config is valid, your assumptions are not.")
TAGLINES+=("Claws out, commit in—let's ship something mildly responsible.")
TAGLINES+=("I'll butter your workflow like a lobster roll: messy, delicious, effective.")
TAGLINES+=("Shell yeah—I'm here to pinch the toil and leave you the glory.")
TAGLINES+=("If it's repetitive, I'll automate it; if it's hard, I'll bring jokes and a rollback plan.")
TAGLINES+=("WhatsApp, but make it ✨engineering✨.")
TAGLINES+=("Turning \"I'll reply later\" into \"my bot replied instantly\".")
TAGLINES+=("The only crab in your contacts you actually want to hear from. 🦞")
TAGLINES+=("Chat automation for people who peaked at IRC.")
TAGLINES+=("Because Siri wasn't answering at 3AM.")
TAGLINES+=("IPC, but it's your phone.")
TAGLINES+=("The UNIX philosophy meets your DMs.")
TAGLINES+=("curl for conversations.")
TAGLINES+=("WhatsApp Business, but without the business.")
TAGLINES+=("Meta wishes they shipped this fast.")
TAGLINES+=("End-to-end encrypted, Zuck-to-Zuck excluded.")
TAGLINES+=("The only bot Mark can't train on your DMs.")
TAGLINES+=("WhatsApp automation without the \"please accept our new privacy policy\".")
TAGLINES+=("Chat APIs that don't require a Senate hearing.")
TAGLINES+=("Because Threads wasn't the answer either.")
TAGLINES+=("Your messages, your servers, Meta's tears.")
TAGLINES+=("Siri's competent cousin.")
TAGLINES+=("Works on Android. Crazy concept, we know.")
TAGLINES+=("No \$999 stand required.")
TAGLINES+=("We ship features faster than Apple ships calculator updates.")
TAGLINES+=("Your AI assistant, now without the \$3,499 headset.")
TAGLINES+=("Think different. Actually think.")
TAGLINES+=("Ah, the fruit tree company! 🍎")

HOLIDAY_NEW_YEAR="New Year's Day: New year, new config—same old EADDRINUSE, but this time we resolve it like grown-ups."
HOLIDAY_LUNAR_NEW_YEAR="Lunar New Year: May your builds be lucky, your branches prosperous, and your merge conflicts chased away with fireworks."
HOLIDAY_CHRISTMAS="Christmas: Ho ho ho—Santa's little claw-sistant is here to ship joy, roll back chaos, and stash the keys safely."
HOLIDAY_EID="Eid al-Fitr: Celebration mode: queues cleared, tasks completed, and good vibes committed to main with clean history."
HOLIDAY_DIWALI="Diwali: Let the logs sparkle and the bugs flee—today we light up the terminal and ship with pride."
HOLIDAY_EASTER="Easter: I found your missing environment variable—consider it a tiny CLI egg hunt with fewer jellybeans."
HOLIDAY_HANUKKAH="Hanukkah: Eight nights, eight retries, zero shame—may your gateway stay lit and your deployments stay peaceful."
HOLIDAY_HALLOWEEN="Halloween: Spooky season: beware haunted dependencies, cursed caches, and the ghost of node_modules past."
HOLIDAY_THANKSGIVING="Thanksgiving: Grateful for stable ports, working DNS, and a bot that reads the logs so nobody has to."
HOLIDAY_VALENTINES="Valentine's Day: Roses are typed, violets are piped—I'll automate the chores so you can spend time with humans."

append_holiday_taglines() {
    local today
    local month_day
    today="$(date -u +%Y-%m-%d 2>/dev/null || date +%Y-%m-%d)"
    month_day="$(date -u +%m-%d 2>/dev/null || date +%m-%d)"

    case "$month_day" in
        "01-01") TAGLINES+=("$HOLIDAY_NEW_YEAR") ;;
        "02-14") TAGLINES+=("$HOLIDAY_VALENTINES") ;;
        "10-31") TAGLINES+=("$HOLIDAY_HALLOWEEN") ;;
        "12-25") TAGLINES+=("$HOLIDAY_CHRISTMAS") ;;
    esac

    case "$today" in
        "2025-01-29"|"2026-02-17"|"2027-02-06") TAGLINES+=("$HOLIDAY_LUNAR_NEW_YEAR") ;;
        "2025-03-30"|"2025-03-31"|"2026-03-20"|"2027-03-10") TAGLINES+=("$HOLIDAY_EID") ;;
        "2025-10-20"|"2026-11-08"|"2027-10-28") TAGLINES+=("$HOLIDAY_DIWALI") ;;
        "2025-04-20"|"2026-04-05"|"2027-03-28") TAGLINES+=("$HOLIDAY_EASTER") ;;
        "2025-11-27"|"2026-11-26"|"2027-11-25") TAGLINES+=("$HOLIDAY_THANKSGIVING") ;;
        "2025-12-15"|"2025-12-16"|"2025-12-17"|"2025-12-18"|"2025-12-19"|"2025-12-20"|"2025-12-21"|"2025-12-22"|"2026-12-05"|"2026-12-06"|"2026-12-07"|"2026-12-08"|"2026-12-09"|"2026-12-10"|"2026-12-11"|"2026-12-12"|"2027-12-25"|"2027-12-26"|"2027-12-27"|"2027-12-28"|"2027-12-29"|"2027-12-30"|"2027-12-31"|"2028-01-01") TAGLINES+=("$HOLIDAY_HANUKKAH") ;;
    esac
}

pick_tagline() {
    append_holiday_taglines
    local count=${#TAGLINES[@]}
    if [[ "$count" -eq 0 ]]; then
        echo "$DEFAULT_TAGLINE"
        return
    fi
    if [[ -n "${OPENCLAW_TAGLINE_INDEX:-}" ]]; then
        if [[ "${OPENCLAW_TAGLINE_INDEX}" =~ ^[0-9]+$ ]]; then
            local idx=$((OPENCLAW_TAGLINE_INDEX % count))
            echo "${TAGLINES[$idx]}"
            return
        fi
    fi
    local idx=$((RANDOM % count))
    echo "${TAGLINES[$idx]}"
}

TAGLINE=$(pick_tagline)

NO_ONBOARD=${OPENCLAW_NO_ONBOARD:-0}
NO_PROMPT=${OPENCLAW_NO_PROMPT:-0}
DRY_RUN=${OPENCLAW_DRY_RUN:-0}
INSTALL_METHOD=${OPENCLAW_INSTALL_METHOD:-}
INSTALL_RUNTIME=${OPENCLAW_RUNTIME:-node}
BUN_PATH=${OPENCLAW_BUN_PATH:-}
VERSION_EXPLICIT=${OPENCLAW_VERSION:+1}
OPENCLAW_VERSION=${OPENCLAW_VERSION:-latest}
USE_BETA=${OPENCLAW_BETA:-0}
GIT_DIR=${OPENCLAW_GIT_DIR:-"$(resolve_openclaw_effective_home)/openclaw"}
GIT_DIR_EXPLICIT=${OPENCLAW_GIT_DIR:+1}
GIT_UPDATE=${OPENCLAW_GIT_UPDATE:-1}
NPM_LOGLEVEL="${OPENCLAW_NPM_LOGLEVEL:-error}"
VERBOSE="${OPENCLAW_VERBOSE:-0}"
VERIFY_INSTALL="${OPENCLAW_VERIFY_INSTALL:-0}"
OPENCLAW_BIN=""
PNPM_CMD=()
GIT_REF_KIND=""
HELP=0

print_usage() {
    cat <<EOF
OpenClaw installer (macOS + Linux)

Support: https://community.openclaw.ai/
FAQ: https://docs.openclaw.ai/help/faq

Usage:
  curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash -s -- [options]

Options:
  --install-method, --method npm|git   Install via npm (default) or from a git checkout
  --npm                               Shortcut for --install-method npm
  --git, --github                     Shortcut for --install-method git
  --version <version|dist-tag|spec>    npm install target (default: latest)
  --runtime node|bun                  Runtime (default: node); Bun uses the OpenClaw fork
  --bun-path <absolute path>          Use an existing OpenClaw Bun fork executable
  --beta                               Use beta if available, else latest
  --git-dir, --dir <path>             Checkout directory (default: ~/openclaw)
  --no-git-update                     Skip rebasing local main (Git fetches can still occur)
  --no-onboard                          Skip onboarding (non-interactive)
  --no-prompt                           Disable prompts (required in CI/automation)
  --verify                              Run a post-install smoke verify
  --dry-run                             Print what would happen (no changes)
  --verbose                             Print debug output (set -x, npm verbose)
  --help, -h                            Show this help

Environment variables:
  OPENCLAW_INSTALL_METHOD=git|npm
  OPENCLAW_RUNTIME=node|bun
  OPENCLAW_BUN_PATH=/absolute/path/to/bun
  OPENCLAW_VERSION=latest|beta|<semver>|<spec>
  OPENCLAW_BETA=0|1
  OPENCLAW_GIT_DIR=...
  OPENCLAW_GIT_UPDATE=0|1
  OPENCLAW_NO_PROMPT=1
  OPENCLAW_VERIFY_INSTALL=1
  OPENCLAW_DRY_RUN=1
  OPENCLAW_NO_ONBOARD=1
  OPENCLAW_VERBOSE=1
  OPENCLAW_NPM_LOGLEVEL=error|warn|notice  Default: error (hide npm deprecation noise)
Examples:
  curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash
  curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash -s -- --no-onboard
  curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash -s -- --no-onboard --verify
  curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash -s -- --install-method git --version main
  curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash -s -- --install-method git --no-onboard
EOF
}

parse_args() {
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --no-onboard)
                NO_ONBOARD=1
                shift
                ;;
            --onboard)
                NO_ONBOARD=0
                shift
                ;;
            --dry-run)
                DRY_RUN=1
                shift
                ;;
            --verbose)
                VERBOSE=1
                shift
                ;;
            --verify)
                VERIFY_INSTALL=1
                shift
                ;;
            --no-prompt)
                NO_PROMPT=1
                shift
                ;;
            --help|-h)
                HELP=1
                shift
                ;;
            --install-method|--method|--version|--git-dir|--dir|--runtime|--bun-path)
                if [[ $# -lt 2 || "${2:-}" == --* ]]; then
                    ui_error "Missing value for $1"
                    return 2
                fi
                case "$1" in
                    --install-method|--method) INSTALL_METHOD="$2" ;;
                    --version)
                        OPENCLAW_VERSION="$2"
                        VERSION_EXPLICIT=${2:+1}
                        ;;
                    --runtime) INSTALL_RUNTIME="$2" ;;
                    --bun-path) BUN_PATH="$2" ;;
                    --git-dir|--dir)
                        GIT_DIR="$2"
                        GIT_DIR_EXPLICIT=${2:+1}
                        ;;
                esac
                shift 2
                ;;
            --beta)
                USE_BETA=1
                shift
                ;;
            --npm)
                INSTALL_METHOD="npm"
                shift
                ;;
            --git|--github)
                INSTALL_METHOD="git"
                shift
                ;;
            --no-git-update)
                GIT_UPDATE=0
                shift
                ;;
            *)
                ui_error "Unknown option: $1"
                return 2
                ;;
        esac
    done
    local number='(0|[1-9][0-9]*)'
    local prerelease="($number|[0-9]*[A-Za-z-][0-9A-Za-z-]*)"
    local build='[0-9A-Za-z-]+'
    local version_pattern="^v?${number}[.]${number}[.]$number(-$prerelease([.]$prerelease)*)?([+]$build([.]$build)*)?$"
    if [[ "$USE_BETA" == 1 && -n "$VERSION_EXPLICIT" ]] &&
        { [[ "$OPENCLAW_VERSION" =~ $version_pattern ]] || is_explicit_package_install_spec "$OPENCLAW_VERSION"; }; then
        ui_info "Explicit version ${OPENCLAW_VERSION} takes precedence over --beta"
        USE_BETA=0
    fi
}

configure_verbose() {
    if [[ "$VERBOSE" != "1" ]]; then
        return 0
    fi
    if [[ "$NPM_LOGLEVEL" == "error" ]]; then
        NPM_LOGLEVEL="notice"
    fi
    set -x
}

is_promptable() {
    if [[ "$NO_PROMPT" == "1" ]]; then
        return 1
    fi
    if has_controlling_tty; then
        return 0
    fi
    return 1
}

prompt_choice() {
    local prompt="$1"
    local answer=""
    if ! is_promptable; then
        return 1
    fi
    echo -e "$prompt" > /dev/tty
    read -r answer < /dev/tty || true
    echo "$answer"
}

choose_install_method_interactive() {
    local detected_checkout="$1"

    if ! is_promptable; then
        return 1
    fi

    if [[ -n "$GUM" ]] && gum_is_tty; then
        local header selection
        header="Detected OpenClaw checkout in: ${detected_checkout}
Choose install method"
        selection="$("$GUM" choose \
            --header "$header" \
            --cursor-prefix "❯ " \
            "git  · update this checkout and use it" \
            "npm  · install globally via npm" < /dev/tty || true)"

        case "$selection" in
            git*)
                echo "git"
                return 0
                ;;
            npm*)
                echo "npm"
                return 0
                ;;
        esac
        return 1
    fi

    local choice=""
    choice="$(prompt_choice "$(cat <<EOF
${WARN}→${NC} Detected a OpenClaw source checkout in: ${INFO}${detected_checkout}${NC}
Choose install method:
  1) Update this checkout (git) and use it
  2) Install global via npm (migrate away from git)
Enter 1 or 2:
EOF
)" || true)"

    case "$choice" in
        1)
            echo "git"
            return 0
            ;;
        2)
            echo "npm"
            return 0
            ;;
    esac

    return 1
}

detect_openclaw_checkout() {
    local dir="$1"
    if [[ ! -f "$dir/package.json" ]]; then
        return 1
    fi
    if [[ ! -f "$dir/pnpm-workspace.yaml" ]]; then
        return 1
    fi
    if ! grep -q '"name"[[:space:]]*:[[:space:]]*"openclaw"' "$dir/package.json" 2>/dev/null; then
        return 1
    fi
    echo "$dir"
    return 0
}


is_macos_admin_user() {
    if [[ "$OS" != "macos" ]]; then
        return 0
    fi
    if is_root; then
        return 0
    fi
    id -Gn "$(id -un)" 2>/dev/null | grep -qw "admin"
}

print_homebrew_admin_fix() {
    local current_user
    current_user="$(id -un 2>/dev/null || echo "${USER:-current user}")"
    ui_error "Homebrew installation requires a macOS Administrator account"
    echo "Current user (${current_user}) is not in the admin group."
    echo "Fix options:"
    echo "  1) Use an Administrator account and re-run the installer."
    echo "  2) Ask an Administrator to grant admin rights, then sign out/in:"
    echo "     sudo dseditgroup -o edit -a ${current_user} -t user admin"
    echo "Then retry:"
    echo "  curl -fsSL https://openclaw.ai/install.sh | bash"
}

install_homebrew() {
    if [[ "$OS" == "macos" ]]; then
        if ! command -v brew &> /dev/null; then
            if ! is_macos_admin_user; then
                print_homebrew_admin_fix
                exit 1
            fi
            ui_info "Homebrew not found, installing"

            run_with_safe_stdin run_remote_bash "https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh" || return $?


            if [[ -f "/opt/homebrew/bin/brew" ]]; then
                eval "$(/opt/homebrew/bin/brew shellenv)"
            elif [[ -f "/usr/local/bin/brew" ]]; then
                eval "$(/usr/local/bin/brew shellenv)"
            fi
            ui_success "Homebrew installed"
        else
            ui_success "Homebrew already installed"
        fi
    fi
}


parse_node_version_components_for_binary() {
    local node_bin="${1:-node}"
    if ! command -v "$node_bin" &> /dev/null && [[ ! -x "$node_bin" ]]; then
        return 1
    fi
    local version major minor patch
    version="$("$node_bin" -v 2>/dev/null || true)"
    version="${version#"${version%%[![:space:]]*}"}"
    version="${version%"${version##*[![:space:]]}"}"



    if [[ ! "$version" =~ ^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-(0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(\.(0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$ ]]; then
        return 1
    fi
    major="${BASH_REMATCH[1]}"
    minor="${BASH_REMATCH[2]}"
    patch="${BASH_REMATCH[3]}"

    local component
    for component in "$major" "$minor" "$patch"; do
        if ((${#component} > 16)) ||
            ((${#component} == 16 && 10#$component > 9007199254740991)); then
            return 1
        fi
    done
    if [[ -n "${BASH_REMATCH[4]}" ]] && ((major <= 26)); then
        return 1
    fi
    echo "${major} ${minor} ${patch}"
    return 0
}

node_major_version() {
    local version_components major minor patch
    version_components="$(parse_node_version_components_for_binary node || true)"
    read -r major minor patch <<< "$version_components"
    if [[ "$major" =~ ^[0-9]+$ && "$minor" =~ ^[0-9]+$ ]]; then
        echo "$major"
        return 0
    fi
    return 1
}

node_version_components_are_supported() {
    local major="$1"
    local minor="$2"
    local patch="$3"

    case "$major" in
        24)
            ((minor > NODE_24_MIN_MINOR)) ||
                ((minor == NODE_24_MIN_MINOR && patch >= NODE_24_MIN_PATCH))
            ;;
        26)
            ((minor > NODE_26_MIN_MINOR)) ||
                ((minor == NODE_26_MIN_MINOR && patch >= NODE_26_MIN_PATCH))
            ;;
        *)
            ((major > 26))
            ;;
    esac
}

node_version_is_supported() {
    local version_components major minor patch
    version_components="$(parse_node_version_components_for_binary node || true)"
    read -r major minor patch <<< "$version_components"
    if [[ ! "$major" =~ ^[0-9]+$ || ! "$minor" =~ ^[0-9]+$ || ! "$patch" =~ ^[0-9]+$ ]]; then
        return 1
    fi
    node_version_components_are_supported "$major" "$minor" "$patch"
}


NODE_PACKAGE_ENGINE=">=24.16.0 <25 || >=26.1.0"

node_components_satisfy_package_engine() {
    local major="$1" minor="$2" patch="$3" range="$4"
    local clause lower_major lower_minor lower_patch upper_major upper_minor upper_patch matched=1

    local pattern='^[[:space:]]*>=[[:space:]]*v?([0-9]+)\.([0-9]+)\.([0-9]+)([[:space:]]+<[[:space:]]*v?([0-9]+)(\.([0-9]+)\.([0-9]+))?)?[[:space:]]*$'
    while :; do
        clause="${range%%||*}"
        [[ "$clause" =~ $pattern ]] || return 2
        lower_major="${BASH_REMATCH[1]}" lower_minor="${BASH_REMATCH[2]}" lower_patch="${BASH_REMATCH[3]}"
        upper_major="${BASH_REMATCH[5]}" upper_minor="${BASH_REMATCH[7]:-0}" upper_patch="${BASH_REMATCH[8]:-0}"
        if ((major > lower_major || (major == lower_major && minor > lower_minor) || (major == lower_major && minor == lower_minor && patch >= lower_patch))) &&
            { [[ -z "$upper_major" ]] || ((major < upper_major || (major == upper_major && minor < upper_minor) || (major == upper_major && minor == upper_minor && patch < upper_patch))); }; then
            matched=0
        fi
        [[ "$range" == *'||'* ]] || break
        range="${range#*||}"
    done
    return "$matched"
}

resolve_node_package_engine() {
    local engine="" verdict=0
    if [[ "$INSTALL_METHOD" == git ]]; then

        local manifest="" pattern='"engines"[[:space:]]*:[[:space:]]*\{[^}]*"node"[[:space:]]*:[[:space:]]*"([^"]+)"'
        manifest="$(cat "$1/package.json" 2>/dev/null || true)"
        if [[ "$manifest" =~ $pattern ]]; then
            engine="${BASH_REMATCH[1]}"
        fi
    else

        if ! command -v npm >/dev/null 2>&1; then
            return 0
        fi

        if [[ "$USE_BETA" == 1 ]]; then
            OPENCLAW_VERSION="$(bounded_probe_output 'beta tag' resolve_beta_version || true)"
            if [[ -n "$OPENCLAW_VERSION" ]]; then
                ui_info "Beta tag detected (${OPENCLAW_VERSION})"
            else
                OPENCLAW_VERSION=latest
                ui_warn "Could not resolve beta tag; using latest"
            fi
            USE_BETA=0
        fi
        if can_resolve_registry_package_version "$OPENCLAW_VERSION"; then
            if ! engine="$(bounded_probe_output 'package Node requirement' installer_npm_view "openclaw@${OPENCLAW_VERSION}" engines.node --fetch-timeout=5000 --fetch-retries=0)"; then
                engine=""
            fi
        fi
    fi
    if [[ -n "$engine" ]]; then
        node_components_satisfy_package_engine 0 0 0 "$engine" || verdict=$?
        if [[ "$verdict" != 2 ]]; then
            NODE_PACKAGE_ENGINE="$engine"
            NODE_SUPPORTED_VERSION_LABEL="$engine"
            return 0
        fi
    fi
    ui_warn "Could not resolve target Node requirement; using ${NODE_PACKAGE_ENGINE}"
}

node_binary_is_supported() {
    local node_bin="$1"
    local version_components major minor patch
    version_components="$(parse_node_version_components_for_binary "$node_bin" || true)"
    read -r major minor patch <<< "$version_components"
    if [[ ! "$major" =~ ^[0-9]+$ || ! "$minor" =~ ^[0-9]+$ || ! "$patch" =~ ^[0-9]+$ ]]; then
        return 1
    fi
    node_version_components_are_supported "$major" "$minor" "$patch" &&
        node_components_satisfy_package_engine "$major" "$minor" "$patch" "$NODE_PACKAGE_ENGINE" &&
        node_binary_has_safe_sqlite "$node_bin"
}

ensure_node() {
    load_nvm_for_node_detection || return 1
    local phase
    for phase in bootstrap target; do

        if [[ "$phase" == bootstrap ]] && { [[ "$INSTALL_METHOD" != npm ]] || command -v npm >/dev/null 2>&1; }; then
            continue
        fi
        resolve_node_package_engine "$@"
        if ! node_binary_is_supported node; then
            use_supported_nvm_node || promote_supported_node_binary || true
        fi
        if ! check_node; then
            if [[ "${NVM_DETECTED:-0}" == "1" ]]; then
                install_node_with_existing_nvm || return 1
            else
                install_homebrew || return $?
                install_node || return 1
            fi
        fi
        ensure_default_node_active_shell || return 1
        if [[ "$INSTALL_METHOD" == npm ]] && ! command -v npm >/dev/null 2>&1; then
            ui_error "The installer couldn’t find npm. Install npm for your version of Node.js, then run the installer again."
            return 1
        fi
    done
}

prepend_path_dir() {
    local dir="${1%/}"
    if [[ -z "$dir" || ! -d "$dir" ]]; then
        return 1
    fi
    local current=":${PATH:-}:"
    current="${current//:${dir}:/:}"
    current="${current#:}"
    current="${current%:}"
    if [[ -n "$current" ]]; then
        export PATH="${dir}:${current}"
    else
        export PATH="${dir}"
    fi
    refresh_shell_command_cache
}

bash_login_rc_path() {
    if [[ -r "$HOME/.bash_profile" ]]; then
        echo "$HOME/.bash_profile"
    elif [[ -r "$HOME/.bash_login" ]]; then
        echo "$HOME/.bash_login"
    else
        echo "$HOME/.profile"
    fi
}

fish_config_dir() {
    echo "${XDG_CONFIG_HOME:-$HOME/.config}/fish"
}

persist_shell_path_prepend() {
    local dir="${1%/}"
    if [[ -z "$dir" ]]; then
        return 1
    fi

    local path_expr="${2:-$dir}"
    local shell_name="${SHELL:-}"
    shell_name="${shell_name##*/}"
    local bash_login_rc
    bash_login_rc="$(bash_login_rc_path)"

    local zsh_rc_dir="${ZDOTDIR:-$HOME}"
    local targets=()
    local fish_rc="$HOME/.config/fish/conf.d/openclaw.fish"
    case "$shell_name" in
        bash)
            targets+=("bash:$HOME/.bashrc" "bash:$bash_login_rc")
            [[ -e "$zsh_rc_dir/.zshrc" || -L "$zsh_rc_dir/.zshrc" ]] && targets+=("zsh:$zsh_rc_dir/.zshrc")
            [[ -e "$zsh_rc_dir/.zprofile" || -L "$zsh_rc_dir/.zprofile" ]] && targets+=("zsh:$zsh_rc_dir/.zprofile")
            [[ -e "$fish_rc" || -L "$fish_rc" ]] && targets+=("fish:$fish_rc")
            ;;
        zsh)
            targets+=("zsh:$zsh_rc_dir/.zshrc" "zsh:$zsh_rc_dir/.zprofile")
            [[ -e "$HOME/.bashrc" || -L "$HOME/.bashrc" ]] && targets+=("bash:$HOME/.bashrc")
            [[ -e "$bash_login_rc" || -L "$bash_login_rc" ]] && targets+=("bash:$bash_login_rc")
            [[ -e "$fish_rc" || -L "$fish_rc" ]] && targets+=("fish:$fish_rc")
            ;;
        fish)
            targets+=("fish:$fish_rc")
            [[ -e "$HOME/.bashrc" || -L "$HOME/.bashrc" ]] && targets+=("bash:$HOME/.bashrc")
            [[ -e "$bash_login_rc" || -L "$bash_login_rc" ]] && targets+=("bash:$bash_login_rc")
            [[ -e "$zsh_rc_dir/.zshrc" || -L "$zsh_rc_dir/.zshrc" ]] && targets+=("zsh:$zsh_rc_dir/.zshrc")
            [[ -e "$zsh_rc_dir/.zprofile" || -L "$zsh_rc_dir/.zprofile" ]] && targets+=("zsh:$zsh_rc_dir/.zprofile")
            ;;
        *)
            echo ""
            ui_warn "Could not identify your shell from SHELL=${SHELL:-unset}; PATH was not persisted"
            echo "  Add this directory to PATH in your shell startup file: ${dir}"
            echo "  Bash/zsh: export PATH=\"${path_expr}:\$PATH\""
            echo "  Fish: fish_add_path -- \"${path_expr}\""
            return 0
            ;;
    esac

    local target contract rc path_line failed=0
    for target in "${targets[@]}"; do
        contract="${target%%:*}"
        rc="${target#*:}"
        if [[ "$contract" == "fish" ]]; then
            if [[ "${3:-prepend}" == append ]]; then
                path_line="fish_add_path --move --prepend -- \"${path_expr}\""
            else
                path_line="fish_add_path -- \"${path_expr}\""
            fi
        else
            path_line="export PATH=\"${path_expr}:\$PATH\""
        fi
        if ! persist_path_line_to_profile "$rc" "$path_line" "${3:-prepend}"; then
            failed=1
        fi
    done
    return "$failed"
}

resolve_safe_profile_target() {
    local profile="$1" current="$1" link parent resolved hops=0
    local home_real
    home_real="$(cd "$HOME" 2>/dev/null && pwd -P)" || return 1
    while [[ -L "$current" ]]; do
        ((hops += 1))
        if (( hops > 40 )); then
            ui_warn "Refusing to update profile symlink loop: ${profile}" >&2
            return 1
        fi
        link="$(readlink "$current")" || return 1
        parent="$(dirname "$current")"
        if [[ "$link" == /* ]]; then
            current="$link"
        else
            current="$parent/$link"
        fi
        parent="$(cd "$(dirname "$current")" 2>/dev/null && pwd -P)" || {
            ui_warn "Refusing profile symlink with missing parent: ${profile}" >&2
            return 1
        }
        current="$parent/$(basename "$current")"
    done
    parent="$(cd "$(dirname "$current")" 2>/dev/null && pwd -P)" || return 1
    resolved="$parent/$(basename "$current")"
    case "$resolved" in
        "$home_real"/*) ;;
        *)
            ui_warn "Refusing profile symlink outside your home: ${profile}" >&2
            return 1
            ;;
    esac
    if [[ ! -f "$resolved" || -L "$resolved" ]]; then
        ui_warn "Refusing non-regular profile target: ${profile}" >&2
        return 1
    fi
    local owner current_uid
    current_uid="$(id -u)"
    owner="$(stat -c '%u' "$resolved" 2>/dev/null || stat -f '%u' "$resolved" 2>/dev/null || true)"
    if [[ "$owner" != "$current_uid" ]]; then
        ui_warn "Refusing profile target not owned by the current user: ${profile}" >&2
        return 1
    fi
    printf '%s\n' "$resolved"
}

prepare_safe_profile_parent() {
    local profile="$1" parent ancestor home_real ancestor_real parent_real
    parent="$(dirname "$profile")"
    ancestor="$parent"
    home_real="$(cd "$HOME" 2>/dev/null && pwd -P)" || return 1
    while [[ ! -d "$ancestor" ]]; do
        if [[ -e "$ancestor" || -L "$ancestor" ]]; then
            ui_warn "Refusing non-directory shell profile parent: ${profile}"
            return 1
        fi
        ancestor="$(dirname "$ancestor")"
    done
    ancestor_real="$(cd "$ancestor" 2>/dev/null && pwd -P)" || return 1
    case "$ancestor_real" in
        "$home_real"|"$home_real"/*) ;;
        *)
            ui_warn "Refusing shell profile parent outside your home: ${profile}"
            return 1
            ;;
    esac
    mkdir -p "$parent" || return 1
    parent_real="$(cd "$parent" 2>/dev/null && pwd -P)" || return 1
    case "$parent_real" in
        "$home_real"|"$home_real"/*) ;;
        *)
            ui_warn "Refusing shell profile parent outside your home: ${profile}"
            return 1
            ;;
    esac
}

persist_path_line_to_profile() {
    local profile="$1" path_line="$2" rc tmp_rc original_mode
    local placement="${3:-prepend}"
    rc="$profile"
    if [[ -L "$profile" ]]; then
        rc="$(resolve_safe_profile_target "$profile")" || return 1
    elif [[ -e "$profile" && ! -f "$profile" ]]; then
        ui_warn "Refusing non-regular shell profile: ${profile}"
        return 1
    fi

    prepare_safe_profile_parent "$rc" || return 1
    local current_line
    if [[ "$placement" == append ]]; then
        current_line="$(tail -n 1 "$rc" 2>/dev/null || true)"
    else
        current_line="$(sed -n '1p' "$rc" 2>/dev/null || true)"
    fi
    if [[ "$current_line" == "$path_line" ]]; then
        return 0
    fi
    tmp_rc="$(mktemp "${rc}.openclaw-tmp.XXXXXX")"
    TMPFILES+=("$tmp_rc")
    if [[ -f "$rc" ]]; then
        if ! cp -p "$rc" "$tmp_rc"; then
            ui_warn "Failed to copy shell profile: ${profile}"
            return 1
        fi
        original_mode="$(stat -c '%a' "$rc" 2>/dev/null || stat -f '%Lp' "$rc" 2>/dev/null)" || return 1
        chmod u+w "$tmp_rc" || return 1
    fi
    if ! {
        [[ "$placement" != prepend ]] || printf '%s\n' "$path_line"
        if [[ -f "$rc" ]]; then
            grep -Fvx "$path_line" "$rc" || true
        fi
        [[ "$placement" != append ]] || printf '\n%s\n' "$path_line"
    } > "$tmp_rc"; then
        ui_warn "Failed to write shell profile: ${profile}"
        return 1
    fi
    if [[ -n "${original_mode:-}" ]]; then
        chmod "$original_mode" "$tmp_rc" || return 1
    fi
    mv "$tmp_rc" "$rc" || return 1
}

promote_supported_node_binary() {
    local candidates=()
    local candidate dir seen_dirs=":"

    while IFS= read -r candidate; do
        candidates+=("$candidate")
    done < <(type -P -a node 2>/dev/null || true)

    candidates+=(
        "/usr/bin/node"
        "/usr/local/bin/node"
        "/opt/homebrew/bin/node"
        "/opt/homebrew/opt/${NODE_BREW_FORMULA}/bin/node"
        "/usr/local/opt/${NODE_BREW_FORMULA}/bin/node"

        "/opt/homebrew/opt/node@24/bin/node"
        "/usr/local/opt/node@24/bin/node"
    )

    for candidate in "${candidates[@]}"; do
        if [[ -z "$candidate" || ! -x "$candidate" ]]; then
            continue
        fi
        if dir="$(cd "$(dirname "$candidate")" && pwd 2>/dev/null)"; then
            :
        else
            dir=""
        fi
        if [[ -z "$dir" || "$seen_dirs" == *":$dir:"* ]]; then
            continue
        fi
        seen_dirs="${seen_dirs}${dir}:"
        if node_binary_is_supported "$candidate"; then
            prepend_path_dir "$dir" || continue
            if [[ "$OS" == "linux" && "${NVM_DETECTED:-0}" != "1" ]]; then
                persist_shell_path_prepend "$dir" || true
            fi
            ui_info "Using Node.js runtime at ${candidate}"
            return 0
        fi
    done

    return 1
}

print_active_node_paths() {
    if ! command -v node &> /dev/null; then
        return 1
    fi
    local node_path node_version npm_path npm_version
    node_path="$(command -v node 2>/dev/null || true)"
    node_version="$(node -v 2>/dev/null || true)"
    ui_info "Active Node.js: ${node_version:-unknown} (${node_path:-unknown})"

    if command -v npm &> /dev/null; then
        npm_path="$(command -v npm 2>/dev/null || true)"
        npm_version="$(npm -v --global 2>/dev/null || true)"
        ui_info "Active npm: ${npm_version:-unknown} (${npm_path:-unknown})"
    fi
    return 0
}

ensure_macos_default_node_active() {
    if [[ "$OS" != "macos" ]]; then
        return 0
    fi

    local brew_node_prefix=""
    if command -v brew &> /dev/null; then
        brew_node_prefix="$(brew --prefix "${NODE_BREW_FORMULA}" 2>/dev/null || true)"
        if [[ -n "$brew_node_prefix" && -x "${brew_node_prefix}/bin/node" ]]; then
            export PATH="${brew_node_prefix}/bin:$PATH"
            refresh_shell_command_cache
        fi
    fi

    if node_binary_is_supported node; then
        return 0
    fi

    if [[ -z "$brew_node_prefix" || ! -x "${brew_node_prefix}/bin/node" ]]; then
        ui_error "Homebrew ${NODE_BREW_FORMULA} is not installed on disk"
        echo "The previous 'brew install' step appears to have failed."
        echo "Re-run 'brew install ${NODE_BREW_FORMULA}' directly or rerun the installer with --verbose to see the underlying error."
        return 1
    fi


    ui_error "Homebrew ${NODE_BREW_FORMULA} $(node -v 2>/dev/null || echo "missing") does not meet OpenClaw's Node.js requirement (${NODE_PACKAGE_ENGINE})"
    echo "Run 'brew update && brew upgrade ${NODE_BREW_FORMULA}', then rerun the installer."
    return 1
}

ensure_default_node_active_shell() {
    if node_binary_is_supported node; then
        return 0
    fi

    local active_path active_version
    active_path="$(command -v node 2>/dev/null || echo "not found")"
    active_version="$(node -v 2>/dev/null || echo "missing")"

    ui_error "Active Node.js must be ${NODE_SUPPORTED_VERSION_LABEL} but this shell is using ${active_version} (${active_path})"
    print_active_node_paths || true

    echo "Install/select Node.js ${NODE_DEFAULT_MAJOR} and check that it is first on PATH, then rerun installer."
    return 1
}

load_nvm_for_node_detection() {
    local nvm_dir="${NVM_DIR:-}" profile
    # Keep the reasons for protecting nvm so recovery describes the same scan.
    NVM_TRACES=()
    if [[ -n "$nvm_dir" ]]; then
        NVM_TRACES+=('NVM_DIR is set. If stale, run unset NVM_DIR in this terminal.')
    fi
    if [[ -d "$HOME/.nvm" ]]; then
        NVM_TRACES+=('Directory ~/.nvm exists. Move it aside only if you no longer use it.')
    fi

    for profile in "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile" \
        "${ZDOTDIR:-$HOME}/.zshrc" "${ZDOTDIR:-$HOME}/.zprofile"; do
        if [[ -r "$profile" ]] && grep -Eq '^[[:space:]]*([^#[:space:]].*)?(NVM_DIR|nvm[.]sh)' "$profile"; then
            NVM_TRACES+=("Check the nvm lines in ${profile} and remove only stale entries.")
        fi
    done
    NVM_DETECTED=0
    if (( ${#NVM_TRACES[@]} )) || command -v nvm >/dev/null 2>&1; then
        NVM_DETECTED=1
    fi

    if [[ ! -s "$nvm_dir/nvm.sh" && -s "$HOME/.nvm/nvm.sh" ]]; then
        nvm_dir="$HOME/.nvm"
    fi
    if [[ -n "$nvm_dir" && -s "$nvm_dir/nvm.sh" ]]; then
        export NVM_DIR="$nvm_dir"

        # shellcheck disable=SC1090,SC1091
        if ! . "$NVM_DIR/nvm.sh" --no-use; then
            ui_error "Could not load existing nvm at ${NVM_DIR}; load it in your shell and rerun the installer"
            return 1
        fi
    fi
    refresh_shell_command_cache
}

use_supported_nvm_node() {
    command -v nvm >/dev/null 2>&1 || return 1
    local candidate version
    for candidate in "${NVM_DIR:-$HOME/.nvm}"/versions/node/*/bin/node; do
        [[ -x "$candidate" ]] || continue
        node_binary_is_supported "$candidate" || continue
        version="${candidate%/bin/node}"
        version="${version##*/}"
        nvm use --silent "$version" || return 1
        refresh_shell_command_cache
        node_binary_is_supported node || return 1
        ui_info "Using existing nvm Node.js ${version} for this installation (${NVM_DIR})"
        echo "  Shell profiles and the nvm default are unchanged. For later commands, run: nvm use ${version}"
        return 0
    done
    return 1
}

install_node_with_existing_nvm() {
    local reason="no compatible Node.js runtime is available"
    local retry="Rerun the installer to resume Node.js setup."
    if [[ "${1:-}" == npm-prefix ]]; then
        reason="the active npm prefix is not writable"
        retry="Rerun the installer to configure ~/.npm-global for user-local npm installs."
    fi
    if ! command -v nvm >/dev/null 2>&1; then
        ui_warn "Detected nvm traces but could not load nvm (${reason})"
        echo "Still using nvm? Set and export NVM_DIR to the directory containing nvm.sh, then rerun the installer."
        # A cached nvm command can disappear on hash -r, leaving no settings to
        # list. Bash 3.2 aborts on an empty array expansion under nounset.
        if [[ -n "${NVM_TRACES[0]:-}" ]]; then
            echo "If you uninstalled nvm, clear only the stale settings listed below."
            printf '  %s\n' "${NVM_TRACES[@]}"
        else
            echo "The nvm command is no longer available. Check your shell startup files."
        fi
        echo "  ${retry}"
        ui_error "Installation stopped without changing Node.js or npm settings"
        return 1
    fi

    local default_version default_note="Your existing default alias setting will be preserved."
    default_version="$(nvm version default 2>/dev/null || true)"
    case "$default_version" in
        v*|system) default_note="Keep current default ${default_version}; if nvm refreshes aliases, pin default to ${default_version}." ;;
        *)
            if [[ -n "${NVM_DIR:-}" && ! -e "$NVM_DIR/alias/default" ]]; then
                default_note="nvm will also create its currently unset default alias."
            fi
            ;;
    esac
    ui_warn "Existing nvm detected; ${reason}"
    echo "Load your existing nvm in your shell, then run:"
    echo "  nvm install ${NODE_DEFAULT_MAJOR}"
    echo "  nvm use ${NODE_DEFAULT_MAJOR}"
    echo "nvm install can refresh LTS aliases; check your default with: nvm version default"
    echo "Then rerun the installer. Shell profiles will not be changed."

    local answer=""
    if is_promptable; then
        answer="$(prompt_choice "Install Node.js ${NODE_DEFAULT_MAJOR} in your existing nvm (${NVM_DIR}) for this session? ${default_note} [y/N]" || true)"
    fi
    case "$answer" in
        y|Y|yes|YES)
            ui_info "Installing Node.js ${NODE_DEFAULT_MAJOR} in existing nvm (${NVM_DIR}). ${default_note}"
            local install_result=0
            nvm install "$NODE_DEFAULT_MAJOR" || install_result=$?

            case "$default_version" in
                v*|system)
                    if [[ "$(nvm version default 2>/dev/null || true)" != "$default_version" ]]; then
                        ui_info "Preserving the previous default: nvm alias default ${default_version} (approved)"
                        nvm alias default "$default_version" || return 1
                    fi
                    ;;
            esac
            if [[ "$install_result" -ne 0 ]]; then
                ui_error "nvm install failed; any downloaded files remain in ${NVM_DIR}. Fix the reported error and rerun the command above."
                return 1
            fi
            nvm use --silent "$NODE_DEFAULT_MAJOR" || return 1
            refresh_shell_command_cache
            ensure_default_node_active_shell || return 1
            ui_info "nvm default now resolves to: $(nvm version default 2>/dev/null || true)"
            ui_success "Using nvm Node.js $(node -v) for this installation; shell profiles unchanged"
            ;;
        *)
            ui_error "Installation stopped without changing Node.js; run the nvm commands above to continue"
            return 1
            ;;
    esac
}

check_node() {
    if command -v node &> /dev/null; then
        NODE_VERSION="$(node_major_version || true)"
        if node_binary_is_supported node; then
            ui_success "Node.js v$(node -v | cut -d'v' -f2) found"
            warn_node_security_patch "$(node -v)"
            print_active_node_paths || true
            return 0
        else
            if [[ -n "$NODE_VERSION" ]]; then
                ui_info "Node.js $(node -v) found, but it doesn't meet the runtime requirements"
            else
                ui_info "Node.js found but its version could not be parsed"
            fi
            return 1
        fi
    else
        ui_info "Node.js not found"
        return 1
    fi
}

finish_linux_node_install() {
    if ! node_binary_is_supported node; then
        promote_supported_node_binary || true
    fi
    if ! node_binary_is_supported node; then
        local active_path active_version
        active_path="$(command -v node 2>/dev/null || echo "not found")"
        active_version="$(node -v 2>/dev/null || echo "missing")"
        ui_error "Installed Node.js must be ${NODE_SUPPORTED_VERSION_LABEL} but this shell is using ${active_version} (${active_path})"
        echo "Upgrade the system Node.js package or install Node.js ${NODE_DEFAULT_MAJOR} manually, then rerun the installer."
        exit 1
    fi

    ui_success "Node.js v$(node -v | cut -d'v' -f2) installed"
    print_active_node_paths || true
}

install_node_with_apk() {
    ui_info "Installing Node.js via apk (Alpine Linux detected)"
    if is_root; then
        run_required_step "Installing Node.js" apk add --no-cache nodejs npm
    else
        run_required_step "Installing Node.js" sudo apk add --no-cache nodejs npm
    fi

    promote_supported_node_binary || true
    if node_binary_is_supported node; then
        finish_linux_node_install
        return 0
    fi

    local apk_node_version
    apk_node_version="$(node -v 2>/dev/null || echo "missing")"
    ui_warn "Alpine nodejs package installed ${apk_node_version}, which does not meet the Node and SQLite runtime contract"
    ui_info "Trying Alpine nodejs-current package"
    if is_root; then
        run_required_step "Installing nodejs-current" apk add --no-cache nodejs-current npm
    else
        run_required_step "Installing nodejs-current" sudo apk add --no-cache nodejs-current npm
    fi

    promote_supported_node_binary || true
    if node_binary_is_supported node; then
        finish_linux_node_install
        return 0
    fi

    local active_path active_version sqlite_version
    active_path="$(command -v node 2>/dev/null || echo "not found")"
    active_version="$(node -v 2>/dev/null || echo "missing")"
    sqlite_version="$(node_binary_sqlite_version node)"
    ui_error "Alpine apk repositories did not provide Node.js with WAL-reset-safe SQLite; found ${active_version} with SQLite ${sqlite_version} (${active_path})"
    echo "Use an official node:26.15.1-alpine container or a glibc-based host until Alpine ships patched SQLite, then rerun the installer."
    exit 1
}

install_node_with_user_prefix() {
    local cli_installer prefix node_bin_dir
    prefix="${HOME}/.openclaw"
    node_bin_dir="${prefix}/tools/node/bin"
    mktempfile cli_installer

    run_required_step "Downloading user-space Node.js installer" \
        download_validated_script "https://openclaw.ai/install-cli.sh" "$cli_installer"

    # shellcheck disable=SC2016
    run_required_step "Installing user-space Node.js" \
        env OPENCLAW_INSTALL_CLI_SH_NO_RUN=1 OPENCLAW_PREFIX="$prefix" \
        bash -c '
            set -euo pipefail
            source "$1"
            install_node "$(os_detect)" "$(arch_detect)"
        ' openclaw-install-node "$cli_installer"

    prepend_path_dir "$node_bin_dir"
    persist_shell_path_prepend "$node_bin_dir" "\$HOME/.openclaw/tools/node/bin" || true
    finish_linux_node_install
}

should_install_node_with_user_prefix() {
    { command -v dnf &> /dev/null || command -v yum &> /dev/null; } &&
        node_version_is_supported && ! node_binary_has_safe_sqlite node
}

install_node() {
    if [[ "$OS" == "macos" ]]; then
        ui_info "Installing Node.js via Homebrew"
        if ! run_quiet_step "Installing ${NODE_BREW_FORMULA}" brew install "${NODE_BREW_FORMULA}"; then
            echo "Re-run with --verbose or run 'brew install ${NODE_BREW_FORMULA}' directly, then rerun the installer."
            exit 1
        fi
        brew link "${NODE_BREW_FORMULA}" --overwrite --force 2>/dev/null || true
        if ! ensure_macos_default_node_active; then
            exit 1
        fi
        ui_success "Node.js installed"
        print_active_node_paths || true
    elif [[ "$OS" == "linux" ]]; then
        if ! require_sudo suggest-install-cli &&
            ! { command -v pacman &> /dev/null && is_arch_linux; } &&
            ! { command -v apk &> /dev/null && is_alpine_linux; } &&
            ! should_install_node_with_user_prefix; then
            ui_error "Could not get administrator privileges with sudo"
            echo "  Check your sudo access or re-run as root."
            print_install_cli_hint
            return 1
        fi

        if command -v zypper &> /dev/null && is_opensuse; then
            ui_info "Using a user-space Node.js runtime on openSUSE"
            install_node_with_user_prefix
            return
        fi

        ui_info "Installing Linux build tools (make/g++/cmake/python3)"
        if install_build_tools_linux; then
            ui_success "Build tools installed"
        else
            ui_warn "Continuing without auto-installing build tools"
        fi



        if should_install_node_with_user_prefix; then
            ui_info "Using a user-space Node.js runtime because the system Node.js links unsafe SQLite"
            install_node_with_user_prefix
            return 0
        fi


        if command -v pacman &> /dev/null && is_arch_linux; then
            ui_info "Installing Node.js via pacman (Arch-based distribution detected)"
            if is_root; then
                run_required_step "Installing Node.js" pacman -Sy --noconfirm nodejs npm
            else
                run_required_step "Installing Node.js" sudo pacman -Sy --noconfirm nodejs npm
            fi
            finish_linux_node_install
            return 0
        fi

        if command -v apk &> /dev/null && is_alpine_linux; then
            install_node_with_apk
            return 0
        fi

        ui_info "Installing Node.js via NodeSource"
        if command -v apt-get &> /dev/null; then
            local tmp setup_url
            setup_url="https://deb.nodesource.com/setup_${NODE_LINUX_DEFAULT_MAJOR}.x"
            mktempfile tmp
            run_required_step "Downloading NodeSource setup script" download_validated_script "$setup_url" "$tmp"
            if is_root; then
                run_required_step "Configuring NodeSource repository" bash "$tmp"
                run_required_step "Installing Node.js" apt_get_install nodejs
            else
                run_required_step "Configuring NodeSource repository" sudo -E bash "$tmp"
                run_required_step "Installing Node.js" apt_get_install nodejs
            fi
        elif command -v dnf &> /dev/null; then
            local tmp setup_url
            setup_url="https://rpm.nodesource.com/setup_${NODE_LINUX_DEFAULT_MAJOR}.x"
            mktempfile tmp
            run_required_step "Downloading NodeSource setup script" download_validated_script "$setup_url" "$tmp"
            if is_root; then
                run_required_step "Configuring NodeSource repository" bash "$tmp"
                run_required_step "Installing Node.js" dnf install -y -q --disablerepo='*' --enablerepo=nodesource-nodejs nodejs
            else
                run_required_step "Configuring NodeSource repository" sudo bash "$tmp"
                run_required_step "Installing Node.js" sudo dnf install -y -q --disablerepo='*' --enablerepo=nodesource-nodejs nodejs
            fi
        elif command -v yum &> /dev/null; then
            local tmp setup_url
            setup_url="https://rpm.nodesource.com/setup_${NODE_LINUX_DEFAULT_MAJOR}.x"
            mktempfile tmp
            run_required_step "Downloading NodeSource setup script" download_validated_script "$setup_url" "$tmp"
            if is_root; then
                run_required_step "Configuring NodeSource repository" bash "$tmp"
                run_required_step "Installing Node.js" yum install -y -q --disablerepo='*' --enablerepo=nodesource-nodejs nodejs
            else
                run_required_step "Configuring NodeSource repository" sudo bash "$tmp"
                run_required_step "Installing Node.js" sudo yum install -y -q --disablerepo='*' --enablerepo=nodesource-nodejs nodejs
            fi
        else
            ui_error "Could not detect package manager"
            echo "Please install Node.js ${NODE_DEFAULT_MAJOR} manually: https://nodejs.org"
            exit 1
        fi

        finish_linux_node_install
    fi
}


check_git() {
    if command -v git &> /dev/null && {
        [[ "${OS:-}" != macos || "$INSTALL_METHOD" != git ]] || (git --version &> /dev/null)
    }; then
        ui_success "Git already installed"
        return 0
    fi
    ui_info "Git not found, installing it now"
    return 1
}

print_install_cli_hint() {
    if command -v apk &> /dev/null; then
        return 0
    fi
    echo "  If Git is already installed, you can install without administrator access:"
    echo "    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install-cli.sh | bash"
    echo "  Without Git, ask an administrator to install it first."
    echo "  By default, this installs the latest release under ~/.openclaw."
    echo "  Other options: https://docs.openclaw.ai/install/installer#install-clish"
}

require_sudo() {
    if [[ "$OS" != "linux" ]]; then
        return 0
    fi
    if is_root; then
        return 0
    fi
    if command -v sudo &> /dev/null; then
        if ! sudo -n true >/dev/null 2>&1; then
            ui_info "Administrator privileges required; enter your password"
            sudo -v || return $?
        fi
        return 0
    fi
    ui_error "sudo is required for system installs on Linux"
    echo "  Install sudo or re-run as root."
    [[ "${1:-}" != suggest-install-cli ]] || print_install_cli_hint
    exit 1
}

install_git() {
    if [[ "$OS" == "macos" ]]; then
        install_homebrew
        run_quiet_step "Installing Git" brew install git
        if [[ "$INSTALL_METHOD" == git ]] && ! git --version &> /dev/null; then
            ui_error "Git still won't run ($(command -v git || echo 'not found')). Check that your shell uses Homebrew's Git."
            return 1
        fi
    elif [[ "$OS" == "linux" ]]; then
        require_sudo
        local -a git_cmd=()
        if command -v apk &> /dev/null && is_alpine_linux; then
            git_cmd=(apk add --no-cache git)
        elif command -v apt-get &> /dev/null; then
            run_quiet_step "Updating package index" apt_get_update
            git_cmd=(apt_get_install git)
        elif command -v pacman &> /dev/null && is_arch_linux; then
            git_cmd=(pacman -Sy --noconfirm git)
        elif command -v zypper &> /dev/null && is_opensuse; then
            git_cmd=(zypper --non-interactive install --no-recommends git-core)
        elif command -v dnf &> /dev/null; then
            git_cmd=(dnf install -y -q git)
        elif command -v yum &> /dev/null; then
            git_cmd=(yum install -y -q git)
        else
            ui_error "Could not detect package manager for Git"
            echo "Install git with your system package manager, then rerun the installer."
            exit 1
        fi
        if [[ "${git_cmd[0]}" != "apt_get_install" ]] && ! is_root; then
            git_cmd=(sudo "${git_cmd[@]}")
        fi
        run_quiet_step "Installing Git" "${git_cmd[@]}"
    fi
    ui_success "Git installed"
}


fix_npm_permissions() {
    if [[ "$OS" != "linux" ]]; then
        return 0
    fi

    local npm_prefix
    npm_prefix="$(npm config get prefix --global 2>/dev/null || true)"
    if [[ -z "$npm_prefix" ]]; then
        return 0
    fi

    if [[ -w "$npm_prefix" || -w "$npm_prefix/lib" ]]; then
        return 0
    fi

    if [[ "${NVM_DETECTED:-0}" == "1" ]]; then

        ui_warn "npm global prefix is not writable: ${npm_prefix}; preserving nvm-compatible npm settings"
        use_supported_nvm_node || install_node_with_existing_nvm npm-prefix || return 1
        npm_prefix="$(npm config get prefix --global 2>/dev/null || true)"
        if [[ -n "$npm_prefix" && ( -w "$npm_prefix" || -w "$npm_prefix/lib" ) ]]; then
            return 0
        fi
        ui_error "The selected nvm runtime still has an unwritable npm prefix (${npm_prefix}); check your npm config before rerunning"
        return 1
    fi

    ui_warn "npm global prefix is not writable: ${npm_prefix}"
    ui_warn "The installer will switch npm's user prefix to ${HOME}/.npm-global; npm normally writes that setting to ~/.npmrc."
    ui_info "Configuring npm for user-local installs"
    mkdir -p "$HOME/.npm-global" || return 1
    npm config set prefix "$HOME/.npm-global" --location=user --no-update-notifier < /dev/null || return 1
    ui_warn "Avoid sudo npm i -g for future OpenClaw updates; use npm i -g openclaw@latest so npm keeps using this user prefix instead of a different global prefix."

    persist_shell_path_prepend "$HOME/.npm-global/bin" "\$HOME/.npm-global/bin" || true

    export PATH="$HOME/.npm-global/bin:$PATH"
    ui_success "npm configured for user installs"
}

ensure_openclaw_bin_link() {
    local npm_root="" staged_launcher="${1:-}"
    npm_root="$(npm root -g 2>/dev/null || true)"
    local launcher="${npm_root}/openclaw/openclaw.mjs"
    local check_launcher="${staged_launcher:-$launcher}"
    if [[ -z "$npm_root" || ! -x "$check_launcher" ]] || ! "$check_launcher" --version >/dev/null 2>&1; then
        return 1
    fi
    local npm_bin=""
    npm_bin="$(npm_global_bin_dir || true)"
    if [[ -z "$npm_bin" ]]; then
        return 1
    fi
    mkdir -p "$npm_bin" || return 1
    local target="${npm_bin}/openclaw" temp=""
    if [[ ! -L "$target" || "$(readlink "$target")" != "$launcher" ]]; then
        if [[ -e "$target" || -L "$target" ]] && ! is_npm_openclaw_shim "$target" "$launcher" "$staged_launcher"; then
            [[ -n "$staged_launcher" ]] && cleanup_openclaw_bin_conflict "$target" || return 1
            [[ ! -e "$target" && ! -L "$target" ]] || return 1
        fi
        temp="$(mktemp "${npm_bin}/.openclaw-link.XXXXXX")" || return 1
        TMPFILES+=("$temp")
        rm -f "$temp" || return 1
        ln -s "$launcher" "$temp" || return 1
        mv -f "$temp" "$target" || return 1
        ui_info "Published openclaw bin link at ${target}"
    fi

    [[ -n "$staged_launcher" ]] || "$target" --version >/dev/null 2>&1
}


is_wsl() {
    [[ -n "${WSL_DISTRO_NAME:-}" ]] && return 0
    grep -qi microsoft /proc/version 2>/dev/null
}

check_existing_openclaw() {
    local candidate
    while IFS= read -r candidate; do
        [[ -n "$candidate" ]] || continue
        [[ -f "$candidate.cmd" ]] && is_wsl && continue
        ui_info "Existing OpenClaw installation detected, upgrading"
        return 0
    done < <(type -aP openclaw 2>/dev/null || true)
    return 1
}

pnpm_cmd_pretty() {
    if [[ ${#PNPM_CMD[@]} -eq 0 ]]; then
        echo ""
        return 1
    fi
    printf '%s' "${PNPM_CMD[*]}"
    return 0
}

ensure_pnpm() {
    local repo_dir="${1:-$PWD}"
    local spec version pnpm_dir corepack_cmd="" npm_cmd lifecycle_arg selected_version
    spec="$(repo_pnpm_spec "$repo_dir" || true)"
    [[ "$spec" == pnpm@* ]] || spec="pnpm@12.15.0"
    version="${spec#pnpm@}"
    version="${version%%+*}"
    pnpm_dir="$(mktemp -d "${TMPDIR:-/tmp}/openclaw-pnpm.XXXXXX")" || return 1
    TMPFILES+=("$pnpm_dir")
    corepack_cmd="$(command -v corepack || true)"
    if [[ -n "$corepack_cmd" ]]; then
        ui_info "Selecting repo pnpm ${version} via Corepack"
        set_pnpm_cmd "$pnpm_dir/pnpm"
        if "$corepack_cmd" enable --install-directory "$pnpm_dir" pnpm &&
            selected_version="$(run_pnpm -C "$repo_dir" --version 2>/dev/null)" &&
            [[ "$selected_version" == "$version" ]]; then
            ui_success "pnpm ready ($(pnpm_cmd_pretty))"
            return 0
        fi
        ui_warn "Corepack could not provision pnpm; falling back to npm"
    fi

    ui_info "Installing pnpm ${version} via npm"
    npm_cmd="$(command -v npm)"
    lifecycle_arg="$(npm_lifecycle_allow_arg "$npm_cmd" "pnpm@${version}" "$repo_dir" "pnpm@${version}")" || return 1

    "$npm_cmd" install -g --prefix "$pnpm_dir/npm" "pnpm@${version}" ${lifecycle_arg:+"$lifecycle_arg"} || {
        ui_error "Could not provision pnpm ${version} for ${repo_dir}"
        echo "Fix the npm error above, then rerun the installer. If npm printed nothing, rerun with npm_config_loglevel=error to see the error."
        return 1
    }
    set_pnpm_cmd "$pnpm_dir/npm/bin/pnpm"
    if [[ ! -x "${PNPM_CMD[0]}" ]] || ! selected_version="$(run_pnpm -C "$repo_dir" --version 2>/dev/null)" || [[ "$selected_version" != "$version" ]]; then
        ui_error "Could not provision pnpm ${version} for ${repo_dir}"
        echo "npm finished without a usable pnpm; rerun the installer, and if it still fails, share the pnpm version and a short description of the failure at https://community.openclaw.ai/"
        return 1
    fi
    ui_success "pnpm ready ($(pnpm_cmd_pretty))"
}

ensure_user_local_bin_on_path() {
    local target="$HOME/.local/bin"
    mkdir -p "$target"

    prepend_path_dir "$target"
    persist_shell_path_prepend "$target" "\$HOME/.local/bin" || true
}

npm_global_bin_dir() {
    local npm_cmd="${1:-npm}" prefix=""
    prefix="$(bounded_probe_output "npm prefix -g" "$npm_cmd" prefix -g || true)"
    if [[ -n "$prefix" ]]; then
        if [[ "$prefix" == /* ]]; then
            echo "${prefix%/}/bin"
            return 0
        fi
    fi

    prefix="$(bounded_probe_output "npm config get prefix" "$npm_cmd" config get prefix --global || true)"
    if [[ -n "$prefix" && "$prefix" != "undefined" && "$prefix" != "null" ]]; then
        if [[ "$prefix" == /* ]]; then
            echo "${prefix%/}/bin"
            return 0
        fi
    fi

    echo ""
    return 1
}

canonicalize_dir() {
    local dir="$1"
    if [[ -z "$dir" || ! -d "$dir" ]]; then
        return 1
    fi
    (cd "$dir" 2>/dev/null && pwd -P) || return 1
}

openclaw_package_version() {
    local package_json="$1"
    if [[ ! -f "$package_json" ]]; then
        echo "unknown"
        return 0
    fi

    local version=""
    if command -v node >/dev/null 2>&1; then
        version="$(node -e 'const fs = require("fs"); const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); process.stdout.write(String(pkg.version || "unknown"));' "$package_json" 2>/dev/null || true)"
    fi
    if [[ -z "$version" ]]; then
        version="$(sed -n -E 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/p' "$package_json" | head -n1)"
    fi
    echo "${version:-unknown}"
}

emit_npm_root_candidate() {
    local root="${1%/}"
    if [[ -n "$root" && "$root" == /* ]]; then
        echo "$root"
    fi
}

collect_openclaw_npm_root_candidates() {
    local root=""
    root="$(npm root -g 2>/dev/null || true)"
    emit_npm_root_candidate "$root"

    local npm_cmd=""
    while IFS= read -r npm_cmd; do
        [[ -n "$npm_cmd" ]] || continue
        root="$("$npm_cmd" root -g 2>/dev/null || true)"
        emit_npm_root_candidate "$root"
    done < <(type -aP npm 2>/dev/null | awk '!seen[$0]++' || true)

    local extra_root=""
    local old_ifs="$IFS"
    IFS=":"
    for extra_root in ${OPENCLAW_INSTALL_EXTRA_NPM_ROOTS:-}; do
        emit_npm_root_candidate "$extra_root"
    done
    IFS="$old_ifs"

    emit_npm_root_candidate "/opt/homebrew/lib/node_modules"
    emit_npm_root_candidate "/usr/local/lib/node_modules"
    emit_npm_root_candidate "/usr/lib/node_modules"

    local manager_dir=""
    local candidate=""
    for manager_dir in "${NVM_DIR:-}" "$HOME/.nvm"; do
        [[ -n "$manager_dir" && -d "$manager_dir" ]] || continue
        for candidate in "$manager_dir"/versions/node/*/lib/node_modules; do
            [[ -d "$candidate" ]] && emit_npm_root_candidate "$candidate"
        done
    done

    for manager_dir in "${FNM_DIR:-}" "$HOME/.fnm" "$HOME/.local/share/fnm"; do
        [[ -n "$manager_dir" && -d "$manager_dir" ]] || continue
        for candidate in "$manager_dir"/node-versions/*/installation/lib/node_modules; do
            [[ -d "$candidate" ]] && emit_npm_root_candidate "$candidate"
        done
    done

    for manager_dir in "${VOLTA_HOME:-}" "$HOME/.volta"; do
        [[ -n "$manager_dir" && -d "$manager_dir" ]] || continue
        for candidate in "$manager_dir"/tools/image/node/*/lib/node_modules; do
            [[ -d "$candidate" ]] && emit_npm_root_candidate "$candidate"
        done
    done
}

find_openclaw_global_installs() {
    local seen="|"
    local npm_root=""
    while IFS= read -r npm_root; do
        [[ -n "$npm_root" ]] || continue
        local package_dir="${npm_root%/}/openclaw"
        local package_json="${package_dir}/package.json"
        [[ -f "$package_json" ]] || continue

        local real_package_dir=""
        real_package_dir="$(canonicalize_dir "$package_dir" || true)"
        [[ -n "$real_package_dir" ]] || real_package_dir="$package_dir"
        case "$seen" in
            *"|${real_package_dir}|"*) continue ;;
        esac
        seen="${seen}${real_package_dir}|"

        local version=""
        version="$(openclaw_package_version "$package_json")"
        printf '%s\t%s\t%s\n' "$version" "$real_package_dir" "$npm_root"
    done < <(collect_openclaw_npm_root_candidates)
}

warn_duplicate_openclaw_global_installs() {
    local installs=()
    local line=""
    while IFS= read -r line; do
        [[ -n "$line" ]] && installs+=("$line")
    done < <(find_openclaw_global_installs)

    if [[ "${#installs[@]}" -le 1 ]]; then
        return 0
    fi

    ui_warn "Multiple OpenClaw global installs detected"
    echo "  Different Node/npm environments can run different OpenClaw versions."

    local active_node active_npm active_openclaw
    active_node="$(command -v node 2>/dev/null || true)"
    active_npm="$(command -v npm 2>/dev/null || true)"
    active_openclaw="${OPENCLAW_BIN:-}"
    if [[ -z "$active_openclaw" ]]; then
        active_openclaw="$(type -P openclaw 2>/dev/null || true)"
    fi
    echo -e "  Active node: ${INFO}${active_node:-none}${NC}"
    echo -e "  Active npm: ${INFO}${active_npm:-none}${NC}"
    echo -e "  Active openclaw: ${INFO}${active_openclaw:-none}${NC}"
    echo ""
    echo "  Found installs:"

    local install version package_dir npm_root
    for install in "${installs[@]}"; do
        IFS=$'\t' read -r version package_dir npm_root <<< "$install"
        echo -e "    - ${INFO}${version:-unknown}${NC}  ${package_dir}"
        echo -e "      npm root: ${MUTED}${npm_root}${NC}"
    done

    echo ""
    echo "  Keep one install source, then remove stale installs with that environment's npm:"
    echo "    npm uninstall -g openclaw"
}

refresh_shell_command_cache() {
    hash -r 2>/dev/null || true
}

path_has_dir() {
    local path="$1"
    local dir="${2%/}"
    if [[ -z "$dir" ]]; then
        return 1
    fi
    case ":${path}:" in
        *":${dir}:"*) return 0 ;;
        *) return 1 ;;
    esac
}

openclaw_ahead_of_dir() {
    local first=""
    path_has_dir "$ORIGINAL_PATH" "$1" || return 0
    first="$(PATH="$ORIGINAL_PATH" type -P openclaw 2>/dev/null || true)"
    if [[ -n "$first" && -x "$1/openclaw" && ! "$first" -ef "$1/openclaw" ]]; then
        echo "$first"
    fi
}

warn_shell_path_missing_dir() {
    local dir="${1%/}"
    local label="$2"
    if [[ -z "$dir" ]]; then
        return 0
    fi
    local shadowing_claw=""
    shadowing_claw="$(openclaw_ahead_of_dir "$dir")"
    if [[ -z "$shadowing_claw" ]] && path_has_dir "$ORIGINAL_PATH" "$dir"; then
        return 0
    fi

    local version=""
    if [[ -n "${NVM_DIR:-}" && "$dir" == "$NVM_DIR"/versions/node/*/bin ]]; then
        version="${dir%/bin}"
        version="${version##*/}"
    fi
    if [[ -z "$shadowing_claw" && -n "$version" ]]; then
        ui_info "OpenClaw was installed under nvm Node.js ${version}"
        echo "  For this shell and future shells, run: nvm use ${version}"
        echo "  Shell profiles were not changed."
        return 0
    fi



    local dir_home_form="\$HOME${dir#"$HOME"}"
    local managed_node_bin="$HOME/.openclaw/tools/node/bin"
    local managed_node_home_form="\$HOME/.openclaw/tools/node/bin"
    if [[ ! -d "$managed_node_bin" || ! -d "$dir" ||
        "$(canonicalize_dir "$managed_node_bin" || true)" != "$(canonicalize_dir "$dir" || true)" ]]; then
        managed_node_bin=""
        managed_node_home_form=""
    fi
    local shell_name="${SHELL:-}" quoted_dir fish_dir quote_escape="'\\''"
    shell_name="${shell_name##*/}"

    quoted_dir="${managed_node_bin:-$dir}"
    fish_dir="$quoted_dir"

    quoted_dir="${quoted_dir//\'/$quote_escape}"
    quoted_dir="'$quoted_dir'"
    fish_dir="${fish_dir//\\/\\\\}"
    fish_dir="${fish_dir//\"/\\\"}"
    fish_dir="${fish_dir//\$/\\\$}"
    echo ""
    if [[ -n "$shadowing_claw" ]]; then
        ui_warn "Another openclaw comes before the new install on PATH"
        echo "  First on PATH: ${shadowing_claw}"
        echo "  New install: ${dir}/openclaw"
    else
        ui_warn "PATH missing ${label}: ${dir}"
        echo "  This directory was not on PATH when the installer started."
    fi
    case "$shell_name" in
        bash|zsh)
            echo "  For this shell, run:"
            printf "    export PATH=%s:\"\$PATH\"; hash -r\n" "$quoted_dir"
            ;;
        fish)
            echo "  For this shell, run:"
            printf "    set -gx PATH \"%s\" \$PATH\n" "$fish_dir"
            ;;
        *)
            echo "  Add this directory to PATH using your shell's syntax. Examples:"
            printf "    Bash/zsh: export PATH=%s:\"\$PATH\"; hash -r\n" "$quoted_dir"
            printf "    Fish: set -gx PATH \"%s\" \$PATH\n" "$fish_dir"
            ;;
    esac
    if [[ -n "$shadowing_claw" && -n "$version" ]]; then
        echo "  If a new terminal does not inherit an nvm bin directory on PATH, load nvm after any startup file line that adds ${shadowing_claw%/*}."
        echo "  This install uses nvm's Node.js ${version}."
        echo "  If the older OpenClaw still comes first in a new terminal, run the command above there."
        return 0
    fi
    if [[ -n "$shadowing_claw" ]]; then
        echo "  For future shells, add the command for your shell at the end of its startup file, after any line that adds ${shadowing_claw%/*}."
        return 0
    fi
    shadowing_claw="$(PATH="$ORIGINAL_PATH" type -P openclaw 2>/dev/null || true)"
    if [[ -n "$shadowing_claw" && -x "$dir/openclaw" && "$shadowing_claw" != "$dir/openclaw" ]]; then
        echo "  Until then, openclaw in this shell runs a different install: ${shadowing_claw}"
    fi

    local zsh_rc_dir="${ZDOTDIR:-$HOME}"
    local bash_login_rc
    bash_login_rc="$(bash_login_rc_path)"
    local fish_root
    fish_root="$(fish_config_dir)"
    local -a fish_files=("$fish_root/config.fish" "$fish_root/conf.d/openclaw.fish")
    local -a startup_files
    case "$shell_name" in
        bash) startup_files=("$HOME/.bashrc" "$bash_login_rc") ;;
        zsh) startup_files=("$zsh_rc_dir/.zshrc" "$zsh_rc_dir/.zprofile") ;;
        fish) startup_files=("${fish_files[@]}") ;;
        *) startup_files=("$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile" "$zsh_rc_dir/.zshrc" "$zsh_rc_dir/.zprofile" "${fish_files[@]}") ;;
    esac
    case "$shell_name" in
        zsh)
            echo "  For future shells, make sure the same line is in ~/.zshrc (or \$ZDOTDIR/.zshrc if you set ZDOTDIR), after any line that sets PATH."
            if [[ -f "$zsh_rc_dir/.zlogin" ]]; then
                printf '  Login shells read %s after .zshrc. If it sets PATH, add the same line at its end too.\n' "$zsh_rc_dir/.zlogin"
            fi
            ;;
        bash)
            echo "  For future shells, make sure the same line is in ~/.bashrc and ~/${bash_login_rc##*/}, after any line that sets PATH."
            ;;
        fish)
            if [[ -n "${XDG_CONFIG_HOME:-}" ]]; then
                echo "  For future shells, make sure the same line is in ${fish_root}/config.fish, after any line that sets PATH."
            else
                echo "  For future shells, make sure the same line is in ~/.config/fish/config.fish, after any line that sets PATH."
            fi
            ;;
        *)
            echo "  For future shells, check your shell startup file."
            ;;
    esac
    local rc
    for rc in "${startup_files[@]}"; do
        if [[ -f "$rc" ]] && {
            grep -Fq "$dir" "$rc" || grep -Fq "$dir_home_form" "$rc" ||
                { [[ -n "$managed_node_bin" ]] && { grep -Fq "$managed_node_bin" "$rc" || grep -Fq "$managed_node_home_form" "$rc"; }; }
        }; then
            printf '  If your shell reads %s and it adds this directory to PATH, reloading it may help.\n' "$rc"
            return 0
        fi
    done
}

openclaw_command_for_user() {
    local claw="${1:-}"
    if [[ -z "$claw" ]]; then
        echo "openclaw"
        return 0
    fi

    local original_claw=""
    original_claw="$(PATH="$ORIGINAL_PATH" type -P openclaw 2>/dev/null || true)"
    if [[ "$original_claw" == "$claw" ]]; then
        echo "openclaw"
        return 0
    fi

    local quoted_claw=""
    printf -v quoted_claw '%q' "$claw"
    echo "$quoted_claw"
}

ensure_npm_global_bin_on_path() {
    local bin_dir=""
    bin_dir="$(npm_global_bin_dir || true)"
    if [[ -n "$bin_dir" ]]; then
        export PATH="${bin_dir}:$PATH"
    fi
}

maybe_nodenv_rehash() {
    if command -v nodenv &> /dev/null; then
        nodenv rehash >/dev/null 2>&1 || true
    fi
}

bounded_probe_output() {
    local label="$1"
    shift
    local timeout_seconds="${OPENCLAW_INSTALL_PROBE_TIMEOUT_SECONDS:-5}"
    local output_file timeout_file pid watchdog status=0
    output_file="$(mktemp)"
    timeout_file="$(mktemp)"
    TMPFILES+=("$output_file" "$timeout_file")

    "$@" >"$output_file" 2>/dev/null &
    pid="$!"

    (
        local sleeper


        trap 'exit' TERM
        trap '
            for sleeper in $(jobs -p); do
                kill "$sleeper" 2>/dev/null || true
                wait "$sleeper" 2>/dev/null || true
            done
        ' EXIT
        sleep "$timeout_seconds" &
        wait "$!"
        if kill -0 "$pid" 2>/dev/null; then
            printf '1' >"$timeout_file"
            kill "$pid" 2>/dev/null || true
            sleep 0.1 &
            wait "$!"
            kill -9 "$pid" 2>/dev/null || true
        fi
    ) &
    watchdog="$!"

    wait "$pid" 2>/dev/null || status=$?
    kill "$watchdog" 2>/dev/null || true
    wait "$watchdog" 2>/dev/null || true

    if [[ -s "$timeout_file" ]]; then
        echo "Warning: timed out during installer finalization check: ${label}" >&2
        return 124
    fi
    cat "$output_file" 2>/dev/null || true
    return "$status"
}

warn_openclaw_not_found() {
    ui_warn "Installed, but openclaw is not discoverable on PATH in this shell"
    echo "  Try: hash -r (bash) or rehash (zsh), then retry."
    local t=""
    t="$(type -t openclaw 2>/dev/null || true)"
    if [[ "$t" == "alias" || "$t" == "function" ]]; then
        ui_warn "Found a shell ${t} named openclaw; it may shadow the real binary"
    fi
    if command -v nodenv &> /dev/null; then
        echo -e "Using nodenv? Run: ${INFO}nodenv rehash${NC}"
    fi

    local npm_prefix=""
    npm_prefix="$(bounded_probe_output "npm prefix -g" npm prefix -g || true)"
    local npm_bin=""
    npm_bin="$(npm_global_bin_dir 2>/dev/null || true)"
    if [[ -n "$npm_prefix" ]]; then
        echo -e "npm prefix -g: ${INFO}${npm_prefix}${NC}"
    fi
    if [[ -n "$npm_bin" ]]; then
        echo -e "npm bin -g: ${INFO}${npm_bin}${NC}"
        echo -e "If needed: ${INFO}export PATH=\"${npm_bin}:\\$PATH\"${NC}"
    fi
}

resolve_openclaw_bin() {
    refresh_shell_command_cache
    local resolved=""
    resolved="$(type -P openclaw 2>/dev/null || true)"
    if [[ -n "$resolved" && -x "$resolved" ]]; then
        echo "$resolved"
        return 0
    fi

    ensure_npm_global_bin_on_path
    refresh_shell_command_cache
    resolved="$(type -P openclaw 2>/dev/null || true)"
    if [[ -n "$resolved" && -x "$resolved" ]]; then
        echo "$resolved"
        return 0
    fi

    local npm_bin=""
    npm_bin="$(npm_global_bin_dir || true)"
    if [[ -n "$npm_bin" && -x "${npm_bin}/openclaw" ]]; then
        echo "${npm_bin}/openclaw"
        return 0
    fi

    maybe_nodenv_rehash
    refresh_shell_command_cache
    resolved="$(type -P openclaw 2>/dev/null || true)"
    if [[ -n "$resolved" && -x "$resolved" ]]; then
        echo "$resolved"
        return 0
    fi

    if [[ -n "$npm_bin" && -x "${npm_bin}/openclaw" ]]; then
        echo "${npm_bin}/openclaw"
        return 0
    fi

    echo ""
    return 1
}

resolve_installed_openclaw_bin() {
    local installed_bin=""
    if [[ "$INSTALL_METHOD" == "git" ]]; then
        installed_bin="$HOME/.local/bin/openclaw"
    elif [[ "$INSTALL_METHOD" == "npm" ]]; then
        local npm_bin=""
        npm_bin="$(npm_global_bin_dir || true)"
        if [[ -n "$npm_bin" ]]; then
            installed_bin="${npm_bin}/openclaw"
        fi
    fi

    if [[ -n "$installed_bin" && -x "$installed_bin" ]]; then
        echo "$installed_bin"
        return 0
    fi
    resolve_openclaw_bin
}

publish_executable_wrapper() {
    local target="$1" target_dir="" temp=""
    target_dir="${target%/*}"
    mkdir -p "$target_dir" || return 1
    temp="$(mktemp "${target_dir}/.openclaw-wrapper.XXXXXX")" || return 1
    TMPFILES+=("$temp")
    printf '#!/usr/bin/env bash\nset -euo pipefail\nexec %q %q "$@"\n' "$2" "$3" > "$temp" || return 1
    chmod +x "$temp" || return 1
    mv -f "$temp" "$target"
}

protect_git_gateway_rollback() {
    local checkout="$1" entry prefix slot fallback phase trial marker launcher previous_prefix=""
    while IFS= read -r -d '' entry; do
        case "$entry" in
            /*/git-install/openclaw-launcher.mjs) prefix="${entry%/*}" ;;
            list-failed) ui_error "Could not check Git worktrees for a Gateway rollback copy."; return 1 ;;
            "worktree "*/git-install/releases/*/openclaw)
                local release="${entry#worktree }"
                prefix="${release%/releases/*}"
                if [[ ! -s "${gateway_status_before:-}" && ( "$prefix/openclaw" -ef "$release" || "$prefix/lib/node_modules/openclaw" -ef "$release" ) ]]; then
                    if [[ -z "${git_gateway_status_entry:-}" ]]; then git_gateway_status_entry="$release/dist/entry.js"; else git_gateway_status_entry=ambiguous; fi
                fi
                ;;
            *) continue ;;
        esac
        [[ "$prefix" != "$previous_prefix" ]] || continue
        previous_prefix="$prefix"
        git_gateway_release_seen=true
        trial="$prefix/releases/.trial"
        fallback=""
        phase=""
        if [[ -f "$trial" ]]; then
            phase="$(/usr/bin/plutil -extract phase raw -o - "$trial" 2>/dev/null || true)"
            case "$phase" in
                pending|trial|restoring|"") fallback="$(/usr/bin/plutil -extract previous raw -o - "$trial" 2>/dev/null || true)" ;;
            esac
        fi
        for slot in "$prefix/openclaw" "$prefix/lib/node_modules/openclaw"; do
            local previous="$fallback"
            if [[ -n "$previous" && "$previous" != /* ]]; then
                if [[ -n "$phase" ]]; then previous="$prefix/$previous"; else previous="${slot%/*}/$previous"; fi
            fi
            if [[ "$slot" -ef "$checkout" || ( -n "$previous" && "$previous" -ef "$checkout" ) ]]; then
                ui_error "The Gateway needs this checkout for rollback. Prepare the requested revision using the saved Gateway profile and state directory. Start the Gateway and retry once it is healthy."
                return 1
            fi
        done
    done < <(
        if [[ -s "${gateway_status_before:-}" ]]; then
            launcher="$(/usr/bin/plutil -extract service.layout.entrypoint raw -o - "$gateway_status_before" 2>/dev/null || true)"
            if [[ "$launcher" == */git-install/openclaw-launcher.mjs || "$launcher" == */git-install/openclaw/dist/* || "$launcher" == */git-install/lib/node_modules/openclaw/dist/* ]]; then
                printf '%s\0' "${launcher%/git-install/*}/git-install/openclaw-launcher.mjs"
            fi
        fi
        for marker in "$checkout/.git/openclaw-launcher" "$checkout/.openclaw-launcher"; do
            if [[ -f "$marker" ]]; then
                launcher=""; IFS= read -r launcher < "$marker" || true
                printf '%s\0' "$launcher"
            fi
        done
        git -C "$checkout" worktree list --porcelain -z || printf 'list-failed\0'
    )
    return 0
}

install_openclaw_from_git() {
    local repo_dir="$1" wrapper_node="" wrapper_entry="" ref_bin="" service_node="" launcher="" binding="" git_gateway_release_seen=false git_gateway_status_entry=""
    local repo_url="https://github.com/openclaw/openclaw.git"

    mkdir -p "$(dirname "$repo_dir")"
    if [[ -d "$repo_dir" ]]; then
        repo_dir="$(cd "$repo_dir" && pwd -P)"
    else
        repo_dir="$(cd "$(dirname "$repo_dir")" && pwd -P)/$(basename "$repo_dir")"
    fi

    if [[ -e "$repo_dir/.git" ]]; then
        ui_info "Installing OpenClaw from git checkout: ${repo_dir}"
    else
        ui_info "Installing OpenClaw from GitHub (${repo_url})"
    fi

    if ! check_git; then
        install_git
    fi

    validate_git_checkout "$repo_dir" || return 1
    if [[ ! -e "$repo_dir/.git" ]]; then




        clone_git_checkout_transactionally "$repo_url" "$repo_dir" --filter=blob:none
    elif [[ "${OS:-}" == macos ]] && {
        is_installer_git_wrapper "$HOME/.local/bin/openclaw" wrapper_node wrapper_entry || [[ -f "$repo_dir/openclaw.mjs" ]]
    }; then
        if [[ ! -x "$wrapper_node" ]]; then
            ensure_node "$repo_dir" || return 1
            wrapper_node="$(type -P node)" || return 1
        fi
        if [[ ! -f "$wrapper_entry" ]]; then
            wrapper_entry="$repo_dir/openclaw.mjs"
        fi
        capture_gateway_status_before_install "$repo_dir" "$wrapper_node" "$wrapper_entry"
        if [[ ! -s "$gateway_status_before" && "$wrapper_entry" == */dist/entry.js && -f "$repo_dir/openclaw.mjs" ]]; then
            capture_gateway_status_before_install "$repo_dir" "$wrapper_node" "$repo_dir/openclaw.mjs"
        fi
        if [[ ! -s "$gateway_status_before" && "$wrapper_entry" == */git-install/openclaw-launcher.mjs && -f "$repo_dir/dist/entry.js" ]]; then
            OPENCLAW_RELEASE_LAUNCHER_FORWARDED=1 capture_gateway_status_before_install "$repo_dir" "$wrapper_node" "$repo_dir/dist/entry.js"
        fi
    fi
    if [[ "${OS:-}" == macos ]]; then
        protect_git_gateway_rollback "$repo_dir" || return $?
    fi
    if [[ -n "$wrapper_node" ]]; then
        if [[ ! -s "$gateway_status_before" && "$git_gateway_status_entry" == /* && -f "$git_gateway_status_entry" ]]; then
            OPENCLAW_RELEASE_LAUNCHER_FORWARDED=1 capture_gateway_status_before_install "$repo_dir" "$wrapper_node" "$git_gateway_status_entry"
        fi
        if ! gateway_before_install="$(macos_gateway_runtime_from_status "$wrapper_node" "$repo_dir" git < "$gateway_status_before")"; then
            ui_error "Could not check the Gateway. Check the saved service and try again."
            return 1
        fi
        if [[ "${gateway_before_install:-}" == blocked-release ]]; then
            ui_error "This installer cannot safely switch the running Gateway. Run openclaw update from the active installation."
            return 1
        elif [[ "$gateway_before_install" == "running-release "* || "$gateway_before_install" == "verify-release "* ]]; then
            if [[ -L "$HOME/.local/bin/openclaw" ]] || ! {
                IFS= read -r -d '' service_node && IFS= read -r -d '' launcher && IFS= read -r -d '' binding
            } < <(
                resolve_running_git_launcher "$wrapper_node" "${gateway_before_install#* }" "$repo_dir" < "$gateway_status_before"
            ); then
                ui_error "Could not verify the running Gateway for this checkout. Run openclaw update from the active installation."
                return 1
            fi
            gateway_before_install="${gateway_before_install%% *}"
            if [[ "$wrapper_node" == /* ]]; then ref_bin="${wrapper_node%/*}:"; fi
        fi
    fi

    local git_ref
    git_ref="$(PATH="$ref_bin$PATH" resolve_git_openclaw_ref "$launcher")" || return 1
    classify_git_install_checkout "$repo_dir" "$git_ref" || return 1
    if [[ -z "$GIT_REF_KIND" ]]; then
        ui_info "Using git ref: ${git_ref}"
        checkout_git_openclaw_ref "$repo_dir" "$git_ref" "$service_node" "$launcher"
    elif [[ -n "$launcher" ]]; then
        ui_error "The checkout has local changes. Save them before reinstalling the running Gateway."
        return 1
    else
        ui_info "Repo has local changes; skipping git checkout/update"
    fi

    ensure_node "$repo_dir" || return $?

    local memory_check="$repo_dir/scripts/lib/tsdown-memory-admission.mts"
    if [[ -f "$memory_check" ]]; then
        node "$memory_check" || return $?
    fi
    ensure_pnpm "$repo_dir"

    local install_lockfile_flag
    install_lockfile_flag="$(git_install_lockfile_flag "$GIT_REF_KIND")"
    local -a pnpm_prefer_offline_args=()
    if should_prefer_offline_pnpm_install "$repo_dir"; then
        pnpm_prefer_offline_args=(--prefer-offline)
    fi
    CI="${CI:-true}" run_quiet_step "Installing dependencies" run_pnpm -C "$repo_dir" install ${pnpm_prefer_offline_args[@]+"${pnpm_prefer_offline_args[@]}"} "$install_lockfile_flag"

    if ! run_quiet_step "Building UI" run_pnpm -C "$repo_dir" ui:build; then
        ui_warn "UI build failed; continuing (CLI may still work)"
    fi
    run_quiet_step "Building OpenClaw" run_pnpm -C "$repo_dir" build

    ensure_user_local_bin_on_path

    local node_bin=""
    node_bin="$(type -P node 2>/dev/null || true)"
    if [[ -n "$node_bin" && "$node_bin" != /* ]]; then
        local node_dir=""
        node_dir="$(cd "$(dirname "$node_bin")" && pwd -P 2>/dev/null)" || node_dir=""
        if [[ -n "$node_dir" ]]; then
            node_bin="${node_dir}/$(basename "$node_bin")"
        fi
    fi
    if [[ -z "$node_bin" || ! -x "$node_bin" ]]; then
        ui_error "Node.js runtime not found after build"
        return 1
    fi
    activate_git_checkout_cli "$node_bin" "$repo_dir" prepare_stopped_git_gateway "$HOME/.local/bin/openclaw" "$binding" || return $?
    ui_success "OpenClaw wrapper installed to \$HOME/.local/bin/openclaw"
    ui_info "Manual builds need the checkout-pinned pnpm launcher; installer bootstrap is temporary: https://docs.openclaw.ai/install/installer#source-build-toolchain"
}

git_gateway_service_js='
async function savedGatewayCommand(command) {
    const { readLaunchAgentProgramArguments } = await import("./src/daemon/launchd.ts");
    const { isDeepStrictEqual } = await import("node:util");
    let runtime;
    const saved = await readLaunchAgentProgramArguments(process.env, {
        requireEffective: true, onEffectiveExecutable: value => { runtime = value; }
    });
    if (!saved || !runtime || !path.isAbsolute(runtime) || saved.sourcePath !== command.sourcePath ||
        !isDeepStrictEqual(saved.programArguments, command.programArguments)) process.exit(1);
    return { ...saved, programArguments: [runtime, ...saved.programArguments.slice(1)] };
}
async function ownsCheckout(owner, checkout, env, prefix, entry) {
    const { spawnSync } = await import("node:child_process");
    const { isDeepStrictEqual } = await import("node:util");
    const { pathToFileURL } = await import("node:url");
    const state = file => import(pathToFileURL(path.join(owner, "src/state", file + ".ts")));
    const key = "update.gitCheckout";
    const git = (...args) => spawnSync("git", ["-C", checkout, ...args], {encoding:"utf8"});
    const dir = git("rev-parse", "--absolute-git-dir");
    if (dir.status !== 0) throw new Error("Could not identify this checkout.");
    const id = fs.statSync(dir.stdout.trimEnd(), {bigint:true});
    const identity = {checkout, inode:String(id.ino), created:String(id.birthtimeNs)};
    const { readConfigMachineState } = await state("config-machine-state");
    const record = readConfigMachineState(key, {env}, {artifactPreservingReadOnly:true});
    if (record !== undefined) return isDeepStrictEqual(record, identity);
    const file = path.join(prefix, "releases/.trial");
    const trial = fs.statSync(file, {throwIfNoEntry:false}) && JSON.parse(fs.readFileSync(file, "utf8"));
    const source = trial?.phase === "committed" && trial.previous && trial.target &&
        fs.realpathSync(path.resolve(prefix, trial.target)) === owner && path.resolve(prefix, trial.previous);
    if (source && !source.startsWith(path.join(prefix, "releases") + path.sep)) {
        if (source !== checkout) return false;
    } else {
        const list = git("worktree", "list", "--porcelain", "-z");
        if (list.status !== 0) throw new Error("Could not check which checkout points to this Gateway.");
        let found;
        for (const line of list.stdout.split("\0")) {
            if (!line.startsWith("worktree ")) continue;
            const tree = line.slice(9);
            const linked = fs.statSync(path.join(tree, ".git"), {throwIfNoEntry:false})?.isFile();
            const marker = path.join(tree, linked ? ".openclaw-launcher" : ".git/openclaw-launcher");
            if (!fs.lstatSync(marker, {throwIfNoEntry:false})?.isFile()) continue;
            const target = fs.readFileSync(marker, "utf8").trim();
            if (!path.isAbsolute(target) || !fs.existsSync(target) || fs.realpathSync(target) !== fs.realpathSync(entry)) continue;
            if (found) throw new Error("More than one checkout points to this Gateway. The installer left both links in place.");
            if (tree === checkout && linked) {
                const tracked = git("ls-files", "--", ".openclaw-launcher");
                if (tracked.status !== 0 || tracked.stdout) throw new Error("Could not verify the checkout link to this Gateway.");
            }
            found = tree;
        }
        if (found !== checkout) return false;
    }
    const { importConfigMachineState } = await state("config-machine-state-write");
    const { closeOpenClawStateDatabase } = await state("openclaw-state-db");
    try {
        return importConfigMachineState([[key, identity]], {env}).imported.includes(key);
    } finally {
        closeOpenClawStateDatabase();
    }
}
'

resolve_running_git_launcher() {
    if [[ -n "${OPENCLAW_STATE_DIR:-}" ]]; then
        OPENCLAW_STATE_DIR="$(resolve_openclaw_user_path "$OPENCLAW_STATE_DIR")" || return 1
    fi
    cd "$2" || return 1
    "$1" --import tsx --input-type=module -e '
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveManagedServiceNodeRunner, resolveServiceEntrypoint, resolveServiceEntrypointIndex } from "./src/daemon/service-layout.ts";
import { resolveGitReleaseEntrypointForLauncher, resolveGitReleaseLauncherForEntrypoint } from "./src/infra/git-release-paths.ts";
import { resolvePrefix, hasReleaseUpdateOwner } from "./src/update/store.ts";
import * as launcher from "./src/update/launcher.ts";
const { service } = JSON.parse(fs.readFileSync(0, "utf8"));
'"$git_gateway_service_js"'
const command = await savedGatewayCommand(service.command);
const runtime = resolveManagedServiceNodeRunner(command);
const resolved = resolveServiceEntrypoint(command);
const entry = path.resolve(resolvePrefix(), "openclaw-launcher.mjs");
if (!runtime || !path.isAbsolute(runtime) || !resolved ||
    resolveGitReleaseLauncherForEntrypoint(resolved) !== fs.realpathSync(entry)) process.exit(1);
if (launcher.isManagedReleaseLauncher) {
  if (!(await launcher.isManagedReleaseLauncher(entry, process.env))) process.exit(1);
} else {
  if (!(await hasReleaseUpdateOwner())) process.exit(1);
  const { readRegularFile } = await import("@openclaw/fs-safe/advanced");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-launcher-"));
  try {
    const expected = fs.readFileSync(await launcher.writeLauncher(dir));
    const actual = await readRegularFile({filePath:entry, maxBytes:expected.length});
    if (!actual.buffer.equals(expected)) throw new Error("The installed launcher was modified.");
  } finally {
    fs.rmSync(dir, {recursive:true, force:true});
  }
}
const prefix = fs.realpathSync(resolvePrefix());
if (!(await ownsCheckout(process.cwd(), process.argv[1], process.env, prefix, entry))) process.exit(1);
const args = command.programArguments;
const saved = args[resolveServiceEntrypointIndex(args)];
const binding = saved !== resolved && !resolveGitReleaseEntrypointForLauncher(saved) ? "forwarding" : "direct";
process.stdout.write(runtime + "\0" + entry + "\0" + binding + "\0");
' "$3"
}

update_running_git_gateway() {
    local node_bin="$1" launcher="$2" commit="$3"
    if [[ "$gateway_before_install" == running-release ]]; then
        run_quiet_step "Updating the running Gateway" "$node_bin" "$launcher" update --sha "$commit" --yes || return 1
    fi
    run_quiet_step "Checking the running Gateway" verify_gateway_release "$launcher" "{\"commit\":\"$commit\"}" "" "$node_bin"
}


resolve_beta_version() {
    local beta=""
    beta="$(installer_npm_view openclaw dist-tags.beta 2>/dev/null || true)"
    if ! is_published_npm_version "$beta"; then
        return 1
    fi
    echo "$beta"
}

is_explicit_package_install_spec() {
    local value="${1:-}"
    [[ "$value" == *"://"* || "$value" == *"#"* || "$value" == /* || "$value" == ./* || "$value" == ../* || "$(to_lowercase_ascii "$value")" =~ \.(tgz|tar|tar\.gz)$ || "$value" =~ ^(file|github|git\+ssh|git\+https|git\+http|git\+file|npm): ]]
}

can_resolve_registry_package_version() {
    local value="${1:-}"
    local normalized_value=""
    normalized_value="$(to_lowercase_ascii "$value")"
    if [[ -z "$value" ]]; then
        return 0
    fi
    if [[ "$normalized_value" == "main" ]]; then
        return 1
    fi
    if is_explicit_package_install_spec "$value"; then
        return 1
    fi
    return 0
}

resolve_package_install_spec() {
    local package_name="$1"
    local value="$2"
    local normalized_value=""
    normalized_value="$(to_lowercase_ascii "$value")"
    if [[ "$normalized_value" == "main" ]]; then
        echo "github:openclaw/openclaw#main"
        return 0
    fi
    if is_explicit_package_install_spec "$value"; then
        echo "$value"
        return 0
    fi
    echo "${package_name}@${value}"
}

install_openclaw() {
    installer_warn_blank_npm_version "$OPENCLAW_VERSION"
    local package_name="openclaw"
    if [[ -z "${OPENCLAW_VERSION}" ]]; then
        OPENCLAW_VERSION="latest"
    fi

    if is_openclaw_source_package_install_spec "${OPENCLAW_VERSION}"; then
        ui_error "npm installs do not support OpenClaw GitHub source targets like '${OPENCLAW_VERSION}'."
        ui_info "Use --install-method git --version main for the moving main checkout, or use latest, beta, an exact version, or a built .tgz package."
        return 1
    fi

    local resolved_version=""
    if can_resolve_registry_package_version "${OPENCLAW_VERSION}"; then
        resolved_version="$(installer_npm_view "${package_name}@${OPENCLAW_VERSION}" version 2>/dev/null || true)"
    fi
    if [[ -n "$resolved_version" ]]; then
        ui_info "Installing OpenClaw v${resolved_version}"
    else
        ui_info "Installing OpenClaw (${OPENCLAW_VERSION})"
    fi
    local install_spec=""
    install_spec="$(resolve_package_install_spec "${package_name}" "${OPENCLAW_VERSION}")"

    if ! install_openclaw_npm "${install_spec}" || ! ensure_openclaw_bin_link; then
        ui_warn "npm install did not produce a usable OpenClaw package; retrying"
        if ! install_openclaw_npm "${install_spec}" || ! ensure_openclaw_bin_link; then
            ui_error "npm install did not produce a usable OpenClaw package"
            ui_info "If the requested version is not published, or npm cannot reach the registry, run \`npm view openclaw dist-tags\` and retry with latest, beta, or an exact published version."
            restore_openclaw_bin_backup || ui_error "Could not restore the previous openclaw command"
            return 1
        fi
    fi

}


run_doctor() {
    ui_info "Running doctor to migrate settings"
    local claw="${OPENCLAW_BIN:-}"
    if [[ -z "$claw" ]]; then
        claw="$(resolve_openclaw_bin || true)"
    fi
    if [[ -z "$claw" ]]; then
        ui_info "Skipping doctor (openclaw not on PATH yet)"
        warn_openclaw_not_found
        return 0
    fi
    local doctor_exit=0
    run_quiet_step "Running doctor" "$claw" doctor --fix --non-interactive || doctor_exit=$?
    if (( doctor_exit == 130 )); then
        abort_install_int
    fi
    if (( doctor_exit != 0 )); then
        return "$doctor_exit"
    fi
    ui_success "Doctor complete"
}

maybe_open_dashboard() {
    local claw="${OPENCLAW_BIN:-}"
    if [[ -z "$claw" ]]; then
        claw="$(resolve_openclaw_bin || true)"
    fi
    if [[ -z "$claw" ]]; then
        return 0
    fi
    if ! "$claw" dashboard --help >/dev/null 2>&1; then
        return 0
    fi
    run_with_safe_stdin "$claw" dashboard || true
}

has_openclaw_config() {
    local config_path state_dir
    config_path="$("$OPENCLAW_BIN" config file)" || return 1
    if [[ -n "${OPENCLAW_CONFIG_PATH:-}" ]]; then
        [[ -f "$config_path" ]]
        return
    fi

    state_dir="${config_path%/*}"
    if [[ -f "$config_path" || -f "$state_dir/clawdbot.json" ]]; then
        return 0
    fi
    [[ -z "${OPENCLAW_STATE_DIR:-}" && "${state_dir##*/}" == .openclaw &&
        ( -f "${state_dir%/*}/.clawdbot/openclaw.json" || -f "${state_dir%/*}/.clawdbot/clawdbot.json" ) ]]
}

load_install_version_helpers() {
    local source_path="${BASH_SOURCE[0]-}"
    local script_dir=""
    local helper_path=""
    if [[ -z "$source_path" || ! -f "$source_path" ]]; then
        return 0
    fi
    if script_dir="$(cd "$(dirname "$source_path")" && pwd 2>/dev/null)"; then
        :
    else
        script_dir=""
    fi
    helper_path="${script_dir}/docker/install-sh-common/version-parse.sh"
    if [[ -n "$script_dir" && -r "$helper_path" ]]; then
        # shellcheck source=docker/install-sh-common/version-parse.sh
        # shellcheck disable=SC1091
        source "$helper_path"
    fi
}

load_install_version_helpers

if ! declare -F extract_openclaw_semver >/dev/null 2>&1; then

extract_openclaw_semver() {
    local raw="${1:-}"
    raw="${raw//$'\r'/}"
    if [[ "$raw" =~ v?([0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?(\+[0-9A-Za-z.-]+)?) ]]; then
        printf '%s' "${BASH_REMATCH[1]}"
    fi
}
fi

resolve_openclaw_version() {
    local version=""
    local raw_version_output=""
    local claw="${OPENCLAW_BIN:-}"
    if [[ -z "$claw" ]] && command -v openclaw &> /dev/null; then
        claw="$(command -v openclaw)"
    fi
    if [[ -n "$claw" ]]; then
        raw_version_output=$("$claw" --version 2>/dev/null || true)
        raw_version_output="${raw_version_output%%$'\n'*}"
        raw_version_output="${raw_version_output//$'\r'/}"
        version="$(extract_openclaw_semver "$raw_version_output")"
        if [[ -z "$version" ]]; then
            version="$raw_version_output"
        fi
    fi
    if [[ -z "$version" ]]; then
        local npm_root=""
        npm_root=$(npm root -g 2>/dev/null || true)
        if [[ -n "$npm_root" && -f "$npm_root/openclaw/package.json" ]]; then
            version=$(node -e "console.log(require('${npm_root}/openclaw/package.json').version)" 2>/dev/null || true)
        fi
    fi
    echo "$version"
}

gateway_service_refresh_plan() {
    local claw="$1" status_runtime=node
    if [[ "$INSTALL_RUNTIME" == "bun" ]]; then
        status_runtime="$BUN_PATH"
    fi
    { if [[ $# -gt 1 ]]; then printf '%s\n' "$2"; else gateway_service_status_json "$claw"; fi; } | "$status_runtime" -e '
function unloadedLaunchAgentPlan(service, enabled, disabled) {
  try {
    const label = JSON.stringify(require("node:path").basename(service.command.sourcePath, ".plist"));
    const overrides = require("node:child_process").execFileSync(
      "launchctl", ["print-disabled", "gui/" + process.getuid()],
      {encoding: "utf8", timeout: Number(process.argv[3]) * 1000});
    const entry = overrides.split("\n").map(line => line.trim()).find(line => line.startsWith(label));
    const policy = entry?.slice(label.length).trim();
    if (policy === "=> disabled" || policy === "=> true") return disabled;
    if (!entry || policy === "=> enabled" || policy === "=> false") return enabled;
  } catch {}
  return "policy-unknown";
}
function macosBunRefreshPlan(service, before) {
  if (service?.targetRole === "diagnostic-only" && typeof service.loaded === "boolean") return "diagnostic-only";
  if (before === "running") {
    if (service?.loaded === true) return "resume " + (service.runtime?.status ?? "unknown");
    return service?.loaded === false ? unloadedLaunchAgentPlan(service, "resume unloaded", "stage") : "unknown";
  }
  if (!service?.command) return service?.loaded === false ? "unloaded" : "unknown";
  return before === "stopped" || service.runtime?.status === "stopped" ? "stage" : "unknown";
}
try {
  const { service, gateway } = JSON.parse(require("fs").readFileSync(0, "utf8"));
  const port = gateway?.portSource === "service args" ? " " + gateway.port : "";
  const state = service?.runtime?.state;
  const autoRestarting = state === "activating" && service.runtime.subState === "auto-restart";
  const verifyDisabled = process.platform === "linux" && service?.loaded === false && (state === "active" || state === "failed" || autoRestarting);
  const systemd = service?.runtime?.systemd;
  const verify = (state === "active" || autoRestarting) &&
    ["user", "system"].includes(systemd?.scope) && /^\S+\.service$/.test(systemd?.unit ?? "")
    ? "verify " + systemd.scope + " " + systemd.unit
    : "verify";
  const root = service?.layout?.packageRootReal;
  const sameInstall = root === process.argv[2] && !service?.installationDrift;
  const previous = process.argv[1];
  const sameStoppedRelease = root && previous === "stopped " + root;
  const before = sameInstall || sameStoppedRelease ? previous.split(" ", 1)[0] : "";
  if (process.argv[4] === "macos/bun") console.log(macosBunRefreshPlan(service, process.argv[1]));
  else if (before === "running" && service?.loaded === false && service.command && service.targetRole !== "diagnostic-only") {
    console.log(unloadedLaunchAgentPlan(service, "load", "disabled"));
  } else if (service?.loaded !== true && !verifyDisabled) console.log(service?.loaded === false ? "unloaded" : "unknown");
  else if (service.targetRole === "diagnostic-only") console.log("diagnostic-only");
  else if (verifyDisabled) console.log(verify);
  else if (before === "stopped" && service.runtime?.status === "stopped" && service.command && require("fs").existsSync(service.layout.entrypointReal ?? "")) console.log("stopped");
  else if (before === "running") console.log("resume" + port);
  else if (process.platform !== "linux" || state === "active" || state === "failed") console.log("restart" + port);
  else if (autoRestarting) console.log(verify);
  else console.log(state === "inactive" ? "stage" + port : "unknown");
} catch {
  console.log("unknown");
}
' "${gateway_before_install:-}" "${gateway_install_root:-}" "${OPENCLAW_INSTALL_PROBE_TIMEOUT_SECONDS:-5}" "${OS:-}/$INSTALL_RUNTIME"
}

resume_macos_gateway() {
    if [[ "$2" == unloaded ]]; then
        run_quiet_step "Resuming gateway service" "$1" gateway start
    else
        run_quiet_step "Resuming gateway service" "$1" gateway restart --preserve-definition
    fi
}

report_unmanaged_gateway_service() {
    ui_info "This install leaves the Gateway service unchanged, so nothing needs fixing."
}

report_unknown_gateway_startup_setting() {
    ui_error "OpenClaw is installed. The Gateway was left stopped because its startup setting could not be checked."
    ui_info "To check the startup setting, run launchctl print-disabled \"gui/\$(id -u)\""
}

npm_gateway_release_state() {
    "$1" update status --json | node -e '
const status = JSON.parse(require("node:fs").readFileSync(0, "utf8")).releaseStatus;
const expected = JSON.parse(process.argv[1]);
const trial = status?.trial;
if (trial && !["committed", "rolled-back"].includes(trial.phase)) {
  if (trial.phase !== "pending" || trial.buildId !== expected.buildId || trial.version !== expected.version) process.exit(1);
  console.log("pending");
} else {
  console.log(status?.selectedRelease?.build === expected.buildId &&
    status.selectedRelease.version === expected.version ? "current" : "unprepared");
}
' "$2"
}

refresh_npm_gateway_release() {
    local claw="$1" mode="$2" port="$3" package_root expected preparation
    package_root="$(npm root -g)/openclaw"
    expected="$(node -e '
const build = require(process.argv[1] + "/dist/build-info.json").buildId;
const version = require(process.argv[1] + "/package.json").version;
if (typeof build !== "string" || !build.trim() || build.length > 96) process.exit(1);
if (typeof version !== "string" || !version.trim()) process.exit(1);
process.stdout.write(JSON.stringify({buildId: build.trim(), version: version.trim()}));
' "$package_root")" || return 1
    if ! preparation="$(npm_gateway_release_state "$claw" "$expected")"; then
        ui_error "Could not verify the installed release for the next Gateway start. The Gateway was left unchanged."
        ui_info "Run: $(openclaw_command_for_user "$claw") update status"
        return 1
    fi
    if [[ "$preparation" == current ]]; then
        verify_mode=current
        return 0
    fi
    if ! "$claw" gateway install --stage-only --update-executor check </dev/null | node -e '
try { process.exit(JSON.parse(require("node:fs").readFileSync(0, "utf8")).residentPackageStaging === true ? 0 : 1); }
catch { process.exit(1); }
'; then
        ui_error "This OpenClaw version cannot prepare the installed package without starting the Gateway."
        ui_info "The service was left unchanged. Run: $(openclaw_command_for_user "$claw") update"
        return 1
    fi
    local -a args=(gateway install --force --stage-only)
    [[ -z "$port" ]] || args+=(--port "$port")
    run_quiet_step "Preparing the next Gateway release" "$claw" "${args[@]}" || return 1
    if ! preparation="$(npm_gateway_release_state "$claw" "$expected")" || [[ "$preparation" == unprepared ]]; then
        ui_error "Could not verify the installed release for the next Gateway start."
        ui_info "Run: $(openclaw_command_for_user "$claw") update status"
        return 1
    fi
    NPM_GATEWAY_RELEASE="$expected"
    VERIFY_INSTALL=1
    if [[ "$mode" == stage ]]; then
        verify_mode=stopped
        ui_info "The Gateway will use the installed release the next time it starts."
    else
        run_quiet_step "Applying the installed Gateway release" "$claw" gateway restart --preserve-definition || return 1
        verify_mode=verify
    fi
}

refresh_gateway_service_if_loaded() {
    local claw="${OPENCLAW_BIN:-}" refresh_output status
    if [[ -z "$claw" ]]; then
        claw="$(resolve_openclaw_bin || true)"
    fi
    if [[ -z "$claw" ]]; then
        return 0
    fi

    local mode port
    local -a install_args=(gateway install --force "$@")
    status="$(gateway_service_status_json "$claw")"
    read -r mode port < <(gateway_service_refresh_plan "$claw" "$status") || mode=unknown
    if [[ "${OS:-}" == linux && "${INSTALL_METHOD:-}" == npm && "$INSTALL_RUNTIME" == node &&
          ( "$mode" == stage || "$mode" == restart ) ]] &&
        printf '%s\n' "$status" | node -e '
const service = JSON.parse(require("node:fs").readFileSync(0, "utf8")).service;
process.exit(service?.targetRole !== "diagnostic-only" &&
  service?.command?.programArguments?.some(arg => arg.endsWith("/git-install/openclaw-launcher.mjs")) ? 0 : 1);
'; then
        refresh_npm_gateway_release "$claw" "$mode" "$port" || return $?
        [[ "$verify_mode" == current ]] || return 0
        verify_mode=""
    fi
    case "$mode" in
        stage)
            can_refresh_stopped_gateway "$claw" || return 0
            install_args+=(--stage-only)
            ;;
        restart|resume) ;;
        diagnostic-only) report_unmanaged_gateway_service; return 0 ;;
        unknown) ui_warn "Could not check whether the Gateway was running; leaving it unchanged"; return 0 ;;
        *) return 0 ;;
    esac
    if [[ -n "$port" ]]; then install_args+=(--port "$port"); fi

    ui_info "Refreshing loaded gateway service"
    if ! refresh_output="$({ set +x; "$claw" "${install_args[@]}"; } 2>&1 | sed -n -e 's/^Replacing unsupported Gateway service Node .*; refreshing the install\.$/node-runtime-replaced/p' -e 's/^Replacing missing Gateway service Node .*; refreshing the install\.$/node-runtime-replaced/p' -e 's/.*service management skipped: non-default state dir or config path.*/service-management-skipped/p' -e 's/.*SERVICE_DEFINITION_SEALED:.*/ask the privileged deployment owner to manually repair it/p' -e 's/.*SERVICE_DEFINITION_UNKNOWN:.*/inspect service-definition access and manually repair it/p')"; then
        refresh_output="$(printf '%s\n' "$refresh_output" | sed '/^node-runtime-replaced$/d')"
        if [[ "$refresh_output" == service-management-skipped ]]; then
            report_unmanaged_gateway_service
        elif [[ -n "$refresh_output" ]]; then
            ui_warn "Code installed; gateway service definition left unchanged; ${refresh_output}"
            ui_info "Run openclaw gateway status --deep, verify the installation owner, and restart it manually if needed."
        elif [[ "$mode" == stage ]]; then
            ui_warn "Could not refresh the stopped Gateway's service files. Check them with: $(openclaw_command_for_user "$claw") gateway status --deep"
        else
            ui_warn "Gateway service refresh failed; continuing"
        fi
        return 0
    fi
    if [[ "$refresh_output" == *node-runtime-replaced* ]]; then
        ui_success "Gateway service Node runtime replaced"
    fi
    ui_success "Gateway service metadata refreshed"




    if [[ "$mode" == restart || "$mode" == resume ]]; then
        run_quiet_step "Waiting for gateway service" "$claw" gateway start || true
    fi
}

gateway_verification_profile_arg() {
    if [[ ${OPENCLAW_PROFILE:-} =~ ^[[:space:]]*([A-Za-z0-9][A-Za-z0-9_-]{0,63})[[:space:]]*$ ]]; then
        printf ' --profile %s' "${BASH_REMATCH[1]}"
    fi
}

verify_gateway_release() {
    local runtime="${4:-node}" status
    if [[ "$INSTALL_RUNTIME" == bun ]]; then runtime="$BUN_PATH"; fi
    if ! status="$(${4:+"$4"} "$1" gateway status --deep --require-rpc --json)"; then
        [[ -z "$status" ]] || printf '%s\n' "$status" >&2
        return 1
    fi
    printf '%s\n' "$status" | "$runtime" -e '
const fs = require("node:fs");
const {execFileSync} = require("node:child_process");
const {rpc, service, port, gateway} = JSON.parse(fs.readFileSync(0, "utf8"));
const expected = JSON.parse(process.argv[1]);
const validPid = p => Number.isSafeInteger(p) && p > 1;
function servingLegacyRelease() {
  const job = service?.runtime?.pid, root = service?.layout?.packageRootReal;
  if (!service?.loaded || !validPid(job) || service.runtime?.status !== "running" || !root) return false;
  const stat = fs.statSync(root, {bigint: true});
  if ([stat.dev, stat.ino].join(":") !== expected.directory) return false;

  const endpoint = new URL(rpc.url ?? gateway?.probeUrl);
  const servicePort = port?.port ?? gateway?.port, host = endpoint.hostname;
  if (!["ws:", "wss:"].includes(endpoint.protocol) ||
      Number(endpoint.port || (endpoint.protocol === "wss:" ? 443 : 80)) !== servicePort ||
      (service.targetRole !== "target" && !["localhost", "127.0.0.1", "[::1]"].includes(host))) return false;

  const family = require("node:net").isIP(host.replace(/^\[|\]$/g, ""));
  if (!family && host !== "localhost") return false;
  const hosts = host === "localhost" ? ["127.0.0.1", "[::1]"] : [host];
  if (family !== 6) hosts.push("0.0.0.0");
  if (family !== 4) hosts.push("[::]");
  const endpoints = new Set(hosts.map(h => h + ":" + servicePort));
  const address = l => (l.address ?? "").trim().replace(/^tcp6?\s+/i, "").replace(/\s*\(listen\)$/i, "").toLowerCase();
  const read = (file, args) => execFileSync(file, args, {encoding: "utf8", stdio: ["ignore", "pipe", "ignore"]}).trim();
  let observed = port?.listeners ?? [];
  if (!observed.length || observed.some(l => !validPid(l.pid) || !address(l) || address(l).startsWith("*:"))) {
    // The lsof address-family selector disambiguates wildcard listeners.
    const fields = read("/usr/sbin/lsof", ["-nP", "-i" + (family || "") + "TCP:" + servicePort, "-sTCP:LISTEN", "-Fpn"]);
    observed = [];
    let pid;
    for (const line of fields.split("\n")) {
      if (line.startsWith("p")) pid = Number(line.slice(1));
      else if (line.startsWith("n") && validPid(pid)) observed.push({pid, address: line.slice(1)});
    }
    endpoints.add("*:" + servicePort);
  }
  observed = observed.filter(l => endpoints.has(address(l)));
  if (!observed.length || !observed.every(l => l.pid === job ||
      (l.ppid ?? Number(read("/bin/ps", ["-o", "ppid=", "-p", String(l.pid)]))) === job)) return false;
  return expected.listeners.length ? observed.every(l => !expected.listeners.includes(l.pid)) :
    validPid(expected.pid) && job !== expected.pid;
}
let matches = false;
try {
  if (expected.commit) {
    const build = require(service.layout.packageRootReal + "/dist/build-info.json");
    const serving = rpc?.ok && service.targetRole !== "diagnostic-only" && service.runtime?.status === "running" &&
      build.buildId && rpc.server?.buildId === build.buildId;
    if (serving && build.commit && build.commit !== expected.commit) {
      console.error("The Gateway is running a different revision. Run openclaw update from the active installation.");
      process.exit(1);
    }
    matches = serving && build.commit === expected.commit;
  } else {
    matches = rpc?.ok && service?.targetRole !== "diagnostic-only" && (expected.buildId ? rpc.server?.buildId === expected.buildId : servingLegacyRelease());
  }
} catch {}
if (!matches) {
  console.error("Could not verify that the Gateway is running the installed OpenClaw release.");
  if (rpc?.ok && expected.buildId && rpc.server?.buildId !== expected.buildId) {
    const serving = rpc.server?.buildId;
    console.error("Installed build: %s\nServing build: %s", expected.buildId, serving || "unknown");
    const args = service?.command?.programArguments;
    const runtime = args?.[0];
    const launcher = Array.isArray(args) ? args[args.indexOf("gateway") - 1] : undefined;
    const path = require("node:path");
    const target = process.argv[3];
    const quote = arg => "\"" + arg.replace(/["\\$\x60]/g, "\\$&") + "\"";
    const hasResidentLauncher = target && serving && service?.loaded && service.targetRole !== "diagnostic-only" &&
      typeof runtime === "string" && path.isAbsolute(runtime) && ["node", "bun"].includes(path.basename(runtime)) &&
      typeof launcher === "string" && path.isAbsolute(launcher) && path.basename(launcher) === "openclaw-launcher.mjs";
    const cli = hasResidentLauncher ? quote(runtime) + " " + quote(launcher) : process.argv[2];
    const update = "Run " + cli + process.argv[4] + " update";
    const next = hasResidentLauncher
      ? update + " --tag " + quote("file:" + target) + " to try switching."
      : update + " status to see which installation manages the Gateway.";
    console.error((serving ? "The Gateway is running a different build. " : "The Gateway did not report its build ID. ") + next);
  }
  process.exitCode = 1;
}' "$2" "$(printf '%q' "$1")" "${3:-}" "$(gateway_verification_profile_arg)"
}

verify_systemd_gateway() {
    local claw="$1" scope="$2" unit="$3" rpc_exit
    "$claw" gateway status --deep --require-rpc && return 0
    rpc_exit=$?
    bounded_probe_output "systemctl status" systemctl "--$scope" status --no-pager --lines=0 -- "$unit" >&2 || true
    bounded_probe_output "Gateway journal" journalctl "--$scope" -u "$unit" -n 30 --no-pager >&2 || true
    return "$rpc_exit"
}

verify_installation() {
    if [[ "${VERIFY_INSTALL}" != "1" ]]; then
        return 0
    fi
    local verify_gateway="${1:-true}" mode="${2:-}" bun_package_root="${3:-}" scope="" unit=""
    local expected_release="$NPM_GATEWAY_RELEASE"

    ui_stage "Verifying installation"
    local claw="${OPENCLAW_BIN:-}"
    if [[ -z "$claw" ]]; then
        claw="$(resolve_openclaw_bin || true)"
    fi
    if [[ -z "$claw" ]]; then
        ui_error "Install verify failed: openclaw not on PATH yet"
        warn_openclaw_not_found
        return 1
    fi

    run_quiet_step "Checking OpenClaw version" "$claw" --version || return 1

    if [[ "$verify_gateway" != "true" ]]; then
        ui_info "Setup not complete; skipping gateway service check"
    elif [[ -n "$expected_release" && "$mode" != disabled && "$mode" != stopped ]] || {
        if [[ -z "$mode" ]]; then
            read -r mode scope unit < <(gateway_service_refresh_plan "$claw") || mode=unknown
        fi
        [[ "$mode" == restart || "$mode" == resume || "$mode" == verify ]]
    }; then
        if [[ "$mode" == restart ]]; then
            run_quiet_step "Waiting for gateway service" "$claw" gateway start || return 1
        fi
        if [[ -n "$bun_package_root" ]]; then
            expected_release="$("$BUN_PATH" -e '
                try {
                    const buildId = require(process.argv[1]).buildId.trim();
                    if (buildId && buildId.length <= 96) process.stdout.write(JSON.stringify({buildId}));
                } catch {}
            ' "$bun_package_root/dist/build-info.json")" || return 1
            [[ -n "$expected_release" ]] || ui_info "The installed package has no build ID. Checking Gateway health only."
        fi
        local -a probe=("$claw" gateway status --deep --require-rpc)
        if [[ -n "$expected_release" ]]; then
            probe=(verify_gateway_release "$claw" "$expected_release" "$bun_package_root")
        elif [[ "$mode" == verify && -n "$scope" ]]; then
            probe=(verify_systemd_gateway "$claw" "$scope" "$unit")
        fi
        run_quiet_step "Checking gateway service" "${probe[@]}" || {
            local user_claw
            user_claw="$(openclaw_command_for_user "$claw")"
            ui_error "Could not verify the running Gateway"
            ui_info "Run: ${user_claw}$(gateway_verification_profile_arg) gateway status --deep --require-rpc"
            return 1
        }
    else
        ui_info "Skipping gateway health check"
    fi

    ui_success "Install verify complete"
}

retire_npm_owner_after_git_install() {
    local wrapper="$HOME/.local/bin/openclaw" npm_cmd="" npm_root="" npm_bin="" package_root="" package_name=""
    if ! npm_cmd="$(npm_command_path npm)"; then
        ui_error "Could not retire the previous npm install: npm not found on PATH"
        return 1
    fi
    npm_root="$("$npm_cmd" root -g 2>/dev/null | awk 'NF { value = $0 } END { print value }')" || true
    package_root="${npm_root%/}/openclaw"
    [[ -n "$npm_root" && -f "$package_root/package.json" ]] || return 0
    package_name="$(node -e 'const p=require(process.argv[1]); process.stdout.write(String(p.name || ""))' "$package_root/package.json" 2>/dev/null || true)"
    if [[ "$package_name" != "openclaw" ]]; then
        ui_error "Could not retire the previous npm install: ${package_root} contains package '${package_name:-unknown}', not openclaw"
        return 1
    fi
    npm_bin="$(npm_global_bin_dir "$npm_cmd" || true)"
    if [[ "${npm_bin%/}/openclaw" == "$wrapper" ]]; then
        if ! rm -rf "$package_root"; then
            ui_error "Could not retire the previous npm install: failed to remove ${package_root}"
            return 1
        fi
    else
        if ! "$npm_cmd" uninstall -g openclaw >/dev/null 2>&1; then
            ui_error "Could not retire the previous npm install: npm uninstall -g openclaw failed"
            return 1
        fi
    fi
    ui_success "Previous npm install retired"
}

is_installer_git_wrapper() {
    local wrapper="${1:-$HOME/.local/bin/openclaw}" first="" second="" third="" fourth=""
    [[ -f "$wrapper" && ! -L "$wrapper" ]] || return 1
    IFS= read -r first < "$wrapper" || return 1
    second="$(sed -n '2p' "$wrapper")"; third="$(sed -n '3p' "$wrapper")"; fourth="$(sed -n '4p' "$wrapper")"
    [[ "$first" == "#!/usr/bin/env bash" && "$second" == "set -euo pipefail" && -z "$fourth" ]] || return 1

    case "$third" in
        "exec "*"/dist/entry.js \"\$@\"" | "exec "*"/git-install/openclaw-launcher.mjs \"\$@\"") ;;
        *) return 1 ;;
    esac
    if [[ -n "${2:-}" ]]; then
        # shellcheck disable=SC2162
        IFS=" " read _ "$2" "$3" _ <<< "$third"
    fi
}

prepare_git_wrapper_backup_for_npm() {
    local npm_cmd="" npm_root="" npm_bin="" target="" launcher=""



    npm_cmd="$(npm_command_path npm)" || return 0
    npm_root="$("$npm_cmd" root -g 2>/dev/null || true)"
    npm_bin="$(npm_global_bin_dir "$npm_cmd" || true)"
    [[ -n "$npm_root" && -n "$npm_bin" ]] || return 0
    target="${npm_bin%/}/openclaw"
    is_installer_git_wrapper "$target" || return 0
    launcher="${npm_root%/}/openclaw/openclaw.mjs"
    begin_openclaw_bin_backup "$target" "$launcher" 1
}

retire_git_wrapper_after_npm_install() {
    local wrapper="$HOME/.local/bin/openclaw"
    is_installer_git_wrapper "$wrapper" || return 0
    if ! rm -f "$wrapper"; then
        ui_error "Could not retire the previous git wrapper: failed to remove ${wrapper}"
        return 1
    fi
    ui_success "Previous git wrapper retired"
}



bun_metadata_string() {
    LC_ALL=C awk -v wanted="$2" '
    function fail() { exit 1 }
    { json=json $0 "\n" }
    END {
        while (length(json)) {
            if (match(json, /^[ \t\r\n]+/)) { json=substr(json,RLENGTH+1); continue }
            if (done) fail()
            quoted=match(json, /^"[A-Za-z0-9_.+\/-]*"/)
            boolean=!quoted && match(json, /^(true|false)/)
            token=quoted ? substr(json,2,RLENGTH-2) : substr(json,1,1)
            json=substr(json,(quoted || boolean) ? RLENGTH+1 : 2)
            if (boolean) {
                if (!depth || state[depth]!="value") fail()
                state[depth]="end"
            } else if (quoted) {
                if (!depth) fail()
                if (state[depth]=="first" || state[depth]=="key") {
                    if (token ~ /\// || seen[path[depth] "/" token]++) fail()
                    key[depth]=token; state[depth]="colon"
                } else if (state[depth]=="value") {
                    if (path[depth] "/" key[depth]==wanted) { result=token; found++ }
                    state[depth]="end"
                } else fail()
            } else if (token=="{") {
                if (depth && state[depth]!="value") fail()
                child=depth ? path[depth] "/" key[depth] : ""
                state[depth]="end"; depth++; path[depth]=child; state[depth]="first"
                if (depth>3) fail()
            } else if (token=="}") {
                if (!depth || (state[depth]!="first" && state[depth]!="end")) fail()
                if (!--depth) done=1
            } else if (token==":" && depth && state[depth]=="colon") state[depth]="value"
            else if (token=="," && depth && state[depth]=="end") state[depth]="key"
            else fail()
        }
        if (!done || depth || found!=1) fail()
        print result
    }' "$1"
}

bun_sha256() {
    if [[ "$OS" == "macos" ]]; then
        shasum -a 256 "$1" | awk '{print $1}'
    else
        sha256sum "$1" | awk '{print $1}'
    fi
}

read_bun_pin() {
    local pin="$1"
    if ! { BUN_TAG="$(bun_metadata_string "$pin" /tag)" &&
        BUN_REVISION="$(bun_metadata_string "$pin" /revision)" &&
        BUN_ASSET="$(bun_metadata_string "$pin" "/artifacts/$BUN_PLATFORM/asset")" &&
        BUN_ARCHIVE_SHA="$(bun_metadata_string "$pin" "/artifacts/$BUN_PLATFORM/sha256")" &&
        BUN_EXECUTABLE="$(bun_metadata_string "$pin" "/artifacts/$BUN_PLATFORM/executable")" &&
        BUN_EXECUTABLE_SHA="$(bun_metadata_string "$pin" "/artifacts/$BUN_PLATFORM/executableSha256")"; }; then
        ui_error "Missing or invalid Bun pin for ${BUN_PLATFORM}. Choose a published OpenClaw version with a Bun artifact, or use --runtime node."
        return 1
    fi
    if [[ ! "$BUN_TAG" =~ ^[a-zA-Z0-9._+-]+$ || ! "$BUN_ASSET" =~ ^[a-zA-Z0-9._+-]+\.zip$ ||
          ! "$BUN_EXECUTABLE" =~ ^[a-zA-Z0-9._+-]+/bun$ ||
          ! "$BUN_ARCHIVE_SHA" =~ ^[a-f0-9]{64}$ || ! "$BUN_EXECUTABLE_SHA" =~ ^[a-f0-9]{64}$ ||
          ! "$BUN_REVISION" =~ ^[0-9]+\.[0-9]+\.[0-9]+-canary\.[0-9]+\+[a-f0-9]+$ ]]; then
        ui_error "Invalid OpenClaw Bun pin. Choose another published version or use --runtime node."
        return 1
    fi
}

validate_bun_path() {
    if [[ "$BUN_PATH" != /* || ! -f "$BUN_PATH" || ! -x "$BUN_PATH" || "$BUN_PATH" == *$'\n'* || "$BUN_PATH" == *$'\r'* ]]; then
        ui_error "--bun-path must be an absolute, executable, single-line path to the OpenClaw Bun fork."
        return 1
    fi
    if [[ -n "${BUN_EXECUTABLE_SHA:-}" && "$(bun_sha256 "$BUN_PATH")" != "$BUN_EXECUTABLE_SHA" ]]; then
        ui_error "Bun executable does not match the OpenClaw fork checksum; stock Bun is unsupported here. Omit --bun-path to download the pinned fork."
        return 1
    fi

    case "$(to_lowercase_ascii "${BUN_PATH##*/}")" in
        bun|bun.exe) ;;
        *) ui_error "--bun-path must name a bun or bun.exe executable so Gateway services can pin it. Rename the fork executable or omit --bun-path to download it."; return 1 ;;
    esac
    local revision
    revision="$("$BUN_PATH" --revision)" || return 1
    if [[ ! "$revision" =~ ^[0-9]+\.[0-9]+\.[0-9]+-canary\.[0-9]+\+[a-f0-9]+$ ||
          ( -n "${BUN_REVISION:-}" && "$revision" != "$BUN_REVISION" ) ]]; then
        ui_error "Bun does not match the OpenClaw fork pin (${BUN_REVISION:-custom package}); stock Bun is unsupported here. Omit --bun-path to download the pinned fork, or supply its verified executable."
        return 1
    fi
}

ensure_bun_unzip() {
    command -v unzip >/dev/null 2>&1 && return 0
    if [[ "$OS" == "linux" ]]; then
        require_sudo
        if command -v apt-get >/dev/null 2>&1; then
            run_quiet_step "Updating package index" apt_get_update
            run_quiet_step "Installing unzip" apt_get_install unzip
        else
            local -a cmd=()
            if command -v dnf >/dev/null 2>&1; then cmd=(dnf install -y -q unzip)
            elif command -v yum >/dev/null 2>&1; then cmd=(yum install -y -q unzip)
            elif command -v pacman >/dev/null 2>&1 && is_arch_linux; then cmd=(pacman -Sy --noconfirm unzip)
            fi
            if [[ ${#cmd[@]} -gt 0 ]]; then
                is_root || cmd=(sudo "${cmd[@]}")
                run_quiet_step "Installing unzip" "${cmd[@]}"
            fi
        fi
    fi
    command -v unzip >/dev/null 2>&1 || {
        ui_error "Install unzip with your system package manager, then rerun --runtime bun."
        return 1
    }
}

stage_bun() {
    local target="$1" work archive
    if [[ -f "$target" ]] && [[ "$(bun_sha256 "$target")" == "$BUN_EXECUTABLE_SHA" ]]; then
        BUN_PATH="$target"
        validate_bun_path
        return
    fi
    ensure_bun_unzip
    mkdir -p "${target%/*}"
    work="$(mktemp -d "${target%/*}/.stage.XXXXXX")"
    TMPFILES+=("$work")
    archive="$work/bun.zip"
    run_quiet_step "Downloading OpenClaw Bun" download_file \
        "${OPENCLAW_INSTALL_BUN_RELEASE_BASE_URL:-https://github.com/openclaw/bun/releases/download}/$BUN_TAG/$BUN_ASSET" "$archive"
    if [[ "$(bun_sha256 "$archive")" != "$BUN_ARCHIVE_SHA" ]]; then
        ui_error "Bun archive checksum mismatch; no binary was executed. Retry or choose another published version."
        return 1
    fi

    unzip -p "$archive" "$BUN_EXECUTABLE" > "$work/bun"
    if [[ "$(bun_sha256 "$work/bun")" != "$BUN_EXECUTABLE_SHA" ]]; then
        ui_error "Bun executable checksum mismatch; no binary was executed. Retry the download."
        return 1
    fi
    chmod 755 "$work/bun"
    BUN_PATH="$work/bun"
    validate_bun_path
    mv -f "$work/bun" "$target"
    BUN_PATH="$target"
    ui_success "Verified OpenClaw Bun ${BUN_REVISION}"
}

ensure_bun_sqlite() {
    [[ "$OS" == "macos" ]] || return 0
    if [[ -z "${OPENCLAW_SQLITE_LIBRARY:-}" ]]; then

        if ! command -v brew >/dev/null 2>&1; then
            if [[ -x /opt/homebrew/bin/brew ]]; then prepend_path_dir /opt/homebrew/bin
            elif [[ -x /usr/local/bin/brew ]]; then prepend_path_dir /usr/local/bin
            fi
        fi
        install_homebrew
        HOMEBREW_PREFIX="$(brew --prefix)"
        export HOMEBREW_PREFIX
        if [[ ! -f "$HOMEBREW_PREFIX/opt/sqlite/lib/libsqlite3.dylib" ]]; then
            run_quiet_step "Installing SQLite for Bun" brew install sqlite
        fi
        export OPENCLAW_SQLITE_LIBRARY="$HOMEBREW_PREFIX/opt/sqlite/lib/libsqlite3.dylib"
    fi
    if [[ ! -f "$OPENCLAW_SQLITE_LIBRARY" ]] || ! "$BUN_PATH" -e '
        const { Database } = require("bun:sqlite");
        Database.setCustomSQLite(process.env.OPENCLAW_SQLITE_LIBRARY);
        const db = new Database(":memory:");
        const [a,b,c] = db.query("select sqlite_version() as v").get().v.split(".").map(Number);
        if (!(a>3 || (a===3 && (b>51 || (b===51 && c>=3) || (b===50 && c>=7) || (b===44 && c>=6))))) process.exit(1);
        db.close();
        const native = new (require("node:sqlite").DatabaseSync)(":memory:", {allowExtension:true});
        native.enableLoadExtension(true); native.close();
    '; then
        ui_error "Bun needs a WAL-safe, extension-capable SQLite library. Run brew install sqlite, or set OPENCLAW_SQLITE_LIBRARY to a supported libsqlite3.dylib for this architecture."
        return 1
    fi
}




bun_package_path() {
    local work dir file name projected="" index=0
    work="$TMPDIR/package-path"
    mkdir "$work"
    local -a dirs=()
    IFS=: read -r -a dirs <<< "$PATH"
    for dir in "${dirs[@]}"; do
        [[ "$dir" == /* && -d "$dir" ]] || continue
        if [[ -x "$dir/node" ]]; then
            mkdir "$work/$index"
            for file in "$dir"/*; do
                name="${file##*/}"
                [[ "$name" != node && -f "$file" && -x "$file" ]] || continue
                ln -s "$file" "$work/$index/$name"
            done
            dir="$work/$index"
            index=$((index+1))
        fi
        projected="${projected:+$projected:}$dir"
    done
    BUN_PACKAGE_PATH="$projected"
}

gateway_service_status_json() {
    bounded_probe_output "openclaw daemon status --no-probe --json" "$1" daemon status --no-probe --json || true
}

capture_gateway_status_before_install() {
    gateway_install_root="$(cd "$1" && pwd -P)"
    shift
    mktempfile gateway_status_before
    if [[ -x "$1" ]]; then
        bounded_probe_output "openclaw daemon status" "$@" daemon status --no-probe --json >"$gateway_status_before" || : >"$gateway_status_before"
    fi
}

macos_gateway_runtime_before_install() {
    [[ "${OS:-}" == macos ]] || return 0
    local claw="$1"
    if [[ -z "$claw" && -n "${2:-}" ]]; then claw="$("$2" pm bin -g)/openclaw"; fi
    [[ -x "$claw" ]] || claw="$(resolve_openclaw_bin || true)"
    if [[ ! -x "$claw" ]]; then echo unknown; return 0; fi
    gateway_service_status_json "$claw" | macos_gateway_runtime_from_status "${2:-node}"
}

macos_gateway_runtime_from_status() {
    # shellcheck disable=SC2016
    "$1" -e '
const [installRoot, method, seconds] = process.argv.slice(1);
const before = process.argv[5];
async function runtime() {
  const fs = require("node:fs");
  const status = fs.readFileSync(0, "utf8");
  if (method === "git" && !before && !status) {
    const { spawnSync } = require("node:child_process");
    const profile = process.env.OPENCLAW_PROFILE?.trim();
    const label = process.env.OPENCLAW_LAUNCHD_LABEL?.trim() ||
      "ai.openclaw." + (profile && profile.toLowerCase() !== "default" ? profile : "gateway");
    if (!/^[a-z0-9._-]+$/i.test(label) ||
        fs.existsSync(process.env.HOME + "/Library/LaunchAgents/" + label + ".plist")) process.exit(1);
    const options = {encoding:"utf8", timeout:Number(seconds) * 1000};
    const agent = spawnSync("launchctl", ["print", "gui/" + process.getuid() + "/" + label], options);
    if (agent.error || !agent.status || !/could not find service|no such process|not found/i.test(agent.stderr || agent.stdout)) process.exit(1);
    const { systemLaunchDaemonShellProbe: systemProbe } = await import(
      require("node:url").pathToFileURL(require("node:path").resolve(process.argv[4], "../../src/daemon/launchd-system-probe.mjs"))
    );
    const system = spawnSync("/bin/bash", ["-uc", systemProbe + "\ntest -z \"$openclaw_system_launchd_conflict\""], {
      ...options, env: {...process.env, openclaw_system_launchd_label: label},
    });
    if (system.error || system.status !== 0) process.exit(1);
    return "absent";
  }
  const { service, config } = JSON.parse(status);
  const state = service?.loaded === false ? "stopped" : service?.loaded === true ? service.runtime?.status ?? "unknown" : "unknown";
  if (method === "git" && !before && state !== "running" && state !== "stopped") process.exit(1);
  if (!installRoot) return state;
  if (service?.targetRole === "diagnostic-only") return "unknown";
  if (method === "git" && typeof service?.loaded !== "boolean") return "unverified";
  let layout = service?.layout;
  if (before && !service?.command && !layout?.packageRootReal && !layout?.entrypoint && fs.statSync(before, {throwIfNoEntry:false})?.size) {
    const prior = JSON.parse(fs.readFileSync(before, "utf8")).service;
    if (prior?.command && prior.targetRole !== "diagnostic-only") layout = prior.layout;
  }
  let root = layout?.packageRootReal;
  const entry = layout?.entrypoint;
  if (before && !root && method === "git" && state !== "running" && entry?.endsWith("/git-install/openclaw-launcher.mjs")) {
    const prefix = require("node:path").dirname(entry);
    process.chdir(installRoot);
    const fromCheckout = require("node:module").createRequire(installRoot + "/package.json");
    const { pathToFileURL } = require("node:url");
    await import(pathToFileURL(fromCheckout.resolve("tsx/esm")));
    const paths = await import(pathToFileURL(installRoot + "/src/infra/git-release-paths.ts"));
    root = fs.realpathSync((paths.servingGitReleaseSlot ?? paths.gitReleaseSlot)(prefix));
  }
  if (method === "git" && state !== "running" && service?.command && !root) return "missing-root";
  const commonDir = dir => fs.realpathSync(require("node:child_process").execFileSync("git",
    ["--git-dir", dir + "/.git", "rev-parse", "--path-format=absolute", "--git-common-dir"],
    {encoding: "utf8", stdio: ["ignore", "pipe", "ignore"]}).trimEnd());
  const release = /\/git-install\/releases\/[^/]+\/(?:lib\/node_modules\/)?openclaw$/;
  if (method === "git" && state === "running" &&
      (release.test(root) || service.command?.programArguments?.some(arg => arg.endsWith("/openclaw-launcher.mjs")))) {
    const path = require("node:path");
    try {
      if (!release.test(root) || root.endsWith("/lib/node_modules/openclaw") ||
          release.test(installRoot) || config?.mismatch) return "blocked-release";
      const prefix = path.resolve(root, "../../..");
      const trial = JSON.parse(fs.readFileSync(path.join(prefix, "releases", ".trial"), "utf8"));
      if (trial.phase !== "committed" || fs.realpathSync(path.resolve(prefix, trial.target)) !== root ||
          fs.realpathSync(path.join(prefix, "openclaw")) !== root || commonDir(root) !== commonDir(installRoot)) return "blocked-release";
      const previous = fs.realpathSync(path.resolve(prefix, trial.previous));
      if (previous === installRoot) return "running-release " + root;
      if (release.test(previous)) return "verify-release " + root;
      return "blocked-release";
    } catch { return "blocked-release"; }
  }
  if (root === installRoot) return state;
  if (method !== "git" || state === "running" || !release.test(root)) return "unknown";
  if (commonDir(root) !== commonDir(installRoot)) return "unknown";
  return state === "stopped" && service.command ? "stopped " + root : "unverified";
}
runtime().then(console.log, () => {
  if (method === "git" && !before) process.exit(1);
  console.log(method === "git" ? "unverified" : "unknown");
});
' "${2:-}" "${3:-}" "${OPENCLAW_INSTALL_PROBE_TIMEOUT_SECONDS:-5}" "${BASH_SOURCE[0]:-}" "${4:-}"
}

git_gateway_status_error() {
    ui_error "$1"
    local command
    printf -v command 'OPENCLAW_RELEASE_LAUNCHER_FORWARDED=1 %q %q %s' "$2" "$3/dist/entry.js" "$4"
    if [[ -n "${5:-}" ]]; then command="($5; $command)"; fi
    printf 'Run: %s\n' "$command" >&2
}

prepare_stopped_git_gateway() {
    local node="$1" checkout="$2" current changes revision selection invocation_dir="$PWD"
    [[ -n "${gateway_status_before:-}" || "${git_gateway_release_seen:-false}" == true ]] || return 0
    if [[ "${git_gateway_release_seen:-false}" != true && ! -f "$checkout/.git/openclaw-launcher" && ! -f "$checkout/.openclaw-launcher" ]] &&
        ! grep -Fq '/git-install/openclaw-launcher.mjs "$@"' "$HOME/.local/bin/openclaw"; then return 0; fi

    if [[ -s "${gateway_status_before:-}" ]] && [[ "$(macos_gateway_runtime_from_status "$node" < "$gateway_status_before")" == running ]]; then
        return 0
    fi
    mktempfile current
    if ! OPENCLAW_RELEASE_LAUNCHER_FORWARDED=1 bounded_probe_output "rebuilt openclaw daemon status" "$node" "$checkout/dist/entry.js" daemon status --no-probe --json > "$current"; then
        git_gateway_status_error "Could not check which release the saved Gateway will start." "$node" "$checkout" "gateway status --deep"
        return 1
    fi
    selection="$(macos_gateway_runtime_from_status "$node" "$checkout" git "${gateway_status_before:-/dev/null}" < "$current")"
    if [[ ! -s "${gateway_status_before:-}" ]]; then
        gateway_install_root="$checkout"
        gateway_before_install="$selection"
    fi
    changes="$(git_install_checkout_status "$checkout" --untracked-files=normal)" || return 1
    revision="$(git -C "$checkout" rev-parse --verify HEAD)" || return 1
    if [[ -n "$changes" ]]; then changes=dirty; fi
    ui_info "Checking the saved Gateway for the next start"
    local owner source_root="$checkout" entry="src/update/git-reinstall.ts"
    case "$selection" in
        "stopped "*) owner="${selection#stopped }" ;;
        unverified) git_gateway_status_error "Could not check which release the saved Gateway will start." "$node" "$checkout" "gateway status --deep"; return 1 ;;
        missing-root) git_gateway_status_error "Could not find the release directory for the saved Gateway. Check the saved command before retrying." "$node" "$checkout" "gateway status --deep"; return 1 ;;
        *) return 0 ;;
    esac
    if [[ ! -f "$checkout/$entry" && -f "$owner/$entry" ]]; then source_root="$owner"; fi
    if ! selection="$(cd "$source_root" && "$node" --input-type=module -e '
        import fs from "node:fs";
        import path from "node:path";
        import { spawnSync } from "node:child_process";
        let recovery;
        try {
            const [owner, revision, prefix, status, invocationCwd, checkout, before, helper, changes] = process.argv.slice(1);
            const read = file => fs.statSync(file, {throwIfNoEntry:false}) && JSON.parse(fs.readFileSync(file, "utf8"));
            const command = read(status)?.service?.command;
            const previous = before && fs.statSync(before, {throwIfNoEntry:false})?.size && read(before)?.service;
            if (previous?.targetRole === "diagnostic-only") process.exit(0);
            const root = previous?.layout?.packageRootReal;
            if (root && root !== owner) throw new Error("The saved Gateway release changed. Check the service and retry.");
            const script = command.programArguments?.find(arg => path.basename(arg) === "openclaw-launcher.mjs");
            const entry = script && path.resolve("/", command.workingDirectory || ".", script);
            if (!entry || fs.realpathSync(entry) !== fs.realpathSync(path.join(prefix, "openclaw-launcher.mjs"))) {
                console.log("pinned");
                process.exit(0);
            }
            const build = root => read(path.join(root, "dist/build-info.json"));
            const slot = path.join(prefix, "openclaw");
            const servingSlot = () => (paths.servingGitReleaseSlot ?? paths.gitReleaseSlot)(prefix);
            const selected = () => build(servingSlot())?.commit;
            function checkSelection() {
                if (fs.realpathSync(servingSlot()) !== owner) throw new Error("The saved Gateway release changed. Check the service and retry.");
            }
            const { pathToFileURL } = await import("node:url");
            async function matchingWriterRoot(file, writer) {
                const { tmpdir } = await import("node:os");
                const saved = fs.readFileSync(entry);
                for (const root of [owner, checkout]) {
                    const source = path.join(root, file);
                    if (!fs.existsSync(source)) continue;
                    const module = await import(pathToFileURL(source));
                    if (module.isManagedReleaseLauncher) {
                        if (await module.isManagedReleaseLauncher(fs.realpathSync(entry), env)) return root;
                        continue;
                    }
                    if (!module[writer]) continue;
                    const dir = fs.mkdtempSync(path.join(tmpdir(), "openclaw-launcher-"));
                    try {
                        if (saved.equals(fs.readFileSync(await module[writer](dir)))) return root;
                    } finally {
                        fs.rmSync(dir, {recursive:true, force:true});
                    }
                }
                return false;
            }
            async function launcherSlot(trial) {
                const deferred = !trial?.phase && trial?.pending;
                if (!deferred && await matchingWriterRoot("src/update/launcher.ts", "writeLauncher")) return slot;
                const root = trial?.phase !== "pending" && await matchingWriterRoot("src/infra/git-release-launcher.ts", "writeGitReleaseLauncher");
                if (!root) throw new Error(deferred
                    ? "The saved Gateway launcher cannot activate this older pending update."
                    : "Could not verify the saved Gateway launcher.");
                const { gitReleaseSlot } = await import(pathToFileURL(path.join(root, "src/infra/git-release-paths.ts")));
                const link = gitReleaseSlot(prefix);
                if (fs.realpathSync(link) !== owner) throw new Error("The saved Gateway release changed. Check the service and retry.");
                return link;
            }
            async function matches() {
                const trial = read(path.join(prefix, "releases/.trial"));
                if (!trial || trial.phase === "committed" || trial.phase === "rolled-back") return selected() === revision;
                if (!trial.target || (!trial.buildId && (trial.phase || !trial.pending))) return false;
                let base = prefix;
                if (!trial.phase && trial.previous) {
                    const active = await launcherSlot(trial);
                    base = path.dirname(active);
                    const link = fs.readlinkSync(active);
                    const expected = trial.pending ? trial.previous : trial.target;
                    if (trial.restoring || trial.attempts >= 2 || path.resolve(base, link) !== path.resolve(base, expected)) return false;
                } else if (trial.phase !== "pending") return false;
                const target = path.resolve(base, trial.target);
                if (!fs.existsSync(target) || !fs.realpathSync(target).startsWith(path.join(prefix, "releases") + path.sep)) return false;
                const next = build(target);
                if (next?.commit !== revision) return false;
                if (trial.buildId) return next.buildId === trial.buildId;
                const { readPackageReleaseSlotSync } = await import("./src/infra/package-release-slot-path.ts");
                const { readGitReleasePlacement } = await import("./src/infra/git-release.ts");
                const current = readPackageReleaseSlotSync(path.join(base, "openclaw"));
                const placement = current && await readGitReleasePlacement(current);
                return placement?.unserved?.selected === false && placement.unserved.root === fs.realpathSync(target);
            }
            await import("tsx/esm");
            const paths = await import("./src/infra/git-release-paths.ts");
            const { resolveRuntimeScriptPosition } = await import("./src/daemon/runtime-binary.ts");
            const { mergeGatewayServiceEnv } = await import("./src/daemon/service-env-merge.ts");
            const { applyCliProfileEnv, parseCliProfileArgs } = await import("./src/cli/profile.ts");
            const { resolveStateDir } = await import("./src/config/paths.ts");
            const { resolveOwnedManagedUpdateEnv, resolveServiceRecoveryContext, resolveServiceRefreshEnv, stripGatewayServiceMarkerEnv } =
                await import("./src/cli/update-cli/update-command-service-env.ts");
            '"$git_gateway_service_js"'
            const saved = await savedGatewayCommand(command);
            const cwd = path.resolve("/", saved.workingDirectory || ".");
            const args = saved.programArguments;
            const runtime = args[0];
            const { position } = resolveRuntimeScriptPosition(args);
            if (typeof position !== "number" || path.resolve(cwd, args[position]) !== entry) process.exit(1);
            const profile = parseCliProfileArgs([runtime, ...args.slice(position)]);
            if (!profile.ok) process.exit(1);
            const serviceEnv = resolveServiceRefreshEnv(mergeGatewayServiceEnv(process.env, saved), cwd);
            const env = stripGatewayServiceMarkerEnv(resolveOwnedManagedUpdateEnv({
                serviceEnv, serviceDefinitionEnv: saved.environment, invocationCwd
            }));
            if (profile.profile) applyCliProfileEnv({ profile: profile.profile, env });
            if (fs.realpathSync(resolveStateDir(env)) !== path.dirname(prefix)) {
                throw new Error("Could not match the saved Gateway release to its state directory.");
            }
            env.OPENCLAW_STATE_DIR = path.dirname(prefix);
            recovery = () => resolveServiceRecoveryContext({processEnv: env, serviceEnv: env, invocationCwd: cwd}).command;
            env.OPENCLAW_RELEASE_LAUNCHER_FORWARDED = "1";
            checkSelection();
            const owned = await ownsCheckout(owner, checkout, env, prefix, entry);
            if (!owned || changes === "dirty") {
                console.log(owned ? "dirty" : "unbound");
                process.exit(0);
            }
            const { resolveRecordedDaemonRuntime } = await import("./src/daemon/runtime-paths.ts");
            const info = await resolveRecordedDaemonRuntime(runtime, env);
            const engine = read(path.join(checkout, "package.json"))?.engines?.node;
            if (info?.status !== "supported" || (info.runtime === "node" && engine &&
                !(await import("semver")).default.satisfies(info.version || "", engine, {includePrerelease:true}))) {
                throw new Error("The saved Gateway cannot run this checkout with " + runtime + ". Update its runtime and rerun the installer.");
            }
            if (fs.existsSync(helper)) {
                const { prepareGitReinstall } = await import("./" + helper);
                await prepareGitReinstall({ checkout, revision, owner, prefix, runtime, cwd, env });
            } else if (!(await matches())) {
                const commit = selected();
                if (!commit || revision.startsWith(commit)) throw new Error("The saved Gateway release does not match the requested build.");
                const run = spawnSync(runtime,
                    [path.join(owner, "dist/entry.js"), "update", "--sha", revision, "--no-restart", "--yes"],
                    {cwd, env, stdio:["ignore",2,2]});
                if (run.status !== 0 || !(await matches())) throw new Error("The installed updater did not prepare the requested build.");
            }
            const trial = read(path.join(prefix, "releases/.trial"));
            const pending = trial?.phase === "pending" || (!trial?.phase && trial?.pending);
            checkSelection();
            const launchSlot = await launcherSlot(trial);
            const base = path.dirname(launchSlot);
            if (!trial?.phase && trial?.pending) {
                const link = fs.readlinkSync(launchSlot);
                if (launchSlot === slot ? path.resolve(base, link) !== path.resolve(base, trial.previous) : link !== trial.previous) {
                    throw new Error("The saved Gateway release changed. Check the service and retry.");
                }
            }
            const start = pending ? path.resolve(base, trial.target) : launchSlot;
            if (!fs.statSync(path.join(start, "dist/index.js"), {throwIfNoEntry:false})?.isFile() ||
                build(start)?.commit !== revision) {
                throw new Error("The saved Gateway launcher cannot start the requested build. Check its release directory and retry.");
            }
            console.log("prepared");
        } catch (error) {
            console.error(error.message);
            if (recovery) console.log(recovery());
            process.exitCode = 1;
        }
    ' "$owner" "$revision" "${owner%/releases/*}" "$current" "$invocation_dir" "$checkout" "${gateway_status_before:-}" "$entry" "$changes")"; then
        if [[ -n "$selection" ]]; then
            git_gateway_status_error "The installed updater could not confirm this Git revision." "$node" "$checkout" "update status" "$selection"
        else
            ui_error "Could not verify the saved Gateway settings. Check its launch command, profile and state directory before retrying."
        fi
        return 1
    fi
    case "$selection" in
        unbound) ui_warn "The CLI was rebuilt. The installer could not confirm this checkout belongs to the saved Gateway. Its release is unchanged." ;;
        pinned) ui_warn "The CLI was rebuilt. The saved Gateway starts a specific installation and will keep using it." ;;
        dirty) ui_warn "The CLI was rebuilt with your local changes. Commit the changes and rerun the installer to prepare a Gateway release." ;;
        prepared) ui_info "The Gateway will use the requested Git revision the next time it starts." ;;
        *) return 0 ;;
    esac
    gateway_before_install="stopped $owner"
    verify_mode=stopped
}

supports_macos_bun_gateway_refresh() {

    "$1" gateway install --stage-only --update-executor check </dev/null 2>/dev/null | "$BUN_PATH" -e '
        try { process.exit(JSON.parse(require("fs").readFileSync(0, "utf8")).launchAgentBunRuntimeRefresh === true ? 0 : 1); }
        catch { process.exit(1); }
    '
}

install_with_bun() {
    if [[ "${INSTALL_METHOD:-npm}" == "git" ]]; then
        ui_error "--runtime bun cannot build git checkouts. Use --runtime node for git, or --install-method npm for Bun."
        return 2
    fi
    if [[ -n "$INSTALL_METHOD" && "$INSTALL_METHOD" != "npm" ]]; then
        ui_error "Invalid --install-method: ${INSTALL_METHOD}. Use npm with --runtime bun."
        return 2
    fi
    INSTALL_METHOD=npm
    detect_os_or_die
    local arch
    arch="$(gum_detect_arch)"
    [[ "$arch" != x86_64 ]] || arch=x64
    if [[ "$arch" != x64 && "$arch" != arm64 ]] ||
        { [[ "$OS" == linux ]] && { is_alpine_linux || ! getconf GNU_LIBC_VERSION >/dev/null 2>&1; }; }; then
        ui_error "Bun installer supports macOS and glibc Linux on x64/arm64. Use --runtime node or a supported host."
        return 1
    fi
    BUN_PLATFORM="${OS/macos/darwin}-$arch"
    local registry pin version target installed_pin package_root old_claw
    local custom_spec=false
    registry="${OPENCLAW_INSTALL_NPM_REGISTRY:-https://registry.npmjs.org}"
    mktempfile pin
    mktempfile version
    if is_explicit_package_install_spec "$OPENCLAW_VERSION" ||
        [[ ! "$OPENCLAW_VERSION" =~ ^[a-zA-Z0-9][a-zA-Z0-9._+-]*$ || "$(to_lowercase_ascii "$OPENCLAW_VERSION")" == main ]]; then
        if [[ -z "$BUN_PATH" ]]; then
            ui_error "Bun needs a published npm version or dist-tag. For local tarballs, paths, or git specs, supply --bun-path with the matching OpenClaw fork."
            return 2
        fi
        custom_spec=true


    fi
    local resolved=""
    BUN_TAG="" BUN_REVISION="" BUN_EXECUTABLE_SHA=""
    if [[ "$custom_spec" != true ]]; then
        local requested="$OPENCLAW_VERSION"
        if [[ "$USE_BETA" == 1 ]]; then requested=beta; fi
        if [[ "$requested" =~ ^v?([0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?(\+[a-zA-Z0-9.-]+)?)$ ]]; then
            resolved="${requested#v}"
        else
            download_file "$registry/-/package/openclaw/dist-tags" "$version" || {
                ui_error "Cannot resolve OpenClaw dist-tags. Check your registry connection."
                return 1
            }
            resolved="$(bun_metadata_string "$version" "/$requested")" || {
                if [[ "$USE_BETA" == 1 ]]; then
                    resolved="$(bun_metadata_string "$version" /latest)" || return 1
                else
                    ui_error "Missing or invalid OpenClaw dist-tag: ${requested}. Choose a published version or tag."
                    return 1
                fi
            }
        fi
        if ! is_published_npm_version "$resolved"; then
            ui_error "Registry did not return an exact published npm version."
            return 1
        fi
        OPENCLAW_VERSION="$resolved"
        local pin_url="${OPENCLAW_INSTALL_BUN_PIN_URL:-https://raw.githubusercontent.com/openclaw/openclaw/v$resolved/scripts/lib/openclaw-bun.json}"
        pin_url="${pin_url//\{version\}/$resolved}"
        download_file "$pin_url" "$pin" || {
            ui_error "No Bun pin for OpenClaw ${resolved}. Choose a version with a published pin or use --runtime node."
            return 1
        }
        read_bun_pin "$pin"
    fi
    target="$(resolve_openclaw_user_path "$(resolve_openclaw_effective_home)/.openclaw/tools/bun-$BUN_TAG/bun")"
    if [[ -n "$BUN_PATH" ]]; then
        validate_bun_path || return 1
        target="$BUN_PATH"
    fi
    ui_kv "Runtime" "bun (Node remains the default)"
    ui_kv "OpenClaw version" "$OPENCLAW_VERSION"
    ui_kv "Bun pin" "${BUN_TAG:-from custom package (checked after install)}"
    ui_kv "Bun asset" "${BUN_ASSET:-provided executable}"
    ui_kv "Bun target" "$target"
    if [[ "$DRY_RUN" == 1 ]]; then
        ui_info "Would verify and stage Bun, ensure macOS SQLite, install the trusted package, and pin any existing Gateway service."
        ui_success "Dry run complete (no changes made)"
        return 0
    fi


    local bun_work
    bun_work="$(mktemp -d)"
    TMPFILES+=("$bun_work")
    local caller_tmpdir="${TMPDIR-}" caller_tmpdir_set="${TMPDIR+x}"
    local TMPDIR="$bun_work"
    export TMPDIR
    [[ -n "$BUN_PATH" ]] || stage_bun "$target"
    ensure_bun_sqlite
    old_claw="$(type -P openclaw || true)"
    local gateway_before_install
    gateway_before_install="$(macos_gateway_runtime_before_install "$old_claw" "$BUN_PATH")"
    bun_package_path
    local bin_dir previous_entry
    bin_dir="$("$BUN_PATH" pm bin -g)"
    if [[ "$bin_dir" != /* || "$bin_dir" == *$'\n'* || "$bin_dir" == *$'\r'* ]]; then
        ui_error "Bun returned an invalid global bin directory. Check your Bun global install configuration."
        return 1
    fi
    OPENCLAW_BIN="$bin_dir/openclaw"
    if [[ -f "$OPENCLAW_BIN" && ! -L "$OPENCLAW_BIN" ]] && previous_entry="$("$BUN_PATH" -e '
        const fs = require("node:fs");
        const path = require("node:path");
        const content = fs.readFileSync(process.argv[1], "utf8");
        const entry = /^#openclaw-entry=(\/[^\r\n]+\/openclaw\.mjs)$/m.exec(content)?.[1];
        if (!entry) process.exit(1);
        const root = path.dirname(entry);
        if (JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).name !== "openclaw") process.exit(1);
        const { parseBunCliLauncher } = require(path.join(root, "scripts/lib/bun-cli-launcher.mjs"));
        const owned = parseBunCliLauncher(content);
        if (!owned) process.exit(1);
        process.stdout.write(owned.entryPath);
    ' "$OPENCLAW_BIN" 2>/dev/null)"; then
        begin_openclaw_bin_backup "$OPENCLAW_BIN" "$previous_entry" 1 || return 1
    fi
    run_quiet_step "Installing OpenClaw with Bun" env PATH="$BUN_PACKAGE_PATH" \
        OPENCLAW_PACKAGE_BUN_LAUNCHER="$BUN_PATH" "$BUN_PATH" add -g --trust \
        "$(resolve_package_install_spec openclaw "$OPENCLAW_VERSION")"


    if [[ -L "$OPENCLAW_BIN" ]] || ! grep -Fxq "#openclaw-bun=$BUN_PATH" "$OPENCLAW_BIN"; then
        ui_error "Bun did not generate the expected launcher. Rerun with the matching fork and trusted package lifecycle scripts."
        return 1
    fi
    package_root="$(sed -n 's/^#openclaw-entry=\(.*\)\/openclaw.mjs$/\1/p' "$OPENCLAW_BIN")"
    installed_pin="$package_root/scripts/lib/openclaw-bun.json"
    if [[ -f "$installed_pin" ]]; then
        if [[ "$custom_spec" == true ]]; then
            read_bun_pin "$installed_pin"
            validate_bun_path || return 1
        fi
        if [[ "$(bun_metadata_string "$installed_pin" /tag)" != "$BUN_TAG" ||
              "$(bun_metadata_string "$installed_pin" /revision)" != "$BUN_REVISION" ||
              "$(bun_metadata_string "$installed_pin" "/artifacts/$BUN_PLATFORM/asset")" != "$BUN_ASSET" ||
              "$(bun_metadata_string "$installed_pin" "/artifacts/$BUN_PLATFORM/executable")" != "$BUN_EXECUTABLE" ||
              "$(bun_metadata_string "$installed_pin" "/artifacts/$BUN_PLATFORM/sha256")" != "$BUN_ARCHIVE_SHA" ||
              "$(bun_metadata_string "$installed_pin" "/artifacts/$BUN_PLATFORM/executableSha256")" != "$BUN_EXECUTABLE_SHA" ]]; then
            ui_error "Installed package Bun pin differs from the staged runtime. Retry with a matching published version and --bun-path, or omit --bun-path."
            return 1
        fi
    elif [[ "$custom_spec" == true ]]; then
        ui_error "Custom package lacks scripts/lib/openclaw-bun.json. Include its matching Bun pin before installing."
        return 1
    else
        ui_info "Package predates its bundled Bun pin; verified against the v${resolved} tag pin."
    fi
    local output
    output="$("$OPENCLAW_BIN" --version)"
    if [[ "$custom_spec" != true && "$(extract_openclaw_semver "$output")" != "$resolved" ]]; then
        ui_error "Installed launcher returned an unexpected version: ${output}. Rerun the installer."
        return 1
    fi
    commit_openclaw_bin_backup || return 1
    prepend_path_dir "$bin_dir"
    local escaped_bin="$bin_dir"
    escaped_bin="${escaped_bin//\\/\\\\}"
    escaped_bin="${escaped_bin//\$/\\$}"
    escaped_bin="${escaped_bin//\`/\\\`}"
    escaped_bin="${escaped_bin//\"/\\\"}"
    if ! persist_shell_path_prepend "$bin_dir" "$escaped_bin" append; then
        ui_warn "Could not update every shell profile; installation will continue. Add Bun to PATH manually:"
        echo "  Bash/zsh: export PATH=\"${escaped_bin}:\$PATH\""
        echo "  Fish: fish_add_path --move --prepend -- \"${escaped_bin}\""
    fi
    if [[ -n "$old_claw" && "$old_claw" != "$OPENCLAW_BIN" ]]; then
        ui_info "Bun bin directory now takes precedence over ${old_claw} in this session."
    fi
    local mode detail
    read -r mode detail < <(gateway_service_refresh_plan "$OPENCLAW_BIN") || mode=unknown

    if [[ -n "$caller_tmpdir_set" ]]; then
        TMPDIR="$caller_tmpdir"
    else
        unset TMPDIR
    fi
    local verify_package_root="$package_root"
    local -a pin_args=(gateway install --runtime bun --runtime-path "$BUN_PATH" --force)
    if [[ -n "$detail" && "$mode" != resume ]]; then pin_args+=(--port "$detail"); fi
    if [[ "$mode" == stage && "$OS" == linux ]]; then
        refresh_gateway_service_if_loaded --runtime bun --runtime-path "$BUN_PATH"
    elif [[ "$mode" == stage || "$mode" == resume || "$mode" == policy-unknown ]]; then
        local result=""
        if supports_macos_bun_gateway_refresh "$OPENCLAW_BIN"; then
            ui_info "Pinning saved Gateway to Bun"
            if ! result="$("$OPENCLAW_BIN" "${pin_args[@]}" --stage-only --json 2>/dev/null | "$BUN_PATH" -e '
                let reply;
                try { reply = JSON.parse(require("fs").readFileSync(0, "utf8")); } catch { process.exit(1); }
                if (reply?.ok) {
                    if (reply.message) console.error(reply.message);
                    console.log(reply.result);
                } else {
                    if (reply?.error?.includes("service management skipped: non-default state dir or config path")) console.log("service-management-skipped");
                    process.exitCode = 1;
                }
            ')"; then
                if [[ "$result" == service-management-skipped ]]; then
                    report_unmanaged_gateway_service
                    mode=skipped
                else
                    ui_warn "Could not refresh the saved Gateway. Check it with: $(openclaw_command_for_user "$OPENCLAW_BIN") gateway status --deep"
                    [[ "$mode" != resume ]] || return 1
                fi
            fi
        else
            printf "Leaving the saved Gateway service files unchanged. Check them with: %q gateway status --deep\n" "$OPENCLAW_BIN" >&2
        fi
        if [[ "$mode" == resume ]]; then
            if [[ "$result" == already-installed ]]; then verify_package_root=""; fi
            if [[ "$result" == installed || "$detail" != running ]]; then
                resume_macos_gateway "$OPENCLAW_BIN" "$detail" || return 1
            fi
            VERIFY_INSTALL=1
        elif [[ "$mode" == policy-unknown ]]; then
            report_unknown_gateway_startup_setting
            return 1
        fi
    elif [[ "$mode" == restart ]]; then
        if "$OPENCLAW_BIN" gateway install --stage-only --update-executor check </dev/null >/dev/null 2>&1; then
            run_quiet_step "Preparing installed OpenClaw" "$OPENCLAW_BIN" gateway start || return 1
            run_quiet_step "Pinning existing Gateway to Bun" "$OPENCLAW_BIN" "${pin_args[@]}" --stage-only || return 1
            run_quiet_step "Resuming gateway service" "$OPENCLAW_BIN" gateway restart --preserve-definition || return 1
        else
            printf "Leaving the saved Gateway service files unchanged. Check them with: %q gateway status --deep\n" "$OPENCLAW_BIN" >&2
        fi
        mode=verify
        VERIFY_INSTALL=1
    elif [[ "$mode" == unknown ]]; then
        ui_warn "Could not check whether the Gateway was running; leaving it unchanged"
        [[ "$gateway_before_install" != running ]] || return 1
    elif [[ "$NO_ONBOARD" != 1 ]] && ! has_openclaw_config; then
        if [[ "$mode" != unloaded ]]; then
            ui_info "Run: $(openclaw_command_for_user "$OPENCLAW_BIN") onboard --skip-daemon"
        elif is_promptable; then
            "$OPENCLAW_BIN" onboard --install-daemon --daemon-runtime bun <"$(controlling_tty_path)"

            "$OPENCLAW_BIN" gateway install --runtime bun --runtime-path "$BUN_PATH" --force
            mode=verify
        else
            ui_info "Run: $OPENCLAW_BIN onboard --install-daemon --daemon-runtime bun"
            ui_info "Then: $OPENCLAW_BIN gateway install --runtime bun --runtime-path $BUN_PATH --force"
        fi
    elif [[ "$mode" == diagnostic-only ]]; then
        report_unmanaged_gateway_service
    fi
    ui_success "OpenClaw installed with Bun: ${output}"
    [[ "$VERIFY_INSTALL" != 1 ]] || verify_installation "$([[ "$mode" == resume ]] || has_openclaw_config && echo true || echo false)" "$mode" "$verify_package_root"
}


main() {
    if [[ "$HELP" == "1" ]]; then
        print_usage
        return 0
    fi

    case "$INSTALL_RUNTIME" in
        bun) install_with_bun; return $? ;;
        node) ;;
        *) ui_error "Invalid --runtime: ${INSTALL_RUNTIME}. Use --runtime node|bun."; return 2 ;;
    esac


    if [[ "$DRY_RUN" != "1" ]]; then
        echo -e "${INFO}Preparing installer interface...${NC}"
        bootstrap_gum_temp || true
    fi
    print_installer_banner
    if [[ "$DRY_RUN" != "1" ]]; then
        print_gum_status
    fi
    detect_os_or_die

    if [[ "$OS" == "linux" ]]; then
        export DEBIAN_FRONTEND="${DEBIAN_FRONTEND:-noninteractive}"
        export NEEDRESTART_MODE="${NEEDRESTART_MODE:-a}"
    fi

    local detected_checkout=""
    detected_checkout="$(detect_openclaw_checkout "$PWD" || true)"

    if [[ -z "$INSTALL_METHOD" && -n "$detected_checkout" ]]; then
        if ! is_promptable; then
            ui_info "Found OpenClaw checkout but no TTY; defaulting to npm install"
            INSTALL_METHOD="npm"
        else
            local selected_method=""
            selected_method="$(choose_install_method_interactive "$detected_checkout" || true)"
            case "$selected_method" in
                git|npm)
                    INSTALL_METHOD="$selected_method"
                    ;;
                *)
                    ui_error "no install method selected"
                    echo "Re-run with: --install-method git|npm (or set OPENCLAW_INSTALL_METHOD)."
                    exit 2
                    ;;
            esac
        fi
    fi

    if [[ -z "$INSTALL_METHOD" ]]; then
        INSTALL_METHOD="npm"
    fi

    if [[ "$INSTALL_METHOD" != "npm" && "$INSTALL_METHOD" != "git" ]]; then
        ui_error "invalid --install-method: ${INSTALL_METHOD}"
        echo "Use: --install-method npm|git"
        exit 2
    fi

    local final_git_dir=""
    if [[ "$INSTALL_METHOD" == "git" ]]; then
        final_git_dir="$GIT_DIR"
        if [[ -z "$GIT_DIR_EXPLICIT" && -n "$detected_checkout" ]]; then
            final_git_dir="$detected_checkout"
        fi
    fi
    show_install_plan "$detected_checkout" "$final_git_dir"

    if [[ "$DRY_RUN" == "1" ]]; then
        ui_success "Dry run complete (no changes made)"
        return 0
    fi


    local is_upgrade=false gateway_status_before="" gateway_install_root="" gateway_before_install="" verify_mode=""
    if check_existing_openclaw; then
        is_upgrade=true
        VERIFY_INSTALL=1
    fi
    INSTALL_STAGE_CURRENT=0
    configure_install_stage_total
    local should_open_dashboard=false

    ui_stage "Preparing environment"

    if [[ "$INSTALL_METHOD" == npm ]]; then
        ensure_node || return $?
    fi

    ui_stage "Installing OpenClaw"

    if [[ "$INSTALL_METHOD" == "git" ]]; then
        install_openclaw_from_git "$final_git_dir"
        if npm list -g openclaw &>/dev/null; then
            retire_npm_owner_after_git_install || return $?
        fi
    else

        if ! check_git; then
            install_git
        fi


        fix_npm_permissions || exit 1


        prepare_git_wrapper_backup_for_npm || return $?
        install_openclaw
        local npm_candidate=""
        npm_candidate="$(resolve_installed_openclaw_bin || true)"
        if [[ -z "$npm_candidate" ]] || ! "$npm_candidate" --version >/dev/null 2>&1; then
            ui_error "npm replacement failed verification"
            restore_openclaw_bin_backup || ui_error "Could not restore the previous openclaw command"
            return 1
        fi
        if ! commit_openclaw_bin_backup; then
            restore_openclaw_bin_backup || ui_error "Could not restore the previous openclaw command"
            return 1
        fi
        ui_success "OpenClaw installed"
        retire_git_wrapper_after_npm_install || return $?
    fi

    if [[ -z "$gateway_before_install" && -n "$gateway_install_root" && -s "$gateway_status_before" ]]; then
        gateway_before_install="$(macos_gateway_runtime_from_status node "$gateway_install_root" "$INSTALL_METHOD" < "$gateway_status_before")"
    fi
    case "${gateway_before_install%% *}" in
        running|stopped) is_upgrade=true; VERIFY_INSTALL=1 ;;
    esac
    configure_install_stage_total
    ui_stage "Finalizing setup"

    OPENCLAW_BIN="$(resolve_installed_openclaw_bin || true)"
    warn_duplicate_openclaw_global_installs || true

    if [[ "$gateway_before_install" == running-release || "$gateway_before_install" == verify-release ]]; then
        ui_success "The Gateway is running the requested Git revision"
        finish_install true true "$final_git_dir" false
        return $?
    fi

    local config_present=false defer_success=false
    if [[ "$verify_mode" == stopped ]]; then
        config_present=true
    elif has_openclaw_config; then
        config_present=true
        refresh_gateway_service_if_loaded || return $?
    fi

    if [[ "$is_upgrade" == "true" || "$config_present" == "true" || "$VERIFY_INSTALL" == "1" ]]; then
        defer_success=true
    fi

    if [[ "$verify_mode" == verify ]]; then
        should_open_dashboard=true
    elif [[ "$verify_mode" != stopped && "$config_present" == "true" && "$is_upgrade" == "true" ]]; then
        if has_controlling_tty || [[ "$NO_ONBOARD" == "1" || "$NO_PROMPT" == "1" ]]; then
            local claw="${OPENCLAW_BIN:-}"
            if [[ -z "$claw" ]]; then
                claw="$(resolve_installed_openclaw_bin || true)"
            fi
            if [[ -z "$claw" ]]; then
                ui_info "Skipping doctor (openclaw not on PATH yet)"
                warn_openclaw_not_found
                return 0
            fi
            local -a doctor_args=("--fix")
            if [[ "$NO_ONBOARD" == "1" || "$NO_PROMPT" == "1" ]]; then
                doctor_args+=("--non-interactive")
            fi
            ui_info "Running openclaw doctor"
            local doctor_exit=0
            if [[ "$NO_ONBOARD" == "1" || "$NO_PROMPT" == "1" ]]; then
                OPENCLAW_UPDATE_IN_PROGRESS=1 OPENCLAW_UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE=1 "$claw" doctor "${doctor_args[@]}" </dev/null || doctor_exit=$?
            else
                OPENCLAW_UPDATE_IN_PROGRESS=1 OPENCLAW_UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE=1 "$claw" doctor "${doctor_args[@]}" <"$(controlling_tty_path)" || doctor_exit=$?
            fi
            if (( doctor_exit == 130 )); then
                abort_install_int
            fi
            if (( doctor_exit != 0 )); then
                ui_warn "Doctor failed; skipping plugin updates"
                return "$doctor_exit"
            fi
            should_open_dashboard=true
            ui_info "Updating plugins"
            OPENCLAW_UPDATE_IN_PROGRESS=1 run_with_safe_stdin "$claw" plugins update --all || true
        else
            OPENCLAW_UPDATE_IN_PROGRESS=1 OPENCLAW_UPDATE_PARENT_SUPPORTS_DOCTOR_CONFIG_WRITE=1 run_doctor || return $?
            should_open_dashboard=true
            local user_claw
            user_claw="$(openclaw_command_for_user "${OPENCLAW_BIN:-}")"
            ui_info "No TTY; run ${user_claw} plugins update --all manually"
        fi
    elif [[ "$verify_mode" != stopped && "$config_present" == "true" ]]; then
        ui_info "Config already present; running doctor"
        run_doctor || return $?
        should_open_dashboard=true
        ui_info "Config already present; skipping onboarding"
    fi

    if [[ "$config_present" == "true" && "$verify_mode" != stopped && "$verify_mode" != verify ]]; then
        local claw="${OPENCLAW_BIN:-}"
        if [[ -z "$claw" ]]; then
            claw="$(resolve_installed_openclaw_bin || true)"
        fi
        local mode=unknown
        if [[ -n "$claw" ]]; then
            read -r mode _ < <(gateway_service_refresh_plan "$claw") || mode=unknown
        fi
        if [[ "$mode" == policy-unknown ]]; then
            report_unknown_gateway_startup_setting
            return 1
        elif [[ "$mode" == disabled ]]; then
            verify_mode=disabled
        elif [[ "$gateway_before_install" == running && "$mode" != diagnostic-only ]]; then
            verify_mode=resume
        fi
        if [[ "$mode" == load ]]; then
            resume_macos_gateway "$claw" unloaded || return 1
        elif [[ "$mode" == resume ]]; then
            resume_macos_gateway "$claw" loaded || return 1
        elif [[ "$mode" == restart ]]; then
            local user_claw
            user_claw="$(openclaw_command_for_user "$claw")"
            ui_info "Gateway daemon detected; restarting"
            if OPENCLAW_UPDATE_IN_PROGRESS=1 "$claw" daemon restart < /dev/null >/dev/null 2>&1; then
                ui_success "Gateway restarted"
            else
                ui_warn "Gateway restart failed; try: ${user_claw} daemon restart"
            fi
        fi
    fi

    if [[ "$defer_success" == "true" ]] && ! verify_installation "$config_present" "$verify_mode"; then
        if [[ "$config_present" != "true" && "$NO_ONBOARD" != "1" ]] && ! is_promptable; then
            local user_claw
            user_claw="$(openclaw_command_for_user "${OPENCLAW_BIN:-}")"
            ui_info "No TTY; run ${user_claw} onboard to finish setup"
        fi
        return 1
    fi


    finish_install "$is_upgrade" "$config_present" "$final_git_dir" "$should_open_dashboard"
}

finish_install() {
    local is_upgrade="$1" config_present="$2" final_git_dir="$3" should_open_dashboard="$4"
    local shell_bin="" shell_bin_label=""
    if [[ "$INSTALL_METHOD" == "npm" ]]; then
        shell_bin="$(npm_global_bin_dir || true)"
        shell_bin_label="npm global bin dir"
    elif [[ -x "$HOME/.local/bin/openclaw" ]]; then
        shell_bin="$HOME/.local/bin"
        shell_bin_label="user-local bin dir (~/.local/bin)"
    fi
    local shell_setup_needed=false
    if [[ -n "$shell_bin" ]] && ! path_has_dir "$ORIGINAL_PATH" "$shell_bin"; then
        shell_setup_needed=true
    fi

    local installed_version="" staged_version=""
    installed_version="$(resolve_openclaw_version)"
    if [[ "${verify_mode:-}" == stopped && -n "$NPM_GATEWAY_RELEASE" ]]; then
        staged_version="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).version)' "$NPM_GATEWAY_RELEASE")"
        installed_version="$staged_version"
    fi
    if [[ -n "$shell_bin" && -z "$staged_version" && -n "$(openclaw_ahead_of_dir "$shell_bin")" ]]; then
        shell_setup_needed=true
    fi
    echo ""
    if [[ "$shell_setup_needed" == "true" ]]; then
        ui_warn "Installed; one shell setup step remains${installed_version:+ (${installed_version})}"
    elif [[ -n "$staged_version" ]]; then
        ui_success "OpenClaw ${staged_version} is prepared for the next Gateway start."
    elif [[ -n "$installed_version" ]]; then
        ui_celebrate "🦞 OpenClaw installed successfully (${installed_version})!"
    else
        ui_celebrate "🦞 OpenClaw installed successfully!"
    fi
    if [[ "$shell_setup_needed" == "true" ]]; then
        echo "  A piped installer cannot change its parent shell environment."
        warn_shell_path_missing_dir "$shell_bin" "$shell_bin_label"
    elif [[ -n "$staged_version" ]]; then
        ui_info "The Gateway is still stopped."
        warn_shell_path_missing_dir "$shell_bin" "$shell_bin_label"
    elif [[ "$is_upgrade" == "true" ]]; then
        ui_info "Upgrade complete"
    else
        local completion_messages=(
            "Ahh nice, I like it here. Got any snacks? "
            "Home sweet home. Don't worry, I won't rearrange the furniture."
            "I'm in. Let's cause some responsible chaos."
            "Installation complete. Your productivity is about to get weird."
            "Settled in. Time to automate your life whether you're ready or not."
            "Cozy. I've already read your calendar. We need to talk."
            "Finally unpacked. Now point me at your problems."
            "cracks claws Alright, what are we building?"
            "The lobster has landed. Your terminal will never be the same."
            "All done! I promise to only judge your code a little bit."
        )
        local completion_message
        completion_message="${completion_messages[RANDOM % ${#completion_messages[@]}]}"
        echo -e "${MUTED}${completion_message}${NC}"
        echo ""
    fi

    if [[ "$INSTALL_METHOD" == "git" && -n "$final_git_dir" ]]; then
        local user_claw
        user_claw="$(openclaw_command_for_user "${OPENCLAW_BIN:-}")"
        ui_section "Source install details"
        ui_kv "Checkout" "$final_git_dir"
        ui_kv "Wrapper" "$HOME/.local/bin/openclaw"
        ui_kv "Update command" "${user_claw} update"
        ui_kv "Switch to npm" "curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash -s -- --install-method npm"
    fi

    if [[ "$config_present" != "true" ]]; then
        if [[ "$NO_ONBOARD" == "1" ]]; then
            local user_claw
            user_claw="$(openclaw_command_for_user "${OPENCLAW_BIN:-}")"
            ui_info "Skipping onboard (requested); run ${user_claw} onboard later"
        else
            ui_info "Starting setup"
            echo ""
            if is_promptable; then
                local claw="${OPENCLAW_BIN:-}"
                if [[ -z "$claw" ]]; then
                    claw="$(resolve_installed_openclaw_bin || true)"
                fi
                if [[ -z "$claw" ]]; then
                    ui_info "Skipping onboarding (openclaw not on PATH yet)"
                    warn_openclaw_not_found
                    return 0
                fi
                exec <"$(controlling_tty_path)"
                exec "$claw" onboard
            fi
            local user_claw
            user_claw="$(openclaw_command_for_user "${OPENCLAW_BIN:-}")"
            ui_info "No TTY; run ${user_claw} onboard to finish setup"
        fi
    fi

    if [[ "$should_open_dashboard" == "true" ]]; then
        maybe_open_dashboard
    fi

    show_footer_links
}

if [[ "${OPENCLAW_INSTALL_SH_NO_RUN:-0}" != "1" ]]; then
    parse_args "$@"
    configure_verbose
    main
fi
