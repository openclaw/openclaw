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

The scanner defaults to this skill's checkout; `--root <checkout>` selects
another. It discovers `extensions/*/openclaw.plugin.json`, never executes
plugin code, and records the commit, input fingerprint, Inspector version,
every plugin, and incomplete analyses. A failed or timed-out scan remains a
gap. Plugins without declared entrypoints also remain coverage gaps, because
Inspector may miss implicit entrypoints. An interrupted corpus scan cannot be
used as a finished inventory. Reuse the report for multiple queries while its
source remains unchanged. A changed commit, plugin roster, or uncommitted source
invalidates it; rescan instead of editing the receipt.
