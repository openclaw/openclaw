import { randomUUID } from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import type { GatewayClient } from "../src/gateway/client.js";
import { buildMockOpenAiResponsesProvider } from "../src/gateway/test-openai-responses-model.js";
import {
  connectRestartClient,
  restartModelConfig,
  restartResumeEnv,
} from "./gateway-restart.test-support.js";
import { readRequestText } from "./helpers/gateway-integration-fixtures.js";
import { startOpenAiResponsesModelServer } from "./helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "./helpers/openai-responses-sse.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "./helpers/openclaw-test-instance.js";
import { createDeferred } from "./helpers/promise.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

const sessionKey = "agent:main:paused-queue";
const waiting = ["QUEUED_ONE", "QUEUED_TWO", "QUEUED_THREE"];
const markers = ["KEEP_OPEN", ...waiting, "AFTER_STOP", "AFTER_RESTART"];

it.skipIf(process.platform !== "linux")(
  "holds waiting messages after Stop, across a crash, until they are released",
  { timeout: 300_000 },
  async ({ signal }) => {
    const release = createDeferred();
    const asked: string[] = [];
    const provider = await startOpenAiResponsesModelServer({
      modelId: "gpt-5.6-luna",
      bindError: "paused queue model unavailable",
      async onRequest(request, response) {
        const { input } = JSON.parse(await readRequestText(request)) as {
          input: { role?: string }[];
        };
        const newest = JSON.stringify(input.findLast(({ role }) => role === "user"));
        const marker = markers.find((candidate) => newest?.includes(candidate));
        if (marker) {
          asked.push(marker);
        }
        if (marker === "KEEP_OPEN") {
          await release.promise;
        }
        if (response.destroyed) {
          return;
        }
        writeOpenAiResponsesText(response, {
          text: `Answered ${marker ?? "something else"}`,
          messageId: `msg_${randomUUID()}`,
          responseId: `resp_${randomUUID()}`,
        });
      },
    });
    let instance: OpenClawTestInstance | undefined;
    let client: GatewayClient | undefined;
    await runQaGatewayFixture(
      async () => {
        const model = buildMockOpenAiResponsesProvider(`${provider.baseUrl}/v1`, "gpt-5.6-luna");
        instance = await createOpenClawTestInstance({
          name: "paused-queue",
          signal,
          startTimeoutMs: 120_000,
          config: {
            ...restartModelConfig(model, undefined),
            plugins: { slots: { memory: "none" } },
          },
          env: restartResumeEnv,
        });
        const gateway = instance;
        const call = <T>(method: string, params: object) =>
          expectDefined(client, "connected client").request<T>(method, params, {
            expectFinal: false,
          });
        const runIds = new Map<string, string>();
        const send = (message: string) => {
          const runId = randomUUID();
          runIds.set(message, runId);
          return call("chat.send", {
            sessionKey,
            idempotencyKey: runId,
            message,
            deliver: false,
            queueMode: "followup",
          });
        };
        const answers = async (expected: string[]) => {
          const read = async () => {
            const { messages } = await call<{ messages: { role?: string }[] }>("chat.history", {
              sessionKey,
            });
            return messages
              .filter(({ role }) => role === "assistant")
              .flatMap((message) => JSON.stringify(message).match(/Answered \w+/)?.[0] ?? []);
          };
          await expect
            .poll(read, { timeout: 90_000, interval: 250 })
            .toEqual(expected.map((marker) => `Answered ${marker}`))
            .catch((error: unknown) => {
              throw new Error(
                `model saw ${asked.join(", ")}
${gateway.logs()}`,
                {
                  cause: error,
                },
              );
            });
        };

        await gateway.startGateway();
        client = await connectRestartClient(gateway, {}, signal);
        await call("sessions.create", { agentId: "main", key: sessionKey });
        await send("KEEP_OPEN");
        await expect.poll(() => asked, { timeout: 60_000 }).toEqual(["KEEP_OPEN"]);
        for (const message of waiting) {
          await send(message);
        }

        const last = runIds.get("QUEUED_THREE");
        await call("sessions.patch", { key: sessionKey, queueOrder: ["not-waiting", last] });
        const savedOrder = (order: unknown) =>
          expect
            .poll(
              async () => {
                const { sessions } = (await call("sessions.list", {})) as {
                  sessions: { key: string; queueOrder?: string[] }[];
                };
                return sessions.find(({ key }) => key === sessionKey)?.queueOrder;
              },
              { timeout: 20_000 },
            )
            .toEqual(order);
        await call("sessions.abort", { key: sessionKey, pauseQueued: true });
        release.resolve();
        await send("AFTER_STOP");
        await answers(["AFTER_STOP"]);
        await savedOrder([last]);

        await client.stopAndWait({ timeoutMs: 1000 });
        client = undefined;
        await gateway.crashGateway(signal);
        await gateway.startGateway();
        client = await connectRestartClient(gateway, {}, signal);
        await send("AFTER_RESTART");
        await answers(["AFTER_STOP", "AFTER_RESTART"]);
        await savedOrder([last]);

        const reordered = waiting.toReversed();
        await call("sessions.patch", {
          key: sessionKey,
          queueOrder: reordered.map((message) => runIds.get(message)),
          queuePausedAt: null,
        });
        await answers(["AFTER_STOP", "AFTER_RESTART", ...reordered]);
        expect(asked).toEqual(["KEEP_OPEN", "AFTER_STOP", "AFTER_RESTART", ...reordered]);
        await savedOrder(undefined);
      },
      () => release.resolve(),
      () => client?.stopAndWait({ timeoutMs: 1000 }),
      () => instance?.cleanup(),
      () => provider.close(),
    );
  },
);
