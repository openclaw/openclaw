import type { InternalSessionEntry } from "./types.js";

type RestartResumeMarker = NonNullable<InternalSessionEntry["resumeAfterRestart"]>;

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

export function isCompletedRequesterSettleTurn(
  entry: Pick<
    InternalSessionEntry,
    "status" | "lifecycleRunId" | "lastRunId" | "activeWriterRunId"
  >,
): boolean {
  return (
    entry.status === "done" &&
    !entry.lifecycleRunId &&
    entry.lastRunId?.startsWith("announce:requester-settle:") === true &&
    (!entry.activeWriterRunId || entry.activeWriterRunId === entry.lastRunId)
  );
}

/**
 * Whether a live shutdown selection already owns the session's retained requester run
 * (for example, a yielded child carrying its own exact run identity).
 */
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
  };
};

/**
 * An opaque token chosen by the supervisor. Shutdown stamps restart markers and run starts
 * stamp the session with the current scope; startup resumes only work from the same scope,
 * so a supervisor that ends work on purpose (for example an explicit stop) starts the next
 * Gateway with a new token.
 */
const GATEWAY_RESTART_RESUME_SCOPE_ENV = "OPENCLAW_GATEWAY_RESTART_RESUME_SCOPE";

export function resolveRestartResumeScope(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return env[GATEWAY_RESTART_RESUME_SCOPE_ENV]?.trim() || undefined;
}

/** Shutdown-written and recovered markers carry the scope of the Gateway that wrote them. */
export function createRestartResumeMarker(
  marker: Omit<RestartResumeMarker, "scope">,
  scope = resolveRestartResumeScope(),
): RestartResumeMarker {
  return scope ? { ...marker, scope } : { ...marker };
}

/**
 * A new execution supplies its own evidence. A second shutdown before admission may
 * keep the original source only while the supervisor's restart scope still matches.
 */
export function createLiveRestartResumeMarker(
  entry: Pick<
    InternalSessionEntry,
    "lifecycleRunId" | "lifecycleRestartScope" | "resumeAfterRestart"
  >,
  { sourceRunId: liveRunId, ...marker }: Omit<RestartResumeMarker, "scope">,
): RestartResumeMarker {
  const scope = resolveRestartResumeScope();
  const previous =
    !isRestartResumeEntryOutOfScope(entry, scope) &&
    (!entry.lifecycleRunId || entry.resumeAfterRestart?.sourceRunId === entry.lifecycleRunId)
      ? entry.resumeAfterRestart
      : undefined;
  let sourceRunId = liveRunId;
  if (!entry.lifecycleRunId && !isRestartResumeEntryOutOfScope(entry, scope)) {
    sourceRunId = entry.resumeAfterRestart?.sourceRunId;
  } else if (sourceRunId !== entry.lifecycleRunId) {
    sourceRunId = undefined;
  }
  const exact = sourceRunId && previous?.sourceRunId === sourceRunId ? previous : undefined;
  const captured = exact?.admittedSource ?? exact?.operatorSource;

  return createRestartResumeMarker(
    {
      ...marker,
      ...(exact?.memoryImport && { memoryImport: exact.memoryImport }),
      ...(sourceRunId ? { sourceRunId } : {}),
      directChat:
        marker.directChat ??
        (sourceRunId && previous?.sourceRunId === sourceRunId ? previous.directChat : undefined),
      // A later cancellation callback can arrive after its input custody closed. An
      // exact saved requester survives that loss; a newly captured source otherwise wins.
      operatorSource:
        (exact?.memoryImport || exact?.admittedSource ? captured : undefined) ??
        (marker.operatorSource?.kind === "unavailable" && sourceRunId === liveRunId && exact
          ? (captured ?? marker.operatorSource)
          : (marker.operatorSource ?? previous?.operatorSource)),
    },
    scope,
  );
}

/**
 * Work interrupted under another scope was ended by the supervisor and never resumes. A
 * shutdown marker names its scope; without one, the scope the latest run started under does.
 */
export function isRestartResumeEntryOutOfScope(
  entry: Pick<InternalSessionEntry, "resumeAfterRestart" | "lifecycleRestartScope">,
  scope = resolveRestartResumeScope(),
): boolean {
  return (
    (entry.resumeAfterRestart ? entry.resumeAfterRestart.scope : entry.lifecycleRestartScope) !==
    scope
  );
}

/** A shutdown marker can recover only shell calls made by its original backend execution. */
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

/** Recover only the marker's source or its exact backend's accepted shell-call receipt. */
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
