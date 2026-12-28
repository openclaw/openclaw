import { isDeepStrictEqual } from "node:util";
import type { TransportStream } from "@openclaw/ai/transports";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  observePayloadCopies,
  streamWithPayloadPatch,
} from "../llm/providers/stream-wrappers/stream-payload-utils.js";
import { isPlainData } from "../shared/immutable-data.js";
import { log } from "./embedded-agent-runner/logger.js";
import { resolveAliasedParamValue, sanitizeExtraParamsRecord } from "./model-extra-params.js";
import {
  getModelProviderRequestRouteFacts,
  resolveProviderRequestPolicyConfig,
} from "./provider-request-config.js";
import type { StreamFn } from "./runtime/index.js";

function appliesToModel(model: Parameters<StreamFn>[0]): boolean {
  return model.api === "openai-completions";
}

function shouldStripOpenAICompletionsStore(model: Parameters<StreamFn>[0]): boolean {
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

export const CHAT_TEMPLATE_KWARGS_KEYS = ["chat_template_kwargs", "chatTemplateKwargs"] as const;
export const EXTRA_BODY_KEYS = ["extra_body", "extraBody"] as const;

const FRAMEWORK_MANAGED_EXTRA_BODY_KEYS = new Set(["messages", "model", "stream"]);

function reasoningInput(payload: Record<string, unknown>) {
  if (
    !isPlainData(payload) ||
    !Object.hasOwn(payload, "reasoning_effort") ||
    payload.reasoning_effort !== null
  ) {
    return undefined;
  }
  return [
    payload.messages,
    payload.thinking,
    payload.reasoning,
    payload.reasoningEffort,
    payload.thinking_budget,
    payload.enable_thinking,
    payload.chat_template_kwargs,
  ];
}

// Plain template data can include symbol annotations that JSON omits and
// structuredClone rejects. Copy nested settings once per identity so edits
// stay local even when two template fields share the same settings.
function copyTemplate(template: Record<string, unknown>) {
  const copy = { ...template };
  const copies = new Map<object, object>([[template, copy]]);
  for (const target of copies.values()) {
    for (const key of Reflect.ownKeys(target)) {
      const value: unknown = Reflect.get(target, key);
      if (value && typeof value === "object") {
        if (!copies.has(value)) {
          copies.set(value, Array.isArray(value) ? [...value] : { ...value });
        }
        Reflect.set(target, key, copies.get(value));
      }
    }
  }
  return copy;
}

function trackEffortCopies() {
  const copies = new WeakMap<object, object>();
  const snapshots = new WeakMap<object, unknown[]>();
  return {
    copies,
    issued(input: Record<string, unknown>) {
      copies.delete(input);
      const controls = reasoningInput(input);
      if (!controls) {
        snapshots.delete(input);
        return;
      }
      try {
        snapshots.set(input, structuredClone(controls));
      } catch {
        snapshots.delete(input);
      }
    },
    replaced(input: Record<string, unknown>, replacement: Record<string, unknown>) {
      const original = snapshots.get(input);
      if (
        original &&
        isDeepStrictEqual(original, reasoningInput(input), { skipPrototype: true }) &&
        isDeepStrictEqual(original, reasoningInput(replacement), { skipPrototype: true })
      ) {
        copies.set(input, replacement);
      }
    },
  };
}

export function createOpenAICompletionsPayloadPolicyWrapper(
  streamFn: StreamFn,
  sources: ReadonlyArray<Record<string, unknown> | undefined>,
  resolveOutputTokens?: TransportStream["resolveOutputTokens"],
): TransportStream {
  const configuredChatTemplateKwargs = resolveExtraBodyRecord(
    resolveAliasedParamValue(sources, CHAT_TEMPLATE_KWARGS_KEYS),
    "chat_template_kwargs",
  );
  const extraBody = resolveExtraBodyRecord(
    resolveAliasedParamValue(sources, EXTRA_BODY_KEYS),
    "extra_body",
  );
  const wrapped: TransportStream = (model, context, options) => {
    if (!appliesToModel(model)) {
      return streamFn(model, context, options);
    }
    const stripStore = shouldStripOpenAICompletionsStore(model);
    if (!configuredChatTemplateKwargs && !extraBody && !stripStore) {
      return streamFn(model, context, options);
    }
    // A configured clear may require provider defaults before the hook runs.
    // Keep its template local to this request, including on a replacement.
    const clearBody = extraBody?.reasoning_effort === null ? { ...extraBody } : undefined;
    const template = asOptionalRecord(clearBody?.chat_template_kwargs);
    if (clearBody && template && isPlainData(template)) {
      clearBody.chat_template_kwargs = copyTemplate(template);
    }
    const applyConfig = (payload: Record<string, unknown>) => {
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
        Object.assign(payload, clearBody ?? extraBody);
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
    };
    return streamWithPayloadPatch(
      streamFn,
      model,
      context,
      options,
      applyConfig,
      undefined,
      clearBody
        ? { [observePayloadCopies]: { body: clearBody, track: trackEffortCopies } }
        : undefined,
    );
  };
  const format = asOptionalRecord(
    resolveAliasedParamValue(sources, ["response_format", "responseFormat"]),
  );
  const replacesInput =
    extraBody &&
    ["model", "messages", "tools", "functions", "response_format"].some((key) =>
      Object.hasOwn(extraBody, key),
    );
  const overridesLimit =
    extraBody && ("max_tokens" in extraBody || "max_completion_tokens" in extraBody);
  if (format || replacesInput || overridesLimit || extraBody?.options !== undefined) {
    const override = extraBody?.max_tokens ?? extraBody?.max_completion_tokens;
    const bounded =
      !replacesInput &&
      extraBody &&
      !("max_tokens" in extraBody && "max_completion_tokens" in extraBody) &&
      typeof override === "number" &&
      Number.isFinite(override) &&
      override > 0;
    wrapped.resolveOutputTokens = async (model, options) => {
      const applies = appliesToModel(model);
      const base = await resolveOutputTokens?.(
        model,
        applies
          ? {
              ...options,
              ...(extraBody ? { extraBody } : {}),
              ...(format && !options.responseFormat ? { responseFormat: format } : {}),
            }
          : options,
      );
      const omitsFormat = base && typeof base === "object" && base.omitsResponseFormat;
      const unpricedFormat = format && !omitsFormat;
      if (!unpricedFormat && (!applies || (!replacesInput && !overridesLimit))) {
        return base;
      }
      const prior = base && typeof base === "object" ? base.maxTokens : base;
      const maxTokens =
        !unpricedFormat && bounded && prior != null ? Math.max(prior, override) : null;
      return base && typeof base === "object" ? { ...base, maxTokens } : maxTokens;
    };
  } else {
    wrapped.resolveOutputTokens = resolveOutputTokens;
  }
  return wrapped;
}
