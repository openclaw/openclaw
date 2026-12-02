import type {
  SessionGitHubBaseRefreshObservation,
  SessionGitHubBaseRefreshResult,
} from "../../packages/gateway-protocol/src/schema/session-github-publication.js";
import { LruCache } from "../infra/lru-cache.js";
import type { LocalWorkspaceOwner } from "./worker-environments/local-workspace-types.js";

type Workspace = Pick<LocalWorkspaceOwner, "sessionKey" | "sessionId" | "lifecycleRevision"> & {
  worktreeId: string;
};

const observations = new WeakMap<object, LruCache<SessionGitHubBaseRefreshObservation>>();

function key({ sessionKey, sessionId, lifecycleRevision, worktreeId }: Workspace): string {
  return JSON.stringify([sessionKey, sessionId, lifecycleRevision, worktreeId]);
}

export function readBaseRefreshObservation(scope: object, workspace: Workspace) {
  return observations.get(scope)?.get(key(workspace));
}

/** Only the admitted workspace operation can replace the last result. */
export function beginBaseRefreshObservation(scope: object, owner: LocalWorkspaceOwner) {
  let cache = observations.get(scope);
  if (!cache) {
    cache = new LruCache(128, {
      maxBytes: 1024 * 1024,
      sizeOf: (result) => Buffer.byteLength(JSON.stringify(result)),
    });
    observations.set(scope, cache);
  }
  const results = cache;
  const workspaceKey = key({ ...owner, worktreeId: owner.worktree.id });
  let current: SessionGitHubBaseRefreshObservation = { status: "running" };
  results.set(workspaceKey, current);
  const record = (result: SessionGitHubBaseRefreshObservation) => {
    if (results.peek(workspaceKey) === current) {
      current = result;
      results.set(workspaceKey, current);
    }
  };
  return {
    pending: (baseCommit: string) => record({ status: "running", baseCommit }),
    complete: ({ status, baseCommit, conflictPaths }: SessionGitHubBaseRefreshResult) =>
      record({ status, baseCommit, conflictPaths }),
    [Symbol.dispose]: () => {
      if (current.status === "running") {
        record({
          status: "interrupted",
          ...(current.baseCommit ? { baseCommit: current.baseCommit } : {}),
        });
      }
    },
  };
}
