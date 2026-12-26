import {
  captureWorktreeRegistryReadGuard,
  readLiveRegistryWorktreeByPath,
} from "../../agents/worktrees/registry-read.js";
import { captureWorktreeRunEndContext } from "../../agents/worktrees/run-end-lifecycle.js";
import { executeExistingOpenClawStateRead } from "../../state/openclaw-state-db-readonly.js";
import { localWorkspaceProjectionPath } from "./local-workspace-checkout.js";

export async function readLocalWorkspacePath(params: {
  cwd: string;
  worktreeId: string;
  assertCurrent?: () => void;
}) {
  const context = captureWorktreeRunEndContext(process.env);
  const accept = captureWorktreeRegistryReadGuard(context, "lifecycle", {
    id: params.worktreeId,
    ownerKind: "session",
  });
  const acceptMissing = captureWorktreeRegistryReadGuard(context, "lifecycle");
  const worktree = await readLiveRegistryWorktreeByPath(context, params.cwd);
  const assertWorktreeCurrent = (worktree ? accept : acceptMissing)(worktree);
  const assertCurrent = () => {
    assertWorktreeCurrent();
    params.assertCurrent?.();
  };
  assertCurrent();
  if (!worktree) {
    return { root: params.cwd, assertCurrent };
  }
  if (worktree.id !== params.worktreeId) {
    throw new Error("Local sandbox workspace owner changed");
  }
  const reply = await executeExistingOpenClawStateRead(
    { path: context.admission.databasePath, env: context.environment },
    { type: "localWorkspace.readBacking", input: { id: worktree.id } },
    { context, current: true, live: true },
  );
  assertCurrent();
  const row = reply?.row;
  if (
    row &&
    (worktree.ownerKind !== "session" ||
      row.session_key !== worktree.ownerId ||
      row.projection_path !==
        (await localWorkspaceProjectionPath({ worktree, env: context.environment })))
  ) {
    throw new Error("Local sandbox workspace owner changed");
  }
  assertCurrent();
  const pending = row?.pending;
  return {
    root: row?.baseline_ref ? row.projection_path : params.cwd,
    worktreeId: worktree.id,
    // Media and metadata reads share this lookup but never need conflict inspection.
    readFileConflict:
      row && pending
        ? async () => {
            assertCurrent();
            const { pendingWorkspaceFiles } =
              await import("./local-workspace-conflict-resolution.js");
            const conflict = await pendingWorkspaceFiles(
              params.cwd,
              row.projection_path,
              pending.ref,
              pending,
            );
            assertCurrent();
            return conflict;
          }
        : undefined,
    assertCurrent,
  };
}
