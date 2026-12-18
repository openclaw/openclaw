import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { visitClaudeCliSessionMessages } from "../../gateway/cli-session-history.claude-snapshot.js";
import * as mcp from "../../gateway/mcp-http.loopback-runtime.js";
import { onAgentEventForRun } from "../../infra/agent-events.js";
import type { CliBackendExecuteV2 } from "../../plugins/cli-backend.types.js";
import { withTempDir } from "../../test-utils/temp-dir.js";
import { classifyEmbeddedAgentRunResultForModelFallback } from "../embedded-agent-runner/result-fallback-classifier.js";
import { runWithModelFallback } from "../model-fallback-runner.js";
import { buildCliRunResult } from "./cli-run-settlement.js";
import {
  closePluginTestAdmissions,
  createExecution,
  SUCCESS_RESULT,
} from "./execute-plugin.test-support.js";
import { executePreparedCliRun } from "./execute.js";
import { prepareCliRunTerminalReply } from "./terminal-reply.js";

afterEach(closePluginTestAdmissions);

function message(role: "assistant" | "user", content: Record<string, unknown>[]) {
  return { type: role, message: { role, content } };
}

it.each([
  [true, "Late duplicate reply"],
  [false, "Late duplicate reply"],
  [false, "HEARTBEAT_OK"],
] as const)("settles yield after receipt (%s, %s)", async (interruptible, lateReply) => {
  const order: string[] = [];
  const interrupt = async (reason: string) => {
    order.push(reason);
  };
  const { context } = await createExecution();
  context.mcpDeliveryCapture = true;
  context.preparedBackend.backend.command = process.execPath;
  context.backendResolved.runtimeArtifact = {
    kind: "bundled-package-tree",
    packageName: "@fixture/cli-yield",
    entrypoint: "command",
    nativeExecutableNames: [path.basename(process.execPath)],
  };
  context.authBindingFingerprint = "fixture-owner";
  context.params.onSuccessfulAuthBinding = vi.fn();
  const execute: CliBackendExecuteV2 = async function* (execution) {
    if (interruptible) {
      execution.registerTurnInterrupt?.({ interrupt });
    }
    yield { type: "system", subtype: "init", session_id: "sdk-session" };
    yield message("assistant", [
      { type: "tool_use", id: "yield-1", name: "mcp__openclaw__sessions_yield", input: {} },
    ]);
    const request = mcp.markMcpLoopbackRequestStarted(execution.env.OPENCLAW_MCP_CLI_CAPTURE_KEY);
    const tool = { toolName: "sessions_yield", args: {} };
    const call = mcp.markMcpLoopbackToolCallStarted({ requestCaptureHandle: request, ...tool });
    const yieldContext = mcp.resolveMcpLoopbackYieldContext(request);
    if (!call || !yieldContext) {
      throw new Error("Missing production MCP capture");
    }
    await yieldContext.onYield("Wait for children", "Research is running.");
    const result = { content: [{ type: "text", text: '{"status":"yielded"}' }] };
    mcp.recordMcpLoopbackToolCallResult({
      captureHandle: call,
      ...tool,
      outcome: "completed",
      result,
    });
    mcp.markMcpLoopbackToolCallFinished(call);
    mcp.markMcpLoopbackRequestFinished(request);
    order.push("answered");
    const receipt = message("user", [{ type: "tool_result", tool_use_id: "yield-1", ...result }]);
    yield receipt;
    yield receipt;
    yield message("assistant", [{ type: "text", text: lateReply }]);
    yield { ...SUCCESS_RESULT, result: lateReply };
  };
  context.executionTarget = { kind: "plugin", execute };
  const assistantEvents: unknown[] = [];
  const stop = onAgentEventForRun(context.params.runId, (event) => {
    if (event.stream === "assistant") {
      assistantEvents.push(event.data);
    }
  });
  const output = await executePreparedCliRun(context).finally(stop);
  const result = buildCliRunResult({
    context,
    output,
    preparedReply: prepareCliRunTerminalReply(context, output),
    effectiveCliSessionId: output.sessionId,
    usedHistoryPrompt: false,
    userTurnHandled: true,
    sessionBindingDisabled: false,
    preparedContextAgentMeta: {},
  });
  const attempts: string[] = [];
  const outcome = await runWithModelFallback({
    cfg: undefined,
    provider: "external",
    model: "primary",
    fallbacksOverride: ["external/fallback"],
    skipAuthProfileRuntime: true,
    run: async (_provider, model) => {
      attempts.push(model);
      return result;
    },
    classifyResult: classifyEmbeddedAgentRunResultForModelFallback,
  });
  expect(order).toEqual(interruptible ? ["answered", "yield"] : ["answered"]);
  expect(attempts).toEqual(["primary"]);
  expect(outcome.attempts).toEqual([]);
  if (interruptible) {
    expect(assistantEvents).toEqual([]);
  }
  expect(context.params.onSuccessfulAuthBinding).toHaveBeenCalledOnce();
  expect(result.payloads).toEqual(interruptible ? undefined : [{ text: lateReply }]);
  expect(result.meta).toMatchObject({
    yielded: true,
    stopReason: "end_turn",
    livenessState: "paused",
    yieldAcknowledgment: "Research is running.",
    agentMeta: { sessionId: "sdk-session", cliSessionBinding: { sessionId: "sdk-session" } },
  });
});

it.each([
  { interruptible: true, tail: "none", cutoff: "receipt-uuid" },
  { interruptible: true, tail: "text", cutoff: "receipt-uuid" },
  { interruptible: true, tail: "buffered tool", cutoff: "receipt-uuid" },
  { interruptible: true, tail: "none", ownsMirror: false, cutoff: "send-uuid" },
  { interruptible: false, tail: "none", cutoff: "receipt-uuid" },
  { interruptible: false, tail: "text", cutoff: "later-uuid" },
  { interruptible: false, tail: "none", missingSendUuid: true, cutoff: undefined },
  { interruptible: false, tail: "text without a UUID", cutoff: "send-uuid" },
])(
  "ends a final source reply at $cutoff (interruptible $interruptible, tail $tail)",
  async ({ interruptible, tail, cutoff, ownsMirror = true, missingSendUuid = false }) => {
    const order: string[] = [];
    const { context } = await createExecution();
    context.mcpDeliveryCapture = true;
    context.params.messageChannel = "webchat";
    context.params.terminalReplyExpectation = "result-required";
    const lateReply = "I sent the answer with the message tool.";
    const execute: CliBackendExecuteV2 = async function* (execution) {
      if (interruptible) {
        execution.registerTurnInterrupt?.({
          interrupt: async (reason) => {
            order.push(reason);
          },
        });
      }
      yield { type: "system", subtype: "init", session_id: "sdk-session" };
      const args = { action: "send", message: "Die Hauptstadt ist Paris.", final: true };
      yield {
        ...message("assistant", [
          ...(!ownsMirror ? [{ type: "text", text: "Sending the answer." }] : []),
          { type: "tool_use", id: "send-1", name: "mcp__openclaw__message", input: args },
        ]),
        ...(missingSendUuid ? {} : { uuid: "send-uuid" }),
      };
      const key = execution.env.OPENCLAW_MCP_CLI_CAPTURE_KEY;
      const request = mcp.markMcpLoopbackRequestStarted(key);
      const call = mcp.markMcpLoopbackToolCallStarted({
        requestCaptureHandle: request,
        toolName: "message",
        args,
      });
      if (!call) {
        throw new Error("Missing production MCP capture");
      }
      const result = {
        content: [{ type: "text", text: "sent" }],
        details: {
          deliveryStatus: "sent",
          sourceReplySink: "internal-ui",
          sourceReplyTranscriptOwner: ownsMirror,
          idempotencyKey: "delivered-send",
          sourceReply: { text: "Die Hauptstadt ist Paris." },
          messageDelivery: {
            status: "settled",
            partialDelivery: false,
            createdThreadIds: [],
            sourceReplyDelivered: true,
          },
        },
      };
      mcp.recordMcpLoopbackToolCallResult({
        captureHandle: call,
        toolName: "message",
        args,
        outcome: "completed",
        result,
      });
      mcp.markMcpLoopbackToolCallFinished(call);
      mcp.markMcpLoopbackRequestFinished(request);
      yield {
        ...message("user", [{ type: "tool_result", tool_use_id: "send-1", ...result }]),
        uuid: "receipt-uuid",
      };
      order.push("receipt");
      if (tail !== "none") {
        yield {
          ...message("assistant", [{ type: "text", text: lateReply }]),
          ...(tail === "text without a UUID" ? {} : { uuid: "later-uuid" }),
        };
      }
      if (tail === "buffered tool") {
        yield {
          ...message("assistant", [{ type: "tool_use", id: "buffered", name: "Read", input: {} }]),
          uuid: "buffered-tool-uuid",
        };
      }
      yield { ...SUCCESS_RESULT, result: tail === "none" ? "" : lateReply };
    };
    const nativeRows: Record<string, unknown>[] = [];
    context.executionTarget = {
      kind: "plugin",
      async *execute(execution) {
        for await (const row of execute(execution)) {
          nativeRows.push(row);
          yield row;
        }
      },
    };
    const nativeReply = vi.fn();
    const output = await executePreparedCliRun(context, undefined, { onNativeReply: nativeReply });
    if (!ownsMirror) {
      expect(nativeReply).toHaveBeenCalledWith(
        expect.objectContaining({ externalId: cutoff, text: "Sending the answer." }),
      );
    }
    expect(order).toEqual(interruptible ? ["receipt", "source_reply"] : ["receipt"]);
    expect(output.text).toBe(interruptible || tail === "none" ? "" : lateReply);
    const candidateCheckpoint = output.sourceReplyCheckpoint?.resultId ?? output.resumeCheckpointId;
    expect(candidateCheckpoint).toBe(cutoff);
    expect(output.sourceReplyCheckpoint?.mirrorKey).toBe(
      cutoff === "receipt-uuid" ? "delivered-send" : undefined,
    );
    expect(prepareCliRunTerminalReply(context, output).text).toBe("Die Hauptstadt ist Paris.");
    if (tail === "buffered tool") {
      await withTempDir("cli-source-cutoff-", async (dir) => {
        const file = path.join(dir, "native.jsonl");
        const laterParent = message("user", [{ type: "text", text: "Later parent input" }]);
        await fs.writeFile(
          file,
          [...nativeRows, laterParent].map((row) => JSON.stringify(row)).join("\n"),
        );
        const history: Record<string, unknown>[] = [];
        await visitClaudeCliSessionMessages(
          file,
          {
            cliSessionId: "sdk-session",
            throughCheckpointId: candidateCheckpoint ?? undefined,
          },
          (row) => history.push(row),
        );
        expect(history.map((row) => row.content)).toEqual([
          [
            expect.objectContaining({ type: "toolcall", id: "send-1" }),
            expect.objectContaining({
              type: "tool_result",
              tool_use_id: "send-1",
              content: [{ type: "text", text: "sent" }],
            }),
          ],
        ]);
      });
    }
  },
);

it.each([true, false])(
  "ends a turn whose reply was already sent when its yield is already pending (sent %s)",
  async (sentReply) => {
    const order: string[] = [];
    const { context } = await createExecution();
    context.mcpDeliveryCapture = true;
    context.params.messageChannel = "webchat";
    const narration = "I replied in the thread; the children will report back.";
    const execute: CliBackendExecuteV2 = async function* (execution) {
      execution.registerTurnInterrupt?.({
        interrupt: async (reason) => {
          order.push(reason);
        },
      });
      yield { type: "system", subtype: "init", session_id: "sdk-session" };
      const key = execution.env.OPENCLAW_MCP_CLI_CAPTURE_KEY;
      const loopback = (toolName: string, args: Record<string, unknown>, result: unknown) => {
        const request = mcp.markMcpLoopbackRequestStarted(key);
        const call = mcp.markMcpLoopbackToolCallStarted({
          requestCaptureHandle: request,
          toolName,
          args,
        });
        if (!call) {
          throw new Error("Missing production MCP capture");
        }
        mcp.recordMcpLoopbackToolCallResult({
          captureHandle: call,
          toolName,
          args,
          outcome: "completed",
          result,
        });
        mcp.markMcpLoopbackToolCallFinished(call);
        mcp.markMcpLoopbackRequestFinished(request);
      };
      if (sentReply) {
        const args = { action: "send", message: "Here is the chart.", final: false };
        yield message("assistant", [
          { type: "tool_use", id: "send-1", name: "mcp__openclaw__message", input: args },
        ]);
        const sent = {
          content: [{ type: "text", text: "sent" }],
          details: {
            deliveryStatus: "sent",
            sourceReplySink: "internal-ui",
            sourceReply: { text: "Here is the chart." },
            messageDelivery: {
              status: "settled",
              partialDelivery: false,
              createdThreadIds: [],
              sourceReplyDelivered: true,
            },
          },
        };
        loopback("message", args, sent);
        yield message("user", [{ type: "tool_result", tool_use_id: "send-1", ...sent }]);
      }
      yield message("assistant", [
        { type: "tool_use", id: "yield-1", name: "mcp__openclaw__sessions_yield", input: {} },
      ]);
      const pending = {
        content: [{ type: "text", text: '{"status":"already_pending"}' }],
        details: {
          status: "already_pending",
          pendingChildren: [
            {
              runId: "earlier-child",
              childSessionKey: "agent:main:subagent:child",
              state: "running",
              wakeArmed: true,
            },
          ],
        },
      };
      loopback("sessions_yield", {}, pending);
      yield message("user", [{ type: "tool_result", tool_use_id: "yield-1", ...pending }]);
      order.push("yield-receipt");
      yield message("assistant", [{ type: "text", text: narration }]);
      yield { ...SUCCESS_RESULT, result: narration };
    };
    context.executionTarget = { kind: "plugin", execute };
    const output = await executePreparedCliRun(context);
    expect(order).toEqual(sentReply ? ["yield-receipt", "source_reply"] : ["yield-receipt"]);
    expect(output.text).toBe(sentReply ? "" : narration);
  },
);

it.each([
  { label: "prefix replacement", from: /Checking\./g, to: "Looking now.", start: 12 },
  { label: "answer replacement", from: /42/g, to: "forty-two", start: 9 },
  { label: "cross-boundary replacement", from: /Checking\.The/g, to: "My", start: undefined },
  { label: "whole accepted answer", from: /42/g, to: "42", start: undefined, whole: true },
  {
    label: "whole answer without another tool",
    from: /42/g,
    to: "42",
    start: undefined,
    whole: true,
    held: false,
  },
])(
  "preserves mixed native output transforms ($label)",
  async ({ from, to, start, whole, held }) => {
    const { context } = await createExecution();
    context.backendResolved.textTransforms = { output: [{ from, to }] };
    context.executionTarget = {
      kind: "plugin",
      async *execute() {
        yield { type: "system", subtype: "init", session_id: "sdk-session" };
        yield {
          ...message("assistant", [
            { type: "text", text: "Checking." },
            { type: "tool_use", id: "read", name: "Read", input: {} },
            { type: "text", text: "The answer is 42." },
          ]),
          uuid: "mixed-answer",
        };
        if (held !== false) {
          yield {
            type: "stream_event",
            event: {
              type: "content_block_start",
              index: 3,
              content_block: { type: "tool_use", id: "next", name: "Read", input: {} },
            },
          };
          yield { type: "stream_event", event: { type: "content_block_stop", index: 3 } };
        }
        yield {
          ...SUCCESS_RESULT,
          result: whole ? "Checking.The answer is 42." : "The answer is 42.",
          openclaw_interim_result: true,
        };
        yield { ...SUCCESS_RESULT, result: "Done." };
      },
    };
    const onNativeReply = vi.fn();
    await executePreparedCliRun(context, undefined, { onNativeReply });
    expect(onNativeReply).toHaveBeenLastCalledWith(
      expect.objectContaining({
        externalId: "mixed-answer",
        text: "Checking.The answer is 42.".replace(from, to),
        commentary: false,
        answerStart: start,
      }),
    );
  },
);
