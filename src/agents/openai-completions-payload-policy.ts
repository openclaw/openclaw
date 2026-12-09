import { answerTokenBudgetPolicy } from "@openclaw/ai/internal/openai";
import { streamWithPayloadPatch } from "../llm/providers/stream-wrappers/stream-payload-utils.js";
import { log } from "./embedded-agent-runner/logger.js";
import { resolveAliasedParamValue, sanitizeExtraParamsRecord } from "./model-extra-params.js";
import {
  getModelProviderRequestRouteFacts,
  resolveProviderRequestPolicyConfig,
} from "./provider-request-config.js";
import type { StreamFn } from "./runtime/index.js";

function shouldStripOpenAICompletionsStore(model: Parameters<StreamFn>[0]): boolean {
  if (model.api !== "openai-completions") {
    return false;
  }
  const capabilities =
    getModelProviderRequestRouteFacts(model)?.capabilities ??
    resolveProviderRequestPolicyConfig({
      provider: model.provider,
      api: model.api,
      baseUrl: typeof model.baseUrl === "string" ? model.baseUrl : undefined,
      compat: model.compat,
      capability: "llm",
      transport: "stream",
    }).capabilities;
  return !capabilities.usesKnownNativeOpenAIRoute;
}

function resolveExtraBodyRecord(
  value: unknown,
  param: "extra_body" | "chat_template_kwargs",
): Record<string, unknown> | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    log.warn(
      `ignoring invalid ${param} param: ${typeof value === "string" ? value : typeof value}`,
    );
    return undefined;
  }
  const record = Object.fromEntries(
    Object.entries(sanitizeExtraParamsRecord(value) ?? {}).filter(
      ([, entry]) => entry !== undefined,
    ),
  );
  return Object.keys(record).length > 0 ? record : undefined;
}

const FRAMEWORK_MANAGED_EXTRA_BODY_KEYS = new Set(["messages", "model", "stream"]);

/** Apply configured payload fields before removing store from non-native completion routes. */
export function createOpenAICompletionsPayloadPolicyWrapper(
  streamFn: StreamFn,
  sources: ReadonlyArray<Record<string, unknown> | undefined>,
): StreamFn {
  const configuredChatTemplateKwargs = resolveExtraBodyRecord(
    resolveAliasedParamValue(sources, ["chat_template_kwargs", "chatTemplateKwargs"]),
    "chat_template_kwargs",
  );
  const extraBody = resolveExtraBodyRecord(
    resolveAliasedParamValue(sources, ["extra_body", "extraBody"]),
    "extra_body",
  );
  // A configured output cap is a ceiling, so the transport must not widen the answer budget.
  const configuresOutputCap =
    extraBody !== undefined &&
    (Object.hasOwn(extraBody, "max_tokens") || Object.hasOwn(extraBody, "max_completion_tokens"));
  return (model, context, options) => {
    const stripStore = shouldStripOpenAICompletionsStore(model);
    if (
      model.api !== "openai-completions" ||
      (!configuredChatTemplateKwargs && !extraBody && !stripStore)
    ) {
      return streamFn(model, context, options);
    }
    const requestOptions =
      configuresOutputCap && options ? answerTokenBudgetPolicy.withoutPrivate(options) : options;
    return streamWithPayloadPatch(streamFn, model, context, requestOptions, (payload) => {
      if (configuredChatTemplateKwargs) {
        const existing = payload.chat_template_kwargs;
        payload.chat_template_kwargs =
          existing && typeof existing === "object" && !Array.isArray(existing)
            ? { ...existing, ...configuredChatTemplateKwargs }
            : configuredChatTemplateKwargs;
      }
      if (extraBody) {
        const clobberedManagedKeys = Object.keys(extraBody).filter(
          (key) => Object.hasOwn(payload, key) && FRAMEWORK_MANAGED_EXTRA_BODY_KEYS.has(key),
        );
        if (clobberedManagedKeys.length > 0) {
          log.warn(
            `extra_body overrides framework-managed request keys: ${clobberedManagedKeys.join(", ")}`,
          );
        }
        Object.assign(payload, extraBody);
        // Model-wide tool choices cannot select a tool on tool-free requests.
        if (
          Object.hasOwn(extraBody, "tool_choice") &&
          (!payload.tools || (Array.isArray(payload.tools) && payload.tools.length === 0))
        ) {
          delete payload.tool_choice;
        }
      }
      if (stripStore) {
        delete payload.store;
      }
    });
  };
}
