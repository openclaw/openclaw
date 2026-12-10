import { randomUUID } from "node:crypto";
import type {
  SessionGitHubPublicationResult,
  SessionGitHubStatusResult,
} from "../../packages/gateway-protocol/src/schema/session-github-publication.js";
import { acquireWorktreeRunLease } from "../agents/worktrees/run-lease.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { warnPluginSdkDeprecation } from "../plugins/sdk-deprecation.js";
import { getOrCreatePromise } from "../shared/lazy-promise.js";
import type { GitHubPublicationRow as PublicationRow } from "../state/github-publication-read.types.js";
import {
  decodeGitHubPublicationRequester,
  encodeGitHubPublicationRequester,
  type GitHubPublicationOrigin,
} from "../state/github-publication-requester.js";
import {
  prepareGitHubPublicationSessionLifecycle,
  readGitHubPublicationSessionLifecycleInWorker,
} from "../state/github-publication-session-lifecycles.js";
import { createGitHubPublicationWorkerScope } from "../state/github-publication-worker.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { createPersonalGitHubPublicationCoordinator } from "./github-personal-publication.js";
import {
  assertExpectedSharedGitHubPublisher,
  matchesCurrentGitHubPublicationIdentity,
  prepareCurrentGitHubPublicationIdentity,
  readGitHubPublicationWorktreeOwner,
  hasGitHubPublicationRepositoryWorkspace,
} from "./github-publication-availability.js";
import {
  createGitHubPublicationCoordinatorMethods,
  resumeGitHubPublicationSessionRequests,
  type GitHubPublicationClaimRequest,
  type GitHubPublicationClaimRequestV2,
  type GitHubPublicationSessionRequest,
} from "./github-publication-coordinator-methods.js";
import { GitHubPublicationAuthorityLostError } from "./github-publication-execution-identity.js";
import { executeGitHubPublication } from "./github-publication-executor.js";
import { GitHubPublicationRequesterUnavailableError } from "./github-publication-failure.js";
import { GitHubPublicationRecoveryPendingError } from "./github-publication-git-index.js";
import {
  digestGitHubPublicationRequest as digestRequest,
  projectGitHubPublicationResult as publicationResult,
} from "./github-publication-receipt.js";
import {
  readGitHubPublicationRequestInWorker,
  reconcileGitHubPublication,
  observeGitHubPublication,
  type GitHubPublicationRecoveryBackoff,
} from "./github-publication-recovery.js";
import { insertGitHubPublicationRequestAsync } from "./github-publication-request-async.js";
import {
  restoreGitHubPublicationRequester,
  isGitHubPublicationRequesterV2,
  type GitHubPublicationRequesterPolicyV2,
  type GitHubPublicationRequesterV2,
} from "./github-publication-requester.js";
import { bindGitHubPublicationSourceLifetime } from "./github-publication-source.js";
import {
  claimGitHubPublicationExecutionAsync,
  createGitHubPublicationExecutionStoreAsync,
  deferGitHubPublicationRequestsAsync,
  readGitHubPublicationRequestAsync,
  readRepositoryGitHubPublicationAsync,
  runGitHubPublicationMaintenanceAsync,
} from "./github-publication-store-async.js";
import { assertGitHubPublicationWorkflowChangesAllowed } from "./github-publication-workflows.js";
import {
  prepareGitHubPublicationClaimWorkspace,
  sameWorktree,
} from "./github-publication-workspace.js";
import { createRepositoryGitHubPublicationCoordinator } from "./github-repository-publication.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "./session-utils-store-worker.js";
import type {
  WorkerSessionPlacementStore,
  WorkerSessionTurnClaim,
} from "./worker-environments/placement-store.js";

export type GitHubPublicationTranscriptReport = {
  sessionId: string;
  sessionKey: string;
  agentId: string;
  result: SessionGitHubPublicationResult;
  /** Task custody remains source-bound; the initiating transcript is recorded durably. */
  origin?: GitHubPublicationOrigin;
  /** Initiating run, recovered from task origin when present. */
  runId?: string;
};

const activePublicationExecutions = new Map<string, Promise<SessionGitHubPublicationResult>>();

function refuseLegacyPublication(
  method: string,
  replacement: string,
  guidance = "and await completion",
): never {
  warnPluginSdkDeprecation({
    family: "github-publication",
    compatibility: "This method no longer performs publication work; use its replacement.",
    method,
    replacement,
  });
  throw new Error(`Use ${replacement} ${guidance}.`);
}

function sameClaim(row: PublicationRow, claim: WorkerSessionTurnClaim): boolean {
  return (
    row.claim_id === claim.claimId &&
    row.run_id === claim.runId &&
    row.placement_generation === claim.placementGeneration &&
    row.environment_id === (claim.owner.environmentId ?? null) &&
    row.owner_epoch === (claim.owner.ownerEpoch ?? null)
  );
}

export type GitHubPublicationCoordinator = ReturnType<typeof createGitHubPublicationCoordinator>;

export function createGitHubPublicationCoordinator(params: {
  placements: WorkerSessionPlacementStore;
  environments?: Parameters<typeof createRepositoryGitHubPublicationCoordinator>[0]["environments"];
  prepareRepositoryIntegration?: import("./repository-publication-integration.js").PrepareRepositoryPublicationIntegration;
  getCommittedRuntimeConfig: () => OpenClawConfig;
  assertCurrent?: () => void;
  signal?: AbortSignal;
  recovery?: {
    shared: GitHubPublicationRecoveryBackoff;
    repository: GitHubPublicationRecoveryBackoff;
  };
}) {
  const instanceId = params.placements.workspaceResultInstanceId();
  const scope = createGitHubPublicationWorkerScope(captureOpenClawStateWorkerContext());
  const assertCurrent = params.assertCurrent ?? scope.assertCurrent;
  const signal = params.signal ?? scope.signal;

  const requestForClaim = async (
    request: GitHubPublicationClaimRequestV2,
  ): Promise<SessionGitHubPublicationResult> => {
    const assertRequester = request.requester.assertCurrent;
    const placement = await params.placements.getAsync(request.claim.sessionId);
    assertRequester();
    if (!params.placements.validateTurnClaim(request.claim)) {
      throw new Error("GitHub publication lost the live session turn claim.");
    }
    if (
      !placement ||
      placement.sessionKey !== request.sessionKey ||
      placement.agentId !== request.agentId
    ) {
      throw new Error("GitHub publication session identity changed.");
    }
    using admitted = await readGitHubPublicationWorktreeOwner({
      allowExistingPullRequest: true,
      sessionId: request.claim.sessionId,
      sessionKey: request.sessionKey,
      agentId: request.agentId,
    });

    assertRequester();
    const identity = await prepareCurrentGitHubPublicationIdentity(request.agentId);
    assertRequester();
    const existing = await readGitHubPublicationRequestAsync({
      sessionId: request.claim.sessionId,
      idempotencyKey: request.idempotencyKey,
    });
    assertRequester();
    assertExpectedSharedGitHubPublisher(
      request.expectedPublisher,
      { source: identity.source, ...identity.account },
      {
        idempotencyKey: request.idempotencyKey,
        hasRequest: () => Boolean(existing),
      },
    );
    const worktreeOwner = admitted;
    const { worktree } = worktreeOwner;
    if (!params.placements.validateTurnClaim(request.claim)) {
      throw new Error("GitHub publication lost the live session turn claim after verification.");
    }
    if (!matchesCurrentGitHubPublicationIdentity({ agentId: request.agentId, identity })) {
      throw new Error("GitHub publication identity changed.");
    }
    const requestDigest = digestRequest({
      sessionId: request.claim.sessionId,
      idempotencyKey: request.idempotencyKey,
      title: request.title,
      body: request.body,
      draft:
        existing && existing.draft == null && request.draft === undefined
          ? undefined
          : (request.draft ?? false),
    });
    const now = Date.now();
    const requestId = randomUUID();
    const input = {
      request: {
        sessionKey: request.sessionKey,
        agentId: request.agentId,
        idempotencyKey: request.idempotencyKey,
        title: request.title,
        body: request.body,
        draft: request.draft ?? false,
      },
      requestId,
      requestDigest,
      now,
      identity: {
        source: identity.source,
        profileId: identity.profileId,
        account: identity.account,
      },
      worktree: {
        id: worktree.id,
        repoFingerprint: worktree.repoFingerprint,
        branch: worktreeOwner.publicationBranch,
      },
      sessionId: request.claim.sessionId,
      lifecycleRevision: admitted.loaded.entry?.lifecycleRevision ?? null,
      requester: request.requester.snapshot,
      claim: request.claim,
    };
    let row: PublicationRow;
    {
      const source = await request.requester.prepareSource({
        agentId: request.agentId,
        sessionKey: request.sessionKey,
        sessionId: request.claim.sessionId,
        lifecycleRevision: input.lifecycleRevision,
        worktreeId: worktree.id,
      });
      try {
        assertCurrent();
        assertRequester();
        worktreeOwner.assertCurrent();
        if (!params.placements.validateTurnClaim(request.claim)) {
          throw new Error("GitHub publication turn ended. Retry the publication.");
        }
        bindGitHubPublicationSourceLifetime(source, signal);
        row = await insertGitHubPublicationRequestAsync(input, source);
      } finally {
        await source.release();
      }
    }
    if (!sameClaim(row, request.claim)) {
      throw new Error("GitHub publication idempotency key was reused.");
    }
    return publicationResult(row);
  };

  const processRow = (
    initial: PublicationRow,
    validateExecution: () => boolean,
    assertInvocationCurrent?: () => void,
    invocationSignal?: AbortSignal,
    recoveryResult?: SessionGitHubPublicationResult,
    admittedRequester?: GitHubPublicationRequesterV2,
  ): Promise<SessionGitHubPublicationResult> => {
    if (initial.status === "published" || initial.status === "failed") {
      return Promise.resolve(publicationResult(initial));
    }
    const executionKey = `${instanceId}\0${initial.request_id}`;
    return getOrCreatePromise(
      activePublicationExecutions,
      executionKey,
      () =>
        params.placements.withWorkspaceExclusion(initial.session_id, async (assertOwned) => {
          const assertCustody = () => {
            assertCurrent();
            assertOwned();
          };
          const claimed = await claimGitHubPublicationExecutionAsync(
            initial.request_id,
            instanceId,
            assertCurrent,
          );
          if (claimed.status === "published" || claimed.status === "failed") {
            return publicationResult(claimed);
          }
          // Accepted receipts must still settle stale session/workspace bindings when
          // the checkout is gone. Current bindings wait for checkout restoration in
          // workspace recovery rather than terminally failing the accepted receipt.
          const lease = await acquireWorktreeRunLease(claimed.worktree_id, {
            allowMissingCheckout: true,
          });
          const validateCustody = () => {
            assertCustody();
            return validateExecution();
          };
          let effect: SessionGitHubPublicationResult["effect"];
          let dispatched = false;
          let requester: GitHubPublicationRequesterPolicyV2 | undefined;
          let releaseRequester: (() => void) | undefined;
          let lifecycleRevision: string | null | undefined;
          const revokeInvocation = () => releaseRequester?.();
          invocationSignal?.addEventListener("abort", revokeInvocation, { once: true });
          signal.addEventListener("abort", revokeInvocation, { once: true });
          const getRequester = () => {
            if (!requester) {
              throw new GitHubPublicationRequesterUnavailableError();
            }
            return requester;
          };
          const executionStore = createGitHubPublicationExecutionStoreAsync(instanceId, {
            assertCustody: assertCurrent,
            assertAction() {
              assertCustody();
              signal.throwIfAborted();
              invocationSignal?.throwIfAborted();
              getRequester().signal.throwIfAborted();
            },
            async prepareSource() {
              signal.throwIfAborted();
              invocationSignal?.throwIfAborted();
              assertInvocationCurrent?.();
              if (!validateCustody() || lifecycleRevision === undefined) {
                throw new GitHubPublicationAuthorityLostError(
                  "GitHub publication source custody changed.",
                );
              }
              const source = await getRequester().prepareSource({
                agentId: claimed.agent_id,
                sessionKey: claimed.session_key,
                sessionId: claimed.session_id,
                lifecycleRevision,
                worktreeId: claimed.worktree_id,
              });
              try {
                invocationSignal?.throwIfAborted();
                assertInvocationCurrent?.();
                if (!validateCustody()) {
                  throw new GitHubPublicationAuthorityLostError(
                    "GitHub publication source custody changed.",
                  );
                }
                return source;
              } catch (error) {
                await source.release();
                throw error;
              }
            },
          });
          try {
            assertOwned();
            return await executeGitHubPublication({
              initial: claimed,
              recoveryResult:
                recoveryResult ??
                (claimed.head_commit
                  ? () =>
                      observeGitHubPublication({
                        initial: claimed,
                        validateCustody,
                        beforeRetry: true,
                      })
                  : undefined),
              requester: getRequester,
              requesterProfileId: () => {
                const actor = getRequester().snapshot.actor;
                return actor.kind === "operator" ? actor.profileId : undefined;
              },
              validateCustody,
              assertWorkflowChangesAllowed: () =>
                assertGitHubPublicationWorkflowChangesAllowed(getRequester()),
              prepareAuthority: async () => {
                if (!validateCustody()) {
                  throw new GitHubPublicationAuthorityLostError(
                    "GitHub publication execution custody changed before requester preparation.",
                  );
                }
                const lifecycle = await readGitHubPublicationSessionLifecycleInWorker({
                  publicationKind: "shared",
                  requestId: claimed.request_id,
                }).catch((cause: unknown) => {
                  throw new GitHubPublicationRecoveryPendingError(
                    "GitHub publication requester metadata is unavailable; retry recovery.",
                    { cause },
                  );
                });
                if (!validateCustody()) {
                  throw new GitHubPublicationAuthorityLostError(
                    "GitHub publication execution custody changed during requester preparation.",
                  );
                }
                assertInvocationCurrent?.();
                invocationSignal?.throwIfAborted();
                signal.throwIfAborted();
                if (
                  admittedRequester &&
                  encodeGitHubPublicationRequester(admittedRequester.snapshot) ===
                    lifecycle?.requester_authority_json
                ) {
                  requester = admittedRequester;
                } else {
                  const restored = await restoreGitHubPublicationRequester(
                    lifecycle?.requester_authority_json,
                    { sessionKey: claimed.session_key, agentId: claimed.agent_id },
                    params.getCommittedRuntimeConfig,
                  );
                  requester = restored;
                  releaseRequester = restored.release;
                }
                lifecycleRevision = lifecycle?.lifecycle_revision;
                signal.throwIfAborted();
                invocationSignal?.throwIfAborted();
              },
              validateAuthority: () => {
                if (!validateCustody()) {
                  return false;
                }
                getRequester().assertCurrent();
                assertInvocationCurrent?.();
                return true;
              },
              recordEffect: (kind, observed) => {
                dispatched ||= observed === undefined;
                effect = {
                  kind,
                  status: observed?.headCommit || observed?.url ? "observed" : "dispatched",
                  ...observed,
                };
              },
              bindWorkspaceSnapshot: (input) => executionStore.bindWorkspaceSnapshot(input),
              updatePublishingFacts: (input) => executionStore.updatePublishingFacts(input),
              complete: (row, result) => executionStore.complete(row, result),
              defer: async (row) => {
                await deferGitHubPublicationRequestsAsync({ kind: "request", row }, assertCurrent);
                const deferred = await readGitHubPublicationRequestInWorker(row.request_id);
                if (!deferred) {
                  throw new Error("GitHub publication request disappeared.");
                }
                return deferred;
              },
            });
          } catch (error) {
            if (!(error instanceof GitHubPublicationRequesterUnavailableError)) {
              throw error;
            }
            if (!validateCustody()) {
              throw new GitHubPublicationAuthorityLostError(
                "GitHub publication execution custody changed before reconciliation.",
              );
            }
            const current = await readGitHubPublicationRequestInWorker(claimed.request_id).catch(
              (cause: unknown) => {
                throw new GitHubPublicationRecoveryPendingError(
                  "GitHub publication receipt is unavailable; retry recovery.",
                  { cause },
                );
              },
            );
            if (!current || !validateCustody()) {
              throw new GitHubPublicationAuthorityLostError(
                "GitHub publication execution custody changed during reconciliation.",
              );
            }
            // A fresh execution knows whether it dispatched any GitHub write. Historical
            // head facts still require observation; an absent response proves nothing.
            if (claimed.head_commit !== null || dispatched) {
              const observed = await reconcileGitHubPublication({
                initial: current,
                validateCustody,
                complete: (row, result) => executionStore.complete(row, result),
                pushOnly:
                  claimed.head_commit === null && effect?.kind === "push"
                    ? effect.status === "observed" && effect.headCommit === current.head_commit
                      ? "observed"
                      : "dispatched"
                    : undefined,
              });
              if (observed) {
                return observed;
              }
            }
            if (!validateCustody()) {
              throw new GitHubPublicationAuthorityLostError(
                "GitHub publication execution custody changed during reconciliation.",
              );
            }
            return publicationResult(
              await executionStore.complete(current, {
                requestId: current.request_id,
                status: "failed",
                ...error.failure,
                message: error.message,
              }),
            );
          } finally {
            signal.removeEventListener("abort", revokeInvocation);
            invocationSignal?.removeEventListener("abort", revokeInvocation);
            releaseRequester?.();
            await lease.release();
          }
        }),
      { evictOnSettled: true },
    );
  };

  const repository = createRepositoryGitHubPublicationCoordinator({
    ...params,
    recovery: params.recovery?.repository,
    assertCurrent,
    signal,
  });
  const personal = createPersonalGitHubPublicationCoordinator(
    params.placements,
    assertCurrent,
    signal,
  );
  // A publication processed inside its run's tool call reports into that run, so
  // the transcript notice stays within the turn. Process-local by design: after a
  // restart before reporting, the notice is recorded without a run, as it was before.
  const requestingRuns = new Map<string, string>();
  const methods = createGitHubPublicationCoordinatorMethods({
    placements: params.placements,
    recovery: params.recovery,
    assertCurrent,
    requestForClaimV2: requestForClaim,
    getCommittedRuntimeConfig: params.getCommittedRuntimeConfig,
    signal,
    sameWorktree,
    processRow,
    recordRequestingRun: (requestId, runId) => requestingRuns.set(requestId, runId),
  });
  const readReportBinding = async (report: GitHubPublicationTranscriptReport) => {
    const requestId = report.result.requestId;
    const row = await readRepositoryGitHubPublicationAsync(requestId);
    assertCurrent();
    if (row) {
      return {
        lifecycle_revision: row.session_lifecycle_revision,
        requester_authority_json:
          row.owner_profile_id === null ? row.requester_authority_json : null,
      };
    }
    const lifecycle = await prepareGitHubPublicationSessionLifecycle({
      publicationKind: report.result.publisher?.source === "personal" ? "personal" : "shared",
      requestId,
    });
    assertCurrent();
    return lifecycle.readCurrent();
  };
  return {
    ...methods,
    ...personal,
    /** @deprecated Use requestForClaimV2; final compatibility day: 2026-12-31; removal in the first January 2027 stable release. */
    requestForClaim: async (
      _request: GitHubPublicationClaimRequest,
    ): Promise<SessionGitHubPublicationResult> => {
      return refuseLegacyPublication(
        "requestForClaim",
        "requestForClaimV2",
        "with a host-prepared requester",
      );
    },
    requestForClaimV2: async (request: GitHubPublicationClaimRequestV2) => {
      if (!isGitHubPublicationRequesterV2(request.requester)) {
        throw new Error("GitHub publication requires a host-prepared V2 requester.");
      }
      assertCurrent();
      return (await hasGitHubPublicationRepositoryWorkspace({
        sessionId: request.claim.sessionId,
        sessionKey: request.sessionKey,
        agentId: request.agentId,
      }))
        ? repository.requestForClaimV2(request)
        : requestForClaim(request);
    },
    async prepareClaimWorkspace(claim: WorkerSessionTurnClaim) {
      await prepareGitHubPublicationClaimWorkspace(
        { placements: params.placements, assertCurrent },
        claim,
      );
      await repository.prepareClaimWorkspace(claim);
    },
    /** @deprecated Use deferClaimPreparationAsync; final compatibility day: 2026-12-31; removal in the first January 2027 stable release. */
    deferClaimPreparation(_claim: WorkerSessionTurnClaim): void {
      return refuseLegacyPublication("deferClaimPreparation", "deferClaimPreparationAsync");
    },
    async deferClaimPreparationAsync(claim: WorkerSessionTurnClaim) {
      await runGitHubPublicationMaintenanceAsync({ operation: "deferClaim", claim }, assertCurrent);
    },
    /** @deprecated Use requestForSessionV2; final compatibility day: 2026-12-31; removal in the first January 2027 stable release. */
    async requestForSession(
      _input: GitHubPublicationSessionRequest,
    ): Promise<SessionGitHubPublicationResult> {
      return refuseLegacyPublication(
        "requestForSession",
        "requestForSessionV2",
        "with a host-prepared requester",
      );
    },
    async requestForSessionV2(input: Parameters<typeof methods.requestForSessionV2>[0]) {
      if (!isGitHubPublicationRequesterV2(input.requester)) {
        throw new Error("GitHub publication requires a host-prepared V2 requester.");
      }
      assertCurrent();
      if (!input.sessionKey) {
        throw new Error("GitHub publication requires an authoritative session.");
      }
      const loaded = await loadGatewaySessionEntryReadOnlyInWorker({
        cfg: params.getCommittedRuntimeConfig(),
        key: input.sessionKey,
        agentId: input.agentId,
        assertActive: assertCurrent,
      });
      return loaded.entry?.repositoryWorkspaceId
        ? repository.requestForSessionV2(input)
        : methods.requestForSessionV2(input);
    },
    /** @deprecated Use requestPersonalForSessionV2; final compatibility day: 2026-12-31; removal in the first January 2027 stable release. */
    async requestPersonalForSession(
      ..._args: Parameters<typeof personal.requestPersonalForSession>
    ): Promise<SessionGitHubPublicationResult> {
      return refuseLegacyPublication(
        "requestPersonalForSession",
        "requestPersonalForSessionV2",
        "with a host-prepared action",
      );
    },
    async requestPersonalForSessionV2(
      ...args: Parameters<typeof personal.requestPersonalForSessionV2>
    ): Promise<SessionGitHubPublicationResult> {
      return (await hasGitHubPublicationRepositoryWorkspace(args[1]))
        ? repository.requestPersonalForSessionV2(...args)
        : personal.requestPersonalForSessionV2(...args);
    },
    preparePersonalStatus: repository.preparePersonalStatus,
    /** @deprecated Use personalStatusAsync and await completion. */
    personalStatus(
      ..._args: Parameters<typeof repository.personalStatusAsync>
    ): SessionGitHubStatusResult {
      return refuseLegacyPublication("personalStatus", "personalStatusAsync");
    },
    async personalStatusAsync(...args: Parameters<typeof repository.personalStatusAsync>) {
      return (
        (await repository.personalStatusAsync(...args)) ??
        personal.personalStatusAsync(args[0], args[1], args[2])
      );
    },
    async personalPending(...args: Parameters<typeof personal.personalPending>) {
      return (await repository.personalPending(...args)) ?? personal.personalPending(...args);
    },
    /** @deprecated Use confirmPersonalV2; final compatibility day: 2026-12-31; removal in the first January 2027 stable release. */
    confirmPersonal(
      ..._args: Parameters<typeof personal.confirmPersonal>
    ): Promise<SessionGitHubPublicationResult> {
      return refuseLegacyPublication(
        "confirmPersonal",
        "confirmPersonalV2",
        "with a host-prepared action",
      );
    },
    async confirmPersonalV2(...args: Parameters<typeof personal.confirmPersonalV2>) {
      return (await repository.hasRequestAsync(args[0].requestId))
        ? repository.confirmPersonalV2(...args)
        : personal.confirmPersonalV2(...args);
    },
    async processClaim(claim: WorkerSessionTurnClaim) {
      return [...(await methods.processClaim(claim)), ...(await repository.processClaim(claim))];
    },
    async resumeSessionRequests(
      isStopping?: () => boolean,
      isPendingEmpty?: (kind: "shared" | "repository") => boolean,
      sharedRequestId?: string,
    ) {
      await resumeGitHubPublicationSessionRequests({
        shared: methods,
        repository,
        isStopping,
        isPendingEmpty,
        sharedRequestId,
      });
    },
    /** @deprecated Use deferOrphanedRequestsAsync; final compatibility day: 2026-12-31; removal in the first January 2027 stable release. */
    deferOrphanedRequests(): void {
      return refuseLegacyPublication("deferOrphanedRequests", "deferOrphanedRequestsAsync");
    },
    async deferOrphanedRequestsAsync(
      isPendingEmpty?: (kind: "shared" | "repository") => boolean,
    ): Promise<void> {
      if (!isPendingEmpty?.("shared")) {
        await methods.deferOrphanedRequestsAsync();
      }
      if (!isPendingEmpty?.("repository")) {
        await repository.deferOrphanedRequestsAsync();
      }
    },
    /** @deprecated Use listUnreportedResultsAsync; final compatibility day: 2026-12-31; removal in the first January 2027 stable release. */
    listUnreportedResults(): GitHubPublicationTranscriptReport[] {
      return refuseLegacyPublication("listUnreportedResults", "listUnreportedResultsAsync");
    },
    async listUnreportedResultsAsync(): Promise<GitHubPublicationTranscriptReport[]> {
      const publications: GitHubPublicationTranscriptReport[] = [
        ...(await methods.listUnreportedResultsAsync()),
        ...(await repository.listUnreportedResultsAsync()),
      ];
      return await Promise.all(
        publications.map(async (publication) => {
          const binding = await readReportBinding(publication);
          const authority = binding?.requester_authority_json;
          const origin = decodeGitHubPublicationRequester(authority)?.origin;
          const runId = origin?.runId ?? requestingRuns.get(publication.result.requestId);
          return Object.assign(publication, origin ? { origin } : {}, runId ? { runId } : {});
        }),
      );
    },
    /** @deprecated Use readAsync and await completion. */
    read(_requestId: string): SessionGitHubPublicationResult | undefined {
      return refuseLegacyPublication("read", "readAsync");
    },
    async readAsync(requestId: string): Promise<SessionGitHubPublicationResult | undefined> {
      return (await repository.readAsync(requestId)) ?? methods.readAsync(requestId);
    },
    async readReportLifecycleAsync(report: GitHubPublicationTranscriptReport) {
      const binding = await readReportBinding(report);
      if (!binding) {
        throw new Error("GitHub publication transcript lifecycle is unavailable.");
      }
      return binding.lifecycle_revision;
    },
    /** @deprecated Use markReportedAsync; final compatibility day: 2026-12-31; removal in the first January 2027 stable release. */
    markReported(_requestId: string): void {
      return refuseLegacyPublication("markReported", "markReportedAsync");
    },
    async markReportedAsync(requestId: string) {
      await runGitHubPublicationMaintenanceAsync({ operation: "report", requestId }, assertCurrent);
      requestingRuns.delete(requestId);
    },
  };
}
