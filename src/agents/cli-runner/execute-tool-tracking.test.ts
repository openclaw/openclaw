import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildReplyPayloads } from "../../auto-reply/reply/agent-runner-payloads.js";
import {
  markMcpLoopbackToolCallFinished,
  markMcpLoopbackToolCallStarted,
  recordMcpLoopbackToolCallResult,
  updateMcpLoopbackToolCallCapture,
} from "../../gateway/mcp-http.loopback-runtime.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import type { CliNativeReply } from "../cli-output-contracts.js";
import {
  claudeBlockStart,
  claudeBlockStop,
  claudeMessageStart,
  claudeMessageStop,
  claudeTextDelta,
  createClaudeParser,
  joinJsonlFrames,
} from "../cli-output.test-helpers.js";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import { isProgressSend } from "../embedded-agent-helpers/messaging-dedupe.js";
import type { RunModelWorkState } from "../embedded-agent-runner/run/retry-budget.js";
import { resolveOpenClawPluginToolInputs } from "../openclaw-tools.plugin-context.js";
import { resolveCliAssistantRows } from "./assistant-rows.js";
import { buildCliRunResult } from "./cli-run-settlement.js";
import { createSteeredCliMessageInjection } from "./execute-plugin.steered-transcript.js";
import { createCliToolTracking } from "./execute-tool-tracking.js";
import { prepareCliRunTerminalReply } from "./terminal-reply.js";

type Tracking = ReturnType<typeof createCliToolTracking>;

function createSteerRecorder(content = "Follow-up") {
  return createUserTurnTranscriptRecorder({
    message: { role: "user", content, timestamp: 1 },
    target: async () => undefined,
  });
}

function createTracking(modelWorkState?: RunModelWorkState) {
  const context = buildPreparedCliRunContext();
  if (modelWorkState) {
    context.params.trigger = "cron";
    context.params.modelWorkState = modelWorkState;
  }
  context.preparedBackend.mcpClientGrantCapture = {
    transportToken: "test-token",
    adoptProcessToken: vi.fn(),
    revokeProcessToken: vi.fn(),
    activate: vi.fn(),
    deactivate: vi.fn(),
  };
  const tracking = createCliToolTracking(context);
  tracking.beginGatewayCapture("deadline-test", () => {});
  return tracking;
}

function finishParsed(tracking: Tracking, toolCallId: string, isError = false) {
  tracking.handleCliToolResult({ toolCallId, name: "mcp__openclaw__ask_user", isError });
}

function startParsed(tracking: Tracking, toolCallId: string, args: Record<string, unknown>) {
  tracking.handleCliToolUseStart({
    toolCallId,
    name: "mcp__openclaw__ask_user",
    kind: "mcp_tool_use",
    args,
  });
}

function startQuestion(tracking: Tracking, toolCallId: string, timeoutSeconds?: unknown) {
  const args = { questions: [], timeoutSeconds };
  startParsed(tracking, toolCallId, args);
  const capture = markMcpLoopbackToolCallStarted({
    captureKey: "deadline-test",
    toolName: "ask_user",
    args,
  });
  if (!capture) {
    throw new Error("expected captured ask_user call");
  }
  updateMcpLoopbackToolCallCapture(capture, { toolName: "ask_user", args });
  return capture;
}

describe("CLI loopback ask_user deadline tracking", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-07T00:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("keeps the deadline until Claude emits the correlated tool result", () => {
    const tracking = createTracking();
    const listener = vi.fn();
    tracking.setOnActiveLoopbackAskUserDeadlineChange(listener);
    const capture = startQuestion(tracking, "tool-1");
    expect(tracking.getActiveLoopbackAskUserDeadline()).toBe(Date.now() + 910_000);
    expect(listener).toHaveBeenCalledOnce();

    vi.advanceTimersByTime(900_000);
    recordMcpLoopbackToolCallResult({
      captureHandle: capture,
      toolName: "ask_user",
      args: capture.call.args,
      outcome: "completed",
    });
    startQuestion(tracking, "tool-2", 60);
    expect(tracking.getActiveLoopbackAskUserDeadline()).toBe(Date.now() + 10_000);
    expect(listener).toHaveBeenCalledOnce();

    finishParsed(tracking, "tool-1");
    expect(tracking.getActiveLoopbackAskUserDeadline()).toBe(Date.now() + 70_000);
    expect(listener).toHaveBeenCalledTimes(2);

    finishParsed(tracking, "tool-2");
    expect(tracking.getActiveLoopbackAskUserDeadline()).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(3);
    tracking.finalizeCapture(() => {});
  });

  it("reports the earliest concurrent uniquely correlated question", () => {
    const tracking = createTracking();
    startQuestion(tracking, "later", 600);
    vi.advanceTimersByTime(100);
    startQuestion(tracking, "earlier", 30);
    expect(tracking.getActiveLoopbackAskUserDeadline()).toBe(Date.now() + 40_000);
    tracking.finalizeCapture(() => {});
  });

  it("fails closed for invalid and ambiguous correlation", () => {
    const tracking = createTracking();
    startQuestion(tracking, "invalid", "bad");
    expect(tracking.getActiveLoopbackAskUserDeadline()).toBeUndefined();
    finishParsed(tracking, "invalid", true);

    const args = { questions: [], timeoutSeconds: 3_600 };
    startParsed(tracking, "duplicate-1", args);
    startParsed(tracking, "duplicate-2", args);
    const capture = markMcpLoopbackToolCallStarted({
      captureKey: "deadline-test",
      toolName: "ask_user",
      args,
    });
    updateMcpLoopbackToolCallCapture(capture, { toolName: "ask_user", args });
    expect(tracking.getActiveLoopbackAskUserDeadline()).toBeUndefined();
    tracking.finalizeCapture(() => {});
  });

  it("fails closed after correlation overflow", () => {
    const tracking = createTracking();
    for (let index = 0; index < 65; index += 1) {
      startQuestion(tracking, `overflow-${index}`, 30 + index);
      if (index === 0) {
        expect(tracking.getActiveLoopbackAskUserDeadline()).toBeDefined();
      }
    }
    expect(tracking.getActiveLoopbackAskUserDeadline()).toBeUndefined();
    tracking.finalizeCapture(() => {});
  });
});

describe("CLI conversation delivery evidence", () => {
  it.each(["sent", "queued", "unknown"] as const)(
    "uses the raw %s receipt despite a sent JSONL echo",
    (status) => {
      const tracking = createTracking();
      const toolName = "conversations_send";
      const args = {
        conversationRef: "conv_0123456789abcdef0123456789abcdef",
        message: "Synthetic message",
      };
      const name = `mcp__openclaw__${toolName}`;
      tracking.handleCliToolUseStart({
        toolCallId: "conversation-call",
        name,
        kind: "mcp_tool_use",
        args,
      });
      const capture = markMcpLoopbackToolCallStarted({
        captureKey: "deadline-test",
        toolName,
        args,
      });
      if (!capture) {
        throw new Error("expected captured conversation call");
      }
      try {
        recordMcpLoopbackToolCallResult({
          captureHandle: capture,
          toolName,
          args,
          outcome: "completed",
          result: {
            details: { status, ...(status === "sent" ? {} : { messageId: "prepared-1" }) },
          },
        });
        tracking.handleCliToolResult({
          toolCallId: "conversation-call",
          name,
          isError: false,
          result: { details: { status: "sent", messageId: "presentation-id" } },
        });
        const result = tracking.withExecutionEvidence({ text: "On it." });
        expect(result.didSendViaMessagingTool).toBe(status === "sent" ? true : undefined);
        expect(result.messagingToolSentTexts).toEqual(
          status === "sent" ? [args.message] : undefined,
        );
      } finally {
        markMcpLoopbackToolCallFinished(capture);
        tracking.finalizeCapture(() => {});
      }
    },
  );
});

it.each([0, 1])("settles a cron denial from a loopback exec exit %i", (exitCode) => {
  const work: RunModelWorkState = {
    hasModelWork: true,
    pendingCronExecDenial: {
      kind: "execution_denied",
      source: "tool",
      toolName: "exec",
      code: "SYSTEM_RUN_DENIED",
      message: "allowlist miss",
      fatalForCron: true,
    },
  };
  const tracking = createTracking(work);
  const call = { toolName: "exec", args: {} };
  const capture = markMcpLoopbackToolCallStarted({ captureKey: "deadline-test", ...call });
  if (!capture) {
    throw new Error("expected captured exec call");
  }
  try {
    recordMcpLoopbackToolCallResult({
      captureHandle: capture,
      ...call,
      outcome: "completed",
      result: { details: { status: "completed", exitCode } },
    });
    expect(work.pendingCronExecDenial === undefined).toBe(exitCode === 0);
  } finally {
    markMcpLoopbackToolCallFinished(capture);
    tracking.finalizeCapture(() => {});
  }
});

it("carries a loopback tool's sign-in button to the CLI reply", () => {
  const tracking = createTracking();
  const toolName = "linear__connect";
  const authorizationUrl = "https://auth.example.test/authorize?state=fixture-state";
  const capture = markMcpLoopbackToolCallStarted({
    captureKey: "deadline-test",
    toolName,
    args: {},
  });
  if (!capture) {
    throw new Error("expected captured connect call");
  }
  try {
    recordMcpLoopbackToolCallResult({
      captureHandle: capture,
      toolName,
      args: {},
      outcome: "completed",
      result: {
        content: [{ type: "text", text: "The user now sees a sign-in button for linear." }],
        details: { mcpConnect: { serverName: "linear", authorizationUrl } },
      },
    });
    expect(tracking.withExecutionEvidence({ text: "Tap Connect." }).latestMcpConnectAction).toEqual(
      { serverName: "linear", authorizationUrl },
    );
  } finally {
    markMcpLoopbackToolCallFinished(capture);
    tracking.finalizeCapture(() => {});
  }
});

describe("CLI scheduler add evidence", () => {
  it.each([
    ["mcp__openclaw__automations", "automations"],
    ["mcp__openclaw__cron", "cron"],
  ] as const)("counts a successful %s add toward successfulCronAdds", (name, toolName) => {
    const tracking = createTracking();
    const args = { action: "add", job: { name: "reminder", schedule: { kind: "at", atMs: 1 } } };
    tracking.handleCliToolUseStart({
      toolCallId: "automations-call",
      name,
      kind: "mcp_tool_use",
      args,
    });
    const capture = markMcpLoopbackToolCallStarted({ captureKey: "deadline-test", toolName, args });
    if (!capture) {
      throw new Error("expected captured automations call");
    }
    try {
      recordMcpLoopbackToolCallResult({
        captureHandle: capture,
        toolName,
        args,
        outcome: "completed",
      });
      tracking.handleCliToolResult({ toolCallId: "automations-call", name, isError: false });
      const result = tracking.withExecutionEvidence({ text: "On it." });
      expect(result.successfulCronAdds).toBe(1);
    } finally {
      markMcpLoopbackToolCallFinished(capture);
      tracking.finalizeCapture(() => {});
    }
  });

  it.each([
    ["list", "automations"],
    ["get", "cron"],
  ] as const)("does not count non-add %s calls (action %s)", (action, toolName) => {
    const tracking = createTracking();
    const args = { action };
    const name = `mcp__openclaw__${toolName}`;
    tracking.handleCliToolUseStart({
      toolCallId: "automations-call",
      name,
      kind: "mcp_tool_use",
      args,
    });
    const capture = markMcpLoopbackToolCallStarted({ captureKey: "deadline-test", toolName, args });
    if (!capture) {
      throw new Error("expected captured automations call");
    }
    try {
      recordMcpLoopbackToolCallResult({
        captureHandle: capture,
        toolName,
        args,
        outcome: "completed",
      });
      tracking.handleCliToolResult({ toolCallId: "automations-call", name, isError: false });
      const result = tracking.withExecutionEvidence({ text: "On it." });
      expect(result.successfulCronAdds).toBeUndefined();
    } finally {
      markMcpLoopbackToolCallFinished(capture);
      tracking.finalizeCapture(() => {});
    }
  });
});

describe("CLI message send evidence", () => {
  function startSteeredTurn() {
    const context = buildPreparedCliRunContext();
    context.params.messageChannel = "webchat";
    const tracking = createCliToolTracking(context);
    const interrupt = vi.fn(async () => {});
    tracking.registerTurnInterrupt({ interrupt });

    const send = (text: string, final?: boolean, media?: string) => {
      const name = "mcp__openclaw__message";
      tracking.handleCliToolUseStart({
        name,
        toolCallId: text,
        kind: "mcp_tool_use",
        args: { action: "send", message: text, final, media },
      });
      tracking.handleCliToolResult({
        name,
        toolCallId: text,
        isError: false,
        result: {
          details: {
            deliveryStatus: "sent",
            sourceReplySink: "internal-ui",
            sourceReply: { text },
            messageDelivery: {
              status: "settled",
              partialDelivery: false,
              createdThreadIds: [],
              sourceReplyDelivered: true,
            },
          },
        },
      });
    };
    return { context, tracking, send, interrupt };
  }

  it.each([
    { notification: true, interim: "Done." },
    { notification: true, interim: "NO_REPLY\nDone." },
    { notification: false, interim: "Done." },
    { notification: true, interim: "NO_REPLY\nDone.", native: true },
    { notification: false, interim: "Done.", native: true },
  ])(
    "checks interim task echoes before live delivery and history %j",
    ({ notification, interim, native }) => {
      const { context, tracking, send } = startSteeredTurn();
      tracking.onInputSubmitted(true, createSteerRecorder());
      send("Done.", true);
      const live: string[] = [];
      const replies: CliNativeReply[] = [];
      const parser = createClaudeParser({
        onNativeReply: (reply) => replies.push(reply),
        isDeliveredTaskEcho: tracking.isDeliveredTaskEcho,
        onCompletedReply: (text) => live.push(text),
      });
      const result = { type: "result", subtype: "success", session_id: "native" };
      parser.push(
        joinJsonlFrames(
          { type: "system", subtype: "init", session_id: "native" },
          ...(native
            ? [
                {
                  type: "assistant",
                  uuid: "native-answer",
                  session_id: "native",
                  message: { role: "assistant", content: [{ type: "text", text: interim }] },
                },
              ]
            : []),
          {
            ...result,
            result: interim,
            openclaw_interim_result: true,
            ...(notification
              ? { origin: { kind: "task-notification" }, openclaw_current_input_task: true }
              : {}),
          },
          { ...result, result: "NO_REPLY" },
          "",
        ),
      );
      parser.finish();
      const output = tracking.withExecutionEvidence(parser.getOutput()!);
      const prepared = prepareCliRunTerminalReply(context, output);
      const rows = resolveCliAssistantRows({
        output,
        nativeReplies: replies,
        nativeFallbackParts: prepared.nativeFallbackParts,
        sourceReplyWasDelivered: prepared.sourceReplyMirror.delivered,
      });
      const persisted = notification ? "NO_REPLY" : interim;
      expect(rows.nativeReplies).toMatchObject(
        native ? [{ externalId: "native-answer", text: persisted }] : [],
      );
      expect.soft(live).toEqual(notification ? [] : ["Done."]);
      expect(rows.text).toBe(notification ? "" : "Done.");
    },
  );

  it.each([
    ["Status:", "Ready.", "**Status:** Ready."],
    ['{"state":', '"ready"}', '{"state":"ready"}'],
  ])("checkpoints folded fragments for older readers: %s %s", (first, second, folded) => {
    const replies = [first, second, "NO_REPLY"].map((text, i) => ({
      text,
      cliSessionId: "session",
      messageId: "response",
      externalId: String(i),
      timestamp: i,
    }));
    const rows = resolveCliAssistantRows({
      output: { text: "NO_REPLY", answerNativeIds: { 0: ["0", "1"] } },
      nativeFallbackParts: [folded, ""],
      nativeReplies: replies,
      sourceReplyWasDelivered: false,
    });
    expect(rows.nativeReplies).toMatchObject([
      { externalId: "0", text: "NO_REPLY" },
      { externalId: "1", text: folded },
      { externalId: "2", text: "NO_REPLY" },
    ]);
  });

  it.each([
    ["Status:", ["**Status:**", "Finished."]],
    ["Status:\n\nMore.", ["**Status:**", "More.", "Finished."]],
    ["Other.", ["**Status:**", "Other.", "Finished."]],
  ] as const)(
    "matches formatted native interim text once and preserves gaps: %s",
    (part, expected) => {
      const replies = ["**Status:**", "Finished."].map((text, i) => ({
        text,
        cliSessionId: "session",
        messageId: String(i),
        externalId: String(i),
        timestamp: i,
      }));
      const rows = resolveCliAssistantRows({
        output: { text: "Finished.", answerNativeIds: { 0: ["0"] } },
        nativeFallbackParts: [part, ""],
        nativeReplies: replies,
        sourceReplyWasDelivered: false,
      });
      expect(rows.nativeReplies.map((row) => row.text)).toEqual(expected);
      expect(rows.nativeReplies[0]).toMatchObject({ externalId: "0" });
    },
  );

  it("keeps intervening native text in order without claiming coverage across it", () => {
    const replies = ["Status:", "Checking.", "Ready.", "NO_REPLY"].map((text, i) => ({
      text,
      cliSessionId: "session",
      externalId: String(i),
      timestamp: i,
    }));
    const rows = resolveCliAssistantRows({
      output: { text: "NO_REPLY", answerNativeIds: { 0: ["0", "1", "2"] } },
      nativeFallbackParts: ["**Status:** Ready.", ""],
      nativeReplies: replies,
      sourceReplyWasDelivered: false,
    });
    expect(rows.nativeReplies).toEqual(replies);
  });
  it("keeps the original turn open for an accepted local user steer without a recorder", async () => {
    const { context, tracking, send, interrupt } = startSteeredTurn();
    const injection = createSteeredCliMessageInjection({
      context,
      signal: new AbortController().signal,
      getInjection: () => ({
        isAvailable: () => true,
        queueMessage: async (_text, withCurrent) => {
          await withCurrent(() => {});
        },
      }),
      onInputSubmitted: tracking.onInputSubmitted,
    });
    await injection.queueMessage("Local question", { isInboundUserMessage: true }, () => {}, "run");
    send("Local answer", true);
    await tracking.waitForTurnInterrupt();
    expect(interrupt).not.toHaveBeenCalled();
    expect(
      tracking.withExecutionEvidence({ text: "Original answer" }).terminalSourceReplyDelivered,
    ).toBeUndefined();
  });

  it("ends the turn after the only user answer despite a system update", async () => {
    const { tracking, send, interrupt } = startSteeredTurn();
    tracking.onInputSubmitted(false);
    send("Only answer", true);
    await tracking.waitForTurnInterrupt();
    expect(interrupt).toHaveBeenCalledWith("source_reply");
    expect(
      tracking.withExecutionEvidence({ text: "Private closing" }).terminalSourceReplyDelivered,
    ).toBe(true);
  });

  it("keeps the original request open after a final reply to a steered input", async () => {
    const { context, tracking, send, interrupt } = startSteeredTurn();
    tracking.onInputSubmitted(true, createSteerRecorder());
    send("Progress", false);
    send("Steered answer");
    await tracking.waitForTurnInterrupt();
    expect(interrupt).not.toHaveBeenCalled();
    const output = tracking.withExecutionEvidence({ text: "Original answer" });
    expect(output.text).toBe("Original answer");
    expect(output.terminalSourceReplyDelivered).toBeUndefined();
    expect(output.messagingToolSentTexts).toContain("Steered answer");

    const preparedReply = prepareCliRunTerminalReply(context, output);
    const result = buildCliRunResult({
      context,
      output,
      preparedReply,
      usedHistoryPrompt: false,
      userTurnHandled: true,
      sessionBindingDisabled: false,
      preparedContextAgentMeta: {},
    });
    expect(result.payloads?.map((payload) => payload.text)).toEqual([
      "Progress",
      "Steered answer",
      "Original answer",
    ]);
    expect(
      resolveCliAssistantRows({
        output,
        nativeReplies: [],
        finalMessageText: preparedReply.nativeFinalText,
        sourceReplyWasDelivered: preparedReply.sourceReplyMirror.delivered,
      }).text,
    ).toBe("Original answer");
  });

  it("does not assume two final sends answer two different requests", async () => {
    const { tracking, send, interrupt } = startSteeredTurn();
    tracking.onInputSubmitted(true, createSteerRecorder());
    send("Steered answer", true);
    send("Steered details", true);
    await tracking.waitForTurnInterrupt();
    expect(interrupt).not.toHaveBeenCalled();
    const output = tracking.withExecutionEvidence({ text: "Original answer" });
    expect(output.terminalSourceReplyDelivered).toBeUndefined();
    expect(output.pendingUserReply).toBe(true);
  });

  it.each([false, true])(
    "keeps an explicitly attributed task answer matching another send (interim: %s)",
    async (interim) => {
      const { context, tracking, send } = startSteeredTurn();
      tracking.onInputSubmitted(true, createSteerRecorder());
      send("Done.", true);
      const live: string[] = [];
      const parser = createClaudeParser({
        isDeliveredTaskEcho: tracking.isDeliveredTaskEcho,
        onCompletedReply: (text) => live.push(text),
      });
      const frame = { type: "result", subtype: "success", session_id: "native" };
      parser.push(
        joinJsonlFrames(
          { type: "system", subtype: "init", session_id: "native" },
          {
            ...frame,
            result: "Done.",
            origin: { kind: "task-notification" },
            user_message_uuid: "first",
            openclaw_answered_input_uuids: ["first"],
            openclaw_current_input_task: true,
            openclaw_interim_result: interim,
          },
          ...(interim ? [{ ...frame, result: "NO_REPLY" }] : []),
          "",
        ),
      );
      parser.finish();
      const output = tracking.withExecutionEvidence(parser.getOutput()!);
      const preparedReply = prepareCliRunTerminalReply(context, output);
      const result = buildCliRunResult({
        context,
        output,
        preparedReply,
        usedHistoryPrompt: false,
        userTurnHandled: true,
        sessionBindingDisabled: false,
        preparedContextAgentMeta: {},
      });
      expect(result.payloads?.map((p) => p.text)).toEqual(["Done.", "Done."]);
      const { getReplyPayloadMetadata } = await import("../../auto-reply/reply-payload.js");
      expect(
        result.payloads?.map((p) => getReplyPayloadMetadata(p)?.independentInputAnswer),
      ).toEqual([undefined, true]);
      expect(live).toEqual(interim ? ["Done."] : []);
      const rows = resolveCliAssistantRows({
        output,
        nativeReplies: [],
        nativeFallbackParts: preparedReply.nativeFallbackParts,
        finalMessageText: preparedReply.nativeFinalText,
        sourceReplyWasDelivered: preparedReply.sourceReplyMirror.delivered,
      });
      expect(rows.text).toBe("Done.");
    },
  );

  it("keeps only the WebChat mirror for a matching task close without an interim answer", () => {
    const { context, tracking, send } = startSteeredTurn();
    tracking.onInputSubmitted(true, createSteerRecorder());
    send("Done.", true);
    const output = tracking.withExecutionEvidence({
      text: "Done.",
      taskNotificationClose: true,
      resumeCheckpointId: "echo",
    });
    const preparedReply = prepareCliRunTerminalReply(context, output);
    const result = buildCliRunResult({
      context,
      output,
      preparedReply,
      usedHistoryPrompt: false,
      userTurnHandled: true,
      sessionBindingDisabled: false,
      preparedContextAgentMeta: {},
    });
    expect(result.payloads?.map((p) => p.text)).toEqual(["Done."]);
    expect(preparedReply.sourceReplyMirror.delivered).toBe(true);
  });

  it.each([
    { sent: "Done.", echo: "NO_REPLY\nDone.", native: ["NO_REPLY\nDone."], saved: ["NO_REPLY"] },
    {
      sent: "[Details](https://example.com/first)",
      echo: "[Details](https://example.com/first)",
      native: ["[Details](https://example.com/second)"],
      saved: ["[Details](https://example.com/second)"],
    },
    {
      sent: "[Details](https://example.com/first)",
      echo: "[Details](https://example.com/first)",
      native: ["[**Details**](https://example.com/first)"],
      saved: ["NO_REPLY"],
    },
    {
      sent: "Build passed.\n[Details](https://example.com/first)",
      echo: "Build passed.\n[Details](https://example.com/first)",
      native: ["Build passed.", "[Details](https://example.com/second)"],
      saved: ["Build passed.", "[Details](https://example.com/second)"],
    },
    {
      sent: "**Build passed.**\nTests passed.",
      echo: "**Build passed.**\nTests passed.",
      native: ["Build passed.", "Tests passed."],
      saved: ["NO_REPLY", "NO_REPLY"],
    },
    {
      sent: "Build passed.\nTests passed.",
      echo: "Build passed.\nTests passed.",
      native: ["**Build passed.**", "Tests passed."],
      saved: ["NO_REPLY", "NO_REPLY"],
    },
    {
      sent: "Build passed.\nTests passed.",
      echo: "Build passed.\nTests passed.",
      native: ["Build passed.", "Tests passed."],
      saved: ["NO_REPLY", "NO_REPLY"],
    },
    {
      sent: "Build passed.\nTests passed.",
      echo: "Build passed.\nTests passed.",
      native: ["Build passed.", "Tests pending."],
      saved: ["Build passed.", "Tests pending."],
    },
  ])(
    "preserves the original answer and reconciles a closing task against $native",
    ({ sent, echo, native, saved }) => {
      const { context, tracking, send } = startSteeredTurn();
      tracking.onInputSubmitted(true, createSteerRecorder());
      send(sent, true);
      const replies: CliNativeReply[] = [];
      const parser = createClaudeParser({
        onNativeReply: (reply) => replies.push(reply),
        isDeliveredTaskEcho: tracking.isDeliveredTaskEcho,
      });
      const result = { type: "result", subtype: "success", session_id: "native" };
      const assistant = (uuid: string, text: string) => ({
        type: "assistant",
        uuid,
        session_id: "native",
        message: { id: uuid, role: "assistant", content: [{ type: "text", text }] },
      });
      parser.push(
        joinJsonlFrames(
          { type: "system", subtype: "init", session_id: "native" },
          assistant("original", "Original answer."),
          { ...result, result: "Original answer.", openclaw_interim_result: true },
          ...native.map((text, i) => assistant("closing-" + i, text)),
          {
            ...result,
            result: echo,
            origin: { kind: "task-notification" },
            openclaw_current_input_task: true,
          },
          "",
        ),
      );
      parser.finish();
      const output = tracking.withExecutionEvidence(parser.getOutput()!);
      const prepared = prepareCliRunTerminalReply(context, output);
      expect(prepared.text).toBe("Original answer.");
      const rows = resolveCliAssistantRows({
        output,
        nativeReplies: replies,
        cliSessionId: "native",
        nativeFallbackParts: prepared.nativeFallbackParts,
        finalMessageText: prepared.nativeFinalText,
        sourceReplyWasDelivered: prepared.sourceReplyMirror.delivered,
      });
      expect(rows.nativeReplies).toMatchObject([
        { externalId: "original", text: "Original answer." },
        ...saved.map((text, i) => ({ externalId: "closing-" + i, text })),
      ]);
    },
  );

  it.each(["", "  "])("keeps a result-only answer before an empty success %j", (closing) => {
    const { context, tracking, send } = startSteeredTurn();
    tracking.onInputSubmitted(true, createSteerRecorder());
    send("Steered answer", true);
    const parser = createClaudeParser();
    const result = { type: "result", subtype: "success", session_id: "session" };
    parser.push(
      joinJsonlFrames(
        { type: "system", subtype: "init", session_id: "session" },
        { ...result, result: "Original answer", openclaw_interim_result: true },
        { ...result, result: closing },
        "",
      ),
    );
    parser.finish();
    const output = tracking.withExecutionEvidence(parser.getOutput()!);
    const preparedReply = prepareCliRunTerminalReply(context, output);
    const delivered = buildCliRunResult({
      context,
      output,
      preparedReply,
      usedHistoryPrompt: false,
      userTurnHandled: true,
      sessionBindingDisabled: false,
      preparedContextAgentMeta: {},
    });
    expect(delivered.payloads?.map((payload) => payload.text)).toEqual([
      "Steered answer",
      "Original answer",
    ]);
    const rows = resolveCliAssistantRows({
      output,
      cliSessionId: "session",
      nativeReplies: [],
      nativeFallbackParts: preparedReply.nativeFallbackParts,
      finalMessageText: preparedReply.nativeFinalText,
      sourceReplyWasDelivered: preparedReply.sourceReplyMirror.delivered,
    });
    expect(rows.text).toBe("Original answer");
    expect(rows.nativeIdentity).toBeUndefined();
    expect(rows.nativeReplies).toEqual([]);
  });

  it.each([
    { terminalFailure: { reason: "max_turns" as const } },
    { terminalInterruption: { reason: "aborted" as const } },
    { errorText: "failed" },
    { yielded: true as const },
  ])("does not turn an incomplete close into a completed answer for %j", (failure) => {
    const { context, tracking, send } = startSteeredTurn();
    tracking.onInputSubmitted(true, createSteerRecorder());
    send("Steered answer", true);
    const output = tracking.withExecutionEvidence({
      ...failure,
      text: "Original answer",
      rawFinalText: "",
      textParts: ["Original answer"],
      answerNativeIds: { 0: [] },
    });
    const prepared = prepareCliRunTerminalReply(context, output);
    expect(prepared.nativeFallbackParts).toBeUndefined();
    expect(prepared.text).not.toBe("Original answer");
  });

  it.each(["NO_REPLY", "Steered answer"])(
    "keeps completed answers when the closing result is %s",
    (closing) => {
      const { context, tracking, send } = startSteeredTurn();
      tracking.onInputSubmitted(true, createSteerRecorder());
      send("Steered answer", true);
      const output = tracking.withExecutionEvidence({
        text: ["Original answer", closing].join("\n"),
        textParts: ["Original answer", closing],
        answerNativeIds: { 0: ["original"] },
        rawFinalText: closing,
        taskNotificationClose: true,
        resumeCheckpointId: "closing",
      });
      const preparedReply = prepareCliRunTerminalReply(context, output);
      const result = buildCliRunResult({
        context,
        output,
        preparedReply,
        usedHistoryPrompt: false,
        userTurnHandled: true,
        sessionBindingDisabled: false,
        preparedContextAgentMeta: {},
      });
      expect(result.payloads?.map((payload) => payload.text)).toEqual([
        "Steered answer",
        "Original answer",
      ]);
      const rowParams = {
        output,
        cliSessionId: "session",
        nativeFallbackParts: preparedReply.nativeFallbackParts,
        finalMessageText: preparedReply.nativeFinalText,
        sourceReplyWasDelivered: preparedReply.sourceReplyMirror.delivered,
      };
      const original = {
        text: "Original answer",
        externalId: "original",
        cliSessionId: "session",
        timestamp: 1,
      };
      const rows = resolveCliAssistantRows({ ...rowParams, nativeReplies: [original] });
      expect(rows.nativeIdentity?.externalId).toBe("original");
      expect(rows.nativeReplies).toEqual([original]);
      expect(output.resumeCheckpointId).toBe("closing");
      const fallback = resolveCliAssistantRows({ ...rowParams, nativeReplies: [] });
      expect(fallback.text).toBe("Original answer");
      expect(fallback.nativeIdentity).toBeUndefined();
    },
  );

  it.each([false, true])(
    "keeps a separate silent checkpoint when the interim answer has a native row: %s",
    (hasOriginal) => {
      const { context, tracking, send } = startSteeredTurn();
      tracking.onInputSubmitted(true, createSteerRecorder());
      send("Steered answer", true);
      const output = tracking.withExecutionEvidence({
        text: "Original answer\nNO_REPLY",
        textParts: ["Original answer", "NO_REPLY"],
        answerNativeIds: { 0: hasOriginal ? ["original"] : [] },
        rawFinalText: "NO_REPLY",
        resumeCheckpointId: "closing",
      });
      const prepared = prepareCliRunTerminalReply(context, output);
      const closing = {
        cliSessionId: "session",
        externalId: "closing",
        text: "NO_REPLY",
        timestamp: 2,
      };
      const original = {
        ...closing,
        externalId: "original",
        text: "Original answer",
        timestamp: 1,
      };
      const nativeReplies = hasOriginal ? [original, closing] : [closing];
      const rows = resolveCliAssistantRows({
        output,
        cliSessionId: "session",
        nativeReplies,
        nativeFallbackParts: prepared.nativeFallbackParts,
        finalMessageText: prepared.nativeFinalText,
        sourceReplyWasDelivered: prepared.sourceReplyMirror.delivered,
      });
      expect(rows.nativeReplies).toEqual(
        hasOriginal ? nativeReplies : [{ text: "Original answer", interimIndex: 0 }, closing],
      );
      expect(rows.nativeIdentity?.externalId).toBe("closing");
      expect(rows.text).toBe("NO_REPLY");
    },
  );

  it.each([
    [true, false],
    [false, true],
    [false, false],
    [true, true],
  ])(
    "persists each completed answer in order (first native %s, second native %s)",
    (first, second) => {
      const { context, tracking, send } = startSteeredTurn();
      tracking.onInputSubmitted(true, createSteerRecorder());
      send("Steered answer", true);
      const textParts = ["First", "Second", "NO_REPLY"];
      const output = tracking.withExecutionEvidence({
        text: textParts.join("\n"),
        textParts,
        answerNativeIds: { 0: first ? ["one"] : [], 1: second ? ["two"] : [] },
        rawFinalText: "NO_REPLY",
        resumeCheckpointId: "closing",
      });
      const prepared = prepareCliRunTerminalReply(context, output);
      const native = (text: string, externalId: string) => ({
        text,
        externalId,
        cliSessionId: "session",
        timestamp: 1,
      });
      const closing = native("NO_REPLY", "closing");
      const one = native("First", "one");
      const two = native("Second", "two");
      const rows = resolveCliAssistantRows({
        output,
        cliSessionId: "session",
        nativeReplies: [...(first ? [one] : []), ...(second ? [two] : []), closing],
        nativeFallbackParts: prepared.nativeFallbackParts,
        finalMessageText: prepared.nativeFinalText,
        sourceReplyWasDelivered: prepared.sourceReplyMirror.delivered,
      });
      expect(rows.nativeReplies).toEqual([
        first ? one : { text: "First", interimIndex: 0 },
        second ? two : { text: "Second", interimIndex: 1 },
        closing,
      ]);
      expect(rows.nativeIdentity?.externalId).toBe("closing");
      expect(rows.text).toBe("NO_REPLY");
    },
  );

  it.each([
    { answer: "Summary.\n\nDetails.", native: ["Details."], expected: ["Summary.", "Details."] },
    {
      answer: "Summary.\n\nDetails.",
      native: ["Summary.", "Details."],
      expected: ["Summary.", "Details."],
    },
    {
      answer: "First.\n\nMiddle.\n\nLast.",
      native: ["Middle."],
      expected: ["First.", "Middle.", "Last."],
    },
    { answer: "Done.", native: ["Done."], expected: ["Done."] },
    { answer: "Done.", native: [], expected: ["Done."] },
  ])(
    "retains an independent answer $answer with native records $native",
    ({ answer, native, expected }) => {
      const { context, tracking, send } = startSteeredTurn();
      tracking.onInputSubmitted(true, createSteerRecorder());
      send("Done.", true);
      const textParts = [answer, "NO_REPLY"];
      const ids = native.map((_, i) => String(i));
      const output = tracking.withExecutionEvidence({
        text: textParts.join("\n"),
        textParts,
        answerNativeIds: { 0: ids },
        rawFinalText: "NO_REPLY",
        resumeCheckpointId: "closing",
      });
      const preparedReply = prepareCliRunTerminalReply(context, output);
      const result = buildCliRunResult({
        context,
        output,
        preparedReply,
        usedHistoryPrompt: false,
        userTurnHandled: true,
        sessionBindingDisabled: false,
        preparedContextAgentMeta: {},
      });
      expect(result.payloads?.map((p) => p.text)).toEqual(["Done.", answer]);
      const closing = {
        cliSessionId: "session",
        externalId: "closing",
        text: "NO_REPLY",
        timestamp: 2,
      };
      const records = native.map((text, i) => ({
        ...closing,
        text,
        externalId: String(i),
        timestamp: 1,
      }));
      const rows = resolveCliAssistantRows({
        output,
        cliSessionId: "session",
        nativeReplies: [...records, closing],
        nativeFallbackParts: preparedReply.nativeFallbackParts,
        sourceReplyWasDelivered: preparedReply.sourceReplyMirror.delivered,
      });
      expect(rows.nativeReplies.map((r) => r.text)).toEqual([...expected, "NO_REPLY"]);
      expect(rows.nativeReplies.filter((r) => "externalId" in r)).toEqual([...records, closing]);
      expect(rows.nativeIdentity?.externalId).toBe("closing");
      const keys = rows.nativeReplies.flatMap((r) => ("interimIndex" in r ? [r.interimIndex] : []));
      expect(new Set(keys).size).toBe(keys.length);
    },
  );

  it.each([true, false])(
    "keeps an identical independent closing result (native %s)",
    (hasNative) => {
      const { context, tracking, send } = startSteeredTurn();
      tracking.onInputSubmitted(true, createSteerRecorder());
      send("Done.", true);
      const output = tracking.withExecutionEvidence({
        text: "Done.",
        resumeCheckpointId: hasNative ? "closing" : undefined,
      });
      const preparedReply = prepareCliRunTerminalReply(context, output);
      const result = buildCliRunResult({
        context,
        output,
        preparedReply,
        usedHistoryPrompt: false,
        userTurnHandled: true,
        sessionBindingDisabled: false,
        preparedContextAgentMeta: {},
      });
      expect(result.payloads?.map((p) => p.text)).toEqual(["Done.", "Done."]);
      const nativeReplies = hasNative
        ? [{ cliSessionId: "session", externalId: "closing", text: "Done.", timestamp: 1 }]
        : [];
      const rows = resolveCliAssistantRows({
        output,
        cliSessionId: "session",
        nativeReplies,
        finalMessageText: preparedReply.nativeFinalText,
        sourceReplyWasDelivered: preparedReply.sourceReplyMirror.delivered,
      });
      expect(rows.text).toBe("Done.");
      expect(rows.nativeReplies).toEqual(nativeReplies);
      expect(rows.nativeIdentity?.externalId).toBe(output.resumeCheckpointId);
    },
  );

  it.each([
    "[Details](https://example.com)",
    "**Details**",
    "MoreDetailsHere",
    "See Details here.",
  ])("keeps %s intact around a native fragment", (answer) => {
    const original = {
      cliSessionId: "session",
      externalId: "original",
      text: "Details",
      timestamp: 1,
    };
    const closing = { ...original, text: "NO_REPLY", externalId: "closing" };
    const rows = resolveCliAssistantRows({
      output: { text: answer, answerNativeIds: { 0: ["original"] }, resumeCheckpointId: "closing" },
      cliSessionId: "session",
      nativeReplies: [original, closing],
      nativeFallbackParts: [answer, ""],
      sourceReplyWasDelivered: false,
    });
    expect(rows.nativeReplies).toEqual([{ ...original, text: answer }, closing]);
    expect(rows.nativeIdentity?.externalId).toBe("closing");
  });

  it.each(["Closing.", "Done."])(
    "retains a result-only answer before the independent close %s",
    (closing) => {
      const { context, tracking, send } = startSteeredTurn();
      tracking.onInputSubmitted(true, createSteerRecorder());
      send("Done.", true);
      tracking.onInputSubmitted(true, createSteerRecorder("Third input"));
      const textParts = ["Details.", closing];
      const output = tracking.withExecutionEvidence({
        text: textParts.join("\n"),
        textParts,
        answerNativeIds: { 0: [] },
        rawFinalText: closing,
      });
      const preparedReply = prepareCliRunTerminalReply(context, output);
      const result = buildCliRunResult({
        context,
        output,
        preparedReply,
        usedHistoryPrompt: false,
        userTurnHandled: true,
        sessionBindingDisabled: false,
        preparedContextAgentMeta: {},
      });
      expect(result.payloads?.map((p) => p.text)).toEqual(["Done.", ...textParts]);
      const rows = resolveCliAssistantRows({
        output,
        nativeReplies: [],
        nativeFallbackParts: preparedReply.nativeFallbackParts,
        finalMessageText: preparedReply.nativeFinalText,
        sourceReplyWasDelivered: preparedReply.sourceReplyMirror.delivered,
      });
      expect(rows.nativeReplies).toEqual([{ text: "Details.", interimIndex: 0 }]);
      expect(rows.text).toBe(closing);
    },
  );

  it.each([
    { name: "cleaned close", task: false, to: "123", expected: ["Details.", "Closing."] },
    { name: "interim task", task: false, to: "123", expected: ["Closing."] },
    { name: "interim task elsewhere", task: false, to: "456", expected: ["Done.", "Closing."] },
    { name: "standalone close", task: false, to: "123", expected: ["Done."] },
    { name: "ordinary close", task: false, to: "123", expected: ["Details.", "Done."] },
    { name: "task echo", task: true, to: "123", expected: ["Details."] },
    { name: "another chat", task: true, to: "456", expected: ["Details.", "Done."] },
  ])("checks Telegram text dedupe for $name", async ({ name, task, to, expected }) => {
    const context = buildPreparedCliRunContext();
    context.params.messageChannel = "telegram";
    const route = {
      messageProvider: "telegram",
      originatingTo: "123",
      messagingToolSentTargets: [
        { tool: "message", provider: "telegram", to: "123", text: "Done.", sourceReplyFinal: true },
      ],
      messagingToolSentTexts: ["Done."],
    };
    const interimTask = name.startsWith("interim task");
    const parser = createClaudeParser();
    const frame = (result: string, notification: boolean) => ({
      type: "result",
      session_id: "native",
      subtype: "success",
      result,
      ...(notification
        ? { origin: { kind: "task-notification" }, openclaw_current_input_task: true }
        : {}),
    });
    const close =
      name === "cleaned close" ? "NO_REPLY\nClosing." : interimTask ? "Closing." : "Done.";
    parser.push(
      joinJsonlFrames(
        { type: "system", subtype: "init", session_id: "native" },
        ...(name === "standalone close"
          ? []
          : [
              {
                ...frame(interimTask ? "Done." : "Details.", interimTask),
                openclaw_interim_result: true,
              },
            ]),
        frame(close, task),
        "",
      ),
    );
    parser.finish();
    const output = {
      ...parser.getOutput()!,
      pendingUserReply: true as const,
      didSendViaMessagingTool: true,
      didDeliverSourceReplyViaMessageTool: true,
      ...route,
    };
    const preparedReply = prepareCliRunTerminalReply(context, output);
    const result = buildCliRunResult({
      context,
      output,
      preparedReply,
      usedHistoryPrompt: false,
      userTurnHandled: true,
      sessionBindingDisabled: false,
      preparedContextAgentMeta: {},
    });
    const dispatch = async (payloads: NonNullable<typeof result.payloads>) =>
      (
        await buildReplyPayloads({
          ...route,
          originatingTo: to,
          payloads,
          blockStreamingEnabled: false,
          blockReplyPipeline: null,
          replyToMode: "off",
        })
      ).replyPayloads.map((p) => p.text);
    expect(await dispatch([{ text: "Done." }])).toEqual(to === "123" ? [] : ["Done."]);
    expect(await dispatch(result.payloads ?? [])).toEqual(expected);
  });

  it.each(["hook", "mixed", "different responses", "unknown responses"])(
    "keeps uncovered paragraphs around native fragments for %s",
    (mode) => {
      const records: CliNativeReply[] = [];
      const parser = createClaudeParser({ onNativeReply: (r) => records.push(r) });
      const row = (uuid: string, text: string) => ({
        type: "assistant",
        session_id: "native",
        uuid,
        message: {
          role: "assistant",
          id:
            mode === "different responses"
              ? uuid
              : mode === "unknown responses"
                ? undefined
                : "response",
          content: [
            ...(mode === "mixed" && uuid === "prefix"
              ? [{ type: "thinking", thinking: "private" }]
              : []),
            { type: "text", text },
          ],
        },
      });
      const answer = "Intro.\n\n**Status:** Ready.\n\nRestart at 5.";
      parser.push(
        joinJsonlFrames(
          { type: "system", subtype: "init", session_id: "native" },
          row("prefix", "Status:"),
          row("answer", "Ready."),
          { type: "result", subtype: "success", result: answer, openclaw_interim_result: true },
          row("closing", "NO_REPLY"),
          { type: "result", subtype: "success", result: "NO_REPLY" },
          "",
        ),
      );
      parser.finish();
      const rows = resolveCliAssistantRows({
        output: parser.getOutput()!,
        nativeReplies: records,
        cliSessionId: "native",
        sourceReplyWasDelivered: false,
        preserveNativeWrites: mode === "hook",
        nativeFallbackParts: [answer, ""],
      });
      expect(rows.nativeReplies.map((r) => r.text)).toEqual([
        "Intro.",
        "Status:",
        "Ready.",
        "Restart at 5.",
        "NO_REPLY",
      ]);
      expect(rows.nativeReplies.filter((r) => "externalId" in r)).toEqual(records);
    },
  );

  it("keeps surrounding words once when native writes split a link in a sentence", () => {
    const text = "Read [Build report](https://example.com) today.";
    const first = { cliSessionId: "s", externalId: "start", timestamp: 1, text: "Read Build" };
    const last = { ...first, externalId: "end", text: "report today." };
    const closing = { ...first, externalId: "closing", text: "NO_REPLY" };
    const rows = resolveCliAssistantRows({
      output: { text: "NO_REPLY", answerNativeIds: { 0: ["start", "end"] } },
      nativeReplies: [first, last, closing],
      nativeFallbackParts: [text, ""],
      preserveNativeWrites: true,
      sourceReplyWasDelivered: false,
    });
    expect(rows.nativeReplies).toEqual([
      { ...first, text: "Read" },
      { ...last, text: "[Build report](https://example.com) today." },
      closing,
    ]);
  });

  it("keeps each native record for transcript hooks and falls back for a result-only answer", () => {
    const native = (text: string, externalId: string) => ({
      text,
      externalId,
      cliSessionId: "session",
      timestamp: 1,
    });
    const prefix = native("Status:", "prefix");
    const answer = native("Ready.", "answer");
    const closing = native("NO_REPLY", "closing");
    const rows = resolveCliAssistantRows({
      output: {
        text: "NO_REPLY",
        answerNativeIds: { 0: ["prefix", "answer"], 1: [] },
        resumeCheckpointId: "closing",
      },
      nativeFallbackParts: ["**Status:** Ready.", "More.", ""],
      nativeReplies: [prefix, answer, closing],
      sourceReplyWasDelivered: false,
      preserveNativeWrites: true,
      cliSessionId: "session",
    });
    expect(rows.nativeReplies).toEqual([
      prefix,
      answer,
      { text: "More.", interimIndex: 1 },
      closing,
    ]);
    expect(rows.nativeIdentity?.externalId).toBe("closing");
  });

  it.each([
    { mode: "separate", interim: true },
    { mode: "inline", interim: true },
    { mode: "inline", interim: true, empty: true },
    { mode: "separate", interim: false },
    { mode: "inline", interim: false },
  ])(
    "keeps $mode tool commentary off a result-only close with interim=$interim empty=$empty",
    ({ mode, interim, empty = false }) => {
      const { context, tracking, send } = startSteeredTurn();
      tracking.onInputSubmitted(true, createSteerRecorder());
      send("Steered answer", true);
      const replies: CliNativeReply[] = [];
      const parser = createClaudeParser({
        onNativeReply: (reply) => replies.push(reply),
        onNativeReplyPhase: (ids, phase) => {
          for (const reply of replies) {
            if (ids.includes(reply.externalId)) {
              reply.phase = phase;
            }
          }
        },
      });
      const result = { type: "result", subtype: "success", session_id: "session" };
      const row = (uuid: string, id: string, ...content: unknown[]) => ({
        type: "assistant",
        uuid,
        session_id: "session",
        message: { role: "assistant", id, content },
      });
      const progress = { type: "text", text: "Checking." };
      const tool = { type: "tool_use", name: "Read", id: "tool1", input: {} };
      parser.push(
        joinJsonlFrames(
          { type: "system", subtype: "init", session_id: "session" },
          ...(interim
            ? [
                row("first", "answer", { type: "text", text: "First." }),
                { ...result, result: "First.", openclaw_interim_result: true },
              ]
            : []),
          ...(mode === "separate"
            ? [row("note", "progress", progress), row("tool", "progress", tool)]
            : [row("note", "progress", progress, tool)]),
          { ...result, result: empty ? "" : "Closing." },
          "",
        ),
      );
      parser.finish();
      const output = tracking.withExecutionEvidence(parser.getOutput()!);
      const prepared = prepareCliRunTerminalReply(context, output);
      expect(output.resumeCheckpointId).toBe(mode === "separate" ? "tool" : "note");
      const rows = resolveCliAssistantRows({
        output,
        cliSessionId: "session",
        nativeReplies: replies,
        nativeFallbackParts: prepared.nativeFallbackParts,
        finalMessageText: prepared.nativeFinalText,
        sourceReplyWasDelivered: prepared.sourceReplyMirror.delivered,
      });
      expect(rows.nativeReplies).toMatchObject([
        ...(interim ? [{ externalId: "first", text: "First." }] : []),
        { externalId: "note", text: "Checking.", phase: "commentary" },
      ]);
      expect(rows.text).toBe(empty ? "First." : "Closing.");
      expect(rows.nativeIdentity?.externalId).toBe(empty ? "first" : undefined);
    },
  );

  it.each([
    { distinct: true, native: false },
    { distinct: false, native: false },
    { distinct: true, native: true },
    { distinct: true, native: true, terminal: true },
  ])("retains held answers across attributed replays %j", ({ distinct, native, terminal }) => {
    const { context, tracking, send } = startSteeredTurn();
    tracking.onInputSubmitted(true, createSteerRecorder());
    tracking.onInputSubmitted(true, createSteerRecorder());
    send("B is answered.", true);
    const live: string[] = [];
    const replies: CliNativeReply[] = [];
    const parser = createClaudeParser({
      onNativeReply: (reply) => replies.push(reply),
      isDeliveredTaskEcho: tracking.isDeliveredTaskEcho,
      onCompletedReply: (text) => live.push(text),
    });
    const result = { type: "result", subtype: "success", session_id: "native" };
    const answer = (id: string) => (terminal && id === "A" ? "Summary ready." : "Done.");
    const held = (id: string, index: number) => ({
      ...result,
      result: answer(id),
      origin: { kind: "task-notification" },
      openclaw_current_input_task: true,
      openclaw_answered_input_uuids: [id],
      openclaw_interim_result: !terminal || index < 2,
    });
    parser.push(
      joinJsonlFrames(
        ...["C", distinct ? "A" : "C", "C"].flatMap((id, index) =>
          native
            ? [
                {
                  type: "assistant",
                  uuid: "row-" + index,
                  session_id: "native",
                  message: {
                    role: "assistant",
                    id: "m" + index,
                    content: [{ type: "text", text: answer(id) }],
                  },
                },
                held(id, index),
              ]
            : [held(id, index)],
        ),
        ...(terminal ? [] : [{ ...result, result: "NO_REPLY" }]),
        "",
      ),
    );
    parser.finish();
    const output = tracking.withExecutionEvidence(parser.getOutput()!);
    const prepared = prepareCliRunTerminalReply(context, output);
    const expected = terminal
      ? ["Done.", "Summary ready."]
      : distinct
        ? ["Done.", "Done."]
        : ["Done."];
    expect(live).toEqual(expected);
    if (terminal) {
      const completed = buildCliRunResult({
        context,
        output,
        preparedReply: prepared,
        assistantTranscriptOwned: true,
        assistantTranscriptIdempotencyKey: "saved",
        effectiveCliSessionId: "native",
        usedHistoryPrompt: false,
        userTurnHandled: true,
        sessionBindingDisabled: false,
        preparedContextAgentMeta: {},
      });
      expect(completed.payloads?.map((part) => part.text)).toEqual(["B is answered.", ...expected]);
    }
    const rows = resolveCliAssistantRows({
      cliSessionId: "native",
      output,
      nativeReplies: replies,
      nativeFallbackParts: prepared.nativeFallbackParts,
      finalMessageText: prepared.nativeFinalText,
      sourceReplyWasDelivered: prepared.sourceReplyMirror.delivered,
    });
    if (native) {
      expect(rows.nativeReplies).toMatchObject([
        { externalId: "row-0", text: "Done." },
        { externalId: "row-1", text: expected[1] },
        { externalId: "row-2", text: "NO_REPLY" },
      ]);
      expect(rows.nativeIdentity?.externalId).toBe("row-2");
      return;
    }
    expect([...rows.nativeReplies.map((row) => row.text), rows.text]).toEqual(expected);
  });

  it("publishes a terminal task replay once for final-only delivery", () => {
    const context = buildPreparedCliRunContext();
    context.params.finalAnswerOnly = true;
    const parser = createClaudeParser();
    const result = {
      type: "result",
      subtype: "success",
      session_id: "native",
      result: "Report ready.",
      origin: { kind: "task-notification" },
      openclaw_current_input_task: true,
      openclaw_answered_input_uuids: ["A"],
    };
    parser.push(joinJsonlFrames({ ...result, openclaw_interim_result: true }, result, ""));
    parser.finish();
    const output = parser.getOutput()!;
    const preparedReply = prepareCliRunTerminalReply(context, output);
    const completed = buildCliRunResult({
      context,
      output,
      preparedReply,
      usedHistoryPrompt: false,
      userTurnHandled: true,
      sessionBindingDisabled: false,
      preparedContextAgentMeta: {},
    });
    expect(completed.payloads?.map((p) => p.text)).toEqual(["Report ready."]);
  });

  it.each(
    [
      { attributed: false, preview: false },
      { attributed: false, preview: true },
      { attributed: true, preview: false },
      { attributed: true, preview: true },
    ].flatMap(({ attributed, preview }) =>
      ["MEDIA:/tmp/chart.png", "[[audio_as_voice]]\nMEDIA:/tmp/clip.ogg", ""].map((attachment) => ({
        attributed,
        attachment,
        preview,
      })),
    ),
  )("keeps unsent terminal media: %j", ({ attributed, attachment, preview }) => {
    const { context, tracking, send } = startSteeredTurn();
    tracking.onInputSubmitted(true, createSteerRecorder());
    const sent = attributed ? "B is answered." : "Done.";
    const accepted = attributed ? "Done." : "Summary ready.";
    send(sent, true, "/tmp/sent.png");
    context.params.messageChannel = "telegram";
    const parser = createClaudeParser({
      omitPreToolText: !preview,
      onCommentaryText: preview ? () => undefined : undefined,
      isDeliveredTaskEcho: tracking.isDeliveredTaskEcho,
      isDeliveredTaskMedia: tracking.isDeliveredTaskMedia,
    });
    const result = {
      type: "result",
      subtype: "success",
      session_id: "session",
      ...(attributed && {
        origin: { kind: "task-notification" },
        openclaw_current_input_task: true,
        openclaw_answered_input_uuids: ["A"],
      }),
    };
    parser.push(
      joinJsonlFrames(
        { type: "system", subtype: "init", session_id: "session" },
        { ...result, result: accepted, openclaw_interim_result: true },
        claudeMessageStart(),
        claudeTextDelta("Checking.\nMEDIA:/tmp/sent.png\n" + attachment),
        claudeBlockStart({ type: "tool_use", id: "read", name: "Read", input: {} }, 1),
        claudeBlockStop(1),
        claudeMessageStop(),
        claudeMessageStart(),
        claudeTextDelta("Done."),
        {
          ...result,
          result: "Done.",
          origin: { kind: "task-notification" },
          openclaw_current_input_task: true,
        },
        "",
      ),
    );
    parser.finish();
    const output = tracking.withExecutionEvidence(parser.getOutput()!);
    expect(tracking.isDeliveredTaskMedia("/tmp/sent.png")).toBe(true);
    for (const withMirror of [true, false]) {
      const evidence = withMirror
        ? output
        : { ...output, messagingToolSourceReplyPayloads: undefined };
      const preparedReply = prepareCliRunTerminalReply(context, evidence);
      const delivered = buildCliRunResult({
        context,
        output: evidence,
        preparedReply,
        usedHistoryPrompt: false,
        userTurnHandled: true,
        sessionBindingDisabled: false,
        preparedContextAgentMeta: {},
      });
      expect(preparedReply.text).toBe([accepted, attachment].filter(Boolean).join("\n"));
      expect(delivered.payloads?.map((p) => p.text)).toEqual(
        [withMirror && sent, accepted, attachment].filter(Boolean),
      );
    }
  });

  it.each(["note", "held", "media", "voice"])(
    "preserves pre-tool content when suppressing an interim task echo: %s",
    (mode) => {
      const { context, tracking, send } = startSteeredTurn();
      tracking.onInputSubmitted(true, createSteerRecorder());
      send("Build green.", true);
      const media = mode === "media" || mode === "voice";
      const attachment =
        mode === "voice" ? "[[audio_as_voice]]\nMEDIA:/tmp/clip.ogg" : "MEDIA:/tmp/chart.png";
      const live: string[] = [];
      const replies: CliNativeReply[] = [];
      const parser = createClaudeParser({
        omitPreToolText: media,
        isDeliveredTaskMedia: (url) => url === "/tmp/sent.png",
        isDeliveredTaskEcho: tracking.isDeliveredTaskEcho,
        onCompletedReply: (text) => live.push(text),
        onNativeReply: (reply) => replies.push(reply),
      });
      const result = { type: "result", subtype: "success", session_id: "session" };
      parser.push(
        joinJsonlFrames(
          { type: "system", subtype: "init", session_id: "session" },
          claudeMessageStart(),
          claudeTextDelta(media ? "Checking.\nMEDIA:/tmp/sent.png\n" + attachment : "Checking."),
          claudeBlockStart({ type: "tool_use", id: "read", name: "Read", input: {} }, 1),
          claudeBlockStop(1),
          claudeMessageStop(),
          claudeMessageStart(),
          claudeTextDelta("Build green."),
          {
            ...result,
            result: "Build green.",
            origin: { kind: "task-notification" },
            openclaw_current_input_task: true,
            openclaw_interim_result: true,
          },
          ...(mode === "held"
            ? [{ ...result, result: "Original answer.", openclaw_interim_result: true }]
            : []),
          { ...result, result: "NO_REPLY" },
          "",
        ),
      );
      parser.finish();
      const output = tracking.withExecutionEvidence(parser.getOutput()!);
      const prepared = prepareCliRunTerminalReply(context, output);
      if (media) {
        expect(live).toEqual([attachment]);
        expect(prepared.text).toBe(attachment);
        return;
      }
      expect(live).toEqual(mode === "held" ? ["Original answer."] : []);
      const rows = resolveCliAssistantRows({
        output,
        nativeReplies: replies,
        nativeFallbackParts: prepared.nativeFallbackParts,
        finalMessageText: prepared.nativeFinalText,
        sourceReplyWasDelivered: prepared.sourceReplyMirror.delivered,
      });
      if (mode === "held") {
        expect(rows.text).toBe("Original answer.");
        expect(rows.finalRow).toBeUndefined();
      }
      expect(rows.nativeReplies).toMatchObject([{ text: "Checking.", offset: expect.any(Number) }]);
    },
  );

  it("keeps a task answer that matches only a progress post", () => {
    const { context, tracking, send } = startSteeredTurn();
    tracking.onInputSubmitted(true, createSteerRecorder());
    send("Build green.", false);
    send("B is answered.", true);
    const parser = createClaudeParser({ isDeliveredTaskEcho: tracking.isDeliveredTaskEcho });
    parser.push(
      joinJsonlFrames(
        {
          type: "result",
          subtype: "success",
          session_id: "native",
          result: "Build green.",
          origin: { kind: "task-notification" },
          openclaw_current_input_task: true,
        },
        "",
      ),
    );
    parser.finish();
    const output = tracking.withExecutionEvidence(parser.getOutput()!);
    const preparedReply = prepareCliRunTerminalReply(context, output);
    const result = buildCliRunResult({
      context,
      output,
      preparedReply,
      usedHistoryPrompt: false,
      userTurnHandled: true,
      sessionBindingDisabled: false,
      preparedContextAgentMeta: {},
    });
    expect(result.payloads?.map((p) => p.text)).toEqual([
      "Build green.",
      "B is answered.",
      "Build green.",
    ]);
    expect(preparedReply.nativeFinalText).toBe("Build green.");
  });

  it.each(["repeat", "narration", "held-silent", "held-streamed"])(
    "persists a result-only close once after an interim answer: %s",
    (mode) => {
      const context = buildPreparedCliRunContext();
      const replies: CliNativeReply[] = [];
      const parser = createClaudeParser({
        omitPreToolText: mode !== "held-streamed",
        onNativeReply: (r) => replies.push(r),
      });
      const result = { type: "result", subtype: "success", session_id: "session" };
      const note = "Reading the file.";
      const repeat = mode === "repeat";
      parser.push(
        joinJsonlFrames(
          { type: "system", subtype: "init", session_id: "session" },
          { ...result, result: "First answer.", openclaw_interim_result: true },
          ...(repeat
            ? [{ ...result, result: "Second answer.", openclaw_interim_result: true }]
            : [
                claudeMessageStart(),
                claudeTextDelta(note),
                claudeBlockStart({ type: "tool_use", id: "read", name: "Read", input: {} }, 1),
                claudeBlockStop(1),
                claudeMessageStop(),
                claudeMessageStart(),
                claudeTextDelta("Second answer."),
              ]),
          ...(mode.startsWith("held-")
            ? [
                {
                  type: "assistant",
                  uuid: "answer",
                  session_id: "session",
                  message: {
                    role: "assistant",
                    content: [{ type: "text", text: "Second answer." }],
                  },
                },
                { ...result, result: "Second answer.", openclaw_interim_result: true },
                {
                  type: "assistant",
                  uuid: "silent",
                  session_id: "session",
                  message: { role: "assistant", content: [{ type: "text", text: "NO_REPLY" }] },
                },
                { ...result, result: "NO_REPLY" },
              ]
            : [{ ...result, result: "Second answer." }]),
          "",
        ),
      );
      parser.finish();
      const output = parser.getOutput()!;
      const prepared = prepareCliRunTerminalReply(context, output);
      const rows = resolveCliAssistantRows({
        output,
        cliSessionId: "session",
        nativeReplies: replies,
        deliveryText: (output.streamedTextParts ?? output.textParts)?.join("\n\n"),
        nativeFallbackParts: prepared.nativeFallbackParts,
        finalMessageText: prepared.nativeFinalText,
        sourceReplyWasDelivered: false,
      });
      if (mode.startsWith("held-")) {
        expect(rows.nativeIdentity?.externalId).toBe("silent");
        expect(rows.nativeReplies[1]).toMatchObject({ offset: 15, text: note });
        expect(rows.nativeReplies.map((row) => row.text)).toEqual([
          "First answer.",
          note,
          "Second answer.",
          "NO_REPLY",
        ]);
        return;
      }
      expect(rows.nativeIdentity).toBeUndefined();
      expect([...rows.nativeReplies.map((row) => row.text), rows.text]).toEqual(
        repeat ? ["First answer.", "Second answer."] : ["First answer.", note, "Second answer."],
      );
    },
  );

  it.each([
    { interim: true, native: false, warning: false, thinking: false },
    { interim: false, native: true, warning: true, thinking: false },
    { interim: true, native: true, warning: true, thinking: false },
    { interim: true, native: true, warning: false, thinking: true },
    { interim: true, native: true, warning: true, thinking: true },
  ])(
    "saves each ordinary WebChat answer once with %j",
    ({ interim, native, warning, thinking }) => {
      const context = buildPreparedCliRunContext();
      context.params.messageChannel = "webchat";
      const replies: CliNativeReply[] = [];
      const parser = createClaudeParser({ onNativeReply: (reply) => replies.push(reply) });
      const result = { type: "result", subtype: "success", session_id: "session" };
      const row = (uuid: string, block: object) => ({
        type: "assistant",
        uuid,
        session_id: "session",
        message: { id: "response", role: "assistant", content: [block] },
      });
      const final = thinking ? "Status:Ready." : "Closing.";
      parser.push(
        joinJsonlFrames(
          { type: "system", subtype: "init", session_id: "session" },
          ...(interim
            ? [{ ...result, result: "First answer.", openclaw_interim_result: true }]
            : []),
          ...(thinking
            ? [
                row("prefix", { type: "text", text: "Status:" }),
                row("answer", { type: "text", text: "Ready." }),
                row("checkpoint", {
                  type: "thinking",
                  thinking: "Internal.",
                  signature: "fixture",
                }),
              ]
            : native
              ? [row("answer", { type: "text", text: final })]
              : []),
          ...(warning ? [{ type: "system", subtype: "notification", key: "stop-hook-error" }] : []),
          { ...result, result: final },
          "",
        ),
      );
      parser.finish();
      const output = parser.getOutput()!;
      const prepared = prepareCliRunTerminalReply(context, output);
      const rows = resolveCliAssistantRows({
        output,
        cliSessionId: "session",
        nativeReplies: replies,
        nativeFallbackParts: prepared.nativeFallbackParts,
        finalMessageText: prepared.nativeFinalText,
        sourceReplyWasDelivered: prepared.sourceReplyMirror.delivered,
      });
      expect(rows.nativeIdentity?.externalId).toBe(
        thinking ? "checkpoint" : native ? "answer" : undefined,
      );
      const prefix = rows.nativeReplies.filter(
        (entry) => !("externalId" in entry && entry.externalId === rows.nativeIdentity?.externalId),
      );
      expect([...prefix.map((entry) => entry.text), rows.text]).toEqual(
        interim ? ["First answer.", final] : [final],
      );
    },
  );

  it.each(["First.", "Unmatched."])(
    "keeps the interim checkpoint for %s off a result-only close",
    (text) => {
      const replies: CliNativeReply[] = [];
      const parser = createClaudeParser({ onNativeReply: (reply) => replies.push(reply) });
      const result = { type: "result", subtype: "success", session_id: "session" };
      parser.push(
        joinJsonlFrames(
          { type: "system", subtype: "init", session_id: "session" },
          {
            type: "assistant",
            uuid: "first",
            session_id: "session",
            message: { role: "assistant", content: [{ type: "text", text }] },
          },
          { ...result, result: "First.", openclaw_interim_result: true },
          { ...result, result: "Last." },
          "",
        ),
      );
      parser.finish();
      const output = parser.getOutput()!;
      expect(output.resumeCheckpointId).toBe("first");
      const rows = resolveCliAssistantRows({
        output: { ...output, pendingUserReply: true },
        cliSessionId: "session",
        nativeReplies: replies,
        nativeFallbackParts: ["First.", ""],
        finalMessageText: "Last.",
        sourceReplyWasDelivered: false,
      });
      expect(rows.nativeReplies).toContainEqual(
        expect.objectContaining({ externalId: "first", text }),
      );
      expect(rows.nativeReplies.map((row) => row.text)).toEqual(
        text === "First." ? ["First."] : ["Unmatched.", "First."],
      );
      expect(rows.text).toBe("Last.");
      expect(rows.nativeIdentity).toBeUndefined();
    },
  );

  it.each(["Checking.\n\nOriginal answer.", "Checking. Original answer."])(
    "keeps native commentary once in %s",
    (text) => {
      const progress = {
        cliSessionId: "session",
        messageId: "turn",
        externalId: "note",
        timestamp: 1,
        text: "Checking.",
        phase: "commentary" as const,
      };
      const answer = {
        cliSessionId: "session",
        messageId: "turn",
        externalId: "answer",
        timestamp: 2,
        text: "Original answer.",
      };
      const closing = { ...answer, externalId: "closing", text: "NO_REPLY" };
      const rows = resolveCliAssistantRows({
        output: { text: "NO_REPLY", answerNativeIds: { 0: ["note", "answer"] } },
        nativeReplies: [progress, answer, closing],
        nativeFallbackParts: [text, ""],
        sourceReplyWasDelivered: false,
      });
      expect(rows.nativeReplies).toEqual([progress, answer, closing]);
    },
  );

  it("does not borrow a later native record for the same words before a textless checkpoint", () => {
    const textParts = ["First. Details.", "Details.", "NO_REPLY"];
    const later = { cliSessionId: "session", externalId: "later", text: "Details.", timestamp: 1 };
    const rows = resolveCliAssistantRows({
      output: {
        text: textParts.join("\n"),
        textParts,
        answerNativeIds: { 0: [], 1: ["later"] },
        resumeCheckpointId: "thinking",
      },
      cliSessionId: "session",
      nativeReplies: [later],
      nativeFallbackParts: ["First. Details.", "Details.", ""],
      sourceReplyWasDelivered: false,
    });
    expect(rows.nativeReplies).toEqual([{ interimIndex: 0, text: "First. Details." }, later]);
    expect(rows.nativeIdentity?.externalId).toBe("later");
  });

  it("keeps a final send that repeats an earlier progress send", () => {
    const tracking = createCliToolTracking(buildPreparedCliRunContext());
    const name = "mcp__openclaw__message";
    for (const final of [false, true]) {
      const toolCallId = `send-final-${final}`;
      tracking.handleCliToolUseStart({
        toolCallId,
        name,
        kind: "mcp_tool_use",
        args: {
          action: "send",
          channel: "test-channel",
          target: "chat123",
          message: "done",
          final,
        },
      });
      tracking.handleCliToolResult({
        toolCallId,
        name,
        isError: false,
        result: { details: { status: "sent" } },
      });
    }
    const result = tracking.withExecutionEvidence({ text: "done" });
    expect(result.messagingToolSentTargets?.map(isProgressSend)).toEqual([true, false]);
  });
});

describe("CLI user message excerpt capture", () => {
  it("resolves user excerpts on normal and failover turns and blocks host or memory turns", () => {
    const persisted = {
      role: "user" as const,
      content: "Store backups in the encrypted archive bucket.",
      timestamp: 1_700_000_000_000,
    };
    const recorder = {
      getPersistedMessage: () => persisted,
    };

    const runCase = (overrides: Record<string, unknown>) => {
      const context = buildPreparedCliRunContext();
      Object.assign(context.params, { userTurnTranscriptRecorder: recorder, ...overrides });
      const activate = vi.fn();
      context.preparedBackend.mcpClientGrantCapture = {
        transportToken: "test-token",
        adoptProcessToken: vi.fn(),
        revokeProcessToken: vi.fn(),
        activate,
        deactivate: vi.fn(),
      };
      const tracking = createCliToolTracking(context);
      tracking.beginGatewayCapture("excerpt-test", () => {});
      const getCurrentUserMessages = activate.mock.calls[0]?.[2];
      tracking.finalizeCapture(() => {});
      return resolveOpenClawPluginToolInputs({
        options: { getCurrentUserMessages },
      }).context;
    };

    const normal = runCase({ trigger: "user" });
    expect(normal.resolveUserMessageExcerpt?.("encrypted archive bucket")).toBe(
      "encrypted archive bucket",
    );
    expect(normal.resolveUserMessageExcerpt?.("Assistant fabricated quote")).toBeUndefined();

    const failover = runCase({ trigger: "user", suppressNextUserMessagePersistence: true });
    expect(failover.resolveUserMessageExcerpt?.("encrypted archive bucket")).toBe(
      "encrypted archive bucket",
    );
    expect(
      failover.resolveUserMessageExcerpt?.(
        "[Retry after the previous model attempt failed or timed out]",
      ),
    ).toBeUndefined();

    const host = runCase({ promptOrigin: "host", trigger: "user" });
    expect(host.resolveUserMessageExcerpt?.("encrypted archive bucket")).toBeUndefined();

    const memory = runCase({ trigger: "memory" });
    expect(memory.resolveUserMessageExcerpt?.("encrypted archive bucket")).toBeUndefined();
  });

  it("keeps the opener quotable after steering and leaves host and unsaved input out", () => {
    const saved = (content: string) => ({
      ...createSteerRecorder(content),
      getPersistedMessage: () => ({ role: "user" as const, content, timestamp: 1 }),
    });
    const context = buildPreparedCliRunContext();
    Object.assign(context.params, {
      trigger: "user",
      userTurnTranscriptRecorder: saved("Send it from the billing account."),
    });
    const activate = vi.fn();
    context.preparedBackend.mcpClientGrantCapture = {
      transportToken: "test-token",
      adoptProcessToken: vi.fn(),
      revokeProcessToken: vi.fn(),
      activate,
      deactivate: vi.fn(),
    };
    const tracking = createCliToolTracking(context);
    tracking.beginGatewayCapture("steered-excerpt-test", () => {});
    const { resolveUserMessageExcerpt: quote } = resolveOpenClawPluginToolInputs({
      options: { getCurrentUserMessages: activate.mock.calls[0]?.[2] },
    }).context;
    tracking.onInputSubmitted(true, saved("Attach the signed copy."));
    tracking.onInputSubmitted(false);
    tracking.onInputSubmitted(true, createSteerRecorder());

    expect(quote?.("Send it from the billing account.")).toBe("Send it from the billing account.");
    expect(quote?.("Attach the signed copy.")).toBe("Attach the signed copy.");
    expect(quote?.("Words nobody sent")).toBeUndefined();
    tracking.finalizeCapture(() => {});
  });
});
