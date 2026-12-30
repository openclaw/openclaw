export function isBangCommandInput(text?: string): boolean {
  const body = text?.trimStart() ?? "";
  return (
    body.startsWith("!") && !/^![!?]+(?:\s|$)/.test(body) && !/^!\[[^\r\n]*\](?:\(|\[)/.test(body)
  );
}
