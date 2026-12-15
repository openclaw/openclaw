import { asPositiveSafeInteger } from "@openclaw/normalization-core/number-coercion";
import type { ModelSizeClass } from "agentprofiles";
import type { ModelCatalogEntry } from "./model-catalog.types.js";

export type ModelSizeSource = Pick<ModelCatalogEntry, "nativeRuntime" | "parameterCount">;

// RFC 0067 uses total parameters. A native variant in a shared catalog cannot
// establish the size of the embedded model, even when the wire ID matches.
export function resolveModelSizeClass(
  runtime: string | undefined,
  model: ModelSizeSource | undefined,
): ModelSizeClass | undefined {
  if (runtime !== "embedded" || model?.nativeRuntime) {
    return undefined;
  }
  const total = asPositiveSafeInteger(model?.parameterCount);
  if (total === undefined) {
    return undefined;
  }
  if (total <= 1_000_000_000) {
    return "tiny";
  }
  if (total <= 20_000_000_000) {
    return "small";
  }
  return total <= 50_000_000_000 ? "medium" : "large";
}
