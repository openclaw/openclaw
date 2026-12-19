import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import * as sessionEventContext from "../auto-reply/reply/session-event-context.js";
import { getRuntimeConfig } from "../config/io.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import {
  listSessionPendingInputs,
  readSessionPendingInput,
} from "../config/sessions/session-pending-input-history.js";
import { findTranscriptEvent } from "../config/sessions/session-transcript-match.js";
import { resolveCronStoredDeliveryContext } from "../cron/delivery-context.js";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { deliveryContextFromSession } from "../utils/delivery-context.read.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import * as operatorAdmission from "./operator-admission.js";
import * as operatorRecovery from "./operator-run-recovery.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

it(
  "recovers the accepted script wake and queued chat message when requester admission returns after restart",
  { timeout: 165_000 },
  async ({ signal }) =>
    withOpenClawTestState(kernelGatewayTestStateOptions("queued-input-restart"), async () => {
      const parent = "agent:main:dashboard:queued-restart";
      const target = { agentId: "main", sessionKey: `${parent}:thread:42` };
      const deliveryContext = { channel: "discord", to: "channel:123" };
      const restartNotice = "The Gateway restarted while you were working.";
      const answer = "Resumed after restart.";
      const wake = "The tomatoes need watering.";
      const wakeAnswer = "The garden check is complete.";
      const human = "OWNER_QUEUED";
      const reached = createDeferred();
      const unavailable = createDeferred();
      const recovered = createDeferred();
      let restarted = false;
      let requesterAvailable = false;
      let unavailableAttempts = 0;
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
            if (body.includes(human)) {
              response.once("finish", () => recovered.resolve());
            }
            return body.includes(wake) && !body.includes(human) ? wakeAnswer : answer;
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
              idempotencyKey: "owner-restart-running",
            }),
          ).toMatchObject({ status: "started" });
          await withinTest(reached.promise, signal);
          expect(
            deliveryContextFromSession(await readSessionEntryReadOnlyInWorker(target)),
          ).toBeUndefined();
          await expect(
            resolveCronStoredDeliveryContext({ cfg: getRuntimeConfig(), ...target }),
          ).resolves.toMatchObject({ ...deliveryContext, threadId: "42" });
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
          await fixture.client.request("chat.send", {
            ...target,
            message: human,
            queueMode: "followup",
            idempotencyKey: "owner-restart-queued",
          });
          const recorded = (await readSessionEntryReadOnlyInWorker(target))?.clientCapabilities;
          expect(recorded).toContain(GATEWAY_CLIENT_CAPS.APPROVALS);
          const before = fixture.requests.length;
          restarted = true;
          await fixture.restart();
          await expect(
            withinTest(unavailable.promise, AbortSignal.any([signal, AbortSignal.timeout(85_000)])),
            "startup retains ownership past ten unavailable admissions",
          ).resolves.toBeUndefined();
          expect(
            fixture.requests
              .slice(before)
              .some((body) => body.includes(wake) || body.includes(human)),
          ).toBe(false);
          expect(legacy.mock.calls.length + stamped.mock.calls.length).toBeGreaterThanOrEqual(11);
          requesterAvailable = true;
          await expect(
            withinTest(recovered.promise, AbortSignal.any([signal, AbortSignal.timeout(15_000)])),
            "the provider finishes the queued human turn without a request kick",
          ).resolves.toBeUndefined();
          await vi.waitFor(
            async () =>
              expect(
                await fixture.client.request("agent.wait", {
                  runId: "owner-restart-queued",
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
          const completedWake = messages.findIndex((message) => message.includes(wakeAnswer));
          expect(completedWake).toBeGreaterThan(
            messages.findIndex((message) => message.includes(wake)),
          );
          expect(completedWake).toBeLessThan(
            messages.findIndex((message) => message.includes(human)),
          );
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
