import type { SessionGitHubPublicationResult } from "../../packages/gateway-protocol/src/schema/session-github-publication.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import type { RepositoryGitHubPublicationRow } from "../state/github-publication-read.types.js";
import { readGitHubPublicationInWorker } from "../state/github-publication-worker.js";
import { OpenClawStateLeaseAcquisitionError } from "../state/openclaw-state-lease-error.js";
import { GitHubPublicationRequesterUnavailableError } from "./github-publication-failure.js";
import { admitGitHubPublicationRequester } from "./github-publication-requester.js";
import {
  listRepositoryGitHubPublicationsAsync,
  deferRepositoryGitHubPublicationClaimsAsync,
  bindRepositoryGitHubPublicationCheckpointAsync,
  failStaleRepositoryGitHubPublicationAsync,
  type GitHubPublicationTransitionAuthority,
} from "./github-publication-store-async.js";
import {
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

/** On restart, pending rows run again from the start; every publication step is repeatable. */
export function createRepositoryGitHubPublicationRecovery(params: {
  placements: WorkerSessionPlacementStore;
  getCommittedRuntimeConfig: () => OpenClawConfig;
  disk?: RepositoryDiskPublicationSource;
  beginSharedRequest: (requestId: string) => Disposable | undefined;
  assertCurrent: () => void;
  execute: (
    row: RepositoryGitHubPublicationRow,
    assertCustody: () => void,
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
          const { requester, release } = await admitGitHubPublicationRequester(
            { sessionKey: row.session_key, agentId: row.agent_id },
            {
              stored: row.requester_authority_json,
              getCommittedRuntimeConfig: params.getCommittedRuntimeConfig,
            },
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
            release();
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
          // A receipt whose session was archived, reset or moved settles as session_changed.
          const executeOwned = async (assertCurrent: () => void, captureOnly?: boolean) => {
            const preparedOwner = await prepareReceiptOwner(row);
            using _ = { [Symbol.dispose]: () => preparedOwner.release() };
            assertCurrent();
            if (!resolveReceiptOwner(row, preparedOwner)) {
              await failStaleRepositoryGitHubPublicationAsync(row, params.assertCurrent);
              return undefined;
            }
            return await params.execute(row, assertCurrent, captureOnly);
          };
          const execute = async () => {
            try {
              if (!row.checkpoint_ref) {
                await placements.withRepositoryWorkspaceReservation(
                  { sessionId: row.session_id, sessionKey: row.session_key, agentId: row.agent_id },
                  (assertCurrent) => executeOwned(assertCurrent, true),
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
              // Keep the exclusion through settlement; retirement needs only owner custody.
              return await placements.withWorkspaceExclusion(row.session_id, (assertCurrent) =>
                executeOwned(assertCurrent),
              );
            } catch (error) {
              // Busy workspaces have not made a failed recovery attempt.
              if (isWorkspaceReservationBusy(error)) {
                return null;
              }
              throw error;
            }
          };
          await execute();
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
