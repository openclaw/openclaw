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
    enabled: boolean;
    thinking?: WeakMap<object, object>;
    copies: WeakMap<object, { prepare?: () => void }>;
  };
};

// Opt in before the transport calls the outer payload policy. The policy
// must leave other providers' merge order and replacement fields alone.
export function enableCopiedClear(options: Parameters<StreamFn>[2]) {
  const patchOptions: PatchOptions | undefined = options;
  const state = patchOptions?.[copiedPayloadOverrides];
  if (state) {
    state.enabled = true;
  }
}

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
  // A scalar getter can share storage with the switch. Snapshot only the
  // scalar and keep other accessors on the instance that owns their fields.
  descriptors.reasoning_effort = {
    value: null,
    writable: true,
    configurable: true,
    enumerable: descriptors.reasoning_effort?.enumerable,
  };
  function bindAccessor(descriptor: PropertyDescriptor) {
    if (descriptor.get) {
      descriptor.get = descriptor.get.bind(target);
    }
    if (descriptor.set) {
      descriptor.set = descriptor.set.bind(target);
    }
  }
  for (const descriptor of Object.values(descriptors)) {
    bindAccessor(descriptor);
  }

  // A class switch may live on a parent. Bind inherited accessors on a
  // prototype layer so they neither become own fields nor enter the JSON.
  const prototype: object | null = Object.getPrototypeOf(target);
  if (!prototype || prototype === Object.prototype) {
    return Object.create(prototype, descriptors);
  }
  const bound: object = Object.create(prototype);
  const visited = new Set<object>();
  const seen = new Set<PropertyKey>();
  let current: object | null = prototype;
  while (current && current !== Object.prototype && !visited.has(current)) {
    visited.add(current);
    for (const key of Reflect.ownKeys(current)) {
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      const descriptor = Object.getOwnPropertyDescriptor(current, key);
      if (descriptor?.get || descriptor?.set) {
        bindAccessor(descriptor);
        Object.defineProperty(bound, key, descriptor);
      }
    }
    current = Object.getPrototypeOf(current);
  }
  return Object.create(bound, descriptors);
}

function patchCopiedPayload(
  target: Record<string, unknown>,
  patchPayload: (payload: Record<string, unknown>) => void,
) {
  // The provider can write or remove a generated tier. Isolate that field
  // alone, keeping each switch getter and setter on its original receiver.
  let effort: unknown = null;
  patchPayload(
    new Proxy(target, {
      get(object, key) {
        return key === "reasoning_effort" ? effort : Reflect.get(object, key);
      },
      set(object, key, value: unknown) {
        if (key !== "reasoning_effort") {
          return Reflect.set(object, key, value);
        }
        effort = value;
        return true;
      },
      deleteProperty(object, key) {
        if (key !== "reasoning_effort") {
          return Reflect.deleteProperty(object, key);
        }
        effort = undefined;
        return true;
      },
    }),
  );
  // A switch setter may have written directly to the original instance.
  target.reasoning_effort = null;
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
  enableCopiedClear(patchOptions);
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
