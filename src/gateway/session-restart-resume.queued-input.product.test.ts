import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { getRuntimeConfig } from "../config/io.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import {
  listSessionPendingInputs,
  readSessionPendingInput,
} from "../config/sessions/session-pending-input-history.js";
import { resolveCronStoredDeliveryContext } from "../cron/delivery-context.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { deliveryContextFromSession } from "../utils/delivery-context.read.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

it(
  "recovers a completed script's follow-up before the queued chat message after restart",
  { timeout: 90_000 },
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
      let restarted = false;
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
          const history = await fixture.client.request<{ messages: unknown[] }>(
            "chat.history",
            target,
          );
          const messages = history.messages.map((message) => JSON.stringify(message));
          const remaining = await readSessionPendingInput(
            { ...target, sessionId: entry.sessionId },
            queuedWake.id,
          );
          expect(
            messages.filter((message) => message.includes(wake)),
            `Accepted wake: ${remaining?.state ?? "no pending row"} (${remaining?.endCause ?? "no end cause"})`,
          ).toHaveLength(1);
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
