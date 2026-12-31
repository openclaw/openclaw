import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { clampTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  buildCapabilityProviderDefaultRefs,
  resolveCapabilityModelRefForProviders,
  type CapabilityModelRef as ParsedProviderModelRef,
  type CapabilityModelProviderCandidate,
} from "../../packages/media-generation-core/src/capability-model-ref.js";
import { parseGenerationModelRef } from "../../packages/media-generation-core/src/model-ref.js";
import {
  assertOperatorModelAllowed,
  type AdmittedRunOperatorAuthority,
} from "../agents/admitted-run-context.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { DEFAULT_PROVIDER } from "../agents/defaults.js";
import {
  describeFailoverError,
  FailoverError,
  hasRecordedModelFallbackStop,
  isFailoverError,
} from "../agents/failover-error.js";
import {
  describeProviderAuthFailureProvenance,
  withObservedProviderAuthResolution,
  type ObservedProviderAuthResolution,
} from "../agents/model-auth-failure-provenance.js";
import type { FallbackAttempt } from "../agents/model-fallback.types.js";
import { resolveConfiguredModelRef } from "../agents/model-selection-shared.js";
import { isOperatorModelAliasDenied } from "../agents/operator-model-policy.js";
import { ProviderHttpError, readProviderHttpRejection } from "../agents/provider-http-errors.js";
import {
  resolveAgentModelFallbackValues,
  resolveAgentModelPrimaryValue,
} from "../config/model-input.js";
import type { AgentModelConfig } from "../config/types.agents-shared.js";
import type { OpenClawConfig } from "../config/types.js";
import { formatErrorMessage, toErrorObject } from "../infra/errors.js";
import {
  isProviderApiKeyConfigured,
  isProviderApiKeyConfiguredAsync,
} from "../plugins/provider-auth-availability.js";
import { warnPluginSdkDeprecation } from "../plugins/sdk-deprecation.js";
import { getProviderEnvVarsCore } from "../secrets/provider-env-vars.js";

function isProviderHttpAuthError(error: unknown): boolean {
  if (isFailoverError(error)) {
    const described = describeFailoverError(error);
    if (
      described?.reason === "auth" ||
      described?.reason === "auth_permanent" ||
      described?.status === 401 ||
      described?.status === 403
    ) {
      return true;
    }
  }
  if (error instanceof ProviderHttpError) {
    return error.status === 401 || error.status === 403;
  }
  if (typeof error === "object" && error !== null) {
    const status =
      "status" in error && typeof error.status === "number"
        ? error.status
        : "statusCode" in error && typeof error.statusCode === "number"
          ? error.statusCode
          : undefined;
    if (status === 401 || status === 403) {
      return true;
    }
  }
  return false;
}

async function enrichAuthFailureError(params: {
  error: unknown;
  provider: string;
  cfg: OpenClawConfig;
  agentDir?: string;
  authStore?: AuthProfileStore;
  observedAuth?: ObservedProviderAuthResolution;
}): Promise<unknown> {
  if (hasRecordedModelFallbackStop(params.error) || !isProviderHttpAuthError(params.error)) {
    return params.error;
  }
  const provenance = await describeProviderAuthFailureProvenance({
    provider: params.provider,
    cfg: params.cfg,
    agentDir: params.agentDir,
    authStore: params.authStore,
    observedAuth: params.observedAuth,
  }).catch(() => undefined);
  if (!provenance) {
    return params.error;
  }
  const baseMessage = formatErrorMessage(params.error);
  if (baseMessage.includes(provenance)) {
    return params.error;
  }
  const enrichedMessage = `${baseMessage} (${provenance})`;
  if (isFailoverError(params.error)) {
    return new FailoverError(enrichedMessage, {
      reason: params.error.reason,
      provider: params.error.provider,
      model: params.error.model,
      profileId: params.error.profileId,
      status: params.error.status,
      code: params.error.code,
      cause: params.error,
    });
  }
  if (params.error instanceof ProviderHttpError) {
    return new ProviderHttpError(enrichedMessage, {
      status: params.error.status,
      code: params.error.code,
      type: params.error.errorType,
      body: params.error.errorBody,
      requestId: params.error.requestId,
      retryAfterMs: params.error.retryAfterMs,
    });
  }
  return new Error(enrichedMessage, {
    cause: params.error instanceof Error ? params.error : undefined,
  });
}

function buildCapabilityCandidateFailure(
  candidate: ParsedProviderModelRef,
  error: unknown,
): FallbackAttempt {
  const described = isFailoverError(error) ? describeFailoverError(error) : undefined;
  return {
    provider: candidate.provider,
    model: candidate.model,
    error: described?.message ?? formatErrorMessage(error),
    reason: described?.reason,
    status: described?.status,
    code: described?.code,
  };
}

function rejectedDefaultModel(error: unknown, model: string): boolean {
  if (!(error instanceof ProviderHttpError) || (error.status !== 400 && error.status !== 404)) {
    return false;
  }
  if (
    error.errorType &&
    !["invalid_request_error", "not_found_error", "model_not_found"].includes(error.errorType)
  ) {
    return false;
  }
  const missingModel = error.code === "model_not_found";
  const rejection = readProviderHttpRejection(error);
  if (!rejection) {
    return missingModel;
  }
  if (
    (!missingModel && error.code && error.code !== String(error.status)) ||
    (rejection.numericCode !== undefined && rejection.numericCode !== error.status)
  ) {
    return false;
  }
  if (
    missingModel &&
    /^(?:the )?(?:requested )?model (?:does not exist|(?:was )?not found|(?:is )?unavailable)[.!]?$/i.test(
      rejection.message,
    )
  ) {
    return true;
  }
  const match =
    /^(?:the )?model ["'`]?([^"'` ]+)["'`]? (does not exist|(?:was )?not found|is unavailable)[.!]?$/i.exec(
      rejection.message,
    );
  return match?.[1] === model && (missingModel || match[2]?.toLowerCase() !== "is unavailable");
}

type PreparedMediaGenerationCandidate<TResult> =
  | string
  | ((attempts: FallbackAttempt[]) => Promise<TResult>);

export async function runMediaGenerationCandidates<
  TProvider extends CapabilityModelProviderCandidate,
  TResult,
>(params: {
  request: {
    cfg: OpenClawConfig;
    agentDir?: string;
    authStore?: AuthProfileStore;
    modelOverride?: string;
    autoProviderFallback?: boolean;
    implicitModel?: boolean;
  };
  capability: "image" | "music" | "video";
  listProviders: (cfg?: OpenClawConfig) => CapabilityProviderCandidate[];
  getProviderEnvVars?: typeof getProviderEnvVarsCore;
  getProvider: (providerId: string) => TProvider | undefined;
  resolveModelAlias?: (provider: TProvider, model: string) => string;
  resolveLegacyDefault?: (provider: TProvider, model: string) => string | undefined;
  prepareCandidate: (
    candidate: ParsedProviderModelRef,
    provider: TProvider,
  ) =>
    | PreparedMediaGenerationCandidate<TResult>
    | Promise<PreparedMediaGenerationCandidate<TResult>>;
  onFailure?: (attempt: FallbackAttempt) => void;
  operatorAuthority?: AdmittedRunOperatorAuthority;
}): Promise<TResult> {
  const modelConfig = params.request.cfg.agents?.defaults?.mediaModels?.[params.capability];
  const resolveAlias = params.resolveModelAlias;
  const resolved = new Map<string, TProvider>();
  const getProvider = (id: string) => {
    const provider = resolved.get(id) ?? params.getProvider(id);
    if (
      provider &&
      resolveAlias &&
      "resolveModelAlias" in provider &&
      typeof provider.resolveModelAlias === "function"
    ) {
      resolved.set(provider.id, provider);
    }
    return provider;
  };
  const selection = await resolveCandidatesWithOrigin({
    ...params.request,
    modelConfig,
    resolveModelAlias: resolveAlias
      ? (candidate) => {
          const provider = getProvider(candidate.provider);
          return provider ? resolveAlias(provider, candidate.model) : candidate.model;
        }
      : undefined,
    parseModelRef: (raw) => {
      const ref = parseGenerationModelRef(raw);
      if (!ref || !resolveAlias) {
        return ref;
      }
      const provider = getProvider(ref.provider);
      return provider && resolved.has(provider.id)
        ? { provider: provider.id, model: ref.model }
        : ref;
    },
    capability: params.capability,
    listProviders: params.listProviders,
  });
  let { candidates } = selection;
  if (candidates.length === 0) {
    throw new Error(
      buildNoCapabilityModelConfiguredMessage({
        capabilityLabel: `${params.capability}-generation`,
        modelConfigKey: `mediaModels.${params.capability}`,
        providers: params.listProviders(params.request.cfg),
        fallbackSampleRef:
          params.capability === "music" ? "google/lyria-3-clip-preview" : undefined,
        getProviderEnvVars: params.getProviderEnvVars,
      }),
    );
  }
  const generatedConfig =
    params.request.implicitModel && !normalizeOptionalString(params.request.modelOverride);
  const automatic = new Set(candidates.slice(generatedConfig ? 0 : selection.configuredCount));
  const policy = params.operatorAuthority?.modelPolicy;
  const deniedAlias = (candidate: ParsedProviderModelRef) => {
    const provider = resolved.get(candidate.provider);
    if (!policy || !resolveAlias || !provider) {
      return false;
    }
    const denied = (model: string) =>
      (model !== candidate.model &&
        isOperatorModelAliasDenied(policy, { provider: provider.id, model })) ||
      provider.aliases?.some((alias) =>
        isOperatorModelAliasDenied(policy, { provider: alias, model }),
      );
    return (
      denied(candidate.model) ||
      provider.models?.some(
        (model) =>
          model !== candidate.model &&
          resolveAlias(provider, model) === candidate.model &&
          denied(model),
      )
    );
  };
  const allowedLegacyDefault = (
    candidate: ParsedProviderModelRef,
    provider: TProvider | undefined,
  ) => {
    if (!automatic.has(candidate) || !provider) {
      return undefined;
    }
    const model = params.resolveLegacyDefault?.(provider, candidate.model);
    if (
      !model ||
      candidates.some((entry) => entry.provider === candidate.provider && entry.model === model)
    ) {
      return undefined;
    }
    const legacy = { provider: candidate.provider, model };
    return !policy ||
      (!deniedAlias(legacy) && policy.allows({ ...legacy, configuredDefault: true }))
      ? legacy
      : undefined;
  };
  if (policy) {
    const configuredDefault = !normalizeOptionalString(params.request.modelOverride);
    candidates = candidates.flatMap((candidate) => {
      if (deniedAlias(candidate)) {
        return [];
      }
      if (policy.allows({ ...candidate, configuredDefault })) {
        return [candidate];
      }
      const legacy =
        automatic.has(candidate) && params.resolveLegacyDefault
          ? allowedLegacyDefault(candidate, getProvider(candidate.provider))
          : undefined;
      return legacy ? [legacy] : [];
    });
    assertOperatorModelAllowed(
      params.operatorAuthority,
      candidates[0] && { ...candidates[0], configuredDefault },
    );
  }
  const attempts: FallbackAttempt[] = [];
  let lastError: unknown;
  for (const [index, candidate] of candidates.entries()) {
    const provider = getProvider(candidate.provider);
    const preparation = provider
      ? params.prepareCandidate(candidate, provider)
      : `No ${params.capability}-generation provider registered for ${candidate.provider}`;
    const prepared = preparation instanceof Promise ? await preparation : preparation;
    if (typeof prepared === "string") {
      const attempt =
        provider && params.capability !== "video"
          ? buildCapabilityCandidateFailure(candidate, prepared)
          : { provider: candidate.provider, model: candidate.model, error: prepared };
      attempts.push(attempt);
      lastError = new Error(prepared);
      if (!provider && params.capability === "image") {
        params.onFailure?.(attempt);
      }
      continue;
    }
    try {
      return await withObservedProviderAuthResolution(
        () => prepared(attempts),
        async (error, observedAuth) =>
          await enrichAuthFailureError({
            error,
            provider: candidate.provider,
            cfg: params.request.cfg,
            agentDir: params.request.agentDir,
            authStore: params.request.authStore,
            observedAuth,
          }),
      );
    } catch (error) {
      if (hasRecordedModelFallbackStop(error)) {
        throw error;
      }
      lastError = error;
      const attempt = buildCapabilityCandidateFailure(candidate, error);
      attempts.push(attempt);
      params.onFailure?.(attempt);
      if (automatic.has(candidate) && provider && rejectedDefaultModel(error, candidate.model)) {
        const legacy = allowedLegacyDefault(candidate, provider);
        if (legacy) {
          candidates.splice(index + 1, 0, legacy);
        }
      }
    }
  }
  return throwCapabilityGenerationFailure({
    capabilityLabel: `${params.capability} generation`,
    attempts,
    lastError,
  });
}

export function resolveReferenceImageCapabilityError(params: {
  candidateRef: string;
  inputImageCount: number;
  edit?: { enabled: boolean; maxInputImages?: number };
}): string | undefined {
  if (params.inputImageCount === 0) {
    return undefined;
  }
  if (!params.edit?.enabled) {
    return `${params.candidateRef} does not support reference-image edit inputs`;
  }
  const maxInputImages = params.edit.maxInputImages ?? 10;
  return params.inputImageCount > maxInputImages
    ? `${params.candidateRef} supports at most ${maxInputImages} reference image${maxInputImages === 1 ? "" : "s"}, ${params.inputImageCount} requested`
    : undefined;
}

function resolveMediaProviderDefaultTimeoutMs(timeoutMs: number | undefined): number | undefined {
  return typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? clampTimerTimeoutMs(timeoutMs)
    : undefined;
}

export function resolveMediaProviderRequestTimeoutMs(params: {
  timeoutMs?: number;
  providerDefaultTimeoutMs?: number;
}): number | undefined {
  return (
    resolveMediaProviderDefaultTimeoutMs(params.timeoutMs) ??
    resolveMediaProviderDefaultTimeoutMs(params.providerDefaultTimeoutMs)
  );
}

type CapabilityProviderCandidate = CapabilityModelProviderCandidate & {
  /** @deprecated Implement isConfiguredAsync so credential reads use the worker. Final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
  isConfigured?: (ctx: { cfg?: OpenClawConfig; agentDir?: string }) => boolean;
  isConfiguredAsync?: (ctx: { cfg?: OpenClawConfig; agentDir?: string }) => Promise<boolean>;
};

type CapabilityFallbackParams = {
  cfg: OpenClawConfig;
  agentDir?: string;
  listProviders: (cfg?: OpenClawConfig) => CapabilityProviderCandidate[];
};

function buildAutoCapabilityFallbackRefs(
  params: CapabilityFallbackParams,
  configuredProviders: CapabilityProviderCandidate[],
): string[] {
  return buildCapabilityProviderDefaultRefs({
    providers: configuredProviders,
    preferredProvider: resolveConfiguredModelRef({
      cfg: params.cfg,
      defaultProvider: DEFAULT_PROVIDER,
    })?.provider,
    normalizeProviderId,
  });
}

type CapabilityModelCandidatesParams = {
  cfg: OpenClawConfig;
  modelConfig: AgentModelConfig | undefined;
  resolveModelAlias?: (candidate: ParsedProviderModelRef) => string;
  modelOverride?: string;
  parseModelRef: (raw: string | undefined) => ParsedProviderModelRef | null;
  agentDir?: string;
  listProviders?: (cfg?: OpenClawConfig) => CapabilityProviderCandidate[];
  autoProviderFallback?: boolean;
  capability?: "image" | "music" | "video";
};

function prepareCapabilityModelCandidates(params: CapabilityModelCandidatesParams): {
  candidates: ParsedProviderModelRef[];
  fallbackParams?: CapabilityFallbackParams;
  add: (raw: string, useProviderMetadata: boolean) => void;
} {
  const candidates: ParsedProviderModelRef[] = [];
  const seen = new Set<string>();
  let providers: CapabilityProviderCandidate[] | undefined;
  const getProviders = (): CapabilityProviderCandidate[] => {
    providers ??= params.listProviders?.(params.cfg) ?? [];
    return providers;
  };
  const resolveCandidate = (raw: string | undefined, useProviderMetadata: boolean) => {
    const trimmed = normalizeOptionalString(raw);
    if (!trimmed) {
      return null;
    }
    const candidate = !useProviderMetadata
      ? params.parseModelRef(raw)
      : resolveCapabilityModelRefForProviders({
          raw: trimmed,
          requireUniqueProvider: params.capability === "video",
          providers: getProviders(),
          parseModelRef: params.parseModelRef,
        });
    return candidate && params.resolveModelAlias
      ? { ...candidate, model: params.resolveModelAlias(candidate) }
      : candidate;
  };
  const add = (raw: string | undefined, useProviderMetadata: boolean) => {
    const candidate = resolveCandidate(raw, useProviderMetadata);
    if (!candidate) {
      const name = normalizeOptionalString(raw);
      if (params.capability === "video" && name) {
        throw new Error(
          `Unknown configured model: ${name}. Use a provider/model reference or a model listed by a provider.`,
        );
      }
      return;
    }
    const key = `${candidate.provider}/${candidate.model}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    candidates.push(candidate);
  };

  const override = resolveCandidate(params.modelOverride, true);
  if (override) {
    return { candidates: [override], add };
  }
  if (normalizeOptionalString(params.modelOverride)) {
    throw new Error(
      `Unknown model override: ${params.modelOverride}. Use a provider/model reference or a model listed by a provider.`,
    );
  }

  const primary = resolveAgentModelPrimaryValue(params.modelConfig);
  const fallbacks = resolveAgentModelFallbackValues(params.modelConfig);
  const video = params.capability === "video";
  const resolveNames = video || params.autoProviderFallback !== false;
  add(primary, resolveNames);
  for (const fallback of fallbacks) {
    add(fallback, resolveNames);
  }
  const allowAuto = params.autoProviderFallback ?? (!video || candidates.length === 0);
  return {
    candidates,
    add,
    fallbackParams:
      allowAuto && params.listProviders
        ? { cfg: params.cfg, agentDir: params.agentDir, listProviders: () => getProviders() }
        : undefined,
  };
}

/** @deprecated Use resolveCapabilityModelCandidatesAsync for worker-backed credential reads. Final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
export function resolveCapabilityModelCandidates(
  params: CapabilityModelCandidatesParams,
): ParsedProviderModelRef[] {
  warnPluginSdkDeprecation({
    family: "provider-selection",
    method: "resolveCapabilityModelCandidates",
    replacement: "await resolveCapabilityModelCandidatesAsync()",
  });
  const prepared = prepareCapabilityModelCandidates(params);
  const fallbackParams = prepared.fallbackParams;
  if (fallbackParams) {
    const configuredProviders: CapabilityProviderCandidate[] = [];
    for (const provider of fallbackParams.listProviders(params.cfg)) {
      if (!isAutoCapabilityFallbackCandidate(provider, configuredProviders)) {
        continue;
      }
      const configured = provider.isConfigured
        ? provider.isConfigured({ cfg: params.cfg, agentDir: params.agentDir })
        : isProviderApiKeyConfigured({
            provider: provider.id,
            cfg: params.cfg,
            agentDir: params.agentDir,
          });
      if (configured) {
        configuredProviders.push(provider);
      }
    }
    for (const ref of buildAutoCapabilityFallbackRefs(fallbackParams, configuredProviders)) {
      prepared.add(ref, false);
    }
  }
  return prepared.candidates;
}

function isAutoCapabilityFallbackCandidate(
  provider: CapabilityProviderCandidate,
  configuredProviders: CapabilityProviderCandidate[],
): boolean {
  const id = normalizeOptionalString(provider.id);
  return Boolean(
    id &&
    normalizeOptionalString(provider.defaultModel) &&
    !configuredProviders.some((configured) => normalizeOptionalString(configured.id) === id),
  );
}

export async function resolveCapabilityModelCandidatesAsync(
  params: CapabilityModelCandidatesParams,
): Promise<ParsedProviderModelRef[]> {
  return (await resolveCandidatesWithOrigin(params)).candidates;
}

async function resolveCandidatesWithOrigin(params: CapabilityModelCandidatesParams) {
  const prepared = prepareCapabilityModelCandidates(params);
  const configuredCount = prepared.candidates.length;
  const fallbackParams = prepared.fallbackParams;
  if (fallbackParams) {
    const configuredProviders: CapabilityProviderCandidate[] = [];
    for (const provider of fallbackParams.listProviders(params.cfg)) {
      if (!isAutoCapabilityFallbackCandidate(provider, configuredProviders)) {
        continue;
      }
      const ctx = { cfg: params.cfg, agentDir: params.agentDir };
      if (!provider.isConfiguredAsync && provider.isConfigured) {
        warnPluginSdkDeprecation({
          family: "provider-sync-configuration",
          method: "media provider isConfigured",
          replacement: "isConfiguredAsync",
        });
      }
      const configured = provider.isConfiguredAsync
        ? await provider.isConfiguredAsync(ctx)
        : provider.isConfigured
          ? provider.isConfigured(ctx)
          : await isProviderApiKeyConfiguredAsync({ provider: provider.id, ...ctx });
      if (configured) {
        configuredProviders.push(provider);
      }
    }
    for (const ref of buildAutoCapabilityFallbackRefs(fallbackParams, configuredProviders)) {
      prepared.add(ref, false);
    }
  }
  return { candidates: prepared.candidates, configuredCount };
}

export function throwCapabilityGenerationFailure(params: {
  capabilityLabel: string;
  attempts: FallbackAttempt[];
  lastError: unknown;
}): never {
  if (params.attempts.length <= 1 && params.lastError) {
    throw toErrorObject(params.lastError, "Non-Error thrown");
  }
  const summary = formatCapabilityFailureAttempts(params.attempts);
  throw new Error(
    `All ${params.capabilityLabel} models failed (${params.attempts.length}): ${summary}`,
    {
      cause: params.lastError instanceof Error ? params.lastError : undefined,
    },
  );
}

function formatCapabilityFailureAttempts(attempts: FallbackAttempt[]): string {
  if (attempts.length === 0) {
    return "unknown";
  }
  const failures: string[] = [];
  const aborted: string[] = [];
  for (const attempt of attempts) {
    const ref = `${attempt.provider}/${attempt.model}`;
    const message = attempt.error.trim().toLowerCase();
    if (message.includes("operation was aborted") || message.includes("request was aborted")) {
      aborted.push(ref);
    } else {
      failures.push(`${ref}: ${attempt.error}`);
    }
  }
  if (aborted.length) {
    failures.push(
      `${aborted.length} fallback(s) aborted after the request was cancelled or timed out: ${aborted.join(", ")}`,
    );
  }
  return failures.join(" | ");
}

export function buildNoCapabilityModelConfiguredMessage(params: {
  capabilityLabel: string;
  modelConfigKey: string;
  providers: Array<{ id: string; defaultModel?: string | null }>;
  fallbackSampleRef?: string;
  getProviderEnvVars?: typeof getProviderEnvVarsCore;
}): string {
  const getProviderEnvVars = params.getProviderEnvVars ?? getProviderEnvVarsCore;
  const sampleModel = params.providers.find(
    (provider) =>
      normalizeOptionalString(provider.id) && normalizeOptionalString(provider.defaultModel),
  );
  const sampleRef = sampleModel
    ? `${sampleModel.id}/${sampleModel.defaultModel}`
    : (params.fallbackSampleRef ?? "<provider>/<model>");
  const authHints = params.providers
    .flatMap((provider) => {
      const envVars = getProviderEnvVars(provider.id);
      if (envVars.length === 0) {
        return [];
      }
      return [`${provider.id}: ${envVars.join(" / ")}`];
    })
    .slice(0, 3);
  return [
    `No ${params.capabilityLabel} model configured. Set agents.defaults.${params.modelConfigKey}.primary to a provider/model like "${sampleRef}".`,
    authHints.length > 0
      ? `If you want a specific provider, also configure that provider's auth/API key first (${authHints.join("; ")}).`
      : "If you want a specific provider, also configure that provider's auth/API key first.",
  ].join(" ");
}
