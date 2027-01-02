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

const sessionKey = "agent:main:crash-queue";
const queued = (count: number) => Array.from({ length: count }, (_, i) => `QUEUED_${i + 10}`);

it.skipIf(process.platform !== "linux").for([
  {
    name: "in the order they were sent",
    waiting: queued(3),
    orders: [],
    expected: queued(3),
  },
  {
    name: "in an order changed twice across more than one page",
    waiting: queued(23),
    orders: [
      ["QUEUED_32", "QUEUED_12"],
      ["QUEUED_31", "QUEUED_32"],
    ],
    expected: [...new Set(["QUEUED_31", "QUEUED_32", "QUEUED_12", ...queued(23)])],
  },
])(
  "runs waiting messages once and $name after the Gateway is killed",
  { timeout: 240_000 },
  async ({ waiting, orders, expected }, { signal }) => {
    let modelCalls = 0;
    const release = createDeferred();
    const answered: string[] = [];
    let killed = false;
    const provider = await startOpenAiResponsesModelServer({
      modelId: "gpt-5.6-luna",
      bindError: "crash queue model unavailable",
      async onRequest(request, response) {
        const { input } = JSON.parse(await readRequestText(request)) as {
          input: { role?: string }[];
        };
        const current = JSON.stringify(input.findLast(({ role }) => role === "user"));
        const newest = waiting.find((marker) => current?.includes(marker));
        if (!killed) {
          modelCalls++;
          await release.promise;
        } else if (newest) {
          answered.push(newest);
        }
        if (response.destroyed) {
          return;
        }
        writeOpenAiResponsesText(response, {
          text: `Answered ${newest ?? "the first message"}`,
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
          name: "crash-queue",
          signal,
          startTimeoutMs: 120_000,
          config: {
            ...restartModelConfig(model, undefined),
            messages: { queue: { cap: 30 } },
            plugins: { slots: { memory: "none" } },
          },
          env: restartResumeEnv,
        });
        const gateway = instance;
        await instance.startGateway();
        client = await connectRestartClient(instance, {}, signal);
        await client.request("sessions.create", { agentId: "main", key: sessionKey });
        const runIds = new Map<string, string>();
        const send = (message: string) => {
          const runId = randomUUID();
          runIds.set(message, runId);
          return expectDefined(client, "connected client").request(
            "chat.send",
            {
              sessionKey,
              idempotencyKey: runId,
              message,
              deliver: false,
              queueMode: "followup",
            },
            { expectFinal: false },
          );
        };
        await send("FIRST: keep this reply open.");
        await expect
          .poll(() => modelCalls, { timeout: 60_000 })
          .toBeGreaterThan(0)
          .catch((error: unknown) => {
            throw new Error(`the first reply never started\n${gateway.logs()}`, { cause: error });
          });
        for (const message of waiting) {
          await send(message);
        }
        for (const order of orders) {
          await client.request("sessions.patch", {
            key: sessionKey,
            queueOrder: order.map((message) => runIds.get(message)),
          });
        }
        await client.stopAndWait({ timeoutMs: 1000 });
        client = undefined;
        killed = true;
        await gateway.crashGateway(signal);
        release.resolve();
        await instance.startGateway();
        client = await connectRestartClient(instance, {}, signal);
        const readHistory = () =>
          expectDefined(client, "connected client").request<{
            messages: { role?: string }[];
          }>("chat.history", { sessionKey });
        const readReplies = async () =>
          (await readHistory()).messages
            .filter(({ role }) => role === "assistant")
            .flatMap((message) => JSON.stringify(message).match(/Answered QUEUED_\w+/)?.[0] ?? []);
        await expect
          .poll(readReplies, { timeout: 90_000, interval: 250 })
          .toEqual(expected.map((message) => `Answered ${message}`))
          .catch((error: unknown) => {
            throw new Error(`answered ${answered.join(", ") || "nothing"}\n${gateway.logs()}`, {
              cause: error,
            });
          });
        expect(answered).toEqual(expected);
        const history = await readHistory();
        const sent = JSON.stringify(history.messages.filter(({ role }) => role === "user"));
        for (const message of waiting) {
          expect(sent.split(message)).toHaveLength(2);
        }
      },
      () => release.resolve(),
      () => client?.stopAndWait({ timeoutMs: 1000 }),
      () => instance?.cleanup(),
      () => provider.close(),
    );
  },
);
