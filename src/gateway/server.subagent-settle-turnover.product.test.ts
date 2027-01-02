import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { existsSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, expect, it } from "vitest";
import { createFixtureLifetime } from "../../test/helpers/fixture-lifetime.js";
import { readRequestText } from "../../test/helpers/gateway-integration-fixtures.js";
import { startOpenAiResponsesModelServer } from "../../test/helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { subscribeSubagentRunChanges } from "../agents/subagents/registry/subagent-registry-publication.js";
import {
  getSubagentRunByRunId,
  resetSubagentRegistryForTests,
} from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import {
  onTrustedInternalDiagnosticEvent,
  waitForDiagnosticEventsDrained,
} from "../infra/diagnostic-events.js";
import type { DiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import { captureSessionControllerSettlement } from "../sessions/session-controller.lifecycle.js";
import {
  findSessionControllerEntry,
  getAttachedBackend,
  getSessionControllerOperation,
} from "../sessions/session-controller.state.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import {
  createSubagentModelConfig,
  findSubagentSpawnReceipt,
  type SpawnReceipt,
} from "./server.subagent-stop-settlement.product.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";

const ROOT = "ROOT-TASK: delegate the check to a runner.";
const ROOT_FOLLOWUP = "ROOT-FOLLOWUP: send the runner a follow-up.";
const RUNNER = "RUNNER-TASK: delegate the leaf check, wait for it, then report.";
const RUNNER_FOLLOWUP = "RUNNER-FOLLOWUP-WHILE-YIELDED";
const LEAF = "LEAF-TASK: answer with the leaf marker.";
const LEAF_ANSWERS = Array.from({ length: 4 }, (_, index) => `LEAF-ANSWER-${index}-5e8`);

type Revocation = "none" | "requester reset" | "explicit stop" | "model error";

type Item = { type?: unknown; role?: unknown; name?: unknown; call_id?: unknown; output?: unknown };

function strings(value: unknown): string[] {
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.flatMap(strings);
  }
  return value && typeof value === "object" ? Object.values(value).flatMap(strings) : [];
}

function items(body: unknown): Item[] {
  const input = (body as { input?: unknown }).input;
  return Array.isArray(input) ? (input as Item[]) : [];
}

function calls(body: unknown, name: string): number {
  return items(body).filter((item) => item?.type === "function_call" && item.name === name).length;
}

function toolOutput(body: unknown, name: string): string | undefined {
  const all = items(body);
  const call = all.findLast((item) => item?.type === "function_call" && item.name === name);
  const output = all.find(
    (item) => item?.type === "function_call_output" && item.call_id === call?.call_id,
  )?.output;
  return output === undefined ? undefined : strings(output).join("");
}

function newInputText(all: Item[], previousInput?: Item[]): string[] {
  const last = all.findLastIndex(
    (item) => item?.type === "function_call_output" || item?.role === "assistant",
  );
  const retained =
    previousInput &&
    previousInput.length < all.length &&
    previousInput.every((item, i) => isDeepStrictEqual(item, all[i]))
      ? previousInput.length
      : 0;
  const start = Math.max(last + 1, retained);
  return all.slice(start).map((item) => strings(item).join("\n"));
}

function deliveredLeafAnswers(input: string[], leaves: SpawnReceipt[]): string[] {
  const text = input.join("\n");
  const pendingRows = input.flatMap((message) => {
    const snapshot = message
      .split("\n")
      .find((line) => line.startsWith('"') && line.includes("## Child Results Awaiting Delivery"));
    const data: unknown = snapshot ? JSON.parse(snapshot) : message;
    const section =
      typeof data === "string" ? data.split("## Child Results Awaiting Delivery\n")[1] : undefined;
    return section?.split("\n\n", 1)[0]?.split("\n") ?? [];
  });
  return LEAF_ANSWERS.flatMap((answer, index) => {
    const copies = text.split(answer).length - 1;
    if (
      copies === 1 &&
      pendingRows.some(
        (row) =>
          row.startsWith(`- run_json="${leaves[index]?.runId}";`) &&
          row.includes(` result_json="${answer}";`),
      )
    ) {
      return [];
    }
    return Array<string>(copies).fill(answer);
  });
}

async function startModel(markerPath: string, ending: Revocation) {
  const runnerSpawned = createDeferred<SpawnReceipt>();
  const leafSpawned = createDeferred<SpawnReceipt[]>();
  const leaves: SpawnReceipt[] = [];
  const followupStarted = createDeferred();
  const secondFollowupReceipt = createDeferred<unknown>();
  const allowFollowupReply = createDeferred();
  const releaseLeaf = createDeferred();
  const firstSettleQueued = createDeferred();
  const allowEffect = createDeferred();
  const settleAccepted = createDeferred<string | undefined>();
  const control: {
    firstWake?: { sessionKey: string; runId: string; message: string; answers: string[] };
  } = {};
  const receivedAnswers: Array<{ answer: string; runId: string | undefined }> = [];
  let turnoverWakes = 0;
  let acceptedWakeInput: Item[] | undefined;
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const raw = await readRequestText(request);
    const body = JSON.parse(raw) as unknown;
    const reply = (text: string) =>
      writeOpenAiResponsesText(response, {
        text,
        messageId: `msg_${randomUUID()}`,
        responseId: `resp_${randomUUID()}`,
      });
    const input = items(body);
    if (raw.includes(ROOT)) {
      if (newInputText(input).some((text) => text.includes(ROOT_FOLLOWUP))) {
        writeToolCall(response, "sessions_send", {
          sessionKey: (await runnerSpawned.promise).childSessionKey,
          message: RUNNER_FOLLOWUP,
          mode: "followup",
          timeoutSeconds: 0,
        });
        return;
      }
      if (calls(body, "sessions_spawn") === 0) {
        writeToolCall(response, "sessions_spawn", { task: RUNNER, context: "isolated" });
        return;
      }
      if (calls(body, "sessions_send") === 2) {
        secondFollowupReceipt.resolve(JSON.parse(toolOutput(body, "sessions_send") ?? "null"));
      }
      const receipt = findSubagentSpawnReceipt(toolOutput(body, "sessions_spawn"));
      if (receipt) {
        runnerSpawned.resolve(receipt);
      }
      reply("NO_REPLY");
      return;
    }
    if (raw.includes(RUNNER)) {
      const added = newInputText(input, acceptedWakeInput);
      const answers = deliveredLeafAnswers(added, leaves);
      const firstWake = control.firstWake;
      const operation = firstWake && getSessionControllerOperation(firstWake.sessionKey);
      const runId = operation && getAttachedBackend(operation)?.runId;
      receivedAnswers.push(...answers.map((answer) => ({ answer, runId })));
      if (
        firstWake &&
        added.some((text) => text.includes(firstWake.message)) &&
        firstWake.answers.every((answer) => answers.includes(answer))
      ) {
        settleAccepted.resolve(runId);
        if (runId !== firstWake.runId) {
          reply("RUNNER-DONE");
          return;
        }
        turnoverWakes += 1;
        acceptedWakeInput = input;
        await allowEffect.promise;
        if (ending === "model error") {
          response.writeHead(400, { "Content-Type": "application/json" });
          response.end(
            JSON.stringify({
              error: { message: "Synthetic requester failure", type: "invalid_request_error" },
            }),
          );
          return;
        }
        writeToolCall(response, "write", { path: markerPath, content: "settle effect\n" });
        return;
      }
      if (answers.length > 0) {
        reply("RUNNER-DONE");
        return;
      }
      if (added.some((text) => text.includes(RUNNER_FOLLOWUP))) {
        followupStarted.resolve();
        await allowFollowupReply.promise;
        reply("Follow-up noted.");
        return;
      }
      const leaf = findSubagentSpawnReceipt(toolOutput(body, "sessions_spawn"));
      if (leaf && !leaves.some((entry) => entry.runId === leaf.runId)) {
        leaves.push(leaf);
      }
      if (leaves.length < LEAF_ANSWERS.length) {
        writeToolCall(response, "sessions_spawn", {
          task: `${LEAF} ${leaves.length}`,
          context: "isolated",
        });
        return;
      }
      if (calls(body, "sessions_yield") === 0) {
        leafSpawned.resolve(leaves);
        writeToolCall(response, "sessions_yield", {});
        return;
      }
      reply("RUNNER-DONE");
      return;
    }
    if (raw.includes(LEAF)) {
      await releaseLeaf.promise;
      const index = LEAF_ANSWERS.findIndex((_, i) => raw.includes(`${LEAF} ${i}`));
      if (ending === "none" && index === LEAF_ANSWERS.length - 1) {
        await firstSettleQueued.promise;
      }
      reply(LEAF_ANSWERS[index]!);
      return;
    }
    reply("NO_REPLY");
  }
  const server = await startOpenAiResponsesModelServer({
    modelId: "settle-turnover",
    bindError: "Expected settle turnover model server address",
    onRequest: async (request, response) => {
      try {
        await handle(request, response);
      } catch (error) {
        response.destroy(error instanceof Error ? error : undefined);
      }
    },
  });
  return {
    url: `${server.baseUrl}/v1`,
    control,
    turnoverWakes: () => turnoverWakes,
    receivedAnswers,
    runnerSpawned: runnerSpawned.promise,
    leafSpawned: leafSpawned.promise,
    followupStarted: followupStarted.promise,
    secondFollowupReceipt: secondFollowupReceipt.promise,
    allowFollowupReply: allowFollowupReply.resolve,
    releaseLeaf: releaseLeaf.resolve,
    firstSettleQueued: firstSettleQueued.resolve,
    settleAccepted: settleAccepted.promise,
    allowEffect: allowEffect.resolve,
    close: server.close,
  };
}

async function untilPublished<T>(signal: AbortSignal, find: () => T | undefined): Promise<T> {
  const found = createDeferred<T>();
  const check = () => {
    const value = signal.aborted ? undefined : find();
    if (value !== undefined) {
      found.resolve(value);
    }
  };
  const stop = subscribeSubagentRunChanges("persistence", check);
  using _ = addAbortListener(signal, stop);
  try {
    check();
    return await withinTest(found.promise, signal);
  } finally {
    stop();
  }
}

const fixture = createFixtureLifetime();
afterEach(async () => {
  await fixture.cleanup();
  await resetSubagentRegistryForTests({ persist: false });
});

it.for<Revocation>(["none", "requester reset", "explicit stop", "model error"])(
  "a runner's settle wake survives a queued follow-up turnover; revocation after acceptance: %s",
  { timeout: 120_000 },
  (revocation, { signal }) =>
    fixture.run(async () => {
      const within = <T>(work: Promise<T>) => withinTest(work, signal);
      const state = await createOpenClawTestState({ label: "subagent-settle-turnover" });
      const markerPath = path.join(state.workspaceDir, "settle-effect.txt");
      const model = await startModel(markerPath, revocation);
      const base = createSubagentModelConfig(state.workspaceDir, {
        baseUrl: model.url,
        modelId: "settle-turnover",
        name: "Settle turnover",
        runtime: true,
      });
      const gateway = await startGatewayWithClient({
        cfg: {
          ...base,
          agents: {
            ...base.agents,
            defaults: {
              ...base.agents?.defaults,
              subagents: { ...base.agents?.defaults?.subagents, maxSpawnDepth: 2 },
            },
          },
          gateway: { controlUi: { enabled: false } },
        },
        configPath: state.configPath,
        token: "settle-turnover-token",
      });
      const send = (message: string) =>
        gateway.client.request<{ runId: string }>("chat.send", {
          sessionKey: "main",
          message,
          idempotencyKey: `settle-turnover-${randomUUID()}`,
          deliver: false,
        });
      const wait = (runId: string) =>
        gateway.client.request<{ status: string }>("agent.wait", { runId, timeoutMs: 30_000 });
      const completed = new Map<string, DiagnosticTraceContext>();
      const harnesses = new Map<string, DiagnosticTraceContext>();
      const unsubscribe = onTrustedInternalDiagnosticEvent(
        (event) => {
          if (event.type === "run.completed" && event.runId && event.trace) {
            completed.set(event.runId, event.trace);
          } else if (event.type === "harness.run.started" && event.runId && event.trace) {
            harnesses.set(event.runId, event.trace);
          }
        },
        { include: ["run.completed", "harness.run.started"] },
      );
      try {
        await within(gateway.server.startupSettled);
        await wait((await send(ROOT)).runId);
        const runner = await within(model.runnerSpawned);
        const leaves = await within(model.leafSpawned);
        await untilPublished(signal, () => {
          const row = getSubagentRunByRunId(runner.runId);
          return row?.pauseReason === "sessions_yield" ? row : undefined;
        });
        const followup = await send(ROOT_FOLLOWUP);
        await within(model.followupStarted);
        const target = expectDefined(
          findSessionControllerEntry(runner.childSessionKey)?.target,
          "busy runner session",
        );
        model.releaseLeaf();
        const settleRun = await untilPublished(signal, () =>
          [...subagentRuns.values()].find(
            (run) =>
              run.childSessionKey === runner.childSessionKey &&
              run.runId.startsWith("announce:requester-settle:"),
          ),
        );
        model.firstSettleQueued();
        await send(ROOT_FOLLOWUP);
        expect(await within(model.secondFollowupReceipt)).toMatchObject({
          status: "accepted",
          targetDisposition: "queued",
        });
        model.control.firstWake = await untilPublished(signal, () => {
          const batch = leaves.flatMap((leaf, index) => {
            const row = getSubagentRunByRunId(leaf.runId);
            const delivery = row?.delivery?.requesterDelivery;
            const prepared = row?.requesterSettleWake?.privateInput;
            return delivery?.state === "waiting" &&
              delivery.runId === settleRun.runId &&
              delivery.blockingRunId &&
              prepared?.runId === settleRun.runId
              ? [{ prepared, answer: LEAF_ANSWERS[index]! }]
              : [];
          });
          const first = batch[0];
          return first
            ? {
                runId: first.prepared.runId,
                message: first.prepared.message,
                sessionKey: runner.childSessionKey,
                answers: batch.map((item) => item.answer),
              }
            : undefined;
        });
        model.allowFollowupReply();
        await wait(followup.runId);

        expect(await within(model.settleAccepted), "provider run for the first queued wake").toBe(
          settleRun.runId,
        );
        for (const leaf of leaves) {
          await untilPublished(signal, () => getSubagentRunByRunId(leaf.runId)?.execution.outcome);
        }
        if (revocation === "requester reset") {
          await gateway.client.request("sessions.reset", {
            key: runner.childSessionKey,
            reason: "reset",
          });
        } else if (revocation === "explicit stop") {
          await gateway.client.request("sessions.abort", {
            key: runner.childSessionKey,
            userInitiated: true,
          });
        }
        model.allowEffect();
        expect(["ok", "error"]).toContain((await wait(settleRun.runId)).status);
        const requiresDelivery = revocation === "none" || revocation === "model error";
        const expectedAnswers: typeof model.receivedAnswers = [];
        for (const [index, leaf] of leaves.entries()) {
          const row = await untilPublished(signal, () => {
            const current = getSubagentRunByRunId(leaf.runId);
            return current && (!current.requesterSettleWake || !requiresDelivery)
              ? current
              : undefined;
          });
          expect(row.execution.outcome).toMatchObject({ status: "ok" });
          if (requiresDelivery) {
            const delivery = row.delivery?.requesterDelivery;
            expect(row.delivery).toMatchObject({
              status: "delivered",
              requesterDelivery: {
                state: "consumed",
                runId: expect.stringMatching(/^announce:requester-settle:/),
              },
            });
            if (revocation === "none" && index === leaves.length - 1) {
              expect(delivery?.runId).not.toBe(settleRun.runId);
            }
            expectedAnswers.push({ answer: LEAF_ANSWERS[index]!, runId: delivery?.runId });
          }
        }
        await within(captureSessionControllerSettlement({ target }) ?? Promise.resolve());
        if (requiresDelivery) {
          expect(
            model.receivedAnswers.toSorted((a, b) => a.answer.localeCompare(b.answer)),
            "complete provider deliveries after runner settlement",
          ).toEqual(expectedAnswers);
        } else {
          const answers = model.receivedAnswers.map(({ answer }) => answer);
          expect(answers, "duplicate child delivery after revocation").toEqual([
            ...new Set(answers),
          ]);
        }
        if (revocation === "none") {
          await waitForDiagnosticEventsDrained();
          const harness = expectDefined(harnesses.get(settleRun.runId), "queued wake harness");
          const run = expectDefined(completed.get(settleRun.runId), "queued wake run");
          const queuedChildren = leaves.filter(
            (_, index) => expectedAnswers[index]?.runId === settleRun.runId,
          );
          expect(queuedChildren.map((child) => completed.get(child.runId))).toContainEqual(
            expect.objectContaining({
              traceId: harness.traceId,
              spanId: expectDefined(harness.parentSpanId, "wake harness parent"),
            }),
          );
          expect(run).toMatchObject({
            traceId: harness.traceId,
            parentSpanId: expectDefined(harness.spanId, "wake harness span"),
          });
        }
        const history = await gateway.client.request<{ messages: Array<{ customType?: string }> }>(
          "chat.history",
          { sessionKey: runner.childSessionKey },
        );
        expect({
          turnoverWakes: model.turnoverWakes(),
          effectWritten: existsSync(markerPath),
          failedReplies: history.messages.filter(
            (message) => message.customType === "run-failed-before-reply",
          ).length,
        }).toEqual({
          turnoverWakes: 1,
          effectWritten: revocation === "none",
          failedReplies: revocation === "model error" ? 1 : 0,
        });
      } finally {
        unsubscribe();
        model.allowEffect();
        model.allowFollowupReply();
        model.releaseLeaf();
        model.firstSettleQueued();
        await disconnectGatewayClient(gateway.client);
        await gateway.server.close({ reason: "settle turnover proof complete" });
        await model.close();
        await state.cleanup();
      }
    }),
);
