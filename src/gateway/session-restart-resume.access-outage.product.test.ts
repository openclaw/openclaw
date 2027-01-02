import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import * as sessionEventTarget from "../auto-reply/reply/session-event-target.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import * as inputHistory from "../config/sessions/session-pending-input-history.js";
import * as pendingStore from "../config/sessions/session-pending-input-store.js";
import * as restartRecovery from "../config/sessions/session-restart-recovery.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import * as admission from "./session-restart-resume-admission-queue.js";
import * as recovery from "./session-restart-resume.js";
import * as systemTurnAuthority from "./session-sharing-authorization-async.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

const NOTICE = "The Gateway restarted while you were working.";
const RUNNING = "INTERRUPTED_REQUEST";
const FOLLOW_UP = "SAVED_FOLLOW_UP";
const FRESH = "FRESH_MESSAGE";

it.for([
  "new message",
  "stop",
  "failed stop",
  "handoff",
  "accepted clear",
  "refused clear",
  "joined clear failure",
] as const)(
  "keeps an interrupted turn while access is unavailable after a restart (%s)",
  { timeout: 120_000 },
  async (scenario, { signal }) =>
    withOpenClawTestState(kernelGatewayTestStateOptions("restart-access-outage"), async () => {
      const target = { agentId: "main", sessionKey: "agent:main:dashboard:restart-access-outage" };
      const reached = createDeferred();
      let interrupted = false;
      const fixture = createChatFixture("restart-access-outage", {
        configure: (cfg) => ({
          ...cfg,
          agents: { defaults: { ...cfg.agents?.defaults, utilityModel: "" } },
          plugins: { slots: { memory: "none" } },
          tools: { profile: "minimal" },
        }),
        async respond(body) {
          if (!interrupted && body.includes(RUNNING)) {
            interrupted = true;
            reached.resolve();
            return undefined;
          }
          return "Done.";
        },
      });
      const send = (message: string) =>
        fixture.client.request("chat.send", {
          ...target,
          message,
          queueMode: "followup",
          idempotencyKey: `${scenario}-${message}`,
        });
      const savedMarker = async () =>
        (await readSessionEntryReadOnlyInWorker(target))?.resumeAfterRestart?.operatorSource;
      let available = false;
      const attempted = createDeferred();
      const refuseWhileUnavailable = () => {
        if (!available) {
          attempted.resolve();
          throw new GatewayOperatorAccessUnavailableError();
        }
      };
      const prepareAuthority = systemTurnAuthority.prepareSessionSystemTurnAuthority;
      const prepareTarget = sessionEventTarget.prepareSessionEventTargetForHost;
      await runQaGatewayFixture(
        async () => {
          await fixture.start();
          await send(RUNNING);
          await withinTest(reached.promise, signal);
          await send(FOLLOW_UP);
          const before = fixture.requests.length;
          using authority = vi.spyOn(systemTurnAuthority, "prepareSessionSystemTurnAuthority");
          using handoff = vi.spyOn(sessionEventTarget, "prepareSessionEventTargetForHost");
          const retryStarted = createDeferred();
          const joined = scenario === "joined clear failure";
          if (joined) {
            authority.mockImplementation(async (params) => {
              if (authority.mock.calls.length > 1) {
                retryStarted.resolve();
                await vi.waitFor(
                  () =>
                    expect(() => params.assertCurrent?.()).toThrow(
                      "The interrupted turn was stopped.",
                    ),
                  { timeout: 15_000 },
                );
              }
              refuseWhileUnavailable();
              return await prepareAuthority(params);
            });
          } else if (scenario === "handoff") {
            handoff.mockImplementation(async (...args) => {
              refuseWhileUnavailable();
              return await prepareTarget(...args);
            });
          } else {
            authority.mockImplementation(async (...args) => {
              refuseWhileUnavailable();
              return await prepareAuthority(...args);
            });
          }
          await fixture.restart();
          await withinTest(attempted.promise, signal);

          const { sessionId } = (await readSessionEntryReadOnlyInWorker(target))!;
          const refused = scenario === "refused clear";
          const settling = refused || scenario === "accepted clear";
          if (joined || settling) {
            if (joined) {
              await withinTest(retryStarted.promise, signal);
            }
            const scope = { ...target, sessionId };
            const saved = (await inputHistory.listSessionPendingInputs(scope)).items.find(
              (input) =>
                input.state === "queued" && JSON.stringify(input.message).includes(FOLLOW_UP),
            );
            expect(saved).toBeDefined();
            if (settling) {
              const settlingMarker = createDeferred();
              using receipt = vi.spyOn(sessionEvents, "enqueueSessionEventForHost");
              const acknowledge = restartRecovery.acknowledgeRestartResumeMarker;
              using marker = vi
                .spyOn(restartRecovery, "acknowledgeRestartResumeMarker")
                .mockImplementationOnce(async (...args) => {
                  settlingMarker.resolve();
                  if (refused) {
                    const assertCurrent = authority.mock.lastCall?.[0].assertCurrent;
                    await vi.waitFor(
                      () =>
                        expect(() => assertCurrent?.()).toThrow(
                          "The interrupted turn was stopped.",
                        ),
                      { timeout: 15_000 },
                    );
                  } else {
                    await vi.waitFor(
                      () =>
                        expect(
                          receipt.mock.calls.some(
                            ([, options]) =>
                              options.sessionKey === target.sessionKey &&
                              options.abortSignal?.aborted,
                          ),
                        ).toBe(true),
                      { timeout: 15_000 },
                    );
                  }
                  return await acknowledge(...args);
                });
              if (refused) {
                authority.mockRejectedValueOnce(new Error("Restart admission refused"));
              }
              available = true;
              await withinTest(settlingMarker.promise, signal);
              expect(
                await fixture.client.request("sessions.abort", {
                  key: target.sessionKey,
                  agentId: target.agentId,
                  clearQueued: true,
                }),
              ).toMatchObject({ ok: true, status: "aborted" });
              expect(marker).toHaveBeenCalledOnce();
              expect(marker.mock.calls[0]?.[4]).toBe(refused);
              expect((await inputHistory.readSessionPendingInput(scope, saved!.id))?.state).toBe(
                "cancelled",
              );
              await send(FRESH);
              const sent = (text: string) =>
                fixture.requests
                  .slice(before)
                  .some((body) => !body.includes("conversationLabelSource") && body.includes(text));
              await vi.waitFor(() => expect(sent(FRESH)).toBe(true), { timeout: 30_000 });
              expect(sent(FOLLOW_UP)).toBe(false);
              expect(fixture.errors).toEqual([]);
              return;
            }
            using write = vi
              .spyOn(pendingStore, "preparePendingInputStore")
              .mockRejectedValue(new Error("Queue storage unavailable"));
            await expect(
              fixture.client.request("sessions.abort", {
                key: target.sessionKey,
                agentId: target.agentId,
                clearQueued: true,
              }),
            ).rejects.toMatchObject({ code: "UNAVAILABLE" });
            expect(write).toHaveBeenCalled();
            expect(await savedMarker()).toBeUndefined();
            expect((await inputHistory.readSessionPendingInput(scope, saved!.id))?.state).toBe(
              "queued",
            );
            expect(fixture.requests).toHaveLength(before);
            expect(fixture.errors).toEqual([]);
            return;
          }
          for (const attempt of [
            () => send(FRESH),
            () =>
              fixture.client.request("sessions.send", { key: target.sessionKey, message: FRESH }),
            () =>
              fixture.client.request("agent", {
                sessionId,
                message: FRESH,
                idempotencyKey: "agent-by-session-id",
              }),
          ]) {
            await expect(attempt()).rejects.toMatchObject({
              code: "UNAVAILABLE",
              retryable: true,
              details: { code: "CHAT_RECOVERY_PENDING" },
            });
          }
          expect(await savedMarker()).toBeDefined();
          expect(fixture.requests).toHaveLength(before);

          if (scenario === "stop") {
            expect(await fixture.client.request("chat.abort", target)).toMatchObject({
              aborted: true,
            });
            expect(await savedMarker()).toBeUndefined();
          }
          if (scenario === "failed stop") {
            using _ = vi
              .spyOn(restartRecovery, "acknowledgeRestartResumeMarker")
              .mockRejectedValue(new Error("disk full"));
            await expect(fixture.client.request("chat.abort", target)).rejects.toThrow();
            expect(await savedMarker()).toBeDefined();
          }
          if (scenario === "failed stop") {
            await vi.waitFor(async () => expect(await savedMarker()).toBeUndefined(), {
              timeout: 20_000,
            });
          }
          available = true;
          await send(FRESH);
          const resumed = () => fixture.requests.slice(before);
          await vi.waitFor(
            () => expect(resumed().some((body) => body.includes(FRESH))).toBe(true),
            { timeout: 30_000 },
          );
          const firstWith = (text: string) => resumed().findIndex((body) => body.includes(text));
          expect(firstWith(FOLLOW_UP)).toBeGreaterThanOrEqual(0);
          expect(firstWith(FOLLOW_UP)).toBeLessThan(firstWith(FRESH));
          if (scenario === "stop" || scenario === "failed stop") {
            expect(firstWith(NOTICE)).toBe(-1);
          } else {
            expect(firstWith(NOTICE)).toBeLessThan(firstWith(FOLLOW_UP));
            expect(resumed().at(-1)?.split(NOTICE)).toHaveLength(2);
          }
          expect(await savedMarker()).toBeUndefined();
          expect(fixture.errors).toEqual([]);
        },
        () => fixture.close(),
      );
    }),
);

it.for(["clear", "preserve", "clear-after-preserve", "clear-during-replay"])(
  "stops interrupted chat work across restart admission without stopping other sessions (%s)",
  { timeout: 240_000 },
  async (scenario, { signal }) =>
    withOpenClawTestState(kernelGatewayTestStateOptions("restart-stop-admission"), async () => {
      const clearQueued = scenario === "clear";
      const stopped = {
        agentId: "main",
        sessionKey: `agent:main:dashboard:stop-pending-${scenario}`,
      };
      const unaffected = {
        agentId: "main",
        sessionKey: `agent:main:dashboard:keep-pending-${scenario}`,
      };
      const markers = ["STOP_PENDING", "KEEP_PENDING"] as const;
      const reached = markers.map(() => createDeferred());
      const admitted = createDeferred();
      const release = createDeferred();
      const completed = createDeferred();
      const restartRequests: string[] = [];
      let restarting = false;
      const fixture = createChatFixture("restart-stop-admission", {
        configure: (cfg) => ({
          ...cfg,
          agents: { defaults: { ...cfg.agents?.defaults, maxConcurrent: 4, utilityModel: "" } },
          plugins: { slots: { memory: "none" } },
          tools: { profile: "minimal" },
        }),
        async respond(body) {
          if (body.includes("conversationLabelSource")) {
            return "Restart stop test";
          }
          if (restarting) {
            restartRequests.push(body);
            return "Done.";
          }
          const index = markers.findIndex((marker) => body.includes(marker));
          if (index >= 0) {
            reached[index]?.resolve();
            return undefined;
          }
          return "Done.";
        },
      });
      await runQaGatewayFixture(
        async () => {
          await fixture.start();
          for (const [index, target] of [stopped, unaffected].entries()) {
            await fixture.client.request("chat.send", {
              ...target,
              message: markers[index],
              idempotencyKey: `${scenario}-${markers[index]}`,
            });
          }
          await withinTest(Promise.all(reached.map((gate) => gate.promise)), signal);
          await fixture.client.request("chat.send", {
            ...stopped,
            message: FOLLOW_UP,
            queueMode: "followup",
            idempotencyKey: `${scenario}-${FOLLOW_UP}`,
          });
          const scope = {
            ...stopped,
            sessionId: (await readSessionEntryReadOnlyInWorker(stopped))!.sessionId,
          };
          const saved = (await inputHistory.listSessionPendingInputs(scope)).items.find((input) =>
            JSON.stringify(input.message).includes(FOLLOW_UP),
          );
          expect(saved?.state).toBe("queued");
          const pendingState = async () =>
            (await inputHistory.readSessionPendingInput(scope, saved!.id))?.state;
          const duringReplay = scenario === "clear-during-replay";
          const entered = createDeferred();
          const pageHeld = createDeferred();
          const releasePage = createDeferred();
          let afterStop = false;
          const prepareAuthority = systemTurnAuthority.prepareSessionSystemTurnAuthority;
          const readPage = inputHistory.readSessionQueuedInputPage;
          using authority = vi.spyOn(systemTurnAuthority, "prepareSessionSystemTurnAuthority");
          using pages = vi.spyOn(inputHistory, "readSessionQueuedInputPage");
          if (duringReplay) {
            authority.mockImplementation(async (params) => {
              if (params.sessionKey === stopped.sessionKey) {
                entered.resolve();
                await vi.waitFor(
                  () =>
                    expect(() => params.assertCurrent?.()).toThrow(
                      "The interrupted turn was stopped.",
                    ),
                  { timeout: 15_000 },
                );
                afterStop = true;
                params.assertCurrent?.();
              }
              return await prepareAuthority(params);
            });
            pages.mockImplementation(async (target, options) => {
              const page = await readPage(target, options);
              if (
                afterStop &&
                target.sessionId === scope.sessionId &&
                page.rows.some((row) => row.input_id === saved!.id)
              ) {
                afterStop = false;
                pageHeld.resolve();
                await withinTest(releasePage.promise, signal);
              }
              return page;
            });
          }
          const createQueue = admission.createRestartAdmissionQueue;
          let requests = 0;
          using queue = vi
            .spyOn(admission, "createRestartAdmissionQueue")
            .mockImplementation((n) => {
              const actual = createQueue(n);
              const occupied = Array.from({ length: n }, () => actual.acquire(signal, () => false));
              void release.promise.then(async () => {
                for (const free of await Promise.all(occupied)) {
                  free();
                }
              });
              return {
                acquire(abortSignal, isHuman, kind) {
                  const permit = actual.acquire(abortSignal, isHuman, kind);
                  if (kind !== "custody" && ++requests === 2) {
                    admitted.resolve();
                  }
                  return permit;
                },
              };
            });
          const resume = recovery.resumeMarkedSessions;
          using _ = vi
            .spyOn(recovery, "resumeMarkedSessions")
            .mockImplementation(async (params) => {
              try {
                return await resume(params);
              } finally {
                completed.resolve();
              }
            });
          using handoff = vi.spyOn(sessionEvents, "enqueueSessionEventForHost");
          restarting = true;
          try {
            await fixture.restart();
            await withinTest(admitted.promise, signal);
            expect(queue).toHaveBeenCalled();
            if (duringReplay) {
              release.resolve();
              await withinTest(entered.promise, signal);
            }
            const result = await fixture.client.request("sessions.abort", {
              key: stopped.sessionKey,
              agentId: stopped.agentId,
              ...(clearQueued ? { clearQueued: true } : {}),
            });
            expect.soft(result).toMatchObject({ ok: true, status: "aborted" });
            expect
              .soft((await readSessionEntryReadOnlyInWorker(stopped))?.resumeAfterRestart)
              .toBeUndefined();
            if (duringReplay) {
              await withinTest(pageHeld.promise, signal);
            } else if (!clearQueued) {
              await vi.waitFor(() => expect(requests).toBe(3), { timeout: 5_000 });
              expect(restartRequests.some((body) => body.includes(FOLLOW_UP))).toBe(false);
            }
            expect.soft(await pendingState()).toBe(clearQueued ? "cancelled" : "queued");
            if (scenario === "clear-after-preserve" || duringReplay) {
              const abort = (clear: boolean) =>
                fixture.client.request("sessions.abort", {
                  key: stopped.sessionKey,
                  agentId: stopped.agentId,
                  clearQueued: clear,
                });
              expect(await abort(false)).toMatchObject({ status: "no-active-run" });
              expect
                .soft(await abort(true))
                .toMatchObject({ status: "aborted", abortedRunId: null });
              expect.soft(await pendingState()).toBe("cancelled");
              expect(await abort(true)).toMatchObject({ status: "no-active-run" });
            }
            releasePage.resolve();
            release.resolve();
            await withinTest(completed.promise, signal);
            await vi.waitFor(
              () => {
                expect(restartRequests.some((body) => body.includes(markers[1]))).toBe(true);
              },
              { timeout: 30_000 },
            );
            const replayed = () => restartRequests.some((body) => body.includes(FOLLOW_UP));
            if (scenario === "preserve") {
              await vi.waitFor(() => expect(replayed()).toBe(true), { timeout: 30_000 });
            }
            expect(replayed()).toBe(scenario === "preserve");
            const keys = handoff.mock.calls.map(([, options]) => options.sessionKey);
            expect(keys).toContain(unaffected.sessionKey);
            expect(keys).not.toContain(stopped.sessionKey);
            for (const body of restartRequests) {
              if (body.includes(markers[0])) {
                expect(body.includes(FOLLOW_UP)).toBe(true);
                expect(body.includes(NOTICE)).toBe(false);
              }
            }
            expect(
              (await readSessionEntryReadOnlyInWorker(stopped))?.resumeAfterRestart?.sourceRunId,
            ).not.toBe(`${scenario}-${markers[0]}`);
            expect(fixture.errors).toEqual([]);
          } finally {
            releasePage.resolve();
            release.resolve();
          }
        },
        () => fixture.close(),
      );
    }),
);

it.for(["ordinary", "custody"] as const)(
  "stops a yielded parent and retained child while %s restart admission is held",
  { timeout: 240_000 },
  (kindHeld, { signal }) =>
    withOpenClawTestState(kernelGatewayTestStateOptions("restart-stop-child"), async () => {
      const parent = {
        agentId: "main",
        sessionKey: `agent:main:dashboard:stop-parent-${kindHeld}`,
      };
      const parentPrompt = "STOP_YIELDED_PARENT";
      const childPrompt = "STOP_RETAINED_CHILD";
      const nested = kindHeld === "custody";
      const leafPrompt = "STOP_NESTED_LEAF";
      let childCalls = 0;
      const reached = createDeferred();
      const admitted = createDeferred();
      const release = createDeferred();
      const completed = createDeferred();
      let parentCalls = 0;
      let restarting = false;
      const fixture = createChatFixture("restart-stop-child", {
        configure: (cfg) => ({
          ...cfg,
          agents: {
            defaults: {
              ...cfg.agents?.defaults,
              subagents: { maxSpawnDepth: 2 },
              utilityModel: "",
            },
          },
          plugins: { slots: { memory: "none" } },
          tools: { profile: "coding", toolSearch: false },
        }),
        async respond(body, _sessionId, response) {
          if (body.includes("conversationLabelSource")) {
            return "Restart stop test";
          }
          if (restarting) {
            return "Unexpected restart work.";
          }
          if (body.includes(parentPrompt)) {
            if (++parentCalls === 1) {
              writeToolCall(response, "sessions_spawn", {
                task: childPrompt,
                runtime: "subagent",
                context: "isolated",
                cleanup: "keep",
                completionTarget: "parent",
              });
            } else {
              writeToolCall(response, "sessions_yield", {});
            }
            return undefined;
          }
          if (nested && body.includes(childPrompt)) {
            if (++childCalls === 1) {
              writeToolCall(response, "sessions_spawn", {
                task: leafPrompt,
                runtime: "subagent",
                context: "isolated",
                cleanup: "keep",
                completionTarget: "parent",
              });
            } else {
              writeToolCall(response, "sessions_yield", {});
            }
            return undefined;
          }
          if (body.includes(nested ? leafPrompt : childPrompt)) {
            reached.resolve();
            return undefined;
          }
          return "Done.";
        },
      });
      await runQaGatewayFixture(
        async () => {
          await fixture.start();
          await fixture.client.request("chat.send", {
            ...parent,
            message: parentPrompt,
            idempotencyKey: `${kindHeld}-${parentPrompt}`,
          });
          await withinTest(reached.promise, signal);
          await vi.waitFor(
            async () => {
              const current = await readSessionEntryReadOnlyInWorker(parent);
              expect(current?.lifecycleRunId).toBeDefined();
              expect(current?.status).toBeUndefined();
              expect(Number.isFinite(current?.endedAt)).toBe(true);
            },
            { timeout: 30_000 },
          );
          const childRecord = [...subagentRuns.values()].find((run) =>
            run.task.includes(childPrompt),
          );
          expect(childRecord).toBeDefined();
          const child = { agentId: "main", sessionKey: childRecord!.childSessionKey };
          if (nested) {
            await vi.waitFor(
              () =>
                expect(subagentRuns.get(childRecord!.runId)?.pauseReason).toBe("sessions_yield"),
              { timeout: 30_000 },
            );
          }
          const active = nested
            ? [...subagentRuns.values()].find((run) => run.task.includes(leafPrompt))!
            : childRecord!;
          const interrupted = { agentId: "main", sessionKey: active.childSessionKey };
          const createQueue = admission.createRestartAdmissionQueue;
          using queue = vi
            .spyOn(admission, "createRestartAdmissionQueue")
            .mockImplementation((n) => {
              const actual = createQueue(n);
              const permits = nested
                ? Array.from({ length: n }, () => actual.acquire(signal, () => false))
                : [];
              void release.promise.then(async () => {
                for (const free of await Promise.all(permits)) {
                  free();
                }
              });
              return {
                async acquire(abortSignal, isHuman, kind) {
                  if (nested) {
                    const permit = actual.acquire(abortSignal, isHuman, kind);
                    if (kind === "custody") {
                      admitted.resolve();
                    }
                    return permit;
                  }
                  if (kind !== "custody") {
                    admitted.resolve();
                    await racePromiseWithAbortSignal(release.promise, abortSignal);
                  }
                  return actual.acquire(abortSignal, isHuman, kind);
                },
              };
            });
          const resume = recovery.resumeMarkedSessions;
          using _ = vi
            .spyOn(recovery, "resumeMarkedSessions")
            .mockImplementation(async (params) => {
              try {
                return await resume(params);
              } finally {
                completed.resolve();
              }
            });
          const before = fixture.requests.length;
          restarting = true;
          try {
            await fixture.restart();
            await withinTest(admitted.promise, signal);
            expect(queue).toHaveBeenCalled();
            const markerRunId = (await readSessionEntryReadOnlyInWorker(interrupted))
              ?.resumeAfterRestart?.sourceRunId;
            expect(markerRunId).toBe(active.runId);
            using enqueued = vi.spyOn(sessionEvents, "enqueueSessionEventForHost");
            expect(
              await fixture.client.request("sessions.abort", {
                key: parent.sessionKey,
                agentId: parent.agentId,
                clearQueued: true,
              }),
            ).toMatchObject({ ok: true, status: "aborted" });
            expect
              .soft(
                (await readSessionEntryReadOnlyInWorker(interrupted))?.resumeAfterRestart
                  ?.sourceRunId,
              )
              .toBeUndefined();
            release.resolve();
            await withinTest(completed.promise, signal);
            expect(
              enqueued.mock.calls.some(
                ([, options]) =>
                  options.sessionKey === parent.sessionKey ||
                  options.sessionKey === child.sessionKey ||
                  options.sessionKey === interrupted.sessionKey,
              ),
            ).toBe(false);
            const after = fixture.requests.slice(before);
            expect(
              after.some(
                (body) =>
                  body.includes(parentPrompt) ||
                  body.includes(childPrompt) ||
                  body.includes(leafPrompt),
              ),
            ).toBe(false);
            expect(
              (await readSessionEntryReadOnlyInWorker(parent))?.resumeAfterRestart,
            ).toBeUndefined();
            expect(fixture.errors).toEqual([]);
          } finally {
            release.resolve();
          }
        },
        () => fixture.close(),
      );
    }),
);
