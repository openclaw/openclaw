import { createServer } from "node:http";
import { expect, it } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { extractFirstTextBlock } from "../shared/chat-message-content.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { closeProvider, listenProvider } from "./gateway-provider-fixture.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { createPluginEnabledGatewayTestEnv } from "./test-helpers.env.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

it("names disabled native agent", { timeout: 180_000 }, async () => {
  const token = "disabled-agent-test-token";
  const state = await createOpenClawTestState({
    label: "disabled-native-model",
    env: {
      ...createPluginEnabledGatewayTestEnv(),
      OPENCLAW_GATEWAY_TOKEN: undefined,
      OPENCLAW_GATEWAY_PASSWORD: undefined,
      OPENCLAW_SKIP_PROVIDERS: "1",
      OPENCLAW_SKIP_ACPX_RUNTIME_PROBE: "1",
      OPENCLAW_BUNDLED_PLUGINS_DIR: `${process.cwd()}/extensions`,
    },
  });
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => state.cleanup());
  let hits = 0;
  const server = createServer((_req, res) => {
    hits += 1;
    writeOpenAiResponsesText(res, { text: "Fallback reached", messageId: "m1", responseId: "r1" });
  });
  cleanup.defer(() => closeProvider(server));
  const fallback = buildMockOpenAiResponsesProvider(await listenProvider(server), "recovery");
  const model = "acp-opencode/opencode/big-pickle";
  const auto = { [model]: { agentRuntime: { id: "auto" } } };
  const withFallback = { primary: model, fallbacks: [fallback.modelRef] };
  const terminals = new Map<string, Array<{ state: string; text?: string | null }>>();
  const gateway = await startGatewayWithClient({
    cfg: {
      agents: {
        ownership: "explicit",
        defaults: {
          model: { primary: model },
          models: { [model]: { agentRuntime: { id: "acp-opencode" } } },
          workspace: state.workspaceDir,
          skipBootstrap: true,
        },
        entries: {
          main: { models: auto },
          recovered: { model: withFallback, models: auto },
          pinned: {},
          "pinned-recovered": { model: withFallback },
          unknown: { model: "unavailable/no-such-model" },
        },
      },
      models: {
        mode: "replace",
        providers: {
          [fallback.providerId]: { ...fallback.config, request: { allowPrivateNetwork: true } },
        },
      },
      plugins: {
        enabled: true,
        allow: ["acpx"],
        entries: { acpx: { enabled: true, config: { nativeAgents: { opencode: false } } } },
        slots: { memory: "none" },
      },
      gateway: { auth: { mode: "token", token } },
    },
    configPath: state.configPath,
    token,
    scopes: ["operator.admin", "operator.read", "operator.write"],
    onEvent: ({ event, payload }) => {
      const p = event === "chat" ? (payload as Record<string, unknown>) : undefined;
      if (typeof p?.runId === "string" && (p.state === "error" || p.state === "final")) {
        const text =
          p.state === "error" ? String(p.errorMessage) : extractFirstTextBlock(p.message);
        terminals.set(p.runId, [...(terminals.get(p.runId) ?? []), { state: p.state, text }]);
      }
    },
  });
  cleanup.defer(() => gateway.server.close({ reason: "proof complete" }));
  cleanup.defer(() => disconnectGatewayClient(gateway.client));
  await gateway.server.startupSettled;
  const notice = "OpenCode is disabled. Enable it in Models settings or choose another model.";
  for (const [agent, stateName, expected, expectedHits] of [
    ["main", "error", notice, 0],
    ["recovered", "final", "Fallback reached", 1],
    ["pinned", "error", notice, 0],
    ["pinned-recovered", "final", "Fallback reached", 1],
    ["unknown", "error", "Unknown model: unavailable/no-such-model", 0],
  ] as const) {
    hits = 0;
    const id = `disabled-test-${agent}`;
    const sessionKey = `agent:${agent}:main`;
    await gateway.client.request("chat.send", { sessionKey, message: "hello", idempotencyKey: id });
    const hit = () =>
      terminals.get(id)?.find((e) => e.state !== "final" || e.text?.includes(expected));
    await expect.poll(hit, { timeout: 60_000 }).toBeDefined();
    expect.soft(hit()).toMatchObject({ state: stateName, text: expect.stringContaining(expected) });
    expect.soft(hits).toBe(expectedHits);
  }
});
