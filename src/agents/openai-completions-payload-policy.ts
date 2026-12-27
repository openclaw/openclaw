import { isProxy } from "node:util/types";
import type { TransportStream } from "@openclaw/ai/transports";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  copiedPayloadOverrides,
  reasoningResponseOptions,
  streamWithPayloadPatch,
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
function completeCopiedValue(
  saved: unknown,
  value: unknown,
  source: "edit" | "configuration" = "edit",
): boolean {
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
    // structuredClone preserves shared settings. A hook edit must instead
    // prove that each configured field was copied independently.
    if (source === "configuration" && seen.has(copy)) {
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

// Preserve live response options only on controls issued to this hook.
// A detached replacement must supply data, and neither path may change
// the mode used for replay or the provider's generation settings.
function copiedControl(
  kind: "thinking" | "reasoning",
  saved: object,
  issued: object,
  returned: Record<string, unknown> | undefined,
) {
  const next = structuredClone(saved);
  if (!returned || !retainsConfiguredKeys(saved, returned)) {
    return next;
  }
  const fields = Object.getOwnPropertyDescriptors(returned);
  const options = kind === "reasoning" ? reasoningResponseOptions(fields) : fields;
  for (const key of Object.keys(options)) {
    const field = fields[key];
    if (!field?.enumerable || (kind === "thinking" && key === "type")) {
      continue;
    }
    if (
      "value" in field &&
      completeCopiedValue(Object.getOwnPropertyDescriptor(saved, key)?.value, field.value)
    ) {
      Object.defineProperty(next, key, { ...field, value: structuredClone(field.value) });
    } else if (returned === issued && field.get) {
      Object.defineProperty(next, key, {
        enumerable: true,
        configurable: true,
        get: field.get.bind(issued),
      });
    }
  }
  return next;
}

// Accessors and custom serializers need the original merge and receiver.
// Only ordinary records can take the data-copy path.
function isDataRecord(copy: object): boolean {
  return (
    isDataContainer(copy) &&
    Reflect.ownKeys(copy).every((key) => {
      const field = Object.getOwnPropertyDescriptor(copy, key);
      return field && "value" in field;
    })
  );
}

function retainsCopiedClear(copy: Record<string, unknown>): boolean {
  if (!isDataRecord(copy)) {
    return false;
  }
  const effort = Object.getOwnPropertyDescriptor(copy, "reasoning_effort");
  return (
    effort?.enumerable === true &&
    effort.writable === true &&
    effort.configurable === true &&
    effort.value === null
  );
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

  return () => {
    const issued = thinking && writableRecord("thinking");
    const saved = issued && thinking?.get(issued);
    if (thinking && issued && saved) {
      const next = copiedControl("thinking", saved, issued, returnedThinking);
      thinking.set(next, saved);
      merged.thinking = next;
    }
    const reasoning = configuredReasoning && writableRecord("reasoning");
    if (configuredReasoning && reasoning) {
      merged.reasoning = copiedControl(
        "reasoning",
        configuredReasoning,
        reasoning,
        returnedReasoning,
      );
    }
    const prior = Object.getOwnPropertyDescriptor(original, "chat_template_kwargs");
    if (!configured || (prior && !("value" in prior))) {
      return;
    }
    const mergedTemplate = writableRecord("chat_template_kwargs");
    if (!mergedTemplate) {
      return;
    }
    // Keep scalar edits on the issued template. A detached replacement
    // must still yield to configured scalars and provider-owned switches.
    const settings = structuredClone(configured);
    if (input) {
      const complete = retainsConfiguredKeys(configured, input);
      for (const key of Object.keys(input)) {
        const field = Object.getOwnPropertyDescriptor(input, key);
        if (!field || !("value" in field)) {
          continue;
        }
        const option: unknown = Object.getOwnPropertyDescriptor(configured, key)?.value;
        const shared =
          input === mergedTemplate && key !== "enable_thinking" && key !== "reasoning_effort";
        // Only standalone templates use spread precedence. extra_body
        // replaces the template, including unrelated replacement fields.
        const extra = !body.chat_template_kwargs && !Object.hasOwn(configured, key);
        if (
          (extra || (complete && (shared || (option && typeof option === "object")))) &&
          completeCopiedValue(option, field.value)
        ) {
          Object.defineProperty(settings, key, {
            value: structuredClone(field.value),
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
      }
    }
    // Update writable sealed keys by value. If any field cannot be added,
    // project the complete record and keep getters on their issued receiver.
    const pending = Object.getOwnPropertyDescriptors(settings);
    for (const [key, value] of Object.entries(pending)) {
      const field = Object.getOwnPropertyDescriptor(mergedTemplate, key);
      if (
        (field && !("value" in field)) ||
        Reflect.defineProperty(
          mergedTemplate,
          key,
          field?.writable ? { value: value.value } : value,
        )
      ) {
        delete pending[key];
      }
    }
    if (Object.keys(pending).length) {
      const fields = Object.getOwnPropertyDescriptors(mergedTemplate);
      for (const field of Object.values(fields)) {
        if (field.get) {
          field.get = field.get.bind(mergedTemplate);
        }
      }
      merged.chat_template_kwargs = Object.defineProperties({}, { ...fields, ...pending });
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
  type RequestControls = {
    body: Record<string, unknown>;
    template: typeof template;
    issuedTemplate?: Record<string, unknown>;
  };
  const controls = new WeakMap<object, RequestControls>();
  const copies = new WeakMap<object, (() => void) | null>();
  const thinking = asOptionalRecord(body.thinking) ? new WeakMap<object, object>() : undefined;
  const state = { copies, thinking, enabled: false };
  return {
    isCopy: (payload: object) => copies.has(payload),
    // Keep the issued controls local to both merges. Validated copies
    // recover their edits once, just before the first provider patch.
    controlsFor(payload: Record<string, unknown>): RequestControls | undefined {
      if (!state.enabled) {
        return undefined;
      }
      const original = controls.get(payload);
      if (original) {
        controls.delete(payload);
        return original;
      }
      // A returned copy can become the input of a later payload hook.
      copies.delete(payload);
      // An observer does not imply that a plugin's controls are data.
      // Preserve custom serializers and their receivers on the normal merge.
      const keys = ["thinking", "reasoning", "chat_template_kwargs"];
      if (
        [template, ...keys.map((key) => asOptionalRecord(body[key]))].some(
          (control) => control && !completeCopiedValue(undefined, control, "configuration"),
        )
      ) {
        return undefined;
      }
      const local = { body: { ...body }, template: template && structuredClone(template) };
      for (const key of keys) {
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
    },
    onSettled(input: unknown, result: unknown) {
      if (!state.enabled) {
        return;
      }
      const original = asOptionalRecord(input);
      const local = original && controls.get(original);
      if (original) {
        controls.delete(original);
      }
      const replacement = asOptionalRecord(result);
      if (!replacement || replacement === input) {
        return;
      }
      if (local) {
        controls.set(replacement, local);
      }
      if (local && original && retainsCopiedClear(replacement)) {
        copies.set(
          replacement,
          captureCopiedEdits(original, replacement, body, template, thinking),
        );
      } else {
        copies.delete(replacement);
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
          const existing = asOptionalRecord(payload.chat_template_kwargs);
          // A second spread snapshots live getters on the issued receiver.
          // A detached custom record still owns its original spread behavior.
          const issued = local?.issuedTemplate;
          const merged =
            issued &&
            policy?.isCopy(payload) &&
            (!existing || existing === issued || isDataRecord(existing))
              ? issued
              : existing
                ? { ...existing, ...template }
                : template;
          payload.chat_template_kwargs = merged;
          if (local) {
            local.issuedTemplate = merged;
          }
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
      undefined,
      policy,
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
