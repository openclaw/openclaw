import { resolveAgentConfig } from "openclaw/plugin-sdk/agent-scope-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { ProviderPlugin } from "openclaw/plugin-sdk/plugin-entry";
import { resolveMergedModelProviderConfig } from "openclaw/plugin-sdk/provider-catalog-shared";
import { normalizeOpenRouterApiModelId } from "./models.js";

type OpenRouterModelParamsContext = { config?: OpenClawConfig; agentId?: string; modelId: string };
type OpenRouterTransportContext = Parameters<
  NonNullable<ProviderPlugin["extraParamsForTransport"]>
>[0];

const BLOCKED_RECORD_KEYS = new Set(["__proto__", "prototype", "constructor"]);

function sanitizeJsonLikeValue(value: unknown): unknown {
  if (value === undefined) {
    return undefined;
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeJsonLikeValue).filter((entry) => entry !== undefined);
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  return sanitizeRecord(value as Record<string, unknown>);
}

function sanitizeRecord(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, entry]) => !BLOCKED_RECORD_KEYS.has(key) && entry !== undefined)
      .map(([key, entry]) => [key, sanitizeJsonLikeValue(entry)]),
  );
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const sanitized = sanitizeRecord(value as Record<string, unknown>);
  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

function mergeOpenRouterParams(
  ...sources: (Record<string, unknown> | undefined)[]
): Record<string, unknown> {
  const merged = Object.fromEntries(sources.flatMap((source) => Object.entries(source ?? {})));
  // Fusion reads config before host request preparation. Use the same layer order here
  // and when adding provider/model defaults to the prepared transport parameters.
  for (const [key, alias] of [
    ["extra_body", "extraBody"],
    ["chat_template_kwargs", "chatTemplateKwargs"],
  ] as const) {
    if (!Object.hasOwn(merged, alias)) {
      continue;
    }
    const owner = sources.findLast((s) => s && (Object.hasOwn(s, key) || Object.hasOwn(s, alias)));
    if (owner && !Object.hasOwn(owner, key)) {
      merged[key] = owner[alias];
    }
    delete merged[alias];
  }
  const provider = mergeOpenRouterProviderRouting(...sources);
  if (provider) {
    merged.provider = provider;
  }
  return merged;
}

function mergeOpenRouterProviderRouting(
  ...sources: (Record<string, unknown> | undefined)[]
): Record<string, unknown> | undefined {
  const merged = Object.fromEntries(
    sources.flatMap((source) => Object.entries(readRecord(source?.provider) ?? {})),
  );
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export function resolveOpenRouterExtraParamsForTransport(
  ctx: Pick<OpenRouterTransportContext, "config" | "provider" | "extraParams"> & {
    model?: Pick<NonNullable<OpenRouterTransportContext["model"]>, "params">;
  },
): { patch?: Record<string, unknown> } | undefined {
  const providerConfigParams = readRecord(
    resolveMergedModelProviderConfig(ctx.config, ctx.provider)?.params,
  );
  const modelParams = readRecord(ctx.model?.params);
  if (!providerConfigParams && !modelParams && !readRecord(ctx.extraParams?.provider)) {
    return undefined;
  }
  return { patch: mergeOpenRouterParams(providerConfigParams, modelParams, ctx.extraParams) };
}

function openRouterModelConfigKey(modelId: string): string {
  const providerPrefix = "openrouter/";
  return modelId.trim().toLowerCase().startsWith(providerPrefix)
    ? modelId
    : `openrouter/${modelId}`;
}

function findConfiguredOpenRouterModelParams(
  ctx: OpenRouterModelParamsContext,
  configuredModels = ctx.config?.agents?.defaults?.models,
): Record<string, unknown> | undefined {
  if (!configuredModels) {
    return undefined;
  }

  const normalizedModelId = normalizeOpenRouterApiModelId(ctx.modelId) ?? ctx.modelId;
  const directKeys = [
    openRouterModelConfigKey(ctx.modelId),
    openRouterModelConfigKey(normalizedModelId),
    `openrouter/${ctx.modelId}`,
    `openrouter/${normalizedModelId}`,
  ];
  for (const key of directKeys) {
    const params = readRecord(configuredModels[key]?.params);
    if (params) {
      return params;
    }
  }

  for (const [rawKey, entry] of Object.entries(configuredModels)) {
    const slashIndex = rawKey.indexOf("/");
    if (slashIndex <= 0) {
      continue;
    }
    const provider = rawKey.slice(0, slashIndex).trim().toLowerCase();
    const modelId = rawKey.slice(slashIndex + 1);
    const candidateModelId = normalizeOpenRouterApiModelId(modelId) ?? modelId;
    if (
      provider === "openrouter" &&
      candidateModelId.trim().toLowerCase() === normalizedModelId.trim().toLowerCase()
    ) {
      return readRecord(entry.params);
    }
  }

  return undefined;
}

export function resolveOpenRouterConfiguredExtraParams(
  ctx: OpenRouterModelParamsContext,
): Record<string, unknown> | undefined {
  const agent = ctx.agentId ? resolveAgentConfig(ctx.config ?? {}, ctx.agentId) : undefined;
  const merged = mergeOpenRouterParams(
    readRecord(ctx.config?.agents?.defaults?.params),
    findConfiguredOpenRouterModelParams(ctx),
    agent?.models ? findConfiguredOpenRouterModelParams(ctx, agent.models) : undefined,
    readRecord(agent?.params),
  );
  return Object.keys(merged).length > 0 ? merged : undefined;
}
