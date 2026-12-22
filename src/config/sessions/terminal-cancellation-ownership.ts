import type { RpcCancellationOwner } from "./terminal-cancellation-handoff.js";
import type { InternalSessionEntry as SessionEntry } from "./types.js";

type StopRun = {
  runId?: string;
  sessionId?: string;
  clientRunId?: string;
  lifecycleGeneration?: string;
};

type ObservedRun = {
  runId: string;
  sessionId?: string;
  previousDigest?: { runId?: string };
};

type StopEvidence = {
  entry?: Pick<
    SessionEntry,
    | "sessionId"
    | "lifecycleRevision"
    | "lastRunId"
    | "activeWriterRunId"
    | "lifecycleRunId"
    | "status"
    | "abortedLastRun"
    | "startedAt"
    | "observerDigest"
  >;
  original?: Pick<SessionEntry, "sessionId" | "lifecycleRevision">;
  observer?: ObservedRun;
  clientRunId?: string;
  publisher?: RpcCancellationOwner;
  projection?: { lifecycleRevision?: string };
  rpc?: {
    protocolRunId?: string;
    context: { sessionKey?: string; sessionId?: string; agentId?: string };
    target: { sessionKey: string; sessionId: string; agentId: string; storePath: string };
    current: { sessionKey: string; sessionId: string; agentId?: string; storePath?: string };
  };
};

export function resolveSessionStopOwnership(
  event: StopRun,
  { entry, original, observer, clientRunId, publisher, projection, rpc }: StopEvidence,
) {
  const { runId, sessionId } = event;
  const selected = entry && entry.sessionId === sessionId ? entry : undefined;
  const last = entry && entry.lastRunId === runId;
  const active = entry && entry.activeWriterRunId === runId;
  const released = entry && entry.lifecycleRunId === undefined;
  const retained = released && (entry.activeWriterRunId === undefined || active);
  const ownsEvent = publisher && runId === publisher.runId && sessionId === publisher.sessionId;
  const originalRow = original ?? publisher;
  const exact =
    entry &&
    originalRow &&
    entry.sessionId === originalRow.sessionId &&
    entry.lifecycleRevision === originalRow.lifecycleRevision;
  const replaced =
    entry &&
    originalRow &&
    ((entry.sessionId && entry.sessionId !== originalRow.sessionId) ||
      (entry.lifecycleRevision && entry.lifecycleRevision !== originalRow.lifecycleRevision) ||
      (entry.activeWriterRunId && !active) ||
      (entry.lifecycleRunId && entry.lifecycleRunId !== runId));
  if (publisher && entry && (!ownsEvent || !exact || !active || entry.lifecycleRunId !== runId)) {
    throw new Error("Terminal cancellation target changed before selection");
  }
  return {
    selected,
    direct:
      (!clientRunId || clientRunId === runId) &&
      (!event.clientRunId || event.clientRunId === runId),
    captured: Boolean(ownsEvent && event.lifecycleGeneration === publisher.lifecycleGeneration),
    projected: Boolean(ownsEvent && projection?.lifecycleRevision === publisher.lifecycleRevision),
    skipReplay: Boolean(replaced || (exact && entry.status === "killed" && last && released)),
    settled: Boolean(
      selected &&
      runId &&
      active &&
      last &&
      !selected.lifecycleRunId &&
      selected.status === "killed" &&
      selected.abortedLastRun === true,
    ),
    saved: Boolean(
      retained &&
      entry.lifecycleRevision?.trim() &&
      runId?.trim() &&
      entry.status === "killed" &&
      last,
    ),
    readableAfterStop: Boolean(
      retained &&
      (entry.status === undefined || entry.status === "killed") &&
      (entry.lastRunId === undefined || last || active),
    ),
    startedAt: last || active ? entry?.startedAt : undefined,
    observed: Boolean(
      observer &&
      observer.runId === runId &&
      (sessionId === undefined || sessionId === observer.sessionId),
    ),
    superseded: Boolean(observer && observer.runId !== runId),
    observedDigest: Boolean(observer && observer.previousDigest?.runId === runId),
    savedDigest: Boolean(entry && entry.observerDigest?.runId === runId),
    rpc: {
      registered: rpc !== undefined && rpc.protocolRunId === runId,
      bound:
        rpc !== undefined &&
        rpc.context.sessionKey === rpc.target.sessionKey &&
        rpc.context.sessionId === rpc.target.sessionId &&
        rpc.context.agentId === rpc.target.agentId,
      targetCurrent:
        rpc !== undefined &&
        rpc.current.sessionKey === rpc.target.sessionKey &&
        rpc.current.sessionId === rpc.target.sessionId &&
        rpc.current.agentId === rpc.target.agentId &&
        rpc.current.storePath === rpc.target.storePath,
    },
  };
}
