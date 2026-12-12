import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  writeOpenAiResponsesSse,
  writeOpenAiResponsesText,
} from "../../test/helpers/openai-responses-sse.js";
import { clearConfigCache, clearRuntimeConfigSnapshot } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { listLoadedRuntimePluginIds } from "../plugins/active-runtime-registry.js";
import { getActivePluginRegistry } from "../plugins/runtime.js";
import { setTestEnvValue } from "../test-utils/env.js";
import { acquireTestPortBlock } from "../test-utils/port-claims.js";
import { isRecord } from "../utils.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import {
  createGatewayConfigPath,
  nextGatewayId,
  removeGatewayTempHome,
  resetGatewayTestState,
  setupGatewayTempHome,
} from "./gateway.test-support.js";
import { startGatewayServer } from "./server.js";
import { connectGatewayClient, disconnectGatewayClient } from "./test-helpers.e2e.js";
import { startClaimedGateway } from "./test-helpers.listener.js";
import { createTrackedProvider } from "./test-helpers.tracked-provider.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

beforeEach(resetGatewayTestState);
afterEach(() => {
  vi.unstubAllEnvs();
  resetGatewayTestState();
});

// Search-only owners stay out of the startup plan until they own the selected provider.
const PINNED = "pinned-search";
const SWITCHED = "switched-search";

function searchPluginSource(id: string) {
  return `export default {
  id: ${JSON.stringify(id)},
  register(api) {
    api.registerWebSearchProvider({
      id: ${JSON.stringify(id)}, label: ${JSON.stringify(id)}, hint: "fixture", requiresCredential: false,
      envVars: [], placeholder: "", signupUrl: "https://example.com", credentialPath: "",
      getCredentialValue() {}, setCredentialValue() {},
      createTool() {
        return {
          description: "Fixture search",
          parameters: { type: "object", properties: { query: { type: "string" } } },
          async execute(args) {
            return { query: args.query, results: [{ title: ${JSON.stringify(id)}, url: "https://example.com", description: "fixture" }] };
          },
        };
      },
    });
  },
};
`;
}

function writeWebSearchCall(
  response: Parameters<typeof writeOpenAiResponsesText>[0],
  index: number,
) {
  const item = {
    type: "function_call",
    id: `fc_web_search_${index}`,
    call_id: `call_web_search_${index}`,
    name: "web_search",
    arguments: JSON.stringify({ query: "openclaw" }),
    status: "completed",
  };
  writeOpenAiResponsesSse(response, [
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
    {
      type: "response.function_call_arguments.done",
      item_id: item.id,
      output_index: 0,
      arguments: item.arguments,
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: `resp_web_search_call_${index}`,
        status: "completed",
        output: [item],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  ]);
}

it(
  "selecting a search provider owned by a not-yet-loaded plugin serves the next turn without a restart",
  { timeout: 120_000 },
  async () => {
    const { envSnapshot, tempHome, workspaceDir } = await setupGatewayTempHome({
      prefix: "openclaw-gw-web-search-reload-",
    });
    const token = nextGatewayId("web-search-reload-token");
    for (const id of [PINNED, SWITCHED]) {
      const dir = path.join(workspaceDir, ".openclaw", "extensions", id);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, "openclaw.plugin.json"),
        JSON.stringify({
          id,
          activation: { onStartup: false },
          contracts: { webSearchProviders: [id] },
          configSchema: {
            type: "object",
            additionalProperties: false,
            properties: { webSearch: { type: "object" } },
          },
        }),
      );
      await fs.writeFile(path.join(dir, "index.ts"), searchPluginSource(id));
    }

    const toolOutputs: string[] = [];
    const provider = createTrackedProvider((raw, response, request) => {
      if (request.url !== "/v1/responses") {
        response.writeHead(404).end();
        return;
      }
      const body: unknown = JSON.parse(raw);
      const input = isRecord(body) && Array.isArray(body.input) ? body.input : [];
      // Each turn appends one user message; answer it with a search, then end on its output.
      const output = input.at(-1);
      if (!isRecord(output) || output.type !== "function_call_output") {
        writeWebSearchCall(response, toolOutputs.length);
        return;
      }
      toolOutputs.push(JSON.stringify(output));
      writeOpenAiResponsesText(response, {
        text: "SEARCH_DONE",
        messageId: `msg_web_search_${toolOutputs.length}`,
        responseId: `resp_web_search_${toolOutputs.length}`,
      });
    });
    const openaiBaseUrl = await provider.listen();

    try {
      const configPath = await createGatewayConfigPath(tempHome);
      const mockProvider = buildMockOpenAiResponsesProvider(openaiBaseUrl);
      const cfg: OpenClawConfig = {
        agents: {
          defaults: {
            workspace: workspaceDir,
            model: { primary: mockProvider.modelRef },
            models: {
              [mockProvider.modelRef]: { params: { transport: "sse", openaiWsWarmup: false } },
            },
            skipBootstrap: true,
          },
          entries: { main: {} },
        },
        plugins: { allow: [PINNED, SWITCHED], entries: { [PINNED]: { enabled: true } } },
        tools: { profile: "full", toolSearch: false, web: { search: { provider: PINNED } } },
        models: { mode: "replace", providers: { [mockProvider.providerId]: mockProvider.config } },
        gateway: { auth: { mode: "token", token } },
      };
      await fs.writeFile(configPath, JSON.stringify(cfg, null, 2) + "\n");
      setTestEnvValue("OPENCLAW_CONFIG_PATH", configPath);
      clearRuntimeConfigSnapshot();
      clearConfigCache();
      const portClaim = await acquireTestPortBlock({ offsets: [0, 1, 2, 3, 4] });
      const { port } = portClaim;
      const server = await startClaimedGateway(portClaim, () =>
        startGatewayServer(port, {
          bind: "loopback",
          auth: { mode: "token", token },
          controlUiEnabled: false,
          // Plugin replacement requires a restart owner; this proof never needs it.
          hotReloadRecovery: () => {
            throw new Error("unexpected recovery restart");
          },
        }),
      );
      const client = await connectGatewayClient({
        url: "ws://127.0.0.1:" + port,
        token,
        clientName: GATEWAY_CLIENT_NAMES.TUI,
        clientDisplayName: "web-search-reload-proof",
        mode: GATEWAY_CLIENT_MODES.UI,
        scopes: ["operator.admin"],
      });
      const patchConfig = async (raw: unknown) => {
        const snapshot = await client.request<{ hash: string }>("config.get", {});
        await client.request(
          "config.patch",
          { raw: JSON.stringify(raw), baseHash: snapshot.hash },
          { timeoutMs: 60_000 },
        );
      };
      const searchTurn = async () => {
        const started = await client.request<{ runId?: string; status?: string }>(
          "chat.send",
          {
            sessionKey: "agent:main:web-search-reload",
            idempotencyKey: nextGatewayId("web-search-reload-run"),
            message: "Search the web.",
            deliver: false,
            originatingChannel: "tui",
            originatingTo: "web-search-reload-proof",
          },
          { expectFinal: false },
        );
        expect(started.status).toBe("started");
        const completed = await client.request<{ status?: string }>(
          "agent.wait",
          { runId: started.runId, timeoutMs: 45_000 },
          { timeoutMs: 50_000 },
        );
        expect(completed.status).toBe("ok");
        return toolOutputs.at(-1) ?? "";
      };
      try {
        await server.startupSettled;
        const fixtureIds = () =>
          listLoadedRuntimePluginIds().filter((id) => id === PINNED || id === SWITCHED);
        expect(fixtureIds()).toEqual([PINNED]);
        expect(await searchTurn()).toContain(`\\"provider\\":\\"${PINNED}\\"`);

        // The Control UI sequence: enable the plugin, save its settings, select its provider.
        await client.request(
          "plugins.setEnabled",
          { pluginId: SWITCHED, enabled: true },
          { timeoutMs: 60_000 },
        );
        await patchConfig({ plugins: { entries: { [SWITCHED]: { config: { webSearch: {} } } } } });
        await patchConfig({ tools: { web: { search: { provider: SWITCHED } } } });
        expect(fixtureIds()).toEqual([SWITCHED]);
        expect(await searchTurn()).toContain(`\\"provider\\":\\"${SWITCHED}\\"`);

        // A change that keeps the plugin set must not replace plugins.
        const registry = getActivePluginRegistry();
        await patchConfig({ tools: { web: { search: { timeoutSeconds: 31 } } } });
        expect(getActivePluginRegistry()).toBe(registry);
      } finally {
        await disconnectGatewayClient(client);
        await server.close({ reason: "web search reload proof complete" });
      }
    } finally {
      try {
        await provider.close();
      } finally {
        await removeGatewayTempHome(tempHome);
        envSnapshot.restore();
      }
    }
  },
);
