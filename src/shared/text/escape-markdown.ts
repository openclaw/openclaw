/** Encodes prepared text as literal CommonMark, including URL and HTML punctuation. */
export function escapeMarkdownText(
  text: string,
  options?: { escapeMathDelimiters?: boolean },
): string {
  const escaped = text.replace(/[!-/:-@[-`{-~]/g, "\\$&");
  // A backslash before an opening bracket or parenthesis starts math in the Control UI.
  return options?.escapeMathDelimiters
    ? escaped.replaceAll("\\[", "&#91;").replaceAll("\\(", "&#40;")
    : escaped;
}
