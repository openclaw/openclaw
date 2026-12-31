import { isDeepStrictEqual } from "node:util";
import { worktreeRegistryPublication } from "../agents/worktrees/registry-publication.js";
import { isInternalSessionEffectsKey } from "../config/sessions/internal-session-key.js";
import { readSessionEntriesFromStoreInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { captureSessionEntryMetadataRead } from "../config/sessions/session-entry-source-authority.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import type { SharedGitHubPublicationReadInput } from "../state/github-publication-read.types.js";
import { githubPublicationReceipts } from "../state/github-publication-receipts.js";
import { registerOpenClawStateDatabaseLifecycleListener } from "../state/openclaw-state-db-cache.js";
import {
  executeExistingOpenClawStateRead,
  withArtifactPreservingStateReads,
} from "../state/openclaw-state-db-readonly.js";
import { captureOpenClawStateReadWorkerContext } from "../state/openclaw-state-worker-context.js";
import { repositoryWorkspacePublication } from "../state/session-repository-workspaces.receipts.js";
import { prepareGitHubPublicationSession } from "./github-publication-availability.js";
import { GitHubPublicationSessionChangedError } from "./github-publication-failure.js";
import type { PublicationSessionIdentity } from "./github-publication-session.types.js";

type SharedGitHubPublicationSelector = SharedGitHubPublicationReadInput["selector"];
type SharedObservation = {
  type: "githubPublications.sharedObservation";
  input: SharedGitHubPublicationReadInput;
};
const pendingObservations = new Map<
  string,
  ReturnType<typeof executeExistingOpenClawStateRead<SharedObservation>>
>();
githubPublicationReceipts.subscribeFacts(() => pendingObservations.clear());
worktreeRegistryPublication.subscribeFacts(() => pendingObservations.clear());
repositoryWorkspacePublication.subscribeFacts(() => pendingObservations.clear());
registerOpenClawStateDatabaseLifecycleListener(() => pendingObservations.clear());
sessionChanges.subscribeFacts(() => pendingObservations.clear());

function workspaceSelection(
  entry: Pick<
    SessionEntry,
    "archivedAt" | "repositoryWorkspaceId" | "lifecycleRevision" | "worktree"
  >,
): SharedGitHubPublicationReadInput["entry"] {
  return {
    archivedAt: entry.archivedAt,
    repositoryWorkspaceId: entry.repositoryWorkspaceId,
    lifecycleRevision: entry.lifecycleRevision,
    ...(entry.worktree
      ? {
          worktree: {
            id: entry.worktree.id,
            branch: entry.worktree.branch,
            repoRoot: entry.worktree.repoRoot,
            githubPullRequest: entry.worktree.githubPullRequest,
          },
        }
      : {}),
  };
}

export async function readSharedGitHubPublication(
  inputSession: PublicationSessionIdentity,
  selector: SharedGitHubPublicationSelector,
  preparedRead?: Awaited<ReturnType<typeof prepareGitHubPublicationSession>>["readCurrent"],
) {
  const session = { ...inputSession };
  const capturedSelector = { ...selector };
  let workspaceIndependent = false;
  const memory = captureSessionEntryMetadataRead(session, () => {});
  const context = captureOpenClawStateReadWorkerContext();
  const observe = async (entry: SessionEntry, storePath: string) => {
    const input: SharedGitHubPublicationReadInput = {
      session,
      selector: capturedSelector,
      entry: workspaceSelection(entry),
    };
    const key =
      memory || context.maintenanceScope
        ? undefined
        : JSON.stringify([context.admission.identity.key, input]);
    let pending = key ? pendingObservations.get(key) : undefined;
    if (!pending) {
      pending = withArtifactPreservingStateReads(async () => {
        for (;;) {
          const result = await executeExistingOpenClawStateRead(
            { path: context.admission.databasePath, env: context.environment },
            { type: "githubPublications.sharedObservation", input },
            { live: true, context },
          );
          if (!result || !("candidateKeys" in result) || !result.candidateKeys) {
            return result;
          }
          context.admission.assertCurrent();
          const { entries } = await readSessionEntriesFromStoreInWorker({
            agentId: session.agentId,
            storePath,
            sessionKeys: result.candidateKeys,
            projection: "list",
          });
          input.originSources ??= {};
          input.originSources[result.kind] = entries.flatMap(({ sessionKey, entry: child }) =>
            !isInternalSessionEffectsKey(sessionKey) &&
            (child.parentSessionKey === session.sessionKey ||
              child.spawnedBy === session.sessionKey)
              ? [
                  {
                    sessionKey,
                    sessionId: child.sessionId,
                    lifecycleRevision: child.lifecycleRevision ?? null,
                  },
                ]
              : [],
          );
        }
      });
      if (key) {
        pending = pending.finally(() => {
          if (pendingObservations.get(key) === pending) {
            pendingObservations.delete(key);
          }
        });
        pendingObservations.set(key, pending);
      }
    }
    const result = await pending;
    context.admission.assertCurrent();
    const row = result?.row;
    workspaceIndependent =
      (row !== undefined && row.session_key !== session.sessionKey) ||
      ("requestId" in capturedSelector &&
        (!row || row.status === "published" || row.status === "failed"));
    return row;
  };
  if (memory) {
    const readCurrent = () => {
      const entry = memory.readCurrent();
      if (
        !entry ||
        entry.sessionId !== session.sessionId ||
        (session.lifecycleRevision !== undefined &&
          (entry.lifecycleRevision ?? null) !== session.lifecycleRevision)
      ) {
        throw new GitHubPublicationSessionChangedError();
      }
      return entry;
    };
    const entry = readCurrent();
    const row = await observe(entry, memory.storePath);
    const current = readCurrent();
    if (
      !workspaceIndependent &&
      !isDeepStrictEqual(workspaceSelection(entry), workspaceSelection(current))
    ) {
      throw new GitHubPublicationSessionChangedError();
    }
    return row;
  }
  using selected = preparedRead
    ? undefined
    : await prepareGitHubPublicationSession(session.sessionKey, {
        agentId: session.agentId,
        fields: [
          "sessionId",
          "lifecycleRevision",
          "owner",
          "createdActor",
          "visibility",
          "incognito",
        ],
      });
  const readCurrent = preparedRead ?? (() => selected!.readCurrent());
  const loaded = readCurrent();
  const entry = loaded.entry;
  if (
    !entry ||
    loaded.agentId !== session.agentId ||
    loaded.canonicalKey !== session.sessionKey ||
    entry.sessionId !== session.sessionId ||
    (session.lifecycleRevision !== undefined &&
      (entry.lifecycleRevision ?? null) !== session.lifecycleRevision)
  ) {
    throw new GitHubPublicationSessionChangedError();
  }
  const row = await observe(entry, loaded.storePath);
  const current = readCurrent().entry;
  if (
    !current ||
    current.sessionId !== entry.sessionId ||
    current.lifecycleRevision !== entry.lifecycleRevision ||
    (!workspaceIndependent &&
      !isDeepStrictEqual(workspaceSelection(entry), workspaceSelection(current)))
  ) {
    throw new GitHubPublicationSessionChangedError();
  }
  return row;
}
