import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { raceWithTimeoutResult } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { createDeferredCore } from "../shared/deferred.js";
import { deleteTestEnvValue, setTestEnvValue } from "../test-utils/env.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

// Real Gateway with the bundled Agent Guidance plugin; only model HTTP is synthetic.
// On a busy Gateway some turn is nearly always running. An edited guidance file
// must reach new turns on reload without waiting for those turns to finish.
it(
  "applies edited guidance to new turns while an earlier turn is still running",
  { timeout: 180_000 },
  async () => {
    const options = kernelGatewayTestStateOptions("agent-guidance-busy-reload");
    await withOpenClawTestState(options, async () => {
      const guidanceDir = await fs.mkdtemp(path.join(process.env.HOME!, "guidance-"));
      const file = path.join(guidanceDir, "shared.md");
      await fs.writeFile(file, "GUIDANCE-V1");
      const held = createDeferredCore();
      const release = createDeferredCore();
      const fixture = createChatFixture("agent-guidance-busy-reload", {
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
                  config: { directory: guidanceDir, agents: ["main"], append: ["shared.md"] },
                },
              },
            },
            tools: { profile: "minimal", codeMode: false, toolSearch: false },
            cron: { enabled: false, triggers: { enabled: false } },
          };
        },
        // Keep the "long task" turn at the model until the test releases it.
        respond: async (body) => {
          if (body.includes("long task")) {
            held.resolve();
            await release.promise;
          }
          return "Fixture reply complete.";
        },
      });
      const settle = (promise: Promise<unknown>, ms: number) =>
        raceWithTimeoutResult(
          promise.then(
            () => "ok",
            (error: unknown) => String(error),
          ),
          ms,
          `still waiting after ${ms} ms`,
        );

      await runQaGatewayFixture(
        async () => {
          await fixture.start();
          const busy = await fixture.client.request<{ key: string }>("sessions.create", {
            agentId: "main",
          });
          const running = await fixture.client.request<{ runId: string }>("chat.send", {
            sessionKey: busy.key,
            message: "long task",
            deliver: false,
            idempotencyKey: randomUUID(),
          });
          await held.promise;
          try {
            await fs.writeFile(file, "GUIDANCE-V2");
            const reload = await settle(
              fixture.client.request("plugins.reload", {
                plugins: [{ pluginId: "agent-guidance" }],
              }),
              15_000,
            );
            const fresh = await fixture.client.request<{ key: string }>("sessions.create", {
              agentId: "main",
            });
            const mark = fixture.requests.length;
            const chat = await settle(
              sendChatAndWait(fixture.client, fresh.key, "new turn"),
              15_000,
            );
            const prompt = fixture.requests.slice(mark).join("\n");
            const evidence = JSON.stringify({
              reload,
              chat,
              newTurnGuidance: prompt.includes("GUIDANCE-V2")
                ? "V2"
                : prompt.includes("GUIDANCE-V1")
                  ? "V1"
                  : "none",
            });
            if (process.env.OPENCLAW_E2E_PROOF_OUT) {
              await fs.appendFile(process.env.OPENCLAW_E2E_PROOF_OUT, `${evidence}\n`);
            }

            // The earlier turn is still at the model throughout these checks.
            expect(reload, evidence).toBe("ok");
            expect(chat, evidence).toBe("ok");
            expect(prompt, evidence).toContain("GUIDANCE-V2");
          } finally {
            release.resolve();
          }
          const done = await fixture.client.request<{ status: string }>(
            "agent.wait",
            { runId: running.runId, timeoutMs: 30_000 },
            { timeoutMs: 35_000 },
          );
          expect(done.status).toBe("ok");
          expect(fixture.errors).toEqual([]);
        },
        () => fixture.close(),
      );
    });
  },
);
