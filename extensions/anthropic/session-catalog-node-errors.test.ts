import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";
import { expect, it, vi } from "vitest";
import { listClaudeSessionCatalog } from "./session-catalog-listing.js";
import { CLAUDE_SESSIONS_LIST_COMMAND } from "./session-catalog-shared.js";

function gatewayRequestError(text: string, gatewayCode: string): Error {
  return Object.assign(new Error(text), {
    name: "GatewayClientRequestError",
    gatewayCode,
    retryable: false,
  });
}

it("names the missing Gateway scope when a read-only caller lists paired-node sessions", async () => {
  const invoke = vi
    .fn<PluginRuntime["nodes"]["invoke"]>()
    .mockRejectedValueOnce(gatewayRequestError("missing scope: operator.write", "FORBIDDEN"))
    .mockRejectedValueOnce(
      gatewayRequestError("node reported /private/claude/path", "UNAVAILABLE"),
    );
  const runtime = {
    nodes: {
      list: vi.fn(async () => ({
        nodes: [
          { nodeId: "reader-node", connected: true, commands: [CLAUDE_SESSIONS_LIST_COMMAND] },
        ],
      })),
      invoke,
    },
  } as unknown as PluginRuntime;
  const list = () =>
    listClaudeSessionCatalog({ runtime, query: { hostIds: ["node:reader-node"] } });

  await expect(list()).resolves.toMatchObject({
    hosts: [
      {
        hostId: "node:reader-node",
        sessions: [],
        error: {
          code: "NODE_INVOKE_FAILED",
          message: "Paired node Claude sessions are unavailable: missing scope: operator.write",
        },
      },
    ],
  });
  // Failures that can carry node data keep the bounded summary.
  await expect(list()).resolves.toMatchObject({
    hosts: [
      {
        error: {
          code: "NODE_INVOKE_FAILED",
          message: "Paired node Claude sessions are unavailable",
        },
      },
    ],
  });
});
