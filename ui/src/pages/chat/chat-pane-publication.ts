import type { GatewaySessionRow } from "../../api/types.ts";
import type { ApplicationGatewaySnapshot } from "../../app/gateway.ts";
import { hasOperatorWriteAccess } from "../../app/operator-access.ts";
import { isCloudWorkerPlacementState } from "../../components/session-row-badge-presentation.ts";
import { canCallGatewayMethod, isGatewayMethodAdvertised } from "../../lib/gateway-methods.ts";
import type { projectGitHubPublicationTasks } from "../../lib/reactive/github-publication.ts";
import { readSessionMethodAccess } from "../../lib/session-method-access.ts";
import { GitHubPublicationOwner } from "../../lib/sessions/github-publication-owner.ts";
import type { createSessionGitHubPublication } from "../../lib/sessions/session-github-publication.ts";
import type { GitHubPublicationBinding } from "../../lib/sessions/session-types.ts";
import { workspaceResultConflictFromPlacement } from "./workspace-conflict.ts";

/** Bind publication tasks to their own workspaces while presenting them in the parent chat. */
export function syncPublicationTasks(
  tasks: ReturnType<typeof projectGitHubPublicationTasks>,
  readRows: () => GatewaySessionRow[],
  scope: Omit<
    Parameters<typeof synchronizeChatPanePublication>[0],
    "holder" | "readRow" | "runActive" | "workspaceConflict"
  >,
  parentRunEnded: boolean,
) {
  tasks.sync(
    readRows()
      .filter((row) => row.createdSurface === "github-publication")
      .map((row) => ({ key: row.key, branch: row.worktree?.branch })),
    (key, holder) => {
      const readRow = () => readRows().find((row) => row.key === key);
      synchronizeChatPanePublication({
        ...scope,
        holder,
        readRow,
        runActive: readRow()?.hasActiveRun === true,
        workspaceConflict: Boolean(workspaceResultConflictFromPlacement(readRow()?.placement)),
      });
      // The chat's pull request list shows published tasks. Holding their receipts here would
      // keep a retained slot and hide the next request from the same task.
      holder.binding?.acknowledgePublished();
      // Personal requests send no session event, and a reused task keeps the same row.
      // The agent asks for confirmation as its run ends, so read them then.
      if (parentRunEnded) {
        holder.binding?.refreshPersonal();
      }
    },
  );
}

export function synchronizeChatPanePublication(params: {
  holder: { binding: GitHubPublicationBinding | null };
  publications: Pick<ReturnType<typeof createSessionGitHubPublication>, "attach">;
  gatewaySnapshot: ApplicationGatewaySnapshot;
  readRow: () => GatewaySessionRow | undefined;
  isScopeCurrent: (() => boolean) | undefined;
  isPresented: () => boolean;
  participationBlocked: boolean;
  runActive: boolean;
  workspaceConflict: boolean;
}) {
  const { holder, gatewaySnapshot, readRow, isScopeCurrent } = params;
  const row = readRow();
  if (
    !isScopeCurrent ||
    !row ||
    (row.worktreeState ?? "ready") !== "ready" ||
    isGatewayMethodAdvertised(gatewaySnapshot, "sessions.github.publish") !== true ||
    !canCallGatewayMethod(gatewaySnapshot, "sessions.github.options", "operator.read")
  ) {
    holder.binding?.detach();
    holder.binding = null;
    return;
  }
  if (!holder.binding?.matches(row)) {
    holder.binding?.detach();
    holder.binding = params.publications.attach(row, GitHubPublicationOwner);
  }
  const publication = holder.binding;
  const canMutate = !row.archived && !params.participationBlocked;
  const placement = row.placement;
  publication?.sync({
    canPublishShared:
      canMutate &&
      readSessionMethodAccess(gatewaySnapshot, {
        method: "sessions.github.publish",
        requiredScope: "operator.sessions.write",
        session: row,
      }).allowed,
    canPublishPersonal: canMutate && hasOperatorWriteAccess(gatewaySnapshot.hello?.auth ?? null),
    personalReady:
      !params.runActive &&
      (!isCloudWorkerPlacementState(placement?.state) ||
        (Boolean(row.repositoryWorkspaceId) && placement?.state === "active")) &&
      !params.workspaceConflict,
    isPresented: params.isPresented,
    isCurrent: () => {
      const currentRow = readRow();
      return isScopeCurrent() && currentRow !== undefined && publication?.matches(currentRow);
    },
  });
}
