import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import type { GatewayClient } from "../src/gateway/client.js";
import {
  findSubagentRecords,
  findSubagentSpawnReceipt,
} from "../src/gateway/server.subagent-stop-settlement.product.test-support.js";
import { buildMockOpenAiResponsesProvider } from "../src/gateway/test-openai-responses-model.js";
import { reserveTestPortListener } from "../src/test-utils/port-claims.js";
import { restartResumeConfig } from "./gateway-restart-resume.test-support.js";
import {
  connectRestartClient,
  restartEnv,
  restartProviderServer,
  restartToolNames,
  writeRestartJsonText,
  writeRestartToolCall,
} from "./gateway-restart.test-support.js";
import {
  writeOpenAiResponsesSse,
  writeOpenAiResponsesText,
} from "./helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { createDeferred } from "./helpers/promise.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";
import { createTempDirTracker } from "./helpers/temp-dir.js";

const TASK = "COLLECT_HELPER_RESULTS_TASK";
const ANSWER = "ANSWER_FROM_THREE_HELPERS_AND_ONE_GAP";
const HELPERS = 4;
const tempDirs = createTempDirTracker();
afterEach(() => tempDirs.cleanup());

function writeBlankToolCall(response: ServerResponse, name: string, ordinal: number) {
  const position = { item_id: `fc_runaway_${ordinal}`, output_index: 0 };
  writeOpenAiResponsesSse(response, [
    {
      type: "response.output_item.added",
      output_index: 0,
      item: {
        type: "function_call",
        id: position.item_id,
        call_id: `call_runaway_${ordinal}`,
        name,
        arguments: "",
        status: "in_progress",
      },
    },
    {
      type: "response.function_call_arguments.delta",
      ...position,
      delta: '{"task":"' + " ".repeat(512),
    },
    { type: "response.function_call_arguments.delta", ...position, delta: " ".repeat(512) },
  ]);
}

it.skipIf(process.platform === "win32").for([
  {
    stop: "blank",
    blanks: 1,
    name: "answers after one blank tool call",
    recovery: ["accepted", "degenerate_output"],
  },
  {
    stop: "blank",
    blanks: 2,
    name: "stops after a second consecutive blank tool call",
    recovery: ["rejected", "stopped_output_retry_used"],
  },
  { stop: "empty", blanks: 1, name: "answers after an empty reply", recovery: undefined },
] as const)(
  "after four collected helpers, the parent $name",
  { timeout: 180_000 },
  async ({ stop, blanks, recovery }, { signal, onTestFailed }) => {
    const timeline = path.join(tempDirs.make("openclaw-collector-timeline-"), "timeline.jsonl");
    const rootKey = `agent:main:dashboard:collector-${stop}-${blanks}`;
    const failed = createDeferred<never>();
    void failed.promise.catch(() => {});
    let sequence = 0;
    let blanksSent = 0;
    const parentInputs: unknown[][] = [];
    const helperRequests = new Map<string, number>();
    const reservation = await reserveTestPortListener({
      offsets: [0],
      signal,
      createListener: () =>
        restartProviderServer(
          failed,
          async (_request, response, body) => {
            const input = Array.isArray(body.input) ? body.input : [];
            const text = JSON.stringify(input);
            const tools = restartToolNames(body);
            const ordinal = ++sequence;
            const reply = (value: string) =>
              body.stream === false
                ? writeRestartJsonText(response, value, String(ordinal))
                : writeOpenAiResponsesText(response, {
                    text: value,
                    messageId: `msg_collector_${ordinal}`,
                    responseId: `resp_collector_${ordinal}`,
                  });
            const wireName = (name: string) => (tools.includes(name) ? name : "dispatch_action");
            const call = (name: string, args: object) => {
              expect(tools).toContain(wireName(name));
              writeRestartToolCall(
                response,
                "collector",
                wireName(name),
                wireName(name) === name ? args : { id: name, args },
                ordinal,
              );
            };
            const parentStep =
              text.includes(TASK) &&
              (tools.length > 0 ||
                input.some((item) => isRecord(item) && item.type === "function_call_output"));
            if (!tools.length && !parentStep) {
              reply("Synthetic collector blank output");
              return;
            }
            if (parentStep) {
              parentInputs.push(input);
              const ids = input.flatMap((item) => {
                const receipt =
                  isRecord(item) && item.type === "function_call_output"
                    ? findSubagentSpawnReceipt(item.output)
                    : undefined;
                return receipt ? [receipt.runId] : [];
              });
              const [collected] = findSubagentRecords(
                input,
                (record) =>
                  Array.isArray(record.pending) &&
                  record.pending.length === 0 &&
                  Array.isArray(record.completed) &&
                  record.completed.length === HELPERS,
              );
              if (collected && blanksSent < blanks) {
                blanksSent += 1;
                if (stop === "blank") {
                  writeBlankToolCall(response, wireName("sessions_spawn"), ordinal);
                } else {
                  reply("");
                }
              } else if (collected) {
                reply(ANSWER);
              } else if (ids.length < HELPERS) {
                call("sessions_spawn", {
                  task: `RESEARCH_HELPER_${ids.length}`,
                  context: "isolated",
                  collect: true,
                });
              } else {
                call("agents_wait", { ids, awaitResults: true });
              }
              return;
            }
            const helper = text.match(/RESEARCH_HELPER_[0-3]/)?.[0];
            assert(helper, "Unexpected provider input");
            helperRequests.set(helper, (helperRequests.get(helper) ?? 0) + 1);
            if (helper === "RESEARCH_HELPER_3") {
              writeBlankToolCall(response, tools[0]!, ordinal);
            } else {
              reply(`${helper}_RESULT`);
            }
          },
          { ignoreAborted: true },
        ),
    });
    const base = restartResumeConfig(
      buildMockOpenAiResponsesProvider(`http://127.0.0.1:${reservation.claim.port}/v1`),
    );
    const instance = await createOpenClawTestInstance({
      name: `collector-${stop}-${blanks}`,
      signal,
      config: {
        ...base,
        diagnostics: { flags: ["timeline"] },
        tools: { ...base.tools, swarm: true, allow: ["sessions_spawn", "agents_wait"] },
      },
      env: {
        ...restartEnv,
        OPENCLAW_NO_RESPAWN: "1",
        OPENCLAW_DIAGNOSTICS_TIMELINE_PATH: timeline,
      },
    });
    let client: GatewayClient | undefined;
    onTestFailed(() => {
      process.stderr.write(instance.logs());
    });
    await runQaGatewayFixture(
      async () => {
        await instance.startGateway();
        client = await connectRestartClient(instance, {}, signal);
        await client.request("sessions.create", { key: rootKey, agentId: "main" });
        const started = await client.request<{ runId: string }>("chat.send", {
          sessionKey: rootKey,
          message: TASK,
          idempotencyKey: randomUUID(),
          deliver: false,
        });
        const waited = await Promise.race([
          failed.promise,
          client.request<{ status: string; error?: string; terminalReply?: { text?: string } }>(
            "agent.wait",
            { runId: started.runId, timeoutMs: 90_000 },
            { timeoutMs: 95_000 },
          ),
        ]);

        if (recovery) {
          await vi.waitFor(() =>
            expect(
              readFileSync(timeline, "utf8")
                .trim()
                .split("\n")
                .map((line) => JSON.parse(line) as Record<string, unknown>)
                .filter(
                  (event) =>
                    event.name === "model.recovery.decision" && event.runId === started.runId,
                )
                .map((event) => {
                  const attributes = isRecord(event.attributes) ? event.attributes : {};
                  return [attributes.decision, attributes.reason];
                }),
            ).toContainEqual(recovery),
          );
        }
        const finalInput = parentInputs.at(-1) ?? [];
        const [collected] = findSubagentRecords(
          finalInput,
          (record) => Array.isArray(record.pending) && Array.isArray(record.completed),
        );
        expect(collected?.completed).toHaveLength(HELPERS);
        expect(collected?.completed).toEqual(
          expect.arrayContaining([expect.objectContaining({ status: "failed" })]),
        );
        expect(
          findSubagentRecords(collected?.completed, (record) => record.status === "done"),
        ).toHaveLength(HELPERS - 1);
        expect(
          finalInput.filter((item) => isRecord(item) && item.type === "function_call"),
        ).toHaveLength(HELPERS + 1);
        expect(JSON.stringify(finalInput)).not.toContain("call_runaway_");
        expect(JSON.stringify(finalInput).split(TASK)).toHaveLength(2);
        expect(Object.fromEntries(helperRequests)).toEqual(
          Object.fromEntries(
            Array.from({ length: HELPERS }, (_, index) => [`RESEARCH_HELPER_${index}`, 1]),
          ),
        );
        expect(blanksSent).toBe(blanks);

        if (blanks === 1) {
          expect(waited).toMatchObject({ status: "ok", terminalReply: { text: ANSWER } });
          expect(parentInputs).toHaveLength(HELPERS + 3);
          const history = await client.request<{ messages: unknown[] }>("chat.history", {
            sessionKey: rootKey,
          });
          expect(JSON.stringify(history.messages)).toContain(ANSWER);
        } else {
          expect(waited.status).toBe("error");
          expect(waited.error).toContain("The model returned only blank output");
          expect(parentInputs).toHaveLength(HELPERS + 3);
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
