import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { preserveLlamaCppEmbeddingModel } from "./src/embedding-config.js";

/** Doctor pins the index's model. Managed setup verifies a replacement server before selecting it. */
export function normalizeCompatibilityConfig({ cfg }: { cfg: OpenClawConfig }): {
  config: OpenClawConfig;
  changes: string[];
} {
  const config = preserveLlamaCppEmbeddingModel(cfg);
  return {
    config,
    changes:
      config === cfg
        ? []
        : [
            "Preserved existing local embedding spaces by explicitly selecting EmbeddingGemma 300M for implicit models. To opt in, select EmbeddingGemma 2 with a compatible runtime and rebuild affected indexes.",
          ],
  };
}
