import { PROCESS_NODE_VERSION_CHECK } from "../../../node-version.mjs";

// Development/CI pin; https://nodejs.org/dist/v24.22.3/SHASUMS256.txt (2026-11-30).
const DEFAULT_NODE_VERSION = "24.22.3";
const DEFAULT_NODE_SHA256 = {
  x64: "061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2",
  arm64: "261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8",
};

// Runs before the package is transferred. Provisioning and SSH preflight must accept the same Node.
export const NODE_RUNTIME_CHECK_JS = String.raw`function checkRuntime() {
  const nodeSafe = ${PROCESS_NODE_VERSION_CHECK};
  if (!nodeSafe) return 1;
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(":memory:");
  try {
    const version = db.prepare("SELECT sqlite_version() AS version").get()?.version;
    const match = typeof version === "string" && /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
    const [major, minor, patch] = match ? match.slice(1).map(Number) : [];
    if ([major, minor, patch].every(Number.isSafeInteger) &&
        (major > 3 || (major === 3 && (minor >= 54 || (minor === 44 && patch >= 6))))) return 0;
    console.error("OPENCLAW_WORKER_SQLITE_UNSUPPORTED: " + (match ? match[0] : "unknown"));
    return 1;
  } finally { db.close(); }
}
try { process.exitCode = checkRuntime(); } catch { process.exitCode = 1; }`;

/** Shared installer body for bootstrap and repository releases; stdout is the bin path. */
export const NODE_TOOLCHAIN_INSTALL_SH = `set -eu
openclaw_install_node() (
  umask 077
  version="$1"; digest="$2"
  case "$(uname -m)" in x86_64) arch=x64;; aarch64|arm64) arch=arm64;; *) echo 'Cloud worker Node toolchain: unsupported Linux architecture; supply Node in the image or profile setup' >&2; exit 1;; esac
  case "$version" in *[!0-9.]*|'') echo 'Cloud worker Node toolchain: invalid release; fix the repository Node declaration' >&2; exit 1;; esac
  case "$digest" in *[!a-f0-9]*|'') exit 1;; esac
  [ "$(printf '%s' "$digest" | wc -c | tr -d ' ')" = 64 ] || exit 1
  root="$HOME/.openclaw-worker/toolchains/node"
  mkdir -p "$root"
  destination="$root/$version-linux-$arch-$digest"
  if [ -s "$destination/.files.sha256" ] && (cd "$destination" && sha256sum --status -c .files.sha256) && [ "$("$destination/bin/node" --version)" = "v$version" ]; then
    printf '%s\\n' "$destination/bin"
    exit 0
  fi
  for tool in curl tar sha256sum; do
    if ! command -v "$tool" >/dev/null 2>&1; then
      echo "Cloud worker Node toolchain requires $tool; add it to the image or optional profile setup and retry" >&2; exit 1
    fi
  done
  stage="$(mktemp -d "$root/.install-XXXXXX")"
  trap 'rm -rf "$stage"' EXIT HUP INT TERM
  archive="node-v$version-linux-$arch.tar.gz"
  if ! curl --proto '=https' --tlsv1.2 -fsSL --connect-timeout 30 --max-time 600 "https://nodejs.org/dist/v$version/$archive" -o "$stage/node.tgz"; then
    echo 'Cloud worker Node toolchain download failed; allow HTTPS access to nodejs.org and retry preparation' >&2; exit 1
  fi
  if ! printf '%s  %s\\n' "$digest" "$stage/node.tgz" | sha256sum --status -c -; then
    echo 'Cloud worker Node toolchain SHA-256 verification failed; check the download proxy and retry preparation' >&2; exit 1
  fi
  mkdir "$stage/release"
  tar -xzf "$stage/node.tgz" --strip-components=1 -C "$stage/release"
  if [ "$("$stage/release/bin/node" --version)" != "v$version" ]; then
    echo 'Cloud worker Node toolchain cannot execute; use a glibc Linux image compatible with official Node.js releases' >&2; exit 1
  fi
  (cd "$stage/release" && find . -type f ! -name .files.sha256 -exec sha256sum {} + > .files.sha256)
  rm -rf "$destination"
  mv "$stage/release" "$destination"
  printf '%s\\n' "$destination/bin"
)
`;

/** Linux bootstrap only. Other platforms retain their image-provided Node contract. */
function createNodeToolchainSetup(requirePackageManagers: boolean) {
  return `${NODE_TOOLCHAIN_INSTALL_SH}
if [ "$(uname -s)" = Linux ]; then
  if ! command -v node >/dev/null 2>&1 || ! node -e '${NODE_RUNTIME_CHECK_JS}'${requirePackageManagers ? " || ! command -v npm >/dev/null 2>&1 || ! command -v npx >/dev/null 2>&1 || ! command -v corepack >/dev/null 2>&1" : ""}; then
    case "$(uname -m)" in
      x86_64) node_digest=${DEFAULT_NODE_SHA256.x64};;
      aarch64|arm64) node_digest=${DEFAULT_NODE_SHA256.arm64};;
      *) echo 'Cloud worker Node toolchain: unsupported Linux architecture; supply Node in the image or profile setup' >&2; exit 1;;
    esac
    node_bin="$(openclaw_install_node ${DEFAULT_NODE_VERSION} "$node_digest")"
    PATH="$node_bin:$PATH"
    export PATH
  fi
fi
`;
}

// Repository preparation resolves Node versions through npm and creates Corepack shims.
export const DEFAULT_NODE_TOOLCHAIN_SETUP_SH = createNodeToolchainSetup(true);
export const BUNDLE_NODE_TOOLCHAIN_SETUP_SH = createNodeToolchainSetup(false);
