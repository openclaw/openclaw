import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { AUTOMATIONS_TOOL_NAME } from "../agents/tools/automations-tool-name.js";
import { getRuntimeConfig } from "../config/config.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { loadSessionEntry, replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { makeCronJob } from "../cron/delivery.test-helpers.js";
import { resolveCronJobsStorePathFromConfigAsync, saveCronStore } from "../cron/store.js";
import { waitForGatewayActiveWork } from "../infra/gateway-active-work.js";
import { chatRef } from "../sessions/chat-ref.js";
import { shouldWake } from "../sessions/owed.js";
import { setTestEnvValue } from "../test-utils/env.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

it.each([false, true])(
  "settles a named automation without admitting a Goal turn on its behalf (rearm=%s)",
  { timeout: 90_000 },
  async (rearm) => {
    await withOpenClawTestState(kernelGatewayTestStateOptions("cron-goal"), async () => {
      let modelCalls = 0;
      let resuming = false;
      const fixture = createChatFixture("cron-goal", {
        configure: (config) => {
          if (rearm) {
            setTestEnvValue("OPENCLAW_SKIP_CRON", "0");
          }
          return {
            ...config,
            plugins: { slots: { memory: "none" } },
            tools: {
              profile: "coding",
              alsoAllow: [AUTOMATIONS_TOOL_NAME],
              codeMode: false,
              toolSearch: false,
            },
            cron: { enabled: rearm, triggers: { enabled: false } },
          };
        },
        respond: async (body, _sessionId, response) => {
          if (body.includes("conversationLabelSource")) {
            return "Audit";
          }
          modelCalls += 1;
          if (rearm && modelCalls === 1) {
            expect(body).toContain('"name":"automations"');
            writeToolCall(response, AUTOMATIONS_TOOL_NAME, { action: "next_check", in: "2s" });
            return undefined;
          }
          if (resuming) {
            if (modelCalls === 2) {
              return "The audit has one item left.";
            }
            if (modelCalls === 3) {
              expect(body).toContain("Advance the active goal");
              writeToolCall(response, "update_goal", { status: "complete" });
              return undefined;
            }
            expect(modelCalls).toBe(4);
            return "Finished the audit after Resume.";
          }
          return "Saved the audit checkpoint.";
        },
      });
      await runQaGatewayFixture(
        async () => {
          await fixture.start();
          const { key: sessionKey } = await fixture.client.request<{ key: string }>(
            "sessions.create",
            {
              agentId: "main",
            },
          );
          const target = { agentId: "main", sessionKey };
          const session = loadSessionEntry(target)!;
          const now = Date.now();
          const goalId = randomUUID();
          await replaceSessionEntry(target, {
            ...session,
            goal: {
              schemaVersion: 1,
              id: goalId,
              status: "active",
              objective: "Finish the audit.",
              createdAt: now,
              updatedAt: now,
              tokenStart: 0,
              tokensUsed: 0,
              continuationTurns: 0,
            },
          });
          const { id } = await fixture.client.request<{ id: string }>("cron.add", {
            name: "Audit follow-up",
            agentId: target.agentId,
            ...(rearm ? { deleteAfterRun: true } : {}),
            schedule: rearm
              ? { kind: "at", at: new Date(Date.now() + 1_000).toISOString() }
              : { kind: "every", everyMs: 86_400_000 },
            sessionTarget: "session:" + sessionKey,
            payload: {
              kind: "agentTurn",
              message: "Save the audit checkpoint.",
              toolsAllow: rearm ? [AUTOMATIONS_TOOL_NAME] : [],
            },
            delivery: { mode: "none" },
          });
          if (rearm) {
            const jobs = async () =>
              (
                await fixture.client.request<{ jobs: { id: string }[] }>("cron.list", {
                  includeDisabled: true,
                })
              ).jobs;
            // The timer runs the authored occurrence and its one rearm. No manual run can
            // compensate for a scheduler that never published or fired the new slot.
            await expect
              .poll(async () => (await jobs()).some((job) => job.id === id), { timeout: 45_000 })
              .toBe(false);
          } else {
            expect(
              await fixture.client.request(
                "cron.run",
                { id, mode: "force", waitTimeoutMs: 30_000 },
                { timeoutMs: 35_000 },
              ),
            ).toMatchObject({ enqueued: true });
          }
          const drain = await waitForGatewayActiveWork(30_000);
          expect(drain.drained, JSON.stringify(drain.snapshot.blockers)).toBe(true);
          expect(modelCalls).toBe(rearm ? 3 : 1);

          const history = await fixture.client.request<{ messages: unknown[] }>("chat.history", {
            sessionKey,
          });
          const transcript = JSON.stringify(history.messages);
          expect(transcript).toContain("Saved the audit checkpoint.");
          expect(transcript).not.toContain("cron delivery owner retired");
          expect(loadSessionEntry(target)?.goal).toMatchObject({
            id: goalId,
            status: "active",
            continuationTurns: 0,
          });
          if (!rearm) {
            resuming = true;
            const runId = randomUUID();
            expect(
              await fixture.client.request("sessions.goal.update", {
                ...target,
                sessionId: session.sessionId,
                goalId,
                action: "resume",
                operationId: runId,
                issuedAtMs: Date.now(),
              }),
            ).toMatchObject({ status: "started", runId, goalId });
            expect((await waitForGatewayActiveWork(30_000)).drained).toBe(true);
            expect(modelCalls).toBe(4);
            expect(loadSessionEntry(target)?.goal).toMatchObject({
              id: goalId,
              status: "complete",
              continuationTurns: 1,
            });
          }
          expect(fixture.errors).toEqual([]);
        },
        () => fixture.close(),
      );
    });
  },
);

it.each(["chat", "schedule"] as const)(
  "delivers detached exec from %s and continues the Goal only for chat",
  { timeout: 120_000 },
  async (source) => {
    await withOpenClawTestState(kernelGatewayTestStateOptions("cron-goal-exec"), async (state) => {
      const scheduled = source === "schedule";
      const target = { agentId: "main", sessionKey: "agent:main:dashboard:cron-goal-exec" };
      const releaseFile = state.statePath("release-exec");
      const message = "Check the audit from its " + source + ".";
      const completion = "DETACHED_AUDIT_RESULT";
      const job = makeCronJob({
        id: randomUUID(),
        agentId: target.agentId,
        sessionTarget: `session:${target.sessionKey}`,
        schedule: { kind: "every", everyMs: 86_400_000 },
        payload: { kind: "agentTurn", message, toolsAllow: ["exec", "process"] },
        delivery: { mode: "none" },
      });
      let calls = 0;
      const turns: string[] = [];
      const fixture = createChatFixture("cron-goal-exec", {
        configure: (config) => ({
          ...config,
          plugins: { slots: { memory: "none" } },
          tools: {
            profile: "coding",
            codeMode: false,
            toolSearch: false,
            exec: { host: "gateway", security: "full", ask: "off", notifyOnExit: true },
          },
          cron: { enabled: false, triggers: { enabled: false } },
        }),
        respond: async (body, _sessionId, response) => {
          if (body.includes("conversationLabelSource")) {
            return "Audit";
          }
          calls++;
          if (calls === 1) {
            expect(body.includes(message), "launch prompt").toBe(true);
            expect(body.includes('"name":"exec"'), "exec tool is available").toBe(true);
            writeToolCall(response, "exec", {
              command:
                "while [ ! -f '" + releaseFile + "' ]; do sleep 0.1; done; echo " + completion,
              yieldMs: 50,
              timeoutSeconds: 25,
            });
            return undefined;
          }
          if (calls === 2) {
            const input: { input: { type: string; output?: string }[] } = JSON.parse(body);
            const output = input.input.find((item) => item.type === "function_call_output")?.output;
            expect(output).toContain("Command still running");
            if (!scheduled) {
              // Make the wake pending before chat's terminal reply so it owns the next turn.
              await writeFile(releaseFile, "");
              const storePath = resolveSessionStorePathCore(
                getRuntimeConfig().session?.store,
                target,
              );
              await expect
                .poll(() => shouldWake(chatRef({ ...target, storePath })), { timeout: 10_000 })
                .toBe(true);
            }
            return "The command is in the background.";
          }
          if (calls === 3) {
            expect(body.includes("Exec completed"), "completion reached the model").toBe(true);
            expect(body.includes(completion), "completion includes the command output").toBe(true);
            turns.push("completion");
            return "Saved the command result.";
          }
          if (calls === 4) {
            expect(body.includes("Advance the active goal"), "Goal successor prompt").toBe(true);
            turns.push("goal");
            writeToolCall(response, "update_goal", { status: "complete" });
            return undefined;
          }
          expect(calls).toBe(5);
          return "Finished the audit.";
        },
      });
      await runQaGatewayFixture(
        async () => {
          await fixture.start();
          expect(
            await fixture.client.request("sessions.create", {
              agentId: target.agentId,
              key: target.sessionKey,
            }),
          ).toMatchObject({ key: target.sessionKey });
          const session = loadSessionEntry(target)!;
          const now = Date.now();
          await replaceSessionEntry(target, {
            ...session,
            goal: {
              schemaVersion: 1,
              id: randomUUID(),
              status: "active",
              objective: "Finish the audit.",
              createdAt: now,
              updatedAt: now,
              tokenStart: 0,
              tokensUsed: 0,
              continuationTurns: 0,
            },
          });
          if (scheduled) {
            // Exercise a persisted model-only schedule with no saved operator source.
            const store = await resolveCronJobsStorePathFromConfigAsync(getRuntimeConfig());
            await saveCronStore(store, { version: 1, jobs: [job] });
            expect(
              await fixture.client.request(
                "cron.run",
                { id: job.id, mode: "force", waitTimeoutMs: 30_000 },
                { timeoutMs: 35_000 },
              ),
            ).toMatchObject({ enqueued: true });
            expect(fixture.errors).toEqual([]);
            expect(calls).toBe(2);
            await writeFile(releaseFile, "");
          } else {
            await sendChatAndWait(fixture.client, target.sessionKey, message);
          }
          await expect
            .poll(
              () => {
                expect(fixture.errors).toEqual([]);
                return turns[0];
              },
              { timeout: 20_000 },
            )
            .toBe("completion");
          const drain = await waitForGatewayActiveWork(30_000, {
            onSnapshot: () => {
              expect(fixture.errors).toEqual([]);
              if (scheduled) {
                expect(turns).toEqual(["completion"]);
              }
            },
          });
          expect(drain.drained, JSON.stringify(drain.snapshot.blockers)).toBe(true);
          expect(fixture.errors).toEqual([]);
          expect(turns).toEqual(scheduled ? ["completion"] : ["completion", "goal"]);
          expect(loadSessionEntry(target)?.goal).toMatchObject(
            scheduled
              ? { status: "active", continuationTurns: 0 }
              : { status: "complete", continuationTurns: 1 },
          );
        },
        async () => {
          await writeFile(releaseFile, "");
          await fixture.close();
        },
      );
    });
  },
);
