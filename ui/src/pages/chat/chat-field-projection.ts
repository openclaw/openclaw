import { getObserver, type Signal } from "@solidjs/signals";
import { createDetachedSignal } from "../../lib/reactive/detached-root.ts";

export function projectChatFields<T extends object>(owner: T, keys?: readonly (keyof T)[]): T;
export function projectChatFields(
  owner: object,
  keys: readonly PropertyKey[] = Object.keys(owner),
): object {
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, key);
    if (!descriptor?.configurable || !descriptor.writable || !("value" in descriptor)) {
      continue;
    }
    let value: unknown = descriptor.value;
    let publication: Signal<{ value: unknown }> | undefined;
    Object.defineProperty(owner, key, {
      configurable: true,
      enumerable: descriptor.enumerable,
      get() {
        if (getObserver()) {
          // The host owns publication; a transient first reader must not pin
          // its disposed memo and message bodies through the signal's owner.
          publication ??= createDetachedSignal({ value }, { ownedWrite: true });
          publication[0]();
        }
        return value;
      },
      set(next: unknown) {
        if (Object.is(value, next)) {
          return;
        }
        value = next;
        publication?.[1]({ value });
      },
    });
  }
  return owner;
}
