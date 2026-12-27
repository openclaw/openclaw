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
  copiedClearOptions?: Parameters<StreamFn>[2],
): PayloadHook {
  enableCopiedClear(copiedClearOptions);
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
    enabled: boolean;
    thinking?: WeakMap<object, object>;
    copies: WeakMap<object, (() => void) | null>;
  };
};

// Opt in before the transport calls the outer payload policy. The policy
// must leave other providers' merge order and replacement fields alone.
function enableCopiedClear(options: Parameters<StreamFn>[2]) {
  const patchOptions: PatchOptions | undefined = options;
  const state = patchOptions?.[copiedPayloadOverrides];
  if (state) {
    state.enabled = true;
  }
}

// Each provider checks that the copy still owns the clear before restoring it.
export function prepareCopiedClear(
  payload: Record<string, unknown>,
  options: Parameters<StreamFn>[2],
) {
  const patchOptions: PatchOptions | undefined = options;
  const copies = patchOptions?.[copiedPayloadOverrides]?.copies;
  const prepare = copies?.get(payload);
  if (
    !copies ||
    prepare === undefined ||
    !Object.hasOwn(payload, "reasoning_effort") ||
    payload.reasoning_effort !== null
  ) {
    return false;
  }
  if (prepare) {
    // A later provider can validate the same clear, but must not replay
    // nested edits after the first provider has removed unsupported options.
    copies.set(payload, null);
    prepare();
  }
  return true;
}

// Providers re-check the same configured object after an in-place callback.
// Only clones issued by this request inherit that identity during validation.
export function matchingConfiguredThinking(
  payload: Record<string, unknown>,
  configured: unknown,
  options: Parameters<StreamFn>[2],
): unknown {
  if (configured === undefined) {
    return undefined;
  }
  // The property's getter can be stateful. Consumers must inspect the same
  // value that matched the configuration, including a request-local edit.
  const thinking = payload.thinking;
  if (thinking === configured) {
    return thinking;
  }
  const patchOptions: PatchOptions | undefined = options;
  const local = asOptionalObjectRecord(thinking);
  return local && patchOptions?.[copiedPayloadOverrides]?.thinking?.get(local) === configured
    ? local
    : undefined;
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

export function streamWithPayloadPatch(
  underlying: StreamFn,
  model: Parameters<StreamFn>[0],
  context: Parameters<StreamFn>[1],
  options: Parameters<StreamFn>[2],
  patchPayload: (payload: Record<string, unknown>) => void,
  reconcileEdit?: (payload: Record<string, unknown>, restore: () => void) => void,
  copyPolicy: {
    preserveCopiedClear?: boolean | "prepare-only";
    onSettled?: (input: unknown, result: unknown) => void;
  } = {},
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
          // Inspect the settled result once. Wrapping the hook again probes a
          // synchronous replacement's then getter twice before the host merge.
          copyPolicy.onSettled?.(payload, result);
          const replacement = asOptionalObjectRecord(result);
          const edited = asOptionalObjectRecord(payload);
          if (replacement && replacement !== payload) {
            const clear = edited && prepareCopiedClear(replacement, patchOptions);
            patchPayload(replacement);
            // Switch-only routes need the nested edits but own the omission.
            // A provider may also have run a getter that changed the scalar.
            if (clear && copyPolicy.preserveCopiedClear === true) {
              const effort = Object.getOwnPropertyDescriptor(replacement, "reasoning_effort");
              if (effort ? effort.writable : reconcileEdit && Object.isExtensible(replacement)) {
                replacement.reasoning_effort = null;
                reconcileEdit?.(replacement, () => patchPayload(replacement));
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
        false,
        patchOptions,
      ),
      originalOnPayload,
    ),
  });
}
