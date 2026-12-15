import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";

function* parseResponses(json: string): Generator<Record<string, unknown>> {
  const payload = safeParseJson(json);
  for (const message of Array.isArray(payload) ? payload : [payload]) {
    if (isRecord(message) && ("result" in message || "error" in message)) {
      yield message;
    }
  }
}

function* iterateMcpResponses(text: string): Generator<Record<string, unknown>> {
  const body = text.trim();
  if (body.startsWith("{") || body.startsWith("[")) {
    yield* parseResponses(body);
    return;
  }

  const dataLines: string[] = [];
  for (const line of body.split(/\r\n|\r|\n/)) {
    if (line.startsWith("data:")) {
      dataLines.push(line.slice("data:".length).replace(/^ /, ""));
    } else if (line.trim() === "" && dataLines.length > 0) {
      yield* parseResponses(dataLines.join("\n"));
      dataLines.length = 0;
    }
  }
  if (dataLines.length > 0) {
    yield* parseResponses(dataLines.join("\n"));
  }
}

export { iterateMcpResponses };
