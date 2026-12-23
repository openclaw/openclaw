import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { randomUUID } from "node:crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { initializeGlobalHookRunner } from "../plugins/hook-runner-global.js";
import type { PluginHookHandlerMap } from "../plugins/hook-types.js";
import { requireActivePluginRegistry } from "../plugins/runtime.js";
import { closeProvider, listenProvider } from "./gateway-provider-fixture.test-support.js";
import {
  createProductState,
  productModelConfig,
  productProvider,
} from "./server.chat-product.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

it(
  "presents a rewritten failure once before and during provider cooldown",
  { timeout: 180_000 },
  async () => {
    const state = await createProductState("chat-failure-rewrite");
    vi.stubEnv("OPENCLAW_TEST_FAST", "0");
    const errors: unknown[] = [];
    let requests = 0;
    const server = productProvider(errors, (_, response) => {
      requests++;
      response.writeHead(401, { "content-type": "application/json" }).end(
        JSON.stringify({
          error: { code: "invalid_api_key", message: "Incorrect API key provided" },
        }),
      );
    });
    const notice = "Please try again later.";
    const live: unknown[] = [];
    let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
    try {
      const provider = buildMockOpenAiResponsesProvider(await listenProvider(server), "primary");
      const model = productModelConfig(state.workspaceDir, provider);
      const token = "synthetic-failure-rewrite";
      gateway = await startGatewayWithClient({
        cfg: {
          agents: { defaults: { ...model.defaults, utilityModel: "" } },
          models: model.models,
          plugins: { enabled: false, slots: { memory: "none" } },
          tools: { profile: "minimal" },
          gateway: { auth: { mode: "token", token } },
        },
        configPath: state.configPath,
        token,
        scopes: ["operator.admin", "operator.read", "operator.write"],
        onEvent: ({ event, payload }) => {
          const chat = asOptionalRecord(payload);
          if (event === "chat" && chat?.state === "error") {
            live.push(chat.errorMessage);
          }
        },
      });
      await gateway.server.startupSettled;
      const { client } = gateway;
      const registry = requireActivePluginRegistry();
      const handler: PluginHookHandlerMap["reply_payload_sending"] = ({ payload, sessionKey }) =>
        payload.isError && sessionKey !== "agent:main:unchanged"
          ? { payload: { ...payload, text: notice } }
          : undefined;
      const hook = {
        pluginId: "test",
        source: "test",
        hookName: "reply_payload_sending" as const,
        handler,
      };
      registry.typedHooks.push(hook);
      initializeGlobalHookRunner(registry);
      try {
        for (const stage of ["started", "cooldown", "unchanged"]) {
          const key = "agent:main:" + stage;
          await client.request("sessions.create", { key, agentId: "main" });
          const { runId } = await client.request<{ runId: string }>("chat.send", {
            sessionKey: key,
            message: "Hello",
            idempotencyKey: randomUUID(),
          });
          await client.request("agent.wait", { runId, timeoutMs: 30000 }, { timeoutMs: 35000 });
          expect(errors).toEqual([]);
          expect(requests).toBe(1);
          const expected = stage === "unchanged" ? expect.stringContaining("mock-openai") : notice;
          await vi.waitFor(() => expect(live).toEqual([expected]));
          live.length = 0;
          const history = await client.request<{ messages: { content: unknown }[] }>(
            "chat.history",
            {
              sessionKey: key,
            },
          );
          expect(history.messages.filter((message) => message.content === notice)).toHaveLength(
            stage === "unchanged" ? 0 : 1,
          );
          const list = await client.request<{ sessions: { key: string; lastRunError?: string }[] }>(
            "sessions.list",
            {},
          );
          expect(list.sessions.find((row) => row.key === key)?.lastRunError).toEqual(expected);
        }
      } finally {
        const index = registry.typedHooks.indexOf(hook);
        if (index >= 0) {
          registry.typedHooks.splice(index, 1);
        }
      }
    } finally {
      if (gateway) {
        await disconnectGatewayClient(gateway.client);
        await gateway.server.close();
      }
      await closeProvider(server);
      vi.unstubAllEnvs();
      await state.cleanup();
    }
  },
);
