import type {
  ProviderModelProfileClassesContext,
  ProviderModelProfileExtraParamsContext,
} from "openclaw/plugin-sdk/plugin-entry";
import {
  OPENAI_GPT_6_ASTRA_MODEL_IDS,
  OPENAI_GPT_6_ASTRA_PROFILE_CLASS,
  OPENAI_GPT_6_MODEL_IDS,
  OPENAI_GPT_56_SOL_MODEL_ID,
} from "./model-route-contract.js";

const GPT5_PROMPT_CLASS = "openclaw:gpt-5-prompt";
const OPENAI_GPT5_CLASS = "openclaw:openai-gpt-5";
const OPENAI_CLASS = "openclaw:openai";
const GPT6_FLAGSHIP_CLASSES = new Map([
  ...OPENAI_GPT_6_ASTRA_MODEL_IDS.map((id) => [id, OPENAI_GPT_6_ASTRA_PROFILE_CLASS] as const),
  ...OPENAI_GPT_6_MODEL_IDS.filter((id) => id.endsWith("-sol")).map(
    (id) => [id, "openclaw:openai-gpt-6-sol"] as const,
  ),
]);

export function resolveModelProfileClasses(ctx: ProviderModelProfileClassesContext) {
  const major = ctx.provider === "openai" && /^gpt-(\d+)(?:[.-]|$)/i.exec(ctx.modelId)?.[1];
  if (!major || Number(major) < 5) {
    return undefined;
  }
  const modelId = ctx.modelId.toLowerCase();
  const generalClass = major === "5" ? OPENAI_GPT5_CLASS : OPENAI_CLASS;
  const flagshipClass =
    modelId === OPENAI_GPT_56_SOL_MODEL_ID
      ? "openclaw:openai-gpt-5-6-sol"
      : GPT6_FLAGSHIP_CLASSES.get(modelId);
  const selectedClass = flagshipClass ?? generalClass;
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
