import { afterEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../src/config/types.openclaw.js";
import { NodeRegistry } from "../../src/gateway/node-registry.js";
import { makeClient, registerNodeSession } from "../../src/gateway/node-registry.test-helpers.js";
import { createDirectChatContext } from "../../src/gateway/server-chat.agent-events.test-helpers.js";
import { createGatewayNodesRuntime } from "../../src/gateway/server-plugins.js";
import { createGatewayPluginRequestHandler } from "../../src/gateway/server/plugins-http.js";
import { makeMockHttpResponse } from "../../src/gateway/test-http-response.js";
import { createSubsystemLogger } from "../../src/logging/subsystem.js";
import { loadOpenClawPluginsAsync } from "../../src/plugins/loader.js";
import {
  clearActivePluginRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "../../src/plugins/runtime.js";
import { withOpenClawTestState } from "../../src/test-utils/openclaw-test-state.js";

// Pairing state is not under test; the node counts as paired so the invoke reaches the policy.
vi.mock("../../src/infra/device-pairing-node-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/infra/device-pairing-node-state.js")>()),
  captureNodePairingGeneration: async (nodeId: string) => ({ nodeId, key: `${nodeId}:1` }),
  isNodePairingGenerationCurrent: async () => true,
}));

afterEach(() => resetPluginRuntimeStateForTest());

const command = "anthropic.claude.terminal.start.v1";
const log = createSubsystemLogger("test/claude-terminal-webhook-route");

it("refuses a native terminal start from a webhook route without a requested admin scope", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const config: OpenClawConfig = {
      agents: { entries: { main: {} } },
      gateway: {
        cliAgents: { enabled: true },
        terminal: { enabled: true },
        nodes: { commands: { allow: [command] } },
      },
      plugins: { entries: { anthropic: { enabled: true } } },
    };
    // The bundled plugin registers its own node-invoke policy through the real loader.
    const registry = await loadOpenClawPluginsAsync({
      config,
      logger: log,
      onlyPluginIds: ["anthropic"],
      preferBuiltPluginArtifacts: false,
      activate: false,
      cache: false,
    });
    expect(
      registry.nodeInvokePolicies.some(
        (entry) => entry.pluginId === "anthropic" && entry.policy.commands.includes(command),
      ),
      JSON.stringify({
        plugins: registry.plugins.map((plugin) => [plugin.id, plugin.status, plugin.error]),
        diagnostics: registry.diagnostics,
      }),
    ).toBe(true);
    const nodeRegistry = new NodeRegistry();
    registerNodeSession(
      nodeRegistry,
      makeClient("conn-node", "node-1", [], { commands: [command] }),
      { pairingGeneration: "node-1:1" },
    );
    const context = createDirectChatContext({ getRuntimeConfig: () => config, nodeRegistry });
    const nodes = createGatewayNodesRuntime(() => context);
    let outcome: unknown;
    registry.httpRoutes.push({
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
    });
    setActivePluginRegistry(registry);
    try {
      const handler = createGatewayPluginRequestHandler({
        registry,
        log,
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
    } finally {
      await clearActivePluginRegistry(registry);
    }
  });
});
