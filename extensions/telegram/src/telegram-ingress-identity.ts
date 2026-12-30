const identityKeys = new Set(["from", "sender_chat", "chat", "user", "sender_user"]);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Returns the policy replacement with every Telegram identity object taken from
 * the provider's original update at the same path (from, sender_chat, chat, user,
 * sender_user); identity the policy introduces is dropped.
 */
export function restoreTelegramProviderIdentity(original: unknown, replacement: unknown): unknown {
  const ancestors = new WeakSet<object>();
  function restore(source: unknown, target: unknown): unknown {
    if (!isObject(target)) {
      return target;
    }
    if (ancestors.has(target)) {
      throw new Error("Telegram ingress replacement cannot contain cycles");
    }
    ancestors.add(target);
    if (!Array.isArray(target) && Object.getPrototypeOf(target) !== Object.prototype) {
      ancestors.delete(target);
      return target;
    }
    const result = Array.isArray(target) ? Array.from({ length: target.length }) : {};
    for (const [key, value] of Object.entries(target)) {
      const hasProviderValue = isObject(source) && Object.hasOwn(source, key);
      const providerValue = hasProviderValue ? source[key] : undefined;
      const isIdentity = identityKeys.has(key) && isObject(value);
      if (isIdentity && !hasProviderValue) {
        continue;
      }
      Object.defineProperty(result, key, {
        value: isIdentity ? structuredClone(providerValue) : restore(providerValue, value),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    ancestors.delete(target);
    return result;
  }
  return restore(original, structuredClone(replacement));
}
