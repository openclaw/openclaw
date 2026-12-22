import { resolveOpenAIThinkingApi } from "@openclaw/model-catalog-core/model-catalog-types";
import type { FunctionTool } from "openai/resources/responses/responses.js";
import { getAiTransportHost } from "../host.js";
import { detectOpenAICompletionsCompat } from "../transports/openai-completions-compat.js";
import { resolveOpenAIStrictToolFlagWithDiagnostics } from "../transports/openai-transport-params.js";
import type { Model, Tool } from "../types.js";
import { sortPromptCacheToolsByName } from "../utils/prompt-cache-stability.js";
import { prepareOpenAIFunctionTool } from "./openai-function-tool.js";
import { prepareOpenAITools } from "./openai-tool-projection.js";
import {
  normalizeOpenAIStrictToolParameters,
  resolveOpenAIProjectedToolsStrictToolFlag,
} from "./openai-tool-schema.js";
import { withPreparedToolSchemaNormalization } from "./tool-schema-normalization-cache.js";

/** Options for converting internal tool schemas to OpenAI Responses function tools. */
interface ConvertResponsesToolsOptions {
  strict?: boolean | null;
  model?: Model;
  mutableParameters?: boolean;
}

/** Projects direct provider descriptors before resolving their strict policy. */
export function convertResponsesToolPayload(
  tools: Tool[],
  options?: ConvertResponsesToolsOptions,
): FunctionTool[] {
  const prepared = prepareOpenAITools(tools);
  return convertPreparedResponsesTools(
    prepared,
    resolveResponsesStrictToolSetting(options),
    options?.model,
    options?.mutableParameters,
  );
}

/** The transport has already resolved policy before descriptor projection. */
export function prepareResponsesTools(
  tools: Tool[],
  strictSetting: boolean | null | undefined,
  model?: Model,
  mutableParameters?: boolean,
) {
  const prepared = prepareOpenAITools(tools);
  return {
    projection: prepared.projection,
    tools: convertPreparedResponsesTools(prepared, strictSetting, model, mutableParameters),
  };
}

function convertPreparedResponsesTools(
  prepared: ReturnType<typeof prepareOpenAITools>,
  strictSetting: boolean | null | undefined,
  model?: Model,
  mutableParameters?: boolean,
): FunctionTool[] {
  const { projection, schemas } = prepared;
  return withPreparedToolSchemaNormalization(schemas, () => {
    const strict = model
      ? resolveOpenAIStrictToolFlagWithDiagnostics(projection, strictSetting, {
          transport: "responses",
          model,
        })
      : resolveOpenAIProjectedToolsStrictToolFlag(projection, strictSetting);
    // Sort tools before request construction so prompt-cache bytes stay deterministic.
    return sortPromptCacheToolsByName(projection.tools).map((tool) => {
      const result = prepareOpenAIFunctionTool(
        tool.name,
        tool.description,
        normalizeOpenAIStrictToolParameters(
          tool.parameters,
          strict === true,
          model?.compat as Parameters<typeof normalizeOpenAIStrictToolParameters>[2],
        ),
        strict,
        mutableParameters,
      ).responses;
      // Compatible endpoints can require strict to be absent; the SDK declares it required.
      return result as FunctionTool;
    });
  });
}

export function resolveResponsesStrictToolSetting(
  options: ConvertResponsesToolsOptions | undefined,
): boolean | null | undefined {
  if (options?.strict !== undefined) {
    return options.strict;
  }
  if (options?.model) {
    const model = options.model;
    const { defaults, capabilities } = detectOpenAICompletionsCompat(model);
    const configured =
      model.compat && "supportsStrictMode" in model.compat
        ? model.compat.supportsStrictMode
        : undefined;
    const customResponses =
      resolveOpenAIThinkingApi(model.api) === "openai-responses" &&
      (capabilities.endpointClass === "custom" || capabilities.endpointClass === "local");
    return getAiTransportHost().resolveOpenAIStrictToolSetting(model, {
      transport: "stream",
      supportsStrictMode: configured ?? (defaults.supportsStrictMode || customResponses),
    });
  }
  return false;
}
