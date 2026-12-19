const BANG_PUNCTUATION_ONLY = /^![!?]+(?:\s|$)/;
const MARKDOWN_IMAGE = /^!\[[^\r\n]*\](?:\(|\[)/;

export function isBangCommandInput(text?: string): boolean {
  const body = text?.trimStart() ?? "";
  return body.startsWith("!") && !BANG_PUNCTUATION_ONLY.test(body) && !MARKDOWN_IMAGE.test(body);
}

export function stripAdjacentLeadingBang(text: string): string {
  return text.startsWith("!") ? text.slice(1) : text;
}
