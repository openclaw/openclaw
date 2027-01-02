import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, it } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { appendTranscriptMessage } from "../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

type CronJob = { state: { consecutiveErrors?: number; lastError?: string } };
type CronRun = { status?: string; error?: string; errorReason?: string };
type History = { sessionInfo?: { hasActiveRun?: boolean; activeRunIds?: string[] } };
type Activity = { updatedAt: number; lastActivityAt?: number; unread: boolean };

it(
  "keeps targeted cron turns stoppable and marks the chat unread only for a visible reply",
  { timeout: 180_000 },
  async ({ signal }) => {
    await withOpenClawTestState(kernelGatewayTestStateOptions("cron-session-stop"), async () => {
      let jobId = "";
      let watchedChat = "";
      let cronRunId: string | undefined;
      let held = createDeferredCore();
      let release = createDeferredCore();
      let finished = createDeferredCore();
      let terminal = createDeferredCore<Record<string, unknown>>();
      let cronPrompt = "CRON_HOLD";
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
            if (event === "sessions.changed" && value.phase === "end") {
              terminal.resolve(value);
            }
          }
        },
        respond: async (body, _sessionId, response) => {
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
          return cronPrompt === "CRON_QUIET_CHECK" ? "NO_REPLY" : "Visible automation reply.";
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
        held = createDeferredCore();
        release = createDeferredCore();
        finished = createDeferredCore();
        terminal = createDeferredCore();
        cronPrompt = prompt;
        watchedChat = sessionKey;
        cronRunId = undefined;
        const job = await fixture.client.request<{ id: string }>("cron.add", {
          name: "Chat turn stop proof",
          agentId: "main",
          schedule: { kind: "every", everyMs: 86_400_000 },
          sessionTarget: `session:${sessionKey}`,
          wakeMode: "now",
          delivery: { mode: "none" },
          payload: { kind: "agentTurn", message: prompt, toolsAllow: [] },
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
          await fixture.client.request("sessions.subscribe", {});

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

          const scope = {
            agentId: "main",
            sessionKey: chat,
            storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
          };
          const readStored = () => readSessionEntryReadOnlyInWorker(scope);
          const readActivity = async () => {
            const { sessions } = await fixture.client.request<{
              sessions: Array<Activity & { key: string }>;
            }>("sessions.list", { limit: 100 });
            return sessions.find(({ key }) => key === chat);
          };
          const readHistory = async () =>
            JSON.stringify(await fixture.client.request("chat.history", { sessionKey: chat }));
          await fixture.client.request("sessions.patch", { key: chat, unread: false });
          const read = await readStored();
          assert(read?.lastReadAt !== undefined);
          const previousReplyAt = read.lastReadAt + 1;
          await appendTranscriptMessage(
            { ...scope, sessionId: read.sessionId },
            {
              message: {
                role: "assistant",
                content: [{ type: "text", text: "Preexisting visible reply." }],
                timestamp: previousReplyAt,
              },
            },
          );
          const beforeQuiet = await readStored();
          assert(beforeQuiet?.lastActivityAt !== undefined);
          expect(beforeQuiet.lastActivityAt).toBeLessThan(previousReplyAt);
          expect(await readActivity()).toMatchObject({ unread: false });
          expect(await readHistory()).toContain("Preexisting visible reply.");

          await startHeldCronTurn(chat, "CRON_QUIET_CHECK");
          release.resolve();
          expect((await settled()).run?.status).toBe("ok");
          const quietEvent = await withinTest(terminal.promise, signal);
          const afterQuiet = await readStored();
          const quietRow = await readActivity();

          await startHeldCronTurn(chat, "CRON_VISIBLE_CHECK");
          release.resolve();
          expect((await settled()).run?.status).toBe("ok");
          const afterVisible = await readStored();
          const visibleRow = await readActivity();
          expect(await readHistory()).toContain("Visible automation reply.");
          expect(afterVisible?.lastActivityAt).toBeGreaterThan(previousReplyAt);
          expect(visibleRow).toMatchObject({
            lastActivityAt: afterVisible?.lastActivityAt,
            unread: true,
          });

          const { updatedAt, lastActivityAt } = beforeQuiet;
          expect({ event: quietEvent, stored: afterQuiet, row: quietRow }).toMatchObject({
            event: { updatedAt, lastActivityAt, unread: false },
            stored: { updatedAt, lastActivityAt },
            row: { updatedAt, lastActivityAt, unread: false },
          });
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
