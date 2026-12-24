import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import * as sessionEventTarget from "../auto-reply/reply/session-event-target.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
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

it.for(["new message", "stop", "failed stop", "handoff"] as const)(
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
          if (scenario === "handoff") {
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

it(
  "stops interrupted chat work before restart admission without stopping other sessions",
  { timeout: 240_000 },
  async ({ signal }) =>
    withOpenClawTestState(kernelGatewayTestStateOptions("restart-stop-admission"), async () => {
      const stopped = { agentId: "main", sessionKey: "agent:main:dashboard:stop-pending" };
      const unaffected = { agentId: "main", sessionKey: "agent:main:dashboard:keep-pending" };
      const markers = ["STOP_PENDING", "KEEP_PENDING"] as const;
      const reached = markers.map(() => createDeferred());
      const admitted = createDeferred();
      const release = createDeferred();
      const completed = createDeferred();
      let restarting = false;
      const fixture = createChatFixture("restart-stop-admission", {
        configure: (cfg) => ({
          ...cfg,
          agents: { defaults: { ...cfg.agents?.defaults, maxConcurrent: 4, utilityModel: "" } },
          plugins: { slots: { memory: "none" } },
          tools: { profile: "minimal" },
        }),
        async respond(body) {
          const index = markers.findIndex((marker) => body.includes(marker));
          if (!restarting && index >= 0) {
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
              idempotencyKey: markers[index],
            });
          }
          await withinTest(Promise.all(reached.map((gate) => gate.promise)), signal);
          const createQueue = admission.createRestartAdmissionQueue;
          using queue = vi
            .spyOn(admission, "createRestartAdmissionQueue")
            .mockImplementation((n) => {
              const actual = createQueue(n);
              return {
                async acquire(abortSignal, isHuman, kind) {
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
            const result = await fixture.client.request("sessions.abort", {
              key: stopped.sessionKey,
              agentId: stopped.agentId,
              clearQueued: true,
            });
            expect.soft(result).toMatchObject({ ok: true, status: "aborted" });
            expect
              .soft((await readSessionEntryReadOnlyInWorker(stopped))?.resumeAfterRestart)
              .toBeUndefined();
            release.resolve();
            await withinTest(completed.promise, signal);
            await vi.waitFor(
              () => {
                expect(
                  fixture.requests.slice(before).some((body) => body.includes(markers[1])),
                ).toBe(true);
              },
              { timeout: 30_000 },
            );
            expect(fixture.requests.slice(before).some((body) => body.includes(markers[0]))).toBe(
              false,
            );
            expect(
              (await readSessionEntryReadOnlyInWorker(stopped))?.resumeAfterRestart,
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

it(
  "stops a yielded parent and retained child while ordinary restart admission is held",
  { timeout: 240_000 },
  ({ signal }) =>
    withOpenClawTestState(kernelGatewayTestStateOptions("restart-stop-child"), async () => {
      const parent = { agentId: "main", sessionKey: "agent:main:dashboard:stop-parent" };
      const parentPrompt = "STOP_YIELDED_PARENT";
      const childPrompt = "STOP_RETAINED_CHILD";
      const reached = createDeferred();
      const admitted = createDeferred();
      const release = createDeferred();
      const completed = createDeferred();
      let parentCalls = 0;
      let restarting = false;
      const fixture = createChatFixture("restart-stop-child", {
        configure: (cfg) => ({
          ...cfg,
          agents: { defaults: { ...cfg.agents?.defaults, utilityModel: "" } },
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
          if (body.includes(childPrompt)) {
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
            idempotencyKey: parentPrompt,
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
          const createQueue = admission.createRestartAdmissionQueue;
          using queue = vi
            .spyOn(admission, "createRestartAdmissionQueue")
            .mockImplementation((n) => {
              const actual = createQueue(n);
              return {
                async acquire(abortSignal, isHuman, kind) {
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
            const markerRunId = (await readSessionEntryReadOnlyInWorker(child))?.resumeAfterRestart
              ?.sourceRunId;
            expect(markerRunId).toBe(childRecord!.runId);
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
                (await readSessionEntryReadOnlyInWorker(child))?.resumeAfterRestart?.sourceRunId,
              )
              .toBeUndefined();
            release.resolve();
            await withinTest(completed.promise, signal);
            expect(
              enqueued.mock.calls.some(
                ([, options]) =>
                  options.sessionKey === parent.sessionKey ||
                  options.sessionKey === child.sessionKey,
              ),
            ).toBe(false);
            const after = fixture.requests.slice(before);
            expect(
              after.some((body) => body.includes(parentPrompt) || body.includes(childPrompt)),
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
