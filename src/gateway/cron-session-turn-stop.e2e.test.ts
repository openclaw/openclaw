import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

type CronJob = { state: { consecutiveErrors?: number; lastError?: string } };
type CronRun = { status?: string; error?: string; errorReason?: string };
type History = { sessionInfo?: { hasActiveRun?: boolean; activeRunIds?: string[] } };

it(
  "shows a cron turn in its chat as the chat's run and stops it from that chat only",
  { timeout: 180_000 },
  async ({ signal }) => {
    await withOpenClawTestState(kernelGatewayTestStateOptions("cron-session-stop"), async () => {
      let jobId = "";
      let watchedChat = "";
      let cronRunId: string | undefined;
      let held = createDeferredCore();
      let release = createDeferredCore();
      let finished = createDeferredCore();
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
          if (value?.sessionKey === watchedChat && typeof value.runId === "string") {
            cronRunId ??= value.runId;
          }
        },
        respond: async (body, _sessionId, response) => {
          if (!body.includes("CRON_HOLD")) {
            return "ok";
          }
          held.resolve();
          const dropped = createDeferredCore();
          response.once("close", () => dropped.resolve());
          await Promise.race([release.promise, dropped.promise]);
          return response.writableEnded || response.destroyed ? undefined : "late reply";
        },
      });
      const createChat = async () => {
        const { key } = await fixture.client.request<{ key: string }>("sessions.create", {
          agentId: "main",
        });
        await sendChatAndWait(fixture.client, key, "hello");
        return key;
      };
      const startHeldCronTurn = async (sessionKey: string) => {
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
          payload: { kind: "agentTurn", message: "CRON_HOLD", toolsAllow: [] },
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

          for (const stop of ["chat.abort", "sessions.abort", "sessions.abort runId"] as const) {
            await startHeldCronTurn(chat);
            expect((await activeRun(chat))?.hasActiveRun).toBe(true);
            expect((await activeRun(otherChat))?.hasActiveRun).not.toBe(true);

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
            expect(run?.errorReason, evidence).toBeUndefined();
            expect(job.state.consecutiveErrors ?? 0, evidence).toBe(0);
            release.resolve();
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
