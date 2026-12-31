import { randomUUID } from "node:crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

type CronJob = { state: { consecutiveErrors?: number; lastError?: string } };
type CronRun = { status?: string; error?: string; errorReason?: string };
type History = {
  sessionInfo?: { hasActiveRun?: boolean; activeRunIds?: string[] };
  messages?: unknown[];
};
type Roster = {
  sessions: Array<{ key: string; updatedAt: number; unread: boolean; lastMessagePreview?: string }>;
};

// Real Gateway: a session-targeted cron turn held at the model is that chat's run.
it(
  "keeps cron turns visible, stoppable, quiet, and separate from queued human replies",
  { timeout: 180_000 },
  async ({ signal }) => {
    await withOpenClawTestState(kernelGatewayTestStateOptions("cron-session-stop"), async () => {
      let jobId = "";
      let watchedChat = "";
      let cronRunId: string | undefined;
      let held = createDeferredCore();
      let release = createDeferredCore();
      let finished = createDeferredCore();
      let cronPrompt = "CRON_HOLD";
      let cronToolSettled = false;
      let deliveredSteer = false;
      let steerMarker: string | undefined;
      let steerReply = "NO_REPLY";
      const fixture = createChatFixture("cron-session-stop", {
        configure: (config) => ({
          ...config,
          agents: { ...config.agents, entries: { main: {} } },
          plugins: { slots: { memory: "none" } },
          tools: { profile: "coding", codeMode: false, toolSearch: false },
          cron: { enabled: false, triggers: { enabled: false } },
        }),
        onEvent: ({ event, payload }) => {
          const value = asOptionalRecord(payload);
          if (event === "cron" && value?.action === "finished" && value.jobId === jobId) {
            finished.resolve();
          }
          // The chat learns the turn's run id from its live events, as the Control UI does.
          if (value?.sessionKey === watchedChat && typeof value.runId === "string") {
            cronRunId ??= value.runId;
          }
        },
        respond: async (body, _sessionId, response) => {
          if (steerMarker && body.includes(steerMarker)) {
            expect(cronToolSettled).toBe(true);
            deliveredSteer ||= body.includes("function_call_output");
            return steerReply;
          }
          if (!body.includes(cronPrompt)) {
            return "ok";
          }
          held.resolve();
          const dropped = createDeferredCore();
          response.once("close", () => dropped.resolve());
          await Promise.race([release.promise, dropped.promise]);
          if (response.writableEnded || response.destroyed) {
            return undefined;
          }
          if (cronPrompt.startsWith("CRON_HOLD_STEERING")) {
            if (body.includes("function_call_output")) {
              cronToolSettled = true;
              return "NO_REPLY";
            }
            writeToolCall(response, "session_status", {});
            return undefined;
          }
          return cronPrompt === "CRON_HOLD_QUIET" ? "NO_REPLY" : "late reply";
        },
      });
      const createChat = async () => {
        const { key } = await fixture.client.request<{ key: string }>("sessions.create", {
          agentId: "main",
        });
        await sendChatAndWait(fixture.client, key, "hello");
        return key;
      };
      const startHeldCronTurn = async (sessionKey: string, prompt = "CRON_HOLD") => {
        cronPrompt = prompt;
        held = createDeferredCore();
        release = createDeferredCore();
        finished = createDeferredCore();
        watchedChat = sessionKey;
        cronRunId = undefined;
        const job = await fixture.client.request<{ id: string }>("cron.add", {
          name: "Chat turn stop proof",
          agentId: "main",
          schedule: { kind: "every", everyMs: 86_400_000 },
          sessionTarget: `session:${sessionKey}`,
          wakeMode: "now",
          delivery: { mode: "none" },
          payload: {
            kind: "agentTurn",
            message: prompt,
            toolsAllow: prompt.startsWith("CRON_HOLD_STEERING") ? ["session_status"] : [],
          },
        });
        jobId = job.id;
        await fixture.client.request("cron.run", { id: jobId, mode: "force" });
        await withinTest(held.promise, signal);
      };
      const activeRun = async (sessionKey: string) =>
        (await fixture.client.request<History>("chat.history", { sessionKey })).sessionInfo;
      const settled = async () => {
        await withinTest(finished.promise, signal);
        const run = (
          await fixture.client.request<{ entries: CronRun[] }>("cron.runs", { id: jobId, limit: 1 })
        ).entries[0];
        const job = await fixture.client.request<CronJob>("cron.get", { id: jobId });
        return { run, job, evidence: JSON.stringify({ run, job }) };
      };

      await runQaGatewayFixture(
        async () => {
          await fixture.start();
          const chat = await createChat();
          const otherChat = await createChat();

          await fixture.client.request("sessions.messages.subscribe", { key: chat });

          // Stop routes: the session Stop, and the Control UI's exact Stop for this turn.
          for (const stop of ["chat.abort", "sessions.abort", "sessions.abort runId"] as const) {
            await startHeldCronTurn(chat);
            expect((await activeRun(chat))?.hasActiveRun).toBe(true);
            expect((await activeRun(otherChat))?.hasActiveRun).not.toBe(true);

            // Stop in another chat of the same agent leaves the cron turn running.
            await fixture.client.request(
              stop === "chat.abort" ? "chat.abort" : "sessions.abort",
              stop === "chat.abort" ? { sessionKey: otherChat } : { key: otherChat },
            );
            expect((await activeRun(chat))?.hasActiveRun).toBe(true);

            if (stop === "sessions.abort runId") {
              await expect.poll(() => cronRunId, { timeout: 10_000 }).toBeDefined();
            }
            const stopped = await fixture.client.request<{ aborted?: boolean; status?: string }>(
              stop === "chat.abort" ? "chat.abort" : "sessions.abort",
              stop === "chat.abort"
                ? { sessionKey: chat }
                : { key: chat, ...(stop === "sessions.abort runId" ? { runId: cronRunId } : {}) },
            );
            expect(
              stopped.aborted === true || stopped.status === "aborted",
              JSON.stringify(stopped),
            ).toBe(true);
            const { run, job, evidence } = await settled();
            expect(run?.error, evidence).toBeDefined();
            // A Stop is a cancellation, not a counted failure.
            expect(run?.errorReason, evidence).toBeUndefined();
            expect(job.state.consecutiveErrors ?? 0, evidence).toBe(0);
            release.resolve();
          }
          const readRow = async () => {
            const result = await fixture.client.request<Roster>("sessions.list", {
              limit: 100,
              includeLastMessage: true,
            });
            const row = result.sessions.find(({ key }) => key === chat);
            expect(row).toBeDefined();
            return row!;
          };
          await fixture.client.request("sessions.patch", { key: chat, unread: false });
          const beforeQuiet = await readRow();
          expect(beforeQuiet.unread).toBe(false);
          await startHeldCronTurn(chat, "CRON_HOLD_QUIET");
          expect((await activeRun(chat))?.hasActiveRun).toBe(true);
          expect((await readRow()).updatedAt).toBe(beforeQuiet.updatedAt);
          release.resolve();
          await settled();
          const afterQuiet = await readRow();
          expect(afterQuiet.updatedAt).toBe(beforeQuiet.updatedAt);
          expect(afterQuiet.unread).toBe(false);
          expect(afterQuiet.lastMessagePreview).toBe(beforeQuiet.lastMessagePreview);

          for (const scenario of [
            // Ordinary WebChat allows deliberate silence, but not an empty answer.
            { marker: "SILENT", reply: "NO_REPLY", expected: undefined },
            { marker: "EMPTY", reply: "", expected: "No answer was returned." },
            {
              marker: "ANSWER",
              reply: "Here is the steered answer.",
              expected: "Here is the steered answer.",
            },
          ]) {
            // An explicit steer is queued behind an automation, not injected into it.
            steerMarker = undefined;
            const humanChat = await createChat();
            cronToolSettled = false;
            deliveredSteer = false;
            steerMarker = `PERSON_STEER_${scenario.marker}`;
            steerReply = scenario.reply;
            await startHeldCronTurn(humanChat, `CRON_HOLD_STEERING_${scenario.marker}`);
            const accepted = await fixture.client.request<{ runId: string }>("chat.send", {
              sessionKey: humanChat,
              message: `${steerMarker} Please answer this now.`,
              queueMode: "steer",
              deliver: false,
              idempotencyKey: randomUUID(),
            });
            expect(accepted.runId).toBeTruthy();
            expect(deliveredSteer).toBe(false);
            release.resolve();
            await settled();
            await expect.poll(() => deliveredSteer, { timeout: 10_000 }).toBe(true);
            const readHistory = async () => {
              const history = await fixture.client.request<History>("chat.history", {
                sessionKey: humanChat,
              });
              return JSON.stringify(history.messages);
            };
            if (scenario.expected === undefined) {
              await expect(
                fixture.client.request("agent.wait", { runId: accepted.runId, timeoutMs: 10_000 }),
              ).resolves.toMatchObject({ status: "ok" });
              const history = await readHistory();
              expect(history).toContain(steerMarker);
              expect(history).not.toContain("NO_REPLY");
              expect(history).not.toContain("No answer was returned.");
            } else {
              await expect.poll(readHistory, { timeout: 10_000 }).toContain(scenario.expected);
            }
          }
          expect(fixture.errors).toEqual([]);
        },
        () => {
          release.resolve();
          return fixture.close();
        },
      );
    });
  },
);
