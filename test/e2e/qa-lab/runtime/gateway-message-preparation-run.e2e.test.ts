import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, expect, it } from "vitest";
import { startQaMockOpenAiServer } from "../../../../extensions/qa-lab/api.js";
import {
  disconnectGatewayClient,
  startGatewayWithClient,
} from "../../../../src/gateway/test-helpers.e2e.js";
import { createOpenAiResponsesModelConfig } from "../../../helpers/openai-responses-model-fixture.js";
import { runQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import { useAutoCleanupTempDirTracker } from "../../../helpers/temp-dir.js";
import { withFixturePlugin } from "./fixture-plugin-config.js";
import { prepareRecoveryHome, resetGatewayState } from "./gateway-startup-routing.test-support.js";

const CHANNEL = "preparation-run-proof";
const FAILURE = "preparation backend unavailable";
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

type Observation = {
  kind: "before" | "admission" | "send" | "sent";
  to?: string;
  runId?: string;
  contextRunId?: string;
  success?: boolean;
  error?: string;
};

beforeEach(resetGatewayState);
afterEach(resetGatewayState);

it("keeps the agent run on message observations when channel preparation throws", async () => {
  const home = tempDirs.make("openclaw-gateway-preparation-run-");
  const token = randomUUID();
  const eventName = `preparation-run-${randomUUID()}`;
  const { workspaceDir, configPath, envSnapshot } = await prepareRecoveryHome(home, token, true);
  const pluginDir = path.join(workspaceDir, "plugins", CHANNEL);
  const observations: Observation[] = [];
  const observe = (event: Observation) => observations.push(event);
  let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
  let mock: Awaited<ReturnType<typeof startQaMockOpenAiServer>> | undefined;
  try {
    await runQaGatewayFixture(
      async () => {
        await fs.mkdir(pluginDir, { recursive: true });
        await fs.writeFile(
          path.join(pluginDir, "openclaw.plugin.json"),
          JSON.stringify({
            id: CHANNEL,
            activation: { onStartup: true },
            channels: [CHANNEL],
            configSchema: { type: "object", additionalProperties: false, properties: {} },
          }),
        );
        await fs.writeFile(
          path.join(pluginDir, "index.mjs"),
          `import { createMessageReceiptFromOutboundResults } from "openclaw/plugin-sdk/channel-outbound";
    const channel = ${JSON.stringify(CHANNEL)};
    const emit = (event) => process.emit(${JSON.stringify(eventName)}, event);
    let sequence = 0;
    export default {
      id: channel,
      register(api) {
        api.on("before_tool_call", (event, context) => {
          if (event.toolName === "message") emit({ kind: "before", runId: context.runId });
        });
        api.on("message_sent", (event, context) => emit({
          kind: "sent", to: event.to, runId: event.runId, contextRunId: context.runId,
          success: event.success, error: event.error,
        }));
        api.registerChannel({ plugin: {
          id: channel,
          meta: { id: channel, label: "Preparation Run Proof", selectionLabel: "Preparation Run Proof",
            docsPath: "/channels/preparation-run-proof", blurb: "Gateway preparation failure fixture." },
          capabilities: { chatTypes: ["direct"] },
          messaging: { targetResolver: {
            looksLikeId: (raw) => raw === "room-ok" || raw === "room-fail",
          } },
          config: { listAccountIds: () => ["default"],
            resolveAccount: (_cfg, accountId) => ({ accountId: accountId ?? "default" }),
            isEnabled: () => true, isConfigured: () => true },
          message: { id: channel, durableFinal: {
            capabilities: { text: true },
            admitDeferredDelivery: ({ to }) => {
              emit({ kind: "admission", to });
              if (to === "room-fail") throw new Error(${JSON.stringify(FAILURE)});
              return { status: "allowed" };
            },
          }, send: { text: async ({ to, onPlatformSendDispatch }) => {
            await onPlatformSendDispatch?.();
            emit({ kind: "send", to });
            const result = { channel, messageId: "proof-" + ++sequence };
            return { messageId: result.messageId,
              receipt: createMessageReceiptFromOutboundResults({ results: [result], kind: "text" }) };
          } } },
        } });
      },
    };
    `,
        );
        process.on(eventName, observe);
        mock = await startQaMockOpenAiServer();
        const providerId = "mock-openai";
        const modelId = "gpt-preparation-run";
        const modelRef = `${providerId}/${modelId}`;
        const config = createOpenAiResponsesModelConfig({
          baseUrl: mock.baseUrl,
          providerId,
          modelId,
          reasoning: false,
          toolProfile: "full",
        });
        config.agents!.defaults!.workspace = workspaceDir;
        config.agents!.defaults!.models![modelRef]!.params = {
          transport: "sse",
          openaiWsWarmup: false,
        };
        config.agents!.entries = { main: {} };
        // Expose the actual message tool, without unrelated discovery/code-mode hops.
        config.tools = { profile: "full", allow: ["message"], codeMode: false, toolSearch: false };
        config.gateway = { auth: { mode: "token", token }, controlUi: { enabled: false } };
        const fixtureConfig = withFixturePlugin(config, pluginDir, CHANNEL);
        gateway = await startGatewayWithClient({
          cfg: fixtureConfig,
          configPath,
          token,
          clientDisplayName: "vitest-message-preparation-run",
        });
        await gateway.server.startupSettled;
        for (const to of ["room-ok", "room-fail"]) {
          const firstObservation = observations.length;
          const started = await gateway.client.request<{ runId: string }>("agent", {
            sessionKey: `agent:main:preparation-run-${to}`,
            createSessionIfMissing: true,
            message: "tool search qa check target=message",
            channel: CHANNEL,
            replyChannel: CHANNEL,
            replyTo: to,
            deliver: false,
            idempotencyKey: randomUUID(),
          });
          // Queue custody is pending, not terminal; retain the original wait budget.
          const deadline = Date.now() + 30_000;
          let settled: { runId: string; status: string };
          do {
            settled = await gateway.client.request("agent.wait", {
              runId: started.runId,
              timeoutMs: Math.max(1, deadline - Date.now()),
            });
            if (settled.status !== "pending") {
              break;
            }
            await sleep(Math.max(0, Math.min(100, deadline - Date.now())));
          } while (Date.now() < deadline);
          expect(settled).toMatchObject({ runId: started.runId, status: "ok" });
          const turn = observations.slice(firstObservation);
          expect(turn.filter((entry) => entry.kind === "before")).toEqual([
            { kind: "before", runId: started.runId },
          ]);
          expect(turn.filter((entry) => entry.kind === "admission")).toContainEqual({
            kind: "admission",
            to,
          });
          expect(turn.filter((entry) => entry.kind === "send")).toEqual(
            to === "room-ok" ? [{ kind: "send", to }] : [],
          );
          await expect
            .poll(() =>
              observations.slice(firstObservation).filter((entry) => entry.kind === "sent"),
            )
            .toHaveLength(1);
          expect(
            observations.slice(firstObservation).filter((entry) => entry.kind === "sent"),
          ).toEqual([
            {
              kind: "sent",
              to,
              runId: started.runId,
              contextRunId: started.runId,
              success: to === "room-ok",
              error: to === "room-ok" ? undefined : expect.stringContaining(FAILURE),
            },
          ]);
        }
      },
      () => (gateway ? disconnectGatewayClient(gateway.client) : undefined),
      () => gateway?.server.close({ reason: "Gateway preparation run test complete" }),
      () => mock?.stop(),
    );
  } finally {
    process.removeListener(eventName, observe);
    envSnapshot.restore();
  }
}, 90_000);
