#!/bin/bash
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
ZIP=${1:?"Usage: $0 OpenClaw-<ver>.zip"}
FEED_URL=${2:-"https://raw.githubusercontent.com/openclaw/openclaw/main/appcast.xml"}
PRIVATE_KEY_FILE=${SPARKLE_PRIVATE_KEY_FILE:-}

find_generate_appcast() {
  if [[ -n "${SPARKLE_GENERATE_APPCAST:-}" ]]; then
    if [[ ! -x "$SPARKLE_GENERATE_APPCAST" ]]; then
      echo "SPARKLE_GENERATE_APPCAST is not executable: $SPARKLE_GENERATE_APPCAST" >&2
      return 1
    fi
    printf '%s\n' "$SPARKLE_GENERATE_APPCAST"
    return 0
  fi

  local host_arch bundled_root bundled_tool
  host_arch="$(uname -m)"
  bundled_root="$ROOT/apps/macos/.build/$host_arch"
  if [[ -d "$bundled_root" ]]; then
    bundled_tool="$(find "$bundled_root" -type f -path "*/artifacts/sparkle/Sparkle/bin/generate_appcast" -print -quit)"
    if [[ -n "$bundled_tool" ]]; then
      printf '%s\n' "$bundled_tool"
      return 0
    fi
  fi

  if command -v generate_appcast >/dev/null 2>&1; then
    command -v generate_appcast
    return 0
  fi

  if [[ -d "$ROOT/apps/macos/.build" ]]; then
    find "$ROOT/apps/macos/.build" -type f -path "*/artifacts/sparkle/Sparkle/bin/generate_appcast" -print -quit
  fi
  return 0
}

if [[ -z "$PRIVATE_KEY_FILE" ]]; then
  echo "Set SPARKLE_PRIVATE_KEY_FILE to your ed25519 private key (Sparkle)." >&2
  exit 1
fi
if [[ ! -f "$ZIP" ]]; then
  echo "Zip not found: $ZIP" >&2
  exit 1
fi
RUNTIME_MANIFEST_PATH="OpenClaw.app/Contents/Resources/runtime/lib/node_modules/openclaw/package.json"
if ! RUNTIME_MANIFEST="$(unzip -p "$ZIP" "$RUNTIME_MANIFEST_PATH")" || [[ -z "$RUNTIME_MANIFEST" ]]; then
  echo "Could not read $RUNTIME_MANIFEST_PATH from $ZIP." >&2
  exit 1
fi

ZIP_DIR=$(cd "$(dirname "$ZIP")" && pwd)
ZIP_NAME=$(basename "$ZIP")
ZIP_BASE="${ZIP_NAME%.zip}"
VERSION=${SPARKLE_RELEASE_VERSION:-}
if [[ -z "$VERSION" ]]; then

  if [[ "$ZIP_NAME" =~ ^OpenClaw-([0-9]+(\.[0-9]+){1,2}([-.][0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?)\.zip$ ]]; then
    VERSION="${BASH_REMATCH[1]}"
  else
    echo "Could not infer version from $ZIP_NAME; set SPARKLE_RELEASE_VERSION." >&2
    exit 1
  fi
fi


APPCAST_ARGS=(--embed-release-notes)
if [[ "$VERSION" == *-alpha.* || "$VERSION" == *.alpha.* ]]; then
  echo "Alpha releases do not ship via Sparkle: $VERSION" >&2
  exit 1
fi
if [[ "$VERSION" == *-beta.* || "$VERSION" == *.beta.* ]]; then
  APPCAST_ARGS+=(--channel beta)
elif [[ "$VERSION" =~ ^[0-9]{4}\.[1-9][0-9]*\.([0-9]+)$ && "${BASH_REMATCH[1]}" -ge 33 ]]; then
  APPCAST_ARGS+=(--channel extended-stable)
fi

TMP_DIR="$(mktemp -d)"
NOTES_HTML=""
cleanup() {
  rm -rf "$TMP_DIR"
  if [[ -n "$NOTES_HTML" && "${KEEP_SPARKLE_NOTES:-0}" != "1" ]]; then
    rm -f "$NOTES_HTML"
  fi
}
trap cleanup EXIT
cp -f "$ZIP" "$TMP_DIR/$ZIP_NAME"
if [[ -f "$ROOT/appcast.xml" ]]; then
  cp -f "$ROOT/appcast.xml" "$TMP_DIR/appcast.xml"
fi

NOTES_HTML="${ZIP_DIR}/${ZIP_BASE}.html"
if [[ -x "$ROOT/scripts/changelog-to-html.sh" ]]; then
  "$ROOT/scripts/changelog-to-html.sh" "$VERSION" >"$NOTES_HTML"
else
  echo "Missing scripts/changelog-to-html.sh; cannot generate HTML release notes." >&2
  exit 1
fi
cp -f "$NOTES_HTML" "$TMP_DIR/${ZIP_BASE}.html"

DOWNLOAD_URL_PREFIX=${SPARKLE_DOWNLOAD_URL_PREFIX:-"https://github.com/openclaw/openclaw/releases/download/v${VERSION}/"}

GENERATE_APPCAST="$(find_generate_appcast)"
if [[ -z "$GENERATE_APPCAST" ]]; then
  echo "generate_appcast not found. Install Sparkle tooling or build the mac app first so SwiftPM emits the Sparkle binaries." >&2
  exit 1
fi


"$GENERATE_APPCAST" \
  --ed-key-file "$PRIVATE_KEY_FILE" \
  -o "$TMP_DIR/appcast.xml" \
  --download-url-prefix "$DOWNLOAD_URL_PREFIX" \
  --link "$FEED_URL" \
  "${APPCAST_ARGS[@]}" \
  "$TMP_DIR"

APPCAST_PATH="$TMP_DIR/appcast.xml" APPCAST_VERSION="$VERSION" RUNTIME_MANIFEST="$RUNTIME_MANIFEST" node <<'NODE'
const { readFileSync, writeFileSync } = require("node:fs");

const appcastPath = process.env.APPCAST_PATH;
const version = process.env.APPCAST_VERSION;
const appcast = readFileSync(appcastPath, "utf8");
const schemaVersions = JSON.parse(process.env.RUNTIME_MANIFEST ?? "").openclaw?.schemaVersions;
for (const family of ["state", "agent"]) {
  if (!Number.isSafeInteger(schemaVersions?.[family]) || schemaVersions[family] < 0) {
    throw new Error(`Packaged runtime for ${version} does not declare openclaw.schemaVersions.${family}.`);
  }
}
const item = [...appcast.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gu)].find((match) =>
  match[1]?.includes(`<sparkle:shortVersionString>${version}</sparkle:shortVersionString>`),
);
if (!item) {
  throw new Error(`Generated appcast is missing release ${version}.`);
}
if (!/sparkle:edSignature="[^"]+"/u.test(item[1] ?? "")) {
  throw new Error(`Generated appcast release ${version} is missing sparkle:edSignature.`);
}
const shortVersion = /^([ \t]*)<sparkle:shortVersionString>[^<]*<\/sparkle:shortVersionString>$/mu.exec(item[1]);
const indent = shortVersion?.[1] ?? "";
const body = item[1].replace(/^[ \t]*<openclaw:(?:state|agent)SchemaVersion>[^<]*<\/openclaw:(?:state|agent)SchemaVersion>\r?\n?/gmu, "");
const schemaElements =
  `\n${indent}<openclaw:stateSchemaVersion>${schemaVersions.state}</openclaw:stateSchemaVersion>` +
  `\n${indent}<openclaw:agentSchemaVersion>${schemaVersions.agent}</openclaw:agentSchemaVersion>`;
const anchor = `<sparkle:shortVersionString>${version}</sparkle:shortVersionString>`;
const stamped = item[0].replace(item[1], () => body.replace(anchor, () => `${anchor}${schemaElements}`));
let output = appcast.replace(item[0], () => stamped);
if (!/<rss\b[^>]*\sxmlns:openclaw=/u.test(output)) {
  output = output.replace(/<rss\b/u, '<rss xmlns:openclaw="https://docs.openclaw.ai/xml-namespaces/appcast"');
}
writeFileSync(appcastPath, output);
NODE

cp -f "$TMP_DIR/appcast.xml" "$ROOT/appcast.xml"

echo "Appcast generated (appcast.xml). Upload alongside $ZIP at $FEED_URL"
