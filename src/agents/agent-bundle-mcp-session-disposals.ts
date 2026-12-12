import { loadBundleMcpRuntimeModules } from "./agent-bundle-mcp-runtime-modules.js";
import type { BundleMcpSession } from "./agent-bundle-mcp-runtime-shared.js";
import { recordAgentCleanupFailure } from "./run-cleanup-timeout.js";

/** Client closures owned by one server runtime. */
export type McpSessionDisposals = {
  /** Set once any closure could not confirm that its client and process are gone. */
  failed: boolean;
  /** Closures still running; runtime cleanup joins them before it reports. */
  readonly pending: ReadonlySet<Promise<void>>;
  /** Closes a session's client once; repeated calls join the first closure. */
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
