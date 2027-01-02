import { isDeepStrictEqual } from "node:util";
import { isProxy } from "node:util/types";
import type { TransportStream } from "@openclaw/ai/transports";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  REASONING_GENERATION_KEYS,
  requestThinking,
  streamWithPayloadPolicy,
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

const REASONING_FIELDS = [
  "reasoning_effort",
  "model",
  "messages",
  "thinking",
  "reasoning",
  "reasoningEffort",
  "thinking_budget",
  "enable_thinking",
  "chat_template_kwargs",
];

const NESTED_GENERATION_KEYS = {
  reasoning: REASONING_GENERATION_KEYS,
  chat_template_kwargs: ["enable_thinking", "reasoning_effort"],
} as const;

function reasoningInput(payload: Record<string, unknown>) {
  const seen = new Set<object>();
  function readable(value: unknown, fields?: readonly string[]): boolean {
    if (!value || typeof value !== "object") {
      return typeof value !== "function";
    }
    if (value === payload && fields !== REASONING_FIELDS) {
      return false;
    }
    if (seen.has(value)) {
      return true;
    }
    seen.add(value);
    if (isProxy(value) || "toJSON" in value) {
      return false;
    }
    const prototype = Object.getPrototypeOf(value);
    const array = Array.isArray(value);
    if (prototype !== null && prototype !== (array ? Array.prototype : Object.prototype)) {
      return false;
    }
    const keys = fields ?? (array ? Object.getOwnPropertyNames(value) : Object.keys(value));
    return keys.every((key) => {
      if (array && !/^(0|[1-9]\d*)$/.test(key)) {
        return true;
      }
      const entry = Object.getOwnPropertyDescriptor(value, key);
      if (!entry) {
        return true;
      }
      if (!("value" in entry)) {
        return false;
      }
      const nested =
        value === payload &&
        (key === "reasoning" || key === "chat_template_kwargs") &&
        !Array.isArray(entry.value)
          ? NESTED_GENERATION_KEYS[key]
          : undefined;
      return readable(entry.value, nested);
    });
  }
  try {
    if (
      !readable(payload, REASONING_FIELDS) ||
      !Object.hasOwn(payload, "reasoning_effort") ||
      payload.reasoning_effort !== null
    ) {
      return undefined;
    }
    const controls = Object.fromEntries(REASONING_FIELDS.map((key) => [key, payload[key]]));
    for (const [field, keys] of Object.entries(NESTED_GENERATION_KEYS)) {
      const record = asOptionalRecord(controls[field]);
      if (record) {
        const selected = keys.filter(
          (key) => Object.hasOwn(record, key) && record[key] !== undefined,
        );
        controls[field] = selected.length
          ? Object.fromEntries(selected.map((key) => [key, record[key]]))
          : undefined;
      }
    }
    return JSON.stringify(controls);
  } catch {
    return undefined;
  }
}

function matchesReasoningInput(original: string, payload: Record<string, unknown>) {
  const current = reasoningInput(payload);
  return (
    current === original ||
    (current !== undefined &&
      isDeepStrictEqual(safeParseJsonRecord(original), safeParseJsonRecord(current)))
  );
}

function copySettings(template: Record<string, unknown>) {
  const copy = { ...template };
  const copies = new Map<object, object>([[template, copy]]);
  for (const target of copies.values()) {
    for (const key of Reflect.ownKeys(target)) {
      const value: unknown = Reflect.get(target, key);
      if (value && typeof value === "object") {
        if (!copies.has(value)) {
          copies.set(value, Array.isArray(value) ? Array.from(value) : { ...value });
        }
        Reflect.set(target, key, copies.get(value));
      }
    }
  }
  return copy;
}

function trackEffortCopies() {
  const copies = new WeakMap<object, object>();
  const snapshots = new WeakMap<object, string>();
  return {
    copies,
    issued(input: Record<string, unknown>) {
      copies.delete(input);
      const controls = reasoningInput(input);
      if (controls) {
        snapshots.set(input, controls);
      } else {
        snapshots.delete(input);
      }
    },
    replaced(input: Record<string, unknown>, replacement: Record<string, unknown>) {
      const original = snapshots.get(input);
      if (
        original &&
        matchesReasoningInput(original, input) &&
        matchesReasoningInput(original, replacement)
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
    const clearsEffort = extraBody?.reasoning_effort === null;
    const bodyOwnsTemplate = extraBody && Object.hasOwn(extraBody, "chat_template_kwargs");
    const ownsToolChoice = extraBody !== undefined && Object.hasOwn(extraBody, "tool_choice");
    const issuedToolChoices = ownsToolChoice
      ? new WeakMap<Record<string, unknown>, boolean>()
      : undefined;
    const requestBody = extraBody ? { ...extraBody } : undefined;
    if (requestBody) {
      for (const key of ["thinking", "reasoning", "chat_template_kwargs", "tool_choice"]) {
        const setting = asOptionalRecord(requestBody[key]);
        if (setting && isPlainData(setting)) {
          requestBody[key] = copySettings(setting);
        }
      }
    }
    const template = bodyOwnsTemplate ? undefined : configuredChatTemplateKwargs;
    const requestTemplate = template && isPlainData(template) ? copySettings(template) : template;
    const localThinking = requestBody?.thinking;
    const requestOptions =
      localThinking !== extraBody?.thinking
        ? { ...options, [requestThinking]: { source: extraBody?.thinking, value: localThinking } }
        : options;
    const normalizeShape = (payload: Record<string, unknown>, configuredChoice: boolean) => {
      if (
        configuredChoice &&
        (!payload.tools || (Array.isArray(payload.tools) && payload.tools.length === 0))
      ) {
        delete payload.tool_choice;
      }
      if (stripStore) {
        delete payload.store;
      }
    };
    const applyConfig = (payload: Record<string, unknown>) => {
      if (requestTemplate) {
        const existing = payload.chat_template_kwargs;
        payload.chat_template_kwargs =
          existing && typeof existing === "object" && !Array.isArray(existing)
            ? { ...existing, ...requestTemplate }
            : requestTemplate;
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
        Object.assign(payload, requestBody);
      }
      normalizeShape(payload, ownsToolChoice);
      issuedToolChoices?.set(payload, Object.hasOwn(payload, "tool_choice"));
    };
    return streamWithPayloadPolicy(
      streamFn,
      model,
      context,
      requestOptions,
      applyConfig,
      undefined,
      {
        ...(clearsEffort ? { observe: trackEffortCopies } : {}),
        reconcileSession: (payload, _restore, input) =>
          normalizeShape(
            payload,
            issuedToolChoices?.get(input) === true &&
              isDeepStrictEqual(payload.tool_choice, extraBody?.tool_choice),
          ),
      },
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
