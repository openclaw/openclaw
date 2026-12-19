import type { JsonValue, RpcResponse } from "./protocol.js";

const audioDataUrl = /data:audio\/[\w.+-]+(?:;[\w.-]+=[\w.+-]+)*;base64,[A-Za-z0-9+/=_-]*/gi;
const omitted = "[audio omitted]";

export function redactAudioText(value: string): string {
  return value.replace(audioDataUrl, omitted);
}

function redactErrorData(value: JsonValue, depth = 0): JsonValue {
  if (typeof value === "string") {
    return redactAudioText(value);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (depth >= 32) {
    return "[nested diagnostic omitted]";
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redactErrorData(entry, depth + 1));
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      redactAudioText(key),
      redactErrorData(entry, depth + 1),
    ]),
  );
}

export function redactAudioRpcError(error: NonNullable<RpcResponse["error"]>) {
  return {
    code: typeof error.code === "number" ? error.code : undefined,
    message: typeof error.message === "string" ? redactAudioText(error.message) : "",
    data: error.data === undefined ? undefined : redactErrorData(error.data),
  };
}
