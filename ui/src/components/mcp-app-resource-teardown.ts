import { raceWithTimeout } from "@openclaw/retry";
import type { McpAppResources } from "./mcp-app-view-types.ts";
const MCP_APP_TEARDOWN_TIMEOUT_MS = 250;
export async function teardownAppFrame(resources: McpAppResources) {
  for (const cleanup of resources.cleanups) {
    resources.cleanups.delete(cleanup);
    cleanup();
  }

  if (resources.bridge) {
    await raceWithTimeout(
      resources.bridge.teardownResource({}).catch(() => undefined),
      MCP_APP_TEARDOWN_TIMEOUT_MS,
      () => undefined,
    );
  }
  resources.requestAbort.abort();
  await resources.transport?.close().catch(() => undefined);
  resources.iframe.remove();
}

export function addResourceCleanup(resources: McpAppResources, cleanup: () => void): () => void {
  resources.cleanups.add(cleanup);
  return () => {
    if (resources.cleanups.delete(cleanup)) {
      cleanup();
    }
  };
}
