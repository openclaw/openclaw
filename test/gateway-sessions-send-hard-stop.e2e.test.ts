import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { writeToolCall } from "../src/gateway/gateway-provider-fixture.test-support.js";
import { createSubagentModelConfig } from "../src/gateway/server.subagent-stop-settlement.product.test-support.js";
import {
  extractToolCardsCached,
  resolveSessionSendState,
  resolveToolCardOutcome,
} from "../ui/src/lib/chat/tool-cards.js";
import { readRestartSession, restartToolNames } from "./gateway-restart.test-support.js";
import { connectGatewayStatusClient } from "./helpers/gateway-e2e-harness.js";
import { readRequestText } from "./helpers/gateway-integration-fixtures.js";
import { startOpenAiResponsesModelServer } from "./helpers/openai-responses-model-fixture.js";
import {
  isCompletionCheckRequest,
  writeOpenAiResponsesText,
} from "./helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { createDeferred } from "./helpers/promise.js";

const TEXT = "MESSAGE-BEFORE-THE-STOP";
const sender = "agent:main:sender";
const receiver = "agent:main:receiver";

it.skipIf(process.platform === "win32")(
  "settles a send whose Gateway was killed after the message arrived",
  { timeout: 300_000 },
  async () => {
    const arrived = createDeferred();
    let stopped = false;
    let calls = 0;
    const resumed: string[] = [];
    const model = await startOpenAiResponsesModelServer({
      modelId: "hard-stop",
      bindError: "Expected isolated model",
      onRequest: async (request, response) => {
        const body = await readRequestText(request);
        const reply = (text: string) => {
          if (!response.destroyed) {
            writeOpenAiResponsesText(response, {
              text,
              messageId: `msg_${randomUUID()}`,
              responseId: `resp_${randomUUID()}`,
            });
          }
        };
        if (isCompletionCheckRequest(body) || restartToolNames(JSON.parse(body)).length === 0) {
          reply("Title");
          return;
        }
        if (body.includes("SENDER-TASK")) {
          calls++;
          if (calls === 1) {
            writeToolCall(response, "sessions_send", {
              sessionKey: receiver,
              message: TEXT,
              mode: "followup",
              timeoutSeconds: 120,
            });
            return;
          }
          resumed.push(body);
          reply("Sender done.");
          return;
        }
        if (body.includes(TEXT) && !stopped) {
          arrived.resolve();
          return;
        }
        reply("Receiver done.");
      },
    });
    const config = createSubagentModelConfig("", {
      baseUrl: `${model.baseUrl}/v1`,
      modelId: "hard-stop",
      runtime: true,
    });
    delete config.agents!.defaults!.workspace;
    config.tools = { ...config.tools, sessions: { visibility: "all" } };
    const instance = await createOpenClawTestInstance({
      name: "session-send-hard-stop",
      config: config as Record<string, unknown>,
      env: { OPENCLAW_TEST_MINIMAL_GATEWAY: "0" },
      startTimeoutMs: 120_000,
      stopTimeoutMs: 60_000,
    });
    let client: Awaited<ReturnType<typeof connectGatewayStatusClient>> | undefined;
    const history = async (sessionKey: string) =>
      (await client!.request<{ messages?: unknown[] }>("chat.history", { sessionKey })).messages ??
      [];
    const outcome = async () => {
      const cards = (await history(sender))
        .flatMap((message) => extractToolCardsCached(message))
        .filter((card) => card.name === "sessions_send");
      const card = cards.findLast((entry) => entry.outputText) ?? cards.at(-1);
      const copies = (await history(receiver)).filter((message) => {
        const { role } = message as { role?: string };
        return role !== "toolResult" && JSON.stringify(message).includes(TEXT);
      }).length;
      return {
        state: card && resolveSessionSendState(card, resolveToolCardOutcome(card, false)),
        copies,
        output: card?.outputText,
      };
    };
    const stop = async () => {
      await client?.stopAndWait({ timeoutMs: 5_000 }).catch(() => {});
      const child = instance.child;
      assert(child);
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
      await instance.stopGateway();
    };
    try {
      await instance.startGateway();
      client = await connectGatewayStatusClient(instance, 60_000);
      for (const key of [sender, receiver]) {
        await client.request("sessions.create", { key, agentId: "main" });
      }
      await client.request("chat.send", {
        sessionKey: sender,
        message: "SENDER-TASK: tell the other chat.",
        idempotencyKey: randomUUID(),
        deliver: false,
      });
      await arrived.promise;
      await stop();
      stopped = true;
      for (const when of ["after the start", "after another start"]) {
        await instance.startGateway();
        client = await connectGatewayStatusClient(instance, 60_000);
        await vi.waitUntil(() => resumed.length > 0, { timeout: 60_000 }).catch(async () => {
          const row = readRestartSession(instance.state.agentDir("main"), sender);
          throw new Error(
            JSON.stringify(
              {
                row,
                outcome: await outcome(),
                sender: await history(sender),
                receiver: await history(receiver),
                logs: instance.logs().slice(-6_000),
              },
              null,
              1,
            ),
          );
        });
        await vi.waitFor(
          async () => {
            const { output, ...shown } = await outcome();
            expect({ when, ...shown }, `card output: ${output}`).toEqual({
              when,
              state: "sent",
              copies: 1,
            });
          },
          { timeout: 30_000, interval: 500 },
        );
        expect(resumed[0], "the sending agent sees the settled result").toMatch(
          /\\"status\\":\s*\\"accepted\\"/u,
        );
        await stop();
      }
      expect(calls, "the sender did not send it again").toBe(2);
    } finally {
      await client?.stopAndWait({ timeoutMs: 5_000 }).catch(() => {});
      await instance.cleanup();
      await model.close();
    }
  },
);
