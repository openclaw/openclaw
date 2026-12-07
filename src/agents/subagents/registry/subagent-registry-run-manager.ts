import {
  getAgentEventLifecycleGeneration,
  isAgentEventLifecycleGenerationCurrent,
} from "../../../infra/agent-events.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../../infra/sqlite-worker-contract.js";
import { createSubsystemLogger } from "../../../logging/subsystem.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.types.js";
import { subagentTerminalTransition } from "../completion/subagent-terminal-transition.js";
import { clearPublishedSwarmCollectorOutput } from "../swarm/swarm-collector.js";
import { holdQueuedSwarmRun } from "../swarm/swarm-scheduler.js";
import { resolveSubagentChildAuthority } from "./subagent-child-owner-match.js";
import { matchesSubagentKillIntent } from "./subagent-control-kill-intent.js";
import {
  persistSubagentAbortedLastRun,
  prepareSubagentKillSession,
  type SubagentKillSession,
} from "./subagent-control-session.js";
import { SUBAGENT_ENDED_REASON_KILLED } from "./subagent-lifecycle-events.js";
import { retireSubagentGatewayBinding } from "./subagent-registry-execution-cleanup.js";
import {
  persistSubagentSessionTiming,
  safeRemoveAttachmentsDir,
  shouldRemoveSubagentAttachments,
} from "./subagent-registry-helpers.js";
import {
  assertSubagentRegistryWriteOutcomeKnown,
  assertSubagentRegistryWriteSourceCurrent,
  mutateSubagentRuns,
} from "./subagent-registry-persistence.js";
import { annotateSubagentRunRollbackCustody } from "./subagent-registry-rollback-custody.js";
import { SubagentLaunchManager } from "./subagent-registry-run-launch.js";
import type { SubagentRegistrationIdentity } from "./subagent-registry-run-launch.js";
import type { SubagentManagerOptions } from "./subagent-registry-run-wait.js";
import {
  armSubagentLaunchDispatchWrite,
  confirmSubagentSpawnAcceptanceWrite,
  matchesRegistrationIdentity,
} from "./subagent-registry-spawn-acceptance-writes.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";
import { isSameSubagentRunOwner } from "./subagent-run-generation.js";
import { shouldSuppressSubagentSessionEffects } from "./subagent-session-effects-policy.js";

const log = createSubsystemLogger("agents/subagent-registry");

class SubagentRunManager extends SubagentLaunchManager {
  readonly recordAcceptedSubagentSpawnRollback = async (params: {
    runId: string;
    childSessionKey: string;
    gatewayRunId: string;
    reason: string;
    expectedSessionId?: string;
    expectedLifecycleRevision?: string;
    expectedRegistration?: SubagentRegistrationIdentity;
  }): Promise<
    | { status: "persisted" }
    | { status: "pending-persistence"; error: unknown }
    | { status: "rejected" }
  > => {
    const runId = params.runId.trim();
    const gatewayRunId = params.gatewayRunId.trim();
    const reason = params.reason.trim() || "Accepted subagent rollback pending.";
    try {
      // Custody is written through the registry writer, so it is planned in FIFO order
      // with any staged owner write on the row instead of superseding it.
      const recorded = await mutateSubagentRuns(
        [runId],
        (rows) => {
          const entry = rows.get(runId);
          if (
            !entry ||
            entry.childSessionKey !== params.childSessionKey ||
            !gatewayRunId ||
            !matchesRegistrationIdentity(entry, params.expectedRegistration)
          ) {
            return { value: false };
          }
          const existing = entry.acceptedSpawnRollback;
          if (existing && existing.gatewayRunId !== gatewayRunId) {
            return { value: false };
          }
          const rollback = existing ?? {
            gatewayRunId,
            requestedAt: Date.now(),
            reason,
            expectedSessionId: params.expectedSessionId?.trim() || undefined,
            expectedLifecycleRevision: params.expectedLifecycleRevision?.trim() || undefined,
            // Durable, so a release after restart still restores the row's own delivery.
            ...(entry.suppressCompletionDelivery === true
              ? {}
              : { suppressedCompletionDelivery: true as const }),
          };
          const next = { ...entry };
          annotateSubagentRunRollbackCustody(next, rollback);
          // Custody supersedes the acceptance intent in one write: armed -> custody.
          delete next.spawnAcceptance;
          delete next.launchDispatch;
          return { value: true, postimages: new Map([[runId, next]]) };
        },
        { runs: this.options.runs },
      );
      return recorded ? { status: "persisted" } : { status: "rejected" };
    } catch (error) {
      this.options.startSweeper();
      this.options.scheduleSweep({ delayMs: 1_000 });
      return { status: "pending-persistence", error };
    }
  };

  readonly confirmSubagentSpawnAcceptance = (params: {
    runId: string;
    childSessionKey: string;
    expectedRegistration?: SubagentRegistrationIdentity;
  }) => confirmSubagentSpawnAcceptanceWrite(this.options.runs, params);

  readonly armSubagentLaunchDispatch = (params: {
    runId: string;
    childSessionKey: string;
    idempotencyKey: string;
  }) => armSubagentLaunchDispatchWrite(this.options.runs, params);

  /**
   * Releases accepted-spawn rollback custody once the launch owner has confirmed
   * the accepted child stopped. Only the exact marker for that gateway run is
   * cleared; if the release cannot persist, the marker stays for the sweeper.
   */
  readonly releaseAcceptedSubagentSpawnRollback = async (params: {
    runId: string;
    childSessionKey: string;
    gatewayRunId: string;
  }): Promise<boolean> => {
    const runId = params.runId.trim();
    const gatewayRunId = params.gatewayRunId.trim();
    try {
      return await mutateSubagentRuns(
        [runId],
        (rows) => {
          const entry = rows.get(runId);
          const rollback = entry?.acceptedSpawnRollback;
          if (
            !entry ||
            !rollback ||
            entry.childSessionKey !== params.childSessionKey ||
            rollback.gatewayRunId !== gatewayRunId
          ) {
            return { value: false };
          }
          const restoreDelivery =
            rollback.suppressedCompletionDelivery === true &&
            entry.suppressCompletionDelivery === true;
          const next = { ...entry };
          delete next.acceptedSpawnRollback;
          if (restoreDelivery) {
            delete next.suppressCompletionDelivery;
          }
          return { value: true, postimages: new Map([[runId, next]]) };
        },
        { runs: this.options.runs },
      );
    } catch (error) {
      log.warn("failed to persist accepted spawn rollback release", { runId, error });
      return false;
    }
  };

  readonly rollbackSubagentRunRegistration = async (params: {
    runId: string;
    childSessionKey: string;
    expectedRegistration?: SubagentRegistrationIdentity;
  }): Promise<boolean> => {
    const runId = params.runId.trim();
    const entry = await mutateSubagentRuns(
      [runId],
      (rows) => {
        const current = rows.get(runId);
        return current &&
          current.childSessionKey === params.childSessionKey &&
          matchesRegistrationIdentity(current, params.expectedRegistration)
          ? { value: current, postimages: new Map([[runId, null]]) }
          : { value: undefined };
      },
      { runs: this.options.runs },
    );
    if (!entry) {
      return false;
    }
    this.options.clearPendingLifecycleError(runId);
    retireSubagentGatewayBinding(entry);
    if (this.options.runs.size === 0) {
      this.options.stopSweeper();
    }
    return true;
  };

  readonly releaseSubagentRun = async (runId: string): Promise<void> => {
    const selected = this.options.runs.get(runId);
    if (!selected || resolveSubagentChildAuthority(selected).status === "mismatch") {
      return;
    }
    const entry = await mutateSubagentRuns(
      [runId],
      (rows) => {
        const current = rows.get(runId);
        return current &&
          resolveSubagentChildAuthority(current).status !== "mismatch" &&
          isSameSubagentRunOwner(current, selected)
          ? { value: current, postimages: new Map([[runId, null]]) }
          : { value: undefined };
      },
      { runs: this.options.runs },
    );
    if (!entry) {
      return;
    }
    this.options.clearPendingLifecycleError(runId);
    retireSubagentGatewayBinding(entry);
    if (shouldRemoveSubagentAttachments(entry)) {
      void safeRemoveAttachmentsDir(entry);
    }
    const releasedSessionStillUnowned = () =>
      resolveSubagentChildAuthority(entry).status === "verified" &&
      !Array.from(
        this.options.getRunsForChildSession(entry.childSessionKey, entry.childAgentId),
      ).some((candidate) => !isSameSubagentRunOwner(candidate, entry));
    void this.options.notifyContextEngineSubagentEnded(
      {
        childSessionKey: entry.childSessionKey,
        reason: "released",
        agentDir: entry.agentDir,
        workspaceDir: entry.workspaceDir,
      },
      { isCurrent: releasedSessionStillUnowned },
    );
    if (this.options.runs.size === 0) {
      this.options.stopSweeper();
    }
  };

  readonly claimSubagentRunKill = async (claimParams: {
    runId: string;
    expected: SubagentRunRecord;
    sessionId?: string;
    sessionLifecycleRevision?: string;
    suppressTaskDelivery?: boolean;
    assertCurrent?: () => void;
    context?: OpenClawStateWorkerContext;
  }): Promise<SubagentRunRecord["killIntent"]> => {
    const runId = claimParams.runId.trim();
    const claim = {
      requestedAt: Date.now(),
      reason: "killed",
      lifecycleGeneration: getAgentEventLifecycleGeneration(),
      sessionId: claimParams.sessionId?.trim() || undefined,
      sessionLifecycleRevision: claimParams.sessionLifecycleRevision?.trim() || undefined,
      suppressTaskDelivery: claimParams.suppressTaskDelivery === true ? true : undefined,
    };
    const context = claimParams.context ?? captureOpenClawStateWorkerContext();
    const assertClaimCurrent = () => {
      claimParams.assertCurrent?.();
      if (!isAgentEventLifecycleGenerationCurrent(claim.lifecycleGeneration)) {
        throw new Error("Subagent kill lifecycle changed");
      }
    };
    return mutateSubagentRuns(
      [runId],
      (rows) => {
        const entry = rows.get(runId);
        if (
          !runId ||
          !entry ||
          resolveSubagentChildAuthority(entry).status === "mismatch" ||
          !isSameSubagentRunOwner(entry, claimParams.expected) ||
          entry.killReconciliation ||
          entry.killIntent ||
          (typeof entry.execution.endedAt === "number" && !isSubagentPausedByYield(entry))
        ) {
          return { value: undefined };
        }
        return { value: claim, postimages: new Map([[runId, { ...entry, killIntent: claim }]]) };
      },
      {
        runs: this.options.runs,
        context,
        pendingKillClaim: claimParams.expected,
        assertCurrent: assertClaimCurrent,
      },
    );
  };

  readonly releaseSubagentRunKillClaim = async (releaseParams: {
    runId: string;
    expected: SubagentRunRecord;
    claim: NonNullable<SubagentRunRecord["killIntent"]>;
    assertCurrent?: () => void;
    context?: OpenClawStateWorkerContext;
  }): Promise<boolean> => {
    const runId = releaseParams.runId.trim();
    return mutateSubagentRuns(
      [runId],
      (rows) => {
        const entry = rows.get(runId);
        const claim = entry?.killIntent;
        if (
          !runId ||
          !entry ||
          resolveSubagentChildAuthority(entry).status === "mismatch" ||
          !isSameSubagentRunOwner(entry, releaseParams.expected) ||
          !claim ||
          !matchesSubagentKillIntent(claim, releaseParams.claim)
        ) {
          return { value: false };
        }
        return { value: true, postimages: new Map([[runId, { ...entry, killIntent: undefined }]]) };
      },
      {
        runs: this.options.runs,
        context: releaseParams.context,
        assertCurrent: releaseParams.assertCurrent,
      },
    );
  };

  readonly markSubagentRunTerminated = async (markParams: {
    runId?: string;
    childSessionKey?: string;
    childAgentId?: string;
    reason?: string;
    suppressTaskDelivery?: boolean;
    /** A withdrawn queued input never owned the session's active execution metadata. */
    suppressSessionEffects?: boolean;
    session?: SubagentKillSession;
    /** An acknowledged kill targets its recorded row even after the session rotates. */
    killClaim?: NonNullable<SubagentRunRecord["killIntent"]>;
    withdrawQueuedReservation?: () => void;
    assertCurrent?: () => void;
    assertPublicationCurrent?: () => void;
    /** Retain the committed count while cleanup continues under current authority. */
    onPublished?: (count: number) => void;
    context?: OpenClawStateWorkerContext;
  }): Promise<number> => {
    const runIds = new Set<string>();
    if (typeof markParams.runId === "string" && markParams.runId.trim()) {
      runIds.add(markParams.runId.trim());
    }
    const childSessionKey = markParams.childSessionKey?.trim();
    if (childSessionKey) {
      for (const entry of this.options.getRunsForChildSession(
        childSessionKey,
        markParams.childAgentId ?? markParams.session?.agentId,
      )) {
        runIds.add(entry.runId);
      }
    }
    if (runIds.size === 0) {
      return 0;
    }

    const context = markParams.context ?? captureOpenClawStateWorkerContext();
    const lifecycleGeneration = getAgentEventLifecycleGeneration();
    const selected = new Map(
      [...runIds].flatMap((id) => {
        const entry = this.options.runs.get(id);
        return entry && resolveSubagentChildAuthority(entry).status !== "mismatch"
          ? [[id, entry] as const]
          : [];
      }),
    );
    let published = false;
    const assertSelectedCurrent = (requireSession = true) => {
      assertSubagentRegistryWriteSourceCurrent(context);
      assertSubagentRegistryWriteOutcomeKnown([...runIds], context.admission);
      if (requireSession && !markParams.killClaim) {
        markParams.session?.assertCurrent();
      }
      if (
        !isAgentEventLifecycleGenerationCurrent(lifecycleGeneration) ||
        [...selected].some(
          ([id, entry]) => !isSameSubagentRunOwner(this.options.runs.get(id), entry),
        )
      ) {
        throw new Error("Subagent termination lost its selected registry owner");
      }
    };
    const assertCurrent = (publication = false) => {
      assertSelectedCurrent();
      (publication || published
        ? (markParams.assertPublicationCurrent ?? markParams.assertCurrent)
        : markParams.assertCurrent)?.();
    };
    assertCurrent();
    const terminalReleases: Array<() => void> = [];
    const releaseTerminalState = () => {
      for (const release of terminalReleases.splice(0).toReversed()) {
        release();
      }
    };
    const sessions = new Map<string, SubagentKillSession>();
    const acquiredSessions: SubagentKillSession[] = [];
    const holds = new Map<string, NonNullable<ReturnType<typeof holdQueuedSwarmRun>>>();
    for (const entry of selected.values()) {
      if (
        entry.collect &&
        entry.execution.status === "queued" &&
        !(markParams.runId === entry.runId && markParams.withdrawQueuedReservation)
      ) {
        const hold = holdQueuedSwarmRun(entry.schedulerSlotId ?? entry.runId);
        if (hold) {
          holds.set(entry.runId, hold);
        }
      }
    }
    try {
      // Completion capture and Stop write the same canonical row. Use its existing
      // state/capture owner, with a stable order for multi-run termination.
      for (const runId of [...selected.keys()].toSorted()) {
        terminalReleases.push(await this.options.acquireTerminalCompletionLock(runId));
        assertSelectedCurrent(false);
      }
      for (const entry of selected.values()) {
        if (markParams.runId === entry.runId && markParams.session) {
          sessions.set(
            entry.runId,
            markParams.killClaim
              ? { ...markParams.session, assertCurrent: () => assertSelectedCurrent(false) }
              : markParams.session,
          );
        } else if (
          entry.collect &&
          entry.execution.status === "queued" &&
          resolveSubagentChildAuthority(entry).status === "verified"
        ) {
          const session = await prepareSubagentKillSession(
            this.options.getRuntimeConfig(),
            entry.childSessionKey,
            assertCurrent,
            entry.execution.transcriptTarget,
            entry.childAgentId,
            entry.childSessionIdentity,
          );
          acquiredSessions.push(session);
          sessions.set(entry.runId, session);
        }
      }
      const now = Date.now();
      const reason = markParams.reason?.trim() || "killed";
      let updated = 0;
      const entriesByChildSessionKey = new Map<string, SubagentRunRecord>();
      const queuedCollectorRunIds: string[] = [];
      const publishTermination = () =>
        mutateSubagentRuns(
          [...runIds],
          (rows) => {
            updated = 0;
            entriesByChildSessionKey.clear();
            queuedCollectorRunIds.length = 0;
            const postimages = new Map<string, SubagentRunRecord | null>();
            for (const runId of runIds) {
              const current = rows.get(runId);
              if (!current || resolveSubagentChildAuthority(current).status === "mismatch") {
                continue;
              }
              const terminal = subagentTerminalTransition.terminate(current, {
                now,
                reason,
                getRuntimeConfig: () => this.options.getRuntimeConfig(),
                suppressSessionEffects: markParams.suppressSessionEffects,
                suppressTaskDelivery: markParams.suppressTaskDelivery,
                killClaim: markParams.killClaim,
                session: sessions.get(runId),
              });
              if (!terminal) {
                continue;
              }
              const { entry } = terminal;
              if (terminal.withdrawQueuedCollector) {
                queuedCollectorRunIds.push(runId);
              }
              if (!entriesByChildSessionKey.has(entry.childSessionKey)) {
                entriesByChildSessionKey.set(entry.childSessionKey, entry);
              }
              postimages.set(runId, entry);
              updated += 1;
            }
            return { value: updated > 0, postimages };
          },
          {
            runs: this.options.runs,
            context,
            assertCurrent,
            onPublished: (postimages) => {
              for (const [runId, entry] of postimages) {
                if (entry) {
                  clearPublishedSwarmCollectorOutput(entry);
                }
                this.options.clearPendingLifecycleError(runId);
                this.options.clearPendingLifecycleTimeout(runId);
              }
              published = true;
              markParams.onPublished?.(updated);
            },
          },
        );
      const committed = markParams.session
        ? await markParams.session.withPublication(publishTermination)
        : await publishTermination();
      if (!committed) {
        return 0;
      }
      releaseTerminalState();
      for (const runId of queuedCollectorRunIds) {
        assertCurrent();
        if (markParams.runId === runId && markParams.withdrawQueuedReservation) {
          markParams.withdrawQueuedReservation();
        } else {
          holds.get(runId)?.withdraw();
        }
      }
      for (const entry of entriesByChildSessionKey.values()) {
        const reconciliation = entry.killReconciliation;
        const ownsSessionEffects = () =>
          this.currentRunOwnsSession(entry) &&
          !shouldSuppressSubagentSessionEffects(this.options.runs.get(entry.runId) ?? entry);
        const warnCleanupFailure = (message: string, err: unknown) => {
          if (hasSqliteWorkerOutcomeUnknown(err)) {
            throw err;
          }
          log.warn(message, { err, runId: entry.runId, childSessionKey: entry.childSessionKey });
        };
        // The termination caller joins this cleanup, including after shutdown closes admission.
        await Promise.all([
          persistSubagentSessionTiming(entry, {
            session: sessions.get(entry.runId),
            isCurrentGeneration: ownsSessionEffects,
            assertCommitAllowed: () => {
              assertCurrent();
              if (!ownsSessionEffects()) {
                throw new Error("killed subagent session owner retired before timing commit");
              }
            },
          }).catch((err: unknown) =>
            warnCleanupFailure("failed to persist killed subagent session timing", err),
          ),
          shouldRemoveSubagentAttachments(entry)
            ? safeRemoveAttachmentsDir(entry)
            : Promise.resolve(),
        ]).catch((err: unknown) =>
          warnCleanupFailure("failed to run killed subagent cleanup tail", err),
        );
        await this.options.completeCleanupBookkeeping({
          runId: entry.runId,
          entry,
          // A direct kill is provisional until the runner reports its final
          // outcome. Keep delete-mode rows as reconciliation tombstones.
          cleanup: "keep",
          completedAt: now,
          preserveTranscript: true,
          provisionalKill: true,
          stateContext: context,
          isCurrent: () => {
            assertCurrent();
            return resolveSubagentChildAuthority(entry).status === "legacy-unverified"
              ? isSameSubagentRunOwner(this.options.runs.get(entry.runId), entry)
              : this.currentRunOwnsSession(entry);
          },
        });
        const session = markParams.runId === entry.runId ? markParams.session : undefined;
        if (session) {
          const ownsOriginalKill = () =>
            ownsSessionEffects() &&
            this.options.runs.get(entry.runId)?.endedReason === SUBAGENT_ENDED_REASON_KILLED &&
            this.options.runs.get(entry.runId)?.suppressAnnounceReason !== "steer-restart" &&
            reconciliation !== undefined &&
            this.options.runs.get(entry.runId)?.killReconciliation?.killedAt ===
              reconciliation.killedAt &&
            this.options.runs.get(entry.runId)?.killReconciliation?.supersededAt ===
              reconciliation.supersededAt;
          // Join metadata publication before checking retained generation facts.
          // The same row can receive an earlier completion while cleanup yields.
          await persistSubagentAbortedLastRun({
            childSessionKey: entry.childSessionKey,
            session,
            abortedLastRun: true,
            isCurrent: ownsOriginalKill,
            assertCommitAllowed: () => {
              assertCurrent();
              if (!ownsOriginalKill()) {
                throw new Error("subagent kill lifecycle retired before abort-marker commit");
              }
            },
          });
        }
      }
      return updated;
    } finally {
      releaseTerminalState();
      for (const session of acquiredSessions) {
        await session.release();
      }
      await Promise.all([...holds.values()].map((hold) => hold.release()));
    }
  };
}

export function createSubagentRunManager(params: SubagentManagerOptions) {
  return new SubagentRunManager(params);
}
