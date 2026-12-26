import type { JsonObject, JsonValue } from "./protocol-json.js";

type Span = { start: number; end: number };
export type CodexInferenceInputInsertion = { offset: number; value: string };

const ENVELOPE_FIELDS = [
  "model",
  "type",
  "generate",
  "client_metadata",
  "access_programs",
  "instructions",
  "reasoning",
  "previous_response_id",
  "prompt_cache_key",
];

function createJsonScanner(text: string) {
  let offset = 0;
  const whitespace = /[\t\n\r ]*/y;
  const string = new RegExp(
    String.raw`"[^"\\\x00-\x1f]*(?:\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})[^"\\\x00-\x1f]*)*"`,
    "y",
  );
  const scalar = /(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/y;
  const fail = () => {
    throw new SyntaxError("Invalid Codex inference JSON");
  };
  const skip = () => {
    whitespace.lastIndex = offset;
    whitespace.test(text);
    offset = whitespace.lastIndex;
  };
  const match = (pattern: RegExp) => {
    pattern.lastIndex = offset;
    if (!pattern.test(text)) {
      fail();
    }
    offset = pattern.lastIndex;
  };
  const consume = (char: string) => {
    if (text[offset] !== char) {
      return false;
    }
    offset++;
    return true;
  };
  const expectChar = (char: string) => {
    if (!consume(char)) {
      fail();
    }
  };
  const readObject = (readField?: (key: Span) => void) => {
    expectChar("{");
    skip();
    if (consume("}")) {
      return;
    }
    do {
      skip();
      const keyStart = offset;
      match(string);
      const keyEnd = offset;
      skip();
      expectChar(":");
      skip();
      if (readField) {
        readField({ start: keyStart, end: keyEnd });
      } else {
        readValue();
      }
      skip();
    } while (consume(","));
    expectChar("}");
  };
  const readArray = (readItem: () => void = readValue): void => {
    expectChar("[");
    skip();
    if (consume("]")) {
      return;
    }
    do {
      skip();
      readItem();
      skip();
    } while (consume(","));
    expectChar("]");
  };
  const readValue = (): void => {
    switch (text[offset]) {
      case "{":
        readObject();
        break;
      case "[":
        readArray();
        break;
      case '"':
        match(string);
        break;
      default:
        match(scalar);
    }
  };
  return { readObject, readArray, readValue, skip, offset: () => offset };
}

function decode(bytes: Buffer, span: Span): JsonValue {
  return JSON.parse(bytes.toString("utf8", span.start, span.end));
}

type RequestWire = {
  fields: ReadonlyMap<string, Span>;
  close: number;
  inputTools?: Span;
  inputCount: number;
};

export function projectCodexInferenceRequest(bytes: Buffer) {
  const text = bytes.toString("latin1");
  const scanner = createJsonScanner(text);
  const fields = new Map<string, Span>();
  let inputTools: Span | undefined;
  let inputCount = 0;
  const readInputItem = () => {
    inputCount += 1;
    const start = scanner.offset();
    if (inputTools || text[start] !== "{") {
      scanner.readValue();
      return;
    }
    let additional = false;
    scanner.readObject((key) => {
      const valueStart = scanner.offset();
      scanner.readValue();
      const name = text.slice(key.start, key.end);
      if (name === '"type"' || (name.includes("\\") && decode(bytes, key) === "type")) {
        const value = text.slice(valueStart, scanner.offset());
        additional =
          value === '"additional_tools"' ||
          (value.startsWith('"') &&
            value.includes("\\") &&
            decode(bytes, { start: valueStart, end: scanner.offset() }) === "additional_tools");
      }
    });
    if (additional) {
      inputTools = { start, end: scanner.offset() };
    }
  };
  let close: number;
  try {
    scanner.skip();
    scanner.readObject((key) => {
      const name = decode(bytes, key);
      if (typeof name !== "string" || fields.has(name)) {
        throw new SyntaxError("Unexpected Codex inference JSON field");
      }
      const start = scanner.offset();
      if (
        name === "input" &&
        text[start] === "[" &&
        (text.includes('"additional_tools"', start) || text.includes("\\u", start))
      ) {
        scanner.readArray(readInputItem);
      } else if (name === "input" && text[start] === "[") {
        scanner.readArray(() => {
          inputCount += 1;
          scanner.readValue();
        });
      } else {
        scanner.readValue();
      }
      fields.set(name, { start, end: scanner.offset() });
    });
    close = scanner.offset() - 1;
    scanner.skip();
    if (scanner.offset() !== bytes.length) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  const body: JsonObject = {};
  for (const name of ENVELOPE_FIELDS) {
    const span = fields.get(name);
    if (span) {
      body[name] = decode(bytes, span);
    }
  }
  const wire: RequestWire = { fields, close, inputTools, inputCount };
  return { body, wire };
}

export function rewriteCodexInferenceRequest(
  bytes: Buffer,
  wire: RequestWire,
  original: JsonObject,
  prepared: JsonObject,
  insertion?: CodexInferenceInputInsertion,
): Buffer {
  if (prepared === original && !insertion) {
    return bytes;
  }
  const patches: Array<Span & { value: string }> = [];
  const added: string[] = [];
  const input = wire.fields.get("input");
  if (input && insertion) {
    const start = input.start + insertion.offset;
    patches.push({ start, end: start, value: insertion.value });
  }
  for (const [key, value] of Object.entries(prepared)) {
    if (Object.is(original[key], value)) {
      continue;
    }
    const span = wire.fields.get(key);
    if (span) {
      patches.push({ ...span, value: JSON.stringify(value) });
    } else {
      added.push(JSON.stringify(key) + ":" + JSON.stringify(value));
    }
  }
  patches.sort((a, b) => a.start - b.start);
  if (added.length) {
    patches.push({
      start: wire.close,
      end: wire.close,
      value: (wire.fields.size > 0 ? "," : "") + added.join(","),
    });
  }
  if (!patches.length) {
    return bytes;
  }
  const chunks: Buffer[] = [];
  let offset = 0;
  for (const patch of patches) {
    chunks.push(bytes.subarray(offset, patch.start), Buffer.from(patch.value));
    offset = patch.end;
  }
  chunks.push(bytes.subarray(offset));
  return Buffer.concat(chunks);
}

export function readCodexInferenceRawField(
  bytes: Buffer,
  wire: RequestWire,
  key: "input" | "tools" | "inputTools",
): Buffer | undefined {
  const span = key === "inputTools" ? wire.inputTools : wire.fields.get(key);
  return span && bytes.subarray(span.start, span.end);
}
