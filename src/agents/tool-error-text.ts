import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  boundToolErrorText,
  MAX_TOOL_ERROR_TEXT_CHARS,
} from "../../packages/agent-core/src/tool-error-text.js";

export { boundToolErrorText };

function boundJsonText(text: string, budget: number): string {
  let maxChars = budget;
  while (true) {
    const bounded = boundToolErrorText(text, maxChars);
    const encodedChars = JSON.stringify(bounded).length - 2;
    if (encodedChars <= budget || maxChars === 0) {
      return bounded;
    }
    maxChars = Math.floor((Math.min(maxChars, bounded.length) * budget) / encodedChars);
  }
}

export function boundJsonToolError(error: unknown): unknown {
  if (typeof error === "string") {
    return boundJsonText(error, MAX_TOOL_ERROR_TEXT_CHARS);
  }
  const encoded = isRecord(error) ? JSON.stringify(error) : undefined;
  if (!encoded || encoded.length <= MAX_TOOL_ERROR_TEXT_CHARS) {
    return error;
  }
  const plain: unknown = JSON.parse(encoded);
  if (!isRecord(plain)) {
    return error;
  }
  const texts = Object.values(plain).filter((value) => typeof value === "string");
  const budget = Math.floor(MAX_TOOL_ERROR_TEXT_CHARS / Math.max(1, texts.length));
  return Object.fromEntries(
    Object.entries(plain).map(([key, value]) => [
      key,
      typeof value === "string" ? boundJsonText(value, budget) : value,
    ]),
  );
}
