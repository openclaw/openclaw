import {
  hasMutableModelPayloadHook,
  markModelPayloadObserver,
} from "@openclaw/ai/internal/model-request-body";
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

const copiedEffortClears = Symbol.for("openclaw.copiedEffortClears");
export const observePayloadCopies = Symbol("observePayloadCopies");

type CopyPolicy = {
  preserveCopiedClear?: boolean;
  normalizeReplay?: (payload: Record<string, unknown>) => void;
  [observePayloadCopies]?: () => {
    copies: WeakMap<object, object>;
    issued(input: Record<string, unknown>): void;
    replaced(input: Record<string, unknown>, replacement: Record<string, unknown>): void;
  };
};

type PatchOptions = NonNullable<Parameters<StreamFn>[2]> & {
  [copiedEffortClears]?: WeakMap<object, object>;
};

export function streamWithPayloadPatch(
  underlying: StreamFn,
  model: Parameters<StreamFn>[0],
  context: Parameters<StreamFn>[1],
  options: Parameters<StreamFn>[2],
  patchPayload: (payload: Record<string, unknown>) => void,
  reconcileEdit?: (payload: Record<string, unknown>, restore: () => void) => void,
  copyPolicy?: CopyPolicy,
): ReturnType<StreamFn> {
  const patchOptions: PatchOptions | undefined = options;
  const originalOnPayload = options?.onPayload;
  const observe = copyPolicy?.[observePayloadCopies];
  const observer = observe && hasMutableModelPayloadHook(originalOnPayload) ? observe() : undefined;
  return underlying(model, context, {
    ...options,
    ...(observer && { [copiedEffortClears]: observer.copies }),
    onPayload: markModelPayloadObserver(
      wrapProviderPayloadHook(
        (payload) => originalOnPayload?.(payload, model),
        (payload, result) => {
          const replacement = asOptionalObjectRecord(result);
          const edited = asOptionalObjectRecord(payload);
          if (replacement && replacement !== payload) {
            if (edited) {
              observer?.replaced(edited, replacement);
            }
            if (
              copyPolicy?.preserveCopiedClear &&
              edited &&
              patchOptions?.[copiedEffortClears]?.get(edited) === replacement
            ) {
              // Configuration can install a new history after the first provider pass.
              // Normalize that history without regenerating the cleared effort.
              copyPolicy.normalizeReplay?.(replacement);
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
            observer?.issued(input);
          }
        },
      ),
      originalOnPayload,
    ),
  });
}
