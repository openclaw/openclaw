import type { TransportStream } from "@openclaw/ai/transports";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  copiedPayloadOverrides,
  copyWithClearedEffort,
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
      hasPayloadSerializer(copy) ||
      (original &&
        (Array.isArray(original) !== Array.isArray(copy) || !retainsConfiguredKeys(original, copy)))
    ) {
      return false;
    }
    seen.add(copy);
    for (const key of Object.keys(copy)) {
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

function retainedClear(copy: Record<string, unknown>, scalar: PropertyDescriptor) {
  // A read/write accessor can require the configured assignment first.
  // A failed read cannot establish a clear. Leave the regular merge in
  // charge, including any failures from the actual write or serialization.
  try {
    return copy.reasoning_effort === null;
  } catch (error) {
    if (!scalar.get || !scalar.set) {
      throw error;
    }
    return false;
  }
}

// Custom serializers need the original instance. Avoid calling a lazy
// serializer before transport encoding. Non-callable data is ordinary JSON.
function hasPayloadSerializer(value: object) {
  if (!("toJSON" in value)) {
    return false;
  }
  const seen = new Set<object>();
  for (
    let current: object | null = value;
    current && !seen.has(current);
    current = Reflect.getPrototypeOf(current)
  ) {
    seen.add(current);
    const descriptor = Object.getOwnPropertyDescriptor(current, "toJSON");
    if (descriptor) {
      return descriptor.get !== undefined || typeof descriptor.value === "function";
    }
  }
  return true;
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
  const copiedRecord = (owner: object, key: string) =>
    asOptionalRecord(Object.getOwnPropertyDescriptor(owner, key)?.value);
  const input = configured && copiedRecord(merged, "chat_template_kwargs");
  const returnedThinking = thinking && copiedRecord(merged, "thinking");
  const returnedReasoning = configuredReasoning && copiedRecord(merged, "reasoning");

  // Capture the returned fields before reapplying extra_body. Prepare their
  // detached edits once, before a provider validates the merged request.
  return () => {
    const issued = returnedThinking && copiedRecord(original, "thinking");
    const saved = issued && thinking?.get(issued);
    if (
      thinking &&
      saved &&
      issued &&
      merged.thinking === issued &&
      returnedThinking &&
      returnedThinking !== issued
    ) {
      const edited = copiedValues(returnedThinking, saved);
      if (edited.type === issued.type && retainsConfiguredKeys(saved, edited)) {
        // Register only a request-local copy. Reconciliation can reapply the
        // provider patch without mistaking it for a new thinking mode.
        thinking.set(edited, saved);
        merged.thinking = edited;
      }
    }
    const reasoning = returnedReasoning && copiedRecord(original, "reasoning");
    if (
      reasoning &&
      configuredReasoning &&
      returnedReasoning &&
      merged.reasoning === reasoning &&
      reasoning !== returnedReasoning &&
      retainsConfiguredKeys(configuredReasoning, returnedReasoning)
    ) {
      merged.reasoning = {
        ...reasoning,
        ...reasoningResponseOptions(copiedValues(returnedReasoning, configuredReasoning)),
      };
    }
    if (!configured || !input) {
      return;
    }
    const prior = copiedRecord(original, "chat_template_kwargs");
    const mergedTemplate = asOptionalRecord(merged.chat_template_kwargs);
    if (prior && mergedTemplate && input !== prior && retainsConfiguredKeys(configured, input)) {
      // The configured option wins on replacement. A clone has no usable
      // identity, so it must keep all configured keys to carry nested edits.
      const edited = { ...mergedTemplate };
      for (const key of Object.keys(configured)) {
        const option = asOptionalRecord(configured[key]);
        const issuedOption = copiedRecord(prior, key);
        if (!option || !issuedOption || issuedOption !== copiedRecord(mergedTemplate, key)) {
          continue;
        }
        const returned = copiedRecord(input, key);
        const values = returned && copiedValues(returned, option);
        if (values && retainsConfiguredKeys(option, values)) {
          edited[key] = values;
        }
      }
      merged.chat_template_kwargs = edited;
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
  const copies = new WeakMap<object, { prepare?: () => void }>();
  const thinking = asOptionalRecord(body.thinking) ? new WeakMap<object, object>() : undefined;
  const state = { copies, thinking, enabled: false };
  return {
    // Both merges must use the same request-local controls. Cloning again
    // on a replacement would undo edits the hook made before copying.
    controlsFor(payload: Record<string, unknown>) {
      const original = controls.get(payload);
      if (original) {
        controls.delete(payload);
        if (copies.has(payload)) {
          // Apply the clear last on the replacement. A later switch setter
          // could otherwise change the effort before provider validation.
          delete original.body.reasoning_effort;
          original.body.reasoning_effort = null;
        }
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
          // The configured key order also applies to utility completions.
          // Only a provider that validates copied clears can override it.
          const scalar =
            state.enabled &&
            !hasPayloadSerializer(replacement) &&
            Object.getOwnPropertyDescriptor(replacement, "reasoning_effort");
          const retained = original && scalar && retainedClear(replacement, scalar);
          // A switch setter can share state with the scalar getter. Snapshot
          // the clear before any provider writes a switch or removes a tier.
          const copy =
            retained && (!scalar.writable || !scalar.configurable)
              ? copyWithClearedEffort(replacement, "request")
              : replacement;
          if (local) {
            controls.set(copy, local);
          }
          if (retained) {
            copies.set(copy, {
              prepare: captureCopiedEdits(original, copy, body, template, thinking),
            });
          } else {
            copies.delete(copy);
          }
          return copy;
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
