import { randomUUID } from "node:crypto";
import type {
  SessionGitHubPublicationResult,
  SessionGitHubStatusResult,
} from "../../packages/gateway-protocol/src/schema/session-github-publication.js";
import { acquireWorktreeRunLease } from "../agents/worktrees/run-lease.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isAbortError } from "../infra/abort-signal.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { warnPluginSdkDeprecation } from "../plugins/sdk-deprecation.js";
import { getOrCreatePromise } from "../shared/lazy-promise.js";
import type { GitHubPublicationRow as PublicationRow } from "../state/github-publication-read.types.js";
import {
  decodeGitHubPublicationRequester,
  type GitHubPublicationOrigin,
} from "../state/github-publication-requester.js";
import {
  prepareGitHubPublicationSessionLifecycle,
  readGitHubPublicationSessionLifecycleInWorker,
} from "../state/github-publication-session-lifecycles.js";
import { createGitHubPublicationWorkerScope } from "../state/github-publication-worker.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { createPersonalGitHubPublicationCoordinator } from "./github-personal-publication.js";
import { writeBinding } from "./github-pr-workspace-integration.js";
import {
  assertExpectedSharedGitHubPublisher,
  prepareCurrentGitHubPublicationIdentity,
  readGitHubPublicationWorktreeOwner,
  hasGitHubPublicationRepositoryWorkspace,
} from "./github-publication-availability.js";
import { publicationParticipantDisplayName } from "./github-publication-content.js";
import {
  createGitHubPublicationCoordinatorMethods,
  type GitHubPublicationClaimRequest,
  type GitHubPublicationClaimRequestV2,
  type GitHubPublicationSessionRequest,
} from "./github-publication-coordinator-methods.js";
import {
  GitHubPublicationBranchCheckError,
  GitHubPublicationApiError,
  GitHubPublicationKnownFailure,
  GitHubPublicationRecoveryPendingError,
  GitHubPublicationRequesterUnavailableError,
  GitHubPublicationSessionChangedError,
  GitHubPublicationUnconfirmedError,
  GitHubPublicationWorkspaceChangedError,
  rejectGitHubPublicationSelection,
  resolveGitHubPublicationFailure,
} from "./github-publication-failure.js";
import { runPublicationCommand } from "./github-publication-git-transport.js";
import {
  assertParticipantPullRequestReuse,
  inspectOwnGitHubPullRequest,
} from "./github-publication-inspect.js";
import { GitHubPublicationReadUnavailableError } from "./github-publication-json-read.js";
import { assertExistingPullRequestWriteAccess } from "./github-publication-pr-preflight.js";
import { publishGitHubWorktree } from "./github-publication-publish.js";
import {
  digestGitHubPublicationRequest as digestRequest,
  gitHubPublicationUpdateTargetDigest,
  projectGitHubPublicationResult as publicationResult,
} from "./github-publication-receipt.js";
import { insertGitHubPublicationRequestAsync } from "./github-publication-request-async.js";
import {
  admitGitHubPublicationRequester,
  isGitHubPublicationRequesterV2,
  type GitHubPublicationRequesterV2,
} from "./github-publication-requester.js";
import { bindGitHubPublicationSourceLifetime } from "./github-publication-source.js";
import {
  claimGitHubPublicationExecutionAsync,
  createGitHubPublicationExecutionStoreAsync,
  readGitHubPublicationRequestAsync,
  readRepositoryGitHubPublicationAsync,
  runGitHubPublicationMaintenanceAsync,
} from "./github-publication-store-async.js";
import { prepareGitHubPublicationTarget } from "./github-publication-target.js";
import { assertGitHubPublicationWorkflowChangesAllowed } from "./github-publication-workflows.js";
import { createRepositoryGitHubPublicationCoordinator } from "./github-repository-publication.js";
import { GatewayOperatorAccessUnavailableError } from "./operator-access-policy.js";
import { SessionMutationAuthorizationChangedError } from "./session-sharing.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "./session-utils-store-worker.js";
import type {
  WorkerSessionPlacementStore,
  WorkerSessionTurnClaim,
} from "./worker-environments/placement-store.js";

const log = createSubsystemLogger("github-publication");
export type GitHubPublicationTranscriptReport = {
  sessionId: string;
  sessionKey: string;
  agentId: string;
  result: SessionGitHubPublicationResult;
  origin?: GitHubPublicationOrigin;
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
  getCommittedRuntimeConfig: () => OpenClawConfig;
  assertCurrent?: () => void;
  signal?: AbortSignal;
}) {
  const instanceId = params.placements.workspaceResultInstanceId();
  const scope = createGitHubPublicationWorkerScope(captureOpenClawStateWorkerContext());
  const assertCurrent = params.assertCurrent ?? scope.assertCurrent;
  const signal = params.signal ?? scope.signal;

  const requestForClaim = async (
    request: GitHubPublicationClaimRequestV2,
  ): Promise<SessionGitHubPublicationResult> => {
    const placement = await params.placements.getAsync(request.claim.sessionId);
    if (
      !params.placements.validateTurnClaim(request.claim) ||
      placement?.sessionKey !== request.sessionKey ||
      placement.agentId !== request.agentId
    ) {
      throw new Error("GitHub publication turn ended. Retry the publication.");
    }
    using owner = await readGitHubPublicationWorktreeOwner({
      allowExistingPullRequest: true,
      sessionId: request.claim.sessionId,
      sessionKey: request.sessionKey,
      agentId: request.agentId,
    });
    const identity = await prepareCurrentGitHubPublicationIdentity(request.agentId);
    const existing = await readGitHubPublicationRequestAsync({
      sessionId: request.claim.sessionId,
      idempotencyKey: request.idempotencyKey,
    });
    assertExpectedSharedGitHubPublisher(
      request.expectedPublisher,
      { source: identity.source, ...identity.account },
      { idempotencyKey: request.idempotencyKey, hasRequest: () => Boolean(existing) },
    );
    const lifecycleRevision = owner.loaded.entry?.lifecycleRevision ?? null;
    const source = await request.requester.prepareSource({
      agentId: request.agentId,
      sessionKey: request.sessionKey,
      sessionId: request.claim.sessionId,
      lifecycleRevision,
      worktreeId: owner.worktree.id,
    });
    let row: PublicationRow;
    try {
      bindGitHubPublicationSourceLifetime(source, signal);
      row = await insertGitHubPublicationRequestAsync(
        {
          request: {
            sessionKey: request.sessionKey,
            agentId: request.agentId,
            idempotencyKey: request.idempotencyKey,
            title: request.title,
            body: request.body,
            draft: request.draft ?? false,
          },
          requestId: randomUUID(),
          requestDigest: digestRequest({
            sessionId: request.claim.sessionId,
            idempotencyKey: request.idempotencyKey,
            title: request.title,
            body: request.body,
            pullRequestUrl: request.pullRequestUrl,
            draft:
              existing && existing.draft == null && request.draft === undefined
                ? undefined
                : (request.draft ?? false),
          }),
          now: Date.now(),
          identity: {
            source: identity.source,
            profileId: identity.profileId,
            account: identity.account,
          },
          worktree: {
            id: owner.worktree.id,
            repoFingerprint: owner.worktree.repoFingerprint,
            branch: owner.publicationBranch,
          },
          sessionId: request.claim.sessionId,
          lifecycleRevision,
          requester: request.requester.snapshot,
          claim: request.claim,
        },
        source,
      );
    } finally {
      await source.release();
    }
    if (!sameClaim(row, request.claim)) {
      throw new Error("GitHub publication idempotency key was reused.");
    }
    return publicationResult(row);
  };

  const processRow = (
    initial: PublicationRow,
    admittedRequester?: GitHubPublicationRequesterV2,
  ): Promise<SessionGitHubPublicationResult> => {
    if (initial.status === "published" || initial.status === "failed") {
      return Promise.resolve(publicationResult(initial));
    }
    return getOrCreatePromise(
      activePublicationExecutions,
      `${instanceId}\0${initial.request_id}`,
      () =>
        params.placements.withWorkspaceExclusion(initial.session_id, async () => {
          const row = await claimGitHubPublicationExecutionAsync(
            initial.request_id,
            instanceId,
            assertCurrent,
          );
          if (row.status === "published" || row.status === "failed") {
            return publicationResult(row);
          }
          const store = createGitHubPublicationExecutionStoreAsync(instanceId, {
            assertCustody: assertCurrent,
            assertAction: assertCurrent,
            prepareSource: () => Promise.reject(new Error("Publication execution has no source.")),
          });
          const lease = await acquireWorktreeRunLease(row.worktree_id);
          let releaseRequester: (() => void) | undefined;
          try {
            using owner = await readGitHubPublicationWorktreeOwner({
              allowExistingPullRequest: true,
              sessionId: row.session_id,
              sessionKey: row.session_key,
              agentId: row.agent_id,
            });
            if (owner.worktree.id !== row.worktree_id) {
              throw new GitHubPublicationWorkspaceChangedError(
                "The session worktree changed after the request",
              );
            }
            let requester: GitHubPublicationRequesterV2 | undefined = admittedRequester;
            if (!requester) {
              const lifecycle = await readGitHubPublicationSessionLifecycleInWorker({
                publicationKind: "shared",
                requestId: row.request_id,
              }).catch((cause: unknown) => {
                throw new GitHubPublicationRecoveryPendingError(
                  "GitHub publication requester metadata is unavailable.",
                  { cause },
                );
              });
              if (
                lifecycle &&
                lifecycle.lifecycle_revision !== (owner.loaded.entry?.lifecycleRevision ?? null)
              ) {
                throw new GitHubPublicationSessionChangedError();
              }
              const restored = await admitGitHubPublicationRequester(
                { sessionKey: row.session_key, agentId: row.agent_id },
                {
                  stored: lifecycle?.requester_authority_json,
                  getCommittedRuntimeConfig: params.getCommittedRuntimeConfig,
                },
              );
              releaseRequester = restored.release;
              requester = restored.requester;
            }
            requester.assertCurrent();
            const identity = await prepareCurrentGitHubPublicationIdentity(row.agent_id);
            if (
              identity.source !== row.identity_source ||
              identity.account.accountId !== row.identity_account_id
            ) {
              rejectGitHubPublicationSelection(
                `The GitHub publisher changed from @${row.identity_login} since the request`,
              );
            }
            const pullRequest = owner.loaded.entry.worktree?.githubPullRequest;
            const publishedBranch = row.head_commit ? row.branch : undefined;
            const actor = requester.snapshot.actor;
            const policy = requester;
            const assertRequester = () => {
              assertCurrent();
              policy.assertInvocationCurrent();
            };
            const updateTargetDigest = gitHubPublicationUpdateTargetDigest(row);
            let target = await prepareGitHubPublicationTarget({
              worktree: publishedBranch
                ? { ...owner.worktree, branch: publishedBranch }
                : owner.worktree,
              identity,
              pullRequest,
              updateTargetDigest,
              assertCurrent: assertRequester,
              ...(publishedBranch ? {} : { entry: owner.loaded.entry }),
            });
            let assertPullRequestCurrent: (() => void) | undefined;
            let continuing = pullRequest?.url ?? target.pullRequestUrl;
            if (continuing) {
              const inspected = await inspectOwnGitHubPullRequest({
                pullRequestUrl: continuing,
                session: {
                  agentId: row.agent_id,
                  sessionKey: row.session_key,
                  sessionId: row.session_id,
                },
                requester: policy,
                assertCurrent: assertRequester,
              }).catch((error: unknown) => {
                if (row.head_commit && error instanceof GitHubPublicationReadUnavailableError) {
                  throw new GitHubPublicationUnconfirmedError(error.message);
                }
                throw new GitHubPublicationRequesterUnavailableError();
              });
              if (
                !pullRequest &&
                (inspected.result.host !== target.githubHost ||
                  inspected.result.base.repository.toLowerCase() !==
                    target.repository.toLowerCase() ||
                  inspected.result.head?.branch !== target.branch)
              ) {
                throw new GitHubPublicationKnownFailure(
                  "The requested PR is not open on this publishing branch. No replacement PR was created.",
                  { code: "github_rejected" },
                );
              }
              assertPullRequestCurrent = inspected.assertCurrent;
              const remoteHead = inspected.result.head?.commit;
              if (
                remoteHead &&
                (pullRequest ||
                  inspected.result.head?.repository.toLowerCase() !==
                    target.pushRepository.toLowerCase())
              ) {
                const ancestry = await runPublicationCommand(
                  ["git", "merge-base", "--is-ancestor", remoteHead, "HEAD"],
                  { cwd: owner.worktree.path },
                );
                if (ancestry.code !== 0) {
                  // Exit 1 does not distinguish a PR ahead of the session from diverged histories.
                  throw new GitHubPublicationBranchCheckError(
                    inspected.result.url,
                    ancestry.code === 1 && !ancestry.error ? "not_included" : "inconclusive",
                  );
                }
              }
              if (
                pullRequest?.origin === "session-publication" &&
                inspected.ownPublication &&
                (inspected.result.state === "closed" || inspected.result.state === "merged")
              ) {
                continuing = undefined;
              } else {
                await assertExistingPullRequestWriteAccess({
                  pullRequest: inspected.result,
                  identity,
                  assertCurrent: inspected.assertCurrent,
                  requirePublicRepositories: inspected.requirePublicRepositories,
                });
                if (!pullRequest && inspected.result.head) {
                  target = {
                    ...target,
                    pushRepository: inspected.result.head.repository,
                    pushOwner: inspected.result.head.repository.split("/")[0]!,
                    baseBranch: inspected.result.base.branch,
                  };
                }
              }
            }
            target = { ...target, pullRequestUrl: continuing };
            const published = await publishGitHubWorktree({
              row,
              cwd: owner.worktree.path,
              storePath: owner.loaded.storePath,
              readCurrentEntry: () => owner.loaded.entry,
              identity,
              target,
              updateTargetDigest,
              lastPublishedHead: row.head_commit ?? pullRequest?.head.commit,
              confirmed:
                row.head_commit && row.source_head_commit && row.workspace_tree
                  ? { sourceHeadCommit: row.source_head_commit, workspaceTree: row.workspace_tree }
                  : undefined,
              requesterProfileId: actor.kind === "operator" ? actor.profileId : undefined,
              participantDisplayName: publicationParticipantDisplayName(policy),
              assertWorkflowChangesAllowed: () =>
                assertGitHubPublicationWorkflowChangesAllowed(policy),
              assertCurrent: assertPullRequestCurrent ?? assertRequester,
              assertPullRequestReuse: (url) =>
                assertParticipantPullRequestReuse(policy, url, assertRequester),
              recordHead: (facts) =>
                store.updatePublishingFacts({
                  row,
                  repository: target.repository,
                  branch: target.branch,
                  baseBranch: target.baseBranch,
                  ...facts,
                }),
            });
            const completed = await store.complete(row, {
              requestId: row.request_id,
              status: "published",
              url: published.url,
              repository: target.repository,
              branch: target.branch,
              headCommit: published.headCommit,
            });
            if (!continuing && (pullRequest || target.branch !== owner.worktree.branch)) {
              await inspectOwnGitHubPullRequest({
                pullRequestUrl: published.url,
                session: {
                  agentId: row.agent_id,
                  sessionKey: row.session_key,
                  sessionId: row.session_id,
                },
                requester: policy,
                assertCurrent,
                published: completed,
              })
                .then(({ result }) => {
                  if (!result.head) {
                    throw new Error("published pull request has no head repository");
                  }
                  return writeBinding(
                    {
                      owner: { agentId: row.agent_id, sessionKey: row.session_key },
                      storePath: owner.loaded.storePath,
                    },
                    {
                      url: result.url,
                      host: result.host,
                      number: result.number,
                      base: result.base,
                      head: result.head,
                      origin: "session-publication",
                      preparedHeadCommit: published.headCommit,
                    },
                  );
                })
                .catch((error: unknown) => {
                  log.warn("Published pull request was not bound to the session", {
                    requestId: row.request_id,
                    error: formatErrorMessage(error),
                  });
                });
            }
            return publicationResult(completed);
          } catch (error) {
            if (
              error instanceof GitHubPublicationUnconfirmedError ||
              (row.head_commit &&
                (error instanceof GitHubPublicationReadUnavailableError ||
                  (error instanceof GitHubPublicationApiError && !error.rejected)))
            ) {
              return publicationResult(row);
            }
            if (
              isAbortError(error) ||
              error instanceof GitHubPublicationRecoveryPendingError ||
              error instanceof GatewayOperatorAccessUnavailableError
            ) {
              throw error;
            }
            const failure = resolveGitHubPublicationFailure(error);
            const result = publicationResult(
              await store.complete(row, {
                requestId: row.request_id,
                status: "failed",
                code: failure.code,
                message: "GitHub publication failed.",
                nextAction: failure.nextAction,
              }),
            );
            if (error instanceof SessionMutationAuthorizationChangedError) {
              throw error;
            }
            return result;
          } finally {
            releaseRequester?.();
            await lease.release();
          }
        }),
      { evictOnSettled: true },
    );
  };

  const repository = createRepositoryGitHubPublicationCoordinator({
    ...params,
    assertCurrent,
    signal,
  });
  const personal = createPersonalGitHubPublicationCoordinator(
    params.placements,
    assertCurrent,
    signal,
  );
  const requestingRuns = new Map<string, string>();
  const methods = createGitHubPublicationCoordinatorMethods({
    placements: params.placements,
    assertCurrent,
    requestForClaimV2: requestForClaim,
    getCommittedRuntimeConfig: params.getCommittedRuntimeConfig,
    signal,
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
      await params.placements.closeWorkerTurnToolAdmission(claim);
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
    async resumeSessionRequests(
      isStopping?: () => boolean,
      isPendingEmpty?: (kind: "shared" | "repository") => boolean,
      sharedRequestId?: string,
    ) {
      const failures: unknown[] = [];
      if (!isPendingEmpty?.("shared")) {
        await methods.resumeSessionRequests(isStopping, sharedRequestId).catch((error: unknown) => {
          failures.push(error);
        });
      }
      if (!sharedRequestId && !isPendingEmpty?.("repository") && !isStopping?.()) {
        await repository.resumeSessionRequests(isStopping).catch((error: unknown) => {
          failures.push(error);
        });
      }
      if (failures.length > 0) {
        throw new AggregateError(failures, failures.map((error) => String(error)).join("; "));
      }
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
