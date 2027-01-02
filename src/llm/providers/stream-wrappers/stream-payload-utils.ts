import {
  hasMutableModelPayloadHook,
  markModelPayloadObserver,
  someModelPayloadHook,
} from "@openclaw/ai/internal/model-request-body";
import type { StreamFn } from "@openclaw/llm-core";
import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";

type PayloadHook = NonNullable<NonNullable<Parameters<StreamFn>[2]>["onPayload"]>;

const sessionPayloadSelections = new WeakMap<object, { result: unknown }>();
const sessionPayloadHooks = new WeakMap<object, () => boolean>();

export function markBeforeProviderRequestHook(hook: PayloadHook, isActive: () => boolean): void {
  sessionPayloadHooks.set(hook, isActive);
}

export function settleBeforeProviderRequestPayload(payload: unknown, result: unknown): unknown {
  const input = asOptionalObjectRecord(payload);
  if (input) {
    sessionPayloadSelections.set(input, { result });
  }
  return result;
}

export function wrapProviderPayloadHook(
  onPayload: PayloadHook | undefined,
  after: (
    payload: unknown,
    result: unknown,
    model: Parameters<PayloadHook>[1],
    fromSession?: true,
  ) => unknown,
  before?: (payload: unknown, model: Parameters<PayloadHook>[1]) => void,
  inputObserver = false,
): PayloadHook {
  const hook: PayloadHook = (payload, model) => {
    before?.(payload, model);
    const input = asOptionalObjectRecord(payload);
    const previousSelection = input && sessionPayloadSelections.get(input);
    const result = onPayload?.(payload, model);
    const settle = (resolved: unknown) => {
      const selection = input && sessionPayloadSelections.get(input);
      if (!selection || selection === previousSelection || !Object.is(selection.result, resolved)) {
        return after(payload, resolved, model);
      }
      const finalized = after(payload, resolved, model, true);
      if (Object.is(finalized, resolved)) {
        return finalized;
      }
      const mark = (value: unknown) => settleBeforeProviderRequestPayload(payload, value);
      return isPromiseLike(finalized) ? Promise.resolve(finalized).then(mark) : mark(finalized);
    };
    return isPromiseLike(result) ? Promise.resolve(result).then(settle) : settle(result);
  };
  return inputObserver ? markModelPayloadObserver(hook, onPayload) : hook;
}

export const REASONING_GENERATION_KEYS = ["enabled", "effort", "max_tokens"] as const;

export const requestThinking = Symbol.for("openclaw.requestThinking");
const copiedEffortClears = Symbol.for("openclaw.copiedEffortClears");
type CopyObserver = {
  copies: WeakMap<object, object>;
  issued(input: Record<string, unknown>): void;
  replaced(input: Record<string, unknown>, replacement: Record<string, unknown>): void;
};
type PayloadPolicy = {
  reconcileCopy?: (payload: Record<string, unknown>, restore: () => void) => void;
  prepareSession?: (payload: Record<string, unknown>) => void;
  reconcileSession?: (
    payload: Record<string, unknown>,
    restore: () => void,
    input: Record<string, unknown>,
  ) => void;
  observe?: () => CopyObserver;
};

type PatchOptions = NonNullable<Parameters<StreamFn>[2]> & {
  [requestThinking]?: { source: unknown; value: unknown };
  [copiedEffortClears]?: () => WeakMap<object, object>;
};

export function resolveRequestThinking(options: PatchOptions | undefined, configured: unknown) {
  const local = options?.[requestThinking];
  return local && local.source === configured ? local.value : configured;
}

export function streamWithPayloadPatch(
  underlying: StreamFn,
  model: Parameters<StreamFn>[0],
  context: Parameters<StreamFn>[1],
  options: Parameters<StreamFn>[2],
  patchPayload: (payload: Record<string, unknown>) => void,
  reconcileEdit?: (payload: Record<string, unknown>, restore: () => void) => void,
): ReturnType<StreamFn> {
  return streamWithPayloadPolicy(underlying, model, context, options, patchPayload, reconcileEdit);
}

export function streamWithPayloadPolicy(
  underlying: StreamFn,
  model: Parameters<StreamFn>[0],
  context: Parameters<StreamFn>[1],
  options: Parameters<StreamFn>[2],
  patchPayload: (payload: Record<string, unknown>) => void,
  reconcileEdit?: (payload: Record<string, unknown>, restore: () => void) => void,
  copyPolicy?: PayloadPolicy,
): ReturnType<StreamFn> {
  const patchOptions: PatchOptions | undefined = options;
  const originalOnPayload = options?.onPayload;
  const prepareSession =
    copyPolicy?.prepareSession &&
    someModelPayloadHook(originalOnPayload, (hook) => sessionPayloadHooks.get(hook)?.() === true)
      ? copyPolicy.prepareSession
      : undefined;
  const observe =
    copyPolicy?.observe && hasMutableModelPayloadHook(originalOnPayload)
      ? copyPolicy.observe
      : undefined;
  let observer: CopyObserver | undefined;
  const incoming = copyPolicy?.reconcileCopy && patchOptions?.[copiedEffortClears]?.();
  return underlying(model, context, {
    ...options,
    ...(observe && { [copiedEffortClears]: () => (observer ??= observe()).copies }),
    onPayload: markModelPayloadObserver(
      wrapProviderPayloadHook(
        (payload) => originalOnPayload?.(payload, model),
        (payload, result, _model, fromSession) => {
          const replacement = asOptionalObjectRecord(result);
          const edited = asOptionalObjectRecord(payload);
          const effective = result === undefined ? edited : replacement;
          const copied = replacement !== undefined && replacement !== payload;
          if (copied && edited) {
            observer?.replaced(edited, replacement);
          }
          if (fromSession && effective && edited && copyPolicy?.reconcileSession) {
            copyPolicy.reconcileSession(effective, () => patchPayload(effective), edited);
          } else if (
            copied &&
            edited &&
            copyPolicy?.reconcileCopy &&
            incoming?.get(edited) === replacement
          ) {
            copyPolicy.reconcileCopy(replacement, () => patchPayload(replacement));
          } else if (fromSession && effective && reconcileEdit) {
            reconcileEdit(effective, () => patchPayload(effective));
          } else if (copied) {
            patchPayload(replacement);
          } else if (prepareSession && effective) {
            patchPayload(effective);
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
            (prepareSession ?? patchPayload)(input);
            observer?.issued(input);
          }
        },
      ),
      originalOnPayload,
    ),
  });
}
