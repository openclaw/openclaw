import { randomUUID } from "node:crypto";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import type {
  GitHubPublicationPublisher,
  SessionGitHubPublicationResult,
  SessionGitHubPublishParams,
  SessionGitHubStatusResult,
} from "../../packages/gateway-protocol/src/schema/session-github-publication.js";
import { resolveGitHubHost } from "../agents/github-host-runtime.js";
import { formatErrorMessage } from "../infra/errors.js";
import { LruCache } from "../infra/lru-cache.js";
import type { GitHubPublicationRow as PublicationRow } from "../state/github-publication-read.types.js";
import { deriveGitHubPublicationTaskId } from "../state/github-publication-requester.js";
import {
  assertExpectedSharedGitHubPublisher,
  prepareCurrentGitHubPublicationIdentity,
  prepareGitHubPublicationSession,
  readGitHubPublicationWorktreeOwner,
} from "./github-publication-availability.js";
import { bindNamedGitHubPublication, parsePullRequestUrl } from "./github-publication-inspect.js";
import {
  digestGitHubPublicationRequest as digestRequest,
  projectGitHubPublicationResult as publicationResult,
} from "./github-publication-receipt.js";
import { insertGitHubPublicationRequestAsync } from "./github-publication-request-async.js";
import {
  isGitHubPublicationRequesterV2,
  type GitHubPublicationRequester,
  type GitHubPublicationRequesterV2,
} from "./github-publication-requester.js";
import type { PublicationSessionIdentity } from "./github-publication-session.types.js";
import { readSharedGitHubPublication } from "./github-publication-shared-read.js";
import { bindGitHubPublicationSourceLifetime } from "./github-publication-source.js";
import {
  deferGitHubPublicationRequestsAsync,
  listSharedGitHubPublicationsAsync,
  listUnreportedPersonalGitHubPublicationsAsync,
  readGitHubPublicationRequestAsync,
} from "./github-publication-store-async.js";
import { projectWorkerSessionTurnClaim } from "./worker-environments/placement-record.js";
import type {
  WorkerSessionPlacementStore,
  WorkerSessionTurnClaim,
} from "./worker-environments/placement-store.js";

/** @deprecated Use GitHubPublicationClaimRequestV2; final compatibility day: 2026-12-31; removal in the first January 2027 stable release. */
export type GitHubPublicationClaimRequest = {
  claim: WorkerSessionTurnClaim;
  sessionKey: string;
  agentId: string;
  idempotencyKey: string;
  title?: string;
  body?: string;
  draft?: boolean;
  requester: GitHubPublicationRequester;
  expectedPublisher?: GitHubPublicationPublisher;
};

/** @deprecated Use GitHubPublicationSessionRequestV2; final compatibility day: 2026-12-31; removal in the first January 2027 stable release. */
export type GitHubPublicationSessionRequest = SessionGitHubPublishParams & {
  agentId: string;
  expectedRunId?: string;
  requester: GitHubPublicationRequester;
};

export type GitHubPublicationClaimRequestV2 = Omit<GitHubPublicationClaimRequest, "requester"> & {
  pullRequestUrl?: string;
  requester: GitHubPublicationRequesterV2;
};
export type GitHubPublicationSessionRequestV2 = Omit<
  GitHubPublicationSessionRequest,
  "requester"
> & { requester: GitHubPublicationRequesterV2 };

export function exactClaimForPlacement(
  placement: NonNullable<ReturnType<WorkerSessionPlacementStore["get"]>>,
): WorkerSessionTurnClaim | undefined {
  const claim = placement.turnClaim;
  if (claim?.owner !== "local") {
    return projectWorkerSessionTurnClaim(placement);
  }
  return {
    sessionId: placement.sessionId,
    claimId: claim.claimId,
    runId: claim.runId,
    placementGeneration: claim.generation,
    owner: {
      kind: "local",
      ...(placement.environmentId ? { environmentId: placement.environmentId } : {}),
      ...(placement.activeOwnerEpoch !== null ? { ownerEpoch: placement.activeOwnerEpoch } : {}),
    },
  };
}

export function createGitHubPublicationCoordinatorMethods(params: {
  placements: WorkerSessionPlacementStore;
  assertCurrent: () => void;
  requestForClaimV2: (
    request: GitHubPublicationClaimRequestV2,
  ) => Promise<SessionGitHubPublicationResult>;
  getCommittedRuntimeConfig: () => import("../config/types.openclaw.js").OpenClawConfig;
  signal: AbortSignal;
  processRow: (
    row: PublicationRow,
    admittedRequester?: GitHubPublicationRequesterV2,
  ) => Promise<SessionGitHubPublicationResult>;
  recordRequestingRun: (requestId: string, runId: string) => void;
}) {
  const { processRow } = params;
  const recoveryLimit = 2;
  const recovering = new Map<string, Map<string, PublicationRow[]>>();
  const warned = new LruCache<string>(128);
  let scanning: Set<string> | undefined;
  const requestForSession = async (
    input: GitHubPublicationSessionRequestV2,
  ): Promise<SessionGitHubPublicationResult> => {
    if (input.selection && input.selection.source !== "shared") {
      throw new Error("My GitHub publication requires direct personal authorization.");
    }
    if (!input.sessionKey) {
      throw new Error("GitHub publication requires an authoritative session.");
    }
    const expected = input.selection?.expected;
    const processDuringRun = async (row: PublicationRow) => {
      if (input.expectedRunId) {
        params.recordRequestingRun(row.request_id, input.expectedRunId);
      }
      return await processRow(row, input.requester);
    };
    using selected = await prepareGitHubPublicationSession(input.sessionKey, {
      cfg: params.getCommittedRuntimeConfig(),
      agentId: input.agentId,
      fields: ["sessionId", "lifecycleRevision", "archivedAt", "repositoryWorkspaceId"],
    });
    const loaded = selected.loaded;
    const sessionId = loaded.entry?.sessionId;
    if (!sessionId) {
      throw new Error("GitHub publication session changed.");
    }
    const host = resolveGitHubHost();
    const requested =
      input.pullRequestUrl === undefined
        ? undefined
        : parsePullRequestUrl(input.pullRequestUrl, host);
    const pullRequestUrl = requested
      ? `https://${host}/${requested.repository}/pull/${requested.number}`
      : undefined;
    const placement = await params.placements.getAsync(sessionId);
    const claim = placement ? exactClaimForPlacement(placement) : undefined;
    const requestingClaim =
      claim && input.expectedRunId && claim.runId === input.expectedRunId ? claim : undefined;
    if (requestingClaim) {
      const accepted = await params.requestForClaimV2({
        expectedPublisher: expected,
        pullRequestUrl,
        claim: requestingClaim,
        sessionKey: loaded.canonicalKey,
        agentId: input.agentId,
        idempotencyKey: input.idempotencyKey,
        requester: input.requester,
        ...(input.title ? { title: input.title } : {}),
        ...(input.body ? { body: input.body } : {}),
        ...(input.draft !== undefined ? { draft: input.draft } : {}),
      });
      if (placement?.state !== "local") {
        return accepted;
      }
      const row = await readGitHubPublicationRequestAsync({ requestId: accepted.requestId });
      if (!row) {
        throw new Error("GitHub publication request disappeared.");
      }
      return await processDuringRun(row);
    }
    if (claim && placement?.state === "local") {
      throw new Error(
        input.expectedRunId
          ? "GitHub publication run identity changed."
          : "GitHub publication cannot join another active session turn.",
      );
    }
    const existing = await readGitHubPublicationRequestAsync({
      sessionId,
      idempotencyKey: input.idempotencyKey,
    });
    if (!existing && pullRequestUrl) {
      const identity = await prepareCurrentGitHubPublicationIdentity(input.agentId);
      assertExpectedSharedGitHubPublisher(
        expected,
        { source: identity.source, ...identity.account },
        { idempotencyKey: input.idempotencyKey, hasRequest: () => false },
      );
      await bindNamedGitHubPublication({
        pullRequestUrl,
        session: { agentId: input.agentId, sessionKey: loaded.canonicalKey, sessionId },
        requester: input.requester,
        identity,
        assertCurrent: () => {
          params.assertCurrent();
          params.signal.throwIfAborted();
          selected.readCurrent();
        },
      });
    }
    using owner = await readGitHubPublicationWorktreeOwner({
      allowExistingPullRequest: true,
      sessionId,
      sessionKey: input.sessionKey,
      agentId: input.agentId,
    });
    const { worktree } = owner;
    const requestDigest = digestRequest({
      sessionId,
      idempotencyKey: input.idempotencyKey,
      title: input.title,
      body: input.body,
      pullRequestUrl,
      draft:
        existing && existing.draft == null && input.draft === undefined
          ? undefined
          : (input.draft ?? false),
    });
    if (existing) {
      if (
        existing.request_digest !== requestDigest ||
        existing.worktree_id !== worktree.id ||
        (existing.status !== "published" &&
          existing.status !== "failed" &&
          existing.branch !== owner.publicationBranch)
      ) {
        throw new Error("GitHub publication idempotency key was reused.");
      }
      if (existing.status === "published" || existing.status === "failed") {
        const result = publicationResult(existing);
        assertExpectedSharedGitHubPublisher(expected, result.publisher!);
        return result;
      }
    }
    const identity = await prepareCurrentGitHubPublicationIdentity(input.agentId);
    assertExpectedSharedGitHubPublisher(
      expected,
      { source: identity.source, ...identity.account },
      existing ? undefined : { idempotencyKey: input.idempotencyKey, hasRequest: () => false },
    );
    const lifecycleRevision = loaded.entry?.lifecycleRevision ?? null;
    const source = await input.requester.prepareSource({
      agentId: input.agentId,
      sessionKey: loaded.canonicalKey,
      sessionId,
      lifecycleRevision,
      worktreeId: worktree.id,
    });
    let row: PublicationRow;
    try {
      bindGitHubPublicationSourceLifetime(source, params.signal);
      row = await insertGitHubPublicationRequestAsync(
        {
          request: {
            sessionKey: loaded.canonicalKey,
            agentId: input.agentId,
            idempotencyKey: input.idempotencyKey,
            title: input.title,
            body: input.body,
            draft: input.draft ?? false,
          },
          requestId: input.requester.snapshot.origin
            ? deriveGitHubPublicationTaskId(input.requester.snapshot.origin, input.idempotencyKey)
            : randomUUID(),
          requestDigest,
          now: Date.now(),
          identity: {
            source: identity.source,
            profileId: identity.profileId,
            account: identity.account,
          },
          worktree: {
            id: worktree.id,
            repoFingerprint: worktree.repoFingerprint,
            branch: owner.publicationBranch,
          },
          sessionId,
          lifecycleRevision,
          requester: input.requester.snapshot,
        },
        source,
      );
    } finally {
      await source.release();
    }
    return placement && placement.state !== "local"
      ? publicationResult(row)
      : await processDuringRun(row);
  };

  return {
    requestForSessionV2: (input: GitHubPublicationSessionRequestV2) => {
      if (!isGitHubPublicationRequesterV2(input.requester)) {
        throw new Error("GitHub publication requires a host-prepared V2 requester.");
      }
      params.assertCurrent();
      return requestForSession(input);
    },

    async resumeSessionRequests(
      isStopping?: () => boolean,
      onFailure?: (error: Error) => void,
    ): Promise<void> {
      const paused = () => params.signal.aborted || isStopping?.();
      if (scanning || recovering.size >= recoveryLimit || paused()) {
        return;
      }
      const busy = new Set(recovering.keys());
      scanning = busy;
      const queues = new Map<string, PublicationRow[]>();
      try {
        const rows = await listSharedGitHubPublicationsAsync({
          pending: true,
        });
        if (paused() || rows.length === 0) {
          return;
        }
        const awaitingResults = new Set(
          (await params.placements.listPendingWorkspaceResultsAsync()).map(
            (result) => result.sessionId,
          ),
        );
        const placements = await params.placements.getManyAsync(rows.map((row) => row.session_id));
        for (const row of rows) {
          if (
            busy.has(row.worktree_id) ||
            row.claim_id !== null ||
            awaitingResults.has(row.session_id) ||
            placements.get(row.session_id)?.turnClaim
          ) {
            // A session rollover can retain the worktree. Only drain its eligible prefix.
            busy.add(row.worktree_id);
            continue;
          }
          const queue = queues.get(row.worktree_id) ?? [];
          queue.push(row);
          queues.set(row.worktree_id, queue);
        }
      } finally {
        scanning = undefined;
      }
      const failures: Error[] = [];
      const pending = queues.entries();
      const drain = async () => {
        for (const [worktree, queue] of pending) {
          // Claim only at dispatch. Invalidate competing snapshots even if this
          // queue finishes before an older iterator reaches the same worktree.
          scanning?.add(worktree);
          for (const other of recovering.values()) {
            other.delete(worktree);
          }
          recovering.set(worktree, queues);
          try {
            for (const row of queue) {
              if (paused()) {
                return;
              }
              try {
                await processRow(row);
                warned.delete(row.request_id);
              } catch (error) {
                const failure = new Error(
                  `Publication ${row.request_id}: ${formatErrorMessage(error)}`,
                  { cause: error },
                );
                if (!onFailure) {
                  failures.push(failure);
                } else {
                  // Scheduled sweeps may outlive a tick. Don't retain errors behind another lane.
                  const digest = sha256Hex(failure.message);
                  if (warned.get(row.request_id) !== digest) {
                    warned.set(row.request_id, digest);
                    onFailure(failure);
                  }
                }
                break;
              }
            }
          } finally {
            recovering.delete(worktree);
          }
        }
      };
      await Promise.all(Array.from({ length: recoveryLimit - recovering.size }, drain));
      if (failures.length > 0) {
        throw new AggregateError(failures, failures.map((error) => error.message).join("; "));
      }
    },

    async deferOrphanedRequestsAsync(): Promise<void> {
      await deferGitHubPublicationRequestsAsync({ kind: "orphaned" }, params.assertCurrent);
    },

    async listUnreportedResultsAsync() {
      const personal = await listUnreportedPersonalGitHubPublicationsAsync();
      const shared = await listSharedGitHubPublicationsAsync({ pending: false, unreported: true });
      return [
        ...personal,
        ...shared.map((row) => ({
          sessionId: row.session_id,
          sessionKey: row.session_key,
          agentId: row.agent_id,
          result: publicationResult(row),
        })),
      ];
    },

    async sharedStatus(
      session: PublicationSessionIdentity,
      requestId: string,
    ): Promise<SessionGitHubStatusResult | undefined> {
      const row = await readSharedGitHubPublication(session, { requestId });
      return row ? { result: publicationResult(row), confirmation: null } : undefined;
    },

    async latestPublishedShared(
      session: PublicationSessionIdentity,
      preparedRead: Parameters<typeof readSharedGitHubPublication>[2],
    ): Promise<SessionGitHubStatusResult | null> {
      const row = await readSharedGitHubPublication(session, { status: "published" }, preparedRead);
      return row ? { result: publicationResult(row), confirmation: null } : null;
    },

    async latestShared(
      session: PublicationSessionIdentity,
      idempotencyKey?: string,
      preparedRead?: Parameters<typeof readSharedGitHubPublication>[2],
    ): Promise<SessionGitHubStatusResult | null> {
      const row = await readSharedGitHubPublication(session, { idempotencyKey }, preparedRead);
      return row ? { result: publicationResult(row), confirmation: null } : null;
    },

    async readAsync(requestId: string): Promise<SessionGitHubPublicationResult | undefined> {
      const row = await readGitHubPublicationRequestAsync({ requestId });
      return row ? publicationResult(row) : undefined;
    },
  };
}
