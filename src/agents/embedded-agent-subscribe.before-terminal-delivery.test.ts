import assert from "node:assert/strict";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { getReplyPayloadMetadata } from "../auto-reply/reply-payload.js";
import type { AssistantMessage } from "../llm/types.js";
import { RUN_LIVENESS_JOIN_TIMEOUT_MS } from "./embedded-agent-runner/run/abortable.js";
import { buildEmbeddedRunPayloads } from "./embedded-agent-runner/run/payloads.js";
import { readSubscriptionCompletionEvidence } from "./embedded-agent-runner/run/subscription-completion-evidence.js";
import { recordEmbeddedToolReceipt } from "./embedded-agent-runner/tool-send-receipts.js";
import {
  createSubscribedSessionHarness,
  emitAssistantTextDelta,
  emitToolRun,
} from "./embedded-agent-subscribe.e2e-harness.js";
import { createEnteredGate } from "./entered-gate.test-support.js";
import { taskCompletionEvents } from "./subagent-test-fixtures.test-helpers.js";
import { makeAgentAssistantMessage } from "./test-helpers/agent-message-fixtures.js";
import { textAssistant, textToolResult } from "./test-helpers/sparse-transcript.test-support.js";

const visibleTexts = (replies: { text?: unknown }[]) =>
  replies.map(({ text }) => text).filter(Boolean);
type Options = Parameters<typeof createSubscribedSessionHarness>[0];
const subscriptions: ReturnType<typeof createSubscribedSessionHarness>["subscription"][] = [];
afterEach(() => {
  for (const subscription of subscriptions.splice(0)) {
    subscription.unsubscribe();
  }
});

function answer(text: string, stopReason: AssistantMessage["stopReason"] = "stop", phase?: string) {
  const signature = phase ? { textSignature: JSON.stringify({ v: 1, id: text, phase }) } : {};
  return assistantMessage([{ type: "text", text, ...signature }], stopReason);
}

const readCall = () => ({ type: "toolCall", id: "read", name: "read", arguments: {} }) as const;
const user = (content: string) => ({ role: "user" as const, content, timestamp: 0 });
const readResult = (text: string, isError = false, timestamp = 0) => ({
  ...textToolResult("read", "read", text, { isError }),
  isError,
  timestamp,
});
const assistantMessage = (
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"] = "stop",
) => makeAgentAssistantMessage({ content, stopReason });

function setup({ deferred = false, ...options }: Partial<Options> & { deferred?: boolean } = {}) {
  const onBlockReply = vi.fn(options.onBlockReply);
  const onPartialReply = vi.fn(options.onPartialReply);
  const onAgentEvent = vi.fn(options.onAgentEvent);
  const { emit, session, subscription } = createSubscribedSessionHarness({
    runId: "terminal-delivery",
    blockReplyBreak: "message_end",
    ...(deferred ? { onBeforeTerminalDelivery: async () => undefined } : {}),
    ...options,
    onBlockReply,
    onPartialReply,
    onAgentEvent,
  });
  subscriptions.push(subscription);
  const message = (value: AssistantMessage, stream = true) => {
    emit({ type: "message_start", message: value });
    for (const [contentIndex, content] of stream ? value.content.entries() : []) {
      if (content.type !== "text") {
        continue;
      }
      const partial = { ...value, content: value.content.slice(0, contentIndex + 1) };
      for (const update of [
        { type: "text_delta", delta: content.text },
        { type: "text_end", content: content.text },
      ]) {
        emit({
          type: "message_update",
          message: partial,
          assistantMessageEvent: { ...update, contentIndex, partial },
        });
      }
    }
    emit({ type: "message_end", message: value });
  };
  const tool = (
    toolName = "read",
    result: unknown = { content: [{ type: "text", text: "Read complete." }] },
    isError = false,
    toolCallId = toolName,
  ) => {
    emitToolRun({ emit, toolName, toolCallId, args: {}, result, isError });
  };
  const events = (stream: string) =>
    onAgentEvent.mock.calls
      .filter(([event]) => event.stream === stream)
      .map(([event]) => event.data);
  const assistantEvents = () => events("assistant");
  const end = (messages: AssistantMessage[] = []) =>
    emit({ type: "agent_end", messages, willRetry: false });
  return {
    emit,
    session,
    subscription,
    message,
    tool,
    onBlockReply,
    onPartialReply,
    onAgentEvent,
    replies: () => onBlockReply.mock.calls.map(([payload]) => payload),
    partials: () => onPartialReply.mock.calls.map(([payload]) => payload),
    turn: (value: AssistantMessage, toolResults: readonly unknown[] = []) =>
      emit({ type: "turn_end", message: value, toolResults }),
    rawMessage: (value: unknown) => {
      emit({ type: "message_start", message: value });
      emit({ type: "message_end", message: value });
    },
    end,
    finish: async (messages: AssistantMessage[] = []) => {
      end(messages);
      await subscription.waitForPendingEvents();
    },
    drain: () => subscription.waitForPendingEvents(),
    assistantEvents,
    hasAssistantText: (text: string) => assistantEvents().some((data) => data.text === text),
    lifecycleEnded: () => events("lifecycle").some((data) => data.phase === "end"),
  };
}

function expectMediaState(h: ReturnType<typeof setup>, pending: unknown, visible: number) {
  expect({
    pending: h.subscription.getPendingToolMediaReply(),
    visible: h.subscription.getVisibleBlockReplyCount(),
    delivered: h.subscription.hasToolMediaBlockReply(),
  }).toEqual({ pending, visible, delivered: visible > 0 });
}

function expectNoReplies(h: ReturnType<typeof setup>) {
  expect([h.replies(), h.partials(), h.assistantEvents()]).toEqual([[], [], []]);
}

function payloads(subscription: ReturnType<typeof setup>["subscription"]) {
  const currentAssistant = subscription.getCurrentAttemptAssistant();
  return buildEmbeddedRunPayloads({
    assistantTexts: subscription.assistantTexts,
    answerSegments: subscription.answerSegments,
    assistantMessageIndex: subscription.getLastAssistantTextMessageIndex(),
    lastAssistant: currentAssistant,
    currentAssistant: currentAssistant ?? null,
    sessionKey: "steered-answers",
  });
}

const attachment = { path: "/tmp/generated.opus", mimeType: "audio/ogg", name: "generated.opus" };
const internalEvents = taskCompletionEvents({
  source: "music_generation",
  mediaUrls: [attachment.path],
  attachments: [attachment],
});
const generatedMedia = {
  mediaUrls: ["/tmp/generated.opus"],
  attachments: [{ ...attachment, trustedLocalMedia: true }],
  audioAsVoice: undefined,
  trustedLocalMedia: true,
};
const voiceMedia = { mediaUrls: ["/tmp/reply.opus"], audioAsVoice: true };
const voiceResult = { details: { media: { mediaUrl: "/tmp/reply.opus", audioAsVoice: true } } };

it.each(["suppress", "reject"] as const)(
  "joins the pending gate and handles %s",
  async (decision) => {
    const gate = createDeferred<void | { suppressTerminalDelivery: true }>();
    const entered = createDeferred();
    const onBeforeTerminalDelivery = vi.fn(() => {
      entered.resolve();
      return gate.promise;
    });
    const h = setup({ onBeforeTerminalDelivery });
    const message = answer("Visible stream.");
    h.message(message);
    expectNoReplies(h);
    h.end([message]);
    await entered.promise;
    expect(onBeforeTerminalDelivery).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        hasAssistantVisibleText: true,
        isError: false,
        incompleteTerminalAssistant: false,
        willRetry: false,
      }),
    );
    const drained = vi.fn();
    const draining = h.drain().then(drained);
    await Promise.resolve();
    expect(drained).not.toHaveBeenCalled();
    if (decision === "reject") {
      gate.reject(new Error("hook failed"));
    } else {
      gate.resolve({ suppressTerminalDelivery: true });
    }
    await draining;
    expect(h.lifecycleEnded()).toBe(decision !== "suppress");
    if (decision === "suppress") {
      expectNoReplies(h);
    } else {
      const delta = expect.objectContaining({ text: "Visible stream.", delta: "Visible stream." });
      expect(h.onBlockReply).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ text: "Visible stream." }),
        { assistantMessageIndex: 1 },
      );
      expect(h.onPartialReply).toHaveBeenCalledWith(delta);
      expect(h.assistantEvents()).toEqual([delta]);
    }
  },
);
it.each(["release", "abort", "unsubscribe", "abort after deadline", "abort after cutoff"] as const)(
  "keeps deferred media under the terminal decision after approval interruption (%s)",
  async (action) => {
    const notice = createEnteredGate();
    const decision = createEnteredGate();
    const flush = vi.fn();
    const h = setup({
      internalEvents,
      onToolResult: notice.hold,
      onBeforeTerminalDelivery: decision.hold,
      onBlockReplyFlush: flush,
    });
    const reply = answer("Here is your track.");
    h.message(reply, false);
    await h.drain();
    expectMediaState(h, null, 0);
    h.tool("exec", { details: { status: "approval-unavailable", reason: "no-approval-route" } });
    await notice.entered;
    if (action === "abort after deadline") {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        h.end([reply]);
        await vi.advanceTimersByTimeAsync(RUN_LIVENESS_JOIN_TIMEOUT_MS);
      } finally {
        vi.useRealTimers();
      }
    } else {
      h.end([reply]);
      void h.subscription.interruptApprovalDelivery?.(action === "abort" ? "abort" : undefined);
    }
    notice.release();
    const drain = h.drain();
    try {
      await decision.waitForEntry(drain, "Skipped the terminal delivery decision");
      expectNoReplies(h);
      if (action === "unsubscribe") {
        h.subscription.unsubscribe();
      } else if (action === "abort after deadline" || action === "abort after cutoff") {
        void h.subscription.interruptApprovalDelivery?.("abort");
      }
    } finally {
      decision.release();
      await drain;
    }
    expect(h.subscription.getLastToolError()?.errorCode).toBe("approval_delivery_unconfirmed");
    if (action === "release") {
      expect(h.replies()).toEqual([
        expect.objectContaining({ mediaUrls: generatedMedia.mediaUrls }),
      ]);
      expect(flush).toHaveBeenCalledWith({ reason: "terminal" });
      expectMediaState(h, null, 1);
    } else {
      expectNoReplies(h);
      expect(flush).not.toHaveBeenCalledWith({ reason: "terminal" });
      expectMediaState(h, generatedMedia, 0);
    }
  },
);

it.each([false, true])(
  "returns staged media when unsubscribe interrupts approval (terminal queued: %s)",
  async (queued) => {
    const notice = createEnteredGate();
    const decide = vi.fn();
    const h = setup({
      internalEvents,
      onToolResult: notice.hold,
      onBeforeTerminalDelivery: decide,
    });
    const reply = answer("Completed track.");
    h.message(reply, false);
    await h.drain();
    expectMediaState(h, null, 0);
    h.tool("exec", { details: { status: "approval-unavailable", reason: "no-approval-route" } });
    await notice.entered;
    if (queued) {
      h.end([reply]);
    }
    h.subscription.unsubscribe();
    notice.release();
    await h.drain();
    expect(decide).not.toHaveBeenCalled();
    expectNoReplies(h);
    expectMediaState(h, generatedMedia, 0);
  },
);

it("returns staged media when unsubscribe skips an ordinary queued terminal", async () => {
  const boundary = createEnteredGate();
  const decide = vi.fn();
  const h = setup({
    internalEvents,
    onToolStreamBoundary: boundary.hold,
    onBeforeTerminalDelivery: decide,
  });
  const reply = answer("Completed track.");
  h.message(reply, false);
  await h.drain();
  expectMediaState(h, null, 0);
  h.tool("lookup");
  await boundary.entered;
  h.end([reply]);
  h.subscription.unsubscribe();
  boundary.release();
  await h.drain();
  expect(decide).not.toHaveBeenCalled();
  expectNoReplies(h);
  expectMediaState(h, generatedMedia, 0);
});

it.each(["suppress", "continue", "unsubscribe and suppress", "unsubscribe and release"])(
  "honors the active terminal decision after approval abort (%s)",
  async (action) => {
    const notice = createEnteredGate();
    const decision = createEnteredGate();
    const detach = vi.fn();
    const h = setup({
      internalEvents,
      onToolResult: notice.hold,
      onBeforeLifecycleTerminal: detach,
      onBeforeTerminalDelivery: async () => {
        await decision.hold();
        return {
          suppressTerminalDelivery: action.endsWith("suppress"),
          continueCurrentTurn: action === "continue",
        };
      },
    });
    const reply = answer("Completed track.");
    h.message(reply, false);
    await h.drain();
    h.tool("exec", { details: { status: "approval-unavailable", reason: "no-approval-route" } });
    await notice.entered;
    const drain = h.finish([reply]);
    void h.subscription.interruptApprovalDelivery?.();
    try {
      await decision.waitForEntry(drain, "No terminal decision");
      void h.subscription.interruptApprovalDelivery?.("abort");
      if (action.startsWith("unsubscribe")) {
        h.subscription.unsubscribe();
      }
      const evidence = readSubscriptionCompletionEvidence(h.subscription);
      expect(evidence.lastToolError?.errorCode).toBe("approval_delivery_unconfirmed");
      expect(evidence.toolMediaUrls).toBeUndefined();
    } finally {
      notice.release();
      decision.release();
      await drain;
    }
    expectNoReplies(h);
    expect(detach).not.toHaveBeenCalled();
    expect(h.lifecycleEnded()).toBe(false);
    expectMediaState(h, action.endsWith("suppress") ? null : generatedMedia, 0);
  },
);

it.each([false, true])(
  "keeps continuation delivery independent of earlier approval status (expired: %s)",
  async (expired) => {
    const notice = createEnteredGate();
    const decision = createEnteredGate();
    let first = true;
    const h = setup({
      onToolResult: notice.hold,
      onBeforeTerminalDelivery: async () => {
        if (first) {
          first = false;
          return { continueCurrentTurn: true };
        }
        await decision.hold();
        return undefined;
      },
    });
    if (expired) {
      h.tool("exec", { details: { status: "approval-unavailable", reason: "no-approval-route" } });
      await notice.entered;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const drain = h.finish();
        await vi.advanceTimersByTimeAsync(RUN_LIVENESS_JOIN_TIMEOUT_MS);
        await drain;
      } finally {
        vi.useRealTimers();
        notice.release();
      }
    } else {
      await h.finish();
    }
    h.emit({ type: "agent_start" });
    const reply = answer("Answer from the continuation.");
    h.message(reply, false);
    const drain = h.finish([reply]);
    try {
      await decision.waitForEntry(drain, "Missing continuation decision");
      expectNoReplies(h);
      void h.subscription.interruptApprovalDelivery?.("abort");
    } finally {
      decision.release();
      await drain;
    }
    expect(visibleTexts(h.replies())).toEqual(["Answer from the continuation."]);
    h.subscription.unsubscribe();
    expect(h.subscription.getLastToolError()?.errorCode).toBe(
      expired ? "approval_delivery_unconfirmed" : undefined,
    );
  },
);

it.each(["release", "suppress"])(
  "restores ordinary deferred media only after the terminal decision at unsubscribe (%s)",
  async (action) => {
    const decision = createEnteredGate();
    const h = setup({
      internalEvents,
      onBeforeTerminalDelivery: async () => {
        await decision.hold();
        return { suppressTerminalDelivery: action === "suppress" };
      },
    });
    const reply = answer("Your track.");
    h.message(reply, false);
    const drain = h.finish([reply]);
    try {
      await decision.waitForEntry(drain, "Missing decision");
      expectMediaState(h, null, 0);
      h.subscription.unsubscribe();
      expectMediaState(h, null, 0);
    } finally {
      decision.release();
      await drain;
    }
    expectNoReplies(h);
    expectMediaState(h, action === "release" ? generatedMedia : null, 0);
  },
);

it.each(["abort", "unsubscribe"])(
  "keeps settled media queued behind approval delivery on %s",
  async (action) => {
    const notice = createEnteredGate();
    const output = vi.fn().mockImplementationOnce(notice.hold);
    const h = setup({ builtinToolNames: new Set(["tts"]), onToolResult: output });
    h.tool("exec", { details: { status: "approval-unavailable", reason: "no-approval-route" } });
    await notice.entered;
    h.tool("tts", voiceResult);
    if (action === "unsubscribe") {
      h.subscription.unsubscribe();
    } else {
      void h.subscription.interruptApprovalDelivery?.("abort");
    }
    notice.release();
    await h.drain();
    expect(output).toHaveBeenCalledOnce();
    expectNoReplies(h);
    expectMediaState(h, voiceMedia, 0);
  },
);

it.each(["answer", "silent final", "answer and silent final"])(
  "keeps a queued completed answer before persisted input at unsubscribe (%s)",
  async (queued) => {
    const notice = createEnteredGate();
    const h = setup({ deferred: true, onToolResult: notice.hold });
    const completed = answer("First input complete.");
    h.message(
      queued === "silent final" ? completed : assistantMessage([readCall()], "toolUse"),
      false,
    );
    h.tool("exec", { details: { status: "approval-unavailable", reason: "no-approval-route" } });
    await notice.entered;
    if (queued !== "silent final") {
      h.message(completed, false);
    }
    if (queued !== "answer") {
      h.message(answer("NO_REPLY"), false);
    }
    h.rawMessage(user("Next question"));
    h.end();
    h.subscription.unsubscribe();
    notice.release();
    await h.drain();
    const replies = buildEmbeddedRunPayloads({
      sessionKey: "steered-answers",
      assistantTexts: h.subscription.assistantTexts,
      answerSegments: h.subscription.answerSegments,
      lastAssistant: undefined,
      lastToolError: h.subscription.getLastToolError(),
    });
    expect(replies.map((reply) => reply.text)).toEqual([
      "First input complete.",
      "⚠️ Approval message delivery is unconfirmed. The message may still arrive.",
    ]);
    expect(replies.every((reply) => getReplyPayloadMetadata(reply)?.precedingInputAnswer)).toBe(
      true,
    );
    const first = replies[0];
    expect(first && getReplyPayloadMetadata(first)?.assistantMessageIndex).toBe(
      queued === "silent final" ? 1 : 2,
    );
    expectNoReplies(h);
    expect(h.lifecycleEnded()).toBe(false);
  },
);

it.each(["abort", "cutoff"] as const)(
  "settles queued tool output without starting delivery on abort (%s)",
  async (reason) => {
    const notice = createEnteredGate();
    const output = vi.fn().mockImplementationOnce(notice.hold);
    const boundary = vi.fn();
    const flush = vi.fn();
    const h = setup({
      onToolResult: output,
      onToolStreamBoundary: boundary,
      onBlockReplyFlush: flush,
      shouldEmitToolResult: () => false,
      shouldEmitToolOutput: () => true,
    });
    h.tool("exec", { details: { status: "approval-unavailable", reason: "no-approval-route" } });
    await notice.entered;
    h.tool("lookup", { content: [{ type: "text", text: "Completed lookup." }] });
    void h.subscription.interruptApprovalDelivery?.(reason === "abort" ? "abort" : undefined);
    notice.release();
    await h.drain();
    expect(h.subscription.toolMetas.map(({ toolName }) => toolName)).toEqual(["exec", "lookup"]);
    expect.soft(output).toHaveBeenCalledTimes(reason === "abort" ? 1 : 2);
    expect.soft(boundary).toHaveBeenCalledTimes(reason === "abort" ? 0 : 1);
    expect(flush).toHaveBeenCalledTimes(reason === "abort" ? 1 : 2);
  },
);

it("settles persisted user input behind an approval without presenting after unsubscribe", async () => {
  const notice = createEnteredGate();
  const h = setup({ deferred: true, onToolResult: notice.hold });
  h.message(answer("Already answered."), false);
  const tool = { toolName: "message", toolCallId: "accepted" };
  h.emit({
    type: "tool_execution_start",
    ...tool,
    args: { action: "send", message: "Already answered.", final: true },
  });
  recordEmbeddedToolReceipt(
    h.session.sessionManager,
    tool.toolCallId,
    {
      messageDelivery: {
        status: "settled",
        sourceReplyDelivered: true,
        partialDelivery: false,
        createdThreadIds: [],
      },
    },
    true,
  );
  h.emit({ type: "tool_execution_end", ...tool, isError: false, result: { content: [] } });
  await h.drain();
  expect(h.subscription.getSourceReplyDeliveryState()).toBe("delivered");
  h.tool("exec", { details: { status: "approval-unavailable", reason: "no-approval-route" } });
  await notice.entered;
  h.rawMessage(user("Next question"));
  h.end();
  h.subscription.unsubscribe();
  notice.release();
  await h.drain();
  expect(h.subscription.answerSegments).toMatchObject([
    { sourceReplyDeliveryState: "delivered", approvalDeliveryUnconfirmed: true },
  ]);
  expect(h.subscription.getSourceReplyDeliveryState()).toBe("missing");
  expect(h.subscription.getLastToolError()).toBeUndefined();
  expectNoReplies(h);
  expect(h.lifecycleEnded()).toBe(false);
});

it.each(["unsubscribing", "aborting after cutoff"])(
  "does not start a terminal channel flush after %s during media delivery",
  async (action) => {
    const media = createEnteredGate();
    const notice = createEnteredGate();
    const flush = vi.fn();
    const h = setup({
      internalEvents,
      onBlockReply: media.hold,
      onBlockReplyFlush: flush,
      onToolResult: notice.hold,
    });
    if (action === "aborting after cutoff") {
      h.tool("exec", { details: { status: "approval-unavailable", reason: "no-approval-route" } });
      await notice.entered;
      void h.subscription.interruptApprovalDelivery?.();
      notice.release();
    }
    const drain = h.finish();
    try {
      await media.waitForEntry(drain, "Missing terminal media delivery");
      if (action === "unsubscribing") {
        h.subscription.unsubscribe();
      } else {
        void h.subscription.interruptApprovalDelivery?.("abort");
      }
    } finally {
      media.release();
      await drain;
    }
    expect(flush).not.toHaveBeenCalledWith({ reason: "terminal" });
    expect(h.lifecycleEnded()).toBe(action !== "unsubscribing");
  },
);

it.each(["synchronous", "deferred"] as const)(
  "preserves media ownership after %s delivery failures",
  async (kind) => {
    const deferred = kind === "deferred";
    const h = setup({
      deferred,
      ...(deferred ? { internalEvents } : { builtinToolNames: new Set(["tts"]) }),
      onBlockReply: () => {
        const error = new Error("delivery failed");
        if (deferred) {
          return Promise.reject(error);
        }
        throw error;
      },
    });
    if (!deferred) {
      h.tool("tts", voiceResult);
      await h.drain();
    }
    const media = deferred ? generatedMedia : voiceMedia;
    expect(h.subscription.getPendingToolMediaReply()).toEqual(media);
    if (deferred) {
      h.message(answer("Here is your track."), false);
      h.message(answer("Updated answer."), false);
    }
    await h.finish();
    expect(h.onBlockReply).toHaveBeenCalledTimes(deferred ? 2 : 1);
    expectMediaState(h, media, 0);
  },
);

it("delivers queued media after a rejected reasoning reply", async () => {
  const callback = vi
    .fn()
    .mockRejectedValueOnce(new Error("reasoning failed"))
    .mockResolvedValueOnce(undefined);
  const h = setup({
    onBlockReply: callback,
    reasoningMode: "on",
    thinkingLevel: "medium",
    builtinToolNames: new Set(["tts"]),
  });
  h.tool("tts", voiceResult);
  await h.drain();
  const reasoning = assistantMessage([{ type: "thinking", thinking: "Considering the reply" }]);
  h.message(reasoning, false);
  await h.finish([reasoning]);
  expect(callback).toHaveBeenCalledTimes(2);
  expect(callback).toHaveBeenLastCalledWith(voiceMedia);
  expectMediaState(h, null, 1);
});

it("contains rejected progress callbacks", async () => {
  const rejected = vi.fn().mockRejectedValue(new Error("callback failed"));
  const h = setup({
    onAgentEvent: rejected,
    onPartialReply: rejected,
    onAssistantMessageStart: rejected,
    onReasoningStream: rejected,
    onReasoningEnd: rejected,
    reasoningMode: "stream",
  });
  h.message(answer("Hello"), false);
  emitAssistantTextDelta({ emit: h.emit, delta: "Hello" });
  for (const assistantMessageEvent of [
    { type: "thinking_delta", delta: "Because" },
    { type: "thinking_end" },
  ]) {
    h.emit({ type: "message_update", message: { role: "assistant" }, assistantMessageEvent });
  }
  await h.drain();
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  expect(rejected).toHaveBeenCalled();
});

it("keeps a rejected text delivery failed when the next response is silent", async () => {
  const markdown =
    "## Result\n\n- **Saved** the note.\n- Keep `note.md` unchanged.\n\n```text\nfirst  second\n```";
  const h = setup({
    onBlockReply: async () => {
      throw new Error("delivery failed");
    },
  });
  const prompt = user("Read the saved note.");
  const toolCall = assistantMessage([readCall()], "toolUse");
  const result = readResult("Note saved.", false, 1);
  const final = answer(markdown, "toolUse", "final_answer");
  const silent = answer("NO_REPLY");
  h.emit({ type: "message_end", message: prompt });
  h.message(toolCall);
  h.tool("read", result);
  h.emit({ type: "message_end", message: result });
  h.turn(toolCall, [result]);
  for (const message of [final, silent]) {
    h.message(message);
    h.turn(message);
  }
  h.emit({
    type: "agent_end",
    messages: [prompt, toolCall, result, final, silent],
    willRetry: false,
  });
  await h.drain();
  expect(h.subscription.assistantTexts).toEqual([markdown]);
  expect(h.subscription.getItemLifecycle()).toMatchObject({
    startedCount: 1,
    completedCount: 1,
    activeCount: 0,
  });
  expect(h.subscription.getVisibleBlockReplyCount()).toBe(0);
  expect(payloads(h.subscription)).toEqual([]);
});

it.each(["read", "skipped"] as const)(
  "seals and delivers steered answers after %s",
  async (kind) => {
    const skipped = kind === "skipped";
    const h = setup({ deferred: true });
    const first = answer("A2");
    const final = answer("A3");
    const progress = assistantMessage([{ type: "text", text: "A1" }, readCall()], "toolUse");
    const result = readResult(
      skipped ? "Skipped due to queued user message." : "Read complete.",
      skipped,
    );
    h.message(progress);
    h.tool("read", result, skipped);
    if (!skipped) {
      h.rawMessage(result);
    }
    h.turn(progress, [result]);
    if (!skipped) {
      h.message(first);
      h.turn(first);
    }
    h.rawMessage(user("Next question"));
    h.rawMessage(user("Additional detail"));
    h.message(final);
    h.turn(final);
    await h.finish([progress, first, final]);
    const expected = [skipped ? "A1" : "A2", "A3"];
    expect(payloads(h.subscription).map((payload) => payload.text)).toEqual(expected);
    expect(h.replies().map((payload) => payload.text)).toEqual(expected);
    expect(h.subscription.answerSegments).toHaveLength(1);
  },
);

it("preserves the undelivered prefix when a deferred answer extends it", async () => {
  const h = setup({ deferred: true, blockReplyBreak: "text_end" });
  const first = answer("Result:", "toolUse");
  const final = answer("Result:complete");
  const messages = [first, final];
  h.message(first);
  h.tool("read", undefined, false, "read-0");
  await h.drain();
  h.message(final);
  await h.drain();
  expectNoReplies(h);
  await h.finish(messages);
  expect(
    [h.replies(), h.partials(), h.assistantEvents()].map((replies) =>
      replies.map(({ text }) => text).filter(Boolean),
    ),
  ).toEqual([["Result:complete"], ["Result:complete"], ["Result:complete"]]);
  expect(h.lifecycleEnded()).toBe(true);
});

it("preserves deferred media and reasoning while superseding obsolete captions", async () => {
  const h = setup({
    deferred: true,
    internalEvents,
    blockReplyBreak: "text_end",
    reasoningMode: "on",
  });
  const media = answer("Obsolete caption.\nMEDIA:/tmp/generated.opus", "toolUse", "final_answer");
  const progress = "Checking current state.";
  const thinking = "Checking the generated track.";
  const commentary = assistantMessage(
    [{ type: "thinking", thinking }, ...answer(progress, "toolUse", "commentary").content],
    "toolUse",
  );
  const final = assistantMessage([
    ...answer("Completed answer.", "stop", "final_answer").content,
    ...answer("Second answer block.", "stop", "final_answer").content,
  ]);
  for (const message of [media, commentary, final]) {
    h.message(message);
    if (message === commentary) {
      h.tool();
    }
    await h.drain();
  }
  const events = h.onAgentEvent.mock.calls.map(([event]) => event);
  const itemIndex = (kind: string) =>
    events.findIndex((event) => event.stream === "item" && event.data.kind === kind);
  expect(itemIndex("tool")).toBeGreaterThan(itemIndex("preamble"));
  expect(h.onBlockReply).not.toHaveBeenCalled();
  expect(h.assistantEvents()).toEqual([]);
  expect(h.onAgentEvent).toHaveBeenCalledWith({
    stream: "item",
    data: expect.objectContaining({ kind: "preamble", progressText: progress }),
  });
  await h.finish([media, commentary, final]);
  const replies = h.replies();
  const mediaReplies = replies.filter((payload) => payload.mediaUrls?.length);
  expect(mediaReplies).toHaveLength(1);
  const mediaReply = mediaReplies[0];
  assert(mediaReply);
  expect(mediaReply).toMatchObject(generatedMedia);
  expect(mediaReply.text ?? "").toBe("");
  expect(getReplyPayloadMetadata(mediaReply)).toMatchObject({
    assistantTranscriptMediaUrls: ["/tmp/generated.opus"],
  });
  expect(replies.filter((payload) => payload.isReasoning).map(({ text }) => text)).toEqual([
    thinking,
  ]);
  expect(visibleTexts(replies.filter((payload) => !payload.isReasoning))).toEqual([
    "Completed answer.",
    "Second answer block.",
  ]);
  expect(h.assistantEvents()).not.toEqual(
    expect.arrayContaining([
      expect.objectContaining({ text: expect.stringContaining("Obsolete") }),
    ]),
  );
  expect(
    h.assistantEvents().filter((data) => Array.isArray(data.mediaUrls) && data.mediaUrls.length),
  ).toEqual([expect.objectContaining({ text: "", mediaUrls: [attachment.path] })]);
  expect(h.subscription.hasToolMediaBlockReply()).toBe(true);
  expect(h.subscription.getPendingToolMediaReply()).toBeNull();
});

it("keeps buffered checkpoint delivery nonterminal", async () => {
  const decide = vi
    .fn()
    .mockResolvedValueOnce({ continueCurrentTurn: true })
    .mockResolvedValueOnce(undefined);
  const h = setup({ onBeforeTerminalDelivery: decide, deferTerminalDelivery: true });
  const checkpoint = "Checkpoint: a repair remains.",
    final = "All repairs verified.";
  for (const text of [checkpoint, final]) {
    h.message(answer(text));
    await h.drain();
    expect(h.hasAssistantText(text)).toBe(false);
    await h.finish();
    expect(h.lifecycleEnded()).toBe(text === final);
    if (text === checkpoint) {
      expect(h.hasAssistantText(text)).toBe(true);
      h.emit({ type: "agent_start" });
    }
  }
  expect(payloads(h.subscription).map((payload) => payload.text)).toEqual([final]);
});

it("exposes accepted child completion custody to the natural-stop decision", async () => {
  const decide = vi.fn(async () => undefined);
  const h = setup({ onBeforeTerminalDelivery: decide, deferTerminalDelivery: false });
  h.tool("sessions_spawn", {
    content: [{ type: "text", text: "Accepted" }],
    details: {
      status: "accepted",
      runId: "child-run",
      childSessionKey: "agent:main:subagent:child",
      expectsCompletionMessage: true,
    },
  });
  h.message(answer("The child is working."));
  await h.finish();
  expect(decide).toHaveBeenCalledWith(expect.objectContaining({ hasPendingContinuation: true }));
});

it.each(["text_end", "message_end"] as const)(
  "waits for async block replies before the %s flush",
  async (blockReplyBreak) => {
    const delivered: string[] = [];
    const snapshots: string[][] = [];
    const { emit, subscription } = createSubscribedSessionHarness({
      runId: `async-flush-${blockReplyBreak}`,
      blockReplyBreak,
      blockReplyChunking: { minChars: 50, maxChars: 200 },
      onBlockReply: async ({ text }) => {
        await Promise.resolve();
        if (text) {
          delivered.push(text);
        }
      },
      onBlockReplyFlush: () => {
        snapshots.push([...delivered]);
      },
    });
    emit({ type: "message_start", message: { role: "assistant" } });
    emitAssistantTextDelta({ emit, delta: "Short chunk." });
    emit(
      blockReplyBreak === "text_end"
        ? { type: "tool_execution_start", toolName: "bash", toolCallId: "flush", args: {} }
        : { type: "message_end", message: textAssistant("Short chunk.") },
    );
    await subscription.waitForPendingEvents();
    expect(delivered).toEqual(["Short chunk."]);
    expect(snapshots).toEqual([["Short chunk."]]);
    subscription.unsubscribe();
  },
);
