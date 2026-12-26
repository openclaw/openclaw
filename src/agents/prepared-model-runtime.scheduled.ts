import { createDeferredCore } from "../shared/deferred.js";
import { notifyListeners, registerListener } from "../shared/listeners.js";

export const SCHEDULED_RELOAD_LIMIT_MS = 120_000;

const listeners = new Set<() => void>();
let current: { ready: Promise<void>; affects: (agentId: string) => boolean } | undefined;

export function onScheduledRuntimeChange(refresh: () => void) {
  return registerListener(listeners, refresh);
}

export function scheduledRuntimeWait(agentId: string) {
  return current?.affects(agentId) ? current.ready : undefined;
}

export function deferScheduledRuntime(
  pending: Promise<void>,
  affects: (agentId: string) => boolean,
) {
  const ready = createDeferredCore();
  const gate = { ready: ready.promise, affects };
  current = gate;
  const finish = () => {
    clearTimeout(timer);
    if (current === gate) {
      current = undefined;
      notifyListeners(listeners, undefined);
    }
    ready.resolve();
  };
  const timer = setTimeout(finish, SCHEDULED_RELOAD_LIMIT_MS);
  timer.unref();
  void pending.then(finish, finish);
  notifyListeners(listeners, undefined);
}
