#!/usr/bin/env bash
set -euo pipefail

assert_prebuilt_environment() {
  local tool
  for tool in python python2 python3 cc c++ gcc g++ clang clang++ make; do
    if command -v "$tool" >/dev/null; then
      echo "ERROR: found $tool in the prebuilt install fixture: $(command -v "$tool")" >&2
      return 1
    fi
  done
  # Debian's versioned interpreter can be installed without the python3 command.
  for tool in /usr/{local/,}bin/{python[23].[0-9]*,gcc-[0-9]*,g++-[0-9]*,clang-[0-9]*}; do
    if [[ -f "$tool" && -x "$tool" ]]; then
      echo "ERROR: found $tool in the prebuilt install fixture" >&2
      return 1
    fi
  done
  echo "==> $1: no Python interpreter or C/C++ build toolchain"
}

assert_prebuilt_environment Before
trap 'status=$?; assert_prebuilt_environment After || exit 1; exit "$status"' EXIT
[[ "$(node --version)" == v24.24.0 ]]
prefix="$(mktemp -d)"
export NPM_CONFIG_PREFIX="$prefix"
export PATH="$prefix/bin:$PATH"
echo "==> Published prebuilt smoke: Node $(node --version), $(node -p process.arch), ${OPENCLAW_INSTALL_SMOKE_MODE:-install}"

# The updater checks that the smoke runner owns PID 1 before changing the install.
# Source the shared scenario so its process and service checks see that same owner.
# shellcheck source=../install-sh-smoke/run.sh
source /usr/local/install-sh-smoke/run.sh

package_root="$(npm root --global)/openclaw"
[[ "$package_root" == "$prefix/lib/node_modules/openclaw" ]]
command -v openclaw
if [[ "$SMOKE_MODE" == install ]]; then
  node --input-type=module - "$package_root" <<'NODE'
import { createRequire } from "node:module";
import path from "node:path";
const require = createRequire(path.join(process.argv[2], "package.json"));
const prebuild = `@esbuild/linux-${process.arch}/package.json`;
const requireFromEsbuild = createRequire(require.resolve("esbuild/package.json"));
console.log("Fresh install optional prebuild:", requireFromEsbuild.resolve(prebuild));
NODE
fi
OPENCLAW_FS_SAFE_NATIVE_CONTRACT=required node /usr/local/install-sh-prebuilt/verify-fs-safe-native.mjs \
  --package-root "$package_root" --mode require
echo "==> $SMOKE_MODE loaded the installed fs-safe native platform binding"
