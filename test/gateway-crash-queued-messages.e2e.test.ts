import { randomUUID } from "node:crypto";
import { once } from "node:events";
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
import { createDeferred, withinTest } from "./helpers/promise.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

const sessionKey = "agent:main:crash-queue";
const waiting = ["QUEUED_ONE", "QUEUED_TWO", "QUEUED_THREE"];

it.skipIf(process.platform !== "linux")(
  "runs waiting messages once and in order after the Gateway is killed",
  { timeout: 240_000 },
  async ({ signal }) => {
    let modelCalls = 0;
    const release = createDeferred();
    const answered: string[] = [];
    let killed = false;
    const provider = await startOpenAiResponsesModelServer({
      modelId: "gpt-5.6-luna",
      bindError: "crash queue model unavailable",
      async onRequest(request, response) {
        const text = JSON.stringify(JSON.parse(await readRequestText(request)));
        const newest = waiting.findLast((marker) => text.includes(marker));
        if (!killed) {
          modelCalls++;
          await release.promise;
        } else if (newest) {
          answered.push(newest);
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
            plugins: { slots: { memory: "none" } },
          },
          env: restartResumeEnv,
        });
        const gateway = instance;
        await instance.startGateway();
        client = await connectRestartClient(instance, {}, signal);
        await client.request("sessions.create", { agentId: "main", key: sessionKey });
        const send = (message: string) =>
          expectDefined(client, "connected client").request(
            "chat.send",
            {
              sessionKey,
              idempotencyKey: randomUUID(),
              message,
              deliver: false,
              queueMode: "followup",
            },
            { expectFinal: false },
          );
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
        const child = expectDefined(instance.child, "running Gateway");
        const closed = once(child, "close");
        killed = true;
        expect(child.kill("SIGKILL")).toBe(true);
        await withinTest(closed, signal);
        release.resolve();
        await client.stopAndWait({ timeoutMs: 1000 });
        client = undefined;
        await instance.startGateway();
        client = await connectRestartClient(instance, {}, signal);
        await expect
          .poll(() => answered.length, { timeout: 90_000, interval: 250 })
          .toBeGreaterThanOrEqual(waiting.length)
          .catch((error: unknown) => {
            throw new Error(`answered ${answered.join(", ") || "nothing"}\n${gateway.logs()}`, {
              cause: error,
            });
          });
        expect(answered).toEqual(waiting);
        const history = await client.request<{
          pendingInputs?: { items: unknown[] };
          messages: { role?: string; content?: unknown }[];
        }>("chat.history", { sessionKey });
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
