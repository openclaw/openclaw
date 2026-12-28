import {
  boundToolErrorText,
  MAX_TOOL_ERROR_TEXT_CHARS,
} from "../../packages/agent-core/src/tool-error-text.js";

export { boundToolErrorText };

export function boundJsonToolErrorText(text: string): string {
  let maxChars = MAX_TOOL_ERROR_TEXT_CHARS;
  while (true) {
    const bounded = boundToolErrorText(text, maxChars);
    const encodedChars = JSON.stringify(bounded).length - 2;
    if (encodedChars <= MAX_TOOL_ERROR_TEXT_CHARS || maxChars === 0) {
      return bounded;
    }
    maxChars = Math.floor(
      (Math.min(maxChars, bounded.length) * MAX_TOOL_ERROR_TEXT_CHARS) / encodedChars,
    );
  }
}
