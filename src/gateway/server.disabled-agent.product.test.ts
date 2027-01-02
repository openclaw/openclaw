import { channel } from "node:diagnostics_channel";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { extractFirstTextBlock } from "../shared/chat-message-content.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { closeProvider, listenProvider } from "./gateway-provider-fixture.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { createPluginEnabledGatewayTestEnv } from "./test-helpers.env.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

it("recovers disabled native routes in chat", { timeout: 300_000 }, async () => {
  const token = "disabled-agent-test-token";
  const state = await createOpenClawTestState({
    label: "disabled-native-model",
    env: {
      ...createPluginEnabledGatewayTestEnv(),
      OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1",
      MISTRAL_API_KEY: "test-no-billing-switch",
      OPENCLAW_GATEWAY_TOKEN: undefined,
      OPENCLAW_GATEWAY_PASSWORD: undefined,
      OPENCLAW_SKIP_PROVIDERS: "1",
      OPENCLAW_SKIP_ACPX_RUNTIME_PROBE: "1",
      OPENCLAW_BUNDLED_PLUGINS_DIR: `${process.cwd()}/extensions`,
    },
  });
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => state.cleanup());
  const peerDir = state.path("peer");
  await mkdir(peerDir);
  let mistralAttempts = 0;
  const requests = channel("undici:request:create");
  const observe = (event: unknown) => {
    if (
      isRecord(event) &&
      isRecord(event.request) &&
      String(event.request.origin) === "https://api.mistral.ai"
    ) {
      mistralAttempts++;
    }
  };
  requests.subscribe(observe);
  cleanup.defer(() => {
    requests.unsubscribe(observe);
  });
  let hits = 0;
  const server = createServer((_req, res) => {
    hits += 1;
    writeOpenAiResponsesText(res, {
      text: "Fallback reached",
      messageId: "m1",
      responseId: "r1",
    });
  });
  cleanup.defer(() => closeProvider(server));
  const fallback = buildMockOpenAiResponsesProvider(await listenProvider(server), "recovery");
  const model = "acp-opencode/initial";
  const shared = "mistral/mistral-large-4";
  const auto = { [model]: { agentRuntime: { id: "auto" } } };
  const withFallback = { primary: model, fallbacks: [fallback.modelRef] };
  const terminals = new Map<string, Array<{ state: string; text?: string | null }>>();
  const gateway = await startGatewayWithClient({
    cfg: {
      agents: {
        ownership: "explicit",
        defaults: {
          model: { primary: model },
          models: {
            [model]: { agentRuntime: { id: "acp-opencode" } },
            [shared]: { agentRuntime: { id: "acp-vibe" } },
          },
          workspace: state.workspaceDir,
          skipBootstrap: true,
        },
        entries: {
          main: { models: auto },
          recovered: { model: withFallback, models: auto },
          pinned: {},
          "pinned-recovered": { model: withFallback },
          "vibe-shared": { model: shared },
          "vibe-shared-recovered": { model: { primary: shared, fallbacks: [fallback.modelRef] } },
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
        allow: ["acpx", "mistral"],
        entries: {
          acpx: {
            enabled: true,
            config: {
              stateDir: state.statePath("acpx"),
              agents: {
                opencode: {
                  command: process.execPath,
                  args: [resolve("test/fixtures/acp/owner-agent.mjs"), peerDir, "--model-controls"],
                },
              },
              nativeAgents: { opencode: true, vibe: false },
            },
          },
        },
        slots: { memory: "none" },
      },
      gateway: { auth: { mode: "token", token } },
    },
    configPath: state.configPath,
    token,
    scopes: ["operator.admin", "operator.read", "operator.write"],
    onEvent: ({ event, payload }) => {
      const p = event === "chat" && isRecord(payload) ? payload : undefined;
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
  const setOpenCode = async (enabled: boolean) => {
    const { hash } = await gateway.client.request<{ hash: string }>("config.get", {});
    await gateway.client.request("config.patch", {
      baseHash: hash,
      raw: JSON.stringify({
        plugins: { entries: { acpx: { config: { nativeAgents: { opencode: enabled } } } } },
      }),
    });
    const { agents } = await gateway.client.request<{
      agents: { id: string; enabled: boolean }[];
    }>("acpx.agents.list", {});
    expect(agents.find((a) => a.id === "opencode")?.enabled).toBe(enabled);
  };
  let turn = 0;
  const send = async (
    agent: string,
    stateName: "final" | "error",
    expected: string,
    expectedHits = 0,
  ) => {
    hits = 0;
    const id = `disabled-test-${++turn}`;
    const sessionKey = `agent:${agent}:main`;
    await gateway.client.request("chat.send", {
      sessionKey,
      message: "hello",
      idempotencyKey: id,
    });
    const hit = () =>
      terminals.get(id)?.find((e) => e.state !== "final" || e.text?.includes(expected));
    await expect.poll(hit, { timeout: 60_000 }).toBeDefined();
    expect.soft(hit()).toMatchObject({ state: stateName, text: expect.stringContaining(expected) });
    expect.soft(hits).toBe(expectedHits);
    expect.soft(mistralAttempts).toBe(0);
  };
  const reply = '"currentModelId":"initial"';
  const vibeNotice =
    "Mistral Vibe is disabled. Enable it in Models settings or choose another model.";
  await send("main", "final", reply);
  await setOpenCode(false);
  await send("main", "error", notice);
  await send("recovered", "final", "Fallback reached", 1);
  await send("pinned", "error", notice);
  await send("pinned-recovered", "final", "Fallback reached", 1);
  await send("vibe-shared", "error", vibeNotice);
  await send("vibe-shared-recovered", "final", "Fallback reached", 1);
  await send("unknown", "error", "Unknown model: unavailable/no-such-model");
  await setOpenCode(true);
  await send("main", "final", reply);
});
