import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { nodeCommand } from "../agents/bash-tools.lifecycle.test-support.js";
import { runEmbeddedAgent } from "../agents/embedded-agent.js";
import { readRunFailureNotice } from "../shared/run-failure-notice.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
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
  "leaves no failure notice when a skills edit lands while a command wake starts",
  { timeout: 90_000 },
  async () => {
    let workspace = "";
    const answer = "Job finished cleanly.";
    const fixture = createChatFixture("exec-wake-readmission", {
      configure: (config) => {
        workspace = config.agents?.defaults?.workspace ?? "";
        return {
          ...config,
          plugins: { slots: { memory: "none" } },
          tools: {
            allow: ["exec", "process"],
            codeMode: false,
            toolSearch: false,
            exec: { host: "gateway", security: "full", ask: "off", notifyOnExit: true },
          },
        };
      },
      respond: async (body, _session, response) => {
        if (!body.includes('"tools"') || body.includes("conversationLabelSource")) {
          return "Background job";
        }
        if (body.includes("Exec completed")) {
          return answer;
        }
        if (body.includes("Command still running")) {
          return "Waiting for the job.";
        }
        writeToolCall(response, "exec", {
          command: nodeCommand(`const fs = require("node:fs");
            const timer = setInterval(() => {
              if (fs.existsSync("release")) { clearInterval(timer); console.log("job finished"); }
            }, 50);`),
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
    await runQaGatewayFixture(
      async () => {
        await fixture.start();
        const { key: sessionKey } = await fixture.client.request<{ key: string }>(
          "sessions.create",
          { agentId: "main" },
        );
        // Prime the fixture's first config publication so it cannot coincide with the job's wake.
        const prime = await fixture.client.request<{ hash: string }>("config.get", {});
        await fixture.client.request("config.patch", {
          baseHash: prime.hash,
          raw: JSON.stringify({ logging: { level: "info" } }),
          response: "summary",
        });
        await sendChatAndWait(
          fixture.client,
          sessionKey,
          "Run the job and report when it finishes.",
        );
        expect(workspace).toBeTruthy();
        await fs.writeFile(path.join(workspace, "release"), "");
        await expect
          .poll(
            async () => {
              const history = await fixture.client.request<{
                messages: Array<{ role: string; content?: Array<{ text?: string }> }>;
              }>("chat.history", { sessionKey });
              return history.messages.some(
                (message) =>
                  message.role === "assistant" &&
                  message.content?.some((item) => item.text?.includes(answer)),
              );
            },
            { timeout: 30_000 },
          )
          .toBe(true);
        expect(patched).toBe(true);
        const wakeAttempts = runEmbeddedAgentMock.mock.calls.filter(([params]) =>
          params.prompt.includes("Exec completed"),
        );
        expect(wakeAttempts.length).toBe(2);
        const settled = await fixture.client.request<{ messages: unknown[] }>("chat.history", {
          sessionKey,
        });
        const visibleFailures = settled.messages.filter(
          (message) => readRunFailureNotice(message, { audience: "desktop" }) !== undefined,
        );
        expect(visibleFailures).toEqual([]);
        expect(fixture.errors).toEqual([]);
      },
      async () => {
        if (workspace) {
          await fs.writeFile(path.join(workspace, "release"), "");
        }
      },
      () => fixture.close(),
    );
  },
);
