const STORAGE_KEY = "openclaw.gateway.recovery-trace";

export function recordGatewayRecovery(
  event: "visible" | "hidden" | "online" | "attempt" | "upgrade" | "close",
  code?: number,
): void {
  try {
    const storage = globalThis.localStorage;
    const previous = (storage.getItem(STORAGE_KEY) ?? "").slice(-8192).split("\n").filter(Boolean);
    const row = JSON.stringify({ at: Date.now(), event, ...(code === undefined ? {} : { code }) });
    storage.setItem(STORAGE_KEY, [...previous.slice(-63), row].join("\n"));
  } catch {
    // Storage can be unavailable; diagnostics must not interfere with the socket.
  }
}
