import { isBlockedObjectKey } from "../infra/prototype-keys.js";
import { isCanonicalClawHubPackageName, isExactSemVer } from "../templates/schema-portability.js";
import { normalizePluginPolicyId } from "./plugin-policy-id.js";

export type PluginDependencyReferences = Record<string, { ref: string; version: string }>;

function recordEntries(value: unknown, limit: number): [string, unknown][] {
  if (
    value === null ||
    typeof value !== "object" ||
    (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
  ) {
    throw new Error("Plugin dependencies must contain plain objects");
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length > limit) {
    throw new Error(`Plugin dependencies exceed the limit of ${limit} fields`);
  }
  return keys.map((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== "string" || !descriptor?.enumerable || !("value" in descriptor)) {
      throw new Error("Plugin dependencies must contain enumerable data fields only");
    }
    return [key, descriptor.value];
  });
}

export function parsePluginDependencyReferences(
  value: unknown,
): PluginDependencyReferences | undefined {
  if (value === undefined) {
    return undefined;
  }
  const entries = recordEntries(value, 32);
  const result: PluginDependencyReferences = {};
  const identities = new Set<string>();
  for (const [id, reference] of entries) {
    const identity = normalizePluginPolicyId(id);
    const segments = (id.startsWith("@") ? id.slice(1) : id).split("/");
    if (
      id !== identity ||
      id.length > 214 ||
      !segments.every(isCanonicalClawHubPackageName) ||
      (id.startsWith("@") && segments.length < 2) ||
      isBlockedObjectKey(identity) ||
      identities.has(identity)
    ) {
      throw new Error("Plugin dependency identity must be canonical, unique, and safe");
    }
    identities.add(identity);
    const fields = recordEntries(reference, 2);
    if (fields.length !== 2 || fields.some(([key]) => key !== "ref" && key !== "version")) {
      throw new Error("Plugin dependency references require exactly ref and version");
    }
    const ref = fields.find(([key]) => key === "ref")?.[1];
    const version = fields.find(([key]) => key === "version")?.[1];
    if (
      typeof ref !== "string" ||
      ref.length > 214 ||
      !ref.startsWith("@") ||
      !isCanonicalClawHubPackageName(ref)
    ) {
      throw new Error("Plugin dependency ref must be a canonical @publisher/package");
    }
    if (typeof version !== "string" || version.length > 128 || !isExactSemVer(version)) {
      throw new Error("Plugin dependency version must be an exact semantic version");
    }
    result[id] = { ref, version };
  }
  return result;
}
