import { isRecord as isJsonObject } from "@openclaw/normalization-core/record-coerce";
import { parseConfigPathArrayIndex } from "../shared/path-array-index.js";

export function encodeJsonPointerToken(token: string): string {
  return token.replace(/~/g, "~0").replace(/\//g, "~1");
}

export function readJsonPointer(
  root: unknown,
  pointer: string,
  options: { onMissing?: "throw" | "undefined" } = {},
): unknown {
  const onMissing = options.onMissing ?? "throw";
  const fail = (message: string): undefined => {
    if (onMissing === "throw") {
      throw new Error(message);
    }
    return undefined;
  };
  if (!pointer.startsWith("/")) {
    return fail(
      'File-backed secret ids must be absolute JSON pointers (for example: "/providers/openai/apiKey").',
    );
  }

  let current: unknown = root;
  for (const rawToken of pointer.slice(1).split("/")) {
    const token = rawToken.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(current)) {
      const index = parseConfigPathArrayIndex(token);
      if (index === undefined || index >= current.length) {
        return fail(`JSON pointer segment "${token}" is out of bounds.`);
      }
      current = current[index];
      continue;
    }
    if (!isJsonObject(current) || !Object.hasOwn(current, token)) {
      return fail(`JSON pointer segment "${token}" does not exist.`);
    }
    current = current[token];
  }
  return current;
}
