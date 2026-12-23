import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import {
  createSubagentModelConfig,
  findSubagentRecords,
  findSubagentSpawnReceipt,
} from "../src/gateway/server.subagent-stop-settlement.product.test-support.js";
import {
  connectRestartClient,
  restartToolNames,
  writeRestartToolCall,
} from "./gateway-restart.test-support.js";
import { readRequestText } from "./helpers/gateway-integration-fixtures.js";
import { startOpenAiResponsesModelServer } from "./helpers/openai-responses-model-fixture.js";
import {
  isCompletionCheckRequest,
  writeOpenAiResponsesText,
} from "./helpers/openai-responses-sse.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { createDeferred } from "./helpers/promise.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

const lanes = ["peer", "human"] as const;
type Lane = (typeof lanes)[number];
const humanKey = "agent:main:steering-human";
const seed = (lane: Lane) => `STEERING_TARGET_${lane.toUpperCase()}`;
const consumed = (lane: Lane) => `CONSUMED_STEERING_${lane.toUpperCase()}`;
const pending = (lane: Lane) => `PENDING_STEERING_${lane.toUpperCase()}`;
const count = (text: string, marker: string) => text.split(marker).length - 1;
type History = {
  messages: Array<{ role?: string; content?: unknown }>;
  pendingInputs: { total: number };
  sessionInfo: { effectiveQueueMode: string };
};

it.skipIf(process.platform === "win32").for(["per-sender", "global"] as const)(
  "retains accepted parent steering and human input exactly once across Gateway restarts (%s)",
  { timeout: 600_000 },
  async (scope, { signal }) => {
    const parentKey = scope === "global" ? "agent:main:main" : "agent:main:steering-parent";
    let generation = 0;
    let childKey: string | undefined;
    const firstRequest = { peer: createDeferred(), human: createDeferred() };
    const releaseFirst = { peer: createDeferred(), human: createDeferred() };
    const consumedRequest = { peer: createDeferred(), human: createDeferred() };
    const releaseRestart = createDeferred();
    const failed = createDeferred<never>();
    void failed.promise.catch(() => {});
    const sendReceipts: Array<Record<string, unknown>> = [];
    const requests: Array<{
      lane: Lane;
      generation: number;
      consumed: number;
      pending: number;
      probe: boolean;
    }> = [];
    const wait = <T>(promise: Promise<T>) => Promise.race([promise, failed.promise]);
    const model = await startOpenAiResponsesModelServer({
      modelId: "steering-restart",
      bindError: "Expected isolated steering model",
      onRequest: async (request, response) => {
        try {
          const body = await readRequestText(request);
          const parsed: unknown = JSON.parse(body);
          assert(isRecord(parsed));
          const input: unknown[] = Array.isArray(parsed.input) ? parsed.input : [];
          const text = JSON.stringify(input);
          const tools = restartToolNames(parsed);
          const reply = (value: string) => {
            if (!response.destroyed) {
              writeOpenAiResponsesText(response, {
                text: value,
                messageId: `msg_${randomUUID()}`,
                responseId: `resp_${randomUUID()}`,
              });
            }
          };
          if (isCompletionCheckRequest(body) || tools.length === 0) {
            reply("Steering restart");
            return;
          }
          if (text.includes("STEERING_PARENT_TASK")) {
            const output = (ordinal: number) =>
              input.find(
                (item) =>
                  isRecord(item) &&
                  item.type === "function_call_output" &&
                  item.call_id === `call_steering_${ordinal}`,
              );
            const call = (name: string, args: object, ordinal: number) => {
              const wireName = tools.includes(name) ? name : "dispatch_action";
              expect(tools).toContain(wireName);
              writeRestartToolCall(
                response,
                "steering",
                wireName,
                wireName === name ? args : { id: name, args },
                ordinal,
              );
            };
            const spawnOutput = output(1);
            if (!spawnOutput) {
              call("sessions_spawn", { task: seed("peer") }, 1);
              return;
            }
            const spawn = findSubagentSpawnReceipt(spawnOutput);
            assert(spawn, "Expected an accepted native child");
            childKey = spawn.childSessionKey;
            await firstRequest.peer.promise;
            for (const [index, message] of [consumed("peer"), pending("peer")].entries()) {
              const receiptOutput = output(index + 2);
              if (!receiptOutput) {
                call(
                  "sessions_send",
                  { sessionKey: childKey, message, mode: "steer", timeoutSeconds: 0 },
                  index + 2,
                );
                return;
              }
              const [receipt] = findSubagentRecords(
                receiptOutput,
                (item) => typeof item.runId === "string" && typeof item.status === "string",
              );
              expect(receipt).toMatchObject({
                status: "accepted",
                targetDisposition: "steered",
              });
              sendReceipts[index] = receipt!;
              if (index === 0) {
                releaseFirst.peer.resolve();
                await consumedRequest.peer.promise;
              }
            }
            reply("Parent finished sending.");
            return;
          }
          const lane = lanes.find((candidate) => text.includes(seed(candidate)));
          assert(lane, "Unexpected steering fixture request");
          const observation = {
            lane,
            generation,
            consumed: count(text, consumed(lane)),
            pending: count(text, pending(lane)),
            probe: text.includes("STEERING_CONTEXT_PROBE"),
          };
          requests.push(observation);
          firstRequest[lane].resolve();
          if (observation.consumed > 0) {
            consumedRequest[lane].resolve();
          }
          if (generation === 0) {
            await (observation.consumed === 0
              ? releaseFirst[lane].promise
              : releaseRestart.promise);
          }
          reply("Recipient finished.");
        } catch (error) {
          failed.reject(error);
          throw error;
        }
      },
    });
    const config = createSubagentModelConfig("", {
      baseUrl: `${model.baseUrl}/v1`,
      modelId: "steering-restart",
      runtime: true,
    });
    delete config.agents!.defaults!.workspace;
    delete config.agents!.defaults!.subagents;
    if (scope === "global") {
      config.session = { ...config.session, scope };
    }
    const proxyUrl = process.env.HTTPS_PROXY ?? process.env.https_proxy;
    if (proxyUrl) {
      config.proxy = { ...config.proxy, proxyUrl };
    }
    const instance = await createOpenClawTestInstance({
      name: "steering-restart",
      signal,
      config: config as Record<string, unknown>,
      env: {
        OPENCLAW_TEST_MINIMAL_GATEWAY: "0",
        OPENAI_API_KEY: undefined,
        OPENAI_BASE_URL: undefined,
        OPENAI_API_BASE: undefined,
      },
      startTimeoutMs: 120_000,
      stopTimeoutMs: 60_000,
      gracefulShutdownTimeoutMs: 60_000,
    });
    const connect = () =>
      connectRestartClient(instance, { caps: ["chat-history-queue-observation"] }, signal, 60_000);
    let client: Awaited<ReturnType<typeof connect>> | undefined;
    const send = (sessionKey: string, message: string, idempotencyKey = randomUUID()) =>
      client!.request<{ runId: string }>("chat.send", {
        sessionKey,
        message,
        idempotencyKey,
        deliver: false,
      });
    const history = (sessionKey: string) =>
      client!.request<History>("chat.history", { sessionKey, limit: 100 });
    const settled = (sessionKey: string) =>
      wait(
        vi.waitFor(
          async () => {
            const { session } = await client!.request<{
              session: { status: string; hasActiveRun: boolean };
            }>("sessions.describe", { key: sessionKey });
            expect(session.status).toBe("done");
            expect(session.hasActiveRun).toBe(false);
          },
          { timeout: 60_000 },
        ),
      );
    const restart = async () => {
      await client!.stopAndWait({ timeoutMs: 5_000 });
      client = undefined;
      const child = instance.child;
      await instance.stopGateway();
      expect(child?.exitCode).toBe(0);
      expect(child?.signalCode).toBeNull();
      generation++;
      releaseRestart.resolve();
      await instance.startGateway();
      client = await connect();
    };
    const assertHumanHistory = async () => {
      const result = await history(humanKey);
      const users = JSON.stringify(result.messages.filter((message) => message.role === "user"));
      expect(count(users, consumed("human"))).toBe(1);
      expect(count(users, pending("human"))).toBe(1);
      expect(result.pendingInputs.total).toBe(0);
    };
    await runQaGatewayFixture(
      async () => {
        await instance.startGateway();
        client = await connect();
        await client.request("sessions.create", { key: parentKey, agentId: "main" });
        await send(parentKey, "STEERING_PARENT_TASK");
        await wait(vi.waitUntil(() => sendReceipts.length === 2, { timeout: 90_000 }));
        assert(childKey);

        await client.request("sessions.create", { key: humanKey, agentId: "main" });
        await send(humanKey, seed("human"));
        await wait(firstRequest.human.promise);
        await send(humanKey, consumed("human"));
        releaseFirst.human.resolve();
        await wait(consumedRequest.human.promise);
        const humanInputKey = randomUUID();
        const accepted = await send(humanKey, pending("human"), humanInputKey);
        expect((await send(humanKey, pending("human"), humanInputKey)).runId).toBe(accepted.runId);
        for (const [lane, sessionKey] of [
          ["peer", childKey],
          ["human", humanKey],
        ] as const) {
          expect((await history(sessionKey)).sessionInfo.effectiveQueueMode).toBe("steer");
          expect(
            requests
              .filter((entry) => entry.lane === lane)
              .map((entry) => ({ consumed: entry.consumed, pending: entry.pending })),
          ).toEqual([
            { consumed: 0, pending: 0 },
            { consumed: 1, pending: 0 },
          ]);
        }

        await restart();
        await wait(
          vi.waitUntil(
            () =>
              lanes.every((lane) =>
                requests.some(
                  (entry) => entry.lane === lane && entry.generation === 1 && entry.pending === 1,
                ),
              ),
            { timeout: 90_000 },
          ),
        );
        for (const sessionKey of [childKey, humanKey, parentKey]) {
          await settled(sessionKey);
        }
        for (const lane of lanes) {
          const recovered = requests.filter(
            (entry) => entry.lane === lane && entry.generation === 1,
          );
          expect(recovered.at(-1)?.pending).toBe(1);
          for (const request of recovered) {
            expect(request.consumed).toBe(1);
            expect(request.pending).toBeLessThanOrEqual(1);
          }
        }
        await assertHumanHistory();

        const recoveredCount = requests.length;
        await restart();
        for (const sessionKey of [childKey, humanKey, parentKey]) {
          await settled(sessionKey);
        }
        expect(requests).toHaveLength(recoveredCount);
        expect((await send(humanKey, pending("human"), humanInputKey)).runId).toBe(accepted.runId);
        await settled(humanKey);
        expect(requests).toHaveLength(recoveredCount);
        for (const [lane, sessionKey] of [
          ["peer", childKey],
          ["human", humanKey],
        ] as const) {
          await send(sessionKey, "STEERING_CONTEXT_PROBE");
          await wait(
            vi.waitUntil(
              () => requests.some((entry) => entry.lane === lane && entry.generation === 2),
              { timeout: 60_000 },
            ),
          );
          await settled(sessionKey);
          expect(requests.filter((entry) => entry.lane === lane && entry.generation === 2)).toEqual(
            [{ lane, generation: 2, consumed: 1, pending: 1, probe: true }],
          );
        }
        await assertHumanHistory();
      },
      () => {
        releaseFirst.peer.resolve();
        releaseFirst.human.resolve();
        releaseRestart.resolve();
      },
      () => client?.stopAndWait({ timeoutMs: 5_000 }),
      instance.cleanup,
      model.close,
    );
  },
);
