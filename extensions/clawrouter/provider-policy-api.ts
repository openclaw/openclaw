import type {
  ProviderModelProfileClassesContext,
  ProviderModelProfileExtraParamsContext,
  ProviderRuntimeModel,
} from "openclaw/plugin-sdk/plugin-entry";
import type {
  ProviderFastModePolicyContext,
  ProviderNativeWebSearchPolicyContext,
  ProviderResponseModelEquivalenceContext,
} from "openclaw/plugin-sdk/provider-model-types";
import {
  asOptionalRecord,
  normalizeTrimmedStringList,
} from "openclaw/plugin-sdk/string-coerce-runtime";

export const CLAWROUTER_ROUTE_METADATA_KEY = "clawrouterRoute";
const GPT5_PROMPT_CLASS = "openclaw:gpt-5-prompt";
const OPENAI_GPT5_CLASS = "openclaw:openai-gpt-5";
const OPENAI_CLASS = "openclaw:openai";

function resolveOpenAIGptMajor(modelId: string): number | undefined {
  const major = Number(/^openai\/gpt-(\d+)(?:[.-]|$)/i.exec(modelId)?.[1]);
  return major >= 5 ? major : undefined;
}

export function supportsTextVerbosity(modelId: string): boolean {
  return resolveOpenAIGptMajor(modelId) !== undefined;
}

export function resolveModelProfileClasses(ctx: ProviderModelProfileClassesContext) {
  const major = ctx.provider === "clawrouter" ? resolveOpenAIGptMajor(ctx.modelId) : undefined;
  if (major === undefined) {
    return undefined;
  }
  return [
    ...ctx.classes.filter((value) => value !== GPT5_PROMPT_CLASS),
    major === 5 ? OPENAI_GPT5_CLASS : OPENAI_CLASS,
  ];
}

export function prepareModelProfileExtraParams(ctx: ProviderModelProfileExtraParamsContext) {
  const verbosity = ctx.defaults?.generation?.verbosity;
  return verbosity === undefined ||
    Object.hasOwn(ctx.extraParams, "text_verbosity") ||
    Object.hasOwn(ctx.extraParams, "textVerbosity")
    ? { ...ctx.extraParams }
    : { ...ctx.extraParams, text_verbosity: verbosity };
}

export function isResponseModelEquivalent(params: ProviderResponseModelEquivalenceContext) {
  if (params.provider.trim().toLowerCase() !== "clawrouter") {
    return false;
  }
  const separator = params.requestedModelId.indexOf("/");
  const upstream = separator > 0 ? params.requestedModelId.slice(separator + 1) : "";
  return upstream.length > 0 && params.responseModelId === upstream;
}

export function resolveNativeWebSearch(ctx: ProviderNativeWebSearchPolicyContext): boolean {
  const searchProvider = ctx.config?.tools?.web?.search?.provider?.trim().toLowerCase();
  const route = asOptionalRecord(ctx.modelParams?.[CLAWROUTER_ROUTE_METADATA_KEY]);
  return (
    ctx.provider === "clawrouter" &&
    ctx.config?.tools?.web?.search?.enabled !== false &&
    (!searchProvider || searchProvider === "auto" || searchProvider === "openai") &&
    (ctx.api === "openai-responses" || ctx.api === "anthropic-messages") &&
    route?.api === ctx.api &&
    route.baseUrl === ctx.baseUrl &&
    route.hostedWebSearch === true
  );
}

export function resolveClawRouterServiceTiers(
  model: Pick<ProviderRuntimeModel, "api" | "baseUrl" | "params">,
): string[] | undefined {
  const route = asOptionalRecord(model.params?.[CLAWROUTER_ROUTE_METADATA_KEY]);
  if (
    model.api !== "openai-responses" ||
    route?.api !== model.api ||
    route.baseUrl !== model.baseUrl
  ) {
    return undefined;
  }
  if (Array.isArray(route.permittedServiceTiers)) {
    return normalizeTrimmedStringList(route.permittedServiceTiers);
  }
  const tiers = normalizeTrimmedStringList(route.serviceTiers);
  return tiers.length > 0 ? tiers : undefined;
}

export function resolveServiceTiers(
  ctx: ProviderFastModePolicyContext,
): readonly string[] | undefined {
  if (ctx.provider !== "clawrouter" || ctx.runtimeId !== "openclaw") {
    return undefined;
  }
  return resolveClawRouterServiceTiers({
    api: ctx.api ?? "",
    baseUrl: ctx.baseUrl ?? "",
    params: ctx.modelParams,
  });
}

export function resolveFastModeSupport(ctx: ProviderFastModePolicyContext): boolean | undefined {
  if (ctx.runtimeId !== "openclaw") {
    return undefined;
  }
  return resolveServiceTiers(ctx)?.includes("priority") ?? false;
}
