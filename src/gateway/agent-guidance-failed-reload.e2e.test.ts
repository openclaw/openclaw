import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { createDeferredCore } from "../shared/deferred.js";
import { deleteTestEnvValue, setTestEnvValue } from "../test-utils/env.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

type CronRun = { status?: string; error?: string };

// Real Gateway with the bundled Agent Guidance plugin; only model HTTP is synthetic.
// A reload whose instruction file is now oversized must leave the loaded snapshot
// serving chat and scheduled turns, and a corrected-file reload must replace it.
it(
  "keeps serving loaded guidance after a reload whose files fail, then applies the fix",
  { timeout: 180_000 },
  async ({ signal }) => {
    const options = kernelGatewayTestStateOptions("agent-guidance-failed-reload");
    await withOpenClawTestState(options, async () => {
      const guidanceDir = await fs.mkdtemp(path.join(process.env.HOME!, "guidance-"));
      const write = (name: string, text: string) =>
        fs.writeFile(path.join(guidanceDir, name), text);
      await write("first.md", "GUIDANCE-FIRST-V1");
      await write("second.md", "GUIDANCE-SECOND-V1");
      let jobId = "";
      let finished = createDeferredCore();
      const fixture = createChatFixture("agent-guidance-failed-reload", {
        configure: (config) => {
          // The temp home disables bundled plugins; load this checkout's Agent Guidance.
          setTestEnvValue("OPENCLAW_BUNDLED_PLUGINS_DIR", path.resolve("extensions"));
          deleteTestEnvValue("OPENCLAW_DISABLE_BUNDLED_PLUGINS");
          return {
            ...config,
            agents: { ...config.agents, entries: { main: {} } },
            plugins: {
              enabled: true,
              allow: ["agent-guidance"],
              slots: { memory: "none" },
              entries: {
                "agent-guidance": {
                  enabled: true,
                  config: {
                    directory: guidanceDir,
                    agents: ["main"],
                    append: ["first.md", "second.md"],
                  },
                },
              },
            },
            tools: { profile: "minimal", codeMode: false, toolSearch: false },
            cron: { enabled: false, triggers: { enabled: false } },
          };
        },
        onEvent: ({ event, payload }) => {
          const value = asOptionalRecord(payload);
          if (event === "cron" && value?.action === "finished" && value.jobId === jobId) {
            finished.resolve();
          }
        },
      });
      const lastPrompt = () => fixture.requests.at(-1) ?? "";
      // Model requests sent since a mark; empty when a turn never reached the model.
      const promptsSince = (mark: number) => fixture.requests.slice(mark).join("\n");
      const reload = () =>
        fixture.client
          .request("plugins.reload", { plugins: [{ pluginId: "agent-guidance" }] })
          .then(
            () => "ok",
            (error: unknown) => String(error),
          );
      const runCron = async () => {
        finished = createDeferredCore();
        const job = await fixture.client.request<{ id: string }>("cron.add", {
          name: "Guidance during failed reload",
          agentId: "main",
          schedule: { kind: "every", everyMs: 86_400_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          delivery: { mode: "none" },
          payload: { kind: "agentTurn", message: "scheduled check", toolsAllow: [] },
        });
        jobId = job.id;
        await fixture.client.request("cron.run", { id: jobId, mode: "force" });
        await withinTest(finished.promise, signal);
        return (
          await fixture.client.request<{ entries: CronRun[] }>("cron.runs", {
            id: jobId,
            limit: 1,
          })
        ).entries[0];
      };

      await runQaGatewayFixture(
        async () => {
          await fixture.start();
          const { key } = await fixture.client.request<{ key: string }>("sessions.create", {
            agentId: "main",
          });
          await sendChatAndWait(fixture.client, key, "before");
          expect(lastPrompt()).toContain("GUIDANCE-SECOND-V1");

          // Grow one file past the plugin's 16 KiB limit and reload.
          await write("second.md", "x".repeat(21_000));
          const failed = await reload();
          let mark = fixture.requests.length;
          const run = await runCron();
          const cronPrompt = promptsSince(mark);
          mark = fixture.requests.length;
          const chat = await fixture.client.request<{ runId: string }>("chat.send", {
            sessionKey: key,
            message: "after failed reload",
            deliver: false,
            idempotencyKey: randomUUID(),
          });
          const chatResult = await fixture.client.request<{ status: string; error?: string }>(
            "agent.wait",
            { runId: chat.runId, timeoutMs: 30_000 },
            { timeoutMs: 35_000 },
          );
          const chatPrompt = promptsSince(mark);
          const evidence = JSON.stringify({
            failed,
            cron: { status: run?.status, error: run?.error },
            chat: chatResult,
            reachedModel: { cron: cronPrompt !== "", chat: chatPrompt !== "" },
          });
          if (process.env.OPENCLAW_E2E_PROOF_OUT) {
            await fs.appendFile(process.env.OPENCLAW_E2E_PROOF_OUT, `${evidence}\n`);
          }

          expect(failed, evidence).toContain("instruction file 2 could not be loaded");
          expect(failed, evidence).not.toContain("could not be restored");
          // A scheduled turn admitted right after the failure dispatches with the kept snapshot.
          expect(run, evidence).toMatchObject({ status: "ok" });
          expect(cronPrompt, evidence).toContain("GUIDANCE-SECOND-V1");
          expect(chatResult.status, evidence).toBe("ok");
          expect(chatPrompt, evidence).toContain("GUIDANCE-SECOND-V1");

          await write("second.md", "GUIDANCE-SECOND-V2");
          expect(await reload()).toBe("ok");
          // A new chat, so no earlier turn's prompt carries the old snapshot.
          const fresh = await fixture.client.request<{ key: string }>("sessions.create", {
            agentId: "main",
          });
          await sendChatAndWait(fixture.client, fresh.key, "after fix");
          expect(lastPrompt()).toContain("GUIDANCE-SECOND-V2");
          expect(lastPrompt()).not.toContain("GUIDANCE-SECOND-V1");
          expect(fixture.errors).toEqual([]);
        },
        () => fixture.close(),
      );
    });
  },
);
