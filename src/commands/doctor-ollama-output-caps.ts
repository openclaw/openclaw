import { isCloudModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type { ModelCatalogProvider } from "@openclaw/model-catalog-core/model-catalog-types";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { resolveDefaultModelMaxTokens } from "../agents/defaults.js";
import { applyUnsetPathsForWrite } from "../config/config-path-mutation.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { DoctorPrompter } from "./doctor-prompter.js";

/** Old Ollama setup saved the context window as an uncurated cloud model's output cap. A
 * matching authored value can also be intentional: only an operator may remove it. */
export async function offerOllamaCloudOutputCapRepair(params: {
  config: OpenClawConfig;
  authored: OpenClawConfig;
  cloudCatalog?: ModelCatalogProvider;
  prompter?: DoctorPrompter;
}) {
  const { cloudCatalog, prompter } = params;
  const changes: string[] = [];
  let config = params.config;
  if (
    !prompter?.repairMode.canPrompt ||
    prompter.repairMode.updateInProgress ||
    !cloudCatalog?.baseUrl
  ) {
    return { config, changes };
  }
  const cloudOrigin = URL.parse(cloudCatalog.baseUrl)?.origin;
  if (!cloudOrigin) {
    return { config, changes };
  }
  const curated = new Set(
    cloudCatalog.models.filter((model) => model.maxTokens !== undefined).map((model) => model.id),
  );
  for (const providerId of ["ollama", "ollama-cloud"]) {
    const provider = config.models?.providers?.[providerId];
    if (
      !provider ||
      provider.maxTokens !== undefined ||
      provider.params?.num_predict !== undefined
    ) {
      continue;
    }
    const hosted = provider.baseUrl
      ? URL.parse(provider.baseUrl)?.origin === cloudOrigin
      : providerId === "ollama-cloud";
    for (const [index, model] of (provider.models ?? []).entries()) {
      // A defaulted or moved row is not the saved field this confirmation names.
      const authored = params.authored.models?.providers?.[providerId]?.models?.[index];
      const cap = model.maxTokens;
      if (
        !authored ||
        authored.id !== model.id ||
        authored.maxTokens !== cap ||
        authored.contextWindow !== cap ||
        model.contextWindow !== cap ||
        typeof cap !== "number" ||
        cap <= resolveDefaultModelMaxTokens(cap)
      ) {
        continue;
      }
      const catalogId = model.id
        .trim()
        .toLowerCase()
        .replace(/(?::cloud|-cloud)$/, "");
      const api = model.api ?? provider.api ?? cloudCatalog.api;
      // Setup did not author alternate transports or per-model endpoints. Bare aliases on
      // a local server have no saved routing evidence, even if they once ran remotely.
      if (
        api !== "ollama" ||
        model.baseUrl !== undefined ||
        (!hosted && !(providerId === "ollama" && isCloudModelRef(model.id))) ||
        model.params?.num_predict !== undefined ||
        curated.has(catalogId)
      ) {
        continue;
      }
      const ref = sanitizeTerminalText(`${providerId}/${model.id}`);
      const path = `models.providers.${providerId}.models[${index}].maxTokens`;
      if (
        await prompter.confirmRuntimeRepair({
          message: `${ref} has an output cap of ${cap}, equal to its context window. This may be intentional. Remove ${path} to use the catalog limit or default instead?`,
          initialValue: false,
          requiresInteractiveConfirmation: true,
        })
      ) {
        config = applyUnsetPathsForWrite(config, [
          ["models", "providers", providerId, "models", String(index), "maxTokens"],
        ]);
        changes.push(`Removed ${path} for ${ref}.`);
      }
    }
  }
  return { config, changes };
}
