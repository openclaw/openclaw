#!/bin/bash

if [[ ${OSTYPE:-} == darwin* && $BASH != /bin/bash ]] && ((BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 3))); then
  exec /bin/bash "$0" "$@"
fi
set -euo pipefail

stage_timeout_seconds() {
  if [[ -z "${OPENCLAW_TIMEOUTS:-}" ]]; then printf '%s\n' "$2"; return; fi
  node -e 'let value; try { value = JSON.parse(process.env.OPENCLAW_TIMEOUTS)[process.argv[1]]; } catch {}
    console.log(Number.isSafeInteger(value) && value > 0 && value <= 2147000000 ? Math.ceil(value / 1000) : process.argv[2])' "$1" "$2"
}

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
PIN="$ROOT_DIR/scripts/lib/openclaw-bun.json"
DESTINATION="${1:-}"
PLATFORM="${2:-}"
[[ "$#" -ge 3 && -n "$DESTINATION" ]] || { echo "Usage: $0 <runtime> <darwin|linux> <arm64|x64> [...]" >&2; exit 2; }
shift 2
case "$PLATFORM" in darwin|linux) ;; *) echo "ERROR: Unsupported Bun platform: $PLATFORM" >&2; exit 2 ;; esac
[[ "$PLATFORM" == darwin || "$#" -eq 1 ]] || { echo "ERROR: Linux Bun staging needs one architecture" >&2; exit 2; }
for arch in "$@"; do
  case "$arch" in arm64|x64) ;; *) echo "ERROR: Unsupported Bun architecture: $arch" >&2; exit 2 ;; esac
done
WORK="$(mktemp -d "${TMPDIR:-/tmp}/openclaw-bun.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
TAG="$(node -p 'require(process.argv[1]).tag' "$PIN")"
CACHE_DIR="${OPENCLAW_BUN_CACHE_ROOT:-$ROOT_DIR/.cache/openclaw-bun}/$TAG"
mkdir -p "$CACHE_DIR"
download() {
  local TIMEFORMAT="bun-stage phase=download seconds=%3R"

  if [[ ! -f "$WORK/release.json" ]] &&
     { time curl --fail --location --proto '=https' --proto-redir '=https' --no-progress-meter --show-error \
       --connect-timeout "$(stage_timeout_seconds build.bun-connect 15)" --max-time "$(stage_timeout_seconds build.bun-download 300)" \
       --output "$WORK/$1" "https://github.com/openclaw/bun/releases/download/$TAG/$1"; }; then
    return
  fi
  if [[ ! -f "$WORK/release.json" ]]; then
    echo "WARN: Bun release download failed; trying the GitHub asset API" >&2
    time curl --fail --location --proto '=https' --proto-redir '=https' --no-progress-meter --show-error \
      --connect-timeout "$(stage_timeout_seconds build.bun-connect 15)" --max-time "$(stage_timeout_seconds build.bun-release-metadata 30)" --retry 2 --retry-max-time "$(stage_timeout_seconds build.bun-release-metadata-retry 60)" \
      --output "$WORK/release.json" "https://api.github.com/repos/openclaw/bun/releases/tags/$TAG"
  fi
  local asset_id
  asset_id="$(node - "$WORK/release.json" "$TAG" "$1" <<'JS'
const assert = require('node:assert/strict');
const release = require(process.argv[2]);
assert.equal(release.tag_name, process.argv[3], 'Bun release tag mismatch');
const assets = release.assets.filter(asset => asset.name === process.argv[4]);
assert.equal(assets.length, 1, 'Missing or duplicate Bun release asset');
assert(Number.isSafeInteger(assets[0].id) && assets[0].id > 0, 'Invalid Bun release asset ID');
console.log(assets[0].id);
JS
)"
  time curl --fail --location --proto '=https' --proto-redir '=https' --no-progress-meter --show-error \
    --connect-timeout "$(stage_timeout_seconds build.bun-connect 15)" --max-time "$(stage_timeout_seconds build.bun-download 300)" --retry 7 --retry-max-time "$(stage_timeout_seconds build.bun-download-retry 300)" \
    --header 'Accept: application/octet-stream' \
    --output "$WORK/$1" "https://api.github.com/repos/openclaw/bun/releases/assets/$asset_id"
}

validate_release_metadata() {
  local metadata_dir="$1"
  shift
  node - "$PIN" "$metadata_dir" "$PLATFORM" "$@" <<'JS'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const [pinPath, work, platform, ...arches] = process.argv.slice(2);
const pin = JSON.parse(fs.readFileSync(pinPath, 'utf8'));
const sums = fs.readFileSync(`${work}/SHA256SUMS`, 'utf8').trim().split('\n');
function checksum(name) {
  const matches = sums.map(line => line.trim().split(/\s+/)).filter(parts => parts[1] === name);
  assert.equal(matches.length, 1, `Missing or duplicate release checksum: ${name}`);
  return matches[0][0];
}
const bytes = fs.readFileSync(`${work}/manifest.json`);
assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), checksum('manifest.json'), 'Bun manifest sha256 mismatch');
const manifest = JSON.parse(bytes);
assert.equal(manifest.repository, 'openclaw/bun', 'Bun release repository mismatch');
assert.equal(manifest.tag, pin.tag, 'Bun release tag mismatch');
assert.equal(manifest.bun.commit, pin.commit, 'Bun release commit mismatch');
assert.equal(manifest.bun.revision, pin.revision, 'Bun release revision mismatch');
for (const arch of arches) {
  const target = `${platform}-${arch}`;
  const artifact = pin.artifacts[target];
  assert(artifact, `Missing pinned Bun target: ${target}`);
  const matches = manifest.assets.filter(asset => asset.target === target);
  assert.equal(matches.length, 1, `Missing or duplicate Bun release target: ${target}`);
  const published = matches[0];
  assert.deepEqual({asset: published.name, sha256: published.sha256, executable: published.executable.path, executableSha256: published.executable.sha256}, artifact, 'Bun release artifact differs from pin');
  assert.equal(checksum(artifact.asset), artifact.sha256, 'Bun release archive sha256 mismatch');
}
JS
}


TIMEFORMAT="bun-stage phase=metadata seconds=%3R"
time {
  if [[ -f "$CACHE_DIR/SHA256SUMS" && ! -L "$CACHE_DIR/SHA256SUMS" &&
        -f "$CACHE_DIR/manifest.json" && ! -L "$CACHE_DIR/manifest.json" ]] &&
     validate_release_metadata "$CACHE_DIR" "$@" >/dev/null 2>&1; then
    :
  else
    download SHA256SUMS
    download manifest.json
    validate_release_metadata "$WORK" "$@"
    for metadata in SHA256SUMS manifest.json; do
      cached_metadata="$(mktemp "$CACHE_DIR/.$metadata.XXXXXX")"
      cp "$WORK/$metadata" "$cached_metadata"
      mv -f "$cached_metadata" "$CACHE_DIR/$metadata"
    done
  fi
}
INPUTS=()
for arch in "$@"; do
  read -r COMMIT REVISION ASSET ARCHIVE_SHA EXECUTABLE EXECUTABLE_SHA < <(node - "$PIN" "$PLATFORM-$arch" <<'JS'
const pin = require(process.argv[2]);
const artifact = pin.artifacts[process.argv[3]];
console.log(pin.commit, pin.revision, artifact.asset, artifact.sha256, artifact.executable, artifact.executableSha256);
JS
)
  mkdir -p "$WORK/$arch"
  TIMEFORMAT="bun-stage phase=archive seconds=%3R"
  time {
    actual=""
    if [[ -f "$CACHE_DIR/$ASSET" && ! -L "$CACHE_DIR/$ASSET" ]]; then
      actual="$(shasum -a 256 "$CACHE_DIR/$ASSET" | awk '{print $1}')"
    fi
    if [[ "$actual" != "$ARCHIVE_SHA" ]]; then
      download "$ASSET"
      [[ "$(shasum -a 256 "$WORK/$ASSET" | awk '{print $1}')" == "$ARCHIVE_SHA" ]] || {
        echo "ERROR: Bun $ASSET sha256 mismatch" >&2; exit 1;
      }
      mv -f "$WORK/$ASSET" "$CACHE_DIR/$ASSET"
    fi
  }

  TIMEFORMAT="bun-stage phase=extract seconds=%3R"
  time {
    unzip -p "$CACHE_DIR/$ASSET" "$EXECUTABLE" > "$WORK/$arch/bun"
  }
  TIMEFORMAT="bun-stage phase=executable seconds=%3R"
  time {
    [[ "$(shasum -a 256 "$WORK/$arch/bun" | awk '{print $1}')" == "$EXECUTABLE_SHA" ]] || {
      echo "ERROR: Bun executable checksum mismatch" >&2; exit 1;
    }
    chmod 0755 "$WORK/$arch/bun"
    EXECUTOR=()
    if [[ "$PLATFORM" == darwin ]]; then
      native_arch="${arch/x64/x86_64}"
      [[ "$(/usr/bin/lipo -archs "$WORK/$arch/bun")" == "$native_arch" ]] || {
        echo "ERROR: Bun executable architecture mismatch" >&2; exit 1;
      }
      EXECUTOR=(/usr/bin/arch -"$native_arch")
    else
      node - "$WORK/$arch/bun" "$arch" <<'JS'
const assert = require('node:assert/strict');
const bytes = require('node:fs').readFileSync(process.argv[2]);
assert(bytes.subarray(0, 6).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1])) && bytes.readUInt16LE(18) === (process.argv[3] === 'arm64' ? 183 : 62), 'Bun executable architecture mismatch');
JS
    fi
  }
  TIMEFORMAT="bun-stage phase=revision seconds=%3R"
  time {
    if [[ "$PLATFORM-$arch" == "$(node -p '`${process.platform}-${process.arch}`')" ]] ||
       { [[ "$PLATFORM" == darwin ]] && "${EXECUTOR[@]}" /usr/bin/true 2>/dev/null; }; then
      [[ "$("${EXECUTOR[@]}" "$WORK/$arch/bun" --revision)" == "$REVISION" &&
         "$("${EXECUTOR[@]}" "$WORK/$arch/bun" -p 'Bun.revision')" == "$COMMIT" ]] || {
        echo "ERROR: Bun fork revision mismatch" >&2; exit 1;
      }
    else
      echo "WARN: Bun $PLATFORM-$arch execution skipped; verify on a matching host (or Rosetta for Darwin x64)" >&2
    fi
  }
  INPUTS+=("$WORK/$arch/bun")
done
TIMEFORMAT="bun-stage phase=install seconds=%3R"
time {
  mkdir -p "$DESTINATION/bin"
  if [[ "${#INPUTS[@]}" -gt 1 ]]; then
    /usr/bin/lipo -create "${INPUTS[@]}" -output "$DESTINATION/bin/bun"
  else
    cp "${INPUTS[0]}" "$DESTINATION/bin/bun"
  fi
  chmod 0755 "$DESTINATION/bin/bun"
  cp "$PIN" "$DESTINATION/bun-manifest.json"
}
echo "Staged OpenClaw Bun $TAG [$PLATFORM ${*}]"
