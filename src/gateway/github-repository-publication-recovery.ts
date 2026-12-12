import type { SessionGitHubPublicationResult } from "../../packages/gateway-protocol/src/schema/session-github-publication.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { redactToolPayloadText } from "../logging/redact.js";
import type { RepositoryGitHubPublicationRow } from "../state/github-publication-read.types.js";
import { decodeGitHubPublicationRequester } from "../state/github-publication-requester.js";
import { readGitHubPublicationInWorker } from "../state/github-publication-worker.js";
import { executeExistingOpenClawStateRead } from "../state/openclaw-state-db-readonly.js";
import { OpenClawStateLeaseAcquisitionError } from "../state/openclaw-state-lease-error.js";
import { createGitHubPublicationExecutionIdentity } from "./github-publication-execution-identity.js";
import {
  GitHubPublicationRecoveryPendingError,
  GitHubPublicationRequesterUnavailableError,
  gitHubPublicationNextAction,
} from "./github-publication-failure.js";
import { reconcileGitHubPublicationPullRequest } from "./github-publication-pull-requests.js";
import { projectGitHubPublicationResult } from "./github-publication-receipt.js";
import { restoreGitHubPublicationRequester } from "./github-publication-requester.js";
import {
  listRepositoryGitHubPublicationsAsync,
  readRepositoryGitHubPublicationInputAsync,
  deferRepositoryGitHubPublicationClaimsAsync,
  bindRepositoryGitHubPublicationCheckpointAsync,
  failStaleRepositoryGitHubPublicationAsync,
  type GitHubPublicationTransitionAuthority,
  type RepositoryGitHubPublicationExecutionAsync,
} from "./github-publication-store-async.js";
import {
  assertReceiptOwner,
  captureCheckpoint,
  type RepositoryDiskPublicationSource,
  prepareReceiptOwner,
  resolveReceiptOwner,
} from "./github-repository-publication-workspace.js";
import { matchesRepositoryGitHubPublicationClaim } from "./github-repository-publication.kernel.js";
import type {
  WorkerSessionPlacementStore,
  WorkerSessionTurnClaim,
} from "./worker-environments/placement-store.js";
import { SessionWorkspaceReservationBusyError } from "./worker-environments/placement-workspace-reservation.kernel.js";

export type GitHubRepositoryPublicationRecoveryBackoff = ReturnType<
  typeof createGitHubRepositoryPublicationRecoveryBackoff
>;

/** Backoff is process-local; the receipt age also bounds recovery across restarts. */
export function createGitHubRepositoryPublicationRecoveryBackoff() {
  const failures = new Map<
    string,
    { attempts: number; delayMs: number; retryAtMs: number; diagnostic: string }
  >();
  return {
    clear: () => failures.clear(),
    retain(requestIds: string[]) {
      const pending = new Set(requestIds);
      for (const requestId of failures.keys()) {
        if (!pending.has(requestId)) {
          failures.delete(requestId);
        }
      }
    },
    async run(
      row: { request_id: string; created_at_ms: number },
      operation: () => Promise<SessionGitHubPublicationResult | void | null>,
      settle: (result: SessionGitHubPublicationResult) => Promise<SessionGitHubPublicationResult>,
    ) {
      const requestId = row.request_id;
      const previous = failures.get(requestId);
      if (previous && performance.now() < previous.retryAtMs) {
        return;
      }
      const defer = (error: unknown) => {
        const delayMs = Math.min((previous?.delayMs ?? 30_000) * 2, 30 * 60_000);
        const deferred = {
          attempts: (previous?.attempts ?? 0) + 1,
          delayMs,
          retryAtMs: performance.now() + delayMs,
          diagnostic: redactToolPayloadText(formatErrorMessage(error)).slice(0, 2_048),
        };
        failures.set(requestId, deferred);
        return deferred;
      };
      let result: SessionGitHubPublicationResult | void = undefined;
      let failure: unknown;
      try {
        if ((previous?.attempts ?? 0) >= 3) {
          throw new Error(previous?.diagnostic);
        }
        const attempted = await operation();
        // A skipped attempt preserves prior failures; a healthy wait clears them.
        if (attempted === null) {
          return;
        }
        result = attempted;
        if (!result || (result.status !== "requested" && result.status !== "publishing")) {
          failures.delete(requestId);
          return result;
        }
        failure = result.message;
      } catch (error) {
        failure = error;
      }
      // Three failed attempts suffice for transient outages. An old receipt gets one
      // final attempt after restart, so frequent restarts cannot extend recovery forever.
      const deferred = defer(failure);
      if ((previous?.attempts ?? 0) >= 2 || Date.now() - row.created_at_ms >= 60 * 60_000) {
        // A failed settlement retries only the receipt write, never GitHub effects.
        deferred.attempts = 3;
        const settled = await settle({
          requestId,
          status: "failed",
          code: "unavailable",
          message: "GitHub publication recovery stopped with an unconfirmed outcome.",
          nextAction: gitHubPublicationNextAction(`Recovery stopped: ${deferred.diagnostic}`),
        });
        failures.delete(requestId);
        return settled;
      }
      if (!result) {
        throw failure;
      }
      return result;
    },
    describe(result: SessionGitHubPublicationResult): SessionGitHubPublicationResult {
      const failure = failures.get(result.requestId);
      return failure && (result.status === "requested" || result.status === "publishing")
        ? {
            ...result,
            message: `Retrying in ${Math.max(0, Math.ceil(Math.min(failure.delayMs, failure.retryAtMs - performance.now()) / 1_000))} seconds: ${failure.diagnostic}`,
          }
        : result;
    },
  };
}

export async function observeRepositoryGitHubPublication(params: {
  execution: RepositoryGitHubPublicationExecutionAsync;
  assertCustody: () => void;
  beforeRetry?: boolean;
}): Promise<SessionGitHubPublicationResult | undefined> {
  const { execution, assertCustody } = params;
  assertCustody();
  if (!execution.ownsExecution()) {
    throw new GitHubPublicationRecoveryPendingError(
      "GitHub publication execution custody changed during reconciliation.",
    );
  }
  const row = await readRepositoryGitHubPublicationInWorker(execution.row.request_id).catch(
    (cause: unknown) => {
      throw new GitHubPublicationRecoveryPendingError(
        "GitHub publication receipt is unavailable; retry recovery.",
        { cause },
      );
    },
  );
  assertCustody();
  if (!row || !execution.ownsExecution()) {
    throw new GitHubPublicationRecoveryPendingError(
      "GitHub publication execution custody changed during reconciliation.",
    );
  }
  const requester = decodeGitHubPublicationRequester(row.requester_authority_json);
  // Git objects may exist before last_effect; branch and PR dispatch always record it first.
  if (row.last_effect !== null || (!requester && row.head_commit !== null)) {
    if (
      !row.repository ||
      !row.push_repository ||
      !row.base_branch ||
      !row.head_commit ||
      !row.source_head_commit ||
      !row.workspace_tree
    ) {
      throw new GitHubPublicationRecoveryPendingError(
        "GitHub publication's recorded effects lack the facts needed for recovery; inspect the original target before requesting another publication.",
      );
    }
    const preparedOwner = await prepareReceiptOwner(row);
    using _ = { [Symbol.dispose]: () => preparedOwner.release() };

    assertCustody();
    const { assertCurrent, refreshIdentity } = createGitHubPublicationExecutionIdentity({
      row,
      validateAuthority: () => {
        assertCustody();
        return execution.ownsExecution();
      },
      assertWorkspace: () => {
        assertReceiptOwner(row, preparedOwner);
      },
    });
    let url: string | undefined;
    try {
      assertCurrent();
      const knownPullRequestUrls = await readKnownRepositoryGitHubPublicationPullRequestUrls(row);
      assertCurrent();
      url = await reconcileGitHubPublicationPullRequest({
        requestId: row.request_id,
        pushRepository: row.push_repository,
        repository: row.repository,
        pushOwner: row.push_repository.split("/")[0]!,
        branch: row.branch,
        baseBranch: row.base_branch,
        headCommit: row.head_commit,
        workspaceTree: row.workspace_tree,
        repositoryIntegration: true,
        readAcceptedRequestId: async (head) =>
          (await readRepositoryGitHubPublicationInputAsync(row, head))?.request_id,
        parentCommit: row.previous_head_commit ?? row.source_head_commit,
        marker: `<!-- openclaw-publication:${row.request_id} -->`,
        knownPullRequestUrls,
        beforeRetry: params.beforeRetry,
        refreshIdentity,
        assertCurrent,
        // Older writers could overwrite a prior PR phase with a ref observation.
        pushOnly:
          requester && row.last_effect === "push"
            ? row.effect_state === "observed" && row.pushed_head_commit === row.head_commit
              ? "observed"
              : "dispatched"
            : undefined,
        recordPushObserved: (headCommit) => execution.recordEffect("push", { headCommit }),
        recordObserved: (observedUrl) =>
          execution.recordEffect("pull_request", { url: observedUrl }),
      });
    } catch (observationError) {
      throw new GitHubPublicationRecoveryPendingError(
        "GitHub publication is unconfirmed; restore read access to the original target and retry recovery. Recorded effects are retained.",
        { cause: observationError },
      );
    }
    if (url) {
      return {
        requestId: row.request_id,
        status: "published",
        url,
        repository: row.repository,
        branch: row.branch,
        headCommit: row.head_commit,
      };
    }
  }
  return undefined;
}

export async function settleDeniedRepositoryGitHubPublication(params: {
  execution: RepositoryGitHubPublicationExecutionAsync;
  assertCustody: () => void;
  error: GitHubPublicationRequesterUnavailableError;
}): Promise<SessionGitHubPublicationResult> {
  const observed = await observeRepositoryGitHubPublication(params);
  return projectGitHubPublicationResult(
    await params.execution.complete(
      observed ?? {
        requestId: params.execution.row.request_id,
        status: "failed",
        ...params.error.failure,
        message: params.error.message,
      },
    ),
  );
}

export function createRepositoryGitHubPublicationRecovery(params: {
  placements: WorkerSessionPlacementStore;
  recovery?: GitHubRepositoryPublicationRecoveryBackoff;
  getCommittedRuntimeConfig: () => OpenClawConfig;
  disk?: RepositoryDiskPublicationSource;
  beginSharedRequest: (requestId: string) => Disposable | undefined;
  assertCurrent: () => void;
  execute: (
    row: RepositoryGitHubPublicationRow,
    assertCustody: () => void,
    recoveryResult?: SessionGitHubPublicationResult,
    captureOnly?: boolean,
  ) => Promise<SessionGitHubPublicationResult>;
}) {
  const { placements } = params;
  return {
    async prepareClaimWorkspace(claim: WorkerSessionTurnClaim): Promise<void> {
      const assertCurrent = () => {
        if (!placements.validateWorkspaceResultClaim(claim)) {
          throw new Error("GitHub publication lost its workspace result claim.");
        }
      };
      const pending = await listRepositoryGitHubPublicationsAsync({
        sessionId: claim.sessionId,
        ownerProfileId: null,
        pending: true,
      });
      const selected = pending.filter(
        (candidate) =>
          !candidate.checkpoint_ref &&
          (candidate.claim_id === null ||
            matchesRepositoryGitHubPublicationClaim(candidate, claim)),
      );
      for (const row of selected) {
        try {
          await placements.prepareWorkspaceResultClaim(claim);
          const requester = await restoreGitHubPublicationRequester(
            row.requester_authority_json,
            { sessionKey: row.session_key, agentId: row.agent_id },
            params.getCommittedRuntimeConfig,
          );
          try {
            const assertPreparation = () => {
              params.assertCurrent();
              assertCurrent();
              requester.assertCurrent();
            };
            const authority: GitHubPublicationTransitionAuthority = {
              assertAction() {
                params.assertCurrent();
                assertCurrent();
                requester.signal.throwIfAborted();
              },
              assertCustody() {
                params.assertCurrent();
                assertCurrent();
              },
              prepareSource: () =>
                requester.prepareSource({
                  agentId: row.agent_id,
                  sessionKey: row.session_key,
                  sessionId: row.session_id,
                  lifecycleRevision: row.session_lifecycle_revision,
                  repositoryWorkspaceId: row.workspace_id,
                  repositoryBranch: row.branch,
                }),
            };
            await captureCheckpoint(
              row,
              assertPreparation,
              async (facts, prepared) => {
                await bindRepositoryGitHubPublicationCheckpointAsync(
                  row,
                  facts,
                  prepared.authority,
                );
              },
              authority,
              params.disk && {
                ...params.disk,
                captureRequestIds: selected.map((entry) => entry.request_id),
              },
            );
          } finally {
            requester.release();
          }
        } catch (error) {
          if (!(error instanceof GitHubPublicationRequesterUnavailableError)) {
            throw error;
          }
          // The accepted-result processor settles this request under its own
          // exclusion; a closed requester must not block other checkpoint owners.
        }
      }
    },
    async resumeSessionRequests(isStopping?: () => boolean): Promise<void> {
      if (isStopping?.()) {
        return;
      }
      const failures: Error[] = [];
      const rows = await listRepositoryGitHubPublicationsAsync({
        ownerProfileId: null,
        pending: true,
      });
      params.recovery?.retain(rows.map((row) => row.request_id));
      if (isStopping?.()) {
        return;
      }
      const currentPlacements = await placements.getManyAsync(rows.map((row) => row.session_id));
      for (let row of rows) {
        if (isStopping?.()) {
          break;
        }
        try {
          if (currentPlacements.get(row.session_id)?.turnClaim) {
            continue;
          }
          using operation = params.beginSharedRequest(row.request_id);
          if (!operation) {
            continue;
          }
          const execute = async () => {
            try {
              if (!row.checkpoint_ref) {
                await placements.withRepositoryWorkspaceReservation(
                  { sessionId: row.session_id, sessionKey: row.session_key, agentId: row.agent_id },
                  (assertCurrent) => params.execute(row, assertCurrent, undefined, true),
                );
                const captured = await readRepositoryGitHubPublicationInWorker(row.request_id);
                params.assertCurrent();
                if (
                  !captured ||
                  !captured.checkpoint_ref ||
                  captured.status === "failed" ||
                  captured.status === "published"
                ) {
                  // Execution validates the requester before an ordinary first-checkpoint wait.
                  return undefined;
                }
                row = captured;
              }
              // Release editing admission before private Git integration or worker recovery.
              await placements.withRepositoryWorkspaceReservation(
                { sessionId: row.session_id, sessionKey: row.session_key, agentId: row.agent_id },
                async (assertCurrent) => assertCurrent(),
              );
              return await placements.withWorkspaceExclusion(
                row.session_id,
                async (assertCurrent) => {
                  const preparedOwner = await prepareReceiptOwner(row);
                  using _ = { [Symbol.dispose]: () => preparedOwner.release() };
                  assertCurrent();
                  const owner = resolveReceiptOwner(row, preparedOwner);
                  if (!owner) {
                    // Keep the exclusion through settlement; retirement needs only owner custody.
                    await failStaleRepositoryGitHubPublicationAsync(row, params.assertCurrent);
                    return undefined;
                  }
                  return await params.execute(row, assertCurrent);
                },
              );
            } catch (error) {
              // Busy workspaces have not made a failed recovery attempt.
              if (isWorkspaceReservationBusy(error)) {
                return null;
              }
              throw error;
            }
          };
          if (params.recovery) {
            await params.recovery.run(row, execute, (result) =>
              placements.withWorkspaceExclusion(row.session_id, async (assertCurrent) => {
                // Capture/attempt custody has ended; settle the current receipt without recapture.
                const current = await readRepositoryGitHubPublicationInWorker(row.request_id);
                assertCurrent();
                if (!current) {
                  throw new Error("GitHub repository publication receipt is unavailable.");
                }
                return params.execute(current, assertCurrent, result);
              }),
            );
          } else {
            await execute();
          }
        } catch (error) {
          if (isWorkspaceReservationBusy(error)) {
            continue;
          }
          failures.push(
            new Error(`Publication ${row.request_id}: ${formatErrorMessage(error)}`, {
              cause: error,
            }),
          );
        }
      }
      // One temporarily blocked session must not starve unrelated receipts; hard
      // failures still reach the runtime's warning after every eligible owner runs.
      if (failures.length > 0) {
        throw new AggregateError(failures, failures.map((error) => error.message).join("; "));
      }
    },
    async deferOrphanedRequestsAsync(): Promise<void> {
      const pending = await listRepositoryGitHubPublicationsAsync({
        ownerProfileId: null,
        pending: true,
      });
      if (pending.length === 0) {
        return;
      }
      await deferRepositoryGitHubPublicationClaimsAsync({ kind: "orphaned" }, params.assertCurrent);
    },
  };
}

function isWorkspaceReservationBusy(error: unknown): boolean {
  return (
    error instanceof SessionWorkspaceReservationBusyError ||
    (error instanceof OpenClawStateLeaseAcquisitionError && error.outcome.kind === "held")
  );
}

async function readRepositoryGitHubPublicationInWorker(
  requestId: string,
): Promise<RepositoryGitHubPublicationRow | undefined> {
  const result = await readGitHubPublicationInWorker({
    type: "githubPublications.repositoryRead",
    input: { requestId },
  });
  if (result?.type !== "githubPublications.repositoryRead") {
    throw new Error("GitHub repository publication receipt is unavailable.");
  }
  return result.row;
}

async function readKnownRepositoryGitHubPublicationPullRequestUrls(
  row: RepositoryGitHubPublicationRow,
): Promise<string[]> {
  const {
    workspace_id,
    push_repository,
    repository,
    branch,
    base_branch,
    identity_account_id,
    pull_request_url,
  } = row;
  const result = await executeExistingOpenClawStateRead(
    {},
    {
      type: "githubRepository.knownPullRequestUrls",
      input: {
        workspace_id,
        push_repository,
        repository,
        branch,
        base_branch,
        identity_account_id,
        pull_request_url,
      },
    },
    { current: true },
  );
  if (!result) {
    throw new Error("GitHub repository publication receipt history is unavailable.");
  }
  return result.urls;
}
