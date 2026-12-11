import {
  MERMAID_RENDERER_ASSET,
  controlUiLocaleAssetIdentity,
} from "../../scripts/lib/control-ui-optional-assets.ts";

// Preserve the measured boot, CSS, worker, and isolated-renderer/locale budgets.
// Small ordinary deferred assets use their identity response to bound the
// installed package entry count without changing their contents.
const CONTROL_UI_DEFERRED_PRECOMPRESSION_BYTES = 128 * 1024;

export function shouldPrecompressControlUiAsset(file: string, bytes: number, boot: boolean) {
  return (
    boot ||
    file === "sw.js" ||
    file.toLowerCase().endsWith(".css") ||
    controlUiLocaleAssetIdentity(file) !== null ||
    MERMAID_RENDERER_ASSET.test(file) ||
    bytes >= CONTROL_UI_DEFERRED_PRECOMPRESSION_BYTES
  );
}
