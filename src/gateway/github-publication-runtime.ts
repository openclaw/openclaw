import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { isMemoryPressureHigh } from "../infra/host-memory.js";
import { settlesWithin } from "../shared/settle-within.js";
import { githubPublicationReceipts } from "../state/github-publication-receipts.js";
import { createGitHubPublicationWorkerScope } from "../state/github-publication-worker.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import {
  listRepositoryGitHubPublicationsAsync,
  listSharedGitHubPublicationsAsync,
  requirePersonalGitHubPublicationConfirmationAsync,
} from "./github-publication-store-async.js";
import { reportGitHubPublicationTranscript } from "./github-publication-transcript.js";
import { createGitHubPublicationCoordinator } from "./github-publication.js";
import type {
  WorkerSessionPlacementStore,
  WorkerSessionTurnClaim,
} from "./worker-environments/placement-store.js";

const MAX_SHARED_RECOVERIES = 4;
const SHARED_RECOVERY_WAIT_MS = 10_000;

export function createGitHubPublicationRuntime(params: {
  placements: WorkerSessionPlacementStore;
  environments?: Parameters<typeof createGitHubPublicationCoordinator>[0]["environments"];
  getCommittedRuntimeConfig: () => OpenClawConfig;
  loadSessionRuntime: Parameters<typeof reportGitHubPublicationTranscript>[0];
  warn: (message: string) => void;
}) {
  const context = captureOpenClawStateWorkerContext();
  const scope = createGitHubPublicationWorkerScope(context);
  const recovering = new Set<Promise<unknown>>();
  let closing = false;
  const waitForSharedRecovery = async (start: () => Promise<unknown>) => {
    if (closing || recovering.size >= MAX_SHARED_RECOVERIES) {
      return false;
    }
    const execution = start();
    recovering.add(execution);
    const release = () => recovering.delete(execution);
    void execution.then(release, release);
    const settled = await settlesWithin(execution, SHARED_RECOVERY_WAIT_MS);
    if (!settled) {
      void execution.catch((error: unknown) => {
        params.warn(`GitHub publication recovery deferred: ${formatErrorMessage(error)}`);
      });
    }
    return settled;
  };
  const pendingRequests = new Set<string>();
  let pendingKnown = false;
  let reconcileNeeded = true;
  let loadingUpdates: Map<string, boolean> | undefined;
  const updatePending = (key: string, pending: boolean) => {
    if (pending) {
      pendingRequests.add(key);
    } else {
      pendingRequests.delete(key);
    }
    loadingUpdates?.set(key, pending);
  };
  const stopFacts = githubPublicationReceipts.subscribeFacts((change) => {
    if (change.kind === "unknown" && change.identity === context.admission.identity.key) {
      pendingKnown = false;
      reconcileNeeded = true;
    }
    if (
      change.kind !== "committed" ||
      change.receipt.source.identity !== context.admission.identity.key
    ) {
      return;
    }
    for (const [key, fact] of change.receipt.facts) {
      if (fact.kind === "unknown") {
        pendingKnown = false;
        reconcileNeeded = true;
      } else if (fact.kind === "absent") {
        updatePending(key, false);
      } else if (fact.kind === "postimage" && "status" in fact.value) {
        const row = fact.value;
        updatePending(
          key,
          ((row.status === "requested" || row.status === "publishing") &&
            row.identity_source !== "personal") ||
            ((row.status === "published" || row.status === "failed") &&
              row.reported_at_ms === null),
        );
        reconcileNeeded = true;
      }
    }
  });
  const loadPendingRequests = async () => {
    const updates = new Map<string, boolean>();
    loadingUpdates = updates;
    pendingKnown = true;
    try {
      // Read serially so startup can reuse the same state-reader worker.
      const shared = await listSharedGitHubPublicationsAsync({ pending: true });
      const repository = await listRepositoryGitHubPublicationsAsync({
        ownerProfileId: null,
        pending: true,
      });
      pendingRequests.clear();
      for (const row of shared) {
        pendingRequests.add(JSON.stringify(["shared", row.request_id]));
      }
      for (const row of repository) {
        pendingRequests.add(JSON.stringify(["repository", row.request_id]));
      }
      // Receipts committed while the startup snapshot loaded take precedence over that snapshot.
      for (const [key, pending] of updates) {
        updatePending(key, pending);
      }
      // This invocation can skip empty recovery only until a receipt changes the loaded facts.
      return (kind: "shared" | "repository") =>
        (kind === "shared" ? shared : repository).length === 0 &&
        updates.size === 0 &&
        pendingKnown;
    } catch (error) {
      pendingKnown = false;
      throw error;
    }
  };
  const coordinator = createGitHubPublicationCoordinator({
    ...params,
    assertCurrent: scope.assertCurrent,
    signal: scope.signal,
  });
  const ready = requirePersonalGitHubPublicationConfirmationAsync(
    params.placements.workspaceResultInstanceId(),
    scope.assertCurrent,
  );
  // Startup and every runtime operation join the same failure; avoid an unhandled early rejection.
  void ready.catch(() => {});
  const reportDeferred = async (
    publication: Parameters<typeof reportGitHubPublicationTranscript>[2],
  ) => {
    try {
      await reportGitHubPublicationTranscript(params.loadSessionRuntime, coordinator, publication);
      return true;
    } catch (error) {
      params.warn(
        `GitHub publication result reporting deferred for ${publication.sessionId}: ${formatErrorMessage(error)}`,
      );
      return false;
    }
  };
  const prepareAcceptedWorkspacePublication = async (claim: WorkerSessionTurnClaim) => {
    await ready;
    try {
      await coordinator.prepareClaimWorkspace(claim);
    } catch {
      await coordinator.deferClaimPreparationAsync(claim);
    }
  };
  const publishAcceptedWorkspace = async (claim: WorkerSessionTurnClaim) => {
    await ready;
    // The accepted snapshot is durable before this handoff. Release its claim binding
    // through the existing writer; the lifecycle sweep publishes after workspace
    // settlement, including after a restart, without holding settlement on network I/O.
    await coordinator.deferClaimPreparationAsync(claim);
    reconcileNeeded = true;
  };
  const reconcilePublications = async (isStopping?: () => boolean) => {
    const isPaused = () => closing || isStopping?.() || isMemoryPressureHigh();
    if (isPaused()) {
      return;
    }
    await ready;
    if (isPaused()) {
      return;
    }
    try {
      const isPendingEmpty = !pendingKnown ? await loadPendingRequests() : undefined;
      if (isPaused()) {
        return;
      }
      if (!reconcileNeeded && pendingRequests.size === 0) {
        return;
      }
      reconcileNeeded = false;
      try {
        await coordinator.deferOrphanedRequestsAsync(isPendingEmpty);
        if (!isPaused()) {
          await coordinator.resumeSessionRequests(
            isPaused,
            isPendingEmpty,
            undefined,
            waitForSharedRecovery,
          );
        }
      } catch (error) {
        reconcileNeeded = true;
        params.warn(`GitHub publication recovery deferred: ${formatErrorMessage(error)}`);
      }
      if (isPaused()) {
        reconcileNeeded = true;
        return;
      }
      try {
        for (const publication of await coordinator.listUnreportedResultsAsync()) {
          if (isPaused()) {
            reconcileNeeded = true;
            break;
          }
          if (!(await reportDeferred(publication))) {
            reconcileNeeded = true;
          }
        }
      } catch (error) {
        reconcileNeeded = true;
        throw error;
      }
    } finally {
      loadingUpdates = undefined;
    }
  };
  return {
    ready,
    close: async () => {
      closing = true;
      stopFacts();
      await Promise.allSettled(recovering);
      return scope.close();
    },
    coordinator,
    prepareAcceptedWorkspacePublication,
    publishAcceptedWorkspace,
    reconcilePublications,
  };
}
