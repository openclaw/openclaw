import { loadBundleMcpRuntimeModules } from "./agent-bundle-mcp-runtime-modules.js";
import type { BundleMcpSession } from "./agent-bundle-mcp-runtime-shared.js";
import { recordAgentCleanupFailure } from "./run-cleanup-timeout.js";

export type McpSessionDisposals = {
  failed: boolean;
  readonly pending: ReadonlySet<Promise<void>>;
  dispose(session: BundleMcpSession): Promise<void>;
};

export function createMcpSessionDisposals(): McpSessionDisposals {
  const pending = new Set<Promise<void>>();
  const disposals: McpSessionDisposals = {
    failed: false,
    pending,
    dispose(session) {
      if (session.disposePromise) {
        return session.disposePromise;
      }
      const closing = loadBundleMcpRuntimeModules()
        .then(({ lifecycle }) => lifecycle.disposeMcpClient(session))
        .then((outcome) => {
          if (outcome === "uncertain") {
            disposals.failed = true;
            recordAgentCleanupFailure();
          }
        })
        .catch((error: unknown) => {
          disposals.failed = true;
          recordAgentCleanupFailure();
          throw error;
        })
        .finally(() => pending.delete(closing));
      session.disposePromise = closing;
      pending.add(closing);
      return closing;
    },
  };
  return disposals;
}
