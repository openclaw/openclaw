export function isBangCommandInput(text?: string): boolean {
  const body = text?.trimStart() ?? "";
  return body.startsWith("!") && !/^!\[[^\r\n]*\](?:\(|\[)/.test(body);
}

export function stripAdjacentLeadingBang(text: string): string {
  return text.startsWith("!") ? text.slice(1) : text;
}
