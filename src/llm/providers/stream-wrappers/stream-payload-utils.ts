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
  const thinking = payload.thinking;
  if (thinking === configured) {
    return true;
  }
  const patchOptions: PatchOptions | undefined = options;
  const local = asOptionalObjectRecord(thinking);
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

// Custom serializers need the original instance. Avoid calling a lazy
// serializer before transport encoding. Non-callable data is ordinary JSON.
export function hasPayloadSerializer(value: object) {
  if (!("toJSON" in value)) {
    return false;
  }
  const seen = new Set<object>();
  for (
    let current: object | null = value;
    current && !seen.has(current);
    current = Reflect.getPrototypeOf(current)
  ) {
    seen.add(current);
    const descriptor = Object.getOwnPropertyDescriptor(current, "toJSON");
    if (descriptor) {
      return descriptor.get !== undefined || typeof descriptor.value === "function";
    }
  }
  return true;
}

// A switch setter may change other fields or share storage with effort.
// Isolate only the scalar. Keep all other reads, writes and JSON enumeration
// on the hook's instance, including accessors that use private fields.
export function copyWithClearedEffort(
  target: Record<string, unknown>,
  phase: "request" | "validation",
): Record<string, unknown> {
  const effort = "reasoning_effort";
  const scalar: Record<string, unknown> = Object.create(null, {
    [effort]: {
      value: null,
      writable: true,
      configurable: true,
      enumerable: Object.getOwnPropertyDescriptor(target, effort)?.enumerable,
    },
  });
  const owner = (key: PropertyKey) => (key === effort ? scalar : target);
  // Late serializers read the original receiver. Use a data field if
  // possible. A locked setter can ignore a clear without reporting failure.
  function commitEffort(): boolean {
    const field = Object.getOwnPropertyDescriptor(scalar, effort);
    if (!field) {
      return !Object.hasOwn(target, effort) || Reflect.deleteProperty(target, effort);
    }
    return (
      target[effort] === field.value ||
      Reflect.defineProperty(target, effort, field) ||
      (Reflect.set(target, effort, field.value) && target[effort] === field.value)
    );
  }
  return new Proxy(scalar, {
    get(_object, key, receiver) {
      // A lazy serializer can snapshot fields as soon as it is read.
      if (
        key === "toJSON" &&
        phase === "request" &&
        hasPayloadSerializer(target) &&
        !commitEffort()
      ) {
        throw new TypeError(
          "The custom serializer cannot apply reasoning_effort. Return a plain object from the payload hook.",
        );
      }
      const value: unknown = Reflect.get(owner(key), key);
      if (key !== "toJSON" || typeof value !== "function") {
        return value;
      }
      // Only the proxy needs the original instance for private fields. A
      // transport can copy this method onto a new payload after dropping tools.
      return function (this: unknown, ...args: unknown[]): unknown {
        return Reflect.apply(value, this === receiver ? target : this, args);
      };
    },
    set(_object, key, value: unknown) {
      return Reflect.set(owner(key), key, value);
    },
    deleteProperty(_object, key) {
      // A switch setter may install a serializer that reads the real receiver.
      // Forward final omissions to it. A validation pass can still be undone.
      if (
        key === effort &&
        phase === "request" &&
        Reflect.getOwnPropertyDescriptor(target, key)?.configurable
      ) {
        return Reflect.deleteProperty(target, key) && Reflect.deleteProperty(scalar, key);
      }
      return Reflect.deleteProperty(owner(key), key);
    },
    has(_object, key) {
      return Reflect.has(owner(key), key);
    },
    getOwnPropertyDescriptor(_object, key) {
      const descriptor = Reflect.getOwnPropertyDescriptor(owner(key), key);
      // The proxy owns only the scalar. It cannot expose a non-configurable
      // property that belongs to the underlying request as one of its own.
      return descriptor && { ...descriptor, configurable: true };
    },
    ownKeys() {
      // Preserve the original position of the scalar for prompt caches.
      const keys = Reflect.ownKeys(target);
      if (!Object.hasOwn(scalar, effort)) {
        return keys.filter((key) => key !== effort);
      }
      if (!keys.includes(effort)) {
        keys.push(effort);
      }
      return keys;
    },
    getPrototypeOf() {
      return Reflect.getPrototypeOf(target);
    },
  });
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
              const patched = copyWithClearedEffort(replacement, "validation");
              patchPayload(patched);
              // A reconciler validates the clear and can restore the provider
              // patch. Without one, the provider's deletion is already final.
              if (!reconcileEdit && !Object.hasOwn(patched, "reasoning_effort")) {
                delete replacement.reasoning_effort;
              } else {
                replacement.reasoning_effort = null;
                reconcileEdit?.(replacement, () => patchPayload(replacement));
              }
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
