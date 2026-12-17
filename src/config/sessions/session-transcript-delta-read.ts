import { normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import type {
  SessionTranscriptRawDeltaLimits,
  SessionTranscriptRawDeltaResult,
  SessionTranscriptReadScope,
  SessionTranscriptVisibleMessageDeltaLimits,
  SessionTranscriptVisibleMessageDeltaResult,
} from "./session-accessor.sqlite-contract.js";
import { toDatabaseOptions } from "./session-accessor.sqlite-scope.js";
import { captureSessionActorTranscriptRead } from "./session-actor-transcript-read.js";
import { readRestoredSessionTranscriptInWorker } from "./session-cold-storage-read.js";
import { isSessionTranscriptProjectionUnavailableError } from "./session-transcript-projection-error.js";
import { resolveSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import { withSessionTranscriptReadSource } from "./session-transcript-read-source.js";
import { startSessionTranscriptIndexReconcile } from "./session-transcript-reconcile.js";
import type {
  SessionTranscriptReplayGroup,
  SessionTranscriptReplaySelection,
} from "./session-transcript-replay.types.js";

type SessionTranscriptDeltaReader = {
  replayGroups: (
    selection: SessionTranscriptReplaySelection,
  ) => Promise<SessionTranscriptReplayGroup[]>;
  raw: (limits: SessionTranscriptRawDeltaLimits) => Promise<SessionTranscriptRawDeltaResult>;
  visible: (
    limits: SessionTranscriptVisibleMessageDeltaLimits,
  ) => Promise<SessionTranscriptVisibleMessageDeltaResult>;
};

function createMissingDeltaReader(assertCurrent: () => void): SessionTranscriptDeltaReader {
  return {
    replayGroups: async () => {
      assertCurrent();
      throw new Error("Canonical session transcript is unavailable");
    },
    raw: async () => {
      assertCurrent();
      return { kind: "missing" };
    },
    visible: async () => {
      assertCurrent();
      return { kind: "missing" };
    },
  };
}

export async function withSessionTranscriptDeltaReader<T>(
  scope: SessionTranscriptReadScope,
  consume: (reader: SessionTranscriptDeltaReader) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const receipt = resolveSessionTranscriptReadFence({
    agentId: normalizeAgentId(
      scope.agentId ?? parseAgentSessionKey(scope.sessionKey)?.agentId ?? scope.defaultAgentId,
    ),
    sessionId: scope.sessionId,
  });
  const admission = receipt && structuredClone(receipt);
  const memory = captureSessionActorTranscriptRead(scope, signal);
  let active = true;
  const assertActive = () => {
    signal?.throwIfAborted();
    if (!active) {
      throw new Error("Transcript delta reader is no longer active");
    }
  };
  try {
    const result = memory
      ? await consume(
          memory.missing
            ? createMissingDeltaReader(() => {
                assertActive();
                memory.assertCurrent();
              })
            : {
                replayGroups: async (selection) => {
                  assertActive();
                  return memory.read("session.history.replay-groups", { selection });
                },
                raw: async (limits) => {
                  assertActive();
                  return memory.read("session.history.raw-delta", { limits });
                },
                visible: async (limits) => {
                  assertActive();
                  return memory.read("session.history.visible-delta", { limits });
                },
              },
        )
      : await withSessionTranscriptReadSource(
          scope,
          async (source) => {
            const reader = source.preparedReads ?? source.owner;
            const assertCurrent = () => {
              assertActive();
              source.assertCurrent();
            };
            if (!source.expectedIdentity) {
              return consume(createMissingDeltaReader(assertCurrent));
            }
            const read = async <Value>(
              operation: () => Promise<Value>,
              reconcileOnUnavailable = false,
            ) => {
              assertCurrent();
              const value = await readRestoredSessionTranscriptInWorker(
                { ...source, owner: reader, assertCurrent },
                async () => {
                  try {
                    return await operation();
                  } catch (error) {
                    if (
                      reconcileOnUnavailable &&
                      isSessionTranscriptProjectionUnavailableError(error)
                    ) {
                      assertCurrent();
                      startSessionTranscriptIndexReconcile({
                        ...toDatabaseOptions(source.resolved),
                        preferredSessionId: source.resolved.sessionId,
                      });
                    }
                    throw error;
                  }
                },
              );
              assertCurrent();
              return value;
            };
            const request = {
              scope: source.scope,
              resolved: source.resolved,
              admission,
              expectedIdentity: source.expectedIdentity,
            };
            return consume({
              replayGroups: (selection) =>
                read(() => reader.readReplayGroups({ ...request, selection }, signal), true),
              raw: (limits) =>
                read(() => reader.readRawDelta({ ...request, limits: { ...limits } }, signal)),
              visible: (limits) =>
                read(
                  () => reader.readVisibleDelta({ ...request, limits: { ...limits } }, signal),
                  true,
                ),
            });
          },
          signal,
        );
    assertActive();
    return result;
  } finally {
    active = false;
  }
}
