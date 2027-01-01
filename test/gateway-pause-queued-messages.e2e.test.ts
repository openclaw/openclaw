import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { GatewayClientRequestError, type GatewayClient } from "../src/gateway/client.js";
import { buildMockOpenAiResponsesProvider } from "../src/gateway/test-openai-responses-model.js";
import { encodePngRgba } from "../src/media/png-encode.js";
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
const edited = ["EDITED_ONE", "EDITED_TWO", "EDITED_THREE"];
const markers = ["KEEP_OPEN", ...waiting, ...edited, "AFTER_STOP", "AFTER_RESTART"];

it.skipIf(process.platform !== "linux")(
  "holds and edits waiting messages after Stop, across a crash, until they are released",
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
        const send = (message: string, replaces?: string, extra?: object) => {
          const runId = runIds.get(message) ?? randomUUID();
          runIds.set(message, runId);
          return call("chat.send", {
            sessionKey,
            idempotencyKey: runId,
            message,
            deliver: false,
            queueMode: "followup",
            ...(replaces ? { replacesQueued: runIds.get(replaces) } : {}),
            ...extra,
          });
        };
        const editLikeThePage = async (message: string, original: string, extra?: object) => {
          let replaces: string | undefined = original;
          for (;;) {
            try {
              return await send(message, replaces, extra);
            } catch (error) {
              if (!(error instanceof GatewayClientRequestError)) {
                throw error;
              }
              if (error.retryable) {
                await sleep(50);
              } else if (
                replaces &&
                asOptionalRecord(error.details)?.reason === "queued-message-gone"
              ) {
                replaces = undefined;
                runIds.delete(message);
              } else {
                throw error;
              }
            }
          }
        };
        const image = {
          type: "image",
          mimeType: "image/png",
          fileName: "large.png",
          content: encodePngRgba(Buffer.alloc(1600 * 1200 * 4, 255), 1600, 1200).toString("base64"),
        };
        const failingEdit = (message: string, original: string) =>
          send(message, original, {
            attachments: [image],
            systemInputProvenance: { kind: "internal_system" },
          });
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

        const [failed, saved] = await Promise.allSettled([
          failingEdit("FAILED_EDIT", "QUEUED_TWO"),
          editLikeThePage("EDITED_TWO", "QUEUED_TWO"),
        ]);
        expect(failed.status).toBe("rejected");
        expect(saved.status).toBe("fulfilled");
        await expect(failingEdit("REFUSED_EDIT", "QUEUED_THREE")).rejects.toThrow(
          "Only an ordinary follow-up message",
        );
        await expect(send("EDITED_THREE", "AFTER_STOP")).rejects.toThrow("already started");
        await expect(send("EDITED_THREE")).rejects.toThrow("already used");
        runIds.delete("EDITED_THREE");
        await expect(send("EDITED_THREE", "QUEUED_TWO")).rejects.toThrow("was removed");
        runIds.delete("EDITED_THREE");
        const attachments = [image];
        const windows = ["EDITED_THREE", "EDITED_THREE in another window"];
        const busy = await Promise.any(
          windows.map(async (message) => {
            await expect(send(message, "QUEUED_THREE", { attachments })).rejects.toMatchObject({
              retryable: true,
            });
            return message;
          }),
        );
        const interrupted = expectDefined(
          windows.find((message) => message !== busy),
          "interrupted edit",
        );
        await gateway.crashGateway(signal);
        await client.stopAndWait({ timeoutMs: 1000 });
        client = undefined;
        await gateway.startGateway();
        client = await connectRestartClient(gateway, {}, signal);
        await Promise.all([
          editLikeThePage(interrupted, "QUEUED_THREE", { attachments }),
          editLikeThePage("EDITED_ONE", "QUEUED_ONE"),
        ]);
        await send("AFTER_RESTART");
        await answers(["AFTER_STOP", "AFTER_RESTART"]);
        await savedOrder([runIds.get(interrupted)]);

        const reordered = ["EDITED_THREE", "EDITED_ONE", "EDITED_TWO"];
        await call("sessions.patch", { key: sessionKey, queuePausedAt: null });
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
