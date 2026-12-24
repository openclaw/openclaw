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
          // Keep automatic title requests from impersonating the interrupted chat turn.
          await fixture.client.request("sessions.patch", {
            key: target.sessionKey,
            label: "Outage",
          });
          await send(RUNNING);
          await withinTest(reached.promise, signal);
          await send(FOLLOW_UP);
          const before = fixture.requests.length;
          expect(before).toBe(1);
          expect(fixture.requests[0]).not.toContain("conversationLabelSource");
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
