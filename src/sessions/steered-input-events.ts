import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { notifyListeners, registerListener } from "../shared/listeners.js";

const listeners = resolveGlobalSingleton(
  Symbol.for("openclaw.sessions.steeredUserInputListeners"),
  () => new Set<(runId: string) => void>(),
);

/** Reports each user message that an active run accepts, whichever client or channel sent it. */
export function onSteeredUserInput(listener: (runId: string) => void): () => void {
  return registerListener(listeners, listener);
}

export function emitSteeredUserInput(runId: string): void {
  notifyListeners(listeners, runId);
}
