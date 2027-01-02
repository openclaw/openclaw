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

const cases: Array<{ name: string; restart: boolean; goal?: true; billing?: true }> = [
  { name: "is answered after its turn failed once", restart: false },
  { name: "is answered after its turn failed once and a restart", restart: true },
  { name: "reaches a goal chat once before the goal advances", restart: false, goal: true },
  { name: "shows a billing error from its second try once", restart: false, billing: true },
];

it.skipIf(process.platform === "win32").for(cases)(
  "a command result $name",
  { timeout: 180_000 },
  async ({ restart, goal = false, billing = false }, { signal }) => {
    const failed = createDeferred<never>();
    void failed.promise.catch(() => {});
    const sessionKey = "agent:main:main";
    let refusals = 0;
    let commands = 0;
    let answering = goal;
    const turns: string[] = [];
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
            const callTools = (calls: Array<{ name: string; args: Record<string, unknown> }>) =>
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
            } else if (text.includes("Advance the active goal")) {
              turns.push("goal");
              if (turns.filter((turn) => turn === "goal").length === 1) {
                callTools([{ name: "update_goal", args: { status: "complete" } }]);
              } else {
                reply("GOAL_FINISHED");
              }
            } else if (text.includes("COMMAND_RESULT_READY")) {
              turns.push(
                text.includes("Your last turn with this result failed") ? "repeated" : "result",
              );
              if (!answering) {
                refusals++;
                answering = !restart && !billing && refusals === 2;
                const unpaid = billing && turns.at(-1) === "repeated";
                response.writeHead(unpaid ? 402 : 400, { "content-type": "application/json" });
                response.end(
                  JSON.stringify({
                    error: unpaid
                      ? {
                          type: "insufficient_quota",
                          message: "Payment required: no credits left.",
                        }
                      : { type: "invalid_request_error", message: "Model refused this once." },
                  }),
                );
              } else {
                reply("RESULT_ANSWERED");
              }
            } else {
              commands++;
              callTools([
                ...(goal ? [{ name: "create_goal", args: { objective: "Use the result" } }] : []),
                {
                  name: "exec",
                  args: { command: "sleep 3; printf 'COMMAND_RESULT_%s' READY", background: true },
                },
                { name: "sessions_yield", args: {} },
              ]);
            }
          },
          { ignoreAborted: true },
        ),
    });
    const config = restartResumeConfig(
      buildMockOpenAiResponsesProvider(`http://127.0.0.1:${reservation.claim.port}/v1`),
    );
    const instance = await createOpenClawTestInstance({
      name: `exec-result-retry-${restart}-${goal}-${billing}`,
      signal,
      config: goal
        ? {
            ...config,
            tools: {
              ...config.tools,
              allow: [...(config.tools?.allow ?? []), "create_goal", "update_goal"],
            },
          }
        : config,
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
        if (!goal) {
          await Promise.race([
            failed.promise,
            vi.waitFor(() => expect(refusals).toBeGreaterThan(restart ? 0 : 1), {
              timeout: 60_000,
              interval: 20,
            }),
          ]);
        }
        if (billing) {
          await vi.waitFor(() => expect(turns.at(-1)).toBe("repeated"), {
            timeout: 30_000,
            interval: 20,
          });
          const attempts = turns.length;
          await setTimeout(12_000, undefined, { signal });
          expect(turns).toHaveLength(attempts);
          const history = await messages();
          const shown = history.map((message) => JSON.stringify(message));
          const notices = history.map(({ content }) => JSON.stringify(content) ?? "");
          expect(
            shown.filter((message) => message.includes("Model refused this once")),
          ).toHaveLength(1);
          expect(
            notices.filter((notice) => /billing|credits/i.test(notice)),
            shown.join("\n"),
          ).toHaveLength(1);
          answering = true;
          await client.request("chat.send", {
            sessionKey,
            message: "Please try again",
            idempotencyKey: randomUUID(),
            deliver: false,
          });
          await vi.waitFor(
            async () => expect(JSON.stringify(await messages())).toContain("RESULT_ANSWERED"),
            { timeout: 60_000, interval: 250 },
          );
          expect(commands).toBe(1);
          return;
        }
        if (restart) {
          await setTimeout(700, undefined, { signal });
          await client.stopAndWait();
          await instance.stopGateway();
          answering = true;
          await instance.startGateway();
          client = await connectRestartClient(instance, {}, signal);
        }
        await Promise.race([
          failed.promise,
          vi.waitFor(
            async () =>
              expect(JSON.stringify(await messages())).toContain(
                goal ? "GOAL_FINISHED" : "RESULT_ANSWERED",
              ),
            { timeout: 60_000, interval: 250 },
          ),
        ]);
        await setTimeout(4_000, undefined, { signal });
        const shown = await messages();
        expect(
          shown.filter((message) => JSON.stringify(message).includes("RESULT_ANSWERED")),
        ).toHaveLength(1);
        expect(commands).toBe(1);
        expect(
          shown.filter((message) => JSON.stringify(message).includes("Model refused this once")),
        ).toHaveLength(goal ? 0 : 1);
        if (goal) {
          expect(turns).toEqual(["result", "goal", "goal"]);
        }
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
