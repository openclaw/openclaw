import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";

export function selectMcpEnvelope(
  text: string,
  requestId: string | number,
  mode: "strict" | "prefer-request-id" = "strict",
): Record<string, unknown> {
  let envelope: Record<string, unknown> = {};
  const selectMessage = (message: unknown): boolean => {
    if (!isRecord(message) || !("result" in message || "error" in message)) {
      return false;
    }
    const matched = message.id === requestId;
    if (mode === "strict" && (!matched || message.jsonrpc !== "2.0")) {
      return false;
    }
    envelope = message;
    return matched;
  };
  const selectPayload = (json: string): boolean => {
    const payload = safeParseJson(json);
    return Array.isArray(payload) ? payload.some(selectMessage) : selectMessage(payload);
  };

  const body = text.trim();
  if (!body) {
    return envelope;
  }
  if (body.startsWith("{") || body.startsWith("[")) {
    selectPayload(body);
    return envelope;
  }

  let dataLines: string[] = [];
  const flush = (): boolean => {
    if (dataLines.length === 0) {
      return false;
    }
    const matched = selectPayload(dataLines.join("\n"));
    dataLines = [];
    return matched;
  };

  for (const raw of body.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.startsWith("data:")) {
      dataLines.push(line.slice("data:".length).replace(/^ /, ""));
    } else if (line.trim() === "" && flush()) {
      return envelope;
    }
  }
  flush();
  return envelope;
}
