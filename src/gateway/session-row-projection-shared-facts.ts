import { channel } from "node:diagnostics_channel";
import {
  buildAcpDatabaseSessionKey,
  readPublishedAcpSessionRows,
} from "../acp/runtime/session-meta-keys.js";
import { rowToAcpSessionMeta } from "../acp/runtime/session-meta-readonly.js";
import { reconcileSessionWorktreeAvailability } from "../agents/worktrees/session-lifecycle.js";
import { hasSameSessionRowFactsOwner } from "../config/sessions/session-row-facts-owner.js";
import { normalizeStoreSessionKey } from "../config/sessions/store-entry.js";
import { executeExistingOpenClawStateRead } from "../state/openclaw-state-db-readonly.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import type { OpenClawStateReadResult } from "../state/openclaw-state-read.types.js";
import type { captureOpenClawStateReadWorkerContext } from "../state/openclaw-state-worker-context.js";
import {
  hasPendingSessionRowMetadata,
  identity,
  type RetainedSessionRowDatabaseFacts,
  type Row,
} from "./session-row-projection-record.js";

const projectionWork = channel("openclaw.session.projection");

export function prepareSessionRowSharedFacts({
  rows,
  facts,
  env,
  shared,
  reusePreparedArchiveAcp,
}: {
  rows: readonly Row[];
  facts: ReadonlyMap<string, RetainedSessionRowDatabaseFacts>;
  env: NodeJS.ProcessEnv;
  shared: ReturnType<typeof captureOpenClawStateReadWorkerContext>;
  reusePreparedArchiveAcp?: boolean;
}) {
  const databasePath = resolveOpenClawStateSqlitePath(env);
  const sharedRows = rows.flatMap((row) => {
    const prepared = facts.get(identity(row));
    if (!prepared) {
      return [];
    }
    if (!prepared.entry) {
      prepared.acpMeta = null;
    }
    if (prepared.acpMeta === undefined) {
      const published = readPublishedAcpSessionRows(databasePath, [
        {
          keys: [buildAcpDatabaseSessionKey(normalizeStoreSessionKey(row.key), row.agentId)],
          entry: prepared.entry,
        },
      ]);
      const retained = row.retainedDatabaseFacts;
      if (published) {
        prepared.acpMeta = published[0] ? rowToAcpSessionMeta(published[0]) : null;
      } else if (
        retained?.acpMeta !== undefined &&
        hasSameSessionRowFactsOwner(retained.entry, prepared.entry)
      ) {
        prepared.acpMeta = retained.acpMeta;
      } else if (
        reusePreparedArchiveAcp &&
        !retained &&
        row.storedEntry?.archivedAt !== undefined &&
        row.preparedAcpMeta !== undefined &&
        !hasPendingSessionRowMetadata(row) &&
        hasSameSessionRowFactsOwner(row.storedEntry, prepared.entry)
      ) {
        prepared.acpMeta = row.preparedAcpMeta;
      }
    }
    if (!prepared.entry?.worktree) {
      prepared.worktree = null;
    }
    if (!prepared.entry?.repositoryWorkspaceId) {
      prepared.repositoryWorkspace = null;
    }
    return prepared.acpMeta !== undefined &&
      prepared.repositoryWorkspace !== undefined &&
      prepared.worktree !== undefined
      ? []
      : [{ row, prepared }];
  });
  if (!sharedRows.length) {
    return undefined;
  }
  if (projectionWork.hasSubscribers) {
    projectionWork.publish({ sharedRows: sharedRows.length });
  }
  return {
    assertCurrent: () => shared.admission.assertCurrent(),
    reply: executeExistingOpenClawStateRead(
      { env, path: databasePath },
      {
        type: "sessionRows.sharedFacts",
        entries: sharedRows.map(({ row, prepared }) => ({
          ...(prepared.worktree === undefined && prepared.entry?.worktree
            ? { worktreeId: prepared.entry.worktree.id }
            : {}),
          ...(prepared.acpMeta === undefined
            ? {
                acp: {
                  keys: [
                    buildAcpDatabaseSessionKey(normalizeStoreSessionKey(row.key), row.agentId),
                  ],
                  entry: {
                    sessionId: prepared.entry?.sessionId,
                    lifecycleRevision: prepared.entry?.lifecycleRevision,
                    sessionStartedAt: prepared.entry?.sessionStartedAt,
                  },
                },
              }
            : {}),
          ...(prepared.repositoryWorkspace === undefined && prepared.entry?.repositoryWorkspaceId
            ? {
                repositoryWorkspace: {
                  agentId: row.agentId,
                  sessionKey: row.key,
                  workspaceId: prepared.entry.repositoryWorkspaceId,
                },
              }
            : {}),
        })),
      },
      { context: shared },
    ),
    async accept(
      reply: Extract<OpenClawStateReadResult, { type: "sessionRows.sharedFacts" }> | undefined,
    ) {
      for (const [index, { prepared }] of sharedRows.entries()) {
        const sharedFacts = reply?.rows[index];
        if (prepared.worktree === undefined) {
          prepared.worktree = sharedFacts?.worktree
            ? await reconcileSessionWorktreeAvailability(
                sharedFacts.worktree,
                env,
                shared.admission.assertCurrent,
              )
            : null;
        }
        if (prepared.acpMeta === undefined) {
          prepared.acpMeta = sharedFacts?.acp ? rowToAcpSessionMeta(sharedFacts.acp) : null;
        }
        if (prepared.repositoryWorkspace === undefined) {
          prepared.repositoryWorkspace = sharedFacts?.repositoryWorkspace ?? null;
        }
      }
    },
  };
}
