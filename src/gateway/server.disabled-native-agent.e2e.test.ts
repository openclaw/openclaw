import { randomUUID } from "node:crypto";
import path from "node:path";
import { expect, it } from "vitest";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { deleteTestEnvValue, setTestEnvValue } from "../test-utils/env.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import {
  createGatewayConfigPath,
  removeGatewayTempHome,
  resetGatewayTestState,
  setupGatewayTempHome,
} from "./gateway.test-support.js";
import {
  connectGatewayClient,
  disconnectGatewayClient,
  startGatewayWithClient,
} from "./test-helpers.e2e.js";

it("surfaces owner-authored disablement guidance in live chat error and reopened chat.history", async () => {
  resetGatewayTestState();
  const home = await setupGatewayTempHome({ prefix: "openclaw-disabled-native-agent-" });
  let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
  let controlUiClient: Awaited<ReturnType<typeof connectGatewayClient>> | undefined;
  let reopenedClient: Awaited<ReturnType<typeof connectGatewayClient>> | undefined;
  await runQaGatewayFixture(
    async () => {
      setTestEnvValue("OPENCLAW_BUNDLED_PLUGINS_DIR", path.resolve("extensions"));
      deleteTestEnvValue("OPENCLAW_DISABLE_BUNDLED_PLUGINS");
      const token = randomUUID();
      setTestEnvValue("OPENCLAW_GATEWAY_TOKEN", token);
      const chatEvents: Array<{ runId?: string; state?: string; errorMessage?: string }> = [];
      const cfg = {
        agents: {
          defaults: {
            workspace: home.workspaceDir,
            skipBootstrap: true,
            model: { primary: "acp-opencode/opencode/big-pickle" },
            models: {
              "acp-opencode/opencode/big-pickle": { agentRuntime: { id: "acp-opencode" } },
            },
          },
        },
        acp: {
          enabled: true,
          backend: "acpx",
          defaultAgent: "opencode",
          allowedAgents: ["opencode"],
          dispatch: { enabled: true },
        },
        plugins: {
          enabled: true,
          allow: ["acpx"],
          entries: {
            acpx: {
              enabled: true,
              config: {
                nativeAgents: { opencode: false },
              },
            },
          },
        },
        gateway: {
          auth: { mode: "token", token },
          controlUi: { allowedOrigins: ["http://127.0.0.1"] },
        },
        hooks: { enabled: false },
      };
      const configPath = await createGatewayConfigPath(home.tempHome);
      gateway = await startGatewayWithClient({
        cfg,
        token,
        configPath,
        scopes: ["operator.admin", "operator.read", "operator.write"],
      });
      await gateway.server.startupSettled;

      const url = `ws://127.0.0.1:${gateway.port}`;
      controlUiClient = await connectGatewayClient({
        url,
        token,
        origin: "http://127.0.0.1",
        clientName: GATEWAY_CLIENT_NAMES.CONTROL_UI,
        mode: GATEWAY_CLIENT_MODES.WEBCHAT,
        scopes: ["operator.admin", "operator.read", "operator.write"],
        onEvent: (evt) => {
          if (evt.event === "chat" && evt.payload && typeof evt.payload === "object") {
            chatEvents.push(
              evt.payload as { runId?: string; state?: string; errorMessage?: string },
            );
          }
        },
      });

      const sessionKey = "agent:main:main";
      const accepted = await controlUiClient.request<{ runId: string; status: string }>(
        "chat.send",
        {
          sessionKey,
          message: "check disabled opencode notice",
          deliver: false,
          idempotencyKey: randomUUID(),
        },
      );
      expect(accepted.status).toBe("started");

      const completed = await controlUiClient.request<{ status: string; error?: string }>(
        "agent.wait",
        { runId: accepted.runId, timeoutMs: 30_000 },
        { timeoutMs: 35_000 },
      );
      expect(completed.status).toBe("error");

      await expect
        .poll(
          () =>
            chatEvents.find((event) => event.runId === accepted.runId && event.state === "error"),
          { timeout: 10_000 },
        )
        .toMatchObject({
          runId: accepted.runId,
          state: "error",
          errorMessage:
            "OpenCode is disabled. Enable it in Models settings or choose another model.",
        });

      await disconnectGatewayClient(controlUiClient);
      controlUiClient = undefined;

      reopenedClient = await connectGatewayClient({
        url,
        token,
        origin: "http://127.0.0.1",
        clientName: GATEWAY_CLIENT_NAMES.CONTROL_UI,
        mode: GATEWAY_CLIENT_MODES.WEBCHAT,
        scopes: ["operator.admin", "operator.read", "operator.write"],
      });
      const history = await reopenedClient.request<{
        messages: Array<{
          role?: string;
          openclawRunError?: { runId: string; summary: string; desktopSummary?: string };
        }>;
      }>("chat.history", { sessionKey, limit: 20 });

      const runErrorMessage = history.messages.find(
        (message) => message.openclawRunError?.runId === accepted.runId,
      );
      expect(runErrorMessage).toMatchObject({
        openclawRunError: {
          runId: accepted.runId,
          summary: "OpenCode is disabled. Enable it in Models settings or choose another model.",
        },
      });
    },
    () => reopenedClient && disconnectGatewayClient(reopenedClient),
    () => controlUiClient && disconnectGatewayClient(controlUiClient),
    () => gateway && disconnectGatewayClient(gateway.client),
    () => gateway?.server.close({ reason: "disabled native agent proof complete" }),
    () => removeGatewayTempHome(home.tempHome),
    () => home.envSnapshot.restore(),
    resetGatewayTestState,
  );
}, 120_000);
