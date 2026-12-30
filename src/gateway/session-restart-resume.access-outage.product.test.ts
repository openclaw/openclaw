import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import * as sessionEventTarget from "../auto-reply/reply/session-event-target.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import * as restartRecovery from "../config/sessions/session-restart-recovery.js";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import * as systemTurnAuthority from "./session-sharing-authorization-async.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

const NOTICE = "The Gateway restarted while you were working.";
const RUNNING = "INTERRUPTED_REQUEST";
const FOLLOW_UP = "SAVED_FOLLOW_UP";
const FRESH = "FRESH_MESSAGE";
const OTHER_CHAT = "OTHER_CHAT_REQUEST";

it.for([
  "new message",
  "stop",
  "failed stop",
  "handoff",
  "stop while resuming",
  "stop while queued",
] as const)(
  "keeps an interrupted turn while access is unavailable after a restart (%s)",
  { timeout: 120_000 },
  async (scenario, { signal }) =>
    withOpenClawTestState(kernelGatewayTestStateOptions("restart-access-outage"), async () => {
      const target = { agentId: "main", sessionKey: "agent:main:dashboard:restart-access-outage" };
      const others = Array.from(
        { length: { stop: 1, "stop while queued": 4 }[scenario as string] ?? 0 },
        (_, index) => ({
          sessionKey: `agent:main:dashboard:other-${index}`,
          message: `${OTHER_CHAT}_${index}`,
        }),
      );
      const reached = createDeferred();
      const otherMayResume = createDeferred();
      let interrupted = false;
      const otherReached = new Set<string>();
      const resuming: string[] = [];
      const fixture = createChatFixture("restart-access-outage", {
        configure: (cfg) => ({
          ...cfg,
          agents: { defaults: { ...cfg.agents?.defaults, utilityModel: "", maxConcurrent: 8 } },
          plugins: { slots: { memory: "none" } },
          tools: { profile: "minimal" },
        }),
        async respond(body) {
          if (!interrupted && body.includes(RUNNING) && !body.includes("conversationLabelSource")) {
            interrupted = true;
            reached.resolve();
            return undefined;
          }
          if (body.includes("conversationLabelSource")) {
            return "Chat title";
          }
          const otherChat = others.find(({ message }) => body.includes(message));
          if (otherChat && !otherReached.has(otherChat.message)) {
            otherReached.add(otherChat.message);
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
          for (const { sessionKey, message } of others) {
            await fixture.client.request("chat.send", {
              agentId: "main",
              sessionKey,
              message,
              idempotencyKey: `${scenario}-${message}`,
            });
          }
          await vi.waitFor(() => expect(otherReached.size).toBe(others.length), {
            timeout: 20_000,
          });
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
          } else if (scenario === "stop while resuming") {
            authority.mockImplementationOnce(async (...args) => {
              attempted.resolve();
              await vi.waitFor(() => expect(() => args[0].assertCurrent?.()).toThrow("stopped"), {
                timeout: 10_000,
              });
              return await prepareAuthority(...args);
            });
          } else {
            authority.mockImplementation(async (...args) => {
              resuming.push(args[0].sessionKey);
              if (args[0].sessionKey !== target.sessionKey) {
                if (scenario === "stop while queued" && resuming.length === others.length) {
                  attempted.resolve();
                }
                await otherMayResume.promise;
                return await prepareAuthority(...args);
              }
              refuseWhileUnavailable();
              return await prepareAuthority(...args);
            });
          }
          await fixture.restart();
          await withinTest(attempted.promise, signal);

          const { sessionId } = (await readSessionEntryReadOnlyInWorker(target))!;
          const refusedSends = [
            () => send(FRESH),
            () =>
              fixture.client.request("sessions.send", { key: target.sessionKey, message: FRESH }),
            () =>
              fixture.client.request("agent", {
                sessionId,
                message: FRESH,
                idempotencyKey: "agent-by-session-id",
              }),
          ];
          for (const attempt of scenario.startsWith("stop while") ? [] : refusedSends) {
            await expect(attempt()).rejects.toMatchObject({
              code: "UNAVAILABLE",
              retryable: true,
              details: { code: "CHAT_RECOVERY_PENDING" },
            });
          }
          expect(await savedMarker()).toBeDefined();
          expect(fixture.requests).toHaveLength(before);

          if (scenario === "stop while queued") {
            expect(resuming).not.toContain(target.sessionKey);
          }
          if (scenario.startsWith("stop")) {
            expect(await fixture.client.request("chat.abort", target)).toMatchObject({
              aborted: true,
            });
            expect(await savedMarker()).toBeUndefined();
            otherMayResume.resolve();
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
          const resumed = () =>
            fixture.requests.slice(before).filter((body) => !body.includes(OTHER_CHAT));
          await vi.waitFor(
            () => expect(resumed().some((body) => body.includes(FRESH))).toBe(true),
            { timeout: 30_000 },
          );
          const firstWith = (text: string) => resumed().findIndex((body) => body.includes(text));
          expect(firstWith(FOLLOW_UP)).toBeGreaterThanOrEqual(0);
          expect(firstWith(FOLLOW_UP)).toBeLessThan(firstWith(FRESH));
          if (scenario !== "new message" && scenario !== "handoff") {
            expect(firstWith(NOTICE)).toBe(-1);
          } else {
            expect(firstWith(NOTICE)).toBeLessThan(firstWith(FOLLOW_UP));
            expect(resumed().at(-1)?.split(NOTICE)).toHaveLength(2);
          }
          expect(await savedMarker()).toBeUndefined();
          await vi.waitFor(
            () => {
              for (const { message } of others) {
                const bodies = fixture.requests.slice(before);
                expect(bodies.some((body) => body.includes(message) && body.includes(NOTICE))).toBe(
                  true,
                );
              }
            },
            { timeout: 20_000 },
          );
          expect(fixture.errors).toEqual([]);
        },
        () => {
          otherMayResume.resolve();
          return fixture.close();
        },
      );
    }),
);
