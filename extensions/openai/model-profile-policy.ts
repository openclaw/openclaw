import type {
  ProviderModelProfileClassesContext,
  ProviderModelProfileExtraParamsContext,
} from "openclaw/plugin-sdk/plugin-entry";
import {
  OPENAI_GPT_6_ASTRA_MODEL_IDS,
  OPENAI_GPT_6_ASTRA_PROFILE_CLASS,
  OPENAI_SOL_PROFILE_ROUTES,
} from "./model-route-contract.js";

const GPT5_PROMPT_CLASS = "openclaw:gpt-5-prompt";
const OPENAI_GPT5_CLASS = "openclaw:openai-gpt-5";
const OPENAI_CLASS = "openclaw:openai";
const OPENAI_FLAGSHIP_CLASSES = new Map<string, string>([
  ...OPENAI_GPT_6_ASTRA_MODEL_IDS.map((id) => [id, OPENAI_GPT_6_ASTRA_PROFILE_CLASS] as const),
  ...Object.values(OPENAI_SOL_PROFILE_ROUTES).flatMap(({ catalogModelIds, classId }) =>
    catalogModelIds.map((id) => [id, classId] as const),
  ),
]);

export function resolveModelProfileClasses(ctx: ProviderModelProfileClassesContext) {
  const major = ctx.provider === "openai" && /^gpt-(\d+)(?:[.-]|$)/i.exec(ctx.modelId)?.[1];
  if (!major || Number(major) < 5) {
    return undefined;
  }
  const modelId = ctx.modelId.toLowerCase();
  const generalClass = major === "5" ? OPENAI_GPT5_CLASS : OPENAI_CLASS;
  const selectedClass = OPENAI_FLAGSHIP_CLASSES.get(modelId) ?? generalClass;
  return [
    ...ctx.classes.filter(
      (value) => value !== GPT5_PROMPT_CLASS && value !== generalClass && value !== selectedClass,
    ),
    selectedClass,
  ];
}

export function prepareModelProfileExtraParams(ctx: ProviderModelProfileExtraParamsContext) {
  const params = { ...ctx.extraParams };
  const entries = [
    ["parallel_tool_calls", "parallelToolCalls", ctx.defaults?.tools?.parallelCalls],
    ["text_verbosity", "textVerbosity", ctx.defaults?.generation?.verbosity],
  ] as const;
  for (const [canonical, alias, value] of entries) {
    if (value !== undefined && !Object.hasOwn(params, canonical) && !Object.hasOwn(params, alias)) {
      params[canonical] = value;
    }
  }
  return params;
}
