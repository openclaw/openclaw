import type { EventEmitter } from "node:events";
import { resolveRuntimeServiceBuiltAt } from "openclaw/plugin-sdk/gateway-config-runtime";

export function browserRelayV2Deadline(now = Date.now()): number {
  const builtAt = Date.parse(resolveRuntimeServiceBuiltAt() ?? "");
  const end = builtAt + 14 * 24 * 60 * 60 * 1000;
  return builtAt <= now && now < end ? end : 0;
}

export function browserRelayMinimumAuthVersion(): 2 | 3 {
  return browserRelayV2Deadline() ? 2 : 3;
}

export function admitBrowserRelayV2(
  socket: Pick<EventEmitter, "once">,
  expire: () => void,
): boolean {
  const now = Date.now();
  const end = browserRelayV2Deadline(now);
  if (!end) {
    return false;
  }
  const timer = setTimeout(expire, end - now).unref();
  socket.once("close", () => clearTimeout(timer));
  return true;
}
