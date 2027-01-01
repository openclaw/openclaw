import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { buildMockOpenAiResponsesProvider } from "../src/gateway/test-openai-responses-model.js";
import { reserveTestPortListener } from "../src/test-utils/port-claims.js";
import { restartResumeConfig } from "./gateway-restart-resume.test-support.js";
import {
  connectRestartClient,
  restartProviderServer,
  restartResumeEnv,
  restartToolNames,
  writeRestartJsonText,
  writeRestartToolCalls,
} from "./gateway-restart.test-support.js";
import { writeOpenAiResponsesText } from "./helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { createDeferred } from "./helpers/promise.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

it.skipIf(process.platform === "win32").for([{ restart: false }, { restart: true }])(
  "a command result is answered after its turn failed once, restart=$restart",
  { timeout: 180_000 },
  async ({ restart }, { signal }) => {
    const failed = createDeferred<never>();
    void failed.promise.catch(() => {});
    const sessionKey = "agent:main:main";
    let refusals = 0;
    let commands = 0;
    let answering = false;
    let sequence = 0;
    const reservation = await reserveTestPortListener({
      offsets: [0],
      signal,
      createListener: () =>
        restartProviderServer(
          failed,
          async (_request, response, body) => {
            const text = JSON.stringify(Array.isArray(body.input) ? body.input : []);
            const tools = restartToolNames(body);
            const ordinal = ++sequence;
            const reply = (value: string) =>
              body.stream === false
                ? writeRestartJsonText(response, value, String(ordinal))
                : writeOpenAiResponsesText(response, {
                    text: value,
                    messageId: `msg_${ordinal}`,
                    responseId: `resp_${ordinal}`,
                  });
            if (!tools.length) {
              reply("Title");
            } else if (text.includes("COMMAND_RESULT_READY")) {
              if (!answering) {
                refusals++;
                answering = !restart && refusals === 2;
                response.writeHead(400, { "content-type": "application/json" });
                response.end(
                  JSON.stringify({
                    error: { type: "invalid_request_error", message: "Model refused this once." },
                  }),
                );
              } else {
                reply("RESULT_ANSWERED");
              }
            } else {
              commands++;
              const calls = [
                {
                  name: "exec",
                  args: { command: "sleep 3; printf 'COMMAND_RESULT_%s' READY", background: true },
                },
                { name: "sessions_yield", args: {} },
              ];
              writeRestartToolCalls(
                response,
                `resp_${ordinal}`,
                calls.map(({ name, args }, index) => ({
                  type: "function_call",
                  id: `fc_${ordinal}_${index}`,
                  call_id: `call_${ordinal}_${index}`,
                  name: tools.includes(name) ? name : "dispatch_action",
                  arguments: JSON.stringify(tools.includes(name) ? args : { id: name, args }),
                })),
              );
            }
          },
          { ignoreAborted: true },
        ),
    });
    const instance = await createOpenClawTestInstance({
      name: `exec-result-retry-${restart}`,
      signal,
      config: restartResumeConfig(
        buildMockOpenAiResponsesProvider(`http://127.0.0.1:${reservation.claim.port}/v1`),
      ),
      env: restartResumeEnv,
    });
    let client: Awaited<ReturnType<typeof connectRestartClient>> | undefined;
    const messages = async () => {
      const history = await client!.request<{ messages: unknown[] }>("chat.history", {
        sessionKey,
      });
      return history.messages.filter(isRecord);
    };
    await runQaGatewayFixture(
      async () => {
        await instance.startGateway();
        client = await connectRestartClient(instance, {}, signal);
        await client.request("chat.send", {
          sessionKey,
          message: "RUN_COMMAND",
          idempotencyKey: randomUUID(),
          deliver: false,
        });
        await Promise.race([
          failed.promise,
          vi.waitFor(() => expect(refusals).toBeGreaterThan(restart ? 0 : 1), {
            timeout: 60_000,
            interval: 20,
          }),
        ]);
        if (restart) {
          await setTimeout(700, undefined, { signal });
          await client.stopAndWait();
          await instance.stopGateway();
          answering = true;
          await instance.startGateway();
          client = await connectRestartClient(instance, {}, signal);
        }
        await vi.waitFor(
          async () => expect(JSON.stringify(await messages())).toContain("RESULT_ANSWERED"),
          { timeout: 60_000, interval: 250 },
        );
        await setTimeout(4_000, undefined, { signal });
        const shown = await messages();
        expect(
          shown.filter((message) => JSON.stringify(message).includes("RESULT_ANSWERED")),
        ).toHaveLength(1);
        expect(commands).toBe(1);
        expect(
          shown.filter((message) => JSON.stringify(message).includes("Model refused this once")),
        ).toHaveLength(1);
      },
      async () => {
        await client?.stopAndWait();
      },
      instance.cleanup,
      async () => reservation.listener.closeAllConnections(),
      reservation.releaseListener,
      reservation.claim.release,
    );
  },
);
