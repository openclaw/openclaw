export function escapeMarkdownText(text: string): string {
  return text.replace(/[!-/:-@[-`{-~]/g, "\\$&");
}

export function escapeChatMarkdownText(text: string): string {
  return escapeMarkdownText(text).replaceAll("\\[", "&#91;").replaceAll("\\(", "&#40;");
}
