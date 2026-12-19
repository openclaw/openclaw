import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import * as sessionEventTarget from "../auto-reply/reply/session-event-target.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

it(
  "recovers a completed script's follow-up before the queued chat message after restart",
  { timeout: 90_000 },
  async ({ signal }) =>
    withOpenClawTestState(kernelGatewayTestStateOptions("queued-input-restart"), async () => {
      const target = { agentId: "main", sessionKey: "agent:main:dashboard:queued-restart" };
      const restartNotice = "The Gateway restarted while you were working.";
      const answer = "Resumed after restart.";
      const wake = "The tomatoes need watering.";
      const wakeAnswer = "The garden check is complete.";
      const human = "OWNER_QUEUED";
      const reached = createDeferred();
      let restarted = false;
      let wakeAttempts = 0;
      const prepareEventTarget = sessionEventTarget.prepareSessionEventTargetForHost;
      using _ = vi
        .spyOn(sessionEventTarget, "prepareSessionEventTargetForHost")
        .mockImplementation(async (eventTarget, options) => {
          if (restarted && eventTarget.retainedScriptWake && ++wakeAttempts === 1) {
            throw new GatewayOperatorAccessUnavailableError();
          }
          return prepareEventTarget(eventTarget, options);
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
        async respond(body) {
          if (restarted) {
            return body.includes(wake) && !body.includes(human) ? wakeAnswer : answer;
          }
          reached.resolve();
          return undefined;
        },
      });
      await runQaGatewayFixture(
        async () => {
          await fixture.start();
          expect(
            await fixture.client.request("chat.send", {
              ...target,
              message: "OWNER_RUNNING",
              idempotencyKey: "owner-restart-running",
            }),
          ).toMatchObject({ status: "started" });
          await withinTest(reached.promise, signal);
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
          await vi.waitFor(() => expect(wakeAttempts).toBe(1), { timeout: 15_000 });
          await fixture.client.request("chat.send", {
            ...target,
            message: "OWNER_AFTER_RESTART",
            queueMode: "followup",
            idempotencyKey: "owner-after-restart",
          });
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
          expect(wakeAttempts).toBe(2);
          const history = await fixture.client.request<{ messages: unknown[] }>(
            "chat.history",
            target,
          );
          const messages = history.messages.map((message) => JSON.stringify(message));
          expect(messages.filter((message) => message.includes(wake))).toHaveLength(1);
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
