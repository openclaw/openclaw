import { isDeepStrictEqual } from "node:util";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { sha256Base64Url } from "../../infra/crypto-digest.js";
import {
  applySessionEntryOperation,
  patchSessionEntryCore,
} from "./session-accessor.sqlite-entry.js";
import { readSessionEntryReadOnlyInWorker } from "./session-entry-read-runtime.js";
import { captureSessionEntrySourceAssertion } from "./session-entry-source-authority.js";
import {
  findPendingShellRun,
  isRestartResumeEntryOutOfScope,
  restartResumeMarkerMatchesRun,
  selectPendingRestartShellCalls,
  selectRestartResumeOperatorSource,
  type PendingSessionShellCalls,
} from "./session-restart-resume-scope.js";
import { derivePersistedSessionLifecyclePatch } from "./session-run-lifecycle-projection.js";
import { findTranscriptEvent } from "./session-transcript-match.js";
import type { InternalSessionEntry } from "./types.js";
type Target = { agentId: string; sessionKey: string; storePath: string; env?: NodeJS.ProcessEnv };
type Marker = NonNullable<InternalSessionEntry["resumeAfterRestart"]>;

export async function hasSessionRestartResume(
  target: Target & { sessionId: string },
  runId: string | undefined,
): Promise<boolean> {
  const entry = await readSessionEntryReadOnlyInWorker({
    agentId: target.agentId,
    sessionKey: target.sessionKey,
    storePath: target.storePath,
    readConsistency: "latest",
    hydrateSkillPromptRefs: false,
  });
  const marker = entry?.resumeAfterRestart;
  return (
    entry?.sessionId === target.sessionId &&
    marker !== undefined &&
    !isRestartResumeEntryOutOfScope(entry) &&
    restartResumeMarkerMatchesRun(marker, runId) &&
    selectRestartResumeOperatorSource(entry, marker).kind !== "unavailable"
  );
}

export function isRestartRecoveryPending(
  entry:
    | Pick<InternalSessionEntry, "sessionId" | "lifecycleRunId" | "status" | "endedAt">
    | undefined,
  run: { runId: string; sessionId?: string },
): boolean {
  return (
    entry !== undefined &&
    (run.sessionId === undefined || entry.sessionId === run.sessionId) &&
    entry.lifecycleRunId === run.runId &&
    entry.status === undefined &&
    entry.endedAt === undefined
  );
}

export async function acknowledgeRestartResumeMarker(
  target: Target,
  entry: InternalSessionEntry,
  marker: Marker,
  assertCurrent: () => void,
  refused: boolean,
) {
  await patchSessionEntryCore(
    target,
    (current) => {
      if (
        current.sessionId !== entry.sessionId ||
        current.lifecycleRevision !== entry.lifecycleRevision ||
        !isDeepStrictEqual(current.resumeAfterRestart, marker)
      ) {
        return null;
      }
      const runId = current.lifecycleRunId;
      return {
        resumeAfterRestart: undefined,
        ...(refused &&
          runId &&
          current.status === undefined &&
          runId === entry.lifecycleRunId &&
          current.activeWriterRunId === entry.activeWriterRunId &&
          restartResumeMarkerMatchesRun(marker, runId) &&
          derivePersistedSessionLifecyclePatch({
            entry: current,
            currentLifecycleGeneration: getAgentEventLifecycleGeneration(),
            event: {
              runId,
              ts: Date.now(),
              data: { phase: "end", aborted: true, stopReason: "restart" },
            },
          })),
      };
    },
    { requireWriteSuccess: true, skipMaintenance: true, assertCommitAllowed: assertCurrent },
  );
}

type InterruptedShellTarget = {
  target: Target;
  entry: InternalSessionEntry;
  marker: Marker | undefined;
  chatRunId?: string;
  assertCurrent: () => void;
};

export async function reconcileInterruptedShellCalls({
  target,
  entry,
  marker,
  chatRunId,
  assertCurrent,
}: InterruptedShellTarget) {
  const runId = chatRunId ?? (marker && selectPendingRestartShellCalls(entry, marker)?.runId);
  if (!runId) {
    return undefined;
  }
  const checked = await applySessionEntryOperation(
    target,
    {
      kind: "shell-call",
      runId,
      expected: { sessionId: entry.sessionId, lifecycleRevision: entry.lifecycleRevision },
    },
    {
      skipMaintenance: true,
      preserveActivity: true,
      requireWriteSuccess: true,
      assertCommitAllowed: assertCurrent,
    },
  );
  if (
    !checked ||
    checked.sessionId !== entry.sessionId ||
    checked.lifecycleRevision !== entry.lifecycleRevision ||
    !isDeepStrictEqual(checked.resumeAfterRestart, marker)
  ) {
    throw new Error("Session changed while checking interrupted shell results");
  }
  return checked;
}

export function resolveInterruptedShellNoticeRoute(
  pending: PendingSessionShellCalls,
  marker: Marker,
) {
  const route = pending.notice;
  return route &&
    (!marker.operatorSource || isDeepStrictEqual(route.operatorSource, marker.operatorSource))
    ? route
    : undefined;
}

export async function recordInterruptedShellNotice(
  params: InterruptedShellTarget & {
    text: string;
    deliver?: (
      route: NonNullable<PendingSessionShellCalls["notice"]>,
      idempotencyKey: string,
      check: () => void,
    ) => Promise<void>;
  },
): Promise<number> {
  const { target, entry, marker, assertCurrent } = params;
  const checked = await reconcileInterruptedShellCalls(params);
  const pending = checked?.pendingShellCalls;
  const runId = params.chatRunId ?? marker?.sourceRunId;
  const run = findPendingShellRun(pending, runId);
  if (!checked || !pending || !runId || !run || (!run.background && !run.calls.length)) {
    return 0;
  }
  const expected = { sessionId: entry.sessionId, lifecycleRevision: entry.lifecycleRevision };
  const scope = sha256Base64Url(
    JSON.stringify([target.agentId, target.sessionKey, entry.sessionId, runId]),
  );
  const idempotencyKey = `main-session-restart-recovery:shell-uncertain:${scope}`;
  const prepared = await captureSessionEntrySourceAssertion({
    scope: target,
    expected: checked,
    fields: ["sessionId", "lifecycleRevision", "resumeAfterRestart", "pendingShellCalls"],
    assertCurrent,
    assertHostCurrent: assertCurrent,
    refuse: () => {
      throw new Error("The interrupted turn no longer owns this notice");
    },
  }).prepareSessionSource();
  try {
    const check = () => {
      assertCurrent();
      prepared.assertCurrent();
    };
    check();
    const answered =
      run.background &&
      !run.calls.length &&
      (await findTranscriptEvent(
        { ...target, sessionId: entry.sessionId },
        { kind: "visible-final", runId },
        undefined,
        "background-result",
      ));
    if (!answered) {
      const { appendAssistantMessageToSessionTranscript } = await import("./transcript.js");
      const saved = await appendAssistantMessageToSessionTranscript({
        ...target,
        expectedSessionId: entry.sessionId,
        expectedLifecycleRevision: entry.lifecycleRevision ?? null,
        text: run.calls.length
          ? params.text
          : "A restart interrupted the reply. Ask me to check the result before trying again.",
        runId: params.chatRunId,
        beforeMessageWrite: run.replyToId
          ? ({ message }) =>
              message.role === "assistant"
                ? {
                    ...message,
                    openclawDelivery: { ...message.openclawDelivery, replyToId: run.replyToId },
                  }
                : message
          : undefined,
        idempotencyKey,
        assertCurrent: check,
      });
      if (!saved.ok) {
        throw new Error(saved.reason);
      }
      const route = marker && !params.chatRunId && resolveInterruptedShellNoticeRoute(run, marker);
      if (route) {
        await params.deliver?.(route, idempotencyKey, check);
      }
    }
    check();
    const acknowledged = await applySessionEntryOperation(
      target,
      { kind: "shell-call", runId, expected, acknowledged: { marker, pending } },
      {
        skipMaintenance: true,
        preserveActivity: true,
        requireWriteSuccess: true,
        assertCommitAllowed: assertCurrent,
      },
    );
    if (
      !acknowledged ||
      acknowledged.sessionId !== expected.sessionId ||
      acknowledged.lifecycleRevision !== expected.lifecycleRevision ||
      (!run.background && acknowledged.resumeAfterRestart) ||
      findPendingShellRun(acknowledged.pendingShellCalls, runId)
    ) {
      throw new Error("The interrupted turn no longer owns its acknowledgement");
    }
    return run.calls.length;
  } finally {
    await prepared.release?.();
  }
}
