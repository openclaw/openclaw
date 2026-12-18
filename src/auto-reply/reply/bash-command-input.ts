export function isBangCommandInput(text?: string): boolean {
  const body = text?.trimStart() ?? "";
  return body.startsWith("!") && !/^!\[[^\r\n]*\](?:\(|\[)/.test(body);
}
