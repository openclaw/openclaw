import { createServer } from "node:http";
import { expect, it } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { resolveAgentHarnessSelectionDecision } from "../agents/harness/selection-decision.js";
import { extractFirstTextBlock } from "../shared/chat-message-content.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { closeProvider, listenProvider } from "./gateway-provider-fixture.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { createGatewayBackgroundTestEnv } from "./test-helpers.env.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

it("names disabled native agent", { timeout: 120_000 }, async () => {
  const token = "disabled-agent-test-token";
  const state = await createOpenClawTestState({
    label: "disabled-native-model",
    env: {
      ...createGatewayBackgroundTestEnv(token),
      OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
      OPENCLAW_GATEWAY_TOKEN: undefined,
      OPENCLAW_GATEWAY_PASSWORD: undefined,
      OPENCLAW_SKIP_ACPX_RUNTIME_PROBE: "1",
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
      OPENCLAW_BUNDLED_PLUGINS_DIR: `${process.cwd()}/extensions`,
    },
  });
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => state.cleanup());
  const server = createServer((_request, response) => {
    writeOpenAiResponsesText(response, {
      text: "Fallback reached",
      messageId: "message-one",
      responseId: "response-one",
    });
  });
  cleanup.defer(() => closeProvider(server));
  const fallback = buildMockOpenAiResponsesProvider(await listenProvider(server), "recovery");
  const model = "acp-opencode/opencode/big-pickle";
  const terminals = new Map<string, { state: string; text?: string | null }>();
  const gateway = await startGatewayWithClient({
    cfg: {
      agents: {
        ownership: "explicit",
        defaults: { model: { primary: model }, workspace: state.workspaceDir, skipBootstrap: true },
        entries: {
          main: {},
          recovered: { model: { primary: model, fallbacks: [fallback.modelRef] } },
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
      tools: { profile: "minimal" },
      gateway: { auth: { mode: "token", token } },
    },
    configPath: state.configPath,
    token,
    scopes: ["operator.admin", "operator.read", "operator.write"],
    onEvent: (event) => {
      if (event.event !== "chat") {
        return;
      }
      const payload = event.payload as {
        runId: string;
        state: string;
        message?: unknown;
        errorMessage?: string;
      };
      if (payload.state === "error" || payload.state === "final") {
        terminals.set(payload.runId, {
          state: payload.state,
          text:
            payload.state === "error"
              ? payload.errorMessage
              : extractFirstTextBlock(payload.message),
        });
      }
    },
  });
  cleanup.defer(async () => {
    await disconnectGatewayClient(gateway.client);
    await gateway.server.close({ reason: "proof complete" });
  });
  await gateway.server.startupSettled;
  expect(
    resolveAgentHarnessSelectionDecision({
      provider: "acp-opencode",
      modelId: "opencode/big-pickle",
    }).candidates.find((candidate) => candidate.id === "acp-opencode"),
  ).toMatchObject({ supported: false, reason: "OpenCode is disabled in Models settings." });
  for (const [agent, expected] of Object.entries({
    main: "OpenCode is disabled. Enable it in Models settings or choose another model.",
    recovered: "Fallback reached",
    unknown: "Unknown model: unavailable/no-such-model",
  })) {
    const runId = `disabled-test-${agent}`;
    await gateway.client.request("chat.send", {
      sessionKey: `agent:${agent}:main`,
      message: "hello",
      idempotencyKey: runId,
    });
    await expect.poll(() => terminals.has(runId), { timeout: 30_000 }).toBe(true);
    expect.soft(terminals.get(runId)).toMatchObject({
      state: agent === "recovered" ? "final" : "error",
      text: expect.stringContaining(expected),
    });
  }
});
