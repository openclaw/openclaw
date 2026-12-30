# Bundled source inventory

Scan every bundled plugin in a clean OpenClaw checkout using Plugin Inspector's
static source analysis. Reuse an installed Inspector 0.4.3 or newer; otherwise
install it in a separate temporary directory, without lifecycle scripts:

```sh
inspector_dir=$(mktemp -d)
npm install --prefix "$inspector_dir" --ignore-scripts @openclaw/plugin-inspector@0.4.3
node {baseDir}/scripts/scan-bundled.mjs \
  --inspector "$inspector_dir/node_modules/@openclaw/plugin-inspector" \
  --out /tmp/openclaw-bundled-sdk-usage.json
```

Default root: the skill checkout. Override with `--root <checkout>`. The scanner reads `extensions/*/openclaw.plugin.json` without executing plugins. Check commit, fingerprint, Inspector version, roster and incomplete analyses. Count failures, timeouts and missing declared entrypoints as gaps. Never use an interrupted inventory. Reuse only until commit, roster or uncommitted source changes. Rescan rather than edit the receipt.
