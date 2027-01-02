import { asSafeIntegerInRange } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { AgentMessage } from "../../runtime/index.js";

export type { MediaImageLayout } from "../../../media/prompt-image-input.js";

export type ImageFactIndex = number | null;

export function readPersistedImageBlockFactIndexes(
  message: AgentMessage,
): ImageFactIndex[] | undefined {
  const value = asOptionalRecord(Reflect.get(message, "__openclaw"))?.mediaImageBlockFactIndexes;
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.map((entry) => asSafeIntegerInRange(entry, { min: 0 }) ?? null);
}
