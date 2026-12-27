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

export type CopiedClear = {
  prepare?: () => void;
  reinsert?: boolean;
  finish: (validated: PropertyDescriptor | undefined, reinsert?: boolean) => void;
};

type PatchOptions = NonNullable<Parameters<StreamFn>[2]> & {
  [copiedPayloadOverrides]?: {
    enabled: boolean;
    thinking?: WeakMap<object, object>;
    copies: WeakMap<object, CopiedClear>;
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
  return clear;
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

// Data methods own the encoded body. A getter can still return ordinary
// JSON data, so inspect the descriptor without invoking it before encoding.
export function payloadSerializer(value: object): PropertyDescriptor | undefined {
  if (!("toJSON" in value)) {
    return undefined;
  }
  const seen = new Set<object>();
  for (
    let current: object | null = value;
    current && !seen.has(current);
    current = Reflect.getPrototypeOf(current)
  ) {
    seen.add(current);
    const field = Object.getOwnPropertyDescriptor(current, "toJSON");
    if (field) {
      return field.get || typeof field.value === "function" ? field : undefined;
    }
  }
  return undefined;
}

// A switch setter may share storage with effort. Stage only that scalar.
// All other properties stay on the instance so private fields keep working.
export function copyWithClearedEffort(
  target: Record<string, unknown>,
  serializer?: PropertyDescriptor,
) {
  const effort = "reasoning_effort";
  const initial = Object.getOwnPropertyDescriptor(target, effort);
  const scalar: Record<string, unknown> = Object.create(null, {
    [effort]: {
      value: null,
      writable: true,
      configurable: true,
      enumerable: initial?.enumerable,
    },
  });
  const owner = (key: PropertyKey) => (key === effort ? scalar : target);
  // The switch owns the current descriptor. Only replace its value. A
  // locked accessor may be unreadable until its setter has initialized it.
  function commit(field: PropertyDescriptor | undefined, request = target) {
    const current = Object.getOwnPropertyDescriptor(request, effort);
    if (!field) {
      if (!current || Reflect.deleteProperty(request, effort)) {
        return;
      }
    } else if (current?.set && !current.configurable) {
      if (Reflect.set(request, effort, field.value) && request[effort] === field.value) {
        return;
      }
    } else {
      // Preserve the provider write in a serializer's private storage before
      // exposing the clear as data. The original setter may only accept tiers.
      if (current?.set && current.set === initial?.set && validated && payloadSerializer(request)) {
        Reflect.set(request, effort, validated.value);
      }
      const update = current
        ? {
            value: field.value,
            writable: current.writable === true || typeof current.set === "function",
          }
        : field;
      if (Reflect.defineProperty(request, effort, update) || request[effort] === field.value) {
        return;
      }
    }
    throw new TypeError(
      "The payload cannot apply reasoning_effort. Return a plain object from the payload hook.",
    );
  }
  let validated: PropertyDescriptor | undefined;
  let restored = false;
  let copySerializerFirst = serializer?.get && serializer.enumerable;
  function finish(providerField: PropertyDescriptor | undefined, reinsert = false) {
    // Transport filters can copy enumerable fields before JSON encoding.
    // Ordinary getters must already see the final effort on their receiver.
    validated = providerField;
    // A provider may delete effort before the clear is restored. Match the
    // key order of that delete and re-insert on an in-place request.
    restored = reinsert && !providerField;
    const field = Object.getOwnPropertyDescriptor(scalar, effort);
    if (field) {
      // A switch can hide or expose the clear after the hook returns.
      field.enumerable = Object.getOwnPropertyDescriptor(target, effort)?.enumerable ?? true;
      Object.defineProperty(scalar, effort, field);
    }
    commit(field);
  }
  const payload = new Proxy(scalar, {
    get(_object, key, receiver) {
      if (key !== "toJSON") {
        return Reflect.get(owner(key), key);
      }
      // An existing lazy serializer may snapshot the validated request.
      // If it returns data, restore the clear before JSON reads any fields.
      // A serializer installed by a switch sees the final decision throughout.
      copySerializerFirst = false;
      const original = serializer?.get && payloadSerializer(target)?.get === serializer.get;
      if (original) {
        commit(validated);
      }
      const value: unknown = Reflect.get(target, key);
      if (typeof value !== "function") {
        if (original) {
          commit(Object.getOwnPropertyDescriptor(scalar, effort));
        }
        return value;
      }
      return function (this: unknown, ...args: unknown[]): unknown {
        // A transport can copy an enumerable serializer while removing tools.
        // Update only a field that survived the copy. A spread drops hidden
        // effort, and binding the original instance would bring tools back.
        const copy = original && this !== receiver && asOptionalObjectRecord(this);
        if (copy && Object.hasOwn(copy, effort)) {
          commit(validated, copy);
        }
        return Reflect.apply(value, this === receiver ? target : this, args);
      };
    },
    set(_object, key, value: unknown) {
      return Reflect.set(owner(key), key, value);
    },
    deleteProperty(_object, key) {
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
      const keys = Reflect.ownKeys(target);
      // A spread can snapshot derived fields before JSON looks up toJSON.
      // Resolve an enumerable serializer first so those getters see the
      // same effort as the copied method. Ordinary JSON already did this.
      if (copySerializerFirst) {
        const index = keys.indexOf("toJSON");
        const getter = keys.findIndex(
          (key, i) =>
            i < index && typeof Object.getOwnPropertyDescriptor(target, key)?.get === "function",
        );
        if (getter !== -1) {
          keys.splice(index, 1);
          keys.splice(getter, 0, "toJSON");
        }
      }
      const present = Object.hasOwn(scalar, effort);
      if (present && !restored && keys.includes(effort)) {
        return keys;
      }
      const others = keys.filter((key) => key !== effort);
      return present ? [...others, effort] : others;
    },
    getPrototypeOf() {
      return Reflect.getPrototypeOf(target);
    },
  });
  return { payload, finish };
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
            const clear = edited && prepareCopiedClear(replacement, patchOptions);
            if (clear) {
              patchPayload(replacement);
              const validated = Object.getOwnPropertyDescriptor(replacement, "reasoning_effort");
              // Without a reconciler the provider's omission is final. A
              // reconciler can still select a different format for an edit.
              if (reconcileEdit || validated) {
                replacement.reasoning_effort = null;
                reconcileEdit?.(replacement, () => patchPayload(replacement));
              }
              clear.finish(validated, clear.reinsert);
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
