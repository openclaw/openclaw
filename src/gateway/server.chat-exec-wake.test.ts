import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, onTestFinished, vi } from "vitest";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { nodeCommand } from "../agents/bash-tools.lifecycle.test-support.js";
import {
  onTrustedInternalDiagnosticEvent,
  waitForDiagnosticEventsDrained,
} from "../infra/diagnostic-events.js";
import type { DiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import { registerDiagnosticTracePropagationBridge } from "../infra/diagnostic-trace-propagation.js";
import * as wakeOwner from "../sessions/wake.js";
import {
  extractAssistantPhaseText,
  isSilentAssistantTranscriptMessage,
} from "../shared/chat-message-content.js";
import { readModelFallbackNotice } from "../shared/model-fallback-notice.js";
import { readProviderRunFailurePresentation } from "../shared/provider-run-failure-presentation.js";
import { readRunFailureNotice } from "../shared/run-failure-notice.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { waitForTestChatRun } from "./test-helpers.e2e.js";
import { buildOpenAiResponsesTestModel } from "./test-openai-responses-model.js";

it.for(["completed", "interrupted", "replayed"] as const)(
  "updates the chat's progress card when a yielded command wakes it (%s)",
  { timeout: 90_000 },
  async (outcome) => {
    let workspace = "";
    let cardResult: string | undefined;
    let calls = 0;
    const fixture = createChatFixture("exec-wake", {
      configure: (config) => {
        workspace = config.agents?.defaults?.workspace ?? "";
        return {
          ...config,
          plugins: { slots: { memory: "none" } },
          diagnostics: { enabled: true },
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
            expect(body).toContain(
              outcome === "completed"
                ? "Exec completed ("
                : "was stopped when the Gateway shut down",
            );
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
        let launch: DiagnosticTraceContext | undefined;
        let wake: DiagnosticTraceContext | undefined;
        let dispatch: DiagnosticTraceContext | undefined;
        let harness: DiagnosticTraceContext | undefined;
        let link: string | undefined;
        const traceId = "a".repeat(32);
        onTestFinished(
          registerDiagnosticTracePropagationBridge({
            resolveTraceContext(trace, purpose) {
              return purpose === "restart"
                ? { traceId, spanId: trace.spanId, traceFlags: "01", exportEligible: true }
                : undefined;
            },
          }),
        );
        onTestFinished(
          onTrustedInternalDiagnosticEvent(
            (event, _metadata, data) => {
              if (event.type === "tool.execution.started" && event.toolName === "exec") {
                launch = event.trace;
              } else if (
                event.type === "message.dispatch.started" &&
                launch &&
                event.sessionKey === sessionKey
              ) {
                dispatch = event.trace;
              } else if (event.type === "harness.run.started" && event.trigger === "event") {
                harness = event.trace;
                link = data.restartTraceparent;
              } else if (event.type === "run.started" && event.trigger === "event") {
                wake = event.trace;
              }
            },
            {
              include: [
                "tool.execution.started",
                "message.dispatch.started",
                "harness.run.started",
                "run.started",
              ],
            },
          ),
        );
        await sendChatAndWait(fixture.client, sessionKey, "Run the job and update my card.");
        expect(workspace).toBeTruthy();
        if (outcome === "completed") {
          await fs.writeFile(path.join(workspace, "release"), "");
        } else {
          if (outcome === "replayed") {
            using held = vi.spyOn(wakeOwner, "wakeForOwed").mockReturnValue({
              withdraw: () => false,
              settled: Promise.resolve(false),
            });
            await fixture.restart();
            await expect.poll(() => held.mock.calls[0]?.[0].owed.text).toContain("was stopped");
          }
          await fixture.restart();
        }
        await expect.poll(() => cardResult ?? fixture.errors[0], { timeout: 20_000 }).toBeDefined();
        expect(cardResult).toContain("revision");
        await waitForDiagnosticEventsDrained();
        const parent = expectDefined(launch, "exec tool span");
        const run = expectDefined(wake, "event run span");
        const spanId = expectDefined(parent.spanId, "exec tool span ID");
        expect(await fixture.client.request("progressCard.get", { sessionKey })).toMatchObject({
          card: { markdown: "Job complete" },
        });
        if (outcome !== "completed") {
          expect(link).toBe(`00-${traceId}-${spanId}-01`);
          expect(run.traceId).not.toBe(parent.traceId);
          return;
        }
        expect(link).toBeUndefined();
        const notice = expectDefined(dispatch, "exit dispatch span");
        expect(notice).toMatchObject({
          traceId: parent.traceId,
          parentSpanId: spanId,
        });
        expect(notice.spanId).not.toBe(parent.spanId);
        expect(harness).toMatchObject({
          traceId: parent.traceId,
          parentSpanId: expectDefined(notice.spanId, "exit dispatch ID"),
          spanId: expectDefined(run.parentSpanId, "event run parent"),
        });
        expect(run.traceId).toBe(parent.traceId);
      },
      () => fixture.close(),
    );
  },
);

for (const failure of ["connection", "billing", "empty"] as const) {
  it(
    failure === "connection"
      ? "delivers an owed foreground exec result after its original chat.send fails"
      : failure === "billing"
        ? "keeps selected billing visible with an owed foreground exec result"
        : "delivers an owed exec result without a premature missing-answer notice",
    { timeout: 300_000 },
    async () => {
      let workspace = "";
      let launchedCommands = 0;
      const billingModelId = "billing-fallback";
      let primaryFailures = 0;
      let billingFailures = 0;
      let emptyResponses = 0;
      let cleanupAttempts = 0;
      const wakeRuns: string[] = [];
      const failureFrames: Array<{ runId?: string; suppressErrorNotice?: boolean }> = [];
      const finalFrames: Array<{ runId?: string; message?: unknown }> = [];
      const visibleAnswer = (value: unknown) => {
        const message = asNullableRecord(value);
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
              message?: unknown;
            };
            if (frame.state === "final") {
              finalFrames.push({ runId: frame.runId, message: frame.message });
            }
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
        configure: (config, model) => {
          workspace = config.agents?.defaults?.workspace ?? "";
          if (failure === "billing") {
            const defaults = expectDefined(config.agents?.defaults, "fixture agent defaults");
            const fallbackRef = model.providerId + "/" + billingModelId;
            defaults.model = { primary: model.modelRef, fallbacks: [fallbackRef] };
            defaults.models = {
              ...defaults.models,
              [fallbackRef]: expectDefined(
                defaults.models?.[model.modelRef],
                "fixture model transport",
              ),
            };
            model.config.models.push(buildOpenAiResponsesTestModel(billingModelId));
          }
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
          if (failure === "empty" && launchedCommands === 2) {
            expect(++emptyResponses).toBeLessThanOrEqual(3);
            return "";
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
          if (
            failure === "billing" &&
            asNullableRecord(JSON.parse(body))?.model === billingModelId
          ) {
            billingFailures += 1;
            response.writeHead(402, { "content-type": "application/json" });
            response.end(JSON.stringify({ error: { message: "Insufficient credits." } }));
            return undefined;
          }
          primaryFailures += 1;
          if (failure === "billing") {
            response.writeHead(429, { "content-type": "application/json", "retry-after": "600" });
            response.end(JSON.stringify({ error: { message: "Rate limit exceeded." } }));
          } else {
            response.destroy();
          }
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
          if (failure === "empty") {
            expect(original).toHaveProperty("terminalReply.disposition", "empty");
          } else {
            expect(primaryFailures).toBeGreaterThan(0);
          }
          if (failure !== "billing") {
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
          } else {
            expect(billingFailures).toBeGreaterThan(0);
            await expect
              .poll(() => failureFrames.filter((frame) => frame.runId === accepted.runId).length)
              .toBe(1);
            expect(
              failureFrames.find((frame) => frame.runId === accepted.runId)?.suppressErrorNotice,
            ).not.toBe(true);
            const readFailure = async () => {
              const history = await fixture.client.request<{ messages: unknown[] }>(
                "chat.history",
                { sessionKey },
              );
              return history.messages
                .map((message) => readRunFailureNotice(message, { audience: "desktop" }))
                .find((notice) => notice?.runId === accepted.runId);
            };
            await expect.poll(readFailure).toMatchObject({
              cause: { model: billingModelId, failoverReason: "billing" },
            });
            const notice = expectDefined(await readFailure(), "visible selected billing notice");
            expect(notice.summary).toMatch(/billing|credit|payment|balance|paid/i);
            expect(readProviderRunFailurePresentation(notice.cause)?.recoveries).toContain(
              "choose_model",
            );
          }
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
          await expect
            .poll(
              () =>
                [firstWake, secondWake].every((runId) =>
                  finalFrames.some((frame) => frame.runId === runId),
                ),
              { timeout: 20_000 },
            )
            .toBe(true);
          const publishedAnswers = finalFrames
            .filter(
              (frame) =>
                frame.runId === accepted.runId ||
                frame.runId === firstWake ||
                frame.runId === secondWake,
            )
            .flatMap((frame) => {
              const text = visibleAnswer(frame.message);
              return text ? [text] : [];
            });
          expect(publishedAnswers).toEqual([result]);
          const settledHistory = await fixture.client.request<{ messages: unknown[] }>(
            "chat.history",
            { sessionKey },
          );
          const savedAnswers = settledHistory.messages.flatMap((message) => {
            const text = visibleAnswer(message);
            return text ? [text] : [];
          });
          expect(savedAnswers).toEqual([result]);
          if (failure !== "billing") {
            expect(
              settledHistory.messages.some(
                (message) =>
                  asNullableRecord(message)?.display !== false &&
                  readRunFailureNotice(message) !== undefined,
              ),
            ).toBe(false);
            expect(failureFrames.filter((frame) => frame.suppressErrorNotice !== true)).toEqual([]);
          }
          expect(
            failureFrames.filter(
              (frame) =>
                (frame.runId === firstWake || frame.runId === secondWake) &&
                frame.suppressErrorNotice !== true,
            ),
          ).toEqual([]);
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
}
