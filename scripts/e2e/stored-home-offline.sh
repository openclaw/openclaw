#!/usr/bin/env bash
# Linux packaged offline case. Its only persistent input is a private, release-created home.
set -euo pipefail
umask 077
runner=$(dirname "$0")/published-driver-update-docker.sh
mode=${1:-} release=${2:-} archive=${3:-}
if [[ $release != 2026.9.9 || $archive != /* ]] || ! {
  [[ $mode == generate && $# == 3 ]] || [[ $mode == replay && $# == 5 && $4 == /* && $5 == /* ]]
}; then
  echo "Usage: $0 generate 2026.9.9 ABS_ARCHIVE | replay 2026.9.9 ABS_ARCHIVE ABS_CANDIDATE ABS_EVIDENCE_DIR" >&2
  exit 2
fi
started=$(date +%s%3N)
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
mkdir "$scratch/logs"
if [[ $mode == generate ]]; then
  [[ ! -e $archive && ! -e $archive.sha256 ]] || { echo 'Refusing to replace a cached home' >&2; exit 1; }
  bash "$runner" '' "$scratch/logs" "$release" generate-offline-home
  mkdir -p -- "$(dirname "$archive")"
  install -m 600 "$scratch/logs/home.tgz" "$archive"
  (cd "$(dirname "$archive")" && sha256sum -- "$(basename "$archive")") > "$archive.sha256"
else
  candidate=$4 evidence=$5
  [[ -s $candidate && -s $archive && -f $archive.sha256 ]]
  # Do not follow paths supplied by a checksum file. Verify the requested bytes only.
  read -r expected _ < "$archive.sha256"
  actual=$(sha256sum < "$archive")
  [[ $expected == "${actual%% *}" ]] || { echo 'Stored home SHA-256 mismatch' >&2; exit 1; }
  # appuser inside the container has a different uid. The parent stays mode 0700.
  install -m 644 "$archive" "$scratch/home.tgz"
  mkdir -p -- "$evidence"
  if [[ -n ${OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR:-} ]]; then
    # Require the caller's independently pinned artifact identity, not manifest self-attestation.
    : "${OPENCLAW_DOCKER_E2E_SELECTED_SHA:?missing candidate source SHA}"
    : "${OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_CANDIDATE_VERSION:?missing candidate version}"
    : "${OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_MANIFEST_SHA256:?missing companion manifest digest}"
  fi
  rc=0
  bash "$runner" "$candidate" "$scratch/logs" "$release" replay-offline-home "$scratch/home.tgz" || rc=$?
  # Export observations only, never the home or raw product output.
  digest=$(sha256sum < "$candidate")
  node -e '
    const fs = require("node:fs");
    const [dir, start, code, homeSha256, candidateSha256] = process.argv.slice(1);
    const read = name => fs.existsSync(dir + "/" + name) ? JSON.parse(fs.readFileSync(dir + "/" + name)) : null;
    const phases = Object.fromEntries(fs.readdirSync(dir).filter(f => f.endsWith("-exit.json")).map(f => [f.slice(0, -10), read(f).durationMs]));
    const lastPhase = fs.existsSync(dir + "/phase.txt") ? fs.readFileSync(dir + "/phase.txt", "utf8").trim() : "prepare-container";
    const phase = ["prepare-container", "restore-driver", "install-driver", "home-provenance", "restore-home", "candidate-build", "driver-version", "update", "assertions"].includes(lastPhase) ? lastPhase : "harness";
    const result = read("differential.json") ?? {phase, reason: "incomplete-observation"};
    console.log(JSON.stringify({homeSha256, candidateSha256, provenance: read("home-provenance.stdout"), inputs: read("inputs.json"), result, exit: +code, phasesMs: phases, elapsedMs: Date.now() - start}, null, 2));
  ' "$scratch/logs" "$started" "$rc" "$expected" "${digest%% *}" > "$evidence/summary.json"
  exit "$rc"
fi
