import { isJsonObject } from "./protocol.js";

export function redactVoiceEcho(message: unknown) {
  if (!isJsonObject(message)) {
    return;
  }
  const pending: unknown[] = [message];
  while (pending.length) {
    const node = pending.pop();
    if (Array.isArray(node) || isJsonObject(node)) {
      for (const [key, value] of Object.entries(node)) {
        if (typeof value === "string" && /data:audio\/[\w.+-]+;base64,/i.test(value)) {
          Reflect.set(node, key, "[audio omitted]");
        } else if (typeof value === "object" && value !== null) {
          pending.push(value);
        }
      }
    }
  }
}
