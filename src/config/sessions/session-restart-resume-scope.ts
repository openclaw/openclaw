import type { InternalSessionEntry } from "./types.js";

type RestartResumeMarker = NonNullable<InternalSessionEntry["resumeAfterRestart"]>;

const personOf = (source: RestartResumeMarker["operatorSource"]) =>
  source?.kind === "channel-owner"
    ? source.sender.senderId
    : source?.kind === "unavailable"
      ? undefined
      : source?.snapshot.profileId;

export function restartTurnRunId(
  entry: Pick<InternalSessionEntry, "resumeAfterRestart" | "lifecycleRunId">,
) {
  return entry.resumeAfterRestart?.sourceRunId ?? entry.lifecycleRunId;
}

export function matchesRestartTurnFilter(
  turn: { sessionId: string; runId?: string },
  filter: { sessionId?: string; runId?: string },
) {
  return (
    (filter.sessionId === undefined || turn.sessionId === filter.sessionId) &&
    (filter.runId === undefined || turn.runId === filter.runId)
  );
}

export function currentNamedRestartStopRunId(
  entry: Pick<
    InternalSessionEntry,
    | "namedRestartStopRunId"
    | "abortedLastRun"
    | "status"
    | "lastRunId"
    | "activeWriterRunId"
    | "lifecycleRunId"
    | "resumeAfterRestart"
  >,
): string | undefined {
  const runId = entry.namedRestartStopRunId;
  return runId &&
    entry.abortedLastRun &&
    entry.status === "killed" &&
    entry.lastRunId === runId &&
    (!entry.activeWriterRunId || entry.activeWriterRunId === runId) &&
    !entry.lifecycleRunId &&
    !entry.resumeAfterRestart
    ? runId
    : undefined;
}

export function matchesNamedRestartStopInput(
  stoppedRunId: string,
  delivery: { runId?: string; blockingRunId?: string },
  inputRunId: string,
): boolean {
  return Boolean(
    delivery.blockingRunId === stoppedRunId &&
    delivery.runId &&
    delivery.runId !== stoppedRunId &&
    inputRunId === delivery.runId,
  );
}

export function restartResumeMarkerMatchesRun(
  marker: RestartResumeMarker,
  runId: string | undefined,
): boolean {
  return marker.sourceRunId === undefined || marker.sourceRunId === runId;
}

export function hasAdmittedRestartSource(
  marker: RestartResumeMarker | undefined,
  runId: string | undefined,
) {
  return Boolean(runId && marker?.admittedSource && marker.sourceRunId === runId);
}

export function hasCompletedPendingFinalDeliveryForRun(
  entry: Pick<InternalSessionEntry, "pendingFinalDelivery" | "lifecycleRunId" | "lastRunId">,
  source: string | undefined,
): boolean {
  const final = entry.pendingFinalDelivery;
  return Boolean(
    source &&
    source === (entry.lifecycleRunId ?? entry.lastRunId) &&
    final?.sourceRunId === source &&
    final.deliveries?.length &&
    final.deliveries.every((d) => d.state !== "prepared" && d.state !== "suppressed"),
  );
}

export function isIndependentSessionOwnedByAnotherRun(
  entry:
    | Pick<InternalSessionEntry, "createdIndependently" | "lifecycleRunId" | "lastRunId">
    | undefined,
  runId: string,
): boolean {
  const owner = entry?.lifecycleRunId ?? entry?.lastRunId;
  return entry?.createdIndependently === true && owner !== undefined && owner !== runId;
}

export function matchesRestartResumeWriter(
  entry: Pick<
    InternalSessionEntry,
    "lifecycleRunId" | "activeWriterRunId" | "lastRunId" | "resumeAfterRestart"
  >,
  liveChild: boolean,
): boolean {
  const writer = entry.activeWriterRunId;
  if (!writer || entry.lifecycleRunId) {
    return Boolean(writer && entry.lifecycleRunId === writer);
  }
  return (
    liveChild &&
    entry.lastRunId !== writer &&
    (!entry.resumeAfterRestart || entry.resumeAfterRestart.sourceRunId === writer)
  );
}

export function isCompletedRestartResumeSelection(
  entry: Pick<
    InternalSessionEntry,
    "status" | "lifecycleRunId" | "lastRunId" | "activeWriterRunId"
  >,
  selection: { sourceRunId?: string; parked?: boolean; interruptedOperation?: unknown },
): boolean {
  if (
    entry.status !== "done" ||
    entry.lifecycleRunId ||
    !entry.lastRunId ||
    (entry.activeWriterRunId && entry.activeWriterRunId !== entry.lastRunId)
  ) {
    return false;
  }
  return selection.sourceRunId
    ? entry.lastRunId === selection.sourceRunId
    : selection.parked === true &&
        !selection.interruptedOperation &&
        entry.lastRunId.startsWith("announce:requester-settle:");
}

export function restartResumeSelectionOwnsRetainedRun(
  selection: { liveChild?: boolean; sourceRunId?: string },
  retainedRequesterRunId: string | undefined,
): boolean {
  return (
    selection.liveChild === true &&
    selection.sourceRunId !== undefined &&
    selection.sourceRunId === retainedRequesterRunId
  );
}

export type PendingSessionShellCalls = {
  runId: string;
  calls: ({ key: string } & (
    | { callId: string; callIdDigest?: never }
    | { callId?: never; callIdDigest: string }
  ))[];
  notice?: {
    channel: string;
    to: string;
    accountId?: string;
    threadId?: string | number;
    replyToId?: string;
    operatorSource?: RestartResumeMarker["operatorSource"];
    sourcePolicy?: RestartResumeMarker["sourcePolicy"];
  };
};

const GATEWAY_RESTART_RESUME_SCOPE_ENV = "OPENCLAW_GATEWAY_RESTART_RESUME_SCOPE";

export function resolveRestartResumeScope(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return env[GATEWAY_RESTART_RESUME_SCOPE_ENV]?.trim() || undefined;
}

export function createRestartResumeMarker(
  marker: Omit<RestartResumeMarker, "scope">,
  scope = resolveRestartResumeScope(),
): RestartResumeMarker {
  return scope ? { ...marker, scope } : { ...marker };
}

export function createLiveRestartResumeMarker(
  entry: Pick<
    InternalSessionEntry,
    "lifecycleRunId" | "activeWriterRunId" | "lifecycleRestartScope" | "resumeAfterRestart"
  >,
  {
    sourceRunId: liveRunId,
    traceparent: liveTraceparent,
    stagedWriter,
    ...marker
  }: Omit<RestartResumeMarker, "scope"> & {
    stagedWriter?: boolean;
  },
): RestartResumeMarker {
  const scope = resolveRestartResumeScope();
  const previous =
    !isRestartResumeEntryOutOfScope(entry, scope) &&
    (!entry.lifecycleRunId || entry.resumeAfterRestart?.sourceRunId === entry.lifecycleRunId)
      ? entry.resumeAfterRestart
      : undefined;
  let sourceRunId = liveRunId;
  if (!entry.lifecycleRunId && stagedWriter && !entry.resumeAfterRestart) {
    sourceRunId = entry.activeWriterRunId === liveRunId ? liveRunId : undefined;
  } else if (!entry.lifecycleRunId && !isRestartResumeEntryOutOfScope(entry, scope)) {
    sourceRunId = entry.resumeAfterRestart?.sourceRunId;
  } else if (sourceRunId !== entry.lifecycleRunId) {
    sourceRunId = undefined;
  }
  const exact = sourceRunId && previous?.sourceRunId === sourceRunId ? previous : undefined;
  const traceparent =
    (sourceRunId && sourceRunId === liveRunId ? liveTraceparent : undefined) ?? exact?.traceparent;
  const captured = exact?.admittedSource ?? exact?.operatorSource;
  const person = personOf(marker.operatorSource);
  const earlier = personOf(captured ?? previous?.operatorSource);

  return createRestartResumeMarker(
    {
      ...marker,
      ...(traceparent && { traceparent }),
      ...(exact?.memoryImport && { memoryImport: exact.memoryImport }),
      ...(exact?.route && { route: exact.route }),
      ...(sourceRunId ? { sourceRunId } : {}),
      directChat:
        marker.directChat ??
        (sourceRunId && previous?.sourceRunId === sourceRunId ? previous.directChat : undefined),
      operatorSource:
        (exact?.memoryImport || exact?.admittedSource ? captured : undefined) ??
        (marker.operatorSource?.kind === "unavailable" && sourceRunId === liveRunId && exact
          ? (captured ?? marker.operatorSource)
          : (marker.operatorSource ?? previous?.operatorSource)),
      sourcePolicy:
        marker.sourcePolicy ??
        (person && earlier && person !== earlier ? undefined : previous?.sourcePolicy),
    },
    scope,
  );
}

export function isRestartResumeEntryOutOfScope(
  entry: Pick<InternalSessionEntry, "resumeAfterRestart" | "lifecycleRestartScope">,
  scope = resolveRestartResumeScope(),
): boolean {
  return (
    (entry.resumeAfterRestart ? entry.resumeAfterRestart.scope : entry.lifecycleRestartScope) !==
    scope
  );
}

export function selectPendingRestartShellCalls(
  entry: InternalSessionEntry,
  marker: RestartResumeMarker,
) {
  return !marker.admittedSource &&
    marker.sourceRunId &&
    marker.sourceRunId === entry.pendingShellCalls?.runId
    ? entry.pendingShellCalls
    : undefined;
}

export function completeRestartResumeMarkerFromOriginalRun(
  entry: InternalSessionEntry,
  marker: RestartResumeMarker,
  {
    runId,
    taskRunId = runId,
    requesterOperatorSource,
  }: {
    runId: string;
    taskRunId?: string;
    requesterOperatorSource?: RestartResumeMarker["operatorSource"];
  },
): RestartResumeMarker {
  if (
    marker.admittedSource ||
    marker.operatorSource ||
    !requesterOperatorSource ||
    requesterOperatorSource.kind === "unavailable" ||
    taskRunId !== runId ||
    marker.sourceRunId !== runId ||
    (entry.lifecycleRunId ?? entry.lastRunId) !== runId ||
    (entry.activeWriterRunId && entry.activeWriterRunId !== runId) ||
    selectPendingRestartShellCalls(entry, marker)?.notice?.operatorSource
  ) {
    return marker;
  }
  return { ...marker, operatorSource: requesterOperatorSource };
}

export function selectRestartResumeOperatorSource(
  entry: InternalSessionEntry,
  marker: RestartResumeMarker,
): NonNullable<RestartResumeMarker["operatorSource"]> {
  return (
    marker.operatorSource ??
    selectPendingRestartShellCalls(entry, marker)?.notice?.operatorSource ?? {
      kind: "unavailable",
      reason: "no-source",
    }
  );
}
