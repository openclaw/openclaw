#!/usr/bin/env bash


ubuntu_bwrap_policy() (
  set -euo pipefail
  cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns || return 1
  if [[ -e /proc/sys/kernel/unprivileged_userns_clone ]]; then
    cat /proc/sys/kernel/unprivileged_userns_clone || return 1
  fi
  dpkg-query -W -f='${binary:Package} ${db:Status-Abbrev} ${Version}\n' |
    awk '$1 == "bubblewrap" || $1 == "apparmor-profiles" || $1 == "apparmor-utils"' || return 1
  local profile=/etc/apparmor.d/bwrap-userns-restrict
  if [[ -e $profile || -L $profile ]]; then
    sha256sum "$profile" || return 1
  fi

  local profiles apparmor=/sys/kernel/security/apparmor
  if profiles=$(cat "$apparmor/profiles" 2>/dev/null); then
    printf '%s\n' "$profiles" | LC_ALL=C sort || return 1
  else
    printf '%s\n' 'loaded-profiles-unavailable'
  fi


  shopt -s nullglob
  local dir field value
  local LC_ALL=C
  while IFS= read -r -d '' dir; do
    [[ -e $dir/name ]] || continue
    for field in "$dir/name" "$dir/mode" "$dir"/sha[0-9]* "$dir"/raw_sha[0-9]*; do
      if ! { IFS= read -r value < "$field"; } 2>/dev/null; then value=unavailable; fi
      printf '%s %s\n' "${field#"$apparmor/policy/"}" "$value"
    done
  done < <(find -H "$apparmor/policy" -regex '.*/profiles/[^/]+' -print0 2>/dev/null | LC_ALL=C sort -z)
)

verify_unattended_bwrap_policy() (
  if [[ -r /etc/os-release ]]; then . /etc/os-release; fi
  if [[ ${ID:-} != ubuntu || ${VERSION_ID:-} != 24.04 || ! -e /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]]; then
    "$@"
    return
  fi
  local before after rc=0
  before="$(ubuntu_bwrap_policy)" || return 1
  "$@" || rc=$?
  after="$(ubuntu_bwrap_policy)" || return 1
  if [[ $after != "$before" ]]; then
    printf 'Unattended upgrade changed Ubuntu Bubblewrap host policy:\n' >&2
    diff -u <(printf '%s\n' "$before") <(printf '%s\n' "$after") >&2 || :
    return 1
  fi
  return "$rc"
)
