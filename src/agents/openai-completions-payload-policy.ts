import { isProxy } from "node:util/types";
import type { TransportStream } from "@openclaw/ai/transports";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  copiedPayloadOverrides,
  reasoningResponseOptions,
  streamWithPayloadPatch,
  wrapProviderPayloadHook,
} from "../llm/providers/stream-wrappers/stream-payload-utils.js";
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

function retainsConfiguredKeys(configured: object, copy: object) {
  // Only a full copy can carry edits. A partial replacement must not drop
  // configured settings by inheriting the original object's identity.
  return Object.keys(configured).every(
    (key) => Object.getOwnPropertyDescriptor(copy, key)?.enumerable,
  );
}

function hasCustomSerialization(value: object): boolean {
  if (!("toJSON" in value)) {
    return false;
  }
  const field = Object.getOwnPropertyDescriptor(value, "toJSON");
  return !field || !("value" in field) || typeof field.value === "function";
}

// Reject custom receivers before property inspection. A discarded proxy
// may reject even a descriptor lookup that the configured merge never needed.
function isDataContainer(value: object) {
  if (isProxy(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return (
    (prototype === null ||
      prototype === (Array.isArray(value) ? Array.prototype : Object.prototype)) &&
    !hasCustomSerialization(value)
  );
}

// Keys alone do not prove a complete edit. A nested replacement can
// drop settings or introduce getters that run only at serialization.
// Validate a whole data field before accepting it, without merging trees.
function completeCopiedValue(saved: unknown, value: unknown): boolean {
  const pending = [{ saved, value }];
  // Configured settings are JSON trees. A cycle or repeated reference
  // does not establish an independent copy of two configured fields.
  const seen = new Set<object>();
  for (let item = pending.pop(); item; item = pending.pop()) {
    const original = item.saved && typeof item.saved === "object" ? item.saved : undefined;
    const copy = item.value;
    if (copy === null || typeof copy !== "object") {
      if (
        original ||
        !(
          copy === null ||
          typeof copy === "string" ||
          typeof copy === "boolean" ||
          Number.isFinite(copy)
        )
      ) {
        return false;
      }
      continue;
    }
    if (
      seen.has(copy) ||
      !isDataContainer(copy) ||
      (original &&
        (Array.isArray(original) !== Array.isArray(copy) || !retainsConfiguredKeys(original, copy)))
    ) {
      return false;
    }
    seen.add(copy);
    const keys = Object.keys(copy);
    // JSON visits every array index, including holes and hidden accessors.
    if (
      Array.isArray(copy) &&
      (keys.length !== copy.length || keys.some((key, i) => key !== String(i)))
    ) {
      return false;
    }
    for (const key of keys) {
      const field = Object.getOwnPropertyDescriptor(copy, key);
      if (!field || !("value" in field)) {
        return false;
      }
      pending.push({
        saved: original && Object.getOwnPropertyDescriptor(original, key)?.value,
        value: field.value,
      });
    }
  }
  return true;
}

// A detached edit must supply a value. Getters count toward the shape of
// a copy but can depend on configuration that has not been assigned yet.
function copiedValues(source: Record<string, unknown>, saved: object): Record<string, unknown> {
  const entries: [string, unknown][] = [];
  for (const key of Object.keys(source)) {
    const field = Object.getOwnPropertyDescriptor(source, key);
    if (
      field &&
      "value" in field &&
      completeCopiedValue(Object.getOwnPropertyDescriptor(saved, key)?.value, field.value)
    ) {
      entries.push([key, field.value]);
    }
  }
  return Object.fromEntries(entries);
}

// Only data copies can retain a configured clear. Running a switch on an
// accessor can install a serializer or update private state. Let the normal
// provider patch handle those objects on their original receiver.
function retainsCopiedClear(copy: Record<string, unknown>): boolean {
  if (!isDataContainer(copy)) {
    return false;
  }
  const effort = Object.getOwnPropertyDescriptor(copy, "reasoning_effort");
  if (!effort?.enumerable || !effort.writable || !effort.configurable || effort.value !== null) {
    return false;
  }
  return Reflect.ownKeys(copy).every((key) => {
    const field = Object.getOwnPropertyDescriptor(copy, key);
    return field && "value" in field;
  });
}

// These are request-local records. Update only the edited data field.
// Spreading the whole record here runs getters before provider validation.
function setCopiedOption(target: Record<string, unknown>, key: string, value: unknown) {
  const field = Object.getOwnPropertyDescriptor(target, key);
  if (field) {
    if (field.writable && field.value !== value) {
      target[key] = value;
    }
  } else if (Object.isExtensible(target)) {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
}

function captureCopiedEdits(
  original: Record<string, unknown>,
  merged: Record<string, unknown>,
  body: Record<string, unknown>,
  template: Record<string, unknown> | undefined,
  thinking: WeakMap<object, object> | undefined,
) {
  const configured = asOptionalRecord(body.chat_template_kwargs) ?? template;
  const configuredReasoning = asOptionalRecord(body.reasoning);
  // A replacement getter may require the configured assignment first.
  // Only own data fields can carry detached edits across that assignment.
  const copiedRecord = (owner: object, key: string) => {
    const value: unknown = Object.getOwnPropertyDescriptor(owner, key)?.value;
    return value && typeof value === "object" && isDataContainer(value)
      ? asOptionalRecord(value)
      : undefined;
  };
  const input = configured && copiedRecord(merged, "chat_template_kwargs");
  const returnedThinking = thinking && copiedRecord(merged, "thinking");
  const returnedReasoning = configuredReasoning && copiedRecord(merged, "reasoning");

  const writableRecord = (key: string) =>
    Object.getOwnPropertyDescriptor(merged, key)?.writable ? copiedRecord(merged, key) : undefined;
  // The hook may have deleted keys before cloning. Check the reattached
  // control independently of whether the returned copy shares its identity.
  const completeControl = <T extends object>(saved: T, issued: T) =>
    retainsConfiguredKeys(saved, issued) ? issued : structuredClone(saved);

  // The hook can replace fields on the original before spreading it. The
  // second merge reattaches the controls issued for this request, so use
  // those as the baseline and the captured fields as the proposed edits.
  return () => {
    const issued = thinking && writableRecord("thinking");
    const saved = issued && thinking?.get(issued);
    if (thinking && saved && issued) {
      const current = completeControl(saved, issued);
      const edited =
        returnedThinking && returnedThinking !== issued
          ? copiedValues(returnedThinking, saved)
          : undefined;
      const next =
        edited &&
        edited.type === Object.getOwnPropertyDescriptor(current, "type")?.value &&
        retainsConfiguredKeys(saved, edited)
          ? edited
          : current;
      if (next !== issued) {
        thinking.set(next, saved);
        merged.thinking = next;
      }
    }
    const issuedReasoning = configuredReasoning && writableRecord("reasoning");
    if (issuedReasoning && configuredReasoning) {
      const reasoning = completeControl(configuredReasoning, issuedReasoning);
      if (reasoning !== issuedReasoning) {
        merged.reasoning = reasoning;
      }
      if (
        returnedReasoning &&
        issuedReasoning !== returnedReasoning &&
        retainsConfiguredKeys(configuredReasoning, returnedReasoning)
      ) {
        const options = reasoningResponseOptions(
          copiedValues(returnedReasoning, configuredReasoning),
        );
        for (const [key, value] of Object.entries(options)) {
          setCopiedOption(reasoning, key, value);
        }
      }
    }
    if (!configured || !input || !copiedRecord(original, "chat_template_kwargs")) {
      return;
    }
    const mergedTemplate = writableRecord("chat_template_kwargs");
    if (!mergedTemplate) {
      return;
    }
    // A shallow copy may still share the merged template. Validate even
    // shared options against configuration so a partial edit cannot drop keys.
    const complete = retainsConfiguredKeys(configured, input);
    for (const [key, option] of Object.entries(configured)) {
      if (!option || typeof option !== "object") {
        continue;
      }
      const returned: unknown = complete
        ? Object.getOwnPropertyDescriptor(input, key)?.value
        : undefined;
      setCopiedOption(
        mergedTemplate,
        key,
        completeCopiedValue(option, returned) ? returned : structuredClone(option),
      );
    }
  };
}

function createCopiedClearPolicy(
  options: Parameters<StreamFn>[2],
  body: Record<string, unknown> | undefined,
  template: Record<string, unknown> | undefined,
) {
  if (body?.reasoning_effort !== null || !options?.onPayload) {
    return undefined;
  }
  const controls = new WeakMap<
    object,
    { body: Record<string, unknown>; template: typeof template }
  >();
  const copies = new WeakMap<object, (() => void) | null>();
  const thinking = asOptionalRecord(body.thinking) ? new WeakMap<object, object>() : undefined;
  const state = { copies, thinking, enabled: false };
  return {
    // Both merges must use the same request-local controls. Cloning again
    // on a replacement would undo edits the hook made before copying.
    controlsFor(payload: Record<string, unknown>) {
      const original = controls.get(payload);
      if (original) {
        controls.delete(payload);
        return original;
      }
      // A returned copy can become the input of a later payload hook.
      copies.delete(payload);
      const local = { body: { ...body }, template: template && structuredClone(template) };
      for (const key of ["thinking", "reasoning", "chat_template_kwargs"]) {
        const source = asOptionalRecord(body[key]);
        if (source) {
          const control = structuredClone(source);
          local.body[key] = control;
          if (key === "thinking") {
            thinking?.set(control, source);
          }
        }
      }
      controls.set(payload, local);
      return local;
    },
    options: {
      ...options,
      [copiedPayloadOverrides]: state,
      onPayload: wrapProviderPayloadHook(
        options.onPayload,
        (input, result) => {
          const original = asOptionalRecord(input);
          const local = original && controls.get(original);
          if (original) {
            controls.delete(original);
          }
          const replacement = asOptionalRecord(result);
          if (!replacement || replacement === input) {
            return result;
          }
          if (local) {
            controls.set(replacement, local);
          }
          if (state.enabled && original && retainsCopiedClear(replacement)) {
            copies.set(
              replacement,
              captureCopiedEdits(original, replacement, body, template, thinking),
            );
          } else {
            copies.delete(replacement);
          }
          return replacement;
        },
        undefined,
        true,
      ),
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
    const policy = createCopiedClearPolicy(options, extraBody, configuredChatTemplateKwargs);
    return streamWithPayloadPatch(
      streamFn,
      model,
      context,
      policy?.options ?? options,
      (payload) => {
        const local = policy?.controlsFor(payload);
        const template = local?.template ?? configuredChatTemplateKwargs;
        if (template) {
          const existing = payload.chat_template_kwargs;
          payload.chat_template_kwargs =
            existing && typeof existing === "object" && !Array.isArray(existing)
              ? { ...existing, ...template }
              : template;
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
          Object.assign(payload, local?.body ?? extraBody);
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
