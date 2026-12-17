import type {
  WorkboardAttachment,
  WorkboardBoardMetadata,
  WorkboardCard,
  WorkboardDiagnostic,
  WorkboardExecution,
  WorkboardExecutionStatus,
  WorkboardLaunchState,
  WorkboardMetadata,
  WorkboardStaleState,
  WorkboardStatus,
  WorkboardWorkspace,
} from "@openclaw/workboard-contract";
import { isFutureDateTimestampMs } from "openclaw/plugin-sdk/number-runtime";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { asNonArrayRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { WORKBOARD_OPERATOR_MOVER } from "./move-wake.js";
import { isCurrentAttemptIdentity } from "./session-link.js";
import { createWorkboardSqliteStores } from "./sqlite-store.js";
import {
  buildWorkerContext,
  cardBoardId,
  cardParentIds,
  cardRunId,
  cardSessionKey,
  computeCardDiagnostics,
  isDependencyPromotableStatus,
  latestRunningAttempt,
  mergeDiagnostics,
  retryBudgetExhausted,
  shouldSkipPersistedLifecycleStatusUpdate,
  shouldSyncWorkboardLifecycleStatus,
} from "./store-card-helpers.js";
import {
  isWorkboardClaimReclaimable,
  secondsToDurationMs,
  workboardCardIsExternallyDispatched,
} from "./store-constants.js";
import type {
  WorkboardBulkInput,
  WorkboardDiagnosticsResult,
  WorkboardDispatchOptions,
  WorkboardDispatchResult,
  WorkboardMutationScope,
  WorkboardOwnedCardPatch,
} from "./store-inputs.js";
import { capText, normalizeBoardId, normalizeTimestamp } from "./store-normalizers.js";
import { WorkboardNotificationStore } from "./store-notifications.js";
import { readCards } from "./store-read.js";
import { finishRun } from "./store-status-write.js";
import type { WorkboardWorkspaceAccess } from "./workspace-access.js";

export type { WorkboardDispatchResult } from "./store-inputs.js";
export { WorkboardCardConflictError } from "./store-core.js";

const log = createSubsystemLogger("workboard");

type WorkboardExecutionAssociationInput = {
  expectedSessionKey?: string;
  expectedRunId?: string;
  sessionKey: string;
  runId?: string;
  execution: WorkboardExecution;
};
type WorkboardExecutionAssociationPatchInput = WorkboardExecutionAssociationInput & {
  launch?: WorkboardLaunchState;
};

type WorkboardLifecycleAssociation = Omit<WorkboardExecutionAssociationInput, "execution"> & {
  acceptedAt?: number;
};
type WorkboardExecutionAssociationPatch = WorkboardOwnedCardPatch & {
  metadata?: WorkboardMetadata;
};
type WorkboardPreparedLaunch = Extract<WorkboardLaunchState, { phase: "prepared" }>;

function preparedLaunchMatchesCard(
  card: WorkboardCard,
  expected: WorkboardPreparedLaunch,
): boolean {
  const launch = card.metadata?.automation?.launch;
  return (
    launch?.phase === "prepared" &&
    launch.requestedSessionKey === expected.requestedSessionKey &&
    launch.provisionalRunId === expected.provisionalRunId &&
    launch.preparedAt === expected.preparedAt &&
    card.sessionKey === expected.requestedSessionKey &&
    card.runId === expected.provisionalRunId &&
    card.execution?.sessionKey === expected.requestedSessionKey &&
    card.execution?.runId === expected.provisionalRunId
  );
}

function acceptedLaunchForAssociation(
  card: WorkboardCard,
  association: WorkboardLifecycleAssociation,
): WorkboardLaunchState | undefined {
  const launch = card.metadata?.automation?.launch;
  if (launch?.phase === "prepared") {
    if (
      !preparedLaunchMatchesCard(card, launch) ||
      association.acceptedAt === undefined ||
      association.acceptedAt < launch.preparedAt
    ) {
      return undefined;
    }
    return {
      ...launch,
      phase: "accepted",
      acceptedAt: association.acceptedAt,
      acceptedSessionKey: association.sessionKey,
      ...(association.runId ? { acceptedRunId: association.runId } : {}),
    };
  }
  if (
    launch?.phase !== "accepted" ||
    (launch.acceptedSessionKey === association.sessionKey &&
      (!association.runId || launch.acceptedRunId === association.runId))
  ) {
    return undefined;
  }
  return {
    ...launch,
    acceptedSessionKey: association.sessionKey,
    ...(association.runId ? { acceptedRunId: association.runId } : {}),
  };
}

function executionAssociationPatch(
  card: WorkboardCard,
  input: WorkboardExecutionAssociationPatchInput,
): WorkboardExecutionAssociationPatch | undefined {
  if (
    cardSessionKey(card) !== input.expectedSessionKey ||
    cardRunId(card) !== input.expectedRunId
  ) {
    return undefined;
  }
  const attempts = [...(card.metadata?.attempts ?? [])];
  const attemptIndex = attempts.findLastIndex(
    (attempt) =>
      attempt.status === "running" &&
      ((input.expectedRunId && attempt.runId === input.expectedRunId) ||
        (!input.expectedRunId &&
          input.expectedSessionKey &&
          attempt.sessionKey === input.expectedSessionKey)),
  );
  if (attemptIndex >= 0) {
    const attempt = attempts[attemptIndex];
    if (attempt) {
      attempts[attemptIndex] = {
        ...attempt,
        sessionKey: input.sessionKey,
        ...(input.runId ? { runId: input.runId } : {}),
      };
    }
  }
  return {
    sessionKey: input.sessionKey,
    ...(input.runId ? { runId: input.runId } : {}),
    execution: input.execution,
    ownedLaunch: input.launch,
    ...(attemptIndex >= 0 ? { metadata: { ...card.metadata, attempts } } : {}),
  };
}

// Capability layers share persistence handles and the runtime's mutation ordering.
export const WORKBOARD_RESTART_TOMBSTONE_REASON =
  "Session ended during a gateway restart and no replacement session was started.";

export class WorkboardStore extends WorkboardNotificationStore {
  async prepareExecutionLaunch(
    id: string,
    input: {
      requestedSessionKey: string;
      now: number;
      scope: WorkboardMutationScope;
      workspace?: WorkboardWorkspace;
      workspaceAccess?: WorkboardWorkspaceAccess;
      assertOwnerCurrent?: () => void;
    },
  ): Promise<{
    card: WorkboardCard;
    launch: WorkboardPreparedLaunch;
    workspaceMutation?: { before: WorkboardCard; after: WorkboardCard };
  }> {
    return await this.enqueueMutation(async () => {
      let workspaceBefore: WorkboardCard | undefined;
      const result = await this.updateLatestCard(id, (card) => {
        const existing = card.metadata?.automation?.launch;
        const claim = card.metadata?.claim;
        // A reclaimed/replaced claim cannot authorize the suspended dispatcher's
        // next launch, even when the new owner has the same ownerId.
        if (workboardCardIsExternallyDispatched(card)) {
          throw new Error("external dispatch mode cannot prepare a native launch.");
        }
        if (!claim || claim.token !== input.scope.token) {
          throw new Error("card claim changed before native launch.");
        }
        // One identity per attempt: a repeated prepare under the same claim reuses the
        // persisted launch, so its run idempotency key stays the one already sent.
        if (
          existing?.phase === "prepared" &&
          claim &&
          existing.preparedAt >= claim.claimedAt &&
          existing.requestedSessionKey === input.requestedSessionKey &&
          preparedLaunchMatchesCard(card, existing)
        ) {
          return undefined;
        }
        const provisionalRunId = `workboard:${card.id}:${card.updatedAt}`;
        // A start that reaches launch ends the run of failed preflight passes.
        const startFailures = card.metadata?.automation?.dispatchStartFailures;
        workspaceBefore = input.workspace ? card : undefined;
        const launch: WorkboardPreparedLaunch = {
          phase: "prepared",
          requestedSessionKey: input.requestedSessionKey,
          provisionalRunId,
          preparedAt: card.updatedAt,
        };
        return {
          ...(input.workspace
            ? { workspace: input.workspace, workspaceAccess: input.workspaceAccess }
            : {}),
          ...(startFailures
            ? {
                metadata: {
                  ...card.metadata,
                  automation: { ...card.metadata?.automation, dispatchStartFailures: undefined },
                },
              }
            : {}),
          sessionKey: input.requestedSessionKey,
          runId: provisionalRunId,
          execution: {
            id: card.execution?.id ?? `${card.id}:agent-session`,
            kind: "agent-session",
            mode: "autonomous",
            status: "running",
            sessionKey: input.requestedSessionKey,
            runId: provisionalRunId,
            startedAt: input.now,
            updatedAt: input.now,
          },
          ownedLaunch: launch,
        };
      });
      const launch = result.card.metadata?.automation?.launch;
      if (launch?.phase !== "prepared") {
        throw new Error("prepared Workboard launch was not persisted");
      }
      return {
        card: result.card,
        launch,
        ...(workspaceBefore
          ? { workspaceMutation: { before: workspaceBefore, after: result.card } }
          : {}),
      };
    }, input.assertOwnerCurrent);
  }

  async acceptExecutionLaunch(
    id: string,
    input: WorkboardExecutionAssociationInput & {
      expectedLaunch: WorkboardPreparedLaunch;
      acceptedAt: number;
    },
  ): Promise<WorkboardCard | undefined> {
    return await this.enqueueMutation(async () => {
      const result = await this.updateLatestCard(id, (card) => {
        if (
          !preparedLaunchMatchesCard(card, input.expectedLaunch) ||
          input.acceptedAt < input.expectedLaunch.preparedAt
        ) {
          return undefined;
        }
        const launch: WorkboardLaunchState = {
          ...input.expectedLaunch,
          phase: "accepted",
          acceptedAt: input.acceptedAt,
          acceptedSessionKey: input.sessionKey,
          ...(input.runId ? { acceptedRunId: input.runId } : {}),
        };
        return executionAssociationPatch(card, { ...input, launch });
      });
      return result.updated ? result.card : undefined;
    });
  }

  async failPreparedLaunch(
    id: string,
    input: { expectedLaunch: WorkboardPreparedLaunch; reason: string; failedAt: number },
  ): Promise<boolean> {
    const failedAt = Math.max(input.failedAt, input.expectedLaunch.preparedAt);
    const reason = capText(input.reason, 2000) ?? "Dispatcher could not start worker.";
    const launchReason = capText(reason, 800) ?? "Prepared launch failed.";
    return await this.enqueueMutation(async () => {
      const result = await this.updateLatestCard(id, (card) => {
        if (!preparedLaunchMatchesCard(card, input.expectedLaunch)) {
          return undefined;
        }
        const blocked = this.buildBlockedCardPatch(card, reason, failedAt, {
          clearExecutionAssociation: true,
        });
        return {
          ...blocked,
          ownedLaunch: {
            ...input.expectedLaunch,
            phase: "failed",
            failedAt,
            reason: launchReason,
          },
        };
      });
      return result.updated;
    });
  }

  async syncLifecycle(
    id: string,
    input: {
      targetStatus: WorkboardStatus | undefined;
      executionStatus: WorkboardExecutionStatus | undefined;
      sourceUpdatedAt: number | undefined;
      stale: WorkboardStaleState | undefined;
      now: number;
      association?: WorkboardLifecycleAssociation;
    },
  ): Promise<boolean> {
    return await this.enqueueMutation(async () => {
      const result = await this.updateLatestCard(id, (card) => {
        if (card.metadata?.archivedAt) {
          return undefined;
        }
        const patch: WorkboardOwnedCardPatch = {};
        let metadata: Record<string, unknown> | undefined;
        const launch = card.metadata?.automation?.launch;
        const association = input.association;
        // Run IDs fence late hooks even while a retry is prepared. Runless recovery
        // observations belong to the accepted launch only while its session is linked.
        const retiredAttempt =
          launch &&
          association &&
          card.metadata?.attempts?.findLast(
            (attempt) =>
              attempt.status === "blocked" &&
              (association.runId
                ? attempt.runId === association.runId
                : launch.phase === "accepted" &&
                  launch.acceptedSessionKey === association.sessionKey &&
                  attempt.runId === launch.acceptedRunId),
          );
        if (retiredAttempt) {
          log.info("Ignored lifecycle observation for a retired Workboard attempt", {
            cardId: card.id,
            attemptId: retiredAttempt.id,
            runId: retiredAttempt.runId,
          });
          return undefined;
        }
        const associationIsCurrent =
          !input.association ||
          ((input.sourceUpdatedAt === undefined ||
            !shouldSkipPersistedLifecycleStatusUpdate(card, input.sourceUpdatedAt)) &&
            (launch?.phase !== "prepared" ||
              (input.association.acceptedAt !== undefined &&
                input.association.acceptedAt >= launch.preparedAt)) &&
            cardSessionKey(card) === input.association.expectedSessionKey &&
            cardRunId(card) === input.association.expectedRunId &&
            // Timestamps alone cannot fence a late update from a superseded attempt,
            // and a finished card never returns to running from a session report.
            isCurrentAttemptIdentity(card, input.association) &&
            !(
              input.executionStatus === "running" &&
              (card.status === "review" || card.status === "done")
            ));
        if (!associationIsCurrent) {
          return undefined;
        }
        if (
          input.sourceUpdatedAt !== undefined &&
          shouldSyncWorkboardLifecycleStatus(card, input.targetStatus)
        ) {
          patch.status = input.targetStatus;
          metadata = {
            lifecycleStatusSourceUpdatedAt: input.sourceUpdatedAt,
            // A failed worker can no longer heartbeat or release its claim. Release it with
            // the run, or the card and its owner's slot stay held until the claim expires.
            ...(input.targetStatus === "blocked" ? { claim: null } : {}),
          };
        }
        const acceptedLaunch = input.association
          ? acceptedLaunchForAssociation(card, input.association)
          : undefined;
        const associationNeedsUpdate =
          input.association &&
          (card.sessionKey !== input.association.sessionKey ||
            (input.association.runId !== undefined && card.runId !== input.association.runId) ||
            !card.execution ||
            card.execution.sessionKey !== input.association.sessionKey ||
            (input.association.runId !== undefined &&
              card.execution.runId !== input.association.runId) ||
            (input.executionStatus !== undefined &&
              card.execution.status !== input.executionStatus) ||
            Boolean(acceptedLaunch));
        if (input.association && associationNeedsUpdate) {
          const existing = card.execution;
          const runId = input.association.runId ?? existing?.runId;
          const execution: WorkboardExecution = {
            id: existing?.id ?? `${card.id}:agent-session`,
            kind: "agent-session",
            mode: existing?.mode ?? "autonomous",
            status: input.executionStatus ?? existing?.status ?? "running",
            ...(existing?.engine ? { engine: existing.engine } : {}),
            ...(existing?.model ? { model: existing.model } : {}),
            sessionKey: input.association.sessionKey,
            ...(runId ? { runId } : {}),
            startedAt: existing?.startedAt ?? card.startedAt ?? card.updatedAt,
            updatedAt: input.now,
          };
          const associationPatch = executionAssociationPatch(card, {
            ...input.association,
            execution,
            ...(acceptedLaunch ? { launch: acceptedLaunch } : {}),
          });
          if (associationPatch) {
            Object.assign(patch, associationPatch);
            metadata = { ...associationPatch.metadata, ...metadata };
          }
        } else if (
          !input.association &&
          card.execution &&
          input.executionStatus &&
          card.execution.status !== input.executionStatus
        ) {
          patch.execution = {
            ...card.execution,
            status: input.executionStatus,
            updatedAt: input.now,
          };
        }
        if (input.stale) {
          const existing = card.metadata?.stale;
          if (
            !existing ||
            existing.lastSessionUpdatedAt !== input.stale.lastSessionUpdatedAt ||
            existing.reason !== input.stale.reason
          ) {
            metadata = {
              ...metadata,
              stale: {
                ...input.stale,
                detectedAt: existing?.detectedAt ?? input.stale.detectedAt,
              },
            };
          }
        } else if (card.metadata?.stale) {
          metadata = { ...metadata, stale: null };
        }
        if (metadata) {
          patch.metadata = metadata;
        }
        return Object.keys(patch).length === 0 ? undefined : patch;
      });
      return result.updated;
    });
  }

  /**
   * The linked session was tombstoned by a Gateway restart and nothing replaced it.
   * Block the still-active card once, through the normal block path, with the reason
   * and session key; recovery stays an operator action. A blocked card is a no-op.
   */
  async blockRestartTombstonedSession(
    id: string,
    input: { expectedSessionKey: string | undefined; sessionKey: string; now: number },
  ): Promise<boolean> {
    return await this.enqueueMutation(async () => {
      const result = await this.updateLatestCard(id, (card) => {
        if (
          card.metadata?.archivedAt ||
          cardSessionKey(card) !== input.expectedSessionKey ||
          (card.status !== "running" && card.execution?.status !== "running")
        ) {
          return undefined;
        }
        const reason = `${WORKBOARD_RESTART_TOMBSTONE_REASON} Session: ${input.sessionKey}`;
        const patch = this.buildBlockedCardPatch(card, reason, input.now);
        return {
          ...patch,
          metadata: {
            ...patch.metadata,
            automation: {
              ...patch.metadata.automation,
              restartTombstone: { sessionKey: input.sessionKey, detectedAt: input.now },
            },
          },
        };
      });
      return result.updated;
    });
  }

  /**
   * A scheduled dispatch pass could not start this card before claiming it. Count the
   * consecutive failure on the card and, once the count reaches `maxStartFailures`,
   * block it through the normal block path so later passes stop retrying it. A card
   * that changed status, is archived, or is claimed meanwhile is left alone.
   */
  async recordDispatchStartFailure(
    id: string,
    input: {
      error: string;
      expectedStatus: WorkboardStatus;
      maxStartFailures: number;
      now: number;
      assertOwnerCurrent?: () => void;
    },
  ): Promise<{ count: number; blocked: boolean } | undefined> {
    return await this.enqueueMutation(async () => {
      let outcome: { count: number; blocked: boolean } | undefined;
      await this.updateLatestCard(id, (card) => {
        if (
          card.metadata?.archivedAt ||
          card.status !== input.expectedStatus ||
          isFutureDateTimestampMs(card.metadata?.claim?.expiresAt, { nowMs: input.now })
        ) {
          return undefined;
        }
        const previous = card.metadata?.automation?.dispatchStartFailures;
        const dispatchStartFailures = {
          count: (previous?.count ?? 0) + 1,
          lastError: input.error,
          firstFailedAt: previous?.firstFailedAt ?? input.now,
          lastFailedAt: input.now,
        };
        const blocked = dispatchStartFailures.count >= Math.max(1, input.maxStartFailures);
        outcome = { count: dispatchStartFailures.count, blocked };
        if (!blocked) {
          return {
            metadata: {
              ...card.metadata,
              automation: { ...card.metadata?.automation, dispatchStartFailures },
            },
          };
        }
        const reason = `Dispatcher stopped after ${dispatchStartFailures.count} failed start attempts; last error: ${input.error}`;
        const patch = this.buildBlockedCardPatch(card, reason, input.now);
        return {
          ...patch,
          metadata: {
            ...patch.metadata,
            automation: { ...patch.metadata.automation, dispatchStartFailures },
          },
        };
      });
      return outcome;
    }, input.assertOwnerCurrent);
  }

  async prepareStart(
    id: string,
    now = Date.now(),
    assertOwnerCurrent?: () => void,
  ): Promise<WorkboardCard> {
    return await this.enqueueMutation(
      async () => await this.promoteDependencyReady(await this.requireCard(id), now),
      assertOwnerCurrent,
    );
  }

  private async getAutoOrchestrationBoard(
    card: WorkboardCard,
  ): Promise<WorkboardBoardMetadata | undefined> {
    if (
      card.status !== "triage" ||
      card.metadata?.archivedAt ||
      card.metadata?.workerProtocol?.state === "idle"
    ) {
      return undefined;
    }
    const board = await this.boardStore.lookup(cardBoardId(card));
    return board?.board.orchestration?.autoDecompose === true ? board.board : undefined;
  }

  async dispatch(
    input: number | WorkboardDispatchOptions = Date.now(),
  ): Promise<WorkboardDispatchResult> {
    const now = typeof input === "number" ? input : normalizeTimestamp(input.now, Date.now());
    const boardId = typeof input === "number" ? undefined : normalizeBoardId(input.boardId);
    const assertOwnerCurrent = typeof input === "number" ? undefined : input.assertOwnerCurrent;
    return await this.enqueueMutation(async () => {
      if (boardId) {
        await this.assertCardsBoard(boardId);
      }
      const promoted: WorkboardCard[] = [];
      const reclaimed: WorkboardCard[] = [];
      const blocked: WorkboardCard[] = [];
      const orchestrated: WorkboardCard[] = [];
      const orchestratedByBoard = new Map<string, number>();
      for (const card of await this.list({ boardId })) {
        // Archived cards remain readable and restorable, but must never re-enter automation.
        if (card.metadata?.archivedAt) {
          continue;
        }
        // Keep the batch FIFO, but accepted work on one card cannot admit the next.
        await this.withMutationAuthority(async () => {
          let latest = await this.promoteDependencyReady(await this.requireCard(card.id), now);
          const wasPromoted = latest.status !== card.status;
          const claim = latest.metadata?.claim;
          const latestAttempt = latestRunningAttempt(latest);
          const maxRuntimeSeconds = latest.metadata?.automation?.maxRuntimeSeconds;
          const runtimeStartedAt = latestAttempt?.startedAt ?? claim?.claimedAt ?? latest.startedAt;
          const timedOut =
            Boolean(maxRuntimeSeconds && runtimeStartedAt) &&
            now - runtimeStartedAt! > secondsToDurationMs(maxRuntimeSeconds!);
          const claimExpired = isWorkboardClaimReclaimable(claim, now);
          const retriesExhausted = retryBudgetExhausted(latest);
          if (latest.status === "running" && (timedOut || claimExpired)) {
            const reason = timedOut
              ? "Run exceeded the card max runtime."
              : "Claim expired without a recent heartbeat.";
            const finished = finishRun(latest, "blocked", now, reason);
            latest = await this.updateCard(latest, {
              ...finished,
              metadata: {
                ...finished.metadata,
                notifications: this.appendNotification(latest.metadata, now, {
                  kind: "failed",
                  message: reason,
                }),
              },
            });
            blocked.push(latest);
          } else if (claimExpired) {
            latest = await this.updateCard(latest, {
              metadata: { ...latest.metadata, claim: undefined },
            });
            reclaimed.push(latest);
          }
          if (
            !latest.metadata?.claim &&
            retriesExhausted &&
            isDependencyPromotableStatus(latest.status)
          ) {
            latest = await this.updateCard(latest, {
              status: "blocked",
              metadata: {
                ...latest.metadata,
                notifications: this.appendNotification(latest.metadata, now, {
                  kind: "failed",
                  message: "Card exhausted its retry budget.",
                }),
              },
            });
            blocked.push(latest);
          }
          const orchestrationBoard = await this.getAutoOrchestrationBoard(latest);
          if (orchestrationBoard) {
            const latestBoardId = cardBoardId(latest);
            const cap = orchestrationBoard.orchestration?.autoDecomposePerDispatch ?? 3;
            const boardCount = orchestratedByBoard.get(latestBoardId) ?? 0;
            if (boardCount < cap) {
              latest = await this.recordOrchestrationCandidate(latest, now);
              orchestrated.push(latest);
              orchestratedByBoard.set(latestBoardId, boardCount + 1);
            }
          }
          if (wasPromoted && latest.status !== "blocked") {
            promoted.push(latest);
          }
        }, assertOwnerCurrent);
      }
      return {
        promoted,
        reclaimed,
        blocked,
        orchestrated,
        count: promoted.length + reclaimed.length + blocked.length + orchestrated.length,
      };
    });
  }

  async bulkUpdate(input: WorkboardBulkInput): Promise<{ cards: WorkboardCard[] }> {
    const ids = Array.isArray(input.ids)
      ? input.ids.filter((id): id is string => typeof id === "string" && id.trim() !== "")
      : [];
    if (ids.length === 0) {
      throw new Error("ids are required.");
    }
    const patch = asNonArrayRecord(input.patch);
    if (patch.replaces !== undefined) {
      // After the first card the new name is known, so replaces would fail midway.
      throw new Error("Bulk updates cannot replace classifications; update one card first.");
    }
    const cards: WorkboardCard[] = [];
    for (const id of ids) {
      const updated =
        input.archived === undefined
          ? await this.update(id, patch, { mover: WORKBOARD_OPERATOR_MOVER })
          : await this.archive(id, input.archived);
      cards.push(updated);
    }
    return { cards };
  }

  async archive(
    id: string,
    archived: unknown,
    options: { expectedUpdatedAt?: number } = {},
  ): Promise<WorkboardCard> {
    const shouldArchive = archived !== false;
    return await this.updateMetadata(
      id,
      (existing) => ({
        ...existing.metadata,
        archivedAt: shouldArchive ? Date.now() : 0,
      }),
      options,
    );
  }

  async exportCards(): Promise<{
    cards: WorkboardCard[];
    attachments: WorkboardAttachment[];
    exportedAt: number;
  }> {
    const cards = await this.list();
    const attachments = cards.flatMap((card) => card.metadata?.attachments ?? []);
    return { cards, attachments, exportedAt: Date.now() };
  }

  async diagnostics(now = Date.now()): Promise<WorkboardDiagnosticsResult> {
    const cards = await this.list();
    const rows = cards.flatMap((card) => {
      const diagnostics = computeCardDiagnostics(card, now);
      return diagnostics.length ? [{ card, diagnostics }] : [];
    });
    return {
      diagnostics: rows,
      count: rows.reduce((total, row) => total + row.diagnostics.length, 0),
    };
  }

  async refreshDiagnostics(now = Date.now()): Promise<WorkboardDiagnosticsResult> {
    return await this.enqueueMutation(async () => {
      const cards = await this.list();
      const rows: WorkboardDiagnosticsResult["diagnostics"] = [];
      for (const card of cards) {
        let diagnostics: WorkboardDiagnostic[] = [];
        const result = await this.updateLatestCard(card.id, (current) => {
          if (current.metadata?.archivedAt) {
            return undefined;
          }
          diagnostics = mergeDiagnostics(
            current.metadata?.diagnostics,
            computeCardDiagnostics(current, now),
          );
          if (diagnostics.length === 0 && !current.metadata?.diagnostics?.length) {
            return undefined;
          }
          return { metadata: { ...current.metadata, diagnostics } };
        });
        if (diagnostics.length > 0) {
          rows.push({ card: result.card, diagnostics });
        }
      }
      return {
        diagnostics: rows,
        count: rows.reduce((total, row) => total + row.diagnostics.length, 0),
      };
    });
  }

  async buildWorkerContext(id: string): Promise<string> {
    return (await this.readWithWorkerContext(id)).workerContext;
  }

  async readWithWorkerContext(
    id: string,
    options?: { allowPrefix?: boolean },
  ): Promise<{ card: WorkboardCard; workerContext: string }> {
    const card = options?.allowPrefix
      ? await this.requireCardByIdOrPrefix(id)
      : await this.requireCard(id);
    const parentIds = cardParentIds(card);
    const relatedCards =
      parentIds.length > 0 || card.agentId
        ? await readCards(this.store, {
            kind: "worker-context",
            cardId: card.id,
            boardId: cardBoardId(card),
            agentId: card.agentId,
            parentIds,
          })
        : [];
    return { card, workerContext: buildWorkerContext(card, relatedCards) };
  }

  static openSqlite(
    workerModuleUrl: URL,
    options?: { lazy?: boolean; classificationLimit?: () => number },
  ) {
    const stores = createWorkboardSqliteStores({
      lazy: options?.lazy,
      workerModuleUrl,
    });
    return new WorkboardStore(stores.cards, {
      ...stores,
      ...(options?.classificationLimit ? { classificationLimit: options.classificationLimit } : {}),
    });
  }
}
