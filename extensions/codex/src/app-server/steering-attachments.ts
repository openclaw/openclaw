import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { CODEX_TURN_START_TEXT_INPUT_MAX_CHARS } from "./context-engine-projection.js";
export function initialAttachmentBudget(prompt: string, prefix?: string) {
  return Math.max(
    0,
    CODEX_TURN_START_TEXT_INPUT_MAX_CHARS - (prefix?.length ?? 0) - prompt.length - 2,
  );
}
export function steeringMediaMetadata<T>(source: object, count: number, indexes: T) {
  return count
    ? {
        __openclaw: {
          ...asOptionalRecord(Reflect.get(source, "__openclaw")),
          mediaImageBlockFactIndexes: indexes,
        },
      }
    : {};
}
