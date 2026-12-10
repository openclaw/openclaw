import type { PluginManifestRecipe } from "./manifest-types.js";

const MAX_RECIPES = 16;
const MAX_SPEC_LENGTH = 16_384;
const KIND = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/;
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function validatePluginManifestRecipes(
  value: unknown,
): { ok: true; recipes?: PluginManifestRecipe[] } | { ok: false; error: string } {
  if (value === undefined) {
    return { ok: true };
  }
  if (!Array.isArray(value) || value.length > MAX_RECIPES) {
    return { ok: false, error: `must be an array of at most ${MAX_RECIPES} entries` };
  }
  const recipes: PluginManifestRecipe[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    const { kind, version, id, spec } = (entry ?? {}) as Record<string, unknown>;
    if (typeof kind !== "string" || kind.length > 64 || !KIND.test(kind)) {
      return { ok: false, error: "kind must be a dotted lowercase name" };
    }
    if (!Number.isSafeInteger(version) || (version as number) < 1) {
      return { ok: false, error: "version must be a positive integer" };
    }
    if (typeof id !== "string" || !ID.test(id) || seen.has(`${kind} ${id}`)) {
      return { ok: false, error: "id must be a short lowercase id, unique within its kind" };
    }
    if (
      typeof spec !== "object" ||
      spec === null ||
      Array.isArray(spec) ||
      JSON.stringify(spec).length > MAX_SPEC_LENGTH
    ) {
      return {
        ok: false,
        error: `spec must be an object of at most ${MAX_SPEC_LENGTH} characters`,
      };
    }
    seen.add(`${kind} ${id}`);
    recipes.push({ kind, version: version as number, id, spec: spec as Record<string, unknown> });
  }
  return { ok: true, recipes };
}
