import { markModelPayloadObserver } from "@openclaw/ai/internal/model-request-body";
import type { StreamFn } from "@openclaw/llm-core";
import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";

type PayloadHook = NonNullable<NonNullable<Parameters<StreamFn>[2]>["onPayload"]>;

export function wrapProviderPayloadHook(
  onPayload: PayloadHook | undefined,
  after: (payload: unknown, result: unknown, model: Parameters<PayloadHook>[1]) => unknown,
  before?: (payload: unknown, model: Parameters<PayloadHook>[1]) => void,
  inputObserver = false,
): PayloadHook {
  const hook: PayloadHook = (payload, model) => {
    before?.(payload, model);
    const result = onPayload?.(payload, model);
    return isPromiseLike(result)
      ? Promise.resolve(result).then((resolved) => after(payload, resolved, model))
      : after(payload, result, model);
  };
  return inputObserver ? markModelPayloadObserver(hook, onPayload) : hook;
}

export const copiedPayloadOverrides = Symbol.for("openclaw.copiedPayloadOverrides");

type PatchOptions = NonNullable<Parameters<StreamFn>[2]> & {
  [copiedPayloadOverrides]?: {
    thinking?: WeakMap<object, object>;
    copies: WeakMap<object, { prepare?: () => void }>;
  };
};

// Each provider checks that the copy still owns the clear. Replaying nested
// edits more than once would undo the previous provider's cleanup.
export function prepareCopiedClear(
  payload: Record<string, unknown>,
  options: Parameters<StreamFn>[2],
) {
  const patchOptions: PatchOptions | undefined = options;
  const clear = patchOptions?.[copiedPayloadOverrides]?.copies.get(payload);
  if (!clear || !Object.hasOwn(payload, "reasoning_effort") || payload.reasoning_effort !== null) {
    return false;
  }
  const prepare = clear.prepare;
  if (prepare) {
    delete clear.prepare;
    prepare();
    // Restoring detached controls can also run a switch setter. Preserve
    // the clear here, before the provider decides whether to omit it.
    payload.reasoning_effort = null;
  }
  return true;
}

// Providers re-check the same configured object after an in-place callback.
// Only clones issued by this request inherit that identity during validation.
export function keepsConfiguredThinking(
  payload: Record<string, unknown>,
  configured: unknown,
  options: Parameters<StreamFn>[2],
): boolean {
  if (configured === undefined) {
    return false;
  }
  if (payload.thinking === configured) {
    return true;
  }
  const patchOptions: PatchOptions | undefined = options;
  const local = asOptionalObjectRecord(payload.thinking);
  return (
    local !== undefined &&
    patchOptions?.[copiedPayloadOverrides]?.thinking?.get(local) === configured
  );
}

// Response options can travel with detached edits. The provider decides
// whether its format supports the switch, tier and token budget.
export function reasoningResponseOptions(source: Record<string, unknown> | undefined) {
  const options = { ...source };
  delete options.enabled;
  delete options.effort;
  delete options.max_tokens;
  return options;
}

// Keep the scalar in its original key position for prompt caches. Copy
// descriptors so a provider patch does not read unrelated lazy hook fields.
export function copyWithClearedEffort(target: Record<string, unknown>): Record<string, unknown> {
  const descriptors = Object.getOwnPropertyDescriptors(target);
  // A copied setter can share storage with the real request. Validate the
  // confirmed null as plain data so a generated tier cannot escape the draft.
  descriptors.reasoning_effort = {
    value: null,
    writable: true,
    configurable: true,
    enumerable: descriptors.reasoning_effort?.enumerable,
  };
  return Object.create(Object.getPrototypeOf(target), descriptors);
}

function patchCopiedPayload(
  target: Record<string, unknown>,
  patchPayload: (payload: Record<string, unknown>) => void,
) {
  const draft = copyWithClearedEffort(target);
  patchPayload(draft);
  const updates = Object.getOwnPropertyDescriptors(draft);
  // The provider may delete a whole reasoning object. Only the retained
  // scalar survives the patch, and reconciliation can still reset it.
  for (const key of Object.keys(target)) {
    if (key !== "reasoning_effort" && !Object.hasOwn(updates, key)) {
      delete target[key];
    }
  }
  delete updates.reasoning_effort;
  Object.defineProperties(target, updates);
}

export function streamWithPayloadPatch(
  underlying: StreamFn,
  model: Parameters<StreamFn>[0],
  context: Parameters<StreamFn>[1],
  options: Parameters<StreamFn>[2],
  patchPayload: (payload: Record<string, unknown>) => void,
  reconcileEdit?: (payload: Record<string, unknown>, restore: () => void) => void,
  copyPolicy = { preserveCopiedClear: false },
): ReturnType<StreamFn> {
  // Existing plugins reconcile in-place edits only. A replacement patch can
  // deliberately remove the scalar when the wire format uses nested reasoning.
  const patchOptions: PatchOptions | undefined = copyPolicy.preserveCopiedClear
    ? options
    : undefined;
  const originalOnPayload = options?.onPayload;
  return underlying(model, context, {
    ...options,
    onPayload: markModelPayloadObserver(
      wrapProviderPayloadHook(
        (payload) => originalOnPayload?.(payload, model),
        (payload, result) => {
          const replacement = asOptionalObjectRecord(result);
          const edited = asOptionalObjectRecord(payload);
          if (replacement && replacement !== payload) {
            if (edited && prepareCopiedClear(replacement, patchOptions)) {
              patchCopiedPayload(replacement, patchPayload);
              reconcileEdit?.(replacement, () => patchPayload(replacement));
            } else {
              patchPayload(replacement);
            }
          } else if (originalOnPayload && reconcileEdit && edited) {
            // In-place edits can change independent request fields. A provider
            // may need to repair just one without resetting an accepted effort.
            reconcileEdit(edited, () => patchPayload(edited));
          }
          return result;
        },
        (payload) => {
          const input = asOptionalObjectRecord(payload);
          if (input) {
            patchPayload(input);
          }
        },
      ),
      originalOnPayload,
    ),
  });
}
