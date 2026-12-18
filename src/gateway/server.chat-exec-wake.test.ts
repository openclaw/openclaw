import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { nodeCommand } from "../agents/bash-tools.lifecycle.test-support.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";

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
  { timeout: 120_000 },
  async () => {
    let workspace = "";
    let sentToolCall = false;
    let completionAttempts = 0;
    let sawRealExit = false;
    const result = "Foreground job finished (exit status 0).";
    const fixture = createChatFixture("failed-exec-wake", {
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
        if (body.includes("Exec completed (")) {
          sawRealExit = body.includes("Foreground job finished") && body.includes("code 0");
          return ++completionAttempts === 1 ? "NO_REPLY" : result;
        }
        if (!body.includes('"tools"')) {
          return "Foreground job";
        }
        if (!sentToolCall) {
          sentToolCall = true;
          writeToolCall(response, "exec", {
            command: nodeCommand(
              'const fs = require("node:fs"); fs.appendFileSync("started", "1");' +
                'const timer = setInterval(() => { if (fs.existsSync("release")) {' +
                'clearInterval(timer); console.log("Foreground job finished"); } }, 50);',
            ),
            yieldMs: 10,
            timeoutSeconds: 90,
          });
          return undefined;
        }
        response
          .writeHead(418, { "content-type": "application/json" })
          .end(JSON.stringify({ error: { message: "Fixture rejected this request." } }));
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
            message: "Run the foreground job and report the result.",
            deliver: false,
            idempotencyKey: randomUUID(),
          },
        );
        expect(accepted.status).toBe("started");
        const original = await fixture.client.request<{ status: string; endedAt?: number }>(
          "agent.wait",
          { runId: accepted.runId, timeoutMs: 60_000 },
          { timeoutMs: 65_000 },
        );
        expect(original.status).toBe("error");
        expect(original.endedAt).toEqual(expect.any(Number));
        expect(await fs.readFile(path.join(workspace, "started"), "utf8")).toBe("1");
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
        expect(fixture.errors).toEqual([]);
        expect(await fs.readFile(path.join(workspace, "started"), "utf8")).toBe("1");
      },
      () => fixture.close(),
    );
  },
);
