import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import type { PostgresBridge } from "./protocol.js";

const idleBridges = new Map<
  string,
  { bridge: PostgresBridge; releasedAt: number; timeout: ReturnType<typeof setTimeout> }
>();
const maxIdleBridges = 2;
const idleBridgeTimeoutMs = 3 * 60_000;
export const POSTGRES_IDLE_VALIDATION_MS = 1000;

function closeBridge(bridge: PostgresBridge): void {
  bridge.port.close();
}

function closeIdleBridges(): void {
  const bridges = [...idleBridges.values()];
  idleBridges.clear();
  unwatch();
  for (const { bridge, timeout } of bridges) {
    clearTimeout(timeout);
    closeBridge(bridge);
  }
}

function unwatch(): void {
  if (!idleBridges.size) {
    process.off("beforeExit", closeIdleBridges);
    process.off("exit", closeIdleBridges);
  }
}

export function hasIdlePostgresBridge(key: string): boolean {
  const bridge = idleBridges.get(key)?.bridge;
  return bridge !== undefined && !Atomics.load(bridge.service, 1);
}

function removeIdleBridge(key: string) {
  const idle = idleBridges.get(key);
  idleBridges.delete(key);
  if (idle) {
    clearTimeout(idle.timeout);
  }
  unwatch();
  return idle;
}

export function takeIdlePostgresBridge(key: string) {
  const idle = removeIdleBridge(key);
  if (!idle) {
    return undefined;
  }
  if (Atomics.load(idle.bridge.service, 1)) {
    closeBridge(idle.bridge);
    return undefined;
  }
  return {
    bridge: idle.bridge,
    validate:
      Date.now() - idle.releasedAt >=
      resolveTimeoutMs("infra.postgres-idle-validation", POSTGRES_IDLE_VALIDATION_MS),
  };
}

export function retainIdlePostgresBridge(key: string, bridge: PostgresBridge): void {
  const previous = removeIdleBridge(key);
  if (previous) {
    closeBridge(previous.bridge);
  }
  if (idleBridges.size === maxIdleBridges) {
    const oldest = idleBridges.keys().next().value!;
    closeBridge(removeIdleBridge(oldest)!.bridge);
  }
  if (!idleBridges.size) {
    process.once("beforeExit", closeIdleBridges);
    process.once("exit", closeIdleBridges);
  }
  const timeout = setTimeout(
    () => {
      const expired = removeIdleBridge(key);
      if (expired) {
        closeBridge(expired.bridge);
      }
    },
    resolveTimeoutMs("infra.idle-bridge", idleBridgeTimeoutMs),
  );
  timeout.unref();
  idleBridges.set(key, { bridge, timeout, releasedAt: Date.now() });
}
