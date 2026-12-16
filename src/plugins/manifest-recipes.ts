import { isRecord } from "../utils.js";
import type { PluginManifestRecipe } from "./manifest-types.js";

const MAX_RECIPES = 16;
const MAX_SPEC_LENGTH = 16_384;
const KIND = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/;
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

function isRecipeSpec(spec: unknown): spec is PluginManifestRecipe["spec"] {
  if (!isRecord(spec)) {
    return false;
  }
  try {
    let finite = true;
    const encoded = JSON.stringify(spec, (_key, item: unknown) => {
      if (typeof item === "number" && !Number.isFinite(item)) {
        finite = false;
      }
      return item;
    });
    return finite && encoded.length <= MAX_SPEC_LENGTH;
  } catch {
    return false;
  }
}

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
    const { kind, version, id, spec } = isRecord(entry) ? entry : {};
    if (typeof kind !== "string" || kind.length > 64 || !KIND.test(kind)) {
      return { ok: false, error: "kind must be a dotted lowercase name" };
    }
    if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
      return { ok: false, error: "version must be a positive integer" };
    }
    if (typeof id !== "string" || !ID.test(id) || seen.has(`${kind} ${id}`)) {
      return { ok: false, error: "id must be a short lowercase id, unique within its kind" };
    }
    if (!isRecipeSpec(spec)) {
      return {
        ok: false,
        error: `spec must be an object of at most ${MAX_SPEC_LENGTH} characters with finite numbers`,
      };
    }
    seen.add(`${kind} ${id}`);
    recipes.push({ kind, version, id, spec });
  }
  return { ok: true, recipes };
}
