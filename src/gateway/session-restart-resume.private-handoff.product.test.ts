import { isDeepStrictEqual } from "node:util";
import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import {
  buildAnnounceIdFromChildRun,
  buildAnnounceIdempotencyKey,
} from "../agents/announce-idempotency.js";
import { RUNTIME_EVENT_USER_PROMPT } from "../agents/internal-runtime-context.js";
import * as wakeFlow from "../agents/subagents/announce/subagent-announce.requester-settle-wake.js";
import { PENDING_RESULTS_HEADING } from "../agents/subagents/registry/subagent-active-context.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { isRequesterSettleMemberReady } from "../agents/subagents/registry/subagent-run-liveness.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { readSessionSubmittedInput } from "../config/sessions/session-pending-input-source.js";
import { admitSessionShellCall } from "../config/sessions/session-shell-call.js";
import { resolvePhysicalSessionStorePath } from "../config/sessions/session-store-path.js";
import { findTranscriptEvent } from "../config/sessions/session-transcript-match.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { captureSessionControllerSettlement } from "../sessions/session-controller.lifecycle.js";
import { sessionControllerMailboxes } from "../sessions/session-controller.mailbox.js";
import {
  findSessionControllerEntry,
  getAttachedBackend,
  getSessionControllerOperation,
} from "../sessions/session-controller.state.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import * as queuedInputs from "./queued-chat-inputs.js";
import { findSubagentSpawnReceipt } from "./server.subagent-stop-settlement.product.test-support.js";
import * as admission from "./session-restart-resume-admission-queue.js";
import * as failure from "./session-restart-resume-failure.js";
import * as recovery from "./session-restart-resume.js";
import * as shellRecovery from "./session-restart-shell.js";
import * as systemTurnAuthority from "./session-sharing-authorization-async.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

const NOTICE = "The Gateway restarted while you were working.";

type WakeInput = {
  type?: string;
  role?: string;
  name?: string;
  call_id?: string;
  output?: unknown;
};
function wakeStrings(value: unknown): string[] {
  if (typeof value === "string") {
    return [value];
  }
  return value && typeof value === "object" ? Object.values(value).flatMap(wakeStrings) : [];
}
function providerInputs(body: string): WakeInput[] {
  const data = JSON.parse(body) as { input: WakeInput[] };
  expect(Array.isArray(data.input)).toBe(true);
  return data.input;
}

function freshWakeText(
  body: string,
  previous: string | undefined,
  childRunId: string,
  answer: string,
) {
  const input = providerInputs(body);
  const before = previous ? providerInputs(previous) : [];
  const last = input.findLastIndex(
    (item) => item.type === "function_call_output" || item.role === "assistant",
  );
  const retained =
    before.length < input.length && before.every((item, i) => isDeepStrictEqual(item, input[i]))
      ? before.length
      : 0;
  return input
    .slice(Math.max(last + 1, retained))
    .flatMap(wakeStrings)
    .map((text) =>
      text
        .split("\n")
        .map((line) => {
          if (!line.startsWith(`"${PENDING_RESULTS_HEADING}\\n`)) {
            return line;
          }
          const decoded: unknown = JSON.parse(line);
          if (typeof decoded !== "string") {
            return line;
          }
          return decoded
            .split("\n")
            .filter(
              (row) =>
                !(
                  row.startsWith('- run_json="' + childRunId + '";') &&
                  row.includes(' result_json="' + answer + '";')
                ),
            )
            .join("\n");
        })
        .join("\n"),
    )
    .join("\n");
}
function privateToolOutput(body: string, name: string) {
  const input = providerInputs(body);
  const call = input.findLast((item) => item.type === "function_call" && item.name === name);
  if (!call?.call_id) {
    return undefined;
  }
  const output = input.find(
    (item) => item.type === "function_call_output" && item.call_id === call.call_id,
  )?.output;
  return output === undefined ? undefined : wakeStrings(output).join("");
}
it.for([
  "direct-requester",
  "direct-sibling",
  "direct-targeted",
  "batch-requester",
  "batch-sibling",
  "batch-targeted",
  "batch-failing-targeted",
  "batch-shell-targeted",
])(
  "respects the queued private helper result owner after Stop on %s during restart",
  { timeout: 240_000 },
  async (mode, { signal }) =>
    withOpenClawTestState(
      kernelGatewayTestStateOptions("restart-stop-private-" + mode),
      async () => {
        const shell = mode === "batch-shell-targeted";
        const duringFailure = shell || mode === "batch-failing-targeted";
        const sibling = mode.endsWith("sibling");
        const exact = mode.endsWith("targeted");
        const batch = mode.startsWith("batch");
        const extraTask = "FINISH_FOLLOWUP_TASK_" + mode;
        const firstAnswer = "PRIVATE_FIRST_196_" + mode;
        const seedTask = "PREPARE_PRIVATE_WORK_" + mode;
        let childKey: string | undefined;
        let firstId: string | undefined;
        let secondId: string | undefined;
        let sent = 0;

        const peerText = "STOP_OTHER_CHAT_921";
        const peerActive = createDeferred();
        const prompt = "REQUEST_PRIVATE_CHILD_" + mode;
        const task = "FINISH_PRIVATE_WORK_" + mode;
        const answer = "PRIVATE_RESULT_731_" + mode;
        const interrupted = "INTERRUPT_FOLLOWUP_" + mode;
        const childStarted = createDeferred();

        const releaseChild = createDeferred();
        const active = createDeferred();
        const admitted = createDeferred();
        const release = createDeferred();
        const releaseReplay = createDeferred();
        const complete = createDeferred();
        const receipts: Array<{ body: string; runId?: string }> = [];
        let requesterKey: string | undefined;
        let spawned = false;
        let restarting = false;
        const releaseWake = createDeferred();
        const onWake = wakeFlow.maybeWakeRequesterAfterAllChildrenSettled;
        using wakeGate = vi.spyOn(wakeFlow, "maybeWakeRequesterAfterAllChildrenSettled");
        wakeGate.mockImplementation(async (params) => {
          if (
            batch &&
            requesterKey &&
            params.requesterSessionKey === requesterKey &&
            (params.settledEntry.runId === firstId || params.settledEntry.runId === secondId)
          ) {
            await withinTest(
              releaseWake.promise,
              AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
            );
          }
          return onWake(params);
        });
        async function waitForRun(runId: string): Promise<void> {
          await expect(
            fixture.client.request(
              "agent.wait",
              { runId, timeoutMs: 30_000 },
              { timeoutMs: 35_000, signal },
            ),
          ).resolves.toMatchObject({ status: "ok" });
        }
        const fixture = createChatFixture("restart-stop-private-" + mode, {
          configure: (cfg) => ({
            ...cfg,
            agents: { defaults: { ...cfg.agents?.defaults, utilityModel: "" } },
            tools: { profile: "coding", toolSearch: false },
            plugins: { slots: { memory: "none" } },
          }),
          async respond(body, _sessionId, response) {
            if (body.includes("conversationLabelSource")) {
              return "Private result";
            }
            if (restarting) {
              const operation = requesterKey && getSessionControllerOperation(requesterKey);
              receipts.push({
                body,
                runId: operation ? getAttachedBackend(operation)?.runId : undefined,
              });
              return "Received the result.";
            }
            if (body.includes(peerText)) {
              peerActive.resolve();
              return undefined;
            }
            if (body.includes(interrupted)) {
              active.resolve();
              return undefined;
            }
            if (body.includes(prompt)) {
              if (!spawned) {
                spawned = true;
                writeToolCall(response, "sessions_spawn", {
                  task: batch ? seedTask : task,
                  runtime: "subagent",
                  context: "isolated",
                  cleanup: "keep",
                  ...(batch ? { expectsCompletionMessage: false } : { completionTarget: "parent" }),
                });
                return undefined;
              }
              if (!childKey) {
                const receipt = findSubagentSpawnReceipt(privateToolOutput(body, "sessions_spawn"));
                if (!receipt) {
                  throw new Error("Missing spawn receipt");
                }
                childKey = receipt.childSessionKey;
                if (!batch) {
                  firstId = receipt.runId;
                  return "Child accepted.";
                }
                await waitForRun(receipt.runId);
              } else if (batch) {
                const claim = JSON.parse(privateToolOutput(body, "sessions_send") ?? "null") as {
                  status?: string;
                  runId?: string;
                } | null;
                if (claim?.status !== "accepted" || !claim.runId) {
                  throw new Error("Child followup not accepted");
                }
                if (sent === 1) {
                  firstId = claim.runId;
                  await waitForRun(firstId);
                } else {
                  const accepted = claim.runId;
                  secondId = accepted;
                  const originalRequester =
                    firstId && subagentRuns.get(firstId)?.requesterTurnRunId;
                  expect(originalRequester).toEqual(expect.any(String));
                  expect(subagentRuns.get(secondId)?.requesterTurnRunId).toBe(originalRequester);
                  releaseChild.resolve();
                  await vi.waitFor(
                    () => expect(subagentRuns.get(accepted)?.execution.status).toBe("terminal"),
                    { timeout: 20_000 },
                  );
                  return "Child accepted.";
                }
              }
              if (!batch || sent >= 2) {
                throw new Error("Unexpected requester turn");
              }
              sent++;
              writeToolCall(response, "sessions_send", {
                sessionKey: childKey,
                message: sent === 1 ? task : extraTask,
                mode: "followup",
                timeoutSeconds: 0,
              });
              return undefined;
            }
            if (batch && body.includes(extraTask)) {
              await withinTest(releaseChild.promise, signal);
              return answer;
            }
            if (body.includes(task)) {
              childStarted.resolve();
              if (batch) {
                return firstAnswer;
              }
              await withinTest(releaseChild.promise, signal);
              return answer;
            }
            if (batch && body.includes(seedTask)) {
              return "Ready.";
            }
            return "Done.";
          },
        });
        await runQaGatewayFixture(
          async () => {
            await fixture.start();
            const { key, sessionId } = await fixture.client.request<{
              key: string;
              sessionId: string;
            }>("sessions.create", { agentId: "main", label: "Private result" });
            expect(key).toMatch(/^agent:main:/);
            expect(key).not.toBe("agent:main:main");
            expect(sessionId).toEqual(expect.any(String));
            requesterKey = key;
            const saved = () =>
              readSessionEntryReadOnlyInWorker({ agentId: "main", sessionKey: key });
            const send = (message: string) =>
              fixture.client.request<{ runId: string }>("chat.send", {
                sessionKey: key,
                message,
                idempotencyKey: message,
              });
            await Promise.all([
              withinTest(
                childStarted.promise,
                AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
              ),
              fixture.client.request(
                "agent",
                { sessionKey: key, message: prompt, idempotencyKey: prompt, deliver: false },
                { expectFinal: true, timeoutMs: 60_000, signal },
              ),
            ]);
            await vi.waitFor(
              async () => {
                const current = await saved();
                expect(current?.sessionId).toBe(sessionId);
                expect(Number.isFinite(current?.endedAt)).toBe(true);
                const history = await fixture.client.request<{
                  sessionId: string;
                  messages: unknown[];
                }>("chat.history", { sessionKey: key, limit: 24 });
                expect(history.sessionId).toBe(sessionId);
                expect(JSON.stringify(history.messages)).toContain("Child accepted.");
              },
              { timeout: 30_000 },
            );
            const followup = await send(interrupted);
            await withinTest(
              active.promise,
              AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
            );
            expect(childKey).toEqual(expect.any(String));
            if (!firstId) {
              throw new Error("Missing original run");
            }
            const ids = [firstId];
            if (batch) {
              if (!secondId || secondId === firstId) {
                throw new Error("Missing distinct child followup");
              }
              ids.push(secondId);
            }
            const children = () => ids.map((id) => subagentRuns.get(id));
            for (const [i, record] of children().entries()) {
              expect(record).toMatchObject({
                runId: ids[i],
                completionTarget: "parent",
                requesterSessionKey: key,
                childSessionKey: childKey,
              });
              expect(record?.task).toContain(i ? extraTask : task);
            }
            const run = subagentRuns.get(secondId ?? firstId);
            if (!run) {
              throw new Error("Missing private child run");
            }
            const helper = () => subagentRuns.get(run.runId);

            if (batch) {
              const members = children().map((item) => {
                if (!item) {
                  throw new Error("Missing completion member");
                }
                return item;
              });
              for (const member of members) {
                expect(member.requesterSettleWake?.batchRunIds?.toSorted()).toEqual(ids.toSorted());
                expect(isRequesterSettleMemberReady(member)).toBe(true);
              }
              expect(
                subagentRuns
                  .selectCompletionAuthorityBatch(members, run)
                  .map((t) => t.runId)
                  .toSorted(),
              ).toEqual(ids.toSorted());
            }
            releaseWake.resolve();
            releaseChild.resolve();
            await vi.waitFor(
              () => {
                const privateInput = helper()?.requesterSettleWake?.privateInput;
                for (const record of children()) {
                  expect(record?.delivery?.requesterDelivery).toMatchObject({
                    state: "waiting",
                    blockingRunId: followup.runId,
                  });
                  if (batch) {
                    const wake = record?.requesterSettleWake;
                    expect(wake?.batchRunIds?.toSorted()).toEqual(ids.toSorted());
                    expect(wake?.rearmGeneration).toEqual(expect.any(Number));
                    expect(wake?.yieldedFinalDeliverable).toBeUndefined();
                    expect(wake?.privateInput).toEqual(privateInput);
                    expect(privateInput).toBeDefined();
                    expect(privateInput).not.toHaveProperty("privateOnly");
                    expect(privateInput?.message).toContain(answer);
                    expect(privateInput?.message).toContain(firstAnswer);
                  } else {
                    expect(record?.requesterSettleWake).toBeUndefined();
                  }
                }
              },
              { timeout: 30_000 },
            );
            const original = batch
              ? helper()?.requesterSettleWake?.privateInput
              : {
                  runId: buildAnnounceIdempotencyKey(
                    buildAnnounceIdFromChildRun({
                      childSessionKey: run.childSessionKey,
                      childRunId: run.runId,
                    }),
                  ),
                  message: RUNTIME_EVENT_USER_PROMPT,
                };
            if (!original) {
              throw new Error("Missing frozen requester input");
            }
            const retained = () => {
              for (const [index, child] of children().entries()) {
                expect(child).toMatchObject({
                  runId: ids[index],
                  requesterSessionKey: key,
                  childSessionKey: childKey,
                  completionTarget: "parent",
                });
                expect(child?.delivery?.requesterDelivery).toMatchObject({
                  state: "waiting",
                  blockingRunId: followup.runId,
                });
                expect(child?.requesterSettleWake?.privateInput).toEqual(
                  batch ? original : undefined,
                );
              }
            };
            const scope = { agentId: "main", sessionKey: key, sessionId };
            const inputKey = original.runId + ":user";
            const submitted = () =>
              readSessionSubmittedInput(scope, inputKey, { includeSource: true });
            const privateMessage = {
              provenance: {
                kind: "inter_session",
                sourceTool: batch ? "subagent_settle" : "subagent_announce",
                sourceSessionKey: run.childSessionKey,
              },
              __openclaw: {
                subagentCompletions: expect.arrayContaining(
                  ids.map((runId) =>
                    expect.objectContaining({ runId, sessionKey: run.childSessionKey }),
                  ),
                ),
              },
            };
            if (mode === "batch-requester" || duringFailure) {
              await vi.waitFor(
                async () => {
                  expect(
                    [...sessionControllerMailboxes()].some((mailbox) =>
                      mailbox.entries.some(
                        (entry) =>
                          entry.protocolRunId === original.runId &&
                          entry.phase === "waiting" &&
                          entry.task !== undefined,
                      ),
                    ),
                  ).toBe(true);
                  expect(await submitted()).toMatchObject({
                    source: "pending",
                    state: "queued",
                    message: { ...privateMessage, display: false },
                  });
                },
                { timeout: 30_000 },
              );
            } else {
              expect((await submitted())?.source).not.toBe("transcript");
            }
            if (shell) {
              const row = await saved();
              expect(row?.activeWriterRunId).toBe(followup.runId);
              const target = {
                ...scope,
                storePath: resolvePhysicalSessionStorePath(scope),
                expectedWriterRunId: row?.activeWriterRunId,
                expectedLifecycleRevision: row?.lifecycleRevision,
              };
              await admitSessionShellCall({
                target,
                fallbackFence: target,
                runId: followup.runId,
                callId: "interrupted-call",
                captureNotice: async () => undefined,
              });
            }
            let stop = { key, sessionId, runId: followup.runId };
            if (sibling) {
              const other = await fixture.client.request<{ key: string; sessionId: string }>(
                "sessions.create",
                { agentId: "main", label: "Other requester" },
              );
              expect(other.key).not.toBe(key);
              expect(other.key).not.toBe("agent:main:main");
              expect(other.sessionId).not.toBe(sessionId);
              const running = await fixture.client.request<{ runId: string }>("chat.send", {
                sessionKey: other.key,
                message: peerText,
                idempotencyKey: peerText,
              });
              await withinTest(
                peerActive.promise,
                AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
              );
              stop = { ...other, runId: running.runId };
            }
            const stoppedRow = () =>
              readSessionEntryReadOnlyInWorker({ agentId: "main", sessionKey: stop.key });
            const create = admission.createRestartAdmissionQueue;
            using queue = vi
              .spyOn(admission, "createRestartAdmissionQueue")
              .mockImplementation((n) => {
                const actual = create(n);
                return {
                  async acquire(abortSignal, human, kind) {
                    if (kind !== "custody") {
                      admitted.resolve();
                      await racePromiseWithAbortSignal(release.promise, abortSignal);
                    }
                    return actual.acquire(abortSignal, human, kind);
                  },
                };
              });
            const resume = recovery.resumeMarkedSessions;
            using observe = vi
              .spyOn(recovery, "resumeMarkedSessions")
              .mockImplementation(async (params) => {
                try {
                  return await resume(params);
                } finally {
                  complete.resolve();
                }
              });
            using handoff = vi.spyOn(sessionEvents, "enqueueSessionEventForHost");
            restarting = true;
            await fixture.restart();
            await withinTest(
              admitted.promise,
              AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
            );
            expect(queue).toHaveBeenCalled();
            const beforeStop = await saved();
            expect(beforeStop).toMatchObject({
              sessionId,
              resumeAfterRestart: { sourceRunId: followup.runId },
            });
            retained();
            expect(await stoppedRow()).toMatchObject({
              sessionId: stop.sessionId,
              resumeAfterRestart: { sourceRunId: stop.runId },
            });
            const beforeAck = createDeferred();
            const replaying = createDeferred();
            const report = failure.recordRestartResumeFailure;
            const pause = shellRecovery.pauseInterruptedShellTurn;
            const replay = queuedInputs.continueSessionQueuedInputs;
            using authority = duringFailure
              ? vi.spyOn(systemTurnAuthority, "prepareSessionSystemTurnAuthority")
              : undefined;
            using reporting =
              duringFailure && !shell ? vi.spyOn(failure, "recordRestartResumeFailure") : undefined;
            using pausing = shell
              ? vi.spyOn(shellRecovery, "pauseInterruptedShellTurn")
              : undefined;
            using queued = duringFailure
              ? vi.spyOn(queuedInputs, "continueSessionQueuedInputs")
              : undefined;
            if (authority && queued) {
              authority.mockRejectedValueOnce(new Error("Restart admission refused"));
              const joinStop = async () => {
                const assertCurrent = authority.mock.lastCall?.[0].assertCurrent;
                beforeAck.resolve();
                await vi.waitFor(
                  () =>
                    expect(() => assertCurrent?.()).toThrow("The interrupted turn was stopped."),
                  { timeout: 15_000 },
                );
              };
              reporting?.mockImplementationOnce(async (params) => {
                await report(params);
                await joinStop();
              });
              pausing?.mockImplementationOnce(async (params) => {
                await joinStop();
                return pause(params);
              });
              queued.mockImplementation(async (...args) => {
                if (args[1].sessionKey === key && !args[2].endCause) {
                  replaying.resolve();
                  await withinTest(releaseReplay.promise, signal);
                }
                return replay(...args);
              });
              release.resolve();
              await withinTest(
                beforeAck.promise,
                AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
              );
              if (pausing) {
                const selected = pausing.mock.lastCall?.[0];
                expect(selected?.marker.sourceRunId).toBe(stop.runId);
                expect(selected?.marker.admittedSource).toBeUndefined();
                expect(selected?.entry.pendingShellCalls?.runId).toBe(stop.runId);
              } else {
                expect(reporting?.mock.lastCall?.[0].runId).toBe(stop.runId);
              }
            }
            expect(
              await fixture.client.request("sessions.abort", {
                key: stop.key,
                ...(exact ? { runId: stop.runId } : {}),
              }),
            ).toMatchObject({
              ok: true,
              status: "aborted",
            });
            const stoppedDelivery = (stage: "ack" | "settled") => {
              for (const [index, child] of children().entries()) {
                expect(child).toMatchObject({
                  runId: ids[index],
                  execution: { status: "terminal" },
                });
                expect(child?.requesterSettleWake).toBeUndefined();
                expect(child?.delivery?.requesterDelivery?.state).not.toBe("consumed");
                expect(child?.delivery?.status).not.toBe("delivered");
                if (stage === "settled") {
                  expect(child?.delivery?.status).toBe("not_required");
                  expect(child?.delivery?.requesterDelivery).toBeUndefined();
                  expect(child?.cleanupCompletedAt).toEqual(expect.any(Number));
                } else if (batch && child?.delivery?.status !== "not_required") {
                  expect(child?.suppressCompletionDelivery).toBe(true);
                } else {
                  expect(child?.delivery?.status).toBe("not_required");
                }
              }
            };
            if (queued) {
              await withinTest(
                replaying.promise,
                AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
              );
            }
            const afterStop = await saved();
            const afterAck = await stoppedRow();
            expect(afterAck?.resumeAfterRestart).toBeUndefined();
            if (shell) {
              expect(afterAck?.pendingShellCalls).toBeUndefined();
              const history = await fixture.client.request<{ messages: unknown[] }>(
                "chat.history",
                { sessionKey: key, limit: 24 },
              );
              expect(
                history.messages.filter((message) =>
                  JSON.stringify(message).includes(
                    "before it could verify the result of a shell command",
                  ),
                ),
              ).toHaveLength(1);
            }
            expect(afterAck?.namedRestartStopRunId).toBe(exact ? stop.runId : undefined);
            if (sibling || exact) {
              if (sibling) {
                expect(afterStop?.resumeAfterRestart?.sourceRunId).toBe(followup.runId);
              }
              retained();
            } else {
              stoppedDelivery("ack");
            }
            expect(receipts).toHaveLength(0);
            release.resolve();
            releaseReplay.resolve();
            await withinTest(
              complete.promise,
              AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
            );
            expect(observe).toHaveBeenCalled();
            if (sibling || exact) {
              await vi.waitFor(
                () => {
                  expect(helper()?.delivery).toMatchObject({
                    status: "delivered",
                    requesterDelivery: { state: "consumed", runId: original.runId },
                  });
                  expect(helper()?.requesterSettleWake).toBeUndefined();
                  expect(receipts.some((r) => r.runId === original.runId)).toBe(true);
                },
                { timeout: 30_000 },
              );
            }
            for (const session of new Set([key, stop.key])) {
              const target = findSessionControllerEntry(session)?.target;
              if (target) {
                await withinTest(
                  captureSessionControllerSettlement({ target }) ?? Promise.resolve(),
                  signal,
                );
              }
            }
            expect((await saved())?.sessionId).toBe(sessionId);
            expect(helper()?.requesterSessionKey).toBe(key);
            expect(helper()?.execution?.outcome?.status).toBe("ok");
            expect(helper()?.requesterSettleWake).toBeUndefined();
            expect(
              [...sessionControllerMailboxes()].flatMap((m) =>
                m.entries.filter(
                  (e) => e.phase !== "consumed" && e.sourceTurnId?.includes(run.runId),
                ),
              ),
            ).toEqual([]);
            expect(
              handoff.mock.calls.some(
                ([, o]) => o.sessionKey === stop.key && o.source === "restart",
              ),
            ).toBe(false);
            if (sibling || exact) {
              expect(receipts.some((r) => r.body.includes(peerText))).toBe(false);
              if (sibling) {
                expect(
                  receipts
                    .filter((r) => r.body.includes(NOTICE))
                    .some((r) => r.runId !== original.runId),
                ).toBe(true);
              } else {
                expect(receipts).toHaveLength(1);
              }
              const matching = receipts.filter((r) => r.runId === original.runId);
              expect(matching).toHaveLength(1);
              const [request] = matching;
              if (!request) {
                throw new Error("Missing private requester delivery");
              }
              const received = await submitted();
              expect(received).toMatchObject({ source: "transcript", message: privateMessage });
              expect(
                wakeStrings(received?.message.content)
                  .join("\n")
                  .split(batch ? answer : RUNTIME_EVENT_USER_PROMPT),
              ).toHaveLength(2);
              const prior = receipts.indexOf(request) - 1;
              const text = freshWakeText(
                request.body,
                prior >= 0 ? receipts[prior]?.body : undefined,
                run.runId,
                answer,
              );
              expect(text.split(answer)).toHaveLength(2);
              expect(text.split(original.message)).toHaveLength(2);
              if (batch) {
                expect(
                  wakeStrings(received?.message.content).join("\n").split(firstAnswer),
                ).toHaveLength(2);
              }
              for (const child of children()) {
                expect(child?.delivery?.requesterDelivery).toMatchObject({
                  state: "consumed",
                  runId: original.runId,
                });
              }
            } else {
              await vi.waitFor(() => stoppedDelivery("settled"), { timeout: 30_000 });
              expect(receipts).toHaveLength(0);
              expect(
                await findTranscriptEvent(scope, { kind: "idempotency", key: inputKey }),
              ).toBeUndefined();
              const input = await submitted();
              if (batch) {
                expect(input).toMatchObject({
                  source: "pending",
                  state: "cancelled",
                  endCause: "restart-unrecoverable",
                  message: { ...privateMessage, display: false },
                });
              } else {
                expect(input).toBeUndefined();
              }
            }
            expect(fixture.errors).toEqual([]);
          },
          async () => {
            releaseWake.resolve();
            releaseChild.resolve();
            release.resolve();
            releaseReplay.resolve();
            await fixture.close();
          },
        );
      },
    ),
);
