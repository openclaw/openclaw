#!/usr/bin/env bash

if [[ ${OSTYPE:-} == darwin* && $BASH != /bin/bash ]] && ((BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 3))); then
  exec /bin/bash "$0" "$@"
fi

set -euo pipefail

sdk_install_log="$(mktemp)"
trap 'rm -f "$sdk_install_log"' EXIT
for sdk_install_attempt in 1 2 3; do
  if sdkmanager --sdk_root="${ANDROID_SDK_ROOT}" --install "$@" 2>&1 | tee "$sdk_install_log"; then
    break
  else
    sdk_install_status=("${PIPESTATUS[@]}")
  fi
  if ((sdk_install_status[1] != 0)); then
    exit "${sdk_install_status[1]}"
  fi
  if ((sdk_install_status[0] != 1 || sdk_install_attempt == 3)) ||
    ! grep -Fq 'Error reading Zip content from a SeekableByteChannel' "$sdk_install_log"; then
    exit "${sdk_install_status[0]}"
  fi
  # Let sdkmanager revalidate the failed download without removing installed packages.
  echo "::warning::Android SDK archive read failed; retrying install ($sdk_install_attempt/3)."
  sleep "$((sdk_install_attempt * 5))"
done
