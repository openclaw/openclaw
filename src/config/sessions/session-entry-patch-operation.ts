import { isDeepStrictEqual } from "node:util";
import { sha256Base64Url } from "../../infra/crypto-digest.js";
import { isSubagentSessionRow } from "../../shared/session-list-visibility.js";
import type { SkillLibraryAuthoringPresentation } from "../../skills/library/authoring-presentation.js";
import type { SessionActivitySummary } from "./activity-summary.js";
import {
  projectAmbientTranscriptWatermark,
  type AmbientTranscriptWatermarkUpdate,
} from "./ambient-transcript-watermark-projection.js";
import {
  applySettledSessionGoalUsage,
  type SessionGoalBudgetAdmission,
} from "./goals-transitions.js";
import {
  projectLastRoutePatch,
  projectSessionMetaPatch,
  type PreparedSessionMetaPatch,
} from "./metadata-projection.js";
import { resolveSessionObserverDigestForLifecycle } from "./observer-digest.js";
import { preserveSqliteSameKeySessionRolloverLineage } from "./session-entry-lineage.js";
import { projectCompactionAccountingPatch } from "./session-entry-projection.js";
import type { buildSessionCreationStamp } from "./session-entry-provenance.js";
import { preserveGenerationPrivateFields } from "./session-entry-public-patch.js";
import {
  projectSessionEntryUsageUpdate,
  type SessionEntryUsageUpdate,
} from "./session-entry-usage.js";
import { packPendingShellRuns, pendingShellRuns } from "./session-restart-resume-scope.js";
import {
  projectSessionLifecyclePatch,
  resolveSessionLifecycleTerminal,
  type SessionLifecyclePatchInput,
  type SessionLifecyclePatchEffects,
} from "./session-run-lifecycle-projection.js";
import { mergeSessionSnapshotChanges } from "./session-snapshot-merge.js";
import {
  mergeSessionEntry,
  mergeSessionEntryPreserveActivity,
  type InternalSessionEntry as SessionEntry,
} from "./types.js";
import { createSessionWorkStartChangedError } from "./work-start-error.js";

type ExpectedSession = Pick<SessionEntry, "sessionId"> &
  Partial<Pick<SessionEntry, "lifecycleRevision" | "activeWriterRunId">>;

export function resumableCronRun(row: SessionEntry | undefined, id: string) {
  return row?.sessionId === id &&
    row.archivedAt === undefined &&
    row.cronRunContinuation?.phase === "ready" &&
    !row.cronRunContinuation.ownerRunId
    ? row
    : undefined;
}

export type SessionEntryBookkeepingReducer =
  | { kind: "activity"; updatedAt: number }
  | { kind: "usage"; update: SessionEntryUsageUpdate; updatedAt: number }
  | {
      kind: "goal-usage";
      admitted: SessionGoalBudgetAdmission;
      tokens: number | undefined;
      updatedAt: number;
    }
  | { kind: "goal-continuation"; goalId: string }
  | { kind: "group-intro"; needsSystemIntro: boolean }
  | { kind: "fallback-notice"; notice: SessionEntry["fallbackNotice"] }
  | {
      kind: "live-model";
      expected: Partial<
        Pick<
          SessionEntry,
          | "modelProvider"
          | "model"
          | "agentHarnessId"
          | "providerOverride"
          | "modelOverride"
          | "agentRuntimeOverride"
          | "authProfileOverride"
          | "authProfileOverrideSource"
          | "liveModelSwitchPending"
          | "cyberAccessProgram"
        >
      >;
      next: Pick<SessionEntry, "modelProvider" | "model" | "agentHarnessId" | "cyberAccessProgram">;
      clearPending?: true;
    };

type SessionEntryPatchStep = (
  | { kind: "fields"; patch: Partial<SessionEntry> }
  | {
      kind: "shell-call";
      runId: string;
      background?: boolean;
      replyToId?: string;
      call?: { callId: string; key: string };
      notice?: NonNullable<SessionEntry["pendingShellCalls"]>["notice"];
      acknowledged?: {
        marker: SessionEntry["resumeAfterRestart"];
        pending: NonNullable<SessionEntry["pendingShellCalls"]>;
      };
    }
  | {
      kind: "writer-claim";
      expected: Pick<SessionEntry, "sessionId" | "lifecycleRevision">;
      runId: string;
      presentation?: SkillLibraryAuthoringPresentation;
    }
  | { kind: "writer-revoke"; runId: string; terminalAtMs?: number }
  | {
      kind: "cron-session";
      sessionKey: string;
      initial?: SessionEntry;
      next: SessionEntry;
      contextTotalsAccounted?: true;
      creation: ReturnType<typeof buildSessionCreationStamp>;
    }
  | {
      kind: "cron-run-continuation";
      sessionKey: string;
      source: SessionEntry;
      continuation: NonNullable<SessionEntry["cronRunContinuation"]>;
      scheduledMemoryParent?: SessionEntry["scheduledMemoryParent"];
      create: boolean;
      creation: ReturnType<typeof buildSessionCreationStamp>;
      thinkingLevel?: string;
    }
  | {
      kind: "inbound-metadata";
      metadata: PreparedSessionMetaPatch;
      sessionKey: string;
      creation: ReturnType<typeof buildSessionCreationStamp>;
    }
  | {
      kind: "last-route";
      route: Omit<Parameters<typeof projectLastRoutePatch>[0], "existing">;
      creation: ReturnType<typeof buildSessionCreationStamp>;
    }
  | { kind: "lifecycle"; lifecycle: SessionLifecyclePatchInput }
  | { kind: "public-fields"; patch: Partial<SessionEntry> }
  | {
      kind: "observer-digest";
      digest: NonNullable<SessionEntry["observerDigest"]>;
      sessionId?: string;
    }
  | { kind: "activity-summary"; summary: SessionActivitySummary; sessionKey: string }
  | { kind: "ambient-transcript-watermark"; watermark: AmbientTranscriptWatermarkUpdate }
  | {
      kind: "ensure-identity";
      sessionId: string;
      creation: ReturnType<typeof buildSessionCreationStamp>;
    }
  | {
      kind: "pending-final-clear";
      sessionId: string;
      intentId: string;
      now: number;
    }
  | {
      kind: "compaction-accounting";
      accounting: Parameters<typeof projectCompactionAccountingPatch>[1];
    }
) & { expected?: ExpectedSession | null };

export type SessionEntryPatchOperation =
  | SessionEntryPatchStep
  | { kind: "compound"; operations: readonly SessionEntryPatchStep[] };

export type SessionEntryPatchWriteIntent = {
  invalidateArchiveUndo?: true;
  shellCallMutation?: true;
  authoringPresentationMutation?: true;
};

export function projectCronSessionEntry(
  operation: Extract<SessionEntryPatchOperation, { kind: "cron-session" }>,
  current: SessionEntry | undefined,
): SessionEntry {
  const { initial, next } = operation;
  if (
    current ? current.sessionId !== (initial?.sessionId ?? next.sessionId) : initial !== undefined
  ) {
    throw createSessionWorkStartChangedError(
      operation.sessionKey,
      !current ? "session removed" : initial ? "session replaced" : "session created",
    );
  }
  const merged =
    current && initial
      ? mergeSessionSnapshotChanges({ initial, next, current })
      : { ...next, ...(!current ? operation.creation : {}) };
  return operation.contextTotalsAccounted
    ? {
        ...merged,
        totalTokens: next.totalTokens,
        totalTokensFresh: next.totalTokensFresh,
        totalTokensVersion: next.totalTokensVersion,
      }
    : merged;
}

export function projectSessionEntryPatch(
  params: Omit<Parameters<typeof mergeSessionEntryPatch>[0], "patch"> & {
    operation: SessionEntryPatchOperation;
    onLifecycleProjection?: (effects: SessionLifecyclePatchEffects | undefined) => void;
  },
): SessionEntry | undefined {
  const operations =
    params.operation.kind === "compound" ? params.operation.operations : [params.operation];
  let existing = params.existing;
  let writeBase = params.writeBase;
  let next: SessionEntry | undefined;
  for (const operation of operations) {
    const patch = reduceSessionEntryPatch(
      operation,
      writeBase,
      existing,
      params.onLifecycleProjection,
    );
    if (patch === null) {
      continue;
    }
    if (
      params.writeIntent &&
      (operation.kind === "shell-call" ||
        (operation.kind === "lifecycle" && Object.hasOwn(patch, "pendingShellCalls")))
    ) {
      params.writeIntent.shellCallMutation = true;
    }
    if (params.writeIntent && operation.kind === "writer-claim" && operation.presentation) {
      params.writeIntent.authoringPresentationMutation = true;
    }
    next = mergeSessionEntryPatch({
      ...params,
      existing,
      writeBase,
      patch,
      writeIntent:
        operation.kind === "fields" || operation.kind === "public-fields"
          ? params.writeIntent
          : undefined,
    });
    if (next) {
      existing = writeBase = next;
    }
  }
  return next;
}

export function reduceSessionBookkeeping(
  entry: SessionEntry,
  reducer: SessionEntryBookkeepingReducer,
): Partial<SessionEntry> | null {
  switch (reducer.kind) {
    case "activity":
      return entry.updatedAt === 0
        ? null
        : { updatedAt: Math.max(entry.updatedAt, reducer.updatedAt) };
    case "usage":
      return projectSessionEntryUsageUpdate(entry, reducer.update, reducer.updatedAt);
    case "goal-usage": {
      const goal = applySettledSessionGoalUsage(
        entry.goal,
        reducer.admitted,
        reducer.tokens,
        reducer.updatedAt,
      );
      return goal ? { goal } : null;
    }
    case "goal-continuation":
      return entry.goal?.id === reducer.goalId
        ? { goal: { ...entry.goal, continuationTurns: entry.goal.continuationTurns + 1 } }
        : null;
    case "group-intro":
      return { groupActivationNeedsSystemIntro: reducer.needsSystemIntro };
    case "fallback-notice":
      return { fallbackNotice: structuredClone(reducer.notice) };
    case "live-model":
      // SAFETY: This internal reducer's closed expected record contains only SessionEntry keys.
      for (const key of Object.keys(reducer.expected) as Array<keyof typeof reducer.expected>) {
        if (entry[key] !== reducer.expected[key]) {
          return null;
        }
      }
      return {
        ...reducer.next,
        ...(reducer.clearPending ? { liveModelSwitchPending: undefined } : {}),
      };
  }
  return reducer satisfies never;
}

export function reduceSessionEntryPatch(
  operation: SessionEntryPatchStep,
  entry: SessionEntry,
  existingEntry: SessionEntry | undefined,
  onLifecycleProjection?: (effects: SessionLifecyclePatchEffects | undefined) => void,
): Partial<SessionEntry> | null {
  const expected = operation.expected;
  const expectedEntry = operation.kind === "public-fields" ? existingEntry : entry;
  if (
    (expected === null && existingEntry !== undefined) ||
    (expected &&
      (!expectedEntry ||
        expectedEntry.sessionId !== expected.sessionId ||
        (Object.hasOwn(expected, "lifecycleRevision") &&
          expectedEntry.lifecycleRevision !== expected.lifecycleRevision) ||
        (Object.hasOwn(expected, "activeWriterRunId") &&
          expectedEntry.activeWriterRunId !== expected.activeWriterRunId)))
  ) {
    if (operation.kind === "public-fields") {
      throw new Error("Session entry changed before the conditional patch committed");
    }
    return null;
  }
  switch (operation.kind) {
    case "shell-call": {
      const { call, runId } = operation;
      if (!existingEntry || entry.incognito || entry.archivedAt !== undefined) {
        return null;
      }
      const pending = entry.pendingShellCalls;
      const runs = pendingShellRuns(pending);
      const previous = runs.find((run) => run.runId === runId);
      const others = runs.filter((run) => run.runId !== runId);
      if (operation.acknowledged) {
        if (
          !previous ||
          !isDeepStrictEqual(pending, operation.acknowledged.pending) ||
          !isDeepStrictEqual(entry.resumeAfterRestart, operation.acknowledged.marker)
        ) {
          throw new Error("The interrupted shell no longer owns this restart marker");
        }
        return {
          pendingShellCalls: packPendingShellRuns(others),
          ...(previous.background ? {} : { resumeAfterRestart: undefined }),
        };
      }
      if (!call) {
        if (operation.background !== undefined) {
          const run = {
            runId,
            calls: previous?.calls ?? [],
            notice: previous?.notice,
            ...(operation.background && {
              background: true as const,
              replyToId: operation.replyToId,
            }),
          };
          return { pendingShellCalls: packPendingShellRuns([run, ...others]) };
        }
        return previous ? { pendingShellCalls: pending } : null;
      }
      if (!call.callId) {
        throw new Error("The shell invocation ID cannot be saved; the command was not started.");
      }
      const callIdDigest =
        call.callId.length > 1024 ? sha256Base64Url(JSON.stringify(call.callId)) : undefined;
      if (
        previous?.calls.some((item) =>
          callIdDigest === undefined
            ? item.callId === call.callId
            : item.callIdDigest === callIdDigest,
        )
      ) {
        throw new Error("This shell invocation was already admitted; it was not repeated.");
      }
      const notice =
        !previous || isDeepStrictEqual(previous.notice, operation.notice)
          ? operation.notice
          : undefined;
      const pendingCall = callIdDigest === undefined ? call : { key: call.key, callIdDigest };
      const run = {
        runId,
        calls: [...(previous?.calls ?? []), pendingCall],
        notice,
        ...(operation.background && { background: true as const, replyToId: operation.replyToId }),
      };
      return {
        pendingShellCalls: packPendingShellRuns(
          operation.background
            ? [...others, run]
            : [run, ...others.filter((other) => other.background)],
        ),
      };
    }
    case "writer-claim": {
      const patch: Partial<SessionEntry> = { activeWriterRunId: operation.runId };
      if (operation.presentation && !entry.incognito) {
        patch.skillLibraryAuthoringPresentation = {
          sessionId: entry.sessionId,
          lifecycleRevision: entry.lifecycleRevision ?? null,
          defaultTarget: operation.presentation.defaultTarget,
          multipleProfiles: operation.presentation.multipleProfiles,
        };
      }
      return patch;
    }
    case "writer-revoke":
      return {
        activeWriterRunId: undefined,
        ...(operation.terminalAtMs !== undefined &&
        entry.status === undefined &&
        entry.lifecycleRunId === operation.runId
          ? {
              status: "killed",
              abortedLastRun: true,
              lifecycleRunId: undefined,
              endedAt: operation.terminalAtMs,
              updatedAt: operation.terminalAtMs,
            }
          : {}),
      };
    case "cron-session":
      return projectCronSessionEntry(operation, existingEntry);
    case "cron-run-continuation": {
      const { source, continuation, sessionKey } = operation;
      if (
        existingEntry
          ? existingEntry.cronRunContinuation?.lifecycleRevision !== continuation.lifecycleRevision
          : !operation.create
      ) {
        throw createSessionWorkStartChangedError(sessionKey, "cron run state changed");
      }
      if (
        existingEntry &&
        (operation.create
          ? !resumableCronRun(existingEntry, source.sessionId)
          : existingEntry.cronRunContinuation?.phase !== "running")
      ) {
        if (
          continuation.phase === "ready" &&
          existingEntry.cronRunContinuation?.phase === "ready"
        ) {
          return null;
        }
        throw createSessionWorkStartChangedError(sessionKey, "cron run state changed");
      }
      return {
        ...existingEntry,
        ...(existingEntry
          ? preserveSqliteSameKeySessionRolloverLineage({
              next: source,
              previous: existingEntry,
              sessionKey,
            })
          : source),
        cliSessionBindings: source.cliSessionBindings,
        cliSessionIds: source.cliSessionIds,
        claudeCliSessionId: source.claudeCliSessionId,
        ...(operation.create ? operation.creation : {}),
        ...(operation.thinkingLevel ? { thinkingLevel: operation.thinkingLevel } : {}),
        scheduledMemoryParent: operation.scheduledMemoryParent,
        cronRunContinuation: continuation,
      };
    }
    case "lifecycle": {
      const projection = projectSessionLifecyclePatch(entry, operation.lifecycle);
      onLifecycleProjection?.(projection.patch ? projection.effects : undefined);
      const { event, expectedWriter } = operation.lifecycle;
      if (
        entry.pendingShellCalls &&
        expectedWriter &&
        expectedWriter.sessionId === entry.sessionId &&
        expectedWriter.lifecycleRevision === entry.lifecycleRevision &&
        expectedWriter.runId === event.runId
      ) {
        const { terminal } = resolveSessionLifecycleTerminal(event);
        const runs = pendingShellRuns(entry.pendingShellCalls);
        if (
          terminal &&
          terminal.stopReason !== "restart" &&
          runs.some((run) => run.background && run.runId === event.runId)
        ) {
          return {
            ...projection.patch,
            pendingShellCalls: packPendingShellRuns(
              runs.filter((run) => run.runId !== event.runId),
            ),
          };
        }
      }
      return projection.patch;
    }
    case "inbound-metadata": {
      const patch = projectSessionMetaPatch({
        prepared: operation.metadata,
        existing: existingEntry,
        sessionKey: operation.sessionKey,
      });
      return existingEntry ? patch : { ...operation.creation, ...patch };
    }
    case "last-route": {
      const patch = projectLastRoutePatch({ ...operation.route, existing: existingEntry });
      return existingEntry ? patch : { ...operation.creation, ...patch };
    }
    case "ensure-identity":
      return existingEntry?.sessionId
        ? null
        : existingEntry
          ? { sessionId: operation.sessionId }
          : { ...operation.creation, sessionId: operation.sessionId };
    case "fields":
      return operation.patch;
    case "public-fields":
      return preserveGenerationPrivateFields(entry, operation.patch);
    case "observer-digest": {
      const { digest, sessionId } = operation;
      const hasSessionIdentity = sessionId !== undefined || digest.sessionId !== undefined;
      if (
        (sessionId !== undefined && entry.sessionId !== sessionId) ||
        (digest.sessionId !== undefined && entry.sessionId !== digest.sessionId) ||
        ((hasSessionIdentity || digest.lifecycleRevision !== undefined) &&
          entry.lifecycleRevision !== digest.lifecycleRevision) ||
        (resolveSessionObserverDigestForLifecycle(entry.observerDigest, entry)?.revision ?? 0) >=
          digest.revision
      ) {
        return null;
      }
      return { observerDigest: digest };
    }
    case "activity-summary": {
      const { summary } = operation;
      return entry.initializationPending ||
        isSubagentSessionRow(operation.sessionKey, entry) ||
        entry.sessionId !== summary.sessionId ||
        entry.lifecycleRevision !== summary.lifecycleRevision
        ? null
        : { activitySummary: summary };
    }
    case "ambient-transcript-watermark":
      return projectAmbientTranscriptWatermark(entry, operation.watermark);
    case "compaction-accounting":
      return projectCompactionAccountingPatch(entry, operation.accounting);
    case "pending-final-clear": {
      const deliveries = entry.pendingFinalDelivery?.deliveries;
      return entry.sessionId === operation.sessionId &&
        entry.pendingFinalDelivery?.intentId === operation.intentId &&
        deliveries?.length &&
        deliveries.every(({ state }) => state === "delivered" || state === "suppressed")
        ? { pendingFinalDelivery: undefined }
        : null;
    }
  }
  return operation satisfies never;
}

export function mergeSessionEntryPatch(params: {
  existing: SessionEntry | undefined;
  writeBase: SessionEntry;
  patch: Partial<SessionEntry> | null;
  sessionKey: string;
  replaceEntry?: boolean;
  preserveActivity?: boolean;
  writeIntent?: SessionEntryPatchWriteIntent;
}): SessionEntry | undefined {
  const { existing, writeBase, sessionKey, patch, writeIntent } = params;
  if (!patch) {
    return undefined;
  }
  if (
    writeIntent &&
    (params.replaceEntry || Object.hasOwn(patch, "pinnedAt") || Object.hasOwn(patch, "archivedAt"))
  ) {
    writeIntent.invalidateArchiveUndo = true;
  }
  if (params.replaceEntry) {
    // SAFETY: The existing replaceEntry updater contract supplies a complete entry.
    return structuredClone(patch as SessionEntry);
  }
  const creationPatch = !existing ? { ...writeBase, ...patch } : patch;
  const merged = params.preserveActivity
    ? mergeSessionEntryPreserveActivity(existing, creationPatch)
    : mergeSessionEntry(existing, creationPatch);
  return preserveSqliteSameKeySessionRolloverLineage({
    next: merged,
    previous: writeBase,
    sessionKey,
  });
}
