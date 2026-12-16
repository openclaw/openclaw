import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { createQaGatewayChild } from "../../../../extensions/qa-lab/api.js";
import { anthropicTextTurn } from "../../../anthropic-text-turn.test-support.js";
import { closeHttpServer } from "../../../helpers/gateway-integration-fixtures.js";
import { runQaGatewayFixture, stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import {
  listenLoopback,
  messageText,
  sendChat,
  type GatewayChatHistory,
  waitForRun,
} from "./gateway-recovery.test-support.js";

const PRIMARY = "claude-opus-4-8";
const FALLBACK = "claude-sonnet-4-6";
const FALLBACK_ANSWER = "Here is the stability summary for batch 7.";

function bioRefusal(): string {
  return [
    { type: "message_start", message: { id: `msg_${randomUUID()}`, usage: {} } },
    {
      type: "message_delta",
      delta: { stop_reason: "refusal", stop_details: { type: "refusal", category: "bio" } },
      usage: { input_tokens: 3, output_tokens: 0 },
    },
    { type: "message_stop" },
  ]
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
}

async function startClassifierRefusingProvider() {
  const models: string[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      let body = "";
      for await (const chunk of request) {
        body += chunk;
      }
      const model = (JSON.parse(body) as { model?: unknown }).model;
      models.push(String(model));
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        model === PRIMARY
          ? bioRefusal()
          : anthropicTextTurn(String(model), FALLBACK_ANSWER, `msg_${randomUUID()}`, 3, 9),
      );
    })().catch((error: unknown) => {
      response.writeHead(500).end(error instanceof Error ? error.message : String(error));
    });
  });
  const baseUrl = await listenLoopback(server, "refusal provider did not bind a loopback port");
  return { baseUrl, models, stop: () => closeHttpServer(server) };
}

it("answers a classifier refusal from the configured fallback and keeps the session there", async () => {
  const provider = await startClassifierRefusingProvider();
  const gatewayOwner = createQaGatewayChild();
  await runQaGatewayFixture(
    async () => {
      const gateway = await gatewayOwner.start({
        repoRoot: process.cwd(),
        command: {
          executablePath: process.execPath,
          argsPrefix: ["dist/entry.js"],
          cwd: process.cwd(),
          tempParentDir: process.env.TMPDIR ?? tmpdir(),
          usePackagedPlugins: false,
        },
        providerBaseUrl: provider.baseUrl,
        providerMode: "mock-openai",
        primaryModel: `anthropic/${PRIMARY}`,
        alternateModel: `anthropic/${FALLBACK}`,
        transportBaseUrl: "http://127.0.0.1",
        controlUiEnabled: false,
        runtimeEnvPatch: {
          OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
          OPENCLAW_SKIP_CHANNELS: "1",
          OPENCLAW_TEST_MINIMAL_GATEWAY: "1",
        },
        mutateConfig: ({ plugins: _plugins, ...config }) => config,
      });
      const sessionKey = `agent:qa:refusal-failover-${randomUUID()}`;
      const turn = async (prompt: string) => {
        const before = provider.models.length;
        const started = await sendChat(gateway, sessionKey, prompt);
        const terminal = await waitForRun(gateway, started.runId);
        const history = (await gateway.call(
          "chat.history",
          { sessionKey, limit: 50 },
          { timeoutMs: 10_000 },
        )) as GatewayChatHistory;
        const texts = (history.messages ?? []).map(
          (message) => `${String(message.role)}: ${messageText(message)}`,
        );
        const observed = {
          models: provider.models.slice(before),
          status: terminal.status,
          fallbackAnswerShown: texts.includes(`assistant: ${FALLBACK_ANSWER}`),
          refusalNoticeShown: texts.some((text) =>
            text.includes("provider safety filter declined"),
          ),
        };
        console.log(`[refusal-failover] ${JSON.stringify(observed)}`);
        return observed;
      };

      const first = await turn("Summarize the stability data for batch 7.");
      const second = await turn("And batch 8?");

      expect(first.models).toEqual([PRIMARY, FALLBACK]);
      expect(first.status).toBe("ok");
      expect(first.fallbackAnswerShown).toBe(true);
      expect(first.refusalNoticeShown).toBe(true);
      expect(second.models).toEqual([FALLBACK]);
      expect(second.status).toBe("ok");
    },
    () => stopQaGatewayFixture(gatewayOwner),
    () => provider.stop(),
  );
}, 90_000);
