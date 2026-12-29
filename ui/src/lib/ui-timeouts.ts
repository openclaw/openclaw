import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "../../../packages/gateway-client/src/timeouts.ts";

type UiTimeoutKey = "session-title" | `ui.${string}`;
type UiTimeouts = Readonly<Record<string, number>> | undefined;
type TimeoutSource = (key: UiTimeoutKey) => number | undefined;

let activeSource: TimeoutSource | undefined;

export function bindUiTimeouts(source: TimeoutSource): () => void {
  activeSource = source;
  return () => {
    if (activeSource === source) {
      activeSource = undefined;
    }
  };
}

export function readUiTimeout(
  key: UiTimeoutKey,
  local: UiTimeouts,
  gateway: UiTimeouts,
): number | undefined {
  return (
    (local && Object.hasOwn(local, key) ? local[key] : undefined) ??
    (gateway && Object.hasOwn(gateway, key) ? gateway[key] : undefined)
  );
}

export function configuredUiTimeoutMs(key: UiTimeoutKey): number | undefined {
  return activeSource?.(key);
}

export function resolveUiTimeoutMs(key: UiTimeoutKey, fallbackMs: number): number {
  return configuredUiTimeoutMs(key) ?? fallbackMs;
}

export function resolveUiRequestTimeoutMs(key: UiTimeoutKey, fallbackMs: number) {
  const configured = configuredUiTimeoutMs(key);
  return configured === undefined
    ? { timeoutMs: fallbackMs, defaultTimeout: true as const }
    : { timeoutMs: configured };
}

export function gatewayRequestTimeouts() {
  return resolveUiRequestTimeoutMs("ui.gateway.request", DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS);
}
