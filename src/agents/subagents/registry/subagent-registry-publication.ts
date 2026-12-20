import { sessionChanges } from "../../../sessions/session-row-changes.js";
import { notifyListeners, registerListener } from "../../../shared/listeners.js";

let revision = 0;
type Publication = {
  runIds: readonly string[] | undefined;
  sessionKeys: readonly (string | undefined)[] | undefined;
};
const listeners = {
  projection: new Set<(event: Publication) => void>(),
  persistence: new Set<(event: Publication) => void>(),
};
const readbackListeners = new Set<() => void>();
type ReadbackPreparation = (runIds: readonly string[]) => Array<() => void>;
const readbackPreparations = new Set<ReadbackPreparation>();

export function subscribeSubagentRegistryReadbackPreparation(listener: ReadbackPreparation) {
  return registerListener(readbackPreparations, listener);
}

export function prepareSubagentRegistryReadback(runIds: readonly string[]): Array<() => void> {
  return [...readbackPreparations].flatMap((prepare) => prepare(runIds));
}

export function subscribeSubagentRegistryReadbackNeeded(listener: () => void) {
  return registerListener(readbackListeners, listener);
}

export function requestSubagentRegistryReadback(): void {
  notifyListeners(readbackListeners, undefined);
}

export function subscribeSubagentRunChanges(
  phase: keyof typeof listeners,
  listener: (event: Publication) => void,
) {
  return registerListener(listeners[phase], listener);
}

export function getSubagentRegistryPublicationRevision(): number {
  return revision;
}

export function publishSubagentRunChanges(
  keys?: readonly (string | undefined)[],
  runIds?: readonly string[],
  source: "memory" | "persistence" = "memory",
): void {
  revision++;
  const event = { runIds, sessionKeys: keys };
  for (const listener of listeners.projection) {
    listener(event);
  }
  if (!keys?.length) {
    sessionChanges.emit({ all: true, scope: "subagent-runs" });
  }
  for (const sessionKey of new Set(keys)) {
    if (sessionKey) {
      sessionChanges.emit({ sessionKey, scope: "runtime" });
    }
  }
  if (source === "persistence") {
    notifyListeners(listeners.persistence, event);
  }
}
