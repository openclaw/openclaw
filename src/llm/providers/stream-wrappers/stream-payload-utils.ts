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
  [copiedPayloadOverrides]?: WeakMap<
    object,
    (original: Record<string, unknown>, validated: Record<string, unknown>) => void
  >;
};

// Commit validation without moving restored fields to the end of a cached
// prompt or changing the identity of the object returned by the hook.
export function applyValidatedPayload(
  target: Record<string, unknown>,
  validated: Record<string, unknown>,
): Record<string, unknown> {
  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(validated, key)) {
      delete target[key];
    }
  }
  return Object.assign(target, validated);
}

export function streamWithPayloadPatch(
  underlying: StreamFn,
  model: Parameters<StreamFn>[0],
  context: Parameters<StreamFn>[1],
  options: Parameters<StreamFn>[2],
  patchPayload: (payload: Record<string, unknown>) => void,
  reconcileEdit?: (payload: Record<string, unknown>, restore: () => void) => void,
): ReturnType<StreamFn> {
  const patchOptions: PatchOptions | undefined = options;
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
            // The policy hook registers copies during its patch. Only the
            // subsequent provider patches should restore retained overrides.
            const overrides = patchOptions?.[copiedPayloadOverrides];
            const restore = overrides?.get(replacement);
            const validated = restore && edited ? { ...replacement } : replacement;
            patchPayload(validated);
            if (restore && edited) {
              restore(edited, validated);
              applyValidatedPayload(replacement, validated);
              if (reconcileEdit) {
                // Run the same final edits, including key ordering, as an in-place
                // hook. Later tool wrappers must not reverse the provider's decision.
                overrides?.delete(replacement);
                reconcileEdit(replacement, () => patchPayload(replacement));
              }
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
