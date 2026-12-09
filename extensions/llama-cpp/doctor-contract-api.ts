import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { LLAMA_CPP_PROVIDER_ID } from "./src/defaults.js";
import { preserveLlamaCppEmbeddingModel } from "./src/embedding-config.js";

/** The unload time setup wrote on the provider before models.localModels existed: 10 minutes. */
const LEGACY_SETUP_IDLE_STOP_MS = 600_000;

/**
 * A provider's own idleStopMs replaces models.localModels, so the value earlier setup wrote would
 * keep upgraded installs at 10 minutes. Only that exact value goes; any other is the user's own.
 */
function removeLegacySetupIdleStop(cfg: OpenClawConfig): OpenClawConfig {
  const provider = cfg.models?.providers?.[LLAMA_CPP_PROVIDER_ID];
  if (provider?.localService?.idleStopMs !== LEGACY_SETUP_IDLE_STOP_MS) {
    return cfg;
  }
  const localService = { ...provider.localService };
  delete localService.idleStopMs;
  return {
    ...cfg,
    models: {
      ...cfg.models,
      providers: {
        ...cfg.models?.providers,
        [LLAMA_CPP_PROVIDER_ID]: { ...provider, localService },
      },
    },
  };
}

/**
 * Doctor pins the index's model and removes the unload time earlier setup wrote. Managed setup
 * verifies a replacement server before selecting it.
 */
export function normalizeCompatibilityConfig({ cfg }: { cfg: OpenClawConfig }): {
  config: OpenClawConfig;
  changes: string[];
} {
  const pinned = preserveLlamaCppEmbeddingModel(cfg);
  const config = removeLegacySetupIdleStop(pinned);
  return {
    config,
    changes: [
      ...(pinned === cfg
        ? []
        : [
            "Preserved existing local embedding spaces by explicitly selecting EmbeddingGemma 300M for implicit models. To opt in, select EmbeddingGemma 2 with a compatible runtime and rebuild affected indexes.",
          ]),
      ...(config === pinned
        ? []
        : [
            `Removed models.providers.${LLAMA_CPP_PROVIDER_ID}.localService.idleStopMs: ${LEGACY_SETUP_IDLE_STOP_MS}, the 10 minutes that earlier llama.cpp setup wrote. models.localModels.unloadAfterMs now decides when the router unloads (default: never).`,
          ]),
    ],
  };
}
