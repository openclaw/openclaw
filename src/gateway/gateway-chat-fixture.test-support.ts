import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { expect } from "vitest";
import { readRequestText } from "../../test/helpers/gateway-integration-fixtures.js";
import { waitForGatewayStartup } from "../../test/helpers/gateway-startup.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { GATEWAY_SHUTDOWN_TIMEOUT_MS } from "../infra/gateway-shutdown-budget.js";
import { markGatewayRestartDraining } from "../process/gateway-work-admission.js";
import { runWithProcessCleanupBudget } from "../process/supervisor/cleanup-budget.js";
import { setTestEnvValue } from "../test-utils/env.js";
import { acquireTestPortBlock } from "../test-utils/port-claims.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { closeProvider, listenProvider } from "./gateway-provider-fixture.test-support.js";
import {
  removeGatewayTempHome,
  createGatewayConfigPath,
  resetGatewayTestState,
  setupGatewayTempHome,
} from "./gateway.test-support.js";
import {
  connectGatewayClient,
  disconnectGatewayClient,
  startGatewayWithClient,
  waitForTestChatRun,
} from "./test-helpers.e2e.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

type Gateway = Awaited<ReturnType<typeof startGatewayWithClient>>;

const closeWithShutdownBudget = (gateway: Gateway, reason: string) =>
  runWithProcessCleanupBudget(
    { deadline: performance.now() + GATEWAY_SHUTDOWN_TIMEOUT_MS, warn: console.warn },
    () => gateway.server.close({ reason }),
  );

export function createChatFixture(
  name: string,
  options: {
    configure?: (
      config: OpenClawConfig,
      model: ReturnType<typeof buildMockOpenAiResponsesProvider>,
    ) => OpenClawConfig;
    respond?: (
      body: string,
      sessionId: string | undefined,
      response: ServerResponse,
    ) => Promise<string | undefined>;
    reset?: () => void;
    workerMessagesAsUser?: string;
    caps?: string[];
    onEvent?: Parameters<typeof startGatewayWithClient>[0]["onEvent"];
  } = {},
) {
  const requests: string[] = [];
  const sessionIds: Array<string | undefined> = [];
  const errors: unknown[] = [];
  const provider = createServer((request, response) => {
    void (async () => {
      const body = await readRequestText(request);
      const header = request.headers.session_id;
      const sessionId = typeof header === "string" ? header : undefined;
      requests.push(body);
      sessionIds.push(sessionId);
      const text = options.respond
        ? await options.respond(body, sessionId, response)
        : "Fixture reply complete.";
      if (text !== undefined) {
        writeOpenAiResponsesText(response, {
          text,
          messageId: `msg_${randomUUID()}`,
          responseId: `resp_${randomUUID()}`,
        });
      }
    })().catch((error: unknown) => {
      errors.push(error);
      response.writeHead(500).end("fixture provider failed");
    });
  });
  let home: Awaited<ReturnType<typeof setupGatewayTempHome>> | undefined;
  let gateway: Gateway | undefined;
  let startup: {
    cfg: OpenClawConfig;
    configPath: string;
    token: string;
    clientDisplayName: string;
  };
  const launch = async () => {
    const portClaim = await acquireTestPortBlock({ offsets: [0, 1, 2, 3, 4] });
    gateway = await startGatewayWithClient({
      dangerouslyAllowWorkerMessagesAsUser: options.workerMessagesAsUser,
      ...startup,
      onEvent: options.onEvent,
      caps: options.caps,
      portClaim,
      clientName: GATEWAY_CLIENT_NAMES.CONTROL_UI,
      mode: GATEWAY_CLIENT_MODES.WEBCHAT,
      origin: `http://127.0.0.1:${portClaim.port}`,
    });
    await gateway.server.startupSettled;
    await waitForGatewayStartup(gateway.port);
  };
  return {
    requests,
    sessionIds,
    errors,
    get client() {
      if (!gateway) {
        throw new Error("chat fixture has not started");
      }
      return gateway.client;
    },
    get connection() {
      if (!gateway) {
        throw new Error("chat fixture has not started");
      }
      return { url: `ws://127.0.0.1:${gateway.port}`, token: startup.token };
    },
    async start() {
      resetGatewayTestState();
      options.reset?.();
      home = await setupGatewayTempHome({ prefix: `openclaw-${name}-` });
      const model = buildMockOpenAiResponsesProvider(
        await listenProvider(provider),
        `${name}-fixture`,
      );
      const token = randomUUID();
      setTestEnvValue("OPENCLAW_GATEWAY_TOKEN", token);
      const config: OpenClawConfig = {
        agents: {
          defaults: {
            workspace: home.workspaceDir,
            skipBootstrap: true,
            model: { primary: model.modelRef },
            models: { [model.modelRef]: { params: { transport: "sse", openaiWsWarmup: false } } },
          },
        },
        models: { mode: "replace", providers: { [model.providerId]: model.config } },
        gateway: { auth: { mode: "token", token } },
        hooks: { enabled: false },
      };
      startup = {
        cfg: options.configure?.(config, model) ?? config,
        token,
        configPath: await createGatewayConfigPath(home.tempHome),
        clientDisplayName: `${name}-test`,
      };
      await launch();
    },
    async restart(change?: Pick<OpenClawConfig, "channels" | "plugins" | "tools">) {
      if (!gateway) {
        throw new Error("chat fixture has not started");
      }
      await disconnectGatewayClient(gateway.client);
      markGatewayRestartDraining();
      await closeWithShutdownBudget(gateway, "prompt-prefix restart proof");
      const [lifecycleRuntime, { prepareGatewayRestartIteration }] = await Promise.all([
        import("../cli/gateway-cli/lifecycle.runtime.js"),
        import("../cli/gateway-cli/run-loop-startup.js"),
      ]);
      await prepareGatewayRestartIteration(lifecycleRuntime, { warn: console.warn }, () => true);
      startup.cfg = { ...startup.cfg, ...change };
      await launch();
    },
    async reconnectClient() {
      if (!gateway) {
        throw new Error("chat fixture has not started");
      }
      await disconnectGatewayClient(gateway.client);
      gateway.client = await connectGatewayClient({
        url: `ws://127.0.0.1:${gateway.port}`,
        token: startup.token,
        clientDisplayName: startup.clientDisplayName,
        onEvent: options.onEvent,
        caps: options.caps,
        clientName: GATEWAY_CLIENT_NAMES.CONTROL_UI,
        mode: GATEWAY_CLIENT_MODES.WEBCHAT,
        origin: `http://127.0.0.1:${gateway.port}`,
      });
    },
    async close() {
      try {
        if (gateway) {
          try {
            await disconnectGatewayClient(gateway.client);
          } finally {
            await closeWithShutdownBudget(gateway, `${name} test complete`);
          }
        }
      } finally {
        await closeProvider(provider);
        options.reset?.();
        resetGatewayTestState();
        if (home) {
          await removeGatewayTempHome(home.tempHome);
          home.envSnapshot.restore();
        }
      }
    },
  };
}

export async function sendChatAndWait(
  client: Gateway["client"],
  sessionKey: string,
  message: string,
  timeoutMs: number | AbortSignal = 30_000,
): Promise<string> {
  const accepted = await client.request<{ runId: string; status: string }>("chat.send", {
    sessionKey,
    message,
    deliver: false,
    idempotencyKey: randomUUID(),
  });
  expect(accepted.status).toBe("started");
  const completed =
    typeof timeoutMs === "number"
      ? await client.request<{ status: string }>(
          "agent.wait",
          { runId: accepted.runId, timeoutMs },
          { timeoutMs: timeoutMs + 5_000 },
        )
      : await waitForTestChatRun(client, accepted.runId, timeoutMs);
  expect(completed.status).toBe("ok");
  return accepted.runId;
}
