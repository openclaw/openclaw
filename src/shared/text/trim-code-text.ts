import { trimTextPreservingCode } from "../../../packages/markdown-core/src/trim-code-text.js";

export { trimTextPreservingCode };

export function combineNonStreamingReplyParts(parts: readonly string[]): string {
  let combined = "";
  for (const part of parts) {
    if (!part.trim()) {
      continue;
    }
    const separator =
      !combined || /[\r\n]$/.test(combined) || /^[\r\n]/.test(part)
        ? ""
        : /^[\t ]+\S/.test(part)
          ? "\n"
          : "\n\n";
    combined += separator + part;
  }
  return trimTextPreservingCode(combined);
}
