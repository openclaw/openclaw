import fs from "node:fs/promises";
import { isRecord as isObjectRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { resolveApiKeyForProviderCore } from "../../agents/model-auth.js";
import { captureRuntimeConfigAsyncReader } from "../../config/config.js";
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
import { persistTtsAudioToMediaStore } from "../../tts/tts-audio-store.js";
import {
  getResolvedSpeechProviderConfig,
  resolveSpeechProviderRawConfig,
  resolveSpeechProviderTimeoutMs,
} from "../../tts/tts-provider-resolution.js";
import type { SpeechProviderConfig, TtsResult } from "../../tts/tts-runtime-types.js";
import { updateTtsPrefsAsync } from "../../tts/tts-settings-write-worker.js";
import { resolveTtsPersonaList } from "../../tts/tts-settings.js";
import type { TtsProviderConfigPreparer } from "../../tts/tts-synthesis-support.js";
import { textToSpeechCore } from "../../tts/tts-synthesis.js";
import {
  getTtsProviderAsync,
  listTtsPersonas,
  listSpeechVoices,
  resolveExplicitTtsOverridesAsync,
  resolveTtsConfig,
  resolveTtsPrefsPathAsync,
} from "../../tts/tts.js";
import { getTtsCommandSecretTargetIds } from "../command-secret-targets.js";
import { throwExpectedCliError } from "../expected-cli-error.js";
import { writeOutputAsset } from "../media-output.js";
import type { CapabilityEnvelope, CapabilityTransport } from "./result-types.js";
import {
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
    const selectedProvider = canonicalizeSpeechProviderId(ttsProvider, cfg) ?? ttsProvider;
    const overrides = await resolveExplicitTtsOverridesAsync({
      cfg,
      prefsPath,
      provider: params.provider,
      modelId: params.modelId,
      voiceId: params.voiceId,
      channelId: params.channel,
    });
    const localResult = await textToSpeechCore(
      {
        text: params.text,
        cfg,
        prefsPath,
        channel: params.channel,
        overrides,
        disableFallback: Boolean(overrides.provider),
      },
      persistTtsAudioToMediaStore,
      async (context) => {
        if (context.provider.id !== selectedProvider) {
          return context.providerConfig;
        }
        return await prepareTtsProviderApiKey({
          ...context,
          rawProviderConfig: {
            ...resolveSpeechProviderRawConfig({
              rawConfig: { ...ttsConfig.rawConfig },
              providerId: context.provider.id,
              provider: context.provider,
              cfg: context.cfg,
            }).providerConfig,
            ...context.personaProviderConfig,
          },
          operation: "synthesis",
        });
      },
    );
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

async function prepareTtsProviderApiKey(
  params: Parameters<TtsProviderConfigPreparer>[0] & {
    rawProviderConfig: SpeechProviderConfig;
    operation: "synthesis" | "voices";
  },
): Promise<SpeechProviderConfig> {
  if (
    Object.hasOwn(params.rawProviderConfig, "apiKey") ||
    normalizeOptionalString(params.providerConfig.apiKey)
  ) {
    return params.providerConfig;
  }
  const checkDestination = () =>
    params.provider.canUseSavedModelApiKey?.(
      {
        cfg: params.cfg,
        agentDir: params.agentDir,
        selectedExplicitly: params.selectedExplicitly,
        providerConfig: params.providerConfig,
        timeoutMs: params.timeoutMs,
      },
      params.operation,
    );
  let allowed: boolean | undefined;
  if (params.operation === "voices" && params.provider.canUseSavedModelApiKey) {
    allowed = await checkDestination();
    if (allowed === undefined) {
      return params.providerConfig;
    }
  }
  const auth = await resolveApiKeyForProviderCore({
    provider: params.provider.id,
    cfg: params.cfg,
    agentDir: params.agentDir,
    signal: params.signal,
  }).catch(() => undefined);
  if (!auth?.apiKey || auth.mode !== "api-key") {
    return params.providerConfig;
  }
  if (auth.profileId) {
    if (params.operation === "synthesis") {
      allowed = await checkDestination();
    }
    if (allowed === undefined) {
      return params.providerConfig;
    }
    if (!allowed) {
      throw new Error(
        `The saved Models key for ${params.provider.id} cannot be used at this speech destination. Configure tts.providers.${params.provider.id}.apiKey for that URL.`,
      );
    }
  }
  return { ...params.providerConfig, apiKey: auth.apiKey };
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
  const selectedProvider = getSpeechProvider(provider, cfg);
  const prepared = selectedProvider
    ? await prepareTtsProviderApiKey({
        cfg,
        provider: selectedProvider,
        providerConfig: getResolvedSpeechProviderConfig(config, selectedProvider.id, cfg),
        rawProviderConfig: resolveSpeechProviderRawConfig({
          rawConfig: { ...config.rawConfig },
          providerId: selectedProvider.id,
          provider: selectedProvider,
          cfg,
        }).providerConfig,
        timeoutMs: resolveSpeechProviderTimeoutMs({ config, provider: selectedProvider }),
        operation: "voices",
        signal: getAsyncWorkSignal(),
      })
    : undefined;
  return await listSpeechVoices({
    provider,
    cfg,
    config,
    apiKey: normalizeOptionalString(prepared?.apiKey),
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
    const reply: unknown = await callGateway({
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
    if (params.capability === "tts.enable" || params.capability === "tts.disable") {
      if (!isObjectRecord(reply) || typeof reply.enabled !== "boolean") {
        throwExpectedCliError(
          `Gateway ${method} reply did not include a boolean enabled field. Try again, or contact the Gateway administrator if the problem persists.`,
        );
      }
      return reply;
    }
    if (params.capability === "tts.set-provider") {
      if (!isObjectRecord(reply) || typeof reply.provider !== "string") {
        throwExpectedCliError(
          "Gateway tts.setProvider reply did not include a provider string. Try again, or contact the Gateway administrator if the problem persists.",
        );
      }
      return reply;
    }
    if (!isObjectRecord(reply) || (reply.persona !== null && typeof reply.persona !== "string")) {
      throwExpectedCliError(
        "Gateway tts.setPersona reply did not include a persona string or null. Try again, or contact the Gateway administrator if the problem persists.",
      );
    }
    return reply;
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
