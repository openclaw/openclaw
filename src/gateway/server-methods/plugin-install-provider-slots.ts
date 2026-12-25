import { parseProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { parseGenerationModelRef } from "../../../packages/media-generation-core/src/model-ref.js";
import { resolveAgentModelPrimaryValue } from "../../config/model-input.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveCapabilityModelCandidatesAsync } from "../../media-generation/runtime-shared.js";
import { resolvePluginCapabilityProviders } from "../../plugins/capability-provider-runtime.js";
import { isInstalledPluginEnabled } from "../../plugins/installed-plugin-index.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import { getActiveRuntimeWebToolsMetadataFromState } from "../../secrets/runtime-web-tools-state.js";
import { isTtsProviderConfiguredAsync, resolveTtsConfig } from "../../tts/tts.js";
import { isWebFetchProviderConfigured, listWebFetchProviders } from "../../web-fetch/runtime.js";

export type ProviderSlotPlan = {
  slot: string;
  guidance: string;
  notice?: string;
  kept?: true;
  apply?: (draft: OpenClawConfig) => void;
};

const MEDIA_SLOTS = [
  ["image", "imageGenerationProviders"],
  ["video", "videoGenerationProviders"],
  ["music", "musicGenerationProviders"],
] as const;

function displayRef(value: string): string {
  return /^[\w][\w./:@+-]{0,95}$/u.test(value) ? value : "(name omitted)";
}

function displayList(values: readonly string[]): string {
  return values.slice(0, 3).map(displayRef).join(", ") + (values.length > 3 ? ", …" : "");
}

export const PROVIDER_SLOT_CHANGED = "Provider settings changed during installation.";

export function assertProviderSlotUnchanged(unchanged: boolean): void {
  if (!unchanged) {
    throw new Error(PROVIDER_SLOT_CHANGED);
  }
}

function listPluginProviders<
  K extends Parameters<typeof resolvePluginCapabilityProviders>[0]["key"],
>(key: K, config: OpenClawConfig, ids: readonly string[]) {
  return resolvePluginCapabilityProviders({ key, cfg: config, additionalProviderIds: ids }).filter(
    (provider) => ids.includes(provider.id),
  );
}

export async function planInstalledProviderSlots(params: {
  config: OpenClawConfig;
  pluginId: string;
  metadata: PluginMetadataSnapshot;
  agentDirs?: readonly (string | undefined)[];
}): Promise<ProviderSlotPlan[]> {
  const { config, pluginId, agentDirs = [undefined] } = params;
  const contracts = params.metadata.byPluginId.get(pluginId)?.contracts;
  if (!contracts || !isInstalledPluginEnabled(params.metadata.index, pluginId, config)) {
    return [];
  }
  const plans: ProviderSlotPlan[] = [];
  for (const [kind, key] of MEDIA_SLOTS) {
    const ids = contracts[key];
    if (!ids?.length) {
      continue;
    }
    const tool = `${kind}_generate`;
    const path = `agents.defaults.mediaModels.${kind}`;
    const primary = resolveAgentModelPrimaryValue(config.agents?.defaults?.mediaModels?.[kind]);
    if (primary && ids.includes(parseProviderModelRef(primary)?.provider ?? "")) {
      plans.push({
        slot: kind,
        kept: true,
        guidance: `${tool} already defaults to ${displayRef(primary)}.`,
      });
      continue;
    }
    const providers = listPluginProviders(key, config, ids);
    const [first = [], ...rest] = await Promise.all(
      agentDirs.map((agentDir) =>
        resolveCapabilityModelCandidatesAsync({
          cfg: config,
          modelConfig: undefined,
          parseModelRef: parseGenerationModelRef,
          agentDir,
          listProviders: () => providers,
        }),
      ),
    );
    const ready = first.find((candidate) =>
      rest.every((list) =>
        list.some(
          (other) => other.provider === candidate.provider && other.model === candidate.model,
        ),
      ),
    );
    if (!ready && [first, ...rest].some((list) => list.length)) {
      plans.push({
        slot: kind,
        guidance: `${tool} provider ${displayList(ids)} is not ready for every agent. ${path} is unchanged.`,
        notice: `${tool} was not changed because ${displayList(ids)} is not ready for every agent. To use it, finish its setup for each agent, then set ${path}.`,
      });
      continue;
    }
    if (!ready) {
      plans.push({
        slot: kind,
        guidance: `${tool} provider ${displayList(ids)} needs setup before it can be the default. ${path} is unchanged.`,
        notice: `${tool} was not changed because ${displayList(ids)} needs setup. Finish the plugin's setup, then set ${path}.`,
      });
      continue;
    }
    const ref = `${ready.provider}/${ready.model}`;
    plans.push({
      slot: kind,
      guidance: primary
        ? `${tool} now defaults to ${displayRef(ref)} instead of ${displayRef(primary)}. To switch back, set the ${path} primary to ${displayRef(primary)}.`
        : `${tool} now defaults to ${displayRef(ref)} (${path}).`,
      apply(draft) {
        const models = (((draft.agents ??= {}).defaults ??= {}).mediaModels ??= {});
        const existing = models[kind];
        assertProviderSlotUnchanged(resolveAgentModelPrimaryValue(existing) === primary);
        models[kind] =
          existing && typeof existing === "object" ? { ...existing, primary: ref } : ref;
      },
    });
  }
  if (contracts.speechProviders?.length) {
    const ids = contracts.speechProviders;
    const current = config.tts?.provider;
    const overrides =
      "Preferences or personas can still override it; /tts status shows the effective setting.";
    if (current && ids.includes(current)) {
      plans.push({
        slot: "speech",
        kept: true,
        guidance: `Text-to-speech already uses ${displayRef(current)}.`,
      });
    } else {
      const tts = resolveTtsConfig(config);
      const providers = listPluginProviders("speechProviders", config, ids);
      const configured = await Promise.all(
        providers.map((provider) => isTtsProviderConfiguredAsync(tts, provider, config)),
      );
      const next = providers.find((_, index) => configured[index])?.id;
      plans.push(
        next
          ? {
              slot: "speech",
              guidance: current
                ? `Text-to-speech now uses ${displayRef(next)} instead of ${displayRef(current)}. To switch back, set tts.provider to ${displayRef(current)}. ${overrides}`
                : `Text-to-speech now uses ${displayRef(next)} (tts.provider). ${overrides}`,
              apply(draft) {
                const speech = (draft.tts ??= {});
                assertProviderSlotUnchanged(speech.provider === current);
                speech.provider = next;
              },
            }
          : {
              slot: "speech",
              guidance: `Text-to-speech provider ${displayList(ids)} needs setup before it can be the default. tts.provider is unchanged.`,
              notice: `Text-to-speech was not changed because ${displayList(ids)} needs setup. Finish the plugin's setup, then set tts.provider.`,
            },
      );
    }
  }
  if (contracts.webFetchProviders?.length) {
    const ids = contracts.webFetchProviders;
    const fetch = config.tools?.web?.fetch;
    const current = fetch?.provider;
    const ready = listWebFetchProviders({ config }).find(
      (provider) =>
        provider.pluginId === pluginId && isWebFetchProviderConfigured({ provider, config }),
    );
    if (fetch?.enabled === false) {
      plans.push({ slot: "fetch", guidance: "web_fetch is disabled. Leave it off." });
    } else if (current && ids.includes(current.trim().toLowerCase())) {
      plans.push({
        slot: "fetch",
        kept: true,
        guidance: `web_fetch already falls back to ${displayRef(current)}.`,
      });
    } else if (!ready) {
      plans.push({
        slot: "fetch",
        guidance: `web_fetch provider ${displayList(ids)} needs setup before it can be the fallback. tools.web.fetch.provider is unchanged.`,
        notice: `web_fetch was not changed because ${displayList(ids)} needs setup. Finish the plugin's setup, then set tools.web.fetch.provider.`,
      });
    } else {
      const runtime = getActiveRuntimeWebToolsMetadataFromState()?.fetch;
      const detected =
        runtime?.providerSource === "auto-detect" ? runtime.selectedProvider : undefined;
      plans.push({
        slot: "fetch",
        guidance: current
          ? `web_fetch now falls back to ${displayRef(ready.id)} instead of ${displayRef(current)}. To switch back, set tools.web.fetch.provider to ${displayRef(current)}.`
          : detected && detected !== ready.id
            ? `web_fetch now falls back to ${displayRef(ready.id)} instead of the auto-detected ${displayRef(detected)}. To switch back, remove tools.web.fetch.provider.`
            : `web_fetch now falls back to ${displayRef(ready.id)} (tools.web.fetch.provider).`,
        apply(draft) {
          const target = (((draft.tools ??= {}).web ??= {}).fetch ??= {});
          assertProviderSlotUnchanged(target.provider === current && target.enabled !== false);
          target.provider = ready.id;
        },
      });
    }
  }
  return plans;
}
