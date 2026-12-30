import { createServer } from "node:http";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { nodeCommand } from "../agents/bash-tools.lifecycle.test-support.js";
import { runEmbeddedAgent } from "../agents/embedded-agent.js";
import { deleteTestEnvValue } from "../test-utils/env.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";

const runner = vi.hoisted(() => ({
  real: null as null | typeof import("../agents/embedded-agent-runner/run.js").runEmbeddedAgent,
}));

// mock-isolation: Pass the real runner through; only the wake's first call detours to save a config
// patch before the real run starts, so the real admission, error settlement and notice path stay live.
vi.mock("../agents/embedded-agent-runner/run.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/embedded-agent-runner/run.js")>();
  runner.real = actual.runEmbeddedAgent;
  return { ...actual, runEmbeddedAgent: vi.fn(actual.runEmbeddedAgent) };
});

const runEmbeddedAgentMock = vi.mocked(runEmbeddedAgent);

it(
  "keeps the failure visible when a tools edit terminally refuses a saved cron command result",
  { timeout: 120_000 },
  async () => {
    let jobId = "";
    const errorFrames: Array<Record<string, unknown>> = [];
    // A webhook delivery keeps exec exit notices armed; delivery mode "none" disarms them.
    const receiver = createServer((incoming, response) => {
      incoming.resume();
      incoming.on("end", () => response.writeHead(200).end("ok"));
    });
    await new Promise<void>((resolve) => {
      receiver.listen(0, "127.0.0.1", resolve);
    });
    const address = receiver.address();
    const webhookUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/cron`;
    const fixture = createChatFixture("exec-wake-cron-terminal", {
      configure: (config) => {
        deleteTestEnvValue("OPENCLAW_SKIP_CRON");
        return {
          ...config,
          agents: { ...config.agents, entries: { main: {} } },
          plugins: { slots: { memory: "none" } },
          cron: {
            enabled: true,
            triggers: { enabled: false },
            webhookSsrfPolicy: { allowedHostnames: ["127.0.0.1"] },
          },
          tools: {
            allow: ["exec", "process"],
            codeMode: false,
            toolSearch: false,
            exec: { host: "gateway", security: "full", ask: "off", notifyOnExit: true },
          },
        };
      },
      onEvent: ({ event, payload }) => {
        const value = payload as Record<string, unknown> | undefined;
        if (
          event === "chat" &&
          value?.state === "error" &&
          jobId !== "" &&
          String(value.sessionKey).includes(`:cron:${jobId}:`)
        ) {
          errorFrames.push(value);
        }
      },
      respond: async (body, _session, response) => {
        if (!body.includes('"tools"') || body.includes("conversationLabelSource")) {
          return "Background job";
        }
        if (body.includes("Exec completed")) {
          return "Job finished cleanly.";
        }
        if (body.includes("Command still running")) {
          // Hold the turn open so the command exit is saved while the run is still active.
          await new Promise((resolve) => {
            setTimeout(resolve, 1_500);
          });
          return "Waiting for the job.";
        }
        writeToolCall(response, "exec", {
          command: nodeCommand('console.log("job finished");'),
          yieldMs: 10,
          timeoutSeconds: 30,
        });
        return undefined;
      },
    });
    const real = expectDefined(runner.real, "real embedded runner");
    let patched = false;
    runEmbeddedAgentMock.mockImplementation(async (params) => {
      if (!patched && params.prompt.includes("Exec completed")) {
        patched = true;
        const { hash } = await fixture.client.request<{ hash: string }>("config.get", {});
        await fixture.client.request("config.patch", {
          baseHash: hash,
          raw: JSON.stringify({ tools: { deny: ["exec"] } }),
          response: "summary",
        });
      }
      return real(params);
    });
    const primeFirstConfigPublication = async () => {
      const prime = await fixture.client.request<{ hash: string }>("config.get", {});
      await fixture.client.request("config.patch", {
        baseHash: prime.hash,
        raw: JSON.stringify({ logging: { level: "info" } }),
        response: "summary",
      });
    };
    await runQaGatewayFixture(
      async () => {
        try {
          await fixture.start();
          await primeFirstConfigPublication();
          const job = await fixture.client.request<{ id: string }>("cron.add", {
            name: "Saved result tools edit",
            agentId: "main",
            schedule: { kind: "every", everyMs: 86_400_000 },
            sessionTarget: "isolated",
            wakeMode: "now",
            delivery: { mode: "webhook", to: webhookUrl, bestEffort: true },
            payload: {
              kind: "agentTurn",
              message: "Run the cron job and report when it finishes.",
            },
          });
          jobId = job.id;
          await fixture.client.request("cron.run", { id: jobId, mode: "force" });
          await expect
            .poll(() => errorFrames.length, { timeout: 45_000, interval: 500 })
            .toBeGreaterThanOrEqual(1);
          expect(patched).toBe(true);
          const wakeAttempts = runEmbeddedAgentMock.mock.calls.filter(([params]) =>
            params.prompt.includes("Exec completed"),
          );
          expect(wakeAttempts.length).toBe(1);
          const frame = errorFrames[0]!;
          expect(frame.suppressErrorNotice).not.toBe(true);
          expect(String(frame.errorMessage)).toContain("configuration changed");
          let runId: string | undefined;
          for (let i = 0; i < 60 && !runId; i += 1) {
            const runs = await fixture.client.request<{
              entries: Array<{ runId?: string }>;
            }>("cron.runs", { id: jobId, limit: 5 });
            runId = runs.entries.find((entry) => entry.runId)?.runId;
            if (!runId) {
              await new Promise((resolve) => {
                setTimeout(resolve, 250);
              });
            }
          }
          expectDefined(runId, "cron run id");
          const history = await fixture.client.request<{
            messages: Array<{ role: string; content?: unknown }>;
          }>("cron.history", { id: jobId, runId });
          expect(JSON.stringify(history.messages)).toContain("Waiting for the job.");
          expect(JSON.stringify(history.messages)).not.toContain("Job finished cleanly.");
          expect(fixture.errors).toEqual([]);
        } finally {
          await new Promise<void>((resolve) => {
            receiver.close(() => resolve());
          });
        }
      },
      async () => {},
      () => fixture.close(),
    );
  },
);
