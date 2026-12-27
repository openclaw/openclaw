import { isDeepStrictEqual } from "node:util";
import type { TransportStream } from "@openclaw/ai/transports";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  applyValidatedPayload,
  copiedPayloadOverrides,
  retainReasoningOptions,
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

function prepareCopiedClear(
  payload: Record<string, unknown>,
  body: Record<string, unknown>,
  template: Record<string, unknown> | undefined,
  switches: WeakMap<object, unknown> | undefined,
  thinking: WeakMap<object, object> | undefined,
) {
  const bodyTemplate = asOptionalRecord(body.chat_template_kwargs);
  const configured = bodyTemplate ?? template;
  const input = asOptionalRecord(payload.chat_template_kwargs);
  const returnedThinking = asOptionalRecord(payload.thinking);
  const reasoning = isDeepStrictEqual(payload.reasoning, body.reasoning)
    ? payload.reasoning
    : undefined;
  // Compare only configured reasoning controls. A deep copy loses object
  // identity, and a newly injected field still needs full provider cleanup.
  const keepSwitch =
    Object.hasOwn(body, "enable_thinking") &&
    isDeepStrictEqual(payload.enable_thinking, body.enable_thinking);
  const keptThinking = isDeepStrictEqual(returnedThinking, body.thinking)
    ? returnedThinking
    : undefined;
  const restore = (original: Record<string, unknown>, checked: Record<string, unknown>) => {
    checked.reasoning_effort = null;
    // A template-only provider removes the top-level switch. Restoring
    // it would send two potentially conflicting controls on a copy.
    if (keepSwitch && Object.hasOwn(checked, "enable_thinking")) {
      checked.enable_thinking = payload.enable_thinking;
    }
    // A provider can strip or backfill replay while setting the mode. Never
    // override that mode or recreate a switch the provider removed.
    const mode = asOptionalRecord(checked.thinking);
    if (keptThinking && mode && mode.type === keptThinking.type && !thinking?.has(mode)) {
      checked.thinking = { ...keptThinking, ...mode };
    }
    // A provider can remove generation controls when thinking is off.
    // Keep configured response options without undoing that decision.
    if (reasoning !== undefined && !Object.hasOwn(checked, "reasoning")) {
      retainReasoningOptions(checked, reasoning, true);
    }
    const validated = asOptionalRecord(checked.chat_template_kwargs);
    if (input && configured && validated) {
      const hasSwitch = Object.hasOwn(configured, "enable_thinking");
      const enabled = switches?.get(original);
      if (input.enable_thinking !== enabled) {
        return;
      }
      // The provider can move a top-level switch into its template. An
      // unrelated template option must not drop the only switch on the wire.
      const movedSwitch = keepSwitch && !Object.hasOwn(checked, "enable_thinking");
      const output = { ...validated };
      if (
        Object.hasOwn(configured, "reasoning_effort") &&
        input.reasoning_effort === configured.reasoning_effort
      ) {
        output.reasoning_effort = configured.reasoning_effort;
      }
      if (hasSwitch) {
        output.enable_thinking = enabled;
      } else if (bodyTemplate && !movedSwitch) {
        delete output.enable_thinking;
      }
      if (
        bodyTemplate &&
        !movedSwitch &&
        !Object.hasOwn(bodyTemplate, "preserve_thinking") &&
        !Object.hasOwn(input, "preserve_thinking")
      ) {
        delete output.preserve_thinking;
      }
      checked.chat_template_kwargs = applyValidatedPayload({ ...input }, output);
    }
  };

  return (original: Record<string, unknown>, merged: Record<string, unknown>) => {
    const issued = asOptionalRecord(original.thinking);
    const saved = issued && thinking?.get(issued);
    if (
      thinking &&
      saved &&
      issued &&
      merged.thinking === issued &&
      returnedThinking &&
      returnedThinking !== issued &&
      returnedThinking.type === issued.type
    ) {
      // Register only a request-local copy. Reconciliation can reapply the
      // provider patch without mistaking it for a new thinking mode.
      const edited = { ...returnedThinking };
      thinking.set(edited, saved);
      merged.thinking = edited;
    }
    const prior = asOptionalRecord(original.chat_template_kwargs);
    const mergedTemplate = asOptionalRecord(merged.chat_template_kwargs);
    if (configured && input && prior && mergedTemplate && input !== prior) {
      // The configured option wins on replacement. A clone has no usable
      // identity, so it must keep all configured keys to carry nested edits.
      const edited = { ...mergedTemplate };
      for (const key of Object.keys(configured)) {
        const option = asOptionalRecord(configured[key]);
        const returned = asOptionalRecord(input[key]);
        if (
          option &&
          returned &&
          prior[key] === mergedTemplate[key] &&
          Object.keys(option).every((name) => Object.hasOwn(returned, name))
        ) {
          edited[key] = returned;
        }
      }
      merged.chat_template_kwargs = edited;
    }
    return () => restore(original, merged);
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
  const copies = new WeakMap<object, ReturnType<typeof prepareCopiedClear>>();
  const thinking = asOptionalRecord(body.thinking) ? new WeakMap<object, object>() : undefined;
  const switches =
    template || body.chat_template_kwargs ? new WeakMap<object, unknown>() : undefined;
  return {
    // Both merges must use the same request-local controls. Cloning again
    // on a replacement would undo edits the hook made before copying.
    controlsFor(payload: Record<string, unknown>) {
      const original = controls.get(payload);
      if (original) {
        controls.delete(payload);
        return original;
      }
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
      [copiedPayloadOverrides]: { copies, thinking },
      onPayload: wrapProviderPayloadHook(
        options.onPayload,
        (input, result) => {
          const original = asOptionalRecord(input);
          const local = original && controls.get(original);
          if (original) {
            controls.delete(original);
          }
          const copy = asOptionalRecord(result);
          if (copy && copy !== input) {
            if (local) {
              controls.set(copy, local);
            }
            // Record the retained clear before the extra body is reapplied to a copy.
            if (Object.hasOwn(copy, "reasoning_effort") && copy.reasoning_effort === null) {
              copies.set(copy, prepareCopiedClear(copy, body, template, switches, thinking));
            } else {
              copies.delete(copy);
            }
          }
          return result;
        },
        (input) => {
          const current = asOptionalRecord(input);
          if (!current) {
            return;
          }
          switches?.set(current, asOptionalRecord(current.chat_template_kwargs)?.enable_thinking);
        },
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
