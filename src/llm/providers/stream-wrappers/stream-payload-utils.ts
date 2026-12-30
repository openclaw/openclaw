import {
  hasMutableModelPayloadHook,
  markModelPayloadObserver,
} from "@openclaw/ai/internal/model-request-body";
import type { StreamFn } from "@openclaw/llm-core";
import { isPromiseLike } from "@openclaw/normalization-core/promise-like";

type PayloadHook = NonNullable<NonNullable<Parameters<StreamFn>[2]>["onPayload"]>;

/** Settle the caller hook once, then let provider policy select the outgoing payload. */
export function wrapProviderPayloadHook(
  onPayload: PayloadHook | undefined,
  after: (payload: unknown, result: unknown, model: Parameters<PayloadHook>[1]) => unknown,
  before?: (payload: unknown, model: Parameters<PayloadHook>[1]) => void,
  /** The before/after callbacks preserve retained input items; caller hooks remain editable. */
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

/** Policy patches own request fields; they never mutate retained Responses input items. */
export function streamWithPayloadPatch(
  underlying: StreamFn,
  model: Parameters<StreamFn>[0],
  context: Parameters<StreamFn>[1],
  options: Parameters<StreamFn>[2],
  patchPayload: (payload: Record<string, unknown>) => void,
): ReturnType<StreamFn> {
  return streamWithPayloadPolicy(underlying, model, context, options, patchPayload);
}

// Request-local handoff across bundled wrappers, including separately loaded providers.
export const requestThinking = Symbol.for("openclaw.requestThinking");
const copiedEffortClears = Symbol.for("openclaw.copiedEffortClears");
type CopyObserver = {
  copies: WeakMap<object, object>;
  issued(input: Record<string, unknown>): void;
  replaced(input: Record<string, unknown>, replacement: Record<string, unknown>): void;
};

export function streamWithPayloadPolicy(
  underlying: StreamFn,
  model: Parameters<StreamFn>[0],
  context: Parameters<StreamFn>[1],
  options: Parameters<StreamFn>[2],
  patchPayload: (payload: Record<string, unknown>) => void,
  observe?: () => CopyObserver,
): ReturnType<StreamFn> {
  const originalOnPayload = options?.onPayload;
  const observer = observe && hasMutableModelPayloadHook(originalOnPayload) ? observe() : undefined;
  const patchOptions = options as typeof options & {
    [copiedEffortClears]?: WeakMap<object, object>;
    [requestThinking]?: unknown;
  };
  const incoming = patchOptions?.[copiedEffortClears];
  const localThinking = patchOptions?.[requestThinking];
  return underlying(model, context, {
    ...options,
    ...(observer && { [copiedEffortClears]: observer.copies }),
    onPayload: markModelPayloadObserver(
      wrapProviderPayloadHook(
        (payload) => originalOnPayload?.(payload, model),
        (payload, result) => {
          // Replacement bodies need the patch too; in-place caller overrides retain precedence.
          if (result && typeof result === "object" && result !== payload) {
            // SAFETY: the replacement is an object; patches access named request fields.
            const replacement = result as Record<string, unknown>;
            let input: Record<string, unknown> | undefined;
            if (payload && typeof payload === "object") {
              // SAFETY: the observer reads named fields on the original request object checked above.
              input = payload as Record<string, unknown>;
              observer?.replaced(input, replacement);
            }
            const copied =
              input &&
              incoming?.get(input) === replacement &&
              replacement.reasoning_effort === null;
            const configured = copied
              ? Object.fromEntries(
                  ["thinking", "enable_thinking", "chat_template_kwargs"]
                    .filter((key) => Object.hasOwn(replacement, key))
                    .map((key) => [key, replacement[key]]),
                )
              : undefined;
            // Provider wrappers reapply defaults on replacements. Retain only the
            // configured object owned by this request, including in-place hook edits.
            const keepThinking =
              localThinking !== undefined && replacement.thinking === localThinking;
            patchPayload(replacement);
            if (keepThinking) {
              replacement.thinking = localThinking;
            }
            if (copied) {
              Object.assign(replacement, configured, { reasoning_effort: null });
            }
          }
          return result;
        },
        (payload) => {
          // Payload hooks receive mutable request objects before the sender uses them.
          if (payload && typeof payload === "object") {
            // SAFETY: the hook receives a mutable request object, checked above before patching named fields.
            const input = payload as Record<string, unknown>;
            patchPayload(input);
            observer?.issued(input);
          }
        },
      ),
      originalOnPayload,
    ),
  });
}
