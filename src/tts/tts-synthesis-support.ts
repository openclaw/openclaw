import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import type { Result } from "@openclaw/normalization-core/result";
import { normalizeOptionalString } from "../../packages/normalization-core/src/string-coerce.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import { isNonSecretApiKeyMarker } from "../agents/model-auth-markers.js";
import { resolveMergedModelProviderConfig } from "../config/model-provider-config.js";
import { selectLiveRuntimeConfig } from "../config/runtime-snapshot.js";
import type { OpenClawConfig, ResolvedTtsPersona, TtsProvider } from "../config/types.js";
import { logVerbose } from "../globals.js";
import { formatErrorMessage } from "../infra/errors.js";
import { redactSensitiveText } from "../logging/redact.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import {
  acquirePluginCapabilityProviders,
  finishCapabilityOperation,
} from "../plugins/capability-provider-acquisition.js";
import { buildCapabilityProviderIndex } from "../plugins/provider-registry-shared.js";
import type { SpeechProviderPlugin } from "../plugins/types.js";
import { looksLikeSecretSentinel } from "../secrets/sentinel.js";
import { readTrimmedStringAlias } from "../utils/string-readers.js";
import {
  createSpeechProviderRegistry,
  normalizeSpeechProviderId,
} from "./provider-registry-core.js";
import type {
  SpeechProviderPrepareSynthesisContext,
  SpeechSynthesisRequest,
} from "./provider-types.js";
import {
  getResolvedSpeechProviderConfigForVoiceModel,
  mergeProviderConfigWithPersona,
  resolveChosenTtsProvider,
  resolveConfiguredSpeechVoiceModelRefs,
  resolvePersonaProviderConfig,
  resolvePrimaryTtsProviderCandidate,
  resolveSpeechProviderTimeoutMs,
  resolveSpeechProviderRawConfig,
  resolveTtsProviderAsync,
  resolveTtsProviderCandidates,
  type TtsProviderRegistry,
} from "./tts-provider-resolution.js";
import type {
  SpeechProviderConfig,
  SpeechProviderOverrides,
  SpeechSynthesisTarget,
  TtsProviderAttempt,
} from "./tts-runtime-types.js";
import {
  readTtsPrefsAsync,
  resolveTtsPersonaFromPrefs,
  resolveTtsConfig,
  resolveTtsPrefsPathAsync,
  type ResolvedTtsConfig,
} from "./tts-settings.js";
import type { VoiceModelRef, VoiceProviderCandidate } from "./voice-models.js";

function isTtsTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  return (
    err.name === "AbortError" || err.name === "TimeoutError" || /\btimed out\b/iu.test(err.message)
  );
}

export function formatTtsProviderError(provider: TtsProvider, err: unknown): string {
  const error = err instanceof Error ? err : new Error(String(err));
  if (isTtsTimeoutError(error)) {
    return `${provider}: request timed out`;
  }
  return `${provider}: ${redactSensitiveText(error.message)}`;
}

export function sanitizeTtsErrorForLog(err: unknown): string {
  const raw = formatErrorMessage(err);
  return redactSensitiveText(raw).replace(/\r/g, "\\r").replace(/\n/g, "\\n").replace(/\t/g, "\\t");
}

export async function throwTtsProjectionError(
  error: unknown,
  cleanup: () => void | Promise<void>,
): Promise<never> {
  await Promise.resolve()
    .then(cleanup)
    .catch((cleanupError: unknown) => {
      throw new AggregateError([error, cleanupError], formatErrorMessage(error), { cause: error });
    });
  throw error;
}

type TtsProviderReadyResolution =
  | {
      kind: "ready";
      provider: SpeechProviderPlugin;
      providerConfig: SpeechProviderConfig;
      personaProviderConfig?: SpeechProviderConfig;
      synthesisPersona?: ResolvedTtsPersona;
      personaBinding: "applied" | "missing" | "none";
    }
  | {
      kind: "skip";
      reasonCode: "no_provider_registered" | "not_configured" | "unsupported_for_telephony";
      message: string;
      personaBinding?: "missing";
    };

export type TtsFallbackApiKeyResolver = (params: {
  provider: string;
  cfg: OpenClawConfig;
  providerConfig: SpeechProviderConfig;
  modelBaseUrl?: string;
}) => Promise<string | undefined>;

type TtsRequestSetupParams = {
  text: string;
  cfg: OpenClawConfig;
  prefsPath?: string;
  providerOverride?: TtsProvider;
  additionalProviderIds?: readonly string[];
  disableFallback?: boolean;
  isTalk?: boolean;
  agentId?: string;
  channelId?: string;
  accountId?: string;
};

type TtsRequestSetup = {
  chosenProvider?: TtsProvider;
  agentDir?: string;
  cfg: OpenClawConfig;
  config: ResolvedTtsConfig;
  persona?: ResolvedTtsPersona;
  providers: VoiceProviderCandidate[];
  providerRegistry: TtsProviderRegistry;
};

type AcquiredTtsRequest =
  | { error: string }
  | ({ setup: TtsRequestSetup } & Pick<
      Awaited<ReturnType<typeof acquirePluginCapabilityProviders<"speechProviders">>>,
      "run" | "release"
    >);

export async function acquireTtsRequest(
  params: TtsRequestSetupParams,
): Promise<AcquiredTtsRequest> {
  const cfg = selectLiveRuntimeConfig(params.cfg);
  const config = resolveTtsConfig(cfg, {
    agentId: params.agentId,
    channelId: params.channelId,
    accountId: params.accountId,
  });
  const prefsPath = params.prefsPath ?? (await resolveTtsPrefsPathAsync(config));
  if (params.text.length > config.maxTextLength) {
    return {
      error: `Text too long (${params.text.length} chars, max ${config.maxTextLength})`,
    };
  }
  const prefs = await readTtsPrefsAsync(prefsPath);
  const persona = resolveTtsPersonaFromPrefs(config, prefs);
  const queries = await acquirePluginCapabilityProviders({ key: "speechProviders", cfg });
  try {
    const setup = await queries.run(async () => {
      const catalog = queries.providers;
      const preferred = normalizeSpeechProviderId(prefs.tts?.provider);
      let preferredProvider = preferred;
      if (preferred) {
        const provider = await queries.resolveProvider({ providerId: preferred });
        preferredProvider =
          provider?.id ??
          buildCapabilityProviderIndex(await queries.resolveProviders({}), "aliases").get(preferred)
            ?.id ??
          preferred;
      }
      const overrideProvider = normalizeSpeechProviderId(params.providerOverride);
      const requestedInputs = [
        overrideProvider,
        !overrideProvider ? preferredProvider : undefined,
        !preferredProvider ? persona?.provider : undefined,
        !overrideProvider && !preferredProvider ? config.provider : undefined,
        ...catalog.map((provider) => provider.id),
      ];
      const providerIndex = buildCapabilityProviderIndex(
        await queries.resolveProviders({ cfg }),
        "canonical",
      );
      for (const providerId of params.additionalProviderIds ?? []) {
        const provider = await queries.resolveProvider({ providerId, cfg });
        const canonical = normalizeSpeechProviderId(provider?.id);
        if (
          provider &&
          canonical &&
          !providerIndex.has(canonical) &&
          resolveConfiguredSpeechVoiceModelRefs(cfg, [provider]).length > 0
        ) {
          providerIndex.set(canonical, provider);
        }
      }
      const providers = [...providerIndex.values()];
      const lookups = new Map<string, SpeechProviderPlugin | undefined>();
      const requested = new Set(
        [...requestedInputs, ...providers.map((provider) => provider.id)].flatMap((id) => {
          const normalized = normalizeSpeechProviderId(id);
          return normalized ? [normalized] : [];
        }),
      );
      for (const providerId of requested) {
        const provider = await queries.resolveProvider({ providerId, cfg });
        lookups.set(providerId, provider);
        const canonical = normalizeSpeechProviderId(provider?.id);
        if (canonical) {
          requested.add(canonical);
        }
      }
      const providerRegistry: TtsProviderRegistry = {
        ...createSpeechProviderRegistry({
          getProvider: (providerId) => lookups.get(providerId),
          listProviders: () => providers,
        }),
        runtimeConfig: cfg,
      };
      const userProvider =
        preferredProvider ??
        (await resolveTtsProviderAsync(config, prefsPath, providerRegistry, prefs));
      const provider =
        providerRegistry.canonicalizeSpeechProviderId(params.providerOverride, cfg) ?? userProvider;
      return {
        chosenProvider: resolveChosenTtsProvider(
          config,
          params.isTalk ? undefined : prefs,
          providerRegistry,
        ),
        agentDir: params.agentId ? resolveAgentDir(cfg, params.agentId) : undefined,
        cfg,
        config,
        persona,
        providers: params.disableFallback
          ? [resolvePrimaryTtsProviderCandidate(provider, cfg, providerRegistry)]
          : resolveTtsProviderCandidates(provider, cfg, providerRegistry),
        providerRegistry,
      };
    });
    return { setup, run: queries.run, release: queries.release };
  } catch (error) {
    return await finishCapabilityOperation<never>({ ok: false, error }, queries.release);
  }
}

export async function withOwnedTtsRequest<T>(
  params: TtsRequestSetupParams,
  run: (setup: TtsRequestSetup | { error: string }) => T | Promise<T>,
): Promise<T> {
  const acquired = await acquireTtsRequest(params);
  if ("error" in acquired) {
    return await run(acquired);
  }
  let outcome: Result<T, unknown>;
  try {
    outcome = { ok: true, value: await acquired.run(() => run(acquired.setup)) };
  } catch (error) {
    outcome = { ok: false, error };
  }
  return await finishCapabilityOperation(outcome, acquired.release);
}

type ReadySpeechProvider = Extract<TtsProviderReadyResolution, { kind: "ready" }>;
type TtsProviderOperation<TSynthesis> =
  | {
      kind: "ready";
      synthesize: (request: SpeechSynthesisRequest) => Promise<TSynthesis>;
      cleanupFailedProjection?: (synthesis: TSynthesis) => Promise<void>;
    }
  | {
      kind: "skip";
      reasonCode: TtsProviderAttempt["reasonCode"];
      message: string;
    };
type TtsProviderSuccess<TSynthesis> = {
  synthesis: TSynthesis;
  latencyMs: number;
  provider: string;
  providerModel?: string;
  providerVoice?: string;
  persona?: string;
  fallbackFrom?: string;
  attemptedProviders: string[];
  attempts: TtsProviderAttempt[];
};

export async function executeTtsProviderAttempts<TSynthesis, TResult>(params: {
  chosenProvider?: TtsProvider;
  agentDir?: string;
  cfg: OpenClawConfig;
  config: ResolvedTtsConfig;
  persona?: ResolvedTtsPersona;
  providers: VoiceProviderCandidate[];
  synthesisText: string;
  isTalk?: boolean;
  resolveFallbackApiKey?: TtsFallbackApiKeyResolver;
  providerOverrides?: Record<string, SpeechProviderOverrides>;
  timeoutMs?: number;
  signal?: AbortSignal;
  target: SpeechSynthesisTarget;
  logLabel: string;
  providerRegistry: TtsProviderRegistry;
  selectOperation: (params: {
    provider: TtsProvider;
    resolvedProvider: ReadySpeechProvider;
  }) => TtsProviderOperation<TSynthesis>;
  buildSuccess: (params: TtsProviderSuccess<TSynthesis>) => TResult;
}) {
  const { cfg, config, persona, providers } = params;
  const errors: string[] = [];
  const attemptedProviders: string[] = [];
  const attemptedVoiceModels = new Set<VoiceModelRef>();
  const attempts: TtsProviderAttempt[] = [];
  const primaryProvider = providers[0]?.provider;
  const recordSkipped = (
    provider: TtsProvider,
    skipped: Extract<TtsProviderOperation<TSynthesis>, { kind: "skip" }>,
    binding: Pick<TtsProviderAttempt, "personaBinding">,
  ) => {
    errors.push(skipped.message);
    attempts.push({
      provider,
      outcome: "skipped",
      reasonCode: skipped.reasonCode,
      persona: persona?.id,
      ...binding,
      error: skipped.message,
    });
    logVerbose(`${params.logLabel}: provider ${provider} skipped (${skipped.message})`);
  };
  logVerbose(
    `${params.logLabel}: starting with provider ${primaryProvider}, fallbacks: ${
      providers
        .slice(1)
        .map((entry) => entry.provider)
        .join(", ") || "none"
    }`,
  );

  for (const [attemptIndex, { provider, voiceModel }] of providers.entries()) {
    params.signal?.throwIfAborted();
    if (voiceModel && attemptedVoiceModels.has(voiceModel)) {
      continue;
    }
    const isModelFallback = attemptedProviders.includes(provider);
    attemptedProviders.push(provider);
    const providerStart = Date.now();
    try {
      const providerRegistry = params.providerRegistry;
      const target = params.target;
      const resolveReadyProvider = async (): Promise<TtsProviderReadyResolution> => {
        const candidateProvider = providerRegistry.getSpeechProvider(provider, cfg);
        if (!candidateProvider) {
          return {
            kind: "skip",
            reasonCode: "no_provider_registered",
            message: `${provider}: no provider registered`,
          };
        }
        const { providerConfig, voiceModelApplied } = getResolvedSpeechProviderConfigForVoiceModel({
          config,
          provider: candidateProvider,
          cfg,
          voiceModel,
          isModelFallback,
          registry: providerRegistry,
          onConfigError: (applied) => {
            if (voiceModel && applied) {
              attemptedVoiceModels.add(voiceModel);
            }
          },
        });
        const merged = mergeProviderConfigWithPersona({
          providerConfig,
          persona,
          provider: candidateProvider,
          isModelFallback,
        });
        const modelIsOverridden =
          !isModelFallback &&
          ["model", "modelId"].some(
            (key) =>
              normalizeOptionalString(providerConfig[key]) !== undefined &&
              (Object.hasOwn(merged.personaProviderConfig ?? {}, key) ||
                normalizeOptionalString(params.providerOverrides?.[candidateProvider.id]?.[key]) !==
                  undefined),
          );
        if (voiceModel && voiceModelApplied && !modelIsOverridden) {
          attemptedVoiceModels.add(voiceModel);
        }
        if (persona?.fallbackPolicy === "fail" && merged.personaBinding === "missing") {
          return {
            kind: "skip",
            reasonCode: "not_configured",
            message: `${provider}: persona ${persona.id} has no provider binding`,
            personaBinding: "missing",
          };
        }
        const context = {
          cfg,
          agentDir: params.agentDir,
          selectedExplicitly: candidateProvider.id === params.chosenProvider,
          providerConfig: merged.providerConfig,
          timeoutMs: resolveSpeechProviderTimeoutMs({ config, provider: candidateProvider }),
        };
        const resolveProviderConfig = (rawProviderConfig: SpeechProviderConfig) => ({
          ...rawProviderConfig,
          ...candidateProvider.resolveConfig?.({
            cfg,
            rawConfig: {
              ...config.rawConfig,
              [candidateProvider.id]: rawProviderConfig,
              providers: {
                ...asNonArrayRecord(config.rawConfig?.providers),
                [candidateProvider.id]: rawProviderConfig,
              },
            },
            timeoutMs: context.timeoutMs,
          }),
        });
        if (
          params.resolveFallbackApiKey &&
          voiceModel &&
          provider !== primaryProvider &&
          candidateProvider.resolveConfig
        ) {
          context.providerConfig = resolveProviderConfig(context.providerConfig);
        }
        const isConfigured = () =>
          candidateProvider.isConfiguredAsync
            ? candidateProvider.isConfiguredAsync(context)
            : candidateProvider.isConfigured(context);
        let configured = await isConfigured();
        if (
          !configured &&
          voiceModel &&
          provider !== primaryProvider &&
          params.resolveFallbackApiKey
        ) {
          const raw = resolveSpeechProviderRawConfig({
            rawConfig: config.rawConfig,
            providerId: candidateProvider.id,
            provider: candidateProvider,
            cfg,
          }).providerConfig;
          const explicitConfig = { ...raw, ...merged.personaProviderConfig };
          if (!Object.hasOwn(explicitConfig, "apiKey")) {
            params.signal?.throwIfAborted();
            const modelConfig = resolveMergedModelProviderConfig(cfg, candidateProvider.id);
            let modelBaseUrl: string | undefined;
            if (modelConfig?.baseUrl && candidateProvider.resolveConfig) {
              const inherited = resolveProviderConfig({
                ...context.providerConfig,
                baseUrl: undefined,
              });
              const explicit = resolveProviderConfig({
                ...context.providerConfig,
                baseUrl: modelConfig.baseUrl,
              });
              const inheritedBaseUrl = normalizeOptionalString(inherited.baseUrl);
              if (inheritedBaseUrl === normalizeOptionalString(explicit.baseUrl)) {
                modelBaseUrl = inheritedBaseUrl;
              }
            }
            const apiKey = await params.resolveFallbackApiKey({
              provider: candidateProvider.id,
              cfg,
              providerConfig: context.providerConfig,
              ...(modelBaseUrl ? { modelBaseUrl } : {}),
            });
            params.signal?.throwIfAborted();
            if (apiKey) {
              if (!isNonSecretApiKeyMarker(apiKey) && !looksLikeSecretSentinel(apiKey)) {
                registerSecretValueForRedaction(apiKey);
              }
              context.providerConfig = { ...context.providerConfig, apiKey };
              configured = await isConfigured();
            }
          }
        }
        if (!configured) {
          return {
            kind: "skip",
            reasonCode: "not_configured",
            message: `${provider}: not configured`,
          };
        }
        if (target === "telephony" && !candidateProvider.synthesizeTelephony) {
          return {
            kind: "skip",
            reasonCode: "unsupported_for_telephony",
            message: `${provider}: unsupported for telephony`,
          };
        }
        return {
          kind: "ready",
          provider: candidateProvider,
          providerConfig: context.providerConfig,
          personaProviderConfig: merged.personaProviderConfig,
          synthesisPersona:
            persona?.fallbackPolicy === "provider-defaults" && merged.personaBinding === "missing"
              ? undefined
              : persona,
          personaBinding: merged.personaBinding,
        };
      };
      const resolvedProvider = await resolveReadyProvider();
      params.signal?.throwIfAborted();
      if (resolvedProvider.kind === "skip") {
        recordSkipped(
          provider,
          resolvedProvider,
          resolvedProvider.personaBinding
            ? { personaBinding: resolvedProvider.personaBinding }
            : {},
        );
        continue;
      }

      const operation = params.selectOperation({ provider, resolvedProvider });
      if (operation.kind === "skip") {
        recordSkipped(provider, operation, { personaBinding: resolvedProvider.personaBinding });
        continue;
      }

      const timeoutMs = resolveSpeechProviderTimeoutMs({
        timeoutMs: params.timeoutMs ?? voiceModel?.timeoutMs,
        config,
        provider: resolvedProvider.provider,
      });
      const request: SpeechProviderPrepareSynthesisContext = {
        text: params.synthesisText,
        cfg,
        providerConfig: resolvedProvider.providerConfig,
        providerOverrides: params.providerOverrides?.[resolvedProvider.provider.id],
        isTalk: params.isTalk,
        persona: resolvedProvider.synthesisPersona,
        personaProviderConfig: resolvedProvider.personaProviderConfig,
        target: params.target,
        timeoutMs,
        signal: params.signal,
      };
      if (isModelFallback && request.providerOverrides) {
        const { model: _model, modelId: _modelId, ...rest } = request.providerOverrides;
        request.providerOverrides = rest;
      }
      const overrides = await resolvedProvider.provider.prepareSynthesis?.({ ...request });
      params.signal?.throwIfAborted();
      const prepared = {
        text: overrides?.text ?? request.text,
        providerConfig: overrides?.providerConfig
          ? { ...request.providerConfig, ...overrides.providerConfig }
          : request.providerConfig,
        providerOverrides: overrides?.providerOverrides
          ? { ...request.providerOverrides, ...overrides.providerOverrides }
          : request.providerOverrides,
      };
      const synthesis = await operation.synthesize({
        text: prepared.text,
        cfg,
        agentDir: params.agentDir,
        selectedExplicitly: resolvedProvider.provider.id === params.chosenProvider,
        providerConfig: prepared.providerConfig,
        target: params.target,
        providerOverrides: prepared.providerOverrides,
        timeoutMs,
        signal: params.signal,
      });
      try {
        params.signal?.throwIfAborted();
        const latencyMs = Date.now() - providerStart;
        attempts.push({
          provider,
          outcome: "success",
          reasonCode: "success",
          persona: persona?.id,
          personaBinding: resolvedProvider.personaBinding,
          latencyMs,
        });
        return params.buildSuccess({
          synthesis,
          latencyMs,
          provider,
          providerModel: resolveTtsResultDetail(prepared, ["modelId", "model"]),
          providerVoice: resolveTtsResultDetail(prepared, [
            "speakerVoiceId",
            "speakerVoice",
            "voiceId",
            "voiceName",
            "voice",
          ]),
          persona: persona?.id,
          fallbackFrom: provider !== primaryProvider ? primaryProvider : undefined,
          attemptedProviders,
          attempts,
        });
      } catch (error) {
        return await throwTtsProjectionError(error, () =>
          operation.cleanupFailedProjection?.(synthesis),
        );
      }
    } catch (err) {
      params.signal?.throwIfAborted();
      const errorMsg = formatTtsProviderError(provider, err);
      const reasonCode = isTtsTimeoutError(err) ? "timeout" : "provider_error";
      const latencyMs = Date.now() - providerStart;
      errors.push(errorMsg);
      attempts.push({
        provider,
        outcome: "failed",
        reasonCode,
        latencyMs,
        persona: persona?.id,
        personaBinding:
          resolvePersonaProviderConfig(
            persona,
            params.providerRegistry.getSpeechProvider(provider, cfg) ?? { id: provider },
          ) != null
            ? "applied"
            : persona
              ? "missing"
              : "none",
        error: errorMsg,
      });
      const hasFallbacks = providers
        .slice(attemptIndex + 1)
        .some((entry) => !entry.voiceModel || !attemptedVoiceModels.has(entry.voiceModel));
      logVerbose(
        `${params.logLabel}: ${provider === primaryProvider ? "primary provider " : ""}${provider} failed (${reasonCode})${hasFallbacks ? "; trying fallback providers." : "; no fallback providers remain."}`,
      );
    }
  }

  return {
    success: false as const,
    error: `TTS conversion failed: ${errors.join("; ") || "no providers available"}`,
    attemptedProviders,
    attempts,
    persona: persona?.id,
  };
}

function resolveTtsResultDetail(
  prepared: Pick<SpeechSynthesisRequest, "providerConfig" | "providerOverrides">,
  keys: readonly string[],
): string | undefined {
  for (const config of [prepared.providerOverrides, prepared.providerConfig]) {
    const value = config ? readTrimmedStringAlias(config, keys) : undefined;
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}
