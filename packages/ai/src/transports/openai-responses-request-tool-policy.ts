import type { Context, Model } from "@openclaw/llm-core";
import { codeModeToolSurfaceObserver } from "../provider-options.js";
import type {
  OpenAIResponsesOptions,
  OpenAIResponsesRequestParams,
} from "./openai-responses-contracts.js";
import {
  assertCodeModeResponsesToolSurface,
  enforceCodeModeResponsesToolSurface,
  resolveCodeModeResponsesVisibleToolNames,
} from "./openai-transport-params.js";

export function applyOpenAIResponsesRequestToolPolicy({
  params,
  model,
  context,
  responsesOptions,
  persistent,
  nativeEndpoint,
  asyncToolExecutionEligible,
}: {
  params: OpenAIResponsesRequestParams;
  model: Model;
  context: Context;
  responsesOptions: OpenAIResponsesOptions | undefined;
  persistent: boolean;
  nativeEndpoint: boolean;
  asyncToolExecutionEligible: boolean;
}): void {
  if (persistent) {
    if (
      !nativeEndpoint ||
      params.model !== model.id ||
      params.previous_response_id ||
      params.multi_agent?.enabled ||
      "conversation" in params ||
      "truncation" in params ||
      "background" in params
    ) {
      throw new Error(
        "Persistent requires direct GPT-6.3 Astra Responses. Choose a fixed effort for this route.",
      );
    }
    Object.assign(params, {
      reasoning: { experimental: { persistent: { deadline: "24h" } } },
      tools: [...(params.tools ?? []), { type: "clock" }],
    });
    if (!params.include?.includes("reasoning.encrypted_content")) {
      params.include = [...(params.include ?? []), "reasoning.encrypted_content"];
    }
  }
  if (responsesOptions?.openclawCodeModeToolSurface === true) {
    const visibleToolNames = resolveCodeModeResponsesVisibleToolNames(context);
    const allowedHostedToolTypes = persistent
      ? new Set(responsesOptions.openclawCodeModeAllowedHostedToolTypes).add("clock")
      : responsesOptions.openclawCodeModeAllowedHostedToolTypes;
    enforceCodeModeResponsesToolSurface(
      params,
      visibleToolNames,
      allowedHostedToolTypes,
      codeModeToolSurfaceObserver.get(responsesOptions),
    );
    assertCodeModeResponsesToolSurface(params, visibleToolNames, allowedHostedToolTypes);
  }
  if (
    asyncToolExecutionEligible &&
    params.model === "gpt-6-astra" &&
    params.multi_agent?.enabled !== true &&
    params.tools
  ) {
    const synchronousTools = new Set(
      context.tools?.flatMap((tool) => (tool.async === false ? [tool.name] : [])),
    );
    params.tools = params.tools.map((tool) =>
      tool.type === "function" && !synchronousTools.has(tool.name)
        ? { ...tool, async: true }
        : tool,
    );
  }
}
