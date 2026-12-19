import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { nodeCommand } from "../agents/bash-tools.lifecycle.test-support.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { waitForTestChatRun } from "./test-helpers.e2e.js";

it(
  "can update the chat's progress card after a yielded command wakes it",
  { timeout: 90_000 },
  async () => {
    let workspace = "";
    let cardResult: string | undefined;
    let calls = 0;
    const fixture = createChatFixture("exec-wake", {
      configure: (config) => {
        workspace = config.agents?.defaults?.workspace ?? "";
        return {
          ...config,
          plugins: { slots: { memory: "none" } },
          tools: {
            allow: ["exec", "process", "progress_card"],
            codeMode: false,
            toolSearch: false,
            exec: { host: "gateway", security: "full", ask: "off", notifyOnExit: true },
          },
        };
      },
      respond: async (body, _session, response) => {
        if (!body.includes('"tools"') || body.includes("conversationLabelSource")) {
          return "Command progress";
        }
        switch (++calls) {
          case 1:
            writeToolCall(response, "exec", {
              command: nodeCommand(`const fs = require("node:fs");
              const timer = setInterval(() => {
                if (fs.existsSync("release")) { clearInterval(timer); console.log("job finished"); }
              }, 50);`),
              yieldMs: 10,
              timeoutSeconds: 30,
            });
            return undefined;
          case 2:
            expect(body).toContain("Command still running");
            return "Waiting for the job.";
          case 3:
            expect(body).toContain("Exec completed (");
            writeToolCall(response, "progress_card", { markdown: "Job complete" });
            return undefined;
          default: {
            const { input } = JSON.parse(body) as { input: { type: string; output?: string }[] };
            cardResult = input.findLast((item) => item.type === "function_call_output")?.output;
            return "Done.";
          }
        }
      },
    });
    await runQaGatewayFixture(
      async () => {
        await fixture.start();
        const { key: sessionKey } = await fixture.client.request<{ key: string }>(
          "sessions.create",
          { agentId: "main" },
        );
        await sendChatAndWait(fixture.client, sessionKey, "Run the job and update my card.");
        expect(workspace).toBeTruthy();
        await fs.writeFile(path.join(workspace, "release"), "");
        await expect.poll(() => cardResult ?? fixture.errors[0], { timeout: 20_000 }).toBeDefined();
        expect(cardResult).toContain("revision");
        expect(await fixture.client.request("progressCard.get", { sessionKey })).toMatchObject({
          card: { markdown: "Job complete" },
        });
      },
      () => fixture.close(),
    );
  },
);

it(
  "delivers an owed foreground exec result after its original chat.send fails",
  { timeout: 300_000 },
  async () => {
    let workspace = "";
    let launchedCommands = 0;
    let cleanupAttempts = 0;
    const wakeRuns: string[] = [];
    const failureFrames: Array<{ runId?: string; suppressErrorNotice?: boolean }> = [];
    let completionAttempts = 0;
    let sawRealExit = false;
    const result = "Foreground job finished (exit status 0).";
    const fixture = createChatFixture("failed-exec-wake", {
      onEvent: ({ event, payload }) => {
        if (event === "chat" && payload && typeof payload === "object" && "state" in payload) {
          const frame = payload as {
            state?: string;
            runId?: string;
            suppressErrorNotice?: boolean;
          };
          if (frame.state === "error") {
            failureFrames.push(frame);
          }
        }
        if (event !== "agent" || !payload || typeof payload !== "object") {
          return;
        }
        const frame = payload as { runId?: string; stream?: string; data?: { phase?: string } };
        if (frame.stream === "lifecycle" && frame.data?.phase === "start" && frame.runId) {
          if (!wakeRuns.includes(frame.runId)) {
            wakeRuns.push(frame.runId);
          }
        }
      },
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
        if (body.includes("conversationLabelSource")) {
          return "Foreground job";
        }
        if (body.includes(String.raw`\nAuxiliary cleanup finished`)) {
          cleanupAttempts += 1;
          expect(body).toContain("code 0");
          return "NO_REPLY";
        }
        if (body.includes("Exec completed (")) {
          sawRealExit = body.includes("Foreground job finished") && body.includes("code 0");
          return ++completionAttempts === 1 ? "NO_REPLY" : result;
        }
        if (!body.includes('"tools"')) {
          return "Foreground job";
        }
        if (launchedCommands < 2) {
          const command = ++launchedCommands;
          const release = command === 1 ? "release" : "release-cleanup";
          const output = command === 1 ? "Foreground job finished" : "Auxiliary cleanup finished";
          writeToolCall(response, "exec", {
            command: nodeCommand(
              `const fs = require("node:fs"); fs.appendFileSync("started", "${command}");` +
                `const timer = setInterval(() => { if (fs.existsSync("${release}")) {` +
                `clearInterval(timer); console.log("${output}"); } }, 50);`,
            ),
            yieldMs: 10,
            timeoutSeconds: 240,
          });
          return undefined;
        }
        response.destroy();
        return undefined;
      },
    });
    await runQaGatewayFixture(
      async () => {
        await fixture.start();
        const { key: sessionKey } = await fixture.client.request<{ key: string }>(
          "sessions.create",
          { agentId: "main" },
        );
        const accepted = await fixture.client.request<{ runId: string; status: string }>(
          "chat.send",
          {
            sessionKey,
            message:
              "Run the foreground job and its auxiliary cleanup command. Report the job result once; the cleanup finishing needs no separate reply.",
            deliver: false,
            idempotencyKey: randomUUID(),
          },
        );
        expect(accepted.status).toBe("started");
        const original = await waitForTestChatRun(
          fixture.client,
          accepted.runId,
          AbortSignal.timeout(180_000),
        );
        expect(original.status).toBe("error");
        expect(original).toHaveProperty("endedAt", expect.any(Number));
        await expect
          .poll(() => failureFrames.filter((frame) => frame.runId === accepted.runId))
          .toEqual([expect.objectContaining({ suppressErrorNotice: true })]);
        const pendingHistory = await fixture.client.request<{
          messages: Array<{ openclawRunError?: { runId?: string } }>;
        }>("chat.history", { sessionKey });
        expect(
          pendingHistory.messages.some(
            (message) => message.openclawRunError?.runId === accepted.runId,
          ),
        ).toBe(false);
        expect(await fs.readFile(path.join(workspace, "started"), "utf8")).toBe("12");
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
                  message.content?.some((item) => item.text?.includes(result)),
              );
            },
            { timeout: 20_000 },
          )
          .toBe(true);
        expect(sawRealExit).toBe(true);
        expect(completionAttempts).toBe(2);
        const firstWake = wakeRuns.find((id) => id !== accepted.runId);
        expect(firstWake).toBeDefined();
        const firstTerminal = await fixture.client.request<{
          status: string;
          terminalReply?: { disposition: string };
        }>("agent.wait", { runId: firstWake, timeoutMs: 20_000 }, { timeoutMs: 25_000 });
        expect(firstTerminal.status).toBe("ok");
        await fs.writeFile(path.join(workspace, "release-cleanup"), "");
        await expect.poll(() => cleanupAttempts, { timeout: 20_000 }).toBeGreaterThan(0);
        const secondWake = wakeRuns.find((id) => id !== accepted.runId && id !== firstWake);
        expect(secondWake).toBeDefined();
        const secondTerminal = await fixture.client.request<{
          status: string;
          terminalReply?: { disposition: string };
        }>("agent.wait", { runId: secondWake, timeoutMs: 20_000 }, { timeoutMs: 25_000 });
        expect(secondTerminal).toMatchObject({
          status: "ok",
          terminalReply: { disposition: "silent" },
        });
        expect(cleanupAttempts).toBe(1);
        expect(completionAttempts).toBe(2);
        expect(launchedCommands).toBe(2);
        expect(fixture.errors).toEqual([]);
        expect(await fs.readFile(path.join(workspace, "started"), "utf8")).toBe("12");
      },
      async () => {
        if (workspace) {
          await fs.writeFile(path.join(workspace, "release"), "");
          await fs.writeFile(path.join(workspace, "release-cleanup"), "");
        }
      },
      () => fixture.close(),
    );
  },
);
