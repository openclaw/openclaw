import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { expectDefined, isRecord } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import * as eventTarget from "../auto-reply/reply/session-event-target.js";
import { getRuntimeConfig } from "../config/io.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import * as entryReads from "../config/sessions/session-entry-read-runtime.js";
import {
  listSessionPendingInputs,
  readSessionPendingInput,
} from "../config/sessions/session-pending-input-history.js";
import { interceptPendingInputWorker } from "../config/sessions/session-pending-input.test-support.js";
import { findTranscriptEvent } from "../config/sessions/session-transcript-match.js";
import { resolveCronStoredDeliveryContext } from "../cron/delivery-context.js";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import { wrapSqliteWorkerError } from "../infra/sqlite-worker-contract.js";
import { SqliteWorkerError } from "../infra/sqlite-worker-error.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { deliveryContextFromSession } from "../utils/delivery-context.read.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import * as chatDispatch from "./server-methods/chat-send-agent-dispatch.js";
import * as dashboardAuthority from "./server-methods/chat-send-dashboard-authority.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

it.for(["script first", "human first", "unconfirmed Stop"] as const)(
  "recovers the accepted script wake and queued chat message after an outage (%s)",
  { timeout: 165_000 },
  async (scenario, { signal }) =>
    withOpenClawTestState(kernelGatewayTestStateOptions("queued-input-restart"), async () => {
      const { readSessionEntryReadOnlyInWorker } = entryReads;
      const stopping = scenario === "unconfirmed Stop";
      const humanFirst = scenario !== "script first";
      const parent = stopping
        ? "agent:main:dashboard:queued-stop"
        : "agent:main:dashboard:queued-restart";
      const target = { agentId: "main", sessionKey: `${parent}:thread:42` };
      const deliveryContext = { channel: "discord", to: "channel:123" };
      const restartNotice = "The Gateway restarted while you were working.";
      const running = "OWNER_RUNNING";
      const answer = "Resumed after restart.";
      const wake = "The tomatoes need watering.";
      const wakeAnswer = "The garden check is complete.";
      const human = "OWNER_QUEUED";
      const caseSuffix = stopping ? "-stop" : humanFirst ? "-human-first" : "";
      const resume = createDeferred();
      const queuedRunId = `owner-restart-queued${caseSuffix}`;
      const reached = createDeferred();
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
          if (body.includes("conversationLabelSource")) {
            return "Garden check";
          }
          if (body.includes(wake) || body.includes(human)) {
            return body.lastIndexOf(wake) > body.lastIndexOf(human) ? wakeAnswer : answer;
          }
          if (body.includes(running) && !body.includes(restartNotice)) {
            reached.resolve();
            return undefined;
          }
          if (stopping && body.includes(restartNotice)) {
            await resume.promise;
          }
          return "The interrupted turn resumed.";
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
              message: running,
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
          expect(
            await fixture.client.request("cron.run", {
              id: job.id,
              mode: "force",
              waitTimeoutMs: 30_000,
            }),
          ).toMatchObject({ run: { status: "ok" } });
          const entry = expectDefined(await readSessionEntryReadOnlyInWorker(target), "thread");
          const session = { ...target, sessionId: entry.sessionId };
          const { items } = await listSessionPendingInputs(session);
          const queuedWake = expectDefined(
            items.find((input) => JSON.stringify(input.message).includes(wake)),
            "accepted script wake",
          );
          expect(queuedWake.state).toBe("queued");
          const inputKey = expectDefined(queuedWake.message.idempotencyKey, "accepted input key");
          if (!humanFirst) {
            await queueHuman();
          }
          const recorded = entry.clientCapabilities;
          expect(recorded).toContain(GATEWAY_CLIENT_CAPS.APPROVALS);
          const before = fixture.requests.length;
          if (stopping) {
            const preparing = createDeferred();
            const release = createDeferred();
            const previous = fixture.client;
            const prepare = eventTarget.prepareSessionEventTargetForHost;
            using destination = vi
              .spyOn(eventTarget, "prepareSessionEventTargetForHost")
              .mockImplementation(async (current, options) => {
                if (options?.recoveringScriptWake) {
                  preparing.resolve();
                  await release.promise;
                }
                return prepare(current, options);
              });
            using events = vi.spyOn(sessionEvents, "enqueueSessionEventForHost");
            const restarting = fixture.restart();
            void restarting.catch(() => {});
            try {
              await withinTest(preparing.promise, signal);
              await vi.waitFor(() => expect(fixture.client).not.toBe(previous), {
                timeout: 10_000,
              });
              expect(destination).toHaveBeenCalled();
              const index = events.mock.calls.findIndex(
                ([, options]) => options.recoverScriptWake?.row.input_id === queuedWake.id,
              );
              const receipt = expectDefined(
                events.mock.results[index]?.value,
                "Missing recovered script event",
              );
              let finishes = 0;
              using _ = interceptPendingInputWorker((worker) => ({
                execute: async (command, options) => {
                  if (
                    command.type === "session.pendingInputs.mutate" &&
                    isRecord(command.input) &&
                    command.input.kind === "finish" &&
                    command.input.runId === queuedRunId
                  ) {
                    finishes++;
                    throw wrapSqliteWorkerError("Unconfirmed cancellation", "outcome-unknown");
                  }
                  return worker.execute(command, options);
                },
              }));
              await expect(
                fixture.client.request("chat.abort", {
                  ...target,
                  runId: queuedRunId,
                  userInitiated: true,
                }),
              ).rejects.toMatchObject({
                message: expect.stringMatching(
                  /may still run.*check.*before resending or restarting/i,
                ),
                retryable: false,
                details: { code: "session_actor_reconciliation" },
              });
              release.resolve();
              await expect(withinTest(receipt.accepted, signal)).resolves.toMatchObject({
                ok: false,
              });
              expect(finishes).toBe(1);
              expect((await listSessionPendingInputs(session)).items).toEqual(
                expect.arrayContaining([
                  expect.objectContaining({ runId: queuedRunId, state: "queued" }),
                  expect.objectContaining({ id: queuedWake.id, state: "queued" }),
                ]),
              );
              expect(
                fixture.requests
                  .slice(before)
                  .some((body) => body.includes(wake) || body.includes(human)),
              ).toBe(false);
            } finally {
              resume.resolve();
              release.resolve();
              await restarting;
            }
            return;
          }
          const routeRetry = createDeferred();
          let routeRefused = false;
          const readRoute = entryReads.readSessionEntriesFromStoreInWorker;
          using routeReads = vi.spyOn(entryReads, "readSessionEntriesFromStoreInWorker");
          routeReads.mockImplementation((input, prepareSource) => {
            if (
              input.sessionKeys?.includes(parent) &&
              input.sessionKeys.includes(target.sessionKey)
            ) {
              if (!routeRefused) {
                routeRefused = true;
                return Promise.reject(
                  new SqliteWorkerError("parent route unavailable", "unavailable"),
                );
              }
              routeRetry.resolve();
            }
            return readRoute(input, prepareSource);
          });
          using requester = vi.spyOn(dashboardAuthority, "createChatSendDashboardAuthority");
          const start = chatDispatch.startChatDispatch;
          using dispatch = vi.spyOn(chatDispatch, "startChatDispatch");
          if (humanFirst) {
            requester.mockRejectedValueOnce(new GatewayOperatorAccessUnavailableError());
            dispatch.mockImplementationOnce(async (params) => {
              await withinTest(routeRetry.promise, signal);
              return start(params);
            });
          }
          await fixture.restart();
          const lastInput = humanFirst ? wake : human;
          const order = [human, answer, wake, wakeAnswer];
          // A ready person may pass an earlier wake, but a later wake cannot pass the person.
          const expectedOrders = humanFirst ? [order] : [order, [wake, wakeAnswer, human, answer]];
          await vi.waitFor(
            async () => {
              expect(
                fixture.requests.slice(before).some((body) => body.includes(lastInput)),
                "the younger queued turn reaches the provider without a client request",
              ).toBe(true);
              expect(
                await fixture.client.request("agent.wait", {
                  runId: queuedRunId,
                  timeoutMs: 5_000,
                }),
              ).toMatchObject({ status: "ok" });
              const history = await fixture.client.request<{ messages: unknown[] }>(
                "chat.history",
                target,
              );
              const messages = history.messages.map((message) => JSON.stringify(message));
              expect(expectedOrders).toContainEqual(
                messages.flatMap((row) => order.filter((text) => row.includes(text))),
              );
            },
            { timeout: 30_000, interval: 250 },
          );
          expect(routeRefused).toBe(true);
          expect(await readSessionPendingInput(session, queuedWake.id)).toBeUndefined();
          expect(
            await findTranscriptEvent(session, { kind: "idempotency", key: inputKey }),
          ).toMatchObject({
            event: { id: queuedWake.id, message: { content: queuedWake.message.content } },
          });
          expect(
            await fixture.client.request("cron.runs", { id: job.id, limit: 10 }),
          ).toMatchObject({
            total: 1,
          });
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

it.for([false, true])(
  "keeps a restarted browser answer in the conversation (external delivery requested: %s)",
  { timeout: 165_000 },
  async (external, { signal }) =>
    withOpenClawTestState(kernelGatewayTestStateOptions("browser-restart"), async () => {
      const started = createDeferred();
      const sessionKey = "agent:main:main";
      const fixture = createChatFixture("browser-restart", {
        async respond(body) {
          if (body.includes("Browser question") && !body.includes("The Gateway restarted")) {
            started.resolve();
            return undefined;
          }
          return "Browser answer";
        },
      });
      await runQaGatewayFixture(
        async () => {
          await fixture.start();
          const context = { channel: "telegram", to: "100001" };
          await replaceSessionEntry(
            { agentId: "main", sessionKey },
            {
              sessionId: "shared-main",
              updatedAt: Date.now(),
              delivery: {
                kind: "external",
                context,
                origin: { provider: context.channel },
                route: { channel: context.channel, target: { to: context.to } },
              },
            },
          );
          await fixture.client.request("chat.send", {
            sessionKey,
            message: "Browser question",
            deliver: external,
            ...(external && { originatingChannel: context.channel, originatingTo: context.to }),
            idempotencyKey: "browser-question",
          });
          await withinTest(started.promise, signal);
          using enqueue = vi.spyOn(sessionEvents, "enqueueSessionEventForHost");
          await fixture.restart();
          const restart = () =>
            enqueue.mock.calls.find(([, options]) => options.source === "restart")?.[1];
          await expect.poll(restart, { timeout: 30_000 }).toBeDefined();
          expect(restart()).toMatchObject({
            sessionKey,
            expectedTarget: { deliveryContext: context },
            deliver: false,
            deliveryContext: { channel: "webchat", to: sessionKey },
          });
        },
        () => fixture.close(),
      );
    }),
);
