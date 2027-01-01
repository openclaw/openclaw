import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString as trimToUndefined,
} from "@openclaw/normalization-core/string-coerce";
import { normalizeResolvedSecretInputString } from "openclaw/plugin-sdk/secret-input";
import type { SpeechProviderPlugin } from "../plugins/types.js";
import { appendConfigPathSegment } from "../shared/dot-path.js";
import { createSpeechDirectiveParser } from "./directive-parser.js";
import { resolveSpeechModelApiKey } from "./speech-model-api-key.js";
import type { SpeechProviderConfig } from "./tts-runtime-types.js";

type OpenAiCompatibleSpeechProviderBaseConfig = {
  apiKey?: string;
  baseUrl?: string;
  model: string;
  voice: string;
  speed?: number;
  responseFormat?: string;
};

export type OpenAiCompatibleSpeechProviderConfig<
  ExtraConfig extends Record<string, unknown> = Record<string, never>,
> = OpenAiCompatibleSpeechProviderBaseConfig & ExtraConfig;

export type OpenAiCompatibleSpeechProviderBaseUrlPolicy =
  | { kind: "trim-trailing-slash" }
  | { kind: "canonical"; aliases?: readonly string[]; allowCustom?: boolean };

export type OpenAiCompatibleSpeechProviderExtraJsonBodyField<
  ExtraConfig extends Record<string, unknown>,
> = {
  configKey: Extract<keyof ExtraConfig, string>;
  requestKey?: string;
};

export type OpenAiCompatibleSpeechProviderOptions<
  ExtraConfig extends Record<string, unknown> = Record<string, never>,
> = {
  id: string;
  label: string;
  autoSelectOrder: number;
  models: readonly string[];
  voices: readonly string[];
  defaultModel: string;
  defaultVoice: string;
  defaultBaseUrl: string;
  resolveSavedApiKey?: SpeechProviderPlugin["resolveSavedApiKey"];
  defaultTimeoutMs?: number;
  envKey: string;
  responseFormats: readonly string[];
  defaultResponseFormat: string;
  voiceCompatibleResponseFormats: readonly string[];
  baseUrlPolicy?: OpenAiCompatibleSpeechProviderBaseUrlPolicy;
  normalizeModel?: (value: string | undefined, fallback: string) => string;
  normalizeSpeed?: (speed: number, model: string) => number;
  configKey?: string;
  extraHeaders?: Record<string, string>;
  readExtraConfig?: (raw: Record<string, unknown> | undefined) => ExtraConfig;
  extraJsonBodyFields?: readonly OpenAiCompatibleSpeechProviderExtraJsonBodyField<ExtraConfig>[];
  apiErrorLabel?: string;
  missingApiKeyError?: string;
};

type ModelProviderConfig = {
  apiKey?: unknown;
  baseUrl?: unknown;
};

function resolveConfiguredSpeechVoice(
  config: SpeechProviderConfig | undefined,
): string | undefined {
  return (
    trimToUndefined(config?.speakerVoice) ??
    trimToUndefined(config?.speakerVoiceId) ??
    trimToUndefined(config?.voice) ??
    trimToUndefined(config?.voiceId)
  );
}

function trimTrailingBaseUrl(value: unknown, fallback: string): string {
  return (trimToUndefined(value) ?? fallback).replace(/\/+$/u, "");
}

function readModelProviderConfig(
  cfg: unknown,
  providerConfigKey: string,
): ModelProviderConfig | undefined {
  const root = asOptionalRecord(cfg);
  const models = asOptionalRecord(root?.models);
  const providers = asOptionalRecord(models?.providers);
  return asOptionalRecord(providers?.[providerConfigKey]);
}

function buildExtraJsonBodyFields<ExtraConfig extends Record<string, unknown>>(
  config: OpenAiCompatibleSpeechProviderConfig<ExtraConfig>,
  fields: readonly OpenAiCompatibleSpeechProviderExtraJsonBodyField<ExtraConfig>[] | undefined,
): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const field of fields ?? []) {
    const value = config[field.configKey];
    if (value != null) {
      body[field.requestKey ?? field.configKey] = value;
    }
  }
  return body;
}

export function createOpenAiCompatibleSpeechProvider<
  ExtraConfig extends Record<string, unknown> = Record<string, never>,
>(options: OpenAiCompatibleSpeechProviderOptions<ExtraConfig>): SpeechProviderPlugin {
  const providerConfigKey = options.configKey ?? options.id;
  const compactProviderKey = providerConfigKey.replace(/[^a-z0-9]+/giu, "").toLowerCase();
  const parseDirectiveToken = createSpeechDirectiveParser({
    voice: [
      "allowVoice",
      ["voice", "voice_id", "voiceid", `${providerConfigKey}_voice`, `${compactProviderKey}voice`],
    ],
    model: [
      "allowModelId",
      ["model", "model_id", "modelid", `${providerConfigKey}_model`, `${compactProviderKey}model`],
    ],
  });
  const normalizeModel =
    options.normalizeModel ?? ((value, fallback) => trimToUndefined(value) ?? fallback);
  const readExtraConfig = options.readExtraConfig ?? (() => ({}) as ExtraConfig);

  function normalizeResponseFormat(value: unknown): string | undefined {
    const next = normalizeOptionalLowercaseString(value);
    if (next && !options.responseFormats.includes(next)) {
      throw new Error(`Invalid ${options.label} speech responseFormat: ${next}`);
    }
    return next;
  }

  function normalizeBaseUrl(value: unknown): string {
    const normalized = trimTrailingBaseUrl(value, options.defaultBaseUrl);
    const policy = options.baseUrlPolicy;
    if (policy?.kind !== "canonical") {
      return normalized;
    }
    const canonical = trimTrailingBaseUrl(options.defaultBaseUrl, options.defaultBaseUrl);
    const aliases = [canonical, ...(policy.aliases ?? [])];
    return !policy.allowCustom ||
      aliases.some((entry) => trimTrailingBaseUrl(entry, canonical) === normalized)
      ? canonical
      : normalized;
  }

  function normalizeConfig(
    rawConfig: Record<string, unknown>,
  ): OpenAiCompatibleSpeechProviderConfig<ExtraConfig> {
    const raw =
      asOptionalRecord(asOptionalRecord(rawConfig.providers)?.[providerConfigKey]) ??
      asOptionalRecord(rawConfig[providerConfigKey]);
    return readProviderConfig(raw, {
      model: options.defaultModel,
      voice: options.defaultVoice,
      apiKey: normalizeResolvedSecretInputString({
        value: raw?.apiKey,
        path: `${appendConfigPathSegment("tts.providers", providerConfigKey)}.apiKey`,
      }),
    });
  }

  function readProviderConfig(
    config: SpeechProviderConfig | undefined,
    normalized: OpenAiCompatibleSpeechProviderBaseConfig = normalizeConfig({}),
  ): OpenAiCompatibleSpeechProviderConfig<ExtraConfig> {
    return {
      apiKey: trimToUndefined(config?.apiKey) ?? normalized.apiKey,
      baseUrl:
        trimToUndefined(config?.baseUrl) == null
          ? normalized.baseUrl
          : normalizeBaseUrl(config?.baseUrl),
      model: normalizeModel(trimToUndefined(config?.model ?? config?.modelId), normalized.model),
      voice: resolveConfiguredSpeechVoice(config) ?? normalized.voice,
      speed: asFiniteNumber(config?.speed) ?? normalized.speed,
      responseFormat: normalizeResponseFormat(config?.responseFormat) ?? normalized.responseFormat,
      ...readExtraConfig(config),
    };
  }

  function resolveApiKey(params: {
    cfg?: unknown;
    providerConfig: OpenAiCompatibleSpeechProviderConfig<ExtraConfig>;
  }): string | undefined {
    return (
      params.providerConfig.apiKey ??
      normalizeResolvedSecretInputString({
        value: readModelProviderConfig(params.cfg, providerConfigKey)?.apiKey,
        path: `${appendConfigPathSegment("models.providers", providerConfigKey)}.apiKey`,
      }) ??
      trimToUndefined(process.env[options.envKey])
    );
  }

  const isConfigured: SpeechProviderPlugin["isConfigured"] = ({ cfg, providerConfig }) =>
    Boolean(resolveApiKey({ cfg, providerConfig: readProviderConfig(providerConfig) }));

  return {
    id: options.id,
    label: options.label,
    autoSelectOrder: options.autoSelectOrder,
    defaultModel: options.defaultModel,
    resolveSavedApiKey: options.resolveSavedApiKey
      ? async (ctx) => {
          const config = readProviderConfig(ctx.providerConfig);
          const baseUrl = normalizeBaseUrl(
            config.baseUrl ?? readModelProviderConfig(ctx.cfg, providerConfigKey)?.baseUrl,
          );
          return baseUrl === normalizeBaseUrl(options.defaultBaseUrl)
            ? options.resolveSavedApiKey?.(ctx)
            : undefined;
        }
      : undefined,
    defaultTimeoutMs: options.defaultTimeoutMs,
    models: [...options.models],
    voices: [...options.voices],
    resolveConfig: ({ rawConfig }) => normalizeConfig(rawConfig),
    parseDirectiveToken,
    resolveTalkConfig: ({ baseTtsConfig, talkProviderConfig }) => {
      const next = normalizeConfig(baseTtsConfig);
      const responseFormat = normalizeResponseFormat(talkProviderConfig.responseFormat);
      if (talkProviderConfig.apiKey !== undefined) {
        next.apiKey = normalizeResolvedSecretInputString({
          value: talkProviderConfig.apiKey,
          path: `${appendConfigPathSegment("talk.providers", providerConfigKey)}.apiKey`,
        });
      }
      const baseUrl = trimToUndefined(talkProviderConfig.baseUrl);
      if (baseUrl !== undefined) {
        next.baseUrl = normalizeBaseUrl(baseUrl);
      }
      const modelId = trimToUndefined(talkProviderConfig.modelId);
      if (modelId !== undefined) {
        next.model = normalizeModel(modelId, options.defaultModel);
      }
      next.voice = resolveConfiguredSpeechVoice(talkProviderConfig) ?? next.voice;
      const speed = asFiniteNumber(talkProviderConfig.speed);
      if (speed !== undefined) {
        next.speed = speed;
      }
      if (responseFormat !== undefined) {
        next.responseFormat = responseFormat;
      }
      return next;
    },
    resolveTalkOverrides: ({ params }) => ({
      ...(trimToUndefined(params.voiceId ?? params.voice) == null
        ? {}
        : { voice: trimToUndefined(params.voiceId ?? params.voice) }),
      ...(trimToUndefined(params.modelId ?? params.model) == null
        ? {}
        : { model: trimToUndefined(params.modelId ?? params.model) }),
      ...(asFiniteNumber(params.speed) == null ? {} : { speed: asFiniteNumber(params.speed) }),
    }),
    listVoices: async () => options.voices.map((voice) => ({ id: voice, name: voice })),
    isConfigured,
    isConfiguredAsync: async (ctx) => isConfigured(ctx),
    synthesize: async (req) => {
      const config = readProviderConfig(req.providerConfig);
      const overrides = req.providerOverrides;
      const model = normalizeModel(
        trimToUndefined(overrides?.model ?? overrides?.modelId) ?? config.model,
        options.defaultModel,
      );
      const voice = trimToUndefined(overrides?.voice ?? overrides?.voiceId);
      const speed = asFiniteNumber(overrides?.speed) ?? config.speed;
      const modelBaseUrl = normalizeBaseUrl(
        readModelProviderConfig(req.cfg, providerConfigKey)?.baseUrl,
      );
      const baseUrl = config.baseUrl ?? modelBaseUrl;
      const apiKey =
        config.apiKey ??
        (await resolveSpeechModelApiKey({
          cfg: req.cfg,
          provider: providerConfigKey,
          agentDir: req.agentDir,
          baseUrl,
          modelBaseUrl,
        })) ??
        trimToUndefined(process.env[options.envKey]);
      if (!apiKey) {
        throw new Error(options.missingApiKeyError ?? `${options.label} API key missing`);
      }

      const responseFormat = config.responseFormat ?? options.defaultResponseFormat;
      const {
        assertOkOrThrowHttpError,
        postJsonRequest,
        readProviderBinaryResponse,
        resolveProviderHttpRequestConfig,
      } = await import("../plugin-sdk/provider-http.js");
      const { allowPrivateNetwork, headers, dispatcherPolicy } = resolveProviderHttpRequestConfig({
        baseUrl,
        defaultBaseUrl: options.defaultBaseUrl,
        allowPrivateNetwork: false,
        defaultHeaders: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          ...options.extraHeaders,
        },
        provider: options.id,
        capability: "audio",
        transport: "http",
      });

      const { response, release } = await postJsonRequest({
        url: `${baseUrl}/audio/speech`,
        headers,
        body: {
          model,
          input: req.text,
          voice: voice ?? config.voice,
          response_format: responseFormat,
          ...(speed == null ? {} : { speed: options.normalizeSpeed?.(speed, model) ?? speed }),
          ...buildExtraJsonBodyFields(config, options.extraJsonBodyFields),
        },
        timeoutMs: req.timeoutMs,
        signal: req.signal,
        fetchFn: fetch,
        allowPrivateNetwork,
        dispatcherPolicy,
      });

      try {
        await assertOkOrThrowHttpError(
          response,
          options.apiErrorLabel ?? `${options.label} TTS API error`,
          { requestHeaders: headers },
        );
        return {
          audioBuffer: await readProviderBinaryResponse(
            response,
            options.apiErrorLabel ?? `${options.label} TTS API error`,
            "audio",
          ),
          outputFormat: responseFormat,
          fileExtension: `.${responseFormat}`,
          voiceCompatible: options.voiceCompatibleResponseFormats.includes(responseFormat),
        };
      } finally {
        await release();
      }
    },
  };
}
