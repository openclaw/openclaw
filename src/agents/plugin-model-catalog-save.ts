import path from "node:path";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { runOutsideAgentDatabasePreparation } from "../state/agent-database-admission.js";
import { MODELS_JSON_STATE } from "./models-config-state.js";
import { capturePluginModelCatalogAuth } from "./plugin-model-catalog-auth.js";
import { loadPersistedPluginModelCatalogs } from "./plugin-model-catalog-execution.js";
import {
  encodePluginModelCatalogRelativePath,
  pruneRemovedProviderPluginModelCatalogs,
  replacePersistedPluginModelCatalogs,
} from "./plugin-model-catalog.js";
import type { PersistedPluginModelCatalog } from "./plugin-model-catalog.kernel.js";

export async function preparePluginModelCatalogSave(agentDir: string, env: NodeJS.ProcessEnv) {
  const authSnapshot = await capturePluginModelCatalogAuth(agentDir, env);
  return async (pluginCatalogs: readonly PersistedPluginModelCatalog[]) => {
    return await MODELS_JSON_STATE.writeQueue
      .enqueue(path.join(agentDir, "models.json"), () =>
        runOutsideAgentDatabasePreparation(() =>
          replacePersistedPluginModelCatalogs({
            agentDir,
            pluginCatalogWrites: Object.fromEntries(
              pluginCatalogs.map(({ pluginId, contents }) => [
                encodePluginModelCatalogRelativePath(pluginId),
                contents,
              ]),
            ),
            authSnapshot,
            env,
          }),
        ),
      )
      .catch((error: unknown) => {
        process.emitWarning(`Could not save the discovered model catalog: ${String(error)}`);
      });
  };
}

export async function forgetSignedOutPluginModelCatalogRows(agentDir: string, provider: string) {
  const providerId = normalizeProviderId(provider);
  const removedProviderBaseUrls: Record<string, string> = {};
  for (const { contents } of await loadPersistedPluginModelCatalogs(agentDir)) {
    // SAFETY: the models.json plan serializes each generated catalog with a providers record.
    const { providers = {} } = JSON.parse(contents) as {
      providers?: Record<string, { baseUrl?: unknown }>;
    };
    for (const [id, entry] of Object.entries(providers)) {
      if (normalizeProviderId(id) === providerId && typeof entry.baseUrl === "string") {
        removedProviderBaseUrls[id] = entry.baseUrl;
      }
    }
  }
  await pruneRemovedProviderPluginModelCatalogs({ agentDir, removedProviderBaseUrls });
}
