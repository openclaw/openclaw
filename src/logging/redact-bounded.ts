import { readRedactMatch, type RedactMatch } from "./redact-pattern-runtime.js";

const REDACT_REGEX_CHUNK_THRESHOLD = 32_768;
const REDACT_REGEX_CHUNK_SIZE = 16_384;

export function replacePatternBounded(
  text: string,
  pattern: RegExp,
  replacer: Parameters<string["replace"]>[1],
): string {
  if (text.length <= REDACT_REGEX_CHUNK_THRESHOLD) {
    return text.replace(pattern, replacer);
  }

  let output: string | undefined;
  for (let index = 0; index < text.length; index += REDACT_REGEX_CHUNK_SIZE) {
    const chunk = text.slice(index, index + REDACT_REGEX_CHUNK_SIZE);
    const replaced = chunk.replace(pattern, replacer);
    if (output !== undefined) {
      output += replaced;
    } else if (replaced !== chunk) {
      output = text.slice(0, index) + replaced;
    }
  }
  return output ?? text;
}

export function visitPatternBounded(
  text: string,
  pattern: RegExp,
  visit: (match: RedactMatch) => void,
): void {
  const visitChunk = (chunk: string, sourceOffset: number) => {
    chunk.replace(pattern, (...args: unknown[]) => {
      const match = readRedactMatch(args);
      visit({ ...match, sourceOffset });
      return match.match;
    });
  };
  if (text.length <= REDACT_REGEX_CHUNK_THRESHOLD) {
    visitChunk(text, 0);
    return;
  }
  for (let index = 0; index < text.length; index += REDACT_REGEX_CHUNK_SIZE) {
    visitChunk(text.slice(index, index + REDACT_REGEX_CHUNK_SIZE), index);
  }
}
