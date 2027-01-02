import { isDeepStrictEqual } from "node:util";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { sha256Base64Url } from "../../infra/crypto-digest.js";
import {
  applySessionEntryOperation,
  patchSessionEntryCore,
} from "./session-accessor.sqlite-entry.js";
import { isSameSessionOccurrence } from "./session-archive-undo.js";
import { readSessionEntryReadOnlyInWorker } from "./session-entry-read-runtime.js";
import { captureSessionEntrySourceAssertion } from "./session-entry-source-authority.js";
import {
  currentNamedRestartStopRunId,
  isRestartResumeEntryOutOfScope,
  restartResumeMarkerMatchesRun,
  selectPendingRestartShellCalls,
  selectRestartResumeOperatorSource,
  type PendingSessionShellCalls,
} from "./session-restart-resume-scope.js";
import { derivePersistedSessionLifecyclePatch } from "./session-run-lifecycle-projection.js";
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

export function isSameRestartTurn(
  current: InternalSessionEntry,
  captured: InternalSessionEntry,
  source: "summary" | "committed",
) {
  return (
    isSameSessionOccurrence(current, captured) &&
    current.lifecycleRunId === captured.lifecycleRunId &&
    current.activeWriterRunId === captured.activeWriterRunId &&
    current.lastRunId === captured.lastRunId &&
    (source === "summary"
      ? current.resumeAfterRestart?.sourceRunId === captured.resumeAfterRestart?.sourceRunId
      : isDeepStrictEqual(current.resumeAfterRestart, captured.resumeAfterRestart))
  );
}

export type RestartStopSelection = {
  waitingRunId?: string;
  namedStopRunId?: string;
  revokeNamedStop?: (assertClearCurrent?: () => void) => Promise<void>;
};

export type RestartStopCommit = { turn: RestartStopSelection; assertCurrent: () => void };

function registerNamedStopRevocation(
  target: Target,
  entry: InternalSessionEntry,
  marker: Marker,
  selection: RestartStopCommit | undefined,
  named: string | undefined,
) {
  if (selection && named && named === marker.sourceRunId) {
    const { turn, assertCurrent } = selection;
    turn.revokeNamedStop = async (assertClearCurrent) => {
      await patchSessionEntryCore(
        target,
        (latest) =>
          isSameSessionOccurrence(latest, entry) && currentNamedRestartStopRunId(latest) === named
            ? { namedRestartStopRunId: undefined }
            : null,
        {
          requireWriteSuccess: true,
          skipMaintenance: true,
          assertCommitAllowed: () => {
            assertCurrent();
            assertClearCurrent?.();
          },
        },
      );
    };
  }
}

export async function acknowledgeRestartResumeMarker(
  target: Target,
  entry: InternalSessionEntry,
  marker: Marker,
  assertCurrent: () => void,
  refused: boolean,
  stopped?: RestartStopSelection,
) {
  let acknowledged = false;
  await patchSessionEntryCore(
    target,
    (current) => {
      if (
        stopped
          ? !isSameRestartTurn(current, entry, "committed")
          : !isSameSessionOccurrence(current, entry) ||
            !isDeepStrictEqual(current.resumeAfterRestart, marker)
      ) {
        return null;
      }
      const runId = current.lifecycleRunId;
      return {
        resumeAfterRestart: undefined,
        namedRestartStopRunId:
          marker.sourceRunId === stopped?.namedStopRunId ? marker.sourceRunId : undefined,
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
    {
      requireWriteSuccess: true,
      skipMaintenance: true,
      assertCommitAllowed: assertCurrent,
      onCommitted: (written) => {
        acknowledged = true;
        registerNamedStopRevocation(
          target,
          entry,
          marker,
          stopped && { turn: stopped, assertCurrent },
          written?.namedRestartStopRunId,
        );
      },
    },
  );
  return acknowledged;
}

type InterruptedShellTarget = {
  target: Target;
  entry: InternalSessionEntry;
  marker: Marker;
  assertCurrent: () => void;
};

export async function reconcileInterruptedShellCalls({
  target,
  entry,
  marker,
  assertCurrent,
}: InterruptedShellTarget) {
  const selected = selectPendingRestartShellCalls(entry, marker);
  if (!selected) {
    return undefined;
  }
  const checked = await applySessionEntryOperation(
    target,
    {
      kind: "shell-call",
      runId: selected.runId,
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
    stopSelection?: RestartStopCommit;
    text: string;
    deliver?: (
      route: NonNullable<PendingSessionShellCalls["notice"]>,
      idempotencyKey: `main-session-restart-recovery:${string}`,
      check: () => void,
    ) => Promise<void>;
  },
): Promise<number> {
  const { target, entry, marker, assertCurrent } = params;
  const checked = await reconcileInterruptedShellCalls(params);
  if (!checked?.pendingShellCalls?.calls.length) {
    return 0;
  }
  const pending = checked.pendingShellCalls;
  const { runId } = pending;
  const expected = { sessionId: entry.sessionId, lifecycleRevision: entry.lifecycleRevision };
  const scope = sha256Base64Url(
    JSON.stringify([target.agentId, target.sessionKey, entry.sessionId, runId]),
  );
  const idempotencyKey = `main-session-restart-recovery:shell-uncertain:${scope}` as const;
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
    const { appendAssistantMessageToSessionTranscript } = await import("./transcript.js");
    const saved = await appendAssistantMessageToSessionTranscript({
      ...target,
      expectedSessionId: entry.sessionId,
      expectedLifecycleRevision: entry.lifecycleRevision ?? null,
      text: params.text,
      idempotencyKey,
      assertCurrent: check,
    });
    if (!saved.ok) {
      throw new Error(saved.reason);
    }
    const route = resolveInterruptedShellNoticeRoute(pending, marker);
    if (route) {
      await params.deliver?.(route, idempotencyKey, check);
    }
    check();
    const selection = params.stopSelection;
    if (selection) {
      selection.turn.waitingRunId = undefined;
    }
    const acknowledged = await applySessionEntryOperation(
      target,
      {
        kind: "shell-call",
        runId,
        expected: { ...expected, activeWriterRunId: entry.activeWriterRunId },
        acknowledged: { marker, pending, namedStopRunId: selection?.turn.namedStopRunId },
      },
      {
        skipMaintenance: true,
        preserveActivity: true,
        requireWriteSuccess: true,
        assertCommitAllowed: assertCurrent,
        onCommitted: (written) => {
          registerNamedStopRevocation(
            target,
            entry,
            marker,
            selection,
            written?.namedRestartStopRunId,
          );
        },
      },
    );
    if (
      !acknowledged ||
      acknowledged.sessionId !== expected.sessionId ||
      acknowledged.lifecycleRevision !== expected.lifecycleRevision ||
      acknowledged.resumeAfterRestart ||
      acknowledged.pendingShellCalls
    ) {
      throw new Error("The interrupted turn no longer owns its acknowledgement");
    }
    return pending.calls.length;
  } finally {
    await prepared.release?.();
  }
}
