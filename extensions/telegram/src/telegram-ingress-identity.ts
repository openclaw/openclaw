const identityKeys = new Set([
  "from",
  "sender_chat",
  "chat",
  "user",
  "sender_user",
  "sender_business_bot",
  "via_bot",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function restoreTelegramProviderIdentity(original: unknown, replacement: unknown): unknown {
  const ancestors = new WeakSet<object>();
  function restore(source: unknown, target: unknown): unknown {
    if (typeof target !== "object" || target === null) {
      return target;
    }
    if (ancestors.has(target)) {
      throw new Error("Telegram ingress replacement cannot contain cycles");
    }
    ancestors.add(target);
    try {
      if (Array.isArray(target)) {
        const values: unknown[] = Array.isArray(source) ? source : [];
        return target.map((item, index) => restore(values[index], item));
      }
      if (!isRecord(target) || Object.getPrototypeOf(target) !== Object.prototype) {
        return target;
      }
      const provider = isRecord(source) ? source : {};
      const entries: [string, unknown][] = [];
      for (const [key, value] of Object.entries(target)) {
        if (!identityKeys.has(key)) {
          entries.push([
            key,
            restore(Object.hasOwn(provider, key) ? provider[key] : undefined, value),
          ]);
        }
      }
      for (const key of identityKeys) {
        if (Object.hasOwn(provider, key)) {
          entries.push([key, structuredClone(provider[key])]);
        }
      }
      return Object.fromEntries(entries);
    } finally {
      ancestors.delete(target);
    }
  }
  return restore(original, structuredClone(replacement));
}
