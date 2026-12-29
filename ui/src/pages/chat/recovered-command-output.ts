import { formatFencedCodeBlock } from "../../../../src/shared/markdown-code.js";

export function recoveredCommandOutputMarkdown(
  customType: unknown,
  text: string,
): string | undefined {
  if (typeof customType !== "string" || !customType.startsWith("legacy-owed-exec-result:")) {
    return undefined;
  }
  const split = text.startsWith("Command output recovered after restart.")
    ? text.indexOf("\n\n")
    : -1;
  const output = formatFencedCodeBlock(split < 0 ? text : text.slice(split + 2), "text");
  return split < 0 ? output : `${text.slice(0, split)}\n\n${output}`;
}
