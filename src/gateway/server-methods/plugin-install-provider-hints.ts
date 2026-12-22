import { parseProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import {
  resolveAgentModelFallbackValues,
  resolveAgentModelPrimaryValue,
} from "../../config/model-input.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isInstalledPluginEnabled } from "../../plugins/installed-plugin-index.js";
import { resolveManagedPluginMetadata } from "../../plugins/management-service.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import { getActiveRuntimeWebToolsMetadataFromState } from "../../secrets/runtime-web-tools-state.js";

function displayRef(value: string): string {
  return /^[\w][\w./:@+-]{0,95}$/u.test(value) ? value : "(name omitted)";
}

function displayList(values: readonly string[]): string {
  return values.slice(0, 3).map(displayRef).join(", ") + (values.length > 3 ? ", …" : "");
}

export function resolvePluginInstallProviderHints(params: {
  config: OpenClawConfig;
  pluginId: string;
  metadata?: PluginMetadataSnapshot;
}): string[] {
  const { config, pluginId } = params;
  const metadata = params.metadata ?? resolveManagedPluginMetadata(config, process.env);
  const contracts = metadata.byPluginId.get(pluginId)?.contracts;
  if (!contracts || !isInstalledPluginEnabled(metadata.index, pluginId, config)) {
    return [];
  }
  const hints: string[] = [];
  for (const [kind, ids] of [
    ["image", contracts.imageGenerationProviders],
    ["video", contracts.videoGenerationProviders],
    ["music", contracts.musicGenerationProviders],
  ] as const) {
    if (!ids?.length) {
      continue;
    }
    const model = config.agents?.defaults?.mediaModels?.[kind];
    const primary = resolveAgentModelPrimaryValue(model);
    const fallbacks = resolveAgentModelFallbackValues(model);
    const tool = `${kind}_generate`;
    const selection =
      primary || fallbacks.length
        ? [
            primary ? `Primary: ${displayRef(primary)}.` : "No primary.",
            fallbacks.length ? `Fallbacks: ${displayList(fallbacks)}.` : "",
          ]
            .filter(Boolean)
            .join(" ")
        : "No primary or fallbacks; eligible configured providers may be auto-detected.";
    const usesPlugin = (ref: string) => ids.includes(parseProviderModelRef(ref)?.provider ?? "");
    const guidance =
      primary && usesPlugin(primary)
        ? "Already named by the primary; no selection change needed."
        : fallbacks.some(usesPlugin)
          ? "Already named in the fallback list."
          : `Use ${tool} action=list for model choices; a per-call model need not change defaults.`;
    hints.push(
      `${tool} providers: ${displayList(ids)}. agents.defaults.mediaModels.${kind}: ${selection} ${guidance}`,
    );
  }
  if (contracts.speechProviders?.length) {
    const provider = config.tts?.provider;
    hints.push(
      `Text-to-speech providers: ${displayList(contracts.speechProviders)}. ${provider ? `Global tts.provider: ${displayRef(provider)}.` : "No global tts.provider is set."} Preferences or personas can affect selection; /tts status shows the effective setting.`,
    );
  }
  if (contracts.webFetchProviders?.length) {
    const fetch = config.tools?.web?.fetch;
    const provider = fetch?.provider;
    let selection = provider
      ? `tools.web.fetch.provider: ${displayRef(provider)}.`
      : "No explicit fallback; eligible providers can be auto-detected.";
    if (fetch?.enabled === false) {
      selection = provider ? `web_fetch is disabled; ${selection}` : "web_fetch is disabled.";
    } else if (!provider) {
      const runtime = getActiveRuntimeWebToolsMetadataFromState()?.fetch;
      if (runtime?.providerSource === "auto-detect" && runtime.selectedProvider) {
        selection = `Current auto-detected fallback: ${displayRef(runtime.selectedProvider)}.`;
      }
    }
    hints.push(
      `web_fetch fallback providers: ${displayList(contracts.webFetchProviders)}. ${selection}`,
    );
  }
  return hints;
}
