import assert from "node:assert/strict";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { getReplyPayloadMetadata } from "../auto-reply/reply-payload.js";
import type { AssistantMessage } from "../llm/types.js";
import { buildEmbeddedRunPayloads } from "./embedded-agent-runner/run/payloads.js";
import {
  createSubscribedSessionHarness,
  emitAssistantTextDelta,
  emitToolRun,
} from "./embedded-agent-subscribe.e2e-harness.js";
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

function setup({
  deferred = false,
  blockHandler = true,
  ...options
}: Partial<Options> & { deferred?: boolean; blockHandler?: boolean } = {}) {
  const onBlockReply = vi.fn(options.onBlockReply);
  const onPartialReply = vi.fn(options.onPartialReply);
  const onAgentEvent = vi.fn(options.onAgentEvent);
  const { emit, subscription } = createSubscribedSessionHarness({
    runId: "terminal-delivery",
    blockReplyBreak: "message_end",
    ...(deferred ? { onBeforeTerminalDelivery: async () => undefined } : {}),
    ...options,
    ...(blockHandler ? { onBlockReply } : { onBlockReply: undefined }),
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
it.each([
  { toolName: "exec", hadSideEffect: true },
  { toolName: "read", hadSideEffect: false },
])(
  "reports the side effect of $toolName to the gate and keeps it in the replay state",
  async ({ toolName, hadSideEffect }) => {
    const onBeforeTerminalDelivery = vi.fn(async () => ({
      suppressTerminalDelivery: true as const,
    }));
    const h = setup({ onBeforeTerminalDelivery, replaySafeToolNames: new Set(["read"]) });
    h.tool(toolName);
    const message = answer("Draft answer.");
    h.message(message);
    h.end([message]);
    await h.drain();
    expect(onBeforeTerminalDelivery).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ hadDeterministicSideEffect: hadSideEffect }),
    );
    expect(h.subscription.getReplayState().hadPotentialSideEffects).toBe(hadSideEffect);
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

const earlierTurns = {
  "text then a tool-only message": [
    assistantMessage([{ type: "text", text: "Checking the file." }, readCall()], "toolUse"),
    assistantMessage([readCall()], "toolUse"),
  ],
  "a caption-less attachment": [
    assistantMessage(
      [{ type: "text", text: "MEDIA:/tmp/earlier-chart.png" }, readCall()],
      "toolUse",
    ),
  ],
  "a caption-less attachment then a tool-only message": [
    assistantMessage(
      [{ type: "text", text: "MEDIA:/tmp/earlier-chart.png" }, readCall()],
      "toolUse",
    ),
    assistantMessage([readCall()], "toolUse"),
  ],
  "a reply then a silent tail": [answer("File saved."), answer("NO_REPLY")],
  "a tool call only": [assistantMessage([readCall()], "toolUse")],
  "a silent reply": [assistantMessage([{ type: "text", text: "NO_REPLY" }, readCall()], "toolUse")],
  "a visible reply": [
    assistantMessage([{ type: "text", text: "Earlier reply." }, readCall()], "toolUse"),
  ],
};
const earlierReplyAfterSteer: Record<
  keyof typeof earlierTurns,
  Record<"handler" | "none", boolean>
> = {
  "text then a tool-only message": { handler: false, none: false },
  "a caption-less attachment": { handler: true, none: true },
  "a caption-less attachment then a tool-only message": { handler: true, none: false },
  "a reply then a silent tail": { handler: true, none: true },
  "a tool call only": { handler: false, none: false },
  "a silent reply": { handler: false, none: false },
  "a visible reply": { handler: true, none: true },
};

const revisionCases = Object.keys(earlierTurns).flatMap((earlier) =>
  [true, false].map((steered) => ({ earlier: earlier as keyof typeof earlierTurns, steered })),
);

it.each(
  revisionCases.flatMap((testCase) =>
    (["handler", "none"] as const).map((mode) => Object.assign({ mode }, testCase)),
  ),
)(
  "reports an earlier reply after $earlier only when a steer closed it ($mode, steered: $steered)",
  async ({ earlier, steered, mode }) => {
    const reported = vi.fn();
    const h = setup({
      onBeforeTerminalDelivery: async (event) => {
        await Promise.resolve();
        reported(event.hasEarlierUnsentReply);
      },
      blockHandler: mode === "handler",
    });
    for (const [index, turn] of earlierTurns[earlier].entries()) {
      h.message(turn);
      h.tool("read", undefined, false, `read-${index}`);
    }
    if (steered) {
      h.rawMessage(user("Steered follow-up."));
    }
    const draft = answer("Draft answer.");
    h.message(draft);
    await h.finish([draft]);
    expect(reported).toHaveBeenCalledExactlyOnceWith(
      steered && earlierReplyAfterSteer[earlier][mode],
    );
  },
);

it.each(revisionCases)(
  "sends only the draft segment's earlier media when the draft after $earlier is revised (steered: $steered)",
  async ({ earlier, steered }) => {
    const h = setup({
      onBeforeTerminalDelivery: async () => ({
        suppressTerminalDelivery: true as const,
        revisingDraft: true as const,
      }),
    });
    for (const [index, turn] of earlierTurns[earlier].entries()) {
      h.message(turn);
      h.tool("read", undefined, false, `read-${index}`);
    }
    if (steered) {
      h.rawMessage(user("Steered follow-up."));
    }
    const draft = answer("Draft answer.");
    h.message(draft);
    await h.finish([draft]);
    expect({
      texts: visibleTexts(h.replies()),
      media: h.replies().flatMap((payload) => payload.mediaUrls ?? []),
    }).toEqual({
      texts: [],
      media:
        !steered && earlier.startsWith("a caption-less attachment")
          ? ["/tmp/earlier-chart.png"]
          : [],
    });
  },
);

const revisedDraft = { suppressTerminalDelivery: true as const, revisingDraft: true as const };
const failedCheck = { suppressTerminalDelivery: true as const };

it.each(
  [
    { outcome: "released", decision: undefined, media: ["/tmp/earlier-chart.png"] },
    { outcome: "revised", decision: revisedDraft, media: ["/tmp/earlier-chart.png"] },
    { outcome: "failed", decision: failedCheck, media: [] },
  ].flatMap(({ outcome, decision, media }) =>
    [false, true].map((steered) => ({ outcome, decision, media, steered })),
  ),
)(
  "sends an earlier assistant attachment when the final draft is $outcome (steered: $steered)",
  async (testCase) => {
    const h = setup({ onBeforeTerminalDelivery: async () => testCase.decision });
    const toolTurn = assistantMessage(
      [{ type: "text", text: "MEDIA:/tmp/earlier-chart.png" }, readCall()],
      "toolUse",
    );
    h.message(toolTurn);
    h.tool("read");
    if (testCase.steered) {
      h.rawMessage(user("Steered follow-up."));
    }
    const draft = answer("Draft answer.");
    h.message(draft);
    await h.finish([draft]);
    const media = h.replies().flatMap((payload) => payload.mediaUrls ?? []);
    const pending = h.subscription.getPendingToolMediaReply()?.mediaUrls ?? [];
    expect({ media, pending, texts: visibleTexts(h.replies()) }).toEqual({
      media: testCase.steered && testCase.decision ? [] : testCase.media,
      pending: [],
      texts: testCase.decision ? [] : ["Draft answer."],
    });
  },
);

it.each([
  { outcome: "revised", decision: revisedDraft, pending: voiceMedia },
  { outcome: "failed", decision: failedCheck, pending: null },
])("keeps queued tool media only when the deferred draft is $outcome", async (testCase) => {
  const h = setup({
    builtinToolNames: new Set(["tts"]),
    onBeforeTerminalDelivery: async () => testCase.decision,
  });
  h.tool("tts", voiceResult);
  await h.drain();
  const draft = answer("Rejected draft.");
  h.message(draft);
  expect(h.subscription.getPendingToolMediaReply()).toBeNull();
  await h.finish([draft]);
  expectNoReplies(h);
  expectMediaState(h, testCase.pending, 0);
});

it.each([
  { revisions: 1, outcome: "accepted" },
  { revisions: 3, outcome: "accepted" },
  { revisions: 1, outcome: "failed" },
])("delivers held tool files like one turn: $revisions revisions, $outcome", async (testCase) => {
  const video = {
    type: "video" as const,
    path: "/tmp/friendly.mp4",
    name: "friendly-video.mp4",
    mimeType: "video/mp4",
    sizeBytes: 42,
    durationMs: 900,
    width: 640,
    height: 360,
  };
  const report = { url: "https://example.test/report.pdf", name: "Quarterly report.pdf" };
  const tools = [
    { attachments: [video], trustedLocalMedia: true },
    { attachments: [report], audioAsVoice: true },
  ];
  let revised: Options["afterRevisionRewind"];
  const pass = async (outcome: "accepted" | "rejected" | "failed", media: unknown[]) => {
    const h = setup({
      builtinToolNames: new Set(["video_generate"]),
      afterRevisionRewind: revised,
      onBeforeTerminalDelivery: async () => (outcome === "rejected" ? revisedDraft : undefined),
    });
    for (const [index, item] of media.entries()) {
      const name = index === 0 ? "video_generate" : "report";
      h.tool(name, { details: { media: item } }, false, `tool-${index}`);
    }
    await h.drain();
    const message = answer(
      outcome === "rejected" ? "Rejected draft." : "Accepted answer.",
      outcome === "failed" ? "error" : "stop",
    );
    h.message(message);
    await h.finish([message]);
    revised = { pendingToolMedia: h.subscription.getPendingToolMediaReply() };
    return h.replies();
  };
  const expected = await pass(testCase.outcome as "accepted" | "failed", tools);
  expect(expected.flatMap((payload) => payload.attachments ?? [])).toEqual([
    { ...video, trustedLocalMedia: true },
    report,
  ]);
  revised = undefined;
  for (let index = 0; index < testCase.revisions; index += 1) {
    expect(await pass("rejected", index === 0 ? tools : [tools[index % 2]])).toEqual([]);
  }
  expect(await pass(testCase.outcome as "accepted" | "failed", [])).toEqual(expected);
});

it("waits for a retained block's late delivery failure before the revision reads its tool media", async () => {
  const delivery = createDeferred();
  const onBlockReply = vi.fn(() => delivery.promise);
  const h = setup({
    builtinToolNames: new Set(["tts"]),
    onBlockReply,
    onBeforeTerminalDelivery: async () => revisedDraft,
  });
  h.tool("tts", voiceResult);
  await h.drain();
  h.message(
    assistantMessage([{ type: "text", text: "Here is the audio." }, readCall()], "toolUse"),
  );
  h.tool("read");
  const draft = answer("Rejected draft.");
  h.message(draft);
  h.end([draft]);
  const drained = vi.fn();
  const draining = h.drain().then(drained);
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  expect(drained).not.toHaveBeenCalled();
  delivery.reject(new Error("send failed"));
  await draining;
  expect(onBlockReply).toHaveBeenCalledOnce();
  expect(h.replies()[0]).toMatchObject({ mediaUrls: voiceMedia.mediaUrls });
  expect(h.subscription.getPendingToolMediaReply()).toEqual(voiceMedia);
});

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
    expect(
      h.replies().map((payload) => getReplyPayloadMetadata(payload)?.deferredFromFirstInput),
    ).toEqual([true, undefined]);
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
