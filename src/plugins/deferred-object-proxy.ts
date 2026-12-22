export function createDeferredObjectProxy<T extends object>(params: {
  resolve: () => T;
  isResolved?: () => boolean;
  onError?: (error: unknown) => never;
}): T {
  const { resolve, onError } = params;
  let touched = false;
  const isResolved = params.isResolved ?? (() => touched);
  // SAFETY: Proxy traps mirror the resolved T owner onto this target object.
  const target = {} as T;

  const run = <R>(fn: (owner: T) => R): R => {
    try {
      const owner = resolve();
      touched = true;
      return fn(owner);
    } catch (error) {
      if (onError) {
        return onError(error);
      }
      throw error;
    }
  };

  const mirrorDescriptor = (owner: T, prop: PropertyKey): PropertyDescriptor | undefined => {
    const descriptor = Reflect.getOwnPropertyDescriptor(owner, prop);
    if (descriptor) {
      if (Reflect.isExtensible(target) || Object.hasOwn(target, prop)) {
        Reflect.defineProperty(target, prop, descriptor);
      }
      return Object.hasOwn(target, prop) ? descriptor : { ...descriptor, configurable: true };
    }
    Reflect.deleteProperty(target, prop);
    return undefined;
  };

  const syncTarget = (owner: T): void => {
    const ownerKeys = Reflect.ownKeys(owner);
    const ownerKeySet = new Set<PropertyKey>(ownerKeys);
    for (const prop of Reflect.ownKeys(target)) {
      if (!ownerKeySet.has(prop)) {
        Reflect.deleteProperty(target, prop);
      }
    }
    for (const prop of ownerKeys) {
      const descriptor = Reflect.getOwnPropertyDescriptor(owner, prop);
      if (descriptor && (Reflect.isExtensible(target) || Object.hasOwn(target, prop))) {
        Reflect.defineProperty(target, prop, descriptor);
      }
    }
    const proto = Reflect.getPrototypeOf(owner);
    if (Reflect.getPrototypeOf(target) !== proto && Reflect.isExtensible(target)) {
      Reflect.setPrototypeOf(target, proto);
    }
    if (!Reflect.isExtensible(owner) && Reflect.isExtensible(target)) {
      Reflect.preventExtensions(target);
    }
  };

  const proxy: T = new Proxy(target, {
    get(_proxyTarget, prop, receiver) {
      if (!isResolved() && prop === "then") {
        return undefined;
      }
      return run((owner) => Reflect.get(owner, prop, receiver === proxy ? owner : receiver));
    },
    set(_proxyTarget, prop, value, receiver) {
      return run((owner) => {
        const updated = Reflect.set(owner, prop, value, receiver === proxy ? owner : receiver);
        if (updated) {
          mirrorDescriptor(owner, prop);
        }
        return updated;
      });
    },
    has(_proxyTarget, prop) {
      if (!isResolved() && prop === "then") {
        return false;
      }
      return run((owner) => {
        const present = Reflect.has(owner, prop);
        if (!present) {
          Reflect.deleteProperty(target, prop);
        }
        return present;
      });
    },
    ownKeys() {
      return run((owner) => {
        syncTarget(owner);
        return Reflect.ownKeys(owner);
      });
    },
    getOwnPropertyDescriptor(_proxyTarget, prop) {
      if (!isResolved() && prop === "then") {
        return undefined;
      }
      return run((owner) => mirrorDescriptor(owner, prop));
    },
    defineProperty(_proxyTarget, prop, attributes) {
      return run((owner) => {
        const defined = Reflect.defineProperty(owner, prop, attributes);
        if (defined) {
          mirrorDescriptor(owner, prop);
        }
        return defined;
      });
    },
    deleteProperty(_proxyTarget, prop) {
      return run(
        (owner) => Reflect.deleteProperty(owner, prop) && Reflect.deleteProperty(target, prop),
      );
    },
    isExtensible() {
      return run((owner) => {
        const extensible = Reflect.isExtensible(owner);
        if (!extensible) {
          syncTarget(owner);
        }
        return extensible;
      });
    },
    preventExtensions() {
      return run((owner) => {
        if (!Reflect.preventExtensions(owner)) {
          return false;
        }
        syncTarget(owner);
        return true;
      });
    },
    getPrototypeOf() {
      return run((owner) => Reflect.getPrototypeOf(owner));
    },
    setPrototypeOf(_proxyTarget, prototype) {
      return run(
        (owner) =>
          Reflect.setPrototypeOf(owner, prototype) && Reflect.setPrototypeOf(target, prototype),
      );
    },
  });

  return proxy;
}
