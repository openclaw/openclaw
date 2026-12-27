import { markModelPayloadObserver } from "@openclaw/ai/internal/model-request-body";
import type { StreamFn } from "@openclaw/llm-core";
import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import {
  asOptionalObjectRecord,
  asOptionalRecord,
} from "@openclaw/normalization-core/record-coerce";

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
    copies: WeakMap<
      object,
      {
        prepare?: (
          original: Record<string, unknown>,
          merged: Record<string, unknown>,
        ) => () => void;
      }
    >;
  };
};

// Only an own null retained on the copy can survive into a later provider
// patch. An earlier patch or explicit restore can remove or replace it.
function copiedClear(payload: Record<string, unknown>, options: PatchOptions | undefined) {
  const clear = options?.[copiedPayloadOverrides]?.copies.get(payload);
  return clear && Object.hasOwn(payload, "reasoning_effort") && payload.reasoning_effort === null
    ? clear
    : undefined;
}

export function keepsCopiedClear(
  payload: Record<string, unknown>,
  options: Parameters<StreamFn>[2],
) {
  return copiedClear(payload, options) !== undefined;
}

// Generation controls belong to the provider. A copied clear may also
// carry an explicit disable that agrees with the provider's cleanup.
export function retainReasoningOptions(
  payload: Record<string, unknown>,
  source: unknown,
  keepDisabled = false,
) {
  const options = { ...asOptionalRecord(source) };
  if (!keepDisabled || options.enabled !== false) {
    delete options.enabled;
  }
  delete options.effort;
  delete options.max_tokens;
  if (Object.keys(options).length) {
    payload.reasoning = options;
  } else {
    delete payload.reasoning;
  }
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

// Commit validation without moving restored fields to the end of a cached
// prompt or changing the identity of the object returned by the hook.
function applyValidatedPayload(
  target: Record<string, unknown>,
  validated: Record<string, unknown>,
  before: Record<string, unknown>,
): void {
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
            const clear = copiedClear(replacement, patchOptions);
            if (clear && edited) {
              const before = { ...replacement };
              const validated = { ...before };
              // The host merges nested edits once. Later providers must keep
              // earlier cleanup and only carry the retained scalar forward.
              const restore = clear.prepare?.(edited, validated);
              delete clear.prepare;
              patchPayload(validated);
              validated.reasoning_effort = null;
              restore?.();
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
