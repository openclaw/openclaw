import { normalizeCommandBody } from "../commands-registry-normalize.js";
import type { CommandNormalizeOptions } from "../commands-registry.types.js";
import { isAbortTrigger, normalizeAbortTriggerText } from "./abort-trigger-text.js";

export function isAbortRequestText(text?: string, options?: CommandNormalizeOptions): boolean {
  if (!text) {
    return false;
  }
  const normalized = normalizeCommandBody(text, options);
  return normalizeAbortTriggerText(normalized) === "/stop" || isAbortTrigger(normalized);
}
