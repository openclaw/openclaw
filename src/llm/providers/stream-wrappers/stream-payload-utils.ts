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
    thinking?: WeakMap<object, { source: object; local: object }>;
    copies: WeakMap<
      object,
      (original: Record<string, unknown>, validated: Record<string, unknown>) => void
    >;
  };
};

// Providers re-check the same configured object after an in-place callback.
// Only the clone issued for this payload inherits that identity.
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
  const thinking = patchOptions?.[copiedPayloadOverrides]?.thinking?.get(payload);
  return (
    thinking !== undefined && thinking.source === configured && payload.thinking === thinking.local
  );
}

// Commit validation without moving restored fields to the end of a cached
// prompt or changing the identity of the object returned by the hook.
export function applyValidatedPayload(
  target: Record<string, unknown>,
  validated: Record<string, unknown>,
  before: Record<string, unknown> = target,
): Record<string, unknown> {
  for (const key of Object.keys(before)) {
    if (!Object.hasOwn(validated, key)) {
      delete target[key];
    }
  }
  // A hook can supply getter-only properties. Only commit provider changes.
  for (const [key, value] of Object.entries(validated)) {
    if (!Object.hasOwn(before, key) || !Object.is(before[key], value)) {
      target[key] = value;
    }
  }
  return target;
}

type ReconcileEdit = (payload: Record<string, unknown>, restore: () => void) => void;

export function streamWithPayloadPatch(
  underlying: StreamFn,
  model: Parameters<StreamFn>[0],
  context: Parameters<StreamFn>[1],
  options: Parameters<StreamFn>[2],
  patchPayload: (payload: Record<string, unknown>) => void,
  reconcileEdit?: ReconcileEdit,
): ReturnType<StreamFn> {
  return streamWithPayloadPolicy(underlying, model, context, options, patchPayload, reconcileEdit);
}

export function streamWithPayloadPolicy(
  underlying: StreamFn,
  model: Parameters<StreamFn>[0],
  context: Parameters<StreamFn>[1],
  options: Parameters<StreamFn>[2],
  patchPayload: (payload: Record<string, unknown>) => void,
  editPolicy: ReconcileEdit | "accept" | undefined,
): ReturnType<StreamFn> {
  // Only a provider that accepts or reconciles edits can preserve a clear.
  // A plain patch may deliberately remove the field for its wire format.
  const patchOptions: PatchOptions | undefined = editPolicy ? options : undefined;
  const overrides = patchOptions?.[copiedPayloadOverrides];
  const reconcileEdit = typeof editPolicy === "function" ? editPolicy : undefined;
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
            const restore = overrides?.copies.get(replacement);
            if (restore && edited) {
              overrides?.copies.delete(replacement);
              const before = { ...replacement };
              const validated = { ...before };
              patchPayload(validated);
              restore(edited, validated);
              applyValidatedPayload(replacement, validated, before);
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
