import type { InternalSessionEffectsTarget } from "../agents/internal-session-effects.js";

export type SystemAgentWorkerRunTarget = {
  target: Pick<
    InternalSessionEffectsTarget,
    "agentId" | "sessionId" | "sessionKey" | "sessionFile"
  > & {
    sessionTarget: Pick<
      InternalSessionEffectsTarget,
      "agentId" | "sessionId" | "sessionKey" | "storePath"
    >;
  };
  assertCanStart: () => void;
  signal?: AbortSignal;
};

export type SystemAgentWorkerSession = {
  prepareRun: (
    assertCurrent: () => void,
    signal?: AbortSignal,
  ) => Promise<SystemAgentWorkerRunTarget>;
  dispose: () => Promise<void>;
};
