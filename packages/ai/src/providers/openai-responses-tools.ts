import { resolveOpenAIThinkingApi } from "@openclaw/model-catalog-core/model-catalog-types";
import type { FunctionTool } from "openai/resources/responses/responses.js";
import { detectOpenAICompletionsCompat } from "../transports/openai-completions-compat.js";
import type { Model, Tool } from "../types.js";
import { sortPromptCacheToolsByName } from "../utils/prompt-cache-stability.js";
import { extractToolSchemaModelCompat } from "./agent-tools-parameter-schema.js";
import { prepareOpenAIFunctionTool } from "./openai-function-tool.js";
import { prepareOpenAITools } from "./openai-tool-projection.js";
import { prepareOpenAIToolParameterNormalizer } from "./openai-tool-schema.js";
import { withPreparedToolSchemaNormalization } from "./tool-schema-normalization-cache.js";

interface ConvertResponsesToolsOptions {
  strict?: false;
  model?: Model;
  mutableParameters?: boolean;
}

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

export function prepareResponsesTools(tools: Tool[], model?: Model, mutableParameters?: boolean) {
  const prepared = prepareOpenAITools(tools);
  return {
    projection: prepared.projection,
    tools: convertPreparedResponsesTools(
      prepared,
      resolveResponsesStrictToolSetting({ model }),
      model,
      mutableParameters,
    ),
  };
}

function convertPreparedResponsesTools(
  prepared: ReturnType<typeof prepareOpenAITools>,
  strict: false | undefined,
  model?: Model,
  mutableParameters?: boolean,
): FunctionTool[] {
  const { projection, schemas } = prepared;
  const normalizeParameters = prepareOpenAIToolParameterNormalizer(
    extractToolSchemaModelCompat({ compat: model?.compat }),
  );
  return withPreparedToolSchemaNormalization(schemas, () =>
    sortPromptCacheToolsByName(projection.tools).map((tool) => {
      const result = prepareOpenAIFunctionTool(
        tool.name,
        tool.description,
        normalizeParameters(tool.parameters),
        strict,
        mutableParameters,
      ).responses;
      return result as FunctionTool;
    }),
  );
}

function resolveResponsesStrictToolSetting(
  options: ConvertResponsesToolsOptions | undefined,
): false | undefined {
  if (options?.strict !== undefined) {
    return options.strict;
  }
  const model = options?.model;
  if (!model) {
    return false;
  }
  const compat = model.compat;
  if (compat && "supportsStrictMode" in compat && compat.supportsStrictMode !== undefined) {
    return compat.supportsStrictMode ? false : undefined;
  }
  const { defaults, capabilities } = detectOpenAICompletionsCompat(model);
  return defaults.supportsStrictMode ||
    (resolveOpenAIThinkingApi(model.api) === "openai-responses" &&
      (capabilities.endpointClass === "custom" || capabilities.endpointClass === "local"))
    ? false
    : undefined;
}
