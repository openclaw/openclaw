#!/usr/bin/env bash
set -euo pipefail

stage_timeout_seconds() {
  if [[ -z "${OPENCLAW_TIMEOUTS:-}" ]]; then printf '%s\n' "$2"; return; fi
  node -e 'let value; try { value = JSON.parse(process.env.OPENCLAW_TIMEOUTS)[process.argv[1]]; } catch {}
    console.log(Number.isSafeInteger(value) && value > 0 && value <= 2147000000 ? Math.ceil(value / 1000) : process.argv[2])' "$1" "$2"
}

usage() {
  echo "usage: $0 architecture | runtime-path | prepare | verify {pre-build|post-build}" >&2
  exit 2
}

fail() {
  echo "Tauri AppImage tool verification failed: $*" >&2
  exit 1
}

host_architecture() {
  local host os machine
  os=$(uname -s)
  machine=$(uname -m)
  host="$os/$machine"
  case "$host" in
    Linux/x86_64 | Linux/amd64) printf 'x86_64\n' ;;
    Linux/aarch64 | Linux/arm64) printf 'aarch64\n' ;;
    *) fail "unsupported host $host; expected Linux x86_64 or aarch64" ;;
  esac
}

require_cache_root() {
  cache_root=${XDG_CACHE_HOME:-}
  [[ -n "$cache_root" ]] || fail "XDG_CACHE_HOME must name a clean job-local cache"
  [[ "$cache_root" == /* ]] || fail "XDG_CACHE_HOME must be an absolute path"
}

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
arch=
cache_root=
tools_dir=
runtime_name=
manifest=
staging_dir=

initialize_paths() {
  arch=$(host_architecture)
  require_cache_root
  tools_dir="$cache_root/tauri"
  runtime_name=".appimage-runtime-$arch"
  manifest="$script_dir/tauri-appimage-tools-$arch.tsv"
  [[ -f "$manifest" && ! -L "$manifest" ]] ||
    fail "manifest must be a regular file: $manifest"
}

cleanup_staging() {
  [[ -z "$staging_dir" ]] || rm -rf -- "$staging_dir"
}

validate_manifest_entry() {
  local filename=$1
  local url=$2
  local pre_build_sha256=$3
  local post_build_sha256=$4
  local mode=$5
  local extra=${6:-}

  [[ -n "$filename" && -n "$url" && -n "$pre_build_sha256" &&
    -n "$post_build_sha256" && -n "$mode" && -z "$extra" ]] ||
    fail "manifest entries must contain exactly five nonempty tab-separated fields"
  [[ "$filename" != */* && "$filename" != "." && "$filename" != ".." ]] ||
    fail "invalid manifest filename: $filename"
  [[ "$url" == https://* ]] || fail "tool URL must use HTTPS: $url"
  [[ "$pre_build_sha256" =~ ^[0-9a-f]{64}$ ]] ||
    fail "invalid pre-build digest for $filename"
  [[ "$post_build_sha256" =~ ^[0-9a-f]{64}$ ]] ||
    fail "invalid post-build digest for $filename"
  [[ "$mode" == "0555" || "$mode" == "0755" ]] ||
    fail "invalid executable mode for $filename: $mode"
}

runtime_offset() {
  local plugin=$1
  local offset plugin_size

  offset=$("$plugin" --appimage-offset)
  [[ "$offset" =~ ^[1-9][0-9]*$ ]] || fail "invalid AppImage runtime offset"
  plugin_size=$(stat -c '%s' -- "$plugin")
  ((offset < plugin_size)) || fail "AppImage runtime offset exceeds plugin size"
  printf '%s\n' "$offset"
}

# Reads COUNT bytes of a little-endian unsigned integer at BYTE from a hex dump
# produced by `od -An -v -tx1` with every separator removed.
le_hex_uint() {
  local hex=$1 byte=$2 count=$3 value=0 index slice

  [[ $(((byte + count) * 2)) -le ${#hex} ]] ||
    fail "ELF field extends past the dumped bytes"
  for ((index = count - 1; index >= 0; index--)); do
    slice=${hex:$(((byte + index) * 2)):2}
    value=$((value * 256 + 16#$slice))
  done
  printf '%s\n' "$value"
}

# Prints "OFFSET SIZE" for the ELF64 .upd_info section payload inside the first
# SIZE_LIMIT bytes of FILE. AppImage runtimes are ELF64 LSB images, so anything
# else means the pinned packaging dependency changed shape.
update_information_range() {
  local file=$1
  local size_limit=$2
  local ident header table names
  local shoff shentsize shnum shstrndx strtab_offset strtab_size
  local index base name_offset offset size name_len
  local file_size
  # ".upd_info" plus its terminating NUL, as lowercase hex.
  local name_hex

  name_hex=$(printf '.upd_info\0' | od -An -v -tx1 | tr -d ' \n')
  name_len=$(( ${#name_hex} / 2 ))
  file_size=$(stat -c '%s' -- "$file")
  [[ "$file_size" -ge "$size_limit" ]] ||
    fail "ELF image is shorter than the AppImage runtime: $file"
  ident=$(od -An -v -tx1 -N 6 -- "$file" | tr -d ' \n')
  [[ "$ident" == "7f454c460201" ]] ||
    fail "AppImage runtime must be an ELF64 LSB image: $file"
  header=$(od -An -v -tx1 -N 64 -- "$file" | tr -d ' \n')
  [[ ${#header} -eq 128 ]] || fail "truncated ELF header in AppImage runtime: $file"
  shoff=$(le_hex_uint "$header" 40 8)
  shentsize=$(le_hex_uint "$header" 58 2)
  shnum=$(le_hex_uint "$header" 60 2)
  shstrndx=$(le_hex_uint "$header" 62 2)
  [[ "$shentsize" -eq 64 ]] || fail "unsupported ELF section header size: $shentsize"
  [[ "$shnum" -ge 1 && "$shstrndx" -lt "$shnum" ]] ||
    fail "invalid ELF section header table in AppImage runtime"
  [[ "$shoff" -gt 0 && $((shoff + shnum * shentsize)) -le "$size_limit" ]] ||
    fail "ELF section headers extend past the AppImage runtime"
  table=$(od -An -v -tx1 -j "$shoff" -N "$((shnum * shentsize))" -- "$file" |
    tr -d ' \n')
  [[ ${#table} -eq $((shnum * shentsize * 2)) ]] ||
    fail "truncated ELF section header table in AppImage runtime"
  base=$((shstrndx * shentsize))
  strtab_offset=$(le_hex_uint "$table" "$((base + 24))" 8)
  strtab_size=$(le_hex_uint "$table" "$((base + 32))" 8)
  [[ "$strtab_size" -gt 0 && $((strtab_offset + strtab_size)) -le "$size_limit" ]] ||
    fail "ELF section name table extends past the AppImage runtime"
  names=$(od -An -v -tx1 -j "$strtab_offset" -N "$strtab_size" -- "$file" |
    tr -d ' \n')
  for ((index = 0; index < shnum; index++)); do
    base=$((index * shentsize))
    name_offset=$(le_hex_uint "$table" "$base" 4)
    [[ $((name_offset + name_len)) -le "$strtab_size" ]] || continue
    [[ "${names:$((2 * name_offset)):$((2 * name_len))}" == "$name_hex" ]] ||
      continue
    offset=$(le_hex_uint "$table" "$((base + 24))" 8)
    size=$(le_hex_uint "$table" "$((base + 32))" 8)
    [[ "$size" -gt 0 && "$offset" -gt 0 &&
      $((offset + size)) -le "$size_limit" ]] ||
      fail ".upd_info extends past the AppImage runtime"
    printf '%s %s\n' "$offset" "$size"
    return 0
  done
  fail "AppImage runtime has no .upd_info section: $file"
}

# appimagetool embeds the runtime prefix verbatim and rewrites .upd_info only
# when it is handed update information, which OpenClaw never does: the value
# baked into the pinned packaging dependency would otherwise be published as
# OpenClaw's own. appimaged rejects that inherited, non-zsync value and warns on
# every launch, so clear it here and let the signed in-app updater own updates.
clear_update_information() {
  local file=$1
  local size_limit=$2
  local range offset size

  range=$(update_information_range "$file" "$size_limit")
  offset=${range% *}
  size=${range#* }
  dd if=/dev/zero of="$file" bs=1 seek="$offset" count="$size" \
    conv=notrunc status=none
}

verify_update_information_cleared() {
  local file=$1
  local offset=$2
  local size=$3
  local payload

  payload=$(od -An -v -tx1 -j "$offset" -N "$size" -- "$file" | tr -d ' \n')
  [[ ${#payload} -eq $((size * 2)) && -z "${payload//0/}" ]] ||
    fail "AppImage runtime still advertises inherited update information"
}

derive_runtime() {
  local directory=$1
  local plugin="$directory/linuxdeploy-plugin-appimage.AppImage"
  local runtime="$directory/$runtime_name"
  local offset

  offset=$(runtime_offset "$plugin")
  # Reuse the digest-pinned plugin's runtime prefix so appimagetool cannot
  # download mutable runtime bytes for either packaging pass.
  head -c "$offset" -- "$plugin" > "$runtime"
  clear_update_information "$runtime" "$offset"
  chmod 0444 -- "$runtime"
}

verify_runtime() {
  local directory=$1
  local plugin="$directory/linuxdeploy-plugin-appimage.AppImage"
  local runtime="$directory/$runtime_name"
  local offset runtime_size runtime_mode range upd_offset upd_size tail_bytes

  [[ -f "$runtime" && ! -L "$runtime" ]] ||
    fail "AppImage runtime must be a regular file: $runtime"
  runtime_mode=$(stat -c '%a' -- "$runtime")
  [[ "$runtime_mode" == "444" ]] ||
    fail "unexpected mode for AppImage runtime: expected 444, got $runtime_mode"
  offset=$(runtime_offset "$plugin")
  runtime_size=$(stat -c '%s' -- "$runtime")
  [[ "$runtime_size" == "$offset" ]] || fail "AppImage runtime size mismatch"
  range=$(update_information_range "$runtime" "$runtime_size")
  upd_offset=${range% *}
  upd_size=${range#* }
  # Every byte outside .upd_info must still match the digest-pinned plugin, and
  # the section itself must stay cleared for both packaging passes.
  cmp --silent --bytes="$upd_offset" -- "$plugin" "$runtime" ||
    fail "AppImage runtime does not match the verified plugin"
  tail_bytes=$((runtime_size - upd_offset - upd_size))
  if [[ "$tail_bytes" -gt 0 ]]; then
    cmp --silent --ignore-initial="$((upd_offset + upd_size))" \
      --bytes="$tail_bytes" -- "$plugin" "$runtime" ||
      fail "AppImage runtime does not match the verified plugin"
  fi
  verify_update_information_cleared "$runtime" "$upd_offset" "$upd_size"
}

verify_directory() {
  local directory=$1
  local phase=$2
  local filename url pre_build_sha256 post_build_sha256 mode extra expected_sha256 actual_sha256
  local expected_mode actual_mode
  local expected_count=0
  local -A seen=()
  local -a actual_entries=()

  [[ "$phase" == "pre-build" || "$phase" == "post-build" ]] || usage
  [[ -d "$directory" && ! -L "$directory" ]] ||
    fail "tool directory must be a regular directory: $directory"

  while IFS=$'\t' read -r filename url pre_build_sha256 post_build_sha256 mode extra; do
    validate_manifest_entry \
      "$filename" "$url" "$pre_build_sha256" "$post_build_sha256" "$mode" "$extra"
    [[ -z ${seen[$filename]+x} ]] || fail "duplicate manifest filename: $filename"
    seen[$filename]=1
    expected_count=$((expected_count + 1))

    local tool="$directory/$filename"
    [[ -f "$tool" && ! -L "$tool" ]] || fail "tool must be a regular file: $tool"
    [[ -x "$tool" ]] || fail "tool must be executable: $tool"
    expected_mode=${mode#0}
    actual_mode=$(stat -c '%a' -- "$tool")
    [[ "$actual_mode" == "$expected_mode" ]] ||
      fail "unexpected mode for $filename: expected $expected_mode, got $actual_mode"
    if [[ "$phase" == "pre-build" ]]; then
      expected_sha256=$pre_build_sha256
    else
      expected_sha256=$post_build_sha256
    fi
    actual_sha256=$(sha256sum -- "$tool")
    actual_sha256=${actual_sha256%% *}
    [[ "$actual_sha256" == "$expected_sha256" ]] ||
      fail "$phase digest mismatch for $filename"
  done < "$manifest"

  [[ "$expected_count" -gt 0 ]] || fail "manifest is empty"
  verify_runtime "$directory"
  expected_count=$((expected_count + 1))
  mapfile -d '' actual_entries < <(
    find "$directory" -mindepth 1 -maxdepth 1 -print0
  )
  [[ ${#actual_entries[@]} -eq "$expected_count" ]] ||
    fail "tool directory contains files outside the manifest"
}

prepare() {
  local filename url pre_build_sha256 post_build_sha256 mode extra output actual_sha256

  mkdir -p -- "$cache_root"
  [[ -d "$cache_root" && ! -L "$cache_root" ]] ||
    fail "XDG_CACHE_HOME must be a regular directory: $cache_root"
  [[ ! -e "$tools_dir" && ! -L "$tools_dir" ]] ||
    fail "refusing existing Tauri tool cache: $tools_dir"

  local -a timeouts=(--connect-timeout 10 --max-time 120)
  if [[ -n "${OPENCLAW_TIMEOUTS:-}" ]]; then
    timeouts[1]=$(stage_timeout_seconds build.linux.appimage-connect 10)
    timeouts[3]=$(stage_timeout_seconds build.linux.appimage-download 120)
  fi
  staging_dir=$(mktemp -d "$cache_root/.tauri-tools.XXXXXX")
  trap cleanup_staging EXIT
  while IFS=$'\t' read -r filename url pre_build_sha256 post_build_sha256 mode extra; do
    validate_manifest_entry \
      "$filename" "$url" "$pre_build_sha256" "$post_build_sha256" "$mode" "$extra"
    output="$staging_dir/$filename"
    # The AppImage plugin's continuous release URL is mutable; exact bytes are
    # trusted only because every download is digest-pinned before execution.
    curl --fail --location --silent --show-error --proto '=https' --tlsv1.2 \
      "${timeouts[@]}" --retry 3 --retry-all-errors \
      --output "$output" "$url"
    [[ -f "$output" && ! -L "$output" ]] || fail "download was not a regular file: $filename"
    actual_sha256=$(sha256sum -- "$output")
    actual_sha256=${actual_sha256%% *}
    [[ "$actual_sha256" == "$pre_build_sha256" ]] ||
      fail "download digest mismatch for $filename"
    chmod "$mode" -- "$output"
  done < "$manifest"

  derive_runtime "$staging_dir"
  verify_directory "$staging_dir" "pre-build"
  mv -Tn -- "$staging_dir" "$tools_dir"
  [[ ! -e "$staging_dir" && ! -L "$staging_dir" ]] ||
    fail "refusing existing Tauri tool cache: $tools_dir"
  staging_dir=
  trap - EXIT
}

case ${1:-} in
  architecture)
    [[ $# -eq 1 ]] || usage
    host_architecture
    ;;
  runtime-path)
    [[ $# -eq 1 ]] || usage
    arch=$(host_architecture)
    require_cache_root
    printf '%s/tauri/.appimage-runtime-%s\n' "$cache_root" "$arch"
    ;;
  prepare)
    [[ $# -eq 1 ]] || usage
    initialize_paths
    prepare
    ;;
  verify)
    [[ $# -eq 2 ]] || usage
    initialize_paths
    verify_directory "$tools_dir" "$2"
    ;;
  *)
    usage
    ;;
esac
