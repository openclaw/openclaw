import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { isRecord } from "@openclaw/normalization-core/record-coerce";

const JSON_CHUNK_SIZE = 64 * 1024;

function* jsonParts(value: unknown): Generator<string> {
  if (Array.isArray(value)) {
    yield "[";
    for (let index = 0; index < value.length; index += 1) {
      if (index > 0) {
        yield ",";
      }
      yield* jsonParts(value[index]);
    }
    yield "]";
  } else if (isRecord(value)) {
    yield "{";
    let separator = "";
    for (const [key, member] of Object.entries(value)) {
      if (member === undefined) {
        continue;
      }
      yield separator + JSON.stringify(key) + ":";
      yield* jsonParts(member);
      separator = ",";
    }
    yield "}";
  } else {
    yield JSON.stringify(value) ?? "null";
  }
}

export function encodeSessionSqliteMigrationJson(value: unknown): Buffer {
  const chunks: Buffer[] = [];
  let parts: string[] = [];
  let length = 0;
  for (const part of jsonParts(value)) {
    parts.push(part);
    length += part.length;
    if (length >= JSON_CHUNK_SIZE) {
      chunks.push(Buffer.from(parts.join("")));
      parts = [];
      length = 0;
    }
  }
  parts.push("\n");
  chunks.push(Buffer.from(parts.join("")));
  return Buffer.concat(chunks);
}

function completeContainerEnd(chunk: string, start: number): number | undefined {
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = start; index < chunk.length; index += 1) {
    const character = chunk[index];
    if (escaped) {
      escaped = false;
    } else if (quoted && character === "\\") {
      escaped = true;
    } else if (character === '"') {
      quoted = !quoted;
    } else if (!quoted) {
      if (character === "{" || character === "[") {
        depth += 1;
      } else if (character === "}" || character === "]") {
        depth -= 1;
        if (depth === 0) {
          return index + 1;
        }
      }
    }
  }
  return undefined;
}

function* jsonTokens(fd: number): Generator<string, void> {
  const buffer = Buffer.allocUnsafe(JSON_CHUNK_SIZE);
  const decoder = new StringDecoder("utf8");
  let chunk = "";
  let offset = 0;
  let ended = false;
  const fill = () => {
    while (offset === chunk.length) {
      if (ended) {
        return false;
      }
      const bytes = fs.readSync(fd, buffer, 0, buffer.length, null);
      ended = bytes === 0;
      chunk = ended ? decoder.end() : decoder.write(buffer.subarray(0, bytes));
      offset = 0;
    }
    return true;
  };
  while (fill()) {
    const first = chunk[offset]!;
    if (" \t\r\n".includes(first)) {
      offset += 1;
      continue;
    }
    if (first === "{" || first === "[") {
      const end = completeContainerEnd(chunk, offset);
      if (end !== undefined) {
        const raw = chunk.slice(offset, end);
        offset = end;
        yield raw;
        continue;
      }
    }
    if ("{}[],:".includes(first)) {
      offset += 1;
      yield first;
      continue;
    }
    const parts: string[] = [];
    const quoted = first === '"';
    let opening = quoted;
    let escaped = false;
    let complete = false;
    do {
      const start = offset;
      while (offset < chunk.length) {
        const character = chunk[offset]!;
        if (!quoted && " \t\r\n{}[],:".includes(character)) {
          complete = true;
          break;
        }
        offset += 1;
        if (opening) {
          opening = false;
        } else if (escaped) {
          escaped = false;
        } else if (quoted && character === "\\") {
          escaped = true;
        } else if (quoted && character === '"') {
          complete = true;
          break;
        }
      }
      parts.push(chunk.slice(start, offset));
    } while (!complete && fill());
    yield parts.join("");
  }
}

export function readSessionSqliteMigrationJson(
  filePath: string,
  mapValue?: (valuePath: readonly (string | number)[], value: unknown) => unknown,
): unknown {
  const fd = fs.openSync(filePath, "r");
  try {
    const mapParsed = (parsed: unknown, valuePath: readonly (string | number)[]): unknown => {
      if (!mapValue) {
        return parsed;
      }
      if (Array.isArray(parsed)) {
        for (let index = 0; index < parsed.length; index += 1) {
          parsed[index] = mapParsed(parsed[index], [...valuePath, index]);
        }
      } else if (isRecord(parsed)) {
        for (const key of Object.keys(parsed)) {
          parsed[key] = mapParsed(parsed[key], [...valuePath, key]);
        }
      }
      return mapValue(valuePath, parsed);
    };
    const tokens = jsonTokens(fd);
    const nextToken = () => {
      const next = tokens.next();
      return next.done ? undefined : next.value;
    };
    let token = nextToken();
    const take = (): string | undefined => {
      const current = token;
      token = nextToken();
      return current;
    };
    const expect = (expected: string) => {
      if (take() !== expected) {
        throw new SyntaxError("Invalid session migration manifest JSON");
      }
    };
    const value = (valuePath: readonly (string | number)[] = []): unknown => {
      const current = take();
      if (current === "[") {
        const entries: unknown[] = [];
        if (token !== "]") {
          for (;;) {
            entries.push(value(mapValue ? [...valuePath, entries.length] : valuePath));
            if (token !== ",") {
              break;
            }
            take();
          }
        }
        expect("]");
        return mapValue ? mapValue(valuePath, entries) : entries;
      }
      if (current === "{") {
        const entries: Array<[string, unknown]> = [];
        if (token !== "}") {
          for (;;) {
            const rawKey = take();
            const key: unknown = rawKey === undefined ? undefined : JSON.parse(rawKey);
            if (typeof key !== "string") {
              throw new SyntaxError("Invalid session migration manifest object key");
            }
            expect(":");
            entries.push([key, value(mapValue ? [...valuePath, key] : valuePath)]);
            if (token !== ",") {
              break;
            }
            take();
          }
        }
        expect("}");
        const parsed = Object.fromEntries(entries);
        return mapValue ? mapValue(valuePath, parsed) : parsed;
      }
      if (current === undefined) {
        throw new SyntaxError("Incomplete session migration manifest JSON");
      }
      const parsed: unknown = JSON.parse(current);
      return mapValue ? mapParsed(parsed, valuePath) : parsed;
    };
    const parsed = value();
    if (token !== undefined) {
      throw new SyntaxError("Session migration manifest has trailing content");
    }
    return parsed;
  } finally {
    fs.closeSync(fd);
  }
}
