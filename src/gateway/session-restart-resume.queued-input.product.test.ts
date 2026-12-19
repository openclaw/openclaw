import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { expectDefined } from "@openclaw/normalization-core";
import { err } from "@openclaw/normalization-core/result";
import { WorkerTaskError } from "@openclaw/worker-runtime";
import { expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import * as sessionEventContext from "../auto-reply/reply/session-event-context.js";
import { getRuntimeConfig } from "../config/io.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import * as entryReads from "../config/sessions/session-entry-read-runtime.js";
import {
  listSessionPendingInputs,
  readSessionPendingInput,
} from "../config/sessions/session-pending-input-history.js";
import { findTranscriptEvent } from "../config/sessions/session-transcript-match.js";
import { resolveCronStoredDeliveryContext } from "../cron/delivery-context.js";
import { CronService } from "../cron/service.js";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import { SqliteWorkerError } from "../infra/sqlite-worker-error.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { deliveryContextFromSession } from "../utils/delivery-context.read.js";
import * as cronTurnTarget from "./cron-job-turn-target.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import * as operatorAdmission from "./operator-admission.js";
import * as operatorRecovery from "./operator-run-recovery.js";
import * as dashboardAuthority from "./server-methods/chat-send-dashboard-authority.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

it.for([false, true])(
  "recovers the accepted script wake and queued chat message after an outage (human first: %s)",
  { timeout: 165_000 },
  async (humanFirst, { signal }) =>
    withOpenClawTestState(kernelGatewayTestStateOptions("queued-input-restart"), async () => {
      const { readSessionEntryReadOnlyInWorker } = entryReads;
      const parent = "agent:main:dashboard:queued-restart";
      const target = { agentId: "main", sessionKey: `${parent}:thread:42` };
      const deliveryContext = { channel: "discord", to: "channel:123" };
      const restartNotice = "The Gateway restarted while you were working.";
      const answer = "Resumed after restart.";
      const wake = "The tomatoes need watering.";
      const wakeAnswer = "The garden check is complete.";
      const human = "OWNER_QUEUED";
      const caseSuffix = humanFirst ? "-human-first" : "";
      const queuedRunId = `owner-restart-queued${caseSuffix}`;
      const reached = createDeferred();
      const unavailable = createDeferred();
      const recovered = createDeferred();
      let restarted = false;
      let requesterAvailable = false;
      let unavailableAttempts = 0;
      let scriptJobId: string | undefined;
      let transientReads = 0;
      let captureAvailable = false;
      let captureRefusals = 0;
      let generationRefused = false;
      // oxlint-disable-next-line typescript/unbound-method -- The spy passes its receiver via call.
      const readJob = CronService.prototype.readJob;
      using jobReads = vi.spyOn(CronService.prototype, "readJob").mockImplementation(function (
        this: CronService,
        id,
      ) {
        if (restarted && id === scriptJobId && transientReads === 0) {
          transientReads++;
          return Promise.reject(
            Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }),
          );
        }
        return readJob.call(this, id);
      });
      const replayCapture = new AsyncLocalStorage<boolean>();
      const captureTarget = cronTurnTarget.captureCronJobTurnTarget;
      using targetCaptures = vi.spyOn(cronTurnTarget, "captureCronJobTurnTarget");
      targetCaptures.mockImplementation((params) =>
        !humanFirst && restarted && params.job.id === scriptJobId && params.purpose === "followup"
          ? replayCapture.run(true, () => captureTarget(params))
          : captureTarget(params),
      );
      const readEntry = entryReads.withSessionEntryReadOnlyInWorker;
      using captureReads = vi.spyOn(entryReads, "withSessionEntryReadOnlyInWorker");
      captureReads.mockImplementation((scope, assertCurrent, consume, ...args) => {
        if (
          !captureAvailable &&
          replayCapture.getStore() &&
          scope.sessionKey === target.sessionKey
        ) {
          assertCurrent();
          const code = captureRefusals++ === 0 ? "timeout" : "overloaded";
          return consume(err(new WorkerTaskError("target capture read unavailable", code)), {
            kind: "unresolved",
            assertCurrent,
          });
        }
        return readEntry(scope, assertCurrent, consume, ...args);
      });
      const readEntries = entryReads.withSessionEntriesFromStoresInWorker;
      using generationReads = vi.spyOn(entryReads, "withSessionEntriesFromStoresInWorker");
      generationReads.mockImplementation((inputs, consume, options) => {
        if (
          !humanFirst &&
          transientReads > 0 &&
          !generationRefused &&
          inputs.some(
            (input) =>
              input.projection === "sharing" &&
              input.includeAuthorization &&
              input.sessionKeys?.includes(target.sessionKey),
          )
        ) {
          generationRefused = true;
          return Promise.reject(
            new SqliteWorkerError("generation read not entered", "unavailable"),
          );
        }
        return readEntries(inputs, consume, options);
      });
      using stageWake = vi.spyOn(sessionEventContext, "stageSessionEventInput");
      const assertRequesterAvailable = () => {
        if (restarted && !requesterAvailable) {
          if (++unavailableAttempts === 11) {
            unavailable.resolve();
          }
          throw new GatewayOperatorAccessUnavailableError();
        }
      };
      const admitRequester = operatorAdmission.admitScheduledRequesterGrant;
      const restoreRequester = operatorRecovery.restoreScheduledAutomationOperator;
      const admitQueuedRequester = dashboardAuthority.createChatSendDashboardAuthority;
      using queuedRequester = vi
        .spyOn(dashboardAuthority, "createChatSendDashboardAuthority")
        .mockImplementation(async (...args) => {
          if (humanFirst) {
            assertRequesterAvailable();
          }
          return admitQueuedRequester(...args);
        });
      using legacy = vi
        .spyOn(operatorAdmission, "admitScheduledRequesterGrant")
        .mockImplementation(async (...args) => {
          assertRequesterAvailable();
          return admitRequester(...args);
        });
      using stamped = vi
        .spyOn(operatorRecovery, "restoreScheduledAutomationOperator")
        .mockImplementation(async (...args) => {
          assertRequesterAvailable();
          return restoreRequester(...args);
        });
      const fixture = createChatFixture("queued-input-restart", {
        caps: [GATEWAY_CLIENT_CAPS.APPROVALS],
        configure: (cfg) => ({
          ...cfg,
          agents: { defaults: { ...cfg.agents?.defaults, utilityModel: "" } },
          cron: { ...cfg.cron, enabled: true },
          plugins: { slots: { memory: "none" } },
          tools: { profile: "minimal" },
        }),
        async respond(body, _sessionId, response) {
          if (restarted) {
            const wakeTurn = body.lastIndexOf(wake) > body.lastIndexOf(human);
            if (body.includes(human) && wakeTurn === humanFirst) {
              response.once("finish", () => recovered.resolve());
            }
            return wakeTurn ? wakeAnswer : answer;
          }
          reached.resolve();
          return undefined;
        },
      });
      await runQaGatewayFixture(
        async () => {
          await fixture.start();
          await replaceSessionEntry(
            { agentId: target.agentId, sessionKey: parent },
            {
              sessionId: "queued-restart-parent",
              updatedAt: Date.now(),
              delivery: {
                kind: "external",
                context: deliveryContext,
                origin: { provider: deliveryContext.channel },
                route: { channel: deliveryContext.channel, target: { to: deliveryContext.to } },
              },
            },
          );
          expect(
            await fixture.client.request("chat.send", {
              ...target,
              message: "OWNER_RUNNING",
              idempotencyKey: `owner-restart-running${caseSuffix}`,
            }),
          ).toMatchObject({ status: "started" });
          await withinTest(reached.promise, signal);
          expect(
            deliveryContextFromSession(await readSessionEntryReadOnlyInWorker(target)),
          ).toBeUndefined();
          await expect(
            resolveCronStoredDeliveryContext({ cfg: getRuntimeConfig(), ...target }),
          ).resolves.toMatchObject({ ...deliveryContext, threadId: "42" });
          const queueHuman = () =>
            fixture.client.request("chat.send", {
              ...target,
              message: human,
              queueMode: "followup",
              idempotencyKey: queuedRunId,
            });
          if (humanFirst) {
            await queueHuman();
          }
          const job = await fixture.client.request<{ id: string }>("cron.add", {
            name: "Garden check",
            agentId: target.agentId,
            sessionKey: target.sessionKey,
            owner: target,
            enabled: false,
            schedule: { kind: "every", everyMs: 3_600_000 },
            sessionTarget: "isolated",
            wakeMode: "now",
            payload: {
              kind: "script",
              toolsAllow: [],
              script: `return { wake: "now", notify: ${JSON.stringify(wake)} };`,
            },
            delivery: { mode: "none" },
          });
          scriptJobId = job.id;
          expect(
            await fixture.client.request("cron.run", {
              id: job.id,
              mode: "force",
              waitTimeoutMs: 30_000,
            }),
          ).toMatchObject({ run: { status: "ok" } });
          const entry = expectDefined(await readSessionEntryReadOnlyInWorker(target), "thread");
          const { items } = await listSessionPendingInputs({
            ...target,
            sessionId: entry.sessionId,
          });
          const queuedWake = expectDefined(
            items.find((input) => JSON.stringify(input.message).includes(wake)),
            "accepted script wake",
          );
          expect(queuedWake.state).toBe("queued");
          const inputKey = expectDefined(queuedWake.message.idempotencyKey, "accepted input key");
          expect(inputKey).not.toBe(queuedWake.runId);
          if (!humanFirst) {
            await queueHuman();
          }
          const recorded = (await readSessionEntryReadOnlyInWorker(target))?.clientCapabilities;
          expect(recorded).toContain(GATEWAY_CLIENT_CAPS.APPROVALS);
          const before = fixture.requests.length;
          restarted = true;
          await fixture.restart();
          if (!humanFirst) {
            await vi.waitFor(
              async () => {
                expect(
                  await readSessionPendingInput(
                    { ...target, sessionId: entry.sessionId },
                    queuedWake.id,
                  ),
                  "target capture failure retains the original queued row",
                ).toMatchObject({ id: queuedWake.id, runId: queuedWake.runId, state: "queued" });
                expect(captureRefusals).toBeGreaterThanOrEqual(2);
              },
              { timeout: 10_000, interval: 250 },
            );
            captureAvailable = true;
          }
          await expect(
            withinTest(unavailable.promise, AbortSignal.any([signal, AbortSignal.timeout(85_000)])),
            "startup retains ownership past ten unavailable admissions",
          ).resolves.toBeUndefined();
          expect(
            fixture.requests
              .slice(before)
              .some((body) => body.includes(wake) || body.includes(human)),
          ).toBe(false);
          expect(
            legacy.mock.calls.length +
              stamped.mock.calls.length +
              queuedRequester.mock.calls.length,
          ).toBeGreaterThanOrEqual(11);
          expect(transientReads).toBe(1);
          expect(jobReads).toHaveBeenCalledWith(job.id);
          expect(generationRefused).toBe(!humanFirst);
          if (!humanFirst) {
            expect(
              await readSessionPendingInput(
                { ...target, sessionId: entry.sessionId },
                queuedWake.id,
              ),
            ).toMatchObject({ id: queuedWake.id, runId: queuedWake.runId, state: "queued" });
          }
          requesterAvailable = true;
          await expect(
            withinTest(recovered.promise, AbortSignal.any([signal, AbortSignal.timeout(15_000)])),
            "the provider finishes the younger queued turn without a request kick",
          ).resolves.toBeUndefined();
          await vi.waitFor(
            async () =>
              expect(
                await fixture.client.request("agent.wait", {
                  runId: queuedRunId,
                  timeoutMs: 5_000,
                }),
              ).toMatchObject({ status: "ok" }),
            { timeout: 30_000 },
          );
          expect(stageWake).toHaveBeenCalledWith(
            expect.anything(),
            queuedWake.runId,
            expect.any(Function),
            expect.any(Number),
            expect.objectContaining({
              recoverQueuedInput: expect.objectContaining({
                input_id: queuedWake.id,
                run_id: queuedWake.runId,
                idempotency_key: inputKey,
              }),
            }),
          );
          const history = await fixture.client.request<{ messages: unknown[] }>(
            "chat.history",
            target,
          );
          const messages = history.messages.map((message) => JSON.stringify(message));
          const remaining = await readSessionPendingInput(
            { ...target, sessionId: entry.sessionId },
            queuedWake.id,
          );
          expect(remaining).toBeUndefined();
          expect(messages.filter((message) => message.includes(wake))).toHaveLength(1);
          expect(
            await findTranscriptEvent(
              { ...target, sessionId: entry.sessionId },
              { kind: "idempotency", key: inputKey },
            ),
          ).toMatchObject({
            event: { id: queuedWake.id, message: { content: queuedWake.message.content } },
          });
          const wakeInput = messages.findIndex((message) => message.includes(wake));
          const completedWake = messages.findIndex((message) => message.includes(wakeAnswer));
          const humanInput = messages.findIndex((message) => message.includes(human));
          expect(completedWake).toBeGreaterThan(wakeInput);
          if (humanFirst) {
            expect(humanInput).toBeGreaterThanOrEqual(0);
            expect(humanInput).toBeLessThan(wakeInput);
          } else {
            expect(completedWake).toBeLessThan(humanInput);
          }
          expect(
            await fixture.client.request("cron.runs", { id: job.id, limit: 10 }),
          ).toMatchObject({
            total: 1,
          });
          expect(JSON.stringify(history.messages)).toContain(answer);
          expect(
            fixture.requests.slice(before).some((body) => body.includes(restartNotice)),
            "running turn resumed",
          ).toBe(true);
          expect((await readSessionEntryReadOnlyInWorker(target))?.clientCapabilities).toEqual(
            recorded,
          );
          expect(fixture.errors).toEqual([]);
        },
        () => fixture.close(),
      );
    }),
);
