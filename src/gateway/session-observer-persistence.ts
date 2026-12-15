import type { SessionObserverDigest } from "../../packages/gateway-protocol/src/schema/sessions.js";
import type { SessionObserverDeps, SessionObserverState } from "./session-observer-model.js";

const PERSIST_INTERVAL_MS = 60_000;

type PersistDigest = NonNullable<SessionObserverDeps["persistDigest"]>;

export function createSessionObserverDigestPersister(params: {
  persistDigest: PersistDigest;
  stillCurrent: (runId: string, sessionKey: string, agentId: string) => () => boolean;
  onMissingEntry: (state: SessionObserverState) => void;
  onError: (state: SessionObserverState, error: unknown) => void;
}) {
  return async (
    state: SessionObserverState,
    digest: SessionObserverDigest,
    final: boolean,
    kind: "model" | "preamble" = "model",
  ) => {
    if (
      kind === "model" &&
      !final &&
      state.lastPersistedAt !== undefined &&
      Date.now() - state.lastPersistedAt < PERSIST_INTERVAL_MS
    ) {
      return;
    }
    try {
      const accepted = await params.persistDigest({
        ...(state.reader ? { reader: state.reader } : {}),
        sessionKey: state.sessionKey,
        sessionId: state.sessionId,
        agentId: state.agentId,
        digest,
        stillCurrent: params.stillCurrent(state.runId, state.sessionKey, state.agentId),
      });
      if (accepted === null) {
        params.onMissingEntry(state);
      } else if (accepted && kind === "model") {
        state.lastPersistedAt = Date.now();
      }
    } catch (error) {
      params.onError(state, error);
    }
  };
}
