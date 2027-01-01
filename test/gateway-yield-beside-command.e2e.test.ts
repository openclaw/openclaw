import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { findSubagentSpawnReceipt } from "../src/gateway/server.subagent-stop-settlement.product.test-support.js";
import { buildMockOpenAiResponsesProvider } from "../src/gateway/test-openai-responses-model.js";
import { shellEscape } from "../src/shared/shell-quote.js";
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

it.skipIf(process.platform === "win32").for([
  ["exec", "sessions_yield"],
  ["sessions_yield", "exec"],
])(
  "a subagent reads a command result once when one step calls %s then %s",
  { timeout: 120_000 },
  async (order, { signal }) => {
    const failed = createDeferred<never>();
    void failed.promise.catch(() => {});
    const result = "COMMAND_RESULT_READY";
    const childTurns: number[] = [];
    let childRunId: string | undefined;
    let parentRead = false;
    let sequence = 0;
    const reservation = await reserveTestPortListener({
      offsets: [0],
      signal,
      createListener: () =>
        restartProviderServer(failed, async (_request, response, body) => {
          const input = Array.isArray(body.input) ? body.input : [];
          const text = JSON.stringify(input);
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
          const call = (calls: Array<{ name: string; args: object }>) =>
            writeRestartToolCalls(
              response,
              `resp_${ordinal}`,
              calls.map(({ name, args }, index) => {
                const direct = tools.includes(name);
                return {
                  type: "function_call",
                  id: `fc_${ordinal}_${index}`,
                  call_id: `call_${ordinal}_${index}`,
                  name: direct ? name : "dispatch_action",
                  arguments: JSON.stringify(direct ? args : { id: name, args }),
                };
              }),
            );
          const outputs = input.filter(
            (item) => isRecord(item) && item.type === "function_call_output",
          );
          const hasOutput = outputs.length > 0;
          if (!tools.length) {
            reply("Title");
          } else if (text.includes("ROOT_TASK")) {
            if (text.includes("CHILD_REPLY")) {
              reply("RESULT_READ");
              parentRead = true;
            } else if (hasOutput) {
              childRunId ??= findSubagentSpawnReceipt(outputs)?.runId;
              reply("ROOT_REPLY");
            } else {
              call([{ name: "sessions_spawn", args: { task: "CHILD_TASK", context: "isolated" } }]);
            }
          } else if (!hasOutput) {
            const args = {
              exec: {
                command: `while [ ! -e ${shellEscape(finishPath)} ]; do sleep 0.1; done; printf 'COMMAND_RESULT_%s' READY`,
                background: true,
              },
              sessions_yield: {},
            };
            call(
              order.map((name) => ({
                name,
                args: name === "exec" ? args.exec : args.sessions_yield,
              })),
            );
          } else {
            childTurns.push(text.split(result).length - 1);
            reply("CHILD_REPLY");
          }
        }),
    });
    const instance = await createOpenClawTestInstance({
      name: "yield-beside-command",
      signal,
      config: restartResumeConfig(
        buildMockOpenAiResponsesProvider(`http://127.0.0.1:${reservation.claim.port}/v1`),
      ),
      env: restartResumeEnv,
    });
    const finishPath = instance.state.path("finish-command");
    let client: Awaited<ReturnType<typeof connectRestartClient>> | undefined;
    await runQaGatewayFixture(
      async () => {
        await instance.startGateway();
        client = await connectRestartClient(instance, {}, signal);
        await client.request("chat.send", {
          sessionKey: "agent:main:main",
          message: "ROOT_TASK",
          idempotencyKey: randomUUID(),
          deliver: false,
        });
        await Promise.race([
          failed.promise,
          vi.waitFor(() => expect(childRunId).toBeDefined(), { timeout: 30_000, interval: 50 }),
        ]);
        expect(
          await client.request(
            "agent.wait",
            { runId: childRunId, timeoutMs: 30_000 },
            { timeoutMs: 35_000 },
          ),
        ).toMatchObject({ status: "ok", yielded: true });
        await writeFile(finishPath, "");
        await Promise.race([
          failed.promise,
          vi.waitFor(() => expect(parentRead).toBe(true), { timeout: 60_000, interval: 50 }),
        ]);
        await setTimeout(3_000, undefined, { signal });
        expect(childTurns).toEqual([1]);
      },
      async () => writeFile(finishPath, ""),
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
