import fs from "node:fs/promises";
import { isRecord as isObjectRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { resolveApiKeyForProviderCore } from "../../agents/model-auth.js";
import { captureRuntimeConfigAsyncReader } from "../../config/config.js";
import { resolveMergedModelProviderConfig } from "../../config/model-provider-config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { callGateway } from "../../gateway/call.js";
import { buildGatewayConnectionDetailsWithResolvers } from "../../gateway/connection-details.js";
import { isLoopbackHost } from "../../gateway/net.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { resolveModelRefOverride } from "../../shared/model-ref-override.js";
import {
  canonicalizeSpeechProviderId,
  getSpeechProvider,
  listSpeechProviders,
} from "../../tts/provider-registry.js";
import {
  getResolvedSpeechProviderConfig,
  mergeProviderConfigWithPersona,
} from "../../tts/tts-provider-resolution.js";
import type { TtsResult } from "../../tts/tts-runtime-types.js";
import { updateTtsPrefsAsync } from "../../tts/tts-settings-write-worker.js";
import {
  readTtsPrefsAsync,
  resolveTtsPersonaFromPrefs,
  resolveTtsPersonaList,
} from "../../tts/tts-settings.js";
import {
  getTtsProviderAsync,
  listTtsPersonas,
  listSpeechVoices,
  resolveExplicitTtsOverridesAsync,
  resolveTtsConfig,
  resolveTtsPrefsPathAsync,
  textToSpeech,
} from "../../tts/tts.js";
import { getTtsCommandSecretTargetIds } from "../command-secret-targets.js";
import { throwExpectedCliError } from "../expected-cli-error.js";
import { writeOutputAsset } from "../media-output.js";
import type { CapabilityEnvelope, CapabilityTransport } from "./result-types.js";
import {
  pinRuntimeConfigSnapshot,
  providerHasGenericConfig,
  resolveCapabilityProviderAgentId,
  resolveLocalCapabilityRuntimeConfig,
} from "./shared.js";

export async function runTtsConvert(params: {
  text: string;
  channel?: string;
  provider?: string;
  modelId?: string;
  voiceId?: string;
  output?: string;
  transport: CapabilityTransport;
}) {
  const signal = getAsyncWorkSignal();
  let result: Pick<TtsResult, "audioPath" | "provider" | "outputFormat" | "voiceCompatible">;
  let attempts: NonNullable<TtsResult["attempts"]> = [];
  if (params.transport === "gateway") {
    const gatewayConnection = buildGatewayConnectionDetailsWithResolvers({
      config: await captureRuntimeConfigAsyncReader()(),
    });
    if (params.output && !isLoopbackHost(new URL(gatewayConnection.url).hostname)) {
      throw new Error(
        `--output is not supported for remote gateway TTS yet (gateway target: ${gatewayConnection.url}).`,
      );
    }
    result = await callGateway({
      method: "tts.convert",
      params: {
        text: params.text,
        channel: params.channel,
        provider: normalizeOptionalString(params.provider),
        modelId: params.modelId,
        voiceId: params.voiceId,
      },
      timeoutMs: 120_000,
      signal,
    });
  } else {
    const cfg = await resolveLocalCapabilityRuntimeConfig({
      commandName: "infer tts convert",
      targetIds: getTtsCommandSecretTargetIds(),
    });
    const ttsConfig = resolveTtsConfig(cfg, { channelId: params.channel });
    const prefsPath = await resolveTtsPrefsPathAsync(ttsConfig);
    const ttsProvider =
      params.provider ??
      resolveModelRefOverride(params.modelId).provider ??
      (await getTtsProviderAsync(ttsConfig, prefsPath));
    const effectiveCfg = await injectTtsAuthProfileApiKey({
      cfg,
      provider: ttsProvider,
      channelId: params.channel,
      prefsPath,
    });
    if (effectiveCfg !== cfg) {
      pinRuntimeConfigSnapshot(effectiveCfg);
    }
    const overrides = await resolveExplicitTtsOverridesAsync({
      cfg: effectiveCfg,
      prefsPath,
      provider: params.provider,
      modelId: params.modelId,
      voiceId: params.voiceId,
      channelId: params.channel,
    });
    const localResult = await textToSpeech({
      text: params.text,
      cfg: effectiveCfg,
      prefsPath,
      channel: params.channel,
      overrides,
      disableFallback: Boolean(overrides.provider),
    });
    if (!localResult.success || !localResult.audioPath) {
      throw new Error(localResult.error ?? "TTS conversion failed");
    }
    result = localResult;
    attempts = localResult.attempts ?? [];
  }
  let output: { path?: string; mimeType?: string; size?: number } = { path: result.audioPath };
  if (params.output && result.audioPath) {
    const buffer = await fs.readFile(result.audioPath);
    signal?.throwIfAborted();
    output = await writeOutputAsset({
      buffer,
      outputPath: params.output,
      outputIndex: 0,
      outputCount: 1,
      subdir: "tts",
      noClobberDerived: true,
    });
  }
  return {
    ok: true,
    capability: "tts.convert",
    transport: params.transport,
    provider: result.provider,
    attempts,
    outputs: [
      {
        ...output,
        format: result.outputFormat,
        voiceCompatible: result.voiceCompatible,
      },
    ],
  } satisfies CapabilityEnvelope;
}

async function injectTtsAuthProfileApiKey(params: {
  cfg: OpenClawConfig;
  provider?: string;
  channelId?: string;
  prefsPath?: string;
}): Promise<OpenClawConfig> {
  const { cfg } = params;
  if (!params.provider) {
    return cfg;
  }
  const providerId =
    canonicalizeSpeechProviderId(params.provider, cfg) ??
    normalizeLowercaseStringOrEmpty(params.provider);
  if (!providerId) {
    return cfg;
  }
  const effectiveTtsConfig = resolveTtsConfig(cfg, { channelId: params.channelId });
  if (ttsProviderConfigHasApiKey(effectiveTtsConfig.providerConfigs[providerId])) {
    return cfg;
  }

  const channelId = normalizeOptionalString(params.channelId);
  const channelKey =
    isObjectRecord(cfg.channels) && channelId
      ? Object.hasOwn(cfg.channels, channelId)
        ? channelId
        : Object.keys(cfg.channels).find(
            (key) => normalizeLowercaseStringOrEmpty(key) === channelId.toLowerCase(),
          )
      : undefined;
  let channel = channelKey ? cfg.channels?.[channelKey] : undefined;
  const channelProvider = isObjectRecord(channel)
    ? findTtsProviderConfig(channel.tts, providerId, cfg)
    : undefined;
  const existing = channelProvider ?? findTtsProviderConfig(cfg.tts, providerId, cfg);
  if (ttsProviderConfigHasApiKey(existing?.value)) {
    return cfg;
  }
  const auth = await resolveApiKeyForProviderCore({
    provider: providerId,
    cfg,
  }).catch(() => undefined);
  if (!auth?.apiKey || auth.mode !== "api-key") {
    return cfg;
  }
  const modelBaseUrl = normalizeOptionalString(
    resolveMergedModelProviderConfig(cfg, providerId)?.baseUrl,
  );
  if (auth.profileId && modelBaseUrl) {
    const provider = getSpeechProvider(providerId, cfg);
    if (!provider) {
      return cfg;
    }
    const { providerConfig: speechConfig } = mergeProviderConfigWithPersona({
      providerConfig: getResolvedSpeechProviderConfig(effectiveTtsConfig, providerId, cfg),
      persona: params.prefsPath
        ? resolveTtsPersonaFromPrefs(effectiveTtsConfig, await readTtsPrefsAsync(params.prefsPath))
        : undefined,
      provider,
    });
    if (normalizeOptionalString(speechConfig.apiKey)) {
      return cfg;
    }
    const normalizeDestination = (baseUrl: string) => {
      const resolved = provider.resolveConfig?.({
        cfg,
        rawConfig: { providers: { [providerId]: { ...speechConfig, baseUrl } } },
        timeoutMs: effectiveTtsConfig.timeoutMs,
      });
      return new URL(normalizeOptionalString(resolved?.baseUrl) ?? baseUrl).href.replace(
        /\/+$/u,
        "",
      );
    };
    if (
      normalizeDestination(normalizeOptionalString(speechConfig.baseUrl) ?? modelBaseUrl) !==
      normalizeDestination(modelBaseUrl)
    ) {
      throw new Error(
        `The saved Models key for ${providerId} cannot be used at a different speech URL. Configure tts.providers.${providerId}.apiKey for that URL.`,
      );
    }
  }

  if (channelProvider && channelKey) {
    channel = cfg.channels?.[channelKey];
    if (!isObjectRecord(channel)) {
      return cfg;
    }
  }
  const rawTts = channelProvider && isObjectRecord(channel) ? channel.tts : cfg.tts;
  const tts = isObjectRecord(rawTts) ? { ...rawTts } : {};
  const key = existing?.key ?? providerId;
  const providerConfig = {
    ...(isObjectRecord(existing?.value) ? existing.value : {}),
    apiKey: auth.apiKey,
  };
  tts.providers = {
    ...(isObjectRecord(tts.providers) ? tts.providers : {}),
    [key]: providerConfig,
  };
  return channelProvider && channelKey && isObjectRecord(channel)
    ? { ...cfg, channels: { ...cfg.channels, [channelKey]: { ...channel, tts } } }
    : { ...cfg, tts };
}

function findTtsProviderConfig(
  tts: unknown,
  providerId: string,
  cfg: OpenClawConfig,
): { key: string; value: unknown } | undefined {
  if (!isObjectRecord(tts)) {
    return undefined;
  }
  const providers = isObjectRecord(tts.providers) ? tts.providers : undefined;
  const exact = providers?.[providerId];
  if (exact !== undefined) {
    return { key: providerId, value: exact };
  }
  for (const [key, value] of Object.entries(providers ?? {})) {
    if (
      normalizeLowercaseStringOrEmpty(canonicalizeSpeechProviderId(key, cfg) ?? key) === providerId
    ) {
      return { key, value };
    }
  }
  return undefined;
}

function ttsProviderConfigHasApiKey(value: unknown): boolean {
  return isObjectRecord(value) && "apiKey" in value;
}

export async function runTtsProviders(transport: CapabilityTransport, rawAgentId?: string) {
  const cfg = await captureRuntimeConfigAsyncReader()();
  if (transport === "gateway") {
    if (rawAgentId !== undefined) {
      throw new Error("--agent is only supported with local TTS provider inspection.");
    }
    const payload: {
      providers?: Array<Record<string, unknown>>;
      active?: string;
    } = await callGateway({
      method: "tts.providers",
      timeoutMs: 30_000,
      signal: getAsyncWorkSignal(),
    });
    if (!Array.isArray(payload?.providers)) {
      throwExpectedCliError(
        "Gateway tts.providers reply did not include a providers array. Try again, or contact the Gateway administrator if the problem persists.",
      );
    }
    return {
      ...payload,
      providers: payload.providers.map((provider) => {
        const id = typeof provider.id === "string" ? provider.id : "";
        return Object.assign(
          {
            available: true,
            configured:
              typeof provider.configured === `boolean`
                ? provider.configured
                : providerHasGenericConfig({ cfg, providerId: id }),
            selected: Boolean(id && payload.active === id),
          },
          provider,
        );
      }),
    };
  }
  const agentId = resolveCapabilityProviderAgentId(cfg, rawAgentId);
  const config = resolveTtsConfig(cfg);
  const prefsPath = await resolveTtsPrefsPathAsync(config);
  const active = await getTtsProviderAsync(config, prefsPath);
  return {
    providers: listSpeechProviders(cfg).map((provider) => ({
      available: true,
      configured:
        active === provider.id ||
        providerHasGenericConfig({ cfg, providerId: provider.id, agentId }),
      selected: active === provider.id,
      id: provider.id,
      name: provider.label,
      models: [...(provider.models ?? [])],
      voices: [...(provider.voices ?? [])],
    })),
    active,
  };
}

export async function runTtsPersonas(transport: CapabilityTransport) {
  if (transport === "gateway") {
    const payload: {
      active?: string | null;
      personas?: Array<Record<string, unknown>>;
    } = await callGateway({
      method: "tts.personas",
      timeoutMs: 30_000,
      signal: getAsyncWorkSignal(),
    });
    if (!Array.isArray(payload?.personas)) {
      throwExpectedCliError(
        "Gateway tts.personas reply did not include a personas array. Try again, or contact the Gateway administrator if the problem persists.",
      );
    }
    return payload;
  }
  const cfg = await captureRuntimeConfigAsyncReader()();
  return resolveTtsPersonaList(cfg);
}

export async function runTtsVoices(providerRaw?: string) {
  const cfg = await resolveLocalCapabilityRuntimeConfig({
    commandName: "infer tts voices",
    targetIds: getTtsCommandSecretTargetIds(),
  });
  const config = resolveTtsConfig(cfg);
  const prefsPath = await resolveTtsPrefsPathAsync(config);
  const provider =
    normalizeOptionalString(providerRaw) || (await getTtsProviderAsync(config, prefsPath));
  const effectiveCfg = await injectTtsAuthProfileApiKey({ cfg, provider });
  if (effectiveCfg !== cfg) {
    pinRuntimeConfigSnapshot(effectiveCfg);
  }
  return await listSpeechVoices({
    provider,
    cfg: effectiveCfg,
    config: resolveTtsConfig(effectiveCfg),
  });
}

export async function runTtsStateMutation(params: {
  capability: "tts.enable" | "tts.disable" | "tts.set-provider" | "tts.set-persona";
  transport: CapabilityTransport;
  provider?: string;
  persona?: string | null;
}) {
  if (params.transport === "gateway") {
    const method =
      params.capability === "tts.enable"
        ? "tts.enable"
        : params.capability === "tts.disable"
          ? "tts.disable"
          : params.capability === "tts.set-provider"
            ? "tts.setProvider"
            : "tts.setPersona";
    return await callGateway({
      method,
      params:
        params.capability === "tts.set-provider"
          ? { provider: params.provider }
          : params.capability === "tts.set-persona"
            ? { persona: params.persona ?? "off" }
            : undefined,
      timeoutMs: 30_000,
      signal: getAsyncWorkSignal(),
    });
  }

  const cfg = await captureRuntimeConfigAsyncReader()();
  const config = resolveTtsConfig(cfg);
  const prefsPath = await resolveTtsPrefsPathAsync(config);
  if (params.capability === "tts.enable" || params.capability === "tts.disable") {
    const enabled = params.capability === "tts.enable";
    await updateTtsPrefsAsync(prefsPath, { auto: enabled ? "always" : "off" });
    return { enabled };
  }
  if (params.capability === "tts.set-persona") {
    if (!params.persona) {
      await updateTtsPrefsAsync(prefsPath, { persona: null });
      return { persona: null };
    }
    const persona = listTtsPersonas(config).find(
      (entry) => entry.id === normalizeLowercaseStringOrEmpty(params.persona ?? ""),
    );
    if (!persona) {
      throw new Error(`Unknown TTS persona: ${params.persona}`);
    }
    await updateTtsPrefsAsync(prefsPath, { persona: persona.id });
    return { persona: persona.id };
  }
  if (!params.provider) {
    throwExpectedCliError("--provider is required");
  }
  const provider = canonicalizeSpeechProviderId(params.provider, cfg);
  if (!provider) {
    throw new Error(`Unknown speech provider: ${params.provider}`);
  }
  await updateTtsPrefsAsync(prefsPath, { provider });
  return { provider };
}
