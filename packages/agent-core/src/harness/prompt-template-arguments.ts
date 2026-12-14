import { parseStrictNonNegativeInteger } from "@openclaw/normalization-core/number-coercion";

export interface PromptTemplate {
  name: string;
  description?: string;
  content: string;
}

export function parseCommandArgs(argsString: string): string[] {
  const args: string[] = [];
  let current = "";
  let inQuote: string | null = null;
  let hasToken = false;

  for (const char of argsString) {
    if (inQuote) {
      if (char === inQuote) {
        inQuote = null;
      } else {
        hasToken = true;
        current += char;
      }
    } else if (char === '"' || char === "'") {
      hasToken = true;
      inQuote = char;
    } else if (/\s/.test(char)) {
      if (hasToken) {
        args.push(current);
        current = "";
        hasToken = false;
      }
    } else {
      hasToken = true;
      current += char;
    }
  }
  if (hasToken) {
    args.push(current);
  }
  return args;
}

export function substituteArgs(content: string, args: string[]): string {
  const allArgs = args.join(" ");
  return content.replace(
    /\$(\d+)|\$\{@:(\d+)(?::(\d+))?\}|\$ARGUMENTS|\$@/g,
    (_match, num: string | undefined, startStr: string | undefined, lengthStr?: string) => {
      if (num !== undefined) {
        const parsed = parseStrictNonNegativeInteger(num);
        if (parsed === undefined || parsed <= 0) {
          return "";
        }
        return args[parsed - 1] ?? "";
      }
      if (startStr !== undefined) {
        const parsedStart = parseStrictNonNegativeInteger(startStr);
        if (parsedStart === undefined) {
          return "";
        }
        const argStartIndex = Math.max(0, parsedStart - 1);
        if (lengthStr) {
          const length = parseStrictNonNegativeInteger(lengthStr);
          if (length === undefined) {
            return "";
          }
          return args.slice(argStartIndex, argStartIndex + length).join(" ");
        }
        return args.slice(argStartIndex).join(" ");
      }
      return allArgs;
    },
  );
}
