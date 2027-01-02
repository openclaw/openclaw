export { containsAsciiControlCharacter as hasIrcControlChars } from "openclaw/plugin-sdk/string-normalization-runtime";

function isIrcControlChar(charCode: number): boolean {
  return charCode <= 0x1f || charCode === 0x7f;
}

export function stripIrcControlChars(value: string): string {
  let out = "";
  for (const char of value) {
    if (!isIrcControlChar(char.charCodeAt(0))) {
      out += char;
    }
  }
  return out;
}

const IRC_FORMATTING_PATTERN =
  // oxlint-disable-next-line no-control-regex -- IRC formatting codes are control characters.
  /\x03(?:\d{1,2}(?:,\d{1,2})?)?|\x04(?:[0-9a-f]{6}(?:,[0-9a-f]{6})?)?|[\x02\x0f\x11\x16\x1d-\x1f]/gi;

export function stripIrcFormatting(value: string): string {
  return value.replace(IRC_FORMATTING_PATTERN, "");
}
