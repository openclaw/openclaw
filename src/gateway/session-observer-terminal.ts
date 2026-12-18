import type { SessionObserverDigest } from "../../packages/gateway-protocol/src/schema/sessions.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { SessionObserverEvent } from "./session-observer-contract.js";
import {
  isSameSessionObserverLifecycle,
  synthesizeSessionObserverTerminalDigest,
  type DormantSessionObserverRun,
  type SessionObserverDeps,
  type SessionObserverRead,
  type SessionObserverState,
} from "./session-observer-model.js";
import type { createSessionObserverWork } from "./session-observer-work.js";
import { resolveSessionSubscriptionKey } from "./session-subscription-keys.js";

export function createSessionObserverTerminalPublisher(params: {
  dormantRuns: Map<string, DormantSessionObserverRun>;
  observedCancellationSave?: SessionObserverDeps["observedCancellationSave"];
  readSession: (
    sessionKey: string,
    agentId: string,
  ) => SessionEntry | undefined | Promise<SessionEntry | undefined>;
  persistDigest: NonNullable<SessionObserverDeps["persistDigest"]>;
  work: Pick<ReturnType<typeof createSessionObserverWork>, "withCurrent" | "closing" | "resetting">;
  runStillCurrent: (runId: string, sessionKey: string, agentId: string) => () => boolean;
  broadcast: (digest: SessionObserverDigest, agentId: string, visibleOnly: boolean) => void;
  onError: (runId: string, error: unknown) => void;
}) {
  return async (source: {
    event?: SessionObserverEvent;
    state?: SessionObserverState;
    revisionFloor?: number;
    reader?: SessionObserverRead;
    retained?: DormantSessionObserverRun;
    stillCurrent?: () => boolean;
  }) => {
    const runId = source.event?.runId ?? source.state?.runId;
    if (!runId) {
      return;
    }
    const dormant = source.retained ?? params.dormantRuns.get(runId);
    const reader = source.state?.reader ?? dormant?.reader ?? source.reader;
    const sessionKey = source.event?.sessionKey ?? source.state?.sessionKey ?? dormant?.sessionKey;
    const agentId = source.event?.agentId ?? source.state?.agentId ?? dormant?.agentId;
    if (!sessionKey || !agentId) {
      return;
    }
    const runCurrent = params.runStillCurrent(runId, sessionKey, agentId);
    const stillCurrent = () => runCurrent() && source.stillCurrent?.() !== false;
    if (!stillCurrent()) {
      return;
    }
    try {
      // The digest is derived from durable state. Its ordered read must not
      // reserve the store ahead of the primary cancellation write it describes.
      const save = source.event && params.observedCancellationSave?.(source.event);
      if (save) {
        await save;
        if (!stillCurrent()) {
          return;
        }
      }
      const digest = await synthesizeSessionObserverTerminalDigest({
        source,
        dormant,
        readSession: reader ? () => reader.withRead((session) => session) : params.readSession,
        persistDigest: (input) => params.persistDigest({ ...input, ...(reader ? { reader } : {}) }),
        stillCurrent,
      });
      if (!digest) {
        return;
      }
      await params.work.withCurrent(reader, sessionKey, agentId, (session) => {
        if (
          !params.work.closing &&
          stillCurrent() &&
          !params.work.resetting.has(resolveSessionSubscriptionKey(sessionKey, agentId)) &&
          isSameSessionObserverLifecycle(digest, session)
        ) {
          params.broadcast(digest, agentId, Boolean(save));
        }
      });
    } catch (error) {
      params.onError(runId, error);
    }
  };
}
