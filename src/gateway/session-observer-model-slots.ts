import type { SessionObserverState } from "./session-observer-model.js";

const MAX_CONCURRENT_MODEL_SESSIONS = 6;

export function createSessionObserverModelSlots(params: {
  states: Map<string, SessionObserverState>;
  demote: (state: SessionObserverState) => void;
}) {
  const demoted = new WeakSet<SessionObserverState>();
  const running = new Set<SessionObserverState>();

  return {
    reserve(state: SessionObserverState): boolean {
      if (running.has(state) || running.size >= MAX_CONCURRENT_MODEL_SESSIONS) {
        return false;
      }
      running.add(state);
      return true;
    },
    release(state: SessionObserverState): void {
      running.delete(state);
    },
    claim(current?: SessionObserverState): boolean {
      if (current?.utilityModelRef) {
        return true;
      }
      let occupied = 0;
      let evicted: SessionObserverState | undefined;
      for (const state of params.states.values()) {
        if (!state.utilityModelRef) {
          continue;
        }
        occupied += 1;
        if (
          !state.terminalHealth &&
          !state.finalPending &&
          (!evicted ||
            (state.lastActivityAt - evicted.lastActivityAt ||
              state.sessionKey.localeCompare(evicted.sessionKey)) < 0)
        ) {
          evicted = state;
        }
      }
      if (occupied >= MAX_CONCURRENT_MODEL_SESSIONS) {
        if ((current && demoted.has(current)) || !evicted) {
          return false;
        }
        demoted.add(evicted);
        params.demote(evicted);
      } else if (current) {
        demoted.delete(current);
      }
      return true;
    },
  };
}
