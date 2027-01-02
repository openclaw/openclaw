import { resolvePhysicalSessionStorePath } from "../../../config/sessions/session-store-path.js";
import { captureOrdinaryOperatorRecoverySource } from "../../../gateway/operator-run-recovery-source.js";
import type { GatewayContextResolver } from "../../../gateway/server-methods/types.js";
import { captureOperatorToolGatewayContinuationContext } from "../../../gateway/server-plugin-in-process-dispatch.js";
import {
  getAgentEventLifecycleGeneration,
  isAgentEventLifecycleGenerationCurrent,
} from "../../../infra/agent-events.js";
import { readExecRequestOwners } from "../../../infra/exec-request-context.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../../infra/sqlite-worker-contract.js";
import {
  bindGatewayContextResolver,
  getGatewayContextResolver,
} from "../../../plugins/runtime/gateway-request-scope.js";
import { resolveAgentIdFromSessionKey } from "../../../routing/session-key.js";
import { emitSessionLifecycleEvent } from "../../../sessions/session-lifecycle-events.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import { normalizeDeliveryContext } from "../../../utils/delivery-context.shared.js";
import { resolveSubagentRequesterAgentId } from "../../subagent-requester-owner.js";
import { getGatewayToolCallerIdentity } from "../../tools/gateway-caller-context.js";
import {
  prepareTerminatedCollectorLaunch,
  prepareSwarmCollectorCompletion,
  clearPublishedSwarmCollectorOutput,
  updateSwarmCollectorCompletion,
} from "../swarm/swarm-collector.js";
import { bindSwarmRunReservation, ownsSwarmRunReservation } from "../swarm/swarm-scheduler.js";
import { resolveSubagentChildAgentId } from "./subagent-child-owner-match.js";
import { hasSubagentKill } from "./subagent-control-kill-intent.js";
import {
  getCurrentSubagentRunOwner,
  subagentRuns,
  waitForSubagentRetirementPublication,
} from "./subagent-registry-memory.js";
import {
  SubagentRegistryWriteError,
  assertSubagentRegistryWriteSourceCurrent,
  mutateSubagentRuns,
  SubagentRegistryMutationRejectedError,
  waitForPendingSubagentKillClaim,
} from "./subagent-registry-persistence.js";
import { resolveSwarmWaitOwnerSessionKeys } from "./subagent-registry-queries.js";
import { registerRequiredQueuedSubagent } from "./subagent-registry-queued-registration.js";
import {
  createFailedQueuedRun,
  createSubagentRegistrationRecord,
  type RegisterSubagentRunParams,
} from "./subagent-registry-run-launch-record.js";
import { SubagentRecoveryManager } from "./subagent-registry-run-recovery.js";
import { prepareSubagentRegistrationRows } from "./subagent-registry-state.js";
import { startRequesterWaitTyping } from "./subagent-registry-typing.js";
import type {
  RegisterSubagentRunOptions,
  SubagentRegistrationScope,
  SubagentRunRecord,
} from "./subagent-registry.types.js";
import { captureRequesterLimits } from "./subagent-requester-limits.js";
import {
  bindSubagentRunRuntimeKey,
  compareSubagentRunGeneration,
  getSubagentRunRuntimeKey,
  isSameSubagentRunOwner,
  isSubagentRunGenerationCandidate,
  nextSubagentRunGeneration,
} from "./subagent-run-generation.js";
import { isSubagentStartStopped } from "./subagent-stop-mark.js";

export class SubagentLaunchManager extends SubagentRecoveryManager {
  private findRunByIdentity(runId: string): SubagentRunRecord | undefined {
    return (
      this.options.runs.get(runId) ??
      [...this.options.runs.values()].find((candidate) => candidate.swarmRunId === runId)
    );
  }

  readonly registerSubagentRun = async (
    registerParams: RegisterSubagentRunParams,
    options: RegisterSubagentRunOptions = {},
  ): Promise<void> => {
    const runId = registerParams.runId.trim();
    const childSessionKey = registerParams.childSessionKey.trim();
    const requesterSessionKey = registerParams.requesterSessionKey.trim();
    if (!runId || !childSessionKey || !requesterSessionKey) {
      return;
    }
    const lifecycleGeneration = getAgentEventLifecycleGeneration();
    const cfg = this.options.getRuntimeConfig();
    const requesterAgentId = resolveSubagentRequesterAgentId(cfg, registerParams);
    const controllerSessionKey = registerParams.controllerSessionKey?.trim() || requesterSessionKey;
    const childAgentId = resolveSubagentChildAgentId(registerParams);
    if (registerParams.childAgentId === undefined || !childAgentId) {
      throw new Error(
        "Subagent registration requires an explicit valid child agent matching its session key.",
      );
    }
    if (!registerParams.sessionEntry?.sessionId?.trim()) {
      throw new Error(
        "Subagent registration requires the original child sessionId. Inspect the created child and its run before retrying; do not register a replacement from the current session key.",
      );
    }
    const context = captureOpenClawStateWorkerContext();
    const gatewayContextResolver = registerParams.gatewayContextResolver;
    const gatewayContext = gatewayContextResolver?.();
    let selected = this.options.runs.get(runId);
    const registrationOwnership = subagentRuns.captureRegistrationOwnership(
      childSessionKey,
      undefined,
      childAgentId,
    );
    let authority: Awaited<ReturnType<typeof captureOperatorToolGatewayContinuationContext>>;
    let preparedRows: (() => ReadonlyMap<string, SubagentRunRecord>) | undefined;
    let plannedEntry: SubagentRunRecord | undefined;
    let registered: SubagentRunRecord | undefined;
    let custodyTransferred = false;
    let queuedScope: SubagentRegistrationScope | undefined;
    let initialOutcome: "pending" | "refused" | "uncertain" = "pending";
    let initialFailure: unknown;
    let registrationSettled = false;
    let activated = false;
    const currentEntry = () =>
      registered && getCurrentSubagentRunOwner(this.options.runs, registered);
    const registryCurrent = () => {
      try {
        assertSubagentRegistryWriteSourceCurrent(context);
        return isAgentEventLifecycleGenerationCurrent(lifecycleGeneration);
      } catch {
        return false;
      }
    };
    const ownsSession = () => {
      const observed = registered ?? plannedEntry;
      return (
        preparedRows !== undefined &&
        !registrationOwnership.superseded &&
        (!selected || observed !== undefined) &&
        (!this.options.runs.has(runId) ||
          (observed !== undefined &&
            isSameSubagentRunOwner(this.options.runs.get(runId), observed))) &&
        !Array.from(this.options.getRunsForChildSession(childSessionKey, childAgentId)).some(
          (candidate) =>
            !observed ||
            (!isSameSubagentRunOwner(candidate, observed) &&
              compareSubagentRunGeneration(candidate, observed) > 0),
        )
      );
    };
    const ownsCleanupSession = () =>
      preparedRows !== undefined &&
      ![
        ...preparedRows().values(),
        ...this.options.getChildSessionCandidates(childSessionKey),
      ].some(
        (candidate) =>
          candidate.runId !== registered?.runId &&
          isSubagentRunGenerationCandidate(candidate, childSessionKey, childAgentId),
      );
    const canCleanupRefusedIntent = () =>
      initialOutcome === "refused" &&
      ownsCleanupSession() &&
      !selected &&
      !this.options.runs.has(runId) &&
      registryCurrent();
    const activate = () => {
      this.options.ensureListener();
      this.options.startSweeper();
    };
    try {
      const queuedRegistration = registerParams.queued;
      const settleFailedLaunch = async (error: string) => {
        if (queuedRegistration && queuedScope) {
          return queuedScope.settleFailedLaunch(error);
        }
        if (initialOutcome === "uncertain") {
          throw initialFailure;
        }
        if (queuedRegistration && initialOutcome === "pending") {
          throw new SubagentRegistryMutationRejectedError("Queued registration has not settled");
        }
      };
      options.retainOwnership?.(
        queuedRegistration
          ? Object.freeze({
              waitForClaim: () => queuedScope?.waitForClaim(),
              waitForRetirementPublication: () => queuedScope?.waitForRetirementPublication(),
              canLaunch: () => queuedScope?.canLaunch() ?? false,
              canAcceptLaunch: () => queuedScope?.canAcceptLaunch() ?? false,
              canAbortAcceptedRun: () => queuedScope?.canAbortAcceptedRun() ?? false,
              canCleanupSession: () =>
                ownsCleanupSession() &&
                (queuedScope?.canCleanupSession() ?? canCleanupRefusedIntent()),
              canRetireReservation: () =>
                queuedScope?.canRetireReservation() ?? canCleanupRefusedIntent(),
              settleFailedLaunch,
            })
          : Object.freeze({
              waitForClaim: () => undefined,
              waitForRetirementPublication: () =>
                registered && waitForSubagentRetirementPublication(registered),
              canLaunch: () =>
                activated && registryCurrent() && Boolean(currentEntry()) && ownsSession(),
              canAcceptLaunch: () =>
                registered !== undefined &&
                !subagentRuns.isCompletionAuthorityRetired(registered) &&
                registryCurrent() &&
                Boolean(currentEntry()) &&
                ownsSession(),
              canAbortAcceptedRun: () => registryCurrent() && ownsSession(),
              canCleanupSession: () =>
                registrationSettled &&
                initialOutcome !== "uncertain" &&
                registryCurrent() &&
                ownsCleanupSession() &&
                ownsSession() &&
                !currentEntry(),
              canRetireReservation: () =>
                Boolean(
                  registered &&
                  ownsSwarmRunReservation(
                    registered.schedulerSlotId ?? runId,
                    getSubagentRunRuntimeKey(registered),
                  ),
                ),
              settleFailedLaunch,
            }),
      );
      authority = await captureOperatorToolGatewayContinuationContext(undefined, {
        retainRequester: true,
      });
      const requesterSourcePolicy = await captureRequesterLimits(
        requesterAgentId,
        requesterSessionKey,
        authority?.operatorAuthority,
      );
      const assertCurrent = () => {
        options.assertCurrent?.();
        authority?.assertCurrent();
        registrationOwnership.assertCurrent();
        if (!isAgentEventLifecycleGenerationCurrent(lifecycleGeneration)) {
          throw new SubagentRegistryMutationRejectedError(
            "Subagent registration lifecycle changed",
          );
        }
        if (
          isSubagentStartStopped({
            runId,
            childSessionKey,
            controllerSessionKey,
            requesterSessionKey,
            requesterAgentId,
            requesterTurnRunId: registerParams.requesterTurnRunId?.trim() || undefined,
            completionRequesterSessionId: registerParams.completionRequesterSessionId,
            completionRequesterLifecycleRevision:
              registerParams.completionRequesterLifecycleRevision,
          })
        ) {
          throw new SubagentRegistryMutationRejectedError(
            "Subagent was not started because its chat is being stopped",
          );
        }
      };
      preparedRows = await prepareSubagentRegistrationRows(
        childSessionKey,
        [
          runId,
          ...Array.from(
            this.options.getChildSessionCandidates(childSessionKey),
            (row) => row.runId,
          ),
        ],
        context,
      );
      selected ??= preparedRows().get(runId);
      assertCurrent();
      const requesterOperatorSource = captureOrdinaryOperatorRecoverySource(
        authority?.operatorAuthority,
      );
      const isGenerationCandidate = (row: SubagentRunRecord) =>
        isSubagentRunGenerationCandidate(row, childSessionKey, childAgentId);
      const runIds = new Set([
        runId,
        ...[...preparedRows().values(), ...this.options.getChildSessionCandidates(childSessionKey)]
          .filter(isGenerationCandidate)
          .map((row) => row.runId),
      ]);
      const result = await mutateSubagentRuns(
        [...runIds],
        (rows) => {
          assertCurrent();
          const previous = rows.get(runId);
          if (previous && resolveSubagentChildAgentId(previous) !== childAgentId) {
            throw new SubagentRegistryMutationRejectedError(
              "Subagent registration cannot replace an unresolved or different child owner.",
            );
          }
          if (previous && options.acceptedRunReplay === true) {
            if (
              previous.childSessionKey !== childSessionKey ||
              previous.requesterSessionKey !== requesterSessionKey ||
              previous.requesterAgentId !== requesterAgentId ||
              previous.requesterTurnRunId !==
                (registerParams.requesterTurnRunId?.trim() || undefined) ||
              previous.expectsCompletionMessage !== registerParams.expectsCompletionMessage ||
              Boolean(previous.collect) !== Boolean(registerParams.collect)
            ) {
              throw new SubagentRegistryMutationRejectedError(
                "Accepted run already has another completion owner; inspect it before retrying.",
              );
            }
            subagentRuns.runWithCompletionAuthority(previous, () => options.assertCurrent?.());
            return { value: undefined };
          }
          if (selected ? !isSameSubagentRunOwner(previous, selected) : previous !== undefined) {
            throw new SubagentRegistryMutationRejectedError(
              "Subagent registration owner changed during preparation",
            );
          }
          const candidates = [...this.options.getChildSessionCandidates(childSessionKey)].filter(
            isGenerationCandidate,
          );
          if (candidates.some((row) => !runIds.has(row.runId))) {
            throw new SubagentRegistryMutationRejectedError("Subagent registration cohort changed");
          }
          const entry = createSubagentRegistrationRecord(registerParams, {
            now: Date.now(),
            generation: nextSubagentRunGeneration(rows.values(), childSessionKey, childAgentId),
            lifecycleGeneration,
            childAgentId,
            requesterAgentId,
            requesterOrigin: normalizeDeliveryContext(registerParams.requesterOrigin),
            swarmWaitOwnerSessionKeys:
              registerParams.collect && registerParams.swarmRequesterSessionKey
                ? resolveSwarmWaitOwnerSessionKeys(
                    this.options.getRunsForChildSession,
                    registerParams.swarmRequesterSessionKey,
                    requesterAgentId,
                  )
                : undefined,
          });
          entry.requesterStorePath =
            previous?.requesterStorePath ??
            resolvePhysicalSessionStorePath(
              { sessionKey: requesterSessionKey, agentId: requesterAgentId },
              cfg,
            );
          entry.controllerStorePath =
            previous?.controllerStorePath ??
            resolvePhysicalSessionStorePath(
              {
                sessionKey: controllerSessionKey,
                agentId: resolveAgentIdFromSessionKey(controllerSessionKey, requesterAgentId),
              },
              cfg,
            );
          if (requesterOperatorSource) {
            const { permissionCeiling } = registerParams;
            entry.requesterOperatorSource = permissionCeiling
              ? { ...requesterOperatorSource, permissionCeiling }
              : requesterOperatorSource;
          }
          entry.requesterSourcePolicy = previous?.requesterSourcePolicy ?? requesterSourcePolicy;
          const postimages = this.planSupersededKillReconciliations(rows, entry);
          postimages.set(runId, entry);
          plannedEntry = entry;
          return {
            value: entry,
            postimages,
          };
        },
        {
          runs: this.options.runs,
          preparedRows,
          context,
          assertCurrent,
          onPublished: (postimages, planned) => {
            const entry = planned && postimages.get(planned.runId);
            if (!entry) {
              return;
            }
            registered = entry;
            bindGatewayContextResolver(entry, gatewayContextResolver);
            options.retainAdmission?.(
              this.captureAdmissionRejection(entry, options.admissionSessionEffects),
            );
            try {
              options.assertPublicationCurrent?.();
              subagentRuns.bindExecRequestOwners(entry, readExecRequestOwners(options), {
                controllerSessionKey,
                controllerAgentId: resolveAgentIdFromSessionKey(
                  controllerSessionKey,
                  requesterAgentId,
                ),
              });
              if (authority && !registerParams.collect) {
                subagentRuns.bindCompletionAuthority(
                  entry,
                  authority,
                  options.requesterRunInstance ??
                    getGatewayToolCallerIdentity()?.operationalRunInstance,
                  options.requesterRunInstance
                    ? { runId: options.requesterRunInstance.runId }
                    : undefined,
                  getGatewayToolCallerIdentity()?.sessionEventModel,
                );
                custodyTransferred = true;
              }
            } finally {
              if (!registrationOwnership.superseded) {
                registrationOwnership.accept(entry);
              }
              bindSwarmRunReservation(
                entry.schedulerSlotId ?? runId,
                getSubagentRunRuntimeKey(entry),
                () => {
                  const current = getCurrentSubagentRunOwner(this.options.runs, entry);
                  if (current) {
                    emitSessionLifecycleEvent({
                      sessionKey: current.childSessionKey,
                      reason: "run-capacity",
                      scope: "runtime",
                    });
                  }
                },
              );
            }
          },
        },
      );
      if (!result) {
        return;
      }
      const published = currentEntry();
      if (!published) {
        throw new SubagentRegistryMutationRejectedError(
          "Subagent registration lost its acknowledged run owner",
        );
      }
      if (registerParams.queued) {
        await registerRequiredQueuedSubagent({
          context,
          entry: published,
          manager: this.options,
          activate,
          ...options,
          retainOwnership: (scope) => {
            queuedScope = scope;
          },
        });
      } else {
        assertSubagentRegistryWriteSourceCurrent(context);
        options.assertCurrent?.();
        options.assertPublicationCurrent?.();
        authority?.assertCurrent();
        const current = currentEntry();
        if (
          !isAgentEventLifecycleGenerationCurrent(lifecycleGeneration) ||
          !current ||
          !ownsSession() ||
          hasSubagentKill(current) ||
          getGatewayContextResolver(current) !== gatewayContextResolver ||
          (gatewayContextResolver &&
            (!gatewayContext || gatewayContextResolver() !== gatewayContext))
        ) {
          throw new SubagentRegistryMutationRejectedError(
            "Subagent registration lost its original run owner",
          );
        }
        activate();
        activated = true;
        void this.waitForSubagentCompletion(
          runId,
          current,
          this.options.resolveSubagentWaitTimeoutMs(cfg, registerParams.runTimeoutSeconds ?? 0),
        );
        await startRequesterWaitTyping({
          requesterSessionKey: current.requesterSessionKey,
          requesterAgentId: current.requesterAgentId,
        });
      }
    } catch (error) {
      if (!queuedScope) {
        initialOutcome =
          hasSqliteWorkerOutcomeUnknown(error) ||
          (error instanceof SubagentRegistryWriteError &&
            error.outcome === "committed" &&
            !registered)
            ? "uncertain"
            : "refused";
        initialFailure = error;
      }
      if (!registerParams.queued && registered && !activated) {
        subagentRuns.retireCompletionAuthority(registered);
        if (registryCurrent() && currentEntry()) {
          activate();
        }
      }
      if (
        registered &&
        error instanceof SubagentRegistryWriteError &&
        error.outcome === "not-committed"
      ) {
        subagentRuns.releaseCompletionAuthority(registered);
      }
      throw error;
    } finally {
      registrationSettled = true;
      if (!custodyTransferred) {
        authority?.release();
      }
      registrationOwnership.release();
    }
  };

  readonly startQueuedSubagentRun = async (
    runId: string,
    gatewayRunId?: string,
    lifecycleGeneration?: string,
    gatewayContextResolver?: GatewayContextResolver,
  ): Promise<boolean> => {
    const selected = this.findRunByIdentity(runId.trim());
    if (!selected) {
      return false;
    }
    const nextRunId = gatewayRunId?.trim() || selected.runId;
    const acceptedLifecycleGeneration = lifecycleGeneration ?? getAgentEventLifecycleGeneration();
    if (!isAgentEventLifecycleGenerationCurrent(acceptedLifecycleGeneration)) {
      return false;
    }
    const assertLaunchCurrent = () => {
      if (!isAgentEventLifecycleGenerationCurrent(acceptedLifecycleGeneration)) {
        throw new SubagentRegistryMutationRejectedError(
          "Queued subagent launch lifecycle changed before commit",
        );
      }
    };
    const context = captureOpenClawStateWorkerContext();
    const started = await mutateSubagentRuns(
      [selected.runId, nextRunId],
      (rows) => {
        const current = rows.get(selected.runId);
        if (
          !current ||
          !isSameSubagentRunOwner(current, selected) ||
          !isAgentEventLifecycleGenerationCurrent(acceptedLifecycleGeneration)
        ) {
          return { value: undefined };
        }
        const lifecycleStarted =
          current.execution.status === "running" &&
          typeof current.execution.startedAt === "number" &&
          current.swarmLaunchPending === true;
        const terminalBeforeAcceptance =
          current.collectorCompletion !== undefined && current.swarmLaunchPending === true;
        if (
          hasSubagentKill(current) ||
          isSubagentStartStopped(current) ||
          waitForPendingSubagentKillClaim(current, context.admission) ||
          (current.swarmLaunchPending === true &&
            typeof current.execution.endedAt === "number" &&
            current.collectorCompletion === undefined) ||
          (!terminalBeforeAcceptance && current.execution.status !== "queued" && !lifecycleStarted)
        ) {
          return { value: undefined };
        }
        if (nextRunId !== current.runId && rows.get(nextRunId)) {
          throw new SubagentRegistryMutationRejectedError(
            `collector gateway run id already exists: ${nextRunId}`,
          );
        }
        const entry = { ...current };
        entry.swarmRunId ??= current.runId;
        entry.schedulerSlotId ??= entry.swarmRunId;
        entry.runId = nextRunId;
        if (!terminalBeforeAcceptance) {
          const startedAt =
            current.execution.status === "running" ? current.execution.startedAt : undefined;
          entry.execution = {
            ...entry.execution,
            status: "running",
            acceptedAt: Date.now(),
            lifecycleGeneration: acceptedLifecycleGeneration,
            suppressSessionEffects: undefined,
            startedAt,
          };
          entry.sessionStartedAt =
            typeof startedAt === "number" ? (entry.sessionStartedAt ?? startedAt) : undefined;
        }
        entry.swarmLaunchPending = false;
        bindSubagentRunRuntimeKey(entry, getSubagentRunRuntimeKey(current));
        const postimages = new Map<string, SubagentRunRecord | null>([[nextRunId, entry]]);
        if (selected.runId !== nextRunId) {
          postimages.set(selected.runId, null);
        }
        return {
          value: { source: current, entry, terminalBeforeAcceptance },
          postimages,
          removalReason: "run_rekeyed",
          ...(current.runId !== nextRunId ? { rekeys: new Map([[current.runId, nextRunId]]) } : {}),
        };
      },
      {
        runs: this.options.runs,
        context,
        assertCurrent: assertLaunchCurrent,
        onPublished: (postimages, result) => {
          const entry = postimages.get(nextRunId);
          if (entry && result) {
            if (result.source.runId !== entry.runId) {
              subagentRuns.publishQueuedSubagentRunRekey(result.source, entry);
            }
            bindGatewayContextResolver(entry, gatewayContextResolver);
          }
        },
      },
    );
    if (!started) {
      return false;
    }
    if (!started.terminalBeforeAcceptance) {
      void this.waitForSubagentCompletion(nextRunId, started.entry);
    }
    return true;
  };

  readonly settleFailedQueuedSubagentLaunch = async (
    runId: string,
    error: string,
  ): Promise<boolean> => {
    const selected = this.findRunByIdentity(runId);
    if (!selected?.collect) {
      return false;
    }
    const wasQueued = typeof selected.execution.endedAt !== "number";
    const context = captureOpenClawStateWorkerContext();
    const prepared = await prepareSwarmCollectorCompletion(
      selected,
      this.options.getRuntimeConfig(),
      () => assertSubagentRegistryWriteSourceCurrent(context),
    );
    return mutateSubagentRuns(
      [selected.runId],
      (rows) => {
        const current = rows.get(selected.runId);
        if (!current || !isSameSubagentRunOwner(current, selected) || current.killIntent) {
          return { value: false };
        }
        let entry: SubagentRunRecord;
        if (wasQueued) {
          if (current.execution.status !== "queued" || current.killReconciliation) {
            return { value: false };
          }
          entry = createFailedQueuedRun(current, error);
          updateSwarmCollectorCompletion(entry, this.options.getRuntimeConfig(), prepared);
        } else {
          const endedAt = current.execution.endedAt;
          if (!current.collect || typeof endedAt !== "number") {
            return { value: false };
          }
          if (current.collectorCompletion) {
            return { value: true };
          }
          entry = { ...current };
          prepareTerminatedCollectorLaunch(
            entry,
            endedAt,
            error,
            () => this.options.getRuntimeConfig(),
            prepared,
          );
        }
        return { value: true, postimages: new Map([[entry.runId, entry]]) };
      },
      {
        runs: this.options.runs,
        context,
        onPublished: (postimages) => {
          const published = postimages.get(selected.runId);
          if (published) {
            clearPublishedSwarmCollectorOutput(published);
          }
        },
      },
    );
  };
}
