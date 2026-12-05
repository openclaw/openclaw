import { afterEach, expect, it, vi } from "vitest";
import { createClaudeSessionNodeInvokePolicies } from "../../extensions/anthropic/session-catalog-registration.js";
import { CLAUDE_TERMINAL_START_COMMAND } from "../../extensions/anthropic/session-catalog-shared.js";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import { NodeRegistry } from "../../src/gateway/node-registry.js";
import { makeClient, registerNodeSession } from "../../src/gateway/node-registry.test-helpers.js";
import { createDirectChatContext } from "../../src/gateway/server-chat.agent-events.test-helpers.js";
import { createGatewayNodesRuntime } from "../../src/gateway/server-plugins.js";
import { createGatewayTestRegistry } from "../../src/gateway/server/__tests__/test-utils.js";
import { createGatewayPluginRequestHandler } from "../../src/gateway/server/plugins-http.js";
import { makeMockHttpResponse } from "../../src/gateway/test-http-response.js";
import { createSubsystemLogger } from "../../src/logging/subsystem.js";
import {
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "../../src/plugins/runtime.js";

// Pairing state is not under test; the node counts as paired so the invoke reaches the policy.
vi.mock("../../src/infra/device-pairing-node-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/infra/device-pairing-node-state.js")>()),
  captureNodePairingGeneration: async (nodeId: string) => ({ nodeId, key: `${nodeId}:1` }),
  isNodePairingGenerationCurrent: async () => true,
}));

afterEach(() => resetPluginRuntimeStateForTest());

it("refuses a native terminal start from a webhook route without a requested admin scope", async () => {
  const command = CLAUDE_TERMINAL_START_COMMAND;
  const config: OpenClawConfig = {
    agents: { entries: { main: {} } },
    gateway: {
      cliAgents: { enabled: true },
      terminal: { enabled: true },
      nodes: { commands: { allow: [command] } },
    },
  };
  const nodeRegistry = new NodeRegistry();
  registerNodeSession(
    nodeRegistry,
    makeClient("conn-node", "node-1", [], { commands: [command] }),
    {
      pairingGeneration: "node-1:1",
    },
  );
  const context = createDirectChatContext({ getRuntimeConfig: () => config, nodeRegistry });
  const nodes = createGatewayNodesRuntime(() => context);
  let outcome: unknown;
  const registry = createGatewayTestRegistry({
    httpRoutes: [
      {
        pluginId: "anthropic",
        source: "anthropic",
        path: "/claude/webhook",
        auth: "plugin",
        match: "exact",
        handler: async (_req, res) => {
          outcome = await nodes
            .invoke({ nodeId: "node-1", command, params: {}, timeoutMs: 5_000 })
            .then(
              () => "admitted",
              (error: unknown) => String(error),
            );
          res.end();
          return true;
        },
      },
    ],
  });
  for (const policy of createClaudeSessionNodeInvokePolicies()) {
    registry.nodeInvokePolicies.push({
      pluginId: "anthropic",
      policy,
      pluginConfig: {},
      source: "anthropic",
    });
  }
  setActivePluginRegistry(registry);
  const handler = createGatewayPluginRequestHandler({
    registry,
    log: createSubsystemLogger("test/claude-terminal-webhook-route"),
    getGatewayRequestContext: () => context,
  });
  const response = makeMockHttpResponse();
  expect(
    await handler({ url: "/claude/webhook" } as never, response.res, undefined, {
      gatewayRequestClientIp: "198.51.100.42",
    }),
  ).toBe(true);
  expect(outcome).not.toBe("admitted");
  expect(String(outcome)).toMatch(/operator\.admin/u);
});
