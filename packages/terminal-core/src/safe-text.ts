import { stripAnsi } from "./ansi-strip.js";

export function hasTerminalControl(input: string): boolean {
  return input.search(/\p{Cc}/u) !== -1;
}

export function sanitizeTerminalText(input: string): string {
  return stripAnsi(input).replace(/[\p{Cc}\p{Bidi_Control}]/gu, (control) =>
    control === "\r" ? "\\r" : control === "\n" ? "\\n" : control === "\t" ? "\\t" : "",
  );
}

export function terminalText(
  literals: TemplateStringsArray,
  ...values: (string | number | bigint | boolean | null | undefined)[]
): string {
  let result = "";
  let index = 0;
  for (const literal of literals) {
    result += literal;
    if (index < values.length) {
      result += sanitizeTerminalText(String(values[index++]));
    }
  }
  return result;
}
