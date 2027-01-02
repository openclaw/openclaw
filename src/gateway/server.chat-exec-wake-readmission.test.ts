import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { nodeCommand } from "../agents/bash-tools.lifecycle.test-support.js";
import * as embeddedAgentModule from "../agents/embedded-agent.js";
import { claimAgentRunContext, releaseAgentRunContext } from "../infra/agent-run-registry.js";
import {
  extractAssistantPhaseText,
  isSilentAssistantTranscriptMessage,
} from "../shared/chat-message-content.js";
import { readModelFallbackNotice } from "../shared/model-fallback-notice.js";
import { readRunFailureNotice } from "../shared/run-failure-notice.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";

it(
  "leaves no failure notice when a skills edit lands while a command wake starts",
  { timeout: 120_000 },
  async () => {
    let workspace = "";
    let calls = 0;
    let wakeStarts = 0;
    let patchedDuringWake = false;
    const failureFrames: Array<{ runId?: string; suppressErrorNotice?: boolean }> = [];
    const publishInitialSkillsWatchConfig = async () => {
      const initialConfig = await fixture.client.request<{ hash: string }>("config.get", {});
      await fixture.client.request("config.patch", {
        baseHash: initialConfig.hash,
        raw: JSON.stringify({ skills: { load: { watch: false } } }),
      });
    };
    const visibleAnswer = (value: unknown) => {
      const message =
        value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
      if (
        message?.role !== "assistant" ||
        message.display === false ||
        readModelFallbackNotice(message) ||
        readRunFailureNotice(message) !== undefined ||
        isSilentAssistantTranscriptMessage(message)
      ) {
        return undefined;
      }
      return extractAssistantPhaseText(message)?.trim() || undefined;
    };

    const fixture = createChatFixture("exec-wake-readmission", {
      onEvent: ({ event, payload }) => {
        if (event === "chat" && payload && typeof payload === "object" && "state" in payload) {
          const frame = payload as {
            state?: string;
            runId?: string;
            suppressErrorNotice?: boolean;
          };
          if (frame.state === "error") {
            failureFrames.push({
              runId: frame.runId,
              suppressErrorNotice: frame.suppressErrorNotice,
            });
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
        if (!body.includes('"tools"') || body.includes("conversationLabelSource")) {
          return "Wake readmission";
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
          default:
            expect(body).toContain("Exec completed (");
            return "Background job completed cleanly.";
        }
      },
    });

    const originalRunEmbeddedAgent = embeddedAgentModule.runEmbeddedAgent;
    const runSpy = vi
      .spyOn(embeddedAgentModule, "runEmbeddedAgent")
      .mockImplementation(async (params) => {
        if (params.prompt?.includes("Exec completed (")) {
          wakeStarts += 1;
          if (!patchedDuringWake) {
            patchedDuringWake = true;
            const current = await fixture.client.request<{ hash: string }>("config.get", {});
            await fixture.client.request("config.patch", {
              baseHash: current.hash,
              raw: JSON.stringify({ skills: { load: { watch: true } } }),
            });
          }
        }
        return await originalRunEmbeddedAgent(params);
      });

    try {
      await runQaGatewayFixture(
        async () => {
          await fixture.start();
          await publishInitialSkillsWatchConfig();

          const { key: sessionKey } = await fixture.client.request<{ key: string }>(
            "sessions.create",
            { agentId: "main" },
          );
          await sendChatAndWait(fixture.client, sessionKey, "Run the job and report back.");
          expect(workspace).toBeTruthy();
          await fs.writeFile(path.join(workspace, "release"), "");

          await expect
            .poll(
              async () => {
                const history = await fixture.client.request<{ messages: unknown[] }>(
                  "chat.history",
                  { sessionKey },
                );
                return history.messages.some(
                  (message) => visibleAnswer(message) === "Background job completed cleanly.",
                );
              },
              { timeout: 30_000 },
            )
            .toBe(true);

          expect(patchedDuringWake).toBe(true);
          expect(wakeStarts).toBe(2);
          expect(failureFrames).toEqual([{ runId: expect.any(String), suppressErrorNotice: true }]);

          const history = await fixture.client.request<{ messages: unknown[] }>("chat.history", {
            sessionKey,
          });
          expect(
            history.messages
              .map((message) => readRunFailureNotice(message, { audience: "desktop" }))
              .filter(Boolean),
          ).toEqual([]);
        },
        () => fixture.close(),
      );
    } finally {
      runSpy.mockRestore();
    }
  },
);

it(
  "keeps terminal failure notice visible when tools.deny config.patch hits a dedicated cron run command wake",
  { timeout: 120_000 },
  async () => {
    let workspace = "";
    let calls = 0;
    let wakeStarts = 0;
    let patchedDuringWake = false;
    const failureFrames: Array<Record<string, unknown>> = [];

    const fixture = createChatFixture("cron-exec-wake-config-refusal", {
      onEvent: ({ event, payload }) => {
        if (event === "chat" && payload && typeof payload === "object" && "state" in payload) {
          const frame = payload as Record<string, unknown>;
          if (frame.state === "error") {
            failureFrames.push(frame);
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
        if (!body.includes('"tools"') || body.includes("conversationLabelSource")) {
          return "Cron wake refusal";
        }
        switch (++calls) {
          case 1:
            writeToolCall(response, "exec", {
              command: nodeCommand(`const fs = require("node:fs");
              const timer = setInterval(() => {
                if (fs.existsSync("release-cron")) { clearInterval(timer); console.log("cron job finished"); }
              }, 50);`),
              yieldMs: 10,
              timeoutSeconds: 30,
            });
            return undefined;
          case 2:
            expect(body).toContain("Command still running");
            return "Waiting for the cron job.";
          default:
            return "Unexpected wake completion.";
        }
      },
    });

    const originalRunEmbeddedAgent = embeddedAgentModule.runEmbeddedAgent;
    const runSpy = vi
      .spyOn(embeddedAgentModule, "runEmbeddedAgent")
      .mockImplementation(async (params) => {
        if (params.prompt?.includes("Exec completed (")) {
          wakeStarts += 1;
          if (!patchedDuringWake) {
            patchedDuringWake = true;
            const current = await fixture.client.request<{ hash: string }>("config.get", {});
            await fixture.client.request("config.patch", {
              baseHash: current.hash,
              raw: JSON.stringify({ tools: { deny: ["exec"] } }),
            });
          }
        }
        return await originalRunEmbeddedAgent(params);
      });

    try {
      await runQaGatewayFixture(
        async () => {
          await fixture.start();
          const cronRunSessionKey = "agent:main:cron:job-1:run:run-1";
          const { key: sessionKey } = await fixture.client.request<{ key: string }>(
            "sessions.create",
            { agentId: "main", key: cronRunSessionKey },
          );
          await sendChatAndWait(fixture.client, sessionKey, "Run the cron job and report back.");
          expect(workspace).toBeTruthy();
          const cronClaim = claimAgentRunContext(
            "cron-run-context",
            {
              sessionKey,
              agentId: "main",
              cronRunsByJobId: new Map([["job-1", { nextCheckEnabled: false }]]),
            },
            { trackOwner: true },
          );
          try {
            await fs.writeFile(path.join(workspace, "release-cron"), "");

            await expect.poll(() => failureFrames.length, { timeout: 30_000 }).toBeGreaterThan(0);

            expect(patchedDuringWake).toBe(true);
            expect(wakeStarts).toBe(1);
            expect(failureFrames).toHaveLength(1);
            expect(failureFrames[0]).toMatchObject({
              sessionKey,
              state: "error",
              errorMessage: "Session event configuration changed; inspect the run before retrying",
            });
            expect(failureFrames[0]).not.toHaveProperty("suppressErrorNotice");
          } finally {
            releaseAgentRunContext("cron-run-context", cronClaim);
          }
        },
        () => fixture.close(),
      );
    } finally {
      runSpy.mockRestore();
    }
  },
);
