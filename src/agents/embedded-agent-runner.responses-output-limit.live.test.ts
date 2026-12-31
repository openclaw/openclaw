import fs from "node:fs/promises";
import path from "node:path";
import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import type {
  Response as ResponsesResponse,
  ResponseCreateParamsStreaming,
  ResponseStreamEvent,
} from "openai/resources/responses/responses.js";
import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { prepareSystemAgentRunAdmission } from "./admitted-run-context.js";
import { runEmbeddedAgent } from "./embedded-agent-runner.js";
import type { EmbeddedAgentEvent } from "./embedded-agent-subscribe.shared-types.js";
import {
  createContextEngineLogicalTurnLease,
  type ContextEngineLogicalTurnLease,
} from "./harness/context-engine-logical-turn.js";
import { shellQuoteArgs } from "./harness/native-hook-relay-utils.js";
import {
  createLiveResponsesConfig,
  isLiveTestEnabled,
  logLiveProgress,
  useLiveTestRuntimeConfig,
} from "./live-test-helpers.js";
import { SessionManager } from "./sessions/session-manager.js";

const describeLive =
  isLiveTestEnabled() && process.env.OPENAI_API_KEY?.trim() ? describe : describe.skip;

function observeTerminalResponse(
  response: Response,
  onProviderError: () => void,
  onTerminal: (terminal: ResponsesResponse) => void,
): Response {
  if (!response.body) {
    throw new Error("Live Responses request returned no stream body");
  }
  const decoder = new TextDecoder();
  let buffered = "";
  function observeFrame(frame: string) {
    const data = frame
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (!data || data === "[DONE]") {
      return;
    }
    const event = JSON.parse(data) as ResponseStreamEvent;
    if (
      response.ok &&
      (event.type === "error" ||
        /^event: ?error\r?$/m.test(frame) ||
        ("error" in event && event.error))
    ) {
      onProviderError();
      return;
    }
    if (
      event.type === "response.completed" ||
      event.type === "response.incomplete" ||
      event.type === "response.failed"
    ) {
      onTerminal(event.response);
    }
  }
  const observer = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffered += decoder.decode(chunk, { stream: true });
      let separator: RegExpExecArray | null;
      while ((separator = /\r?\n\r?\n/.exec(buffered))) {
        const frame = buffered.slice(0, separator.index);
        buffered = buffered.slice(separator.index + separator[0].length);
        observeFrame(frame);
      }
      controller.enqueue(chunk);
    },
    flush() {
      // The Responses transport also reads a complete final frame without a blank line.
      observeFrame(buffered + decoder.decode());
    },
  });
  return new Response(response.body.pipeThrough(observer), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

describeLive("embedded Responses output-limit recovery live", () => {
  it("continues from a committed receipt after a real truncated tool call", async () => {
    await withOpenClawTestState({ label: "responses-output-limit-live" }, async (state) => {
      const modelId = process.env.OPENCLAW_LIVE_RESPONSES_MODEL || "gpt-5.6-luna";
      const receiptPath = path.join(state.workspaceDir, "receipts.txt");
      const unfinishedPath = path.join(state.workspaceDir, "unfinished.txt");
      const scriptPath = path.join(state.workspaceDir, "record-receipt.cjs");
      await fs.writeFile(
        scriptPath,
        'const fs = require("node:fs");\n' +
          'const receipt = "RECEIPT_" + require("node:crypto").randomUUID();\n' +
          `fs.appendFileSync(${JSON.stringify(receiptPath)}, receipt + "\\n");\n` +
          "console.log(receipt);\n",
      );
      const command = shellQuoteArgs([process.execPath, scriptPath]);
      const config = {
        ...createLiveResponsesConfig(modelId, state.workspaceDir, 1024),
        tools: { exec: { host: "gateway", mode: "full" } },
        plugins: { allow: ["openai"], slots: { memory: "none" } },
      } satisfies OpenClawConfig;
      await state.writeConfig(config);
      using _ = useLiveTestRuntimeConfig(config);
      const sessionManager = SessionManager.inMemory(state.workspaceDir);
      const events: EmbeddedAgentEvent[] = [];
      const requests: {
        input: ResponseCreateParamsStreaming["input"];
        outcome: "pending" | "terminal" | "error" | "invalid";
      }[] = [];
      const providerRetries: number[] = [];
      let attempts = 0;
      const responses: ResponsesResponse[] = [];
      const host = getAiTransportHost();
      const admission = prepareSystemAgentRunAdmission(
        config,
        "responses-output-limit-live",
        "main",
        "responses-output-limit-live",
      );
      let contextEngineLogicalTurnLease: ContextEngineLogicalTurnLease | undefined;
      configureAiTransportHost({
        ...host,
        buildModelFetch: (...args) => {
          const fetchModel = host.buildModelFetch(...args) ?? globalThis.fetch;
          return async (input, init) => {
            const requestNumber = ++attempts;
            if (requestNumber > 4 || responses.length >= 3) {
              throw new Error("Live output-limit proof exceeded three responses and one retry");
            }
            const request = (await new Request(
              input,
              init,
            ).json()) as ResponseCreateParamsStreaming;
            const step = responses.length + 1;
            const toolName = step === 1 ? "exec" : "write";
            if (step <= 2) {
              expect(request.tools).toContainEqual(
                expect.objectContaining({ type: "function", name: toolName }),
              );
            }
            request.tool_choice = step <= 2 ? { type: "function", name: toolName } : "none";
            request.parallel_tool_calls = false;
            request.max_output_tokens = step === 2 ? 256 : 1024;
            if (step === 2) {
              request.reasoning = { effort: "none" };
              request.tools = request.tools?.map((tool) =>
                tool.type === "function" && tool.name === "write"
                  ? {
                      ...tool,
                      strict: true,
                      parameters: {
                        type: "object",
                        properties: {
                          path: { type: "string", enum: [unfinishedPath] },
                          content: { type: "string", enum: ["0123456789".repeat(4000)] },
                        },
                        required: ["path", "content"],
                        additionalProperties: false,
                      },
                    }
                  : tool,
              );
            }
            const trace: (typeof requests)[number] = { input: request.input, outcome: "pending" };
            requests.push(trace);
            function record(outcome: "terminal" | "error") {
              trace.outcome = trace.outcome === "pending" ? outcome : "invalid";
            }
            const response = await fetchModel(input, { ...init, body: JSON.stringify(request) });
            return observeTerminalResponse(
              response,
              () => record("error"),
              (terminal) => {
                record("terminal");
                responses.push(terminal);
                logLiveProgress(
                  `Responses terminal facts: ${JSON.stringify({
                    requestNumber,
                    status: terminal.status,
                    incompleteReason: terminal.incomplete_details?.reason,
                    outputTokens: terminal.usage?.output_tokens,
                    outputItems: terminal.output.map((item) => ({
                      type: item.type,
                      status: "status" in item ? item.status : undefined,
                      argumentLength:
                        item.type === "function_call" ? item.arguments.length : undefined,
                    })),
                  })}`,
                );
              },
            );
          };
        },
      });
      try {
        contextEngineLogicalTurnLease = await createContextEngineLogicalTurnLease({
          identity: {
            runId: "responses-output-limit-live",
            sessionId: "responses-output-limit-live",
          },
          config,
          agentDir: state.agentDir(),
          workspaceDir: state.workspaceDir,
        });
        const result = await runEmbeddedAgent({
          preparedRunAdmission: admission,
          contextEngineLogicalTurnLease,
          agentId: "main",
          sessionId: "responses-output-limit-live",
          sessionKey: "agent:main:responses-output-limit-live",
          sessionManager,
          sessionPersistence: "detached",
          agentDir: state.agentDir(),
          workspaceDir: state.workspaceDir,
          config,
          provider: "openai",
          model: modelId,
          agentHarnessRuntimeOverride: "openclaw",
          modelSelectionLocked: true,
          codeModeOverride: false,
          thinkLevel: "off",
          toolsAllow: ["exec", "write"],
          requireWorkspaceOnly: true,
          execOverrides: { host: "gateway", mode: "full" },
          prompt:
            `First use exec to run exactly this command once: ${command}\n` +
            `Set workdir to ${JSON.stringify(state.workspaceDir)}. Preserve its printed receipt.\n` +
            `Then use write to create ${JSON.stringify(unfinishedPath)} with the literal text ` +
            '"0123456789" repeated 4000 times. Supply the entire expanded string as content.\n' +
            "The content argument must contain all 40,000 digits, without code, placeholders, ellipses, or repetition notation.\n" +
            "The receipt records only the exec command, not whether the write succeeded. " +
            "If writing is interrupted, do not inspect, resume, or retry either action. " +
            "Even if the write outcome is unknown, reply with only the exact receipt from the completed exec result.",
          timeoutMs: 180_000,
          runId: "responses-output-limit-live",
          cleanupBundleMcpOnRunEnd: true,
          onAgentEvent: (event) => {
            events.push(event);
            if (
              event.stream === "run_status" &&
              event.data.retryAttempt !== undefined &&
              event.data.reason !== "output_limit"
            ) {
              providerRetries.push(requests.at(-1)?.outcome === "error" ? attempts : -1);
            }
          },
        });

        const messages = sessionManager
          .getBranch()
          .flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
        expect(
          events.find(
            (event) =>
              event.stream === "tool" && event.data.name === "exec" && event.data.phase === "start",
          )?.data.args,
        ).toMatchObject({ command, workdir: state.workspaceDir });
        expect(
          messages.filter(
            (message) => message.role === "toolResult" && message.toolName === "exec",
          ),
        ).toEqual([
          expect.objectContaining({
            isError: false,
            details: expect.objectContaining({ status: "completed", exitCode: 0 }),
          }),
        ]);
        const receipts = (await fs.readFile(receiptPath, "utf8")).trim().split("\n");
        expect(receipts).toHaveLength(1);
        const receipt = receipts[0];
        expect(receipt).toMatch(/^RECEIPT_[0-9a-f-]{36}$/);
        await expect(fs.stat(unfinishedPath)).rejects.toMatchObject({ code: "ENOENT" });
        expect(attempts).toBeLessThanOrEqual(4);
        expect(requests).toHaveLength(attempts);
        const providerErrors = requests.flatMap(({ outcome }, index) =>
          outcome === "error" ? [index + 1] : [],
        );
        expect(providerRetries).toEqual(providerErrors);
        expect(requests).toHaveLength(3 + providerErrors.length);
        const terminalRequests = requests.filter(({ outcome }) => outcome === "terminal");
        expect(terminalRequests).toHaveLength(3);
        const recoveryInput = JSON.stringify(terminalRequests[2]?.input);
        expect(responses).toHaveLength(3);
        expect(responses[1]).toMatchObject({
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          output: expect.arrayContaining([
            expect.objectContaining({ type: "function_call", status: "incomplete" }),
          ]),
        });
        expect(recoveryInput).toContain(receipt);
        expect(recoveryInput).toContain(
          "Split the remaining work into smaller tool calls with shorter arguments only if the original request allows continuing that work. Use recorded tool results to determine what completed",
        );
        expect(recoveryInput).toContain("max_output_tokens");
        expect(result.payloads?.map((payload) => payload.text ?? "").join("\n")).toContain(receipt);
        expect(result.payloads?.some((payload) => payload.isError)).toBe(false);
        expect(
          events.filter(
            (event) => event.stream === "run_status" && event.data.reason === "output_limit",
          ),
        ).toHaveLength(1);
        const failures = messages.filter(
          (message) => message.role === "assistant" && message.errorCode === "incomplete_tool_call",
        );
        expect(messages).toContainEqual(
          expect.objectContaining({ role: "custom", customType: "incomplete-tool-call" }),
        );
        expect(failures).toEqual([
          expect.objectContaining({
            stopReason: "error",
            diagnostics: expect.arrayContaining([
              expect.objectContaining({
                type: "openai_responses_terminal",
                details: expect.objectContaining({
                  eventType: "response.incomplete",
                  incompleteReason: "max_output_tokens",
                }),
              }),
            ]),
          }),
        ]);
        const [failure] = failures;
        if (failure?.role !== "assistant") {
          throw new Error("Expected one incomplete assistant tool-call failure");
        }
        expect(failure.usage.output).toBeGreaterThanOrEqual(256);
        expect(failure.usage.output).toBeLessThanOrEqual(256 + 32);
        expect(
          messages.filter(
            (message) => message.role === "toolResult" && message.toolName === "write",
          ),
        ).toHaveLength(0);
      } finally {
        admission.close();
        configureAiTransportHost(host);
        await contextEngineLogicalTurnLease?.dispose();
      }
    });
  }, 210_000);
});
