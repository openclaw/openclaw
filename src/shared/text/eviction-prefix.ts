export const MAX_EVICTION_PREFIX_CHARS = 512;

export function boundedEvictionText(text: string, start = 0): string | undefined {
  if (start < 0 || start >= text.length) {
    return undefined;
  }
  const bounded = text.slice(start, start + MAX_EVICTION_PREFIX_CHARS);
  return bounded || undefined;
}

export function trailingIncompleteAngle(text: string): string | undefined {
  const start = text.lastIndexOf("<");
  if (start < 0 || text.indexOf(">", start) >= 0) {
    return undefined;
  }
  const tail = text.slice(start);
  return tail.length <= MAX_EVICTION_PREFIX_CHARS ? tail : tail.slice(-MAX_EVICTION_PREFIX_CHARS);
}

export function trailingLineFragment(text: string): string | undefined {
  if (!text) {
    return undefined;
  }
  const start = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r")) + 1;
  return boundedEvictionText(text, start);
}

/**
 * Rebuild a valid JSON prefix without retaining long string bodies. Tokenizing the
 * evicted prefix preserves open containers and quote state, so appending the retained
 * suffix reaches the same parser state without copying the discarded payload.
 */
export function compactJsonPrefix(text: string, start = 0): string {
  const structural = new Set(["{", "}", "[", "]", ",", ":"]);
  let output = "";
  let index = start;
  let inString = false;
  let escaped = false;
  while (index < text.length) {
    const char = text[index] ?? "";
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
        output += '"';
      }
      index += 1;
      continue;
    }
    if (char === '"') {
      inString = true;
      output += '"x';
      index += 1;
      continue;
    }
    if (structural.has(char)) {
      output += char;
      index += 1;
      continue;
    }
    if (/\s/u.test(char)) {
      index += 1;
      continue;
    }
    const tokenStart = index;
    while (index < text.length) {
      const tokenChar = text[index] ?? "";
      if (tokenChar === '"' || structural.has(tokenChar) || /\s/u.test(tokenChar)) {
        break;
      }
      index += 1;
    }
    output += text.slice(tokenStart, index);
  }
  if (inString && escaped) {
    output += "\\";
  }
  return output;
}
