import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import {
  extractToolCardsCached,
  resolveSessionSendState,
  resolveToolCardOutcome,
} from "../../ui/src/lib/chat/tool-cards.js";
import * as inProcessGateway from "../agents/tools/in-process-gateway.js";
import { sessionControllerMailboxes } from "../sessions/session-controller.mailbox.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import * as userTurn from "./agent-turn/agent-run-user-turn.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import { respond } from "./gateway.sessions-send-provenance.provider-test-support.js";
import * as recoverySource from "./operator-run-recovery-source.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";
import { createGatewayCloseTransportError } from "./transport-error.js";

const sender = "agent:main:dashboard:sender";
const receiver = "agent:main:dashboard:receiver";
const task = "SENDER_TASK";
const busyTask = "RECEIVER_BUSY_TASK";
const text = "MESSAGE_BETWEEN_CHATS";
const ownText = "OWN_MESSAGE_AFTER_STOP";

type Scenario =
  | "slow-12s"
  | "slow-35s"
  | "answer-lost"
  | "restart"
  | "run-fails"
  | "steer-turn-fails"
  | "steer-turn-yields"
  | "steer-paused"
  | "followup-paused"
  | "restart-paused"
  | "after-empty-pause"
  | "steer-without-sign-in";

it.for<Scenario>([
  "slow-12s",
  "slow-35s",
  "answer-lost",
  "restart",
  "run-fails",
  "steer-turn-fails",
  "steer-turn-yields",
  "steer-paused",
  "followup-paused",
  "restart-paused",
  "after-empty-pause",
  "steer-without-sign-in",
])(
  "shows what happened to a message between two chats: %s",
  { timeout: 180_000 },
  (scenario, { signal }) =>
    withOpenClawTestState(kernelGatewayTestStateOptions(`send-${scenario}`), async () => {
      const withoutSignIn = scenario === "steer-without-sign-in";
      const yields = scenario === "steer-turn-yields";
      const paused = scenario.endsWith("-paused");
      const steer = scenario.startsWith("steer-");
      const receiverBusy = steer || paused;
      const emptyPause = scenario === "after-empty-pause";
      const stored = createDeferred();
      const release = createDeferred();
      const busy = createDeferred();
      const failBusy = createDeferred();
      signal.addEventListener("abort", () => {
        release.resolve();
        failBusy.resolve();
      });
      let sent = false;
      let busyFailed = false;
      let waiting = false;
      let busyTurns = 0;
      let turnsWithText = 0;
      let ownTurns = 0;
      const fixture = createChatFixture(`send-${scenario}`, {
        configure: (cfg) => ({
          ...cfg,
          agents: { defaults: { ...cfg.agents?.defaults, utilityModel: "" } },
          plugins: { slots: { memory: "none" } },
          tools: { profile: "coding", toolSearch: false, sessions: { visibility: "all" } },
        }),
        async respond(body, _sessionId, response) {
          const { input } = JSON.parse(body) as { input: Array<Record<string, unknown>> };
          const users = JSON.stringify(input.filter((item) => item.role === "user"));
          const fail = () => {
            response.writeHead(400, { "content-type": "application/json" });
            response.end(
              JSON.stringify({
                error: { message: "fixture refused", type: "invalid_request_error" },
              }),
            );
            return undefined;
          };
          if (!users.includes(task) && users.includes(text)) {
            turnsWithText++;
          } else if (users.includes(ownText)) {
            ownTurns++;
          }
          if (users.includes(task)) {
            if (sent) {
              return "SENDER_DONE";
            }
            sent = true;
            respond(response, {
              name: "sessions_send",
              args: {
                sessionKey: receiver,
                message: text,
                mode: steer ? "steer" : "followup",
                timeoutSeconds: scenario === "run-fails" ? 30 : 0,
              },
            });
            return undefined;
          }
          if (yields && users.includes(busyTask) && !waiting) {
            waiting = true;
            respond(response, {
              name: "exec",
              args: { command: "sleep 20", background: true, replyOnExit: true },
            });
            return undefined;
          }
          if (users.includes(busyTask) && !busyFailed) {
            busyTurns++;
            busy.resolve();
            await failBusy.promise;
            busyFailed = true;
            if (yields) {
              respond(response, { name: "sessions_yield", args: {} });
              return undefined;
            }
            return fail();
          }
          return scenario === "run-fails" && users.includes(text) ? fail() : "RECEIVER_DONE";
        },
      });

      const prepare = userTurn.prepareAgentRunUserTurn;
      using preparation = vi
        .spyOn(userTurn, "prepareAgentRunUserTurn")
        .mockImplementation(async (params) => {
          if (!params.message.includes(text)) {
            return await prepare(params);
          }
          if (scenario === "slow-12s" || scenario === "slow-35s") {
            await new Promise((resolve) => {
              setTimeout(resolve, scenario === "slow-12s" ? 12_000 : 35_000);
            });
          }
          const prepared = await prepare(params);
          stored.resolve();
          if (scenario === "restart") {
            await release.promise;
          }
          return prepared;
        });
      const bind = inProcessGateway.bindAgentToolGatewayRequest;
      let lost = false;
      using binding = vi
        .spyOn(inProcessGateway, "bindAgentToolGatewayRequest")
        .mockImplementation((...args) => {
          const call = bind(...args);
          return async <T>(request: Parameters<typeof call>[0]): Promise<T> => {
            if (scenario !== "answer-lost" || request.method !== "agent" || lost) {
              return await call<T>(request);
            }
            lost = true;
            const accepted = createDeferred();
            const running = call<T>({
              ...request,
              expectFinal: true,
              onAccepted: () => accepted.resolve(),
            });
            await Promise.race([accepted.promise, running]);
            running.catch(() => {});
            throw createGatewayCloseTransportError({
              code: 1006,
              reason: "answer lost",
              connectionDetails: { url: "ws://127.0.0.1", urlSource: "test", message: "test" },
              requestDispatched: true,
            });
          };
        });

      const captureSource = recoverySource.captureOrdinaryOperatorRecoverySource;
      using signIn = vi
        .spyOn(recoverySource, "captureOrdinaryOperatorRecoverySource")
        .mockImplementation((...args) => (withoutSignIn ? undefined : captureSource(...args)));

      const history = async (sessionKey: string) =>
        (await fixture.client.request<{ messages?: unknown[] }>("chat.history", { sessionKey }))
          .messages ?? [];
      const copies = async () =>
        (await history(receiver)).filter(
          (message) =>
            (message as { role?: string }).role !== "toolResult" &&
            JSON.stringify(message).includes(text),
        ).length;
      const card = async () => {
        const result = (await history(sender))
          .flatMap((message) => extractToolCardsCached(message))
          .findLast((entry) => entry.name === "sessions_send" && entry.outputText);
        if (!result?.outputText) {
          return undefined;
        }
        const state = resolveSessionSendState(result, resolveToolCardOutcome(result, false));
        const runId =
          state === "queued"
            ? (JSON.parse(result.outputText) as { runId: string }).runId
            : undefined;
        const receipt =
          state === "queued"
            ? (
                await fixture.client.request<{
                  inputReceipts: { runId: string; state: string; cancelled?: true }[];
                }>("sessions.get", { key: receiver, limit: 1, inputRunIds: [runId] })
              ).inputReceipts.find((entry) => entry.runId === runId)
            : undefined;
        return {
          state: receipt?.state === "consumed" ? "sent" : receipt?.cancelled ? "failed" : state,
          output: result.outputText,
        };
      };
      const settled = async (when: string) => {
        const shown = await vi.waitFor(
          async () => {
            const value = await card();
            expect(value, `${when}: the call has a result`).toBeDefined();
            expect(value!.state, `${when}: the message is settled`).not.toBe("queued");
            return value!;
          },
          { timeout: 60_000, interval: 250 },
        );
        if (shown.state === "send") {
          await new Promise((resolve) => {
            setTimeout(resolve, 30_000);
          });
        }
        await vi.waitFor(
          async () => {
            const outcome = { when, state: shown.state, copies: await copies() };
            const stoppedBeforeAcceptance = scenario === "restart" && shown.state === "send";
            expect(outcome, `card output: ${shown.output}`).toEqual({
              when,
              state: withoutSignIn ? "failed" : stoppedBeforeAcceptance ? "send" : "sent",
              copies: withoutSignIn || stoppedBeforeAcceptance ? 0 : 1,
            });
          },
          { timeout: shown.state === "sent" ? 20_000 : 1_000, interval: 250 },
        );
      };

      await runQaGatewayFixture(
        async () => {
          await fixture.start();
          for (const key of [sender, receiver]) {
            await fixture.client.request("sessions.create", { key, agentId: "main" });
          }
          const send = (sessionKey: string, message: string) =>
            fixture.client.request("chat.send", {
              sessionKey,
              message,
              deliver: false,
              idempotencyKey: randomUUID(),
            });
          if (receiverBusy || emptyPause) {
            await send(receiver, busyTask);
            await withinTest(busy.promise, signal);
          }
          if (emptyPause) {
            expect(
              await fixture.client.request("sessions.abort", { key: receiver, pauseQueued: true }),
            ).toMatchObject({ status: "aborted", queuePaused: true });
            failBusy.resolve();
            await send(receiver, ownText);
          }
          await send(sender, task);
          if (scenario === "restart") {
            await withinTest(stored.promise, signal);
            const restarting = fixture.restart();
            setTimeout(() => release.resolve(), 2_000);
            await restarting;
          }
          if (receiverBusy) {
            await vi.waitFor(
              async () => expect((await card())?.state).toBe(steer ? "queued" : "sent"),
              { timeout: 30_000 },
            );
            expect(await copies()).toBe(0);
            if (withoutSignIn) {
              expect(signIn).toHaveBeenCalled();
            }
            if (scenario === "restart-paused") {
              await fixture.restart();
              await vi.waitFor(
                () => {
                  expect(busyTurns).toBe(2);
                  expect(
                    [...sessionControllerMailboxes()].flatMap(({ entries }) =>
                      entries.filter((input) => input.phase === "waiting"),
                    ),
                  ).toHaveLength(1);
                },
                { timeout: 60_000, interval: 250 },
              );
            }
            if (paused) {
              const stopped = await fixture.client.request("sessions.abort", {
                key: receiver,
                pauseQueued: true,
              });
              failBusy.resolve();
              const held = async (when: string) => {
                await new Promise((resolve) => {
                  setTimeout(resolve, 10_000);
                });
                expect({ when, turnsWithText, copies: await copies() }).toEqual({
                  when,
                  turnsWithText: 0,
                  copies: 0,
                });
              };
              await held("after Stop");
              expect(stopped).toMatchObject({ status: "aborted", queuePaused: true });
              await fixture.restart();
              await held("after a restart");
              await fixture.client.request("sessions.patch", {
                key: receiver,
                queuePausedAt: null,
              });
            }
            failBusy.resolve();
          }
          await settled("live");
          if (paused || emptyPause) {
            await vi.waitFor(() => expect(turnsWithText).toBe(1), { timeout: 20_000 });
          }
          if (emptyPause) {
            expect(ownTurns).toBe(1);
          }
          if (yields) {
            await new Promise((resolve) => {
              setTimeout(resolve, 30_000);
            });
            expect(turnsWithText).toBe(1);
          }
          await fixture.restart();
          await settled("after a reload");
          if (paused) {
            expect(turnsWithText).toBe(1);
          }
          if (!steer) {
            expect(preparation).toHaveBeenCalled();
            expect(binding).toHaveBeenCalled();
          }
        },
        async () => {
          release.resolve();
          failBusy.resolve();
        },
        () => fixture.close(),
      );
    }),
);
