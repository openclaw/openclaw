import type { InternalSessionEntry } from "./types.js";

type RestartResumeMarker = NonNullable<InternalSessionEntry["resumeAfterRestart"]>;

/** Legacy source-less markers remain eligible; an explicit refusal cannot own a reply. */
export function hasRecoverableRestartResumeSource(marker: RestartResumeMarker): boolean {
  return marker.operatorSource?.kind !== "unavailable";
}

export function restartResumeMarkerMatchesRun(
  marker: RestartResumeMarker,
  runId: string | undefined,
): boolean {
  const sourceId = marker.sourceRunId ?? marker.sourceInputId;
  return sourceId === undefined || sourceId === runId;
}

export type PendingSessionShellCalls = {
  runId: string;
  calls: { callId: string; key: string }[];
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
  {
    sourceInputId: liveInputId,
    sourceRunId: liveRunId,
    ...marker
  }: Omit<RestartResumeMarker, "scope">,
): RestartResumeMarker {
  const scope = resolveRestartResumeScope();
  const pendingContinuation =
    !entry.lifecycleRunId && !isRestartResumeEntryOutOfScope(entry, scope);
  let sourceRunId = liveRunId;
  let sourceInputId = liveInputId;
  if (pendingContinuation) {
    sourceRunId = entry.resumeAfterRestart?.sourceRunId;
    sourceInputId = entry.resumeAfterRestart?.sourceInputId;
  } else if (sourceRunId !== entry.lifecycleRunId) {
    sourceRunId = undefined;
  }
  if (!pendingContinuation && (sourceRunId || sourceInputId !== entry.lifecycleRunId)) {
    sourceInputId = undefined;
  }
  return createRestartResumeMarker(
    {
      ...marker,
      ...(sourceInputId ? { sourceInputId } : {}),
      ...(sourceRunId ? { sourceRunId } : {}),
      // Missing current custody must not become a legacy session-principal marker.
      operatorSource: marker.operatorSource ??
        (pendingContinuation ? entry.resumeAfterRestart?.operatorSource : undefined) ?? {
          kind: "unavailable",
          reason: "no-source",
        },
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
  return marker.sourceRunId && marker.sourceRunId === entry.pendingShellCalls?.runId
    ? entry.pendingShellCalls
    : undefined;
}
