import fs from "node:fs/promises";
import path from "node:path";
import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import { decodeSseFrames } from "@openclaw/ai/transports";
import type {
  Response as ResponsesResponse,
  ResponseCreateParamsStreaming,
} from "openai/resources/responses/responses.js";
import { describe, expect, it } from "vitest";
import { adaptResponsesStreamEvent } from "../../packages/ai/src/transports/openai-responses-stream-observer-internal.js";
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

const recoveryInstruction =
  "Split the remaining work into smaller tool calls with shorter arguments only if the original request allows continuing that work. Use recorded tool results to determine what completed";

const observedEvents = [
  "response.created",
  "response.in_progress",
  "response.output_item.added",
  "response.function_call_arguments.delta",
  "response.function_call_arguments.done",
  "response.output_item.done",
  "response.completed",
  "response.incomplete",
  "response.failed",
  "error",
];

function createResponseTrace() {
  return {
    http: "pending",
    eventStream: false,
    lastEvent: "none",
    stream: "not-started",
    done: false,
    unterminated: false,
    terminal: false,
    terminalStatus: "none",
    incompleteReason: "none",
    usage: "missing",
    call: "none",
    argumentsSize: "none",
    message: false,
    reasoning: false,
    outputLimited: false,
  };
}

function observeTerminalResponse(
  response: Response,
  trace: ReturnType<typeof createResponseTrace>,
  onTerminal: (terminal: ResponsesResponse) => void,
): Response {
  trace.http = response.ok
    ? "ok"
    : response.status === 429
      ? "rate-limit"
      : response.status >= 500
        ? "server-error"
        : response.status >= 400
          ? "client-error"
          : "other";
  trace.eventStream =
    response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ===
    "text/event-stream";
  if (!response.ok) {
    trace.stream = "http-error";
    return response;
  }
  if (!response.body) {
    trace.stream = "missing-body";
    throw new Error("Live Responses request returned no stream body");
  }
  trace.stream = "open";
  const decoder = decodeSseFrames((frame, terminated) => ({ frame, terminated }));
  decoder.next();
  let firstLine = true;
  function observeRecord(eventName: string, payload: string) {
    if (payload === "[DONE]") {
      trace.done = true;
      return;
    }
    let raw: unknown = JSON.parse(payload);
    if (eventName.startsWith("thread.")) {
      raw = { event: eventName, data: raw };
    } else if (
      eventName === "error" ||
      (raw && typeof raw === "object" && "error" in raw && raw.error)
    ) {
      trace.lastEvent = "error";
      return;
    }
    const event = adaptResponsesStreamEvent(raw);
    trace.lastEvent = observedEvents.find((type) => type === event.type) ?? "other";
    if (
      event.type === "response.completed" ||
      event.type === "response.incomplete" ||
      event.type === "response.failed"
    ) {
      trace.terminal = true;
      onTerminal(event.response);
      trace.terminalStatus =
        ["completed", "incomplete", "failed", "cancelled", "queued", "in_progress"].find(
          (status) => status === event.response.status,
        ) ?? "unknown";
      const reason = event.response.incomplete_details?.reason;
      trace.incompleteReason =
        reason == null
          ? "none"
          : ([
              "max_output_tokens",
              "max_messages",
              "content_filter",
              "reasoning_deadline_exceeded",
              "steered",
            ].find((known) => known === reason) ?? "unknown");
      trace.outputLimited ||= trace.incompleteReason === "max_output_tokens";
      const tokens = event.response.usage?.output_tokens;
      trace.usage =
        typeof tokens !== "number"
          ? "missing"
          : tokens < 256
            ? "under-256"
            : tokens <= 288
              ? "256-288"
              : "over-288";
      const output = Array.isArray(event.response.output) ? event.response.output : [];
      trace.message = output.some((item) => item?.type === "message");
      trace.reasoning = output.some((item) => item?.type === "reasoning");
      const call = output.find((item) => item?.type === "function_call");
      if (call) {
        trace.call =
          call.status === "incomplete"
            ? "incomplete"
            : call.status === "completed"
              ? "completed"
              : "other";
        trace.argumentsSize = !call.arguments
          ? "empty"
          : call.arguments.length < 256
            ? "short"
            : "long";
      }
    }
  }
  function settled() {
    return (
      trace.terminal || trace.done || trace.lastEvent === "error" || trace.lastEvent === "invalid"
    );
  }
  function observe(input: ReadableStreamReadResult<Uint8Array>) {
    if (settled()) {
      return;
    }
    for (
      let next = decoder.next(input);
      !next.done && next.value !== undefined;
      next = decoder.next()
    ) {
      const { frame, terminated } = next.value;
      let eventName = "";
      const data: string[] = [];
      const lines = frame.split(/\r\n?|\n/);
      for (const [index, raw] of lines.entries()) {
        const line = firstLine ? raw : raw.replace(/^\uFEFF/, "");
        firstLine = false;
        if (line === "event" || line.startsWith("event:")) {
          eventName = line.slice(6).replace(/^ /, "");
        } else if (line === "data" || line.startsWith("data:")) {
          data.push(line.slice(5).replace(/^ /, ""));
        }
        if (line && index + 1 < lines.length) {
          continue;
        }
        if (eventName || data.length) {
          trace.unterminated = !terminated && index + 1 === lines.length;
          try {
            observeRecord(eventName, data.join("\n"));
            if (settled()) {
              return;
            }
          } catch {
            trace.lastEvent = "invalid";
            return;
          }
        }
        eventName = "";
        data.length = 0;
      }
    }
  }
  const transformer = {
    transform(chunk: Uint8Array, controller: TransformStreamDefaultController<Uint8Array>) {
      observe({ done: false, value: chunk });
      controller.enqueue(chunk);
    },
    flush() {
      trace.stream = "eof";
      observe({ done: true, value: undefined });
    },
    cancel() {
      if (trace.stream === "open") {
        trace.stream = "cancelled";
      }
    },
  };
  const observer = new TransformStream<Uint8Array, Uint8Array>(transformer);
  void response.body
    .pipeTo(observer.writable, { preventAbort: true })
    .catch(async (error: unknown) => {
      if (trace.stream === "open") {
        trace.stream = "body-error";
        await observer.writable.abort(error);
      }
    });
  return new Response(observer.readable, {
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
      const requests: ResponseCreateParamsStreaming[] = [];
      const responses: ResponsesResponse[] = [];
      const traces: ReturnType<typeof createResponseTrace>[] = [];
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
            if (requests.length >= 3) {
              throw new Error("Live output-limit proof exceeded three Responses requests");
            }
            const request = (await new Request(
              input,
              init,
            ).json()) as ResponseCreateParamsStreaming;
            const requestNumber = requests.length + 1;
            const toolName = requestNumber === 1 ? "exec" : "write";
            if (requestNumber <= 2) {
              expect(request.tools).toContainEqual(
                expect.objectContaining({ type: "function", name: toolName }),
              );
            }
            request.tool_choice =
              requestNumber <= 2 ? { type: "function", name: toolName } : "none";
            request.parallel_tool_calls = false;
            request.max_output_tokens = requestNumber === 2 ? 256 : 1024;
            if (requestNumber === 2) {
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
            requests.push(request);
            const trace = createResponseTrace();
            traces.push(trace);
            let response: Response;
            try {
              response = await fetchModel(input, { ...init, body: JSON.stringify(request) });
            } catch (error) {
              trace.http = "rejected";
              throw error;
            }
            return observeTerminalResponse(response, trace, (terminal) => {
              responses.push(terminal);
            });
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
        expect(requests).toHaveLength(3);
        expect(responses).toHaveLength(3);
        expect(responses[1]).toMatchObject({
          status: "incomplete",
          incomplete_details: { reason: "max_output_tokens" },
          output: expect.arrayContaining([
            expect.objectContaining({ type: "function_call", status: "incomplete" }),
          ]),
        });
        expect(JSON.stringify(requests[2]?.input)).toContain(receipt);
        expect(JSON.stringify(requests[2]?.input)).toContain(recoveryInstruction);
        expect(JSON.stringify(requests[2]?.input)).toContain("max_output_tokens");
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
        for (const [index, trace] of traces.entries()) {
          logLiveProgress(
            `Responses transport: ${JSON.stringify({
              requestNumber: index + 1,
              ...trace,
              recoveryInput:
                index === 2 &&
                JSON.stringify(requests[index]?.input ?? null).includes(recoveryInstruction),
            })}`,
          );
        }
      }
    });
  }, 210_000);
});
