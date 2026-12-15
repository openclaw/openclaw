import { getSecretRedactionRegistryRevision } from "./secret-redaction-registry.js";

export function createSupportKeyChecker(redact: (key: string) => string) {
  const captures = new WeakMap<object, { revision: number; keys: Set<string> }>();
  return (key: string, context: object): boolean => {
    const revision = getSecretRedactionRegistryRevision();
    let checked = captures.get(context);
    if (checked?.revision !== revision) {
      checked = { revision, keys: new Set() };
      captures.set(context, checked);
    }
    if (checked.keys.has(key)) {
      return true;
    }
    if (redact(key) !== key) {
      return false;
    }
    if (checked.keys.size < 1000) {
      checked.keys.add(key);
    }
    return true;
  };
}
