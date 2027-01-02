/* @vitest-environment jsdom */

import { createMemo, createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ControlUiReplacement } from "../../../../../src/plugin-sdk/control-ui.js";
import type { ApplicationContext } from "../../../app/context.ts";
import { prepareChatMessageRender } from "../../../lib/chat/message-display.ts";
import { ContentPresentation } from "../../../lib/solid/presentation.ts";
import type { ControlUiPluginCapability } from "../../../plugins/control-ui-capability.ts";
import "../../../plugins/control-ui-view.solid.tsx";
import { createInertViewHost } from "../../../plugins/control-ui-view.test-support.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../../test-helpers/solid-application-context.tsx";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import {
  coalesceAgentRunFrames,
  type AgentRunFrameRenderItem,
} from "../chat-agent-run-grouping.ts";
import { nativeMessage } from "../chat-thread-fixtures.test-support.ts";
import { groupMessages } from "../chat-thread-grouping.ts";
import { collapseCompletedTurnWork } from "../chat-turn-presentation.ts";
import { buildLocalUserMessage } from "../user-message-content.ts";
import { AgentRunFrame } from "./chat-agent-run-frame.tsx";
import { GroupedMessage } from "./chat-message-bubble-view.tsx";
import { dismissConfirmedActionPopovers } from "./chat-message-confirmation-view.tsx";
import { prepareGroupMessage, prepareMessageGroupFrame } from "./chat-message-group-frame.ts";
import {
  ActivityGroup,
  MessageGroup,
  type NativeMessageGroupOptions,
} from "./chat-message-group-view.tsx";
import type { StreamGroupOptions } from "./chat-message-stream-view.tsx";
import { ChatTimestamp, MessageMeta } from "./chat-message-timestamp-view.tsx";
import { createMessageGroup, createToolResultMessage } from "./chat-message.test-support.ts";

it("adds and removes usage and duration on a retained plain timestamp", () => {
  const [meta, setMeta] = createSignal<Parameters<typeof MessageMeta>[0]["meta"]>(null);
  const [duration, setDuration] = createSignal<number | undefined>(undefined);
  const view = mountSolid(() => (
    <MessageMeta timestamp={1000} meta={meta()} durationMs={duration()} />
  ));
  const tooltip = view.container.querySelector("openclaw-tooltip");
  expect(view.container.querySelector(".msg-meta__details")).toBeNull();
  setMeta({
    input: 21,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    model: null,
    contextPercent: null,
  });
  flush();
  expect(view.container.querySelector(".msg-meta__details")?.textContent).toContain("↑21");
  setMeta(null);
  flush();
  expect(view.container.querySelector(".msg-meta__details")).toBeNull();
  expect(view.container.querySelector("openclaw-tooltip")).toBe(tooltip);
  setDuration(13_000);
  flush();
  expect(view.container.querySelector(".msg-meta__duration")?.textContent).toBe("Worked for 13s");
  for (const unavailable of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    setDuration(unavailable);
    flush();
    expect(view.container.querySelector(".msg-meta__details")).toBeNull();
    expect(view.container.querySelector("openclaw-tooltip")).toBe(tooltip);
  }
});

it("shares mobile layout only for earlier-message actions and preserves updates", () => {
  const query =
    "(max-width: 768px), (max-width: 932px) and (max-height: 500px) and (orientation: landscape)";
  const media = Object.assign(new EventTarget(), { matches: true });
  const matchMedia = vi.fn((value: string) =>
    value === query ? media : Object.assign(new EventTarget(), { matches: false }),
  );
  vi.stubGlobal("matchMedia", matchMedia);
  const subscribe = vi.spyOn(media, "addEventListener");
  const unsubscribe = vi.spyOn(media, "removeEventListener");
  const message = { role: "user", content: "First message", timestamp: 1000 };
  const singleGroup = createMessageGroup(message, "user");
  const single = mountSolid(() => (
    <MessageGroup group={singleGroup} options={{ showReasoning: false, onReply: vi.fn() }} />
  ));
  flush();
  expect(single.container.querySelector(".chat-message-actions-row")).toBeNull();
  expect(matchMedia.mock.calls.filter(([value]) => value === query)).toHaveLength(0);
  expect(subscribe).not.toHaveBeenCalled();
  single.unmount();
  const group = createMessageGroup(message, "user", {
    messages: [
      { key: "first", message },
      { key: "second", message: { ...message, content: "Second message", timestamp: 1001 } },
    ],
  });
  const frame = mountSolid(() => (
    <MessageGroup
      group={{ ...group, role: "assistant" }}
      options={{ showReasoning: false, frameContent: [<span>Completed fragment</span>] }}
    />
  ));
  flush();
  expect(matchMedia.mock.calls.filter(([value]) => value === query)).toHaveLength(0);
  frame.unmount();
  const view = mountSolid(() => (
    <>
      <MessageGroup group={group} options={{ showReasoning: false, onReply: vi.fn() }} />
      <MessageGroup
        group={{ ...group, key: "another-group" }}
        options={{ showReasoning: false, onReply: vi.fn() }}
      />
    </>
  ));
  try {
    expect(view.container.querySelectorAll(".chat-message-actions-row")).toHaveLength(0);
    expect(view.container.querySelectorAll(".chat-message-footer")).toHaveLength(2);
    flush();
    expect(matchMedia.mock.calls.filter(([value]) => value === query)).toHaveLength(1);
    expect(subscribe).toHaveBeenCalledOnce();
    media.matches = false;
    media.dispatchEvent(new Event("change"));
    flush();
    expect(view.container.querySelectorAll(".chat-message-actions-row")).toHaveLength(2);
    expect(subscribe).toHaveBeenCalledOnce();
    expect(unsubscribe).not.toHaveBeenCalled();
    view.unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  } finally {
    view.unmount();
    vi.unstubAllGlobals();
  }
});

function reasoningOnlyGroup() {
  const message = {
    role: "assistant",
    content: [{ type: "thinking", thinking: "Checking the evidence." }],
    timestamp: 1000,
  };
  return {
    kind: "group" as const,
    key: "reasoning-group",
    role: "assistant",
    messages: [{ key: "reasoning-1", message, hasVisibleContent: false }],
    visibleContent: "none" as const,
    timestamp: 1000,
    isStreaming: false,
  };
}

it("keeps run-frame identity and timestamp when the representative is reasoning-only", () => {
  const view = mountSolid(() => (
    <MessageGroup
      group={reasoningOnlyGroup()}
      options={{ showReasoning: true, frameContent: [<span>Answer body</span>], frameFooter: true }}
    />
  ));
  flush();
  expect(view.container.querySelector(".chat-group--turn-block")).toBeNull();
  expect(view.container.querySelector(".chat-avatar")).not.toBeNull();
  expect(view.container.querySelector(".chat-group-footer")).not.toBeNull();
  expect(view.container.querySelector(".chat-group-timestamp")).not.toBeNull();
});

it("keeps a standalone reasoning-only group as a quiet activity block", () => {
  const view = mountSolid(() => (
    <MessageGroup group={reasoningOnlyGroup()} options={{ showReasoning: true }} />
  ));
  flush();
  expect(view.container.querySelector(".chat-group--turn-block")).not.toBeNull();
  expect(view.container.querySelector(".chat-group-footer")).toBeNull();
});

it.each([false, true])(
  "does not present a partial response group as complete usage (unavailable: %s)",
  (unavailable) => {
    const first = {
      role: "assistant",
      content: "First answer.",
      timestamp: 1000,
      usage: {
        input: 100,
        output: 20,
        cost: { total: 1 },
        contextUsage: { state: "available", promptTokens: 100, totalTokens: 120 },
      },
    };
    const group = createMessageGroup(first, "assistant", {
      messages: [
        { key: "first", message: first },
        {
          key: "second",
          message: {
            ...first,
            content: "Second answer.",
            usage: {
              input: 50,
              output: 50,
              cost: { total: 2 },
              ...(unavailable ? { usageReport: { state: "unavailable" } } : {}),
            },
          },
        },
      ],
    });
    const view = mountSolid(() => (
      <MessageGroup group={group} options={{ showReasoning: false, contextWindow: 1000 }} />
    ));
    flush();
    const metadata = view.container.querySelector(".msg-meta__details");
    expect(
      [...(metadata?.querySelectorAll(".msg-meta__tokens") ?? [])].map((node) => node.textContent),
    ).toEqual(unavailable ? ["Token usage and cost unavailable"] : ["↑150", "↓70"]);
    expect([
      metadata?.querySelector(".msg-meta__cost") === null,
      metadata?.querySelector(".msg-meta__ctx") === null,
    ]).toEqual([unavailable, unavailable]);
  },
);

it.each([
  ["ends with its answer", true],
  ["is still working", false],
])("gives progress before tool calls no reply actions when an unframed group %s", (_, answered) => {
  const progress = (text: string, timestamp: number) => ({
    role: "assistant",
    content: [
      { type: "text", text },
      { type: "toolCall", id: `call-${timestamp}`, name: "exec", arguments: {} },
    ],
    stopReason: "toolUse",
    timestamp,
  });
  const messages = [
    { key: "progress-1", message: progress("Checking the tests first:", 1000) },
    { key: "progress-2", message: progress("Now applying the fix:", 2000) },
    ...(answered
      ? [
          {
            key: "answer",
            message: {
              role: "assistant",
              content: "The fix is ready.",
              stopReason: "stop",
              timestamp: 3000,
            },
          },
        ]
      : []),
  ];
  const group = createMessageGroup(messages[0]!.message, "assistant", { messages });
  const onReply = vi.fn();
  const view = mountSolid(() => (
    <MessageGroup group={group} options={{ showReasoning: false, onReply }} />
  ));
  flush();
  expect(view.container.querySelectorAll(".chat-message-actions-row")).toHaveLength(0);
  const replies = view.container.querySelectorAll<HTMLButtonElement>(
    '.chat-group-footer-actions button[aria-label="Reply to message"]',
  );
  expect(replies).toHaveLength(answered ? 1 : 0);
  replies[0]?.click();
  expect(onReply.mock.calls.map(([target]) => target.messageId)).toEqual(
    answered ? ["answer"] : [],
  );
});

it.each([false, true])(
  "keeps a mixed terminal answer visible with its actions (bubble=%s)",
  (bubbleMode) => {
    const answer = nativeMessage(
      "assistant",
      [
        { type: "toolCall", id: "read-a", name: "read", arguments: {} },
        { type: "toolCall", id: "read-b", name: "read", arguments: {} },
        { type: "text", text: "Both files are correct." },
      ],
      2000,
      { id: "mixed-answer", runId: "mixed-run" },
    );
    const messages = [
      nativeMessage("user", "Check the files", 1000, { id: "prompt", runId: "mixed-run" }),
      answer,
    ];
    const grouped = groupMessages(
      messages.map((message, index) => ({ kind: "message", key: String(index), message })),
    );
    const frame = coalesceAgentRunFrames(
      collapseCompletedTurnWork(grouped, {
        sessionKey: "agent:main:dashboard:mixed",
        runWorking: false,
        bubbleMode,
      }),
      { messages },
    ).find((item) => item.kind === "agent-run-frame");
    if (!frame) {
      throw new Error("Missing answer frame");
    }
    const onReply = vi.fn();
    const view = mountSolid(() => (
      <AgentRunFrame
        frame={frame}
        options={{
          streamOptions: { bubbleMode },
          partDependencies: (part) => [part],
          renderGroupOptions: () => ({
            bubbleMode,
            showReasoning: false,
            onReply,
            onReact: vi.fn(),
            messageReactions: new Map([
              ["mixed-answer", [{ emoji: "👍", count: 1, identities: [{ id: "peer" }] }]],
            ]),
          }),
          isWorkExpanded: () => false,
          onToggleWork: () => {},
        }}
      />
    ));
    flush();
    expect(view.container.textContent).toContain("Both files are correct.");
    const reply = view.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Reply to message"]',
    );
    expect(reply).not.toBeNull();
    reply!.click();
    expect(onReply.mock.calls[0]?.[0]).toMatchObject({
      sourceMessageId: "mixed-answer",
      text: "Both files are correct.",
    });
    expect(view.container.querySelector('button[aria-label="Copy as markdown"]')).not.toBeNull();
    expect(view.container.querySelector(".chat-reaction-action")).not.toBeNull();
    expect(view.container.querySelectorAll(".chat-message-reactions")).toHaveLength(1);
  },
);

it("does not give provider speech unframed answer actions", () => {
  const speech = {
    role: "assistant",
    content: "It exited with code zero.",
    stopReason: "stop",
    timestamp: 1000,
    __openclaw: { id: "spoken", voiceTranscript: "provider-owned" },
  };
  const group = createMessageGroup(speech, "assistant");
  const prepared = prepareGroupMessage(group, group.messages[0]!, {
    showReasoning: false,
    onReply: vi.fn(),
  });
  expect(prepared.ownsActions).toBe(false);
  expect(prepared.actions?.replyTarget).toBeUndefined();
  expect(prepared.source.displayMarkdown).toBe(speech.content);
});

it("keeps frame stream options narrow and live through replacement and first-bubble changes", () => {
  const openFirst = vi.fn();
  const openLatest = vi.fn();
  let unrelatedReads = 0;
  const [tail, setTail] = createSignal("");
  const initialOptions: StreamGroupOptions = {
    resolveLiveStream: (part) =>
      part.text === "The live answer." ? { ...part, text: part.text + tail() } : part,
    startupLabel: "Starting the first command",
    subagentLabel: "1 subagent running",
    onOpenSubagents: openFirst,
    firstBubbleKey: "not-the-frame-key",
    get widgetLayout() {
      unrelatedReads += 1;
      return undefined;
    },
  };
  const [streamOptions, setStreamOptions] = createSignal(initialOptions);
  const reading = { kind: "reading-indicator", key: "reading", startedAt: Date.now() } as const;
  const group = createMessageGroup(
    { role: "assistant", content: "Checking the command.", timestamp: 1 },
    "assistant",
  );
  const initialFrame: AgentRunFrameRenderItem = {
    kind: "agent-run-frame",
    key: "live-frame",
    runId: "live-run",
    boundaryId: "live-boundary",
    outcome: { kind: "active" },
    parts: [group, { kind: "stream-run", key: "streams", parts: [reading] }],
  };
  const [frame, setFrame] = createSignal(initialFrame);
  const view = mountSolid(() => {
    const options = createMemo<Parameters<typeof AgentRunFrame>[0]["options"]>(() => {
      const currentStreamOptions = streamOptions();
      return {
        streamOptions: currentStreamOptions,
        workPreviews: new Map(),
        partDependencies: (part) => [part, currentStreamOptions],
        renderGroupOptions: () => ({ showReasoning: false }),
        isWorkExpanded: () => false,
        onToggleWork: () => {},
      };
    });
    return <AgentRunFrame frame={frame()} options={options()} />;
  });
  flush();
  const indicator = view.container.querySelector(".chat-working-indicator");
  expect(indicator?.textContent).toContain("Starting the first command");
  expect.soft(unrelatedReads).toBe(0);
  const subagents = view.container.querySelector<HTMLButtonElement>(
    ".chat-working-indicator__subagents",
  )!;
  subagents.click();
  expect(openFirst).toHaveBeenCalledOnce();
  setStreamOptions({
    ...initialOptions,
    startupLabel: "Starting the next command",
    onOpenSubagents: openLatest,
  });
  unrelatedReads = 0;
  flush();
  expect(view.container.querySelector(".chat-working-indicator")).toBe(indicator);
  expect(indicator?.textContent).toContain("Starting the next command");
  expect.soft(unrelatedReads).toBe(0);
  expect(view.container.querySelector(".chat-working-indicator__subagents")).toBe(subagents);
  subagents.click();
  expect(openFirst).toHaveBeenCalledOnce();
  expect(openLatest).toHaveBeenCalledOnce();

  const first = {
    kind: "stream",
    key: "first-stream",
    text: "",
    thinking: "",
    startedAt: 2,
    isStreaming: true,
  } as const;
  const answer = { ...first, key: "answer-stream", text: "The live answer." };
  const withStreams = (text: string): AgentRunFrameRenderItem => ({
    ...initialFrame,
    parts: [{ kind: "stream-run", key: "streams", parts: [{ ...first, text }, answer, reading] }],
  });
  setFrame(withStreams(""));
  flush();
  const answerBubble = view.container.querySelector(
    '.chat-bubble[data-message-id="answer-stream"]',
  );
  expect(answerBubble).not.toBeNull();
  expect(view.container.querySelector(".chat-avatar.assistant")).not.toBeNull();
  expect(answerBubble?.classList.contains("chat-bubble--first")).toBe(true);
  setFrame(withStreams("An earlier live item."));
  flush();
  expect(view.container.querySelector('.chat-bubble[data-message-id="answer-stream"]')).toBe(
    answerBubble,
  );
  expect(answerBubble?.classList.contains("chat-bubble--first")).toBe(false);
  expect(
    view.container
      .querySelector('.chat-bubble[data-message-id="first-stream"]')
      ?.classList.contains("chat-bubble--first"),
  ).toBe(true);
  setFrame({ ...initialFrame, parts: [group, ...withStreams("").parts] });
  flush();
  const earlier = view.container.querySelector(".chat-bubble[data-message-id]");
  setTail(" Now complete.");
  flush();
  const fullText = "The live answer. Now complete.";
  const paragraph = answerBubble!.querySelector("p");
  expect(paragraph?.textContent).toBe(fullText);
  const completed = { ...answer, key: "completed", text: fullText, isStreaming: false };
  const next = { ...answer, text: "The next step." };
  setFrame({
    ...initialFrame,
    parts: [group, { kind: "stream-run", key: "streams", parts: [completed, next, reading] }],
  });
  flush();
  expect(view.container.querySelector('[data-message-id="completed"]')).toBe(answerBubble);
  expect(answerBubble?.querySelector("p")).toBe(paragraph);
  const nextBubble = view.container.querySelector('[data-message-id="answer-stream"]');
  expect(nextBubble?.textContent).toContain(next.text);
  const saved = createMessageGroup(
    { role: "assistant", content: fullText, timestamp: 3 },
    "assistant",
  );
  setFrame({
    ...initialFrame,
    parts: [
      { ...group, messages: [...group.messages, ...saved.messages] },
      { kind: "stream-run", key: "streams", parts: [next, reading] },
    ],
  });
  flush();
  const messages = view.container.querySelectorAll(".chat-bubble[data-message-id]");
  expect(messages).toHaveLength(3);
  expect(messages[0]).toBe(earlier);
  expect(messages[1]).toBe(answerBubble);
  expect(messages[2]).toBe(nextBubble);
  expect(answerBubble?.getAttribute("data-message-id")).toBe(saved.messages[0]!.key);
  expect(answerBubble?.querySelector("p")).toBe(paragraph);

  const repeated = { ...next, text: "Checking." };
  const prefix = { ...repeated, key: "prefix", isStreaming: false };
  const grouped = { ...group, messages: [...group.messages, ...saved.messages] };
  setFrame({
    ...initialFrame,
    parts: [grouped, { kind: "stream-run", key: "streams", parts: [prefix, repeated, reading] }],
  });
  flush();
  const prefixBubble = view.container.querySelector('[data-message-id="prefix"]');
  const entry = {
    key: "saved-prefix",
    message: { role: "assistant", content: repeated.text },
    hasVisibleContent: true,
  };
  setFrame({
    ...initialFrame,
    parts: [
      { ...grouped, messages: [...grouped.messages, entry] },
      { kind: "stream-run", key: "streams", parts: [repeated, reading] },
    ],
  });
  flush();
  expect(view.container.querySelector('[data-message-id="answer-stream"]')).toBe(nextBubble);
  expect(view.container.querySelector('[data-message-id="saved-prefix"]')).toBe(prefixBubble);
});

it("paints every right-side user turn with the viewer accent and only peers with identity hues", () => {
  const profile = (id: string) => ({ id, name: id, identity: { type: "profile" as const, id } });
  for (const [sender, userId, peer] of [
    [profile("viewer"), "viewer", false],
    [profile("peer"), "viewer", true],
    [{ id: "pat@example.com" }, undefined, false],
    [profile("viewer"), undefined, false],
  ] as const) {
    const group = createMessageGroup({ role: "user", content: "Hi" }, "user", { sender });
    const frame = prepareMessageGroupFrame(group, { showReasoning: false, userId });
    expect([frame.isPeerGroup, frame.senderHue !== null]).toEqual([peer, peer]);
  }
});

it("names a user turn only when its sender is recorded", () => {
  const unattributed = createMessageGroup({ role: "user", content: "Hi" }, "user");
  expect(prepareMessageGroupFrame(unattributed, { showReasoning: false }).showSenderName).toBe(
    false,
  );
  const labeled = createMessageGroup({ role: "user", content: "Hi" }, "user", {
    senderLabel: "Pat",
  });
  const frame = prepareMessageGroupFrame(labeled, { showReasoning: false });
  expect([frame.showSenderName, frame.who]).toEqual([true, "Pat"]);
});

it("keeps distinct peer avatars and focused message content across group updates", async () => {
  const imageData =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
  const message = (alt: string) => ({
    role: "user",
    content: [
      { type: "text", text: "A retained paragraph." },
      { type: "image", data: imageData, mimeType: "image/png", alt },
    ],
    timestamp: 1000,
  });
  const group = createMessageGroup(message("Peer image"), "user", {
    key: "peer-group",
    senderLabel: "Peer",
    sender: {
      id: "peer",
      name: "Peer",
      identity: { type: "profile", id: "peer" },
      profileAvatarUrl: "/api/users/peer/avatar?v=1",
    },
    messages: [
      { key: "peer-first", message: message("Peer image") },
      {
        key: "peer-second",
        message: { role: "user", content: "Another message.", timestamp: 1001 },
      },
    ],
  });
  const [currentGroup, setGroup] = createSignal(group);
  const [options, setOptions] = createSignal<NativeMessageGroupOptions>({
    userId: "viewer",
    userName: "Viewer",
    showReasoning: false,
    showToolCalls: false,
  });
  const view = mountSolid(() => <MessageGroup group={currentGroup()} options={options()} />);
  await waitForSolid(() => {
    expect(view.container.querySelectorAll(".chat-bubble .chat-avatar-slot")).toHaveLength(2);
    expect(view.getByRole("button", { name: "Open image Peer image" })).toBeDefined();
    expect(view.container.querySelector(".chat-text p")?.textContent).toBe("A retained paragraph.");
  });
  const bubbles = [...view.container.querySelectorAll(".chat-bubble")];
  expect(bubbles).toHaveLength(2);
  const avatars = [...view.container.querySelectorAll(".chat-bubble .chat-avatar-slot")];
  expect(avatars[0]).not.toBe(avatars[1]);
  avatars.forEach((avatar, index) => {
    expect(avatar.closest(".chat-bubble")).toBe(bubbles[index]);
    expect(avatar.getAttribute("aria-label")).toBe("Peer");
  });
  const control = view.getByRole("button", { name: "Open image Peer image" });
  const image = control.querySelector("img")!;
  const paragraph = view.container.querySelector(".chat-text p");
  image.dispatchEvent(new Event("load"));
  control.focus();
  expect(document.activeElement).toBe(control);

  setGroup({
    ...group,
    senderLabel: "Peer Updated",
    sender: { ...group.sender!, name: "Peer Updated" },
    messages: [
      { ...group.messages[0]!, message: message("Updated peer image") },
      { ...group.messages[1]! },
    ],
  });
  setOptions((previous) => ({ ...previous, userName: "Updated Viewer" }));
  flush();
  await waitForSolid(() => {
    expect(view.getByRole("button", { name: "Open image Updated peer image" })).toBe(control);
    expect(view.container.querySelector(".chat-sender-name")?.textContent).toBe("Peer Updated");
  });
  expect(document.activeElement).toBe(control);
  expect(control.querySelector("img")).toBe(image);
  expect(view.container.querySelector(".chat-text p")).toBe(paragraph);
  const updatedBubbles = view.container.querySelectorAll(".chat-bubble");
  bubbles.forEach((bubble, index) => expect(updatedBubbles[index]).toBe(bubble));
  const updatedAvatars = [...view.container.querySelectorAll(".chat-bubble .chat-avatar-slot")];
  expect(updatedAvatars).toHaveLength(2);
  expect(updatedAvatars[0]).not.toBe(updatedAvatars[1]);
  expect(
    updatedAvatars.every((avatar) => avatar.getAttribute("aria-label") === "Peer Updated"),
  ).toBe(true);
});

it("retains aggregate disclosure and operation focus when options refresh", async () => {
  const messages = ["one", "two"].map((key, index) => ({
    key,
    message: {
      role: "assistant",
      content: [
        { type: "tool_use", id: `call-${key}`, name: "read", input: { path: `${key}.md` } },
      ],
      timestamp: 1000 + index,
    },
  }));
  const group = createMessageGroup(messages[0]!.message, "tool", {
    key: "activity",
    messages,
  });
  const [options, setOptions] = createSignal<NativeMessageGroupOptions>({
    showReasoning: false,
    showToolCalls: true,
    isToolMessageExpanded: () => true,
  });
  const view = mountSolid(() => (
    <ActivityGroup groups={[group]} options={options()} presentation="standalone" />
  ));
  await waitForSolid(() => {
    expect(
      view.container.querySelectorAll(".chat-activity-group__body .chat-tool-row:not([aria-busy])"),
    ).toHaveLength(2);
  });
  const summary = view.container.querySelector<HTMLButtonElement>(".chat-activity-group__summary")!;
  const card = view.container.querySelector(".chat-activity-group__body .chat-tool-msg-collapse");
  const cardControl = card!.querySelector<HTMLButtonElement>("button")!;
  cardControl.focus();
  setOptions((previous) => ({ ...previous, assistantName: "Updated assistant" }));
  flush();
  expect(document.activeElement).toBe(cardControl);
  expect(view.container.querySelector(".chat-activity-group__body .chat-tool-msg-collapse")).toBe(
    card,
  );
  expect(view.container.querySelector(".chat-activity-group__summary")).toBe(summary);
  summary.focus();
  setOptions((previous) => ({ ...previous, userName: "Updated viewer" }));
  flush();
  expect(document.activeElement).toBe(summary);
  expect(view.container.querySelector(".chat-activity-group__summary")).toBe(summary);
});

it("mounts only selected tool replacements and keeps their context, projection, and disposal current", async () => {
  const listeners = new Set<() => void>();
  const abort = new AbortController();
  // SAFETY: This mounted-view fixture supplies the service objects scoped by the host; it never calls their methods.
  const pluginHost = createInertViewHost(abort.signal);
  let selected: ControlUiReplacement | undefined;
  const reportError = vi.fn();
  const plugins: ControlUiPluginCapability = {
    errors: [],
    hasPlugins: true,
    revision: 0,
    registryStatus: "complete",
    canReload: false,
    isLoading: () => false,
    inlineViewLabel: () => undefined,
    reload: async () => undefined,
    refresh: async () => undefined,
    registrations: () => [],
    loadSettingsView: async () => {
      throw new Error("This chat fixture does not load Settings presentations.");
    },
    selectReplacement: vi.fn(),
    selectedReplacement: (surface) =>
      surface === "tool-result" && selected
        ? {
            key: "fixture/tool",
            pluginId: "fixture",
            value: selected,
            host: pluginHost,
            signal: abort.signal,
          }
        : undefined,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    reportError,
  };
  // SAFETY: This grouped-renderer fixture consumes only the complete plugin capability.
  const context = { plugins } as ApplicationContext;
  const provider = createSolidApplicationContextProvider(context);
  const [group, setGroup] = createSignal(
    createMessageGroup(
      createToolResultMessage("call-read", "read", "Original tool output", { timestamp: 1000 }),
      "tool",
    ),
  );
  const [options, setOptions] = createSignal<NativeMessageGroupOptions>({
    sessionKey: "agent:main:fixture",
    agentId: "main",
    showReasoning: false,
    showToolCalls: true,
    isToolMessageExpanded: () => true,
    presented: true,
  });
  const [active, setActive] = createSignal(true);
  const view = mountSolid(
    () => (
      <ContentPresentation value={active}>
        <MessageGroup group={group()} options={options()} />
      </ContentPresentation>
    ),
    { wrapper: provider.wrapper },
  );
  const nextListeners = new Set<() => void>();
  const nextContext: ApplicationContext = {
    ...context,
    plugins: {
      ...context.plugins,
      subscribe: (listener) => {
        nextListeners.add(listener);
        return () => nextListeners.delete(listener);
      },
    },
  };
  flush();
  try {
    await import("./chat-tool-expanded.solid.tsx");
    await waitForSolid(() => expect(view.container.textContent).toContain("Original tool output"));
    expect(view.container.querySelector("openclaw-plugin-view")).toBeNull();
    let latest: Parameters<ControlUiReplacement["mount"]>[1] | undefined;
    const dispose = vi.fn();
    const replacement: ControlUiReplacement = {
      id: "tool",
      label: "Fixture tool",
      surface: "tool-result",
      mount(container, value) {
        latest = value;
        const title = document.createElement("strong");
        title.textContent = "Selected tool renderer";
        const draft = document.createElement("input");
        draft.setAttribute("aria-label", "Plugin local draft");
        const projection = document.createElement("div");
        container.append(title, draft, projection);
        const unmountDefault = value.mountDefault(projection);
        return {
          update(next) {
            latest = next;
          },
          dispose() {
            unmountDefault();
            dispose();
          },
        };
      },
    };
    selected = replacement;
    for (const listener of listeners) {
      listener();
    }
    await waitForSolid(() =>
      expect(view.container.textContent).toContain("Selected tool renderer"),
    );
    expect(view.container.textContent).toContain("Original tool output");
    expect(latest?.props).toMatchObject({
      sessionKey: "agent:main:fixture",
      agentId: "main",
      toolCallId: "call-read",
      toolName: "read",
      expanded: true,
      output: { text: "Original tool output" },
    });
    expect(latest?.presented).toBe(true);
    setGroup(
      createMessageGroup(
        createToolResultMessage("call-read", "read", "Updated tool output", { timestamp: 1000 }),
        "tool",
      ),
    );
    setOptions((previous) => ({ ...previous, presented: false }));
    await waitForSolid(() => {
      expect(latest?.props).toMatchObject({ output: { text: "Updated tool output" } });
      expect(latest?.presented).toBe(false);
      expect(view.container.textContent).toContain("Updated tool output");
    });
    const mountedView = view.container.querySelector("openclaw-plugin-view");
    const localDraft = view.getByLabelText<HTMLInputElement>("Plugin local draft");
    localDraft.value = "Retained plugin draft";
    const mountedSignal = latest?.signal;
    setActive(false);
    flush();
    await Promise.resolve();
    expect(view.container.querySelector("openclaw-plugin-view")).toBe(mountedView);
    expect(mountedSignal?.aborted).toBe(false);
    expect(dispose).not.toHaveBeenCalled();
    setActive(true);
    setOptions((previous) => ({ ...previous, presented: true }));
    await waitForSolid(() => {
      expect(latest?.signal).toBe(mountedSignal);
      expect(latest?.presented).toBe(true);
    });
    expect(view.getByLabelText("Plugin local draft")).toBe(localDraft);
    expect(localDraft.value).toBe("Retained plugin draft");
    selected = undefined;
    for (const listener of listeners) {
      listener();
    }
    await waitForSolid(() =>
      expect(view.container.querySelector("openclaw-plugin-view")).toBeNull(),
    );
    expect(view.container.textContent).toContain("Updated tool output");
    expect(mountedSignal?.aborted).toBe(true);
    expect(dispose).toHaveBeenCalledOnce();
    expect(reportError).not.toHaveBeenCalled();
    selected = replacement;
    for (const listener of listeners) {
      listener();
    }
    setActive(false);
    flush();
    provider.setContext(nextContext);
    setActive(true);
    await waitForSolid(() =>
      expect(view.container.textContent).toContain("Selected tool renderer"),
    );
    expect(nextListeners.size).toBeGreaterThan(0);
    expect(listeners.size).toBe(0);
    const reconnectedSignal = latest?.signal;
    view.unmount();
    await Promise.resolve();
    flush();
    expect(reconnectedSignal?.aborted).toBe(true);
    expect(listeners.size).toBe(0);
    expect(nextListeners.size).toBe(0);
  } finally {
    view.unmount();
  }
});

describe("owned message controls", () => {
  beforeEach(() => localStorage.removeItem("openclaw:skip-rewind-confirm"));
  afterEach(() => dismissConfirmedActionPopovers(document.body));

  it("keeps an open work-context disclosure when the same message key receives fresh metadata", () => {
    const message = (title: string) =>
      buildLocalUserMessage({
        text: "Explain this selection",
        createdAt: 1000,
        workContext: { title, page: "chat" },
      });
    const [source, setSource] = createSignal(message("Before"));
    const view = mountSolid(() => (
      <GroupedMessage
        preparation={prepareChatMessageRender(source())}
        messageKey="same-message"
        options={{ isStreaming: false, showReasoning: false }}
      />
    ));
    const disclosure = view.container.querySelector<HTMLDetailsElement>(
      "details.chat-context-attachment",
    )!;
    expect(disclosure).not.toBeNull();
    disclosure.open = true;
    setSource(message("After"));
    flush();
    expect(view.container.querySelector(".chat-context-attachment")).toBe(disclosure);
    expect(disclosure.open).toBe(true);
    expect(disclosure.textContent).toContain("After");
  });

  it("retains grouped rewind and timestamp controls with current callbacks and metadata", () => {
    const previous = vi.fn();
    const current = vi.fn();
    const prompt = createMessageGroup({ role: "user", content: "Prompt", timestamp: 1000 }, "user");
    const answerAt = (timestamp: number, input: number, output: number) => ({
      role: "assistant",
      content: "Answer",
      timestamp,
      usage: { input, output },
    });
    const answer = createMessageGroup(answerAt(1001, 100, 10), "assistant");
    const [options, setOptions] = createSignal({ onRewind: previous, contextWindow: 4000 });
    const [assistant, setAssistant] = createSignal(answer);
    const view = mountSolid(() => (
      <>
        <MessageGroup group={prompt} options={{ showReasoning: false, ...options() }} />
        <MessageGroup
          group={assistant()}
          options={{ showReasoning: false, contextWindow: options().contextWindow }}
        />
      </>
    ));
    const trigger = view.getByRole("button", { name: "Rewind" });
    trigger.click();
    const confirmation = document.querySelector<HTMLElement>(".chat-confirm-popover")!;
    expect(confirmation).not.toBeNull();
    setOptions({ onRewind: current, contextWindow: 8000 });
    flush();
    expect(view.getByRole("button", { name: "Rewind" })).toBe(trigger);
    expect(document.querySelector(".chat-confirm-popover")).toBe(confirmation);
    confirmation.querySelector<HTMLButtonElement>(".chat-confirm-popover__yes")!.click();
    expect(previous).not.toHaveBeenCalled();
    expect(current).toHaveBeenCalledOnce();

    const timestamp = view.container.querySelector<HTMLButtonElement>(
      ".chat-group.assistant .msg-meta__summary",
    )!;
    expect(timestamp).not.toBeNull();
    timestamp.focus();
    setAssistant({
      ...answer,
      timestamp: 2001,
      messages: [{ ...answer.messages[0]!, message: answerAt(2001, 200, 20) }],
    });
    flush();
    expect(view.container.querySelector(".chat-group.assistant .msg-meta__summary")).toBe(
      timestamp,
    );
    expect(document.activeElement).toBe(timestamp);
  });
});

it("prepares the detailed timestamp only when metadata exposes its label", () => {
  const title = new Date(1000).toLocaleString([], {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "short",
  });
  const clock = vi.spyOn(Date, "now").mockReturnValue(9_000_000_000_000);
  const calendarFormat = vi.spyOn(Intl, "DateTimeFormat");
  const [metadata, setMetadata] = createSignal(false);
  const view = mountSolid(() => (
    <ChatTimestamp timestamp={1000} metadata={metadata() ? [<span>Usage</span>] : undefined} />
  ));
  try {
    expect(calendarFormat.mock.calls.filter(([, options]) => options?.weekday)).toHaveLength(0);
    setMetadata(true);
    flush();
    expect(view.getByRole("button").getAttribute("aria-label")).toContain(title);
    expect(calendarFormat.mock.calls.filter(([, options]) => options?.weekday)).toHaveLength(1);
  } finally {
    view.unmount();
    calendarFormat.mockRestore();
    clock.mockRestore();
  }
});

it("leaves timestamp attributes untouched when only message usage changes", () => {
  const calendarFormat = vi.spyOn(Date.prototype, "toLocaleString");
  const clock = vi.spyOn(Date, "now").mockReturnValue(301_000);
  const answer = createMessageGroup(
    { role: "assistant", content: "Answer", timestamp: 1000, usage: { input: 100, output: 10 } },
    "assistant",
  );
  const [group, setGroup] = createSignal(answer);
  const view = mountSolid(() => (
    <MessageGroup group={group()} options={{ showReasoning: false, contextWindow: 4000 }} />
  ));
  const time = view.container.querySelector<HTMLTimeElement>(".chat-group-timestamp")!;
  const summary = view.container.querySelector<HTMLButtonElement>(".msg-meta__summary")!;
  expect(time.textContent).toBe("5m ago");
  const observer = new MutationObserver(() => {});
  observer.observe(time, { attributes: true });
  observer.observe(summary, { attributes: true });
  calendarFormat.mockClear();
  clock.mockReturnValue(361_000);
  setGroup({
    ...answer,
    messages: [
      {
        ...answer.messages[0]!,
        message: {
          role: "assistant",
          content: "Answer",
          timestamp: 1000,
          usage: { input: 200, output: 20 },
        },
      },
    ],
  });
  flush();
  expect(view.container.querySelector(".msg-meta__tokens")?.textContent).toBe("↑200");
  expect(time.dateTime).toBe("1970-01-01T00:00:01.000Z");
  expect(time.textContent).toBe("5m ago");
  expect(observer.takeRecords()).toEqual([]);
  observer.disconnect();
  clock.mockRestore();
  expect(calendarFormat).not.toHaveBeenCalled();
  calendarFormat.mockRestore();
});

it("offers plugin actions only on persisted assistant answers with the owning session", () => {
  const options = { showReasoning: false, sessionKey: "agent:main:fixture" };
  const answer = { role: "assistant", content: "An earlier answer", timestamp: 1000 };
  const saved = { ...answer, __openclaw: { id: "saved-answer" } };
  const view = mountSolid(() => (
    <>
      <MessageGroup group={createMessageGroup(saved, "assistant")} options={options} />
      <MessageGroup group={createMessageGroup(answer, "assistant")} options={options} />
      <MessageGroup
        group={createMessageGroup({ ...saved, role: "user" }, "user")}
        options={options}
      />
    </>
  ));
  flush();
  const slots = view.container.querySelectorAll("openclaw-plugin-contributions");
  expect(slots).toHaveLength(1);
  expect(slots[0]).toMatchObject({
    kind: "message",
    messageId: "saved-answer",
    sessionKey: options.sessionKey,
  });
});

it("retires the retained answer host when its transcript is hidden", () => {
  const [presented, setPresented] = createSignal(true);
  const group = createMessageGroup(
    { role: "assistant", content: "Earlier", timestamp: 1000, __openclaw: { id: "older" } },
    "assistant",
  );
  const view = mountSolid(() => (
    <ContentPresentation value={presented}>
      <MessageGroup group={group} options={{ showReasoning: false, sessionKey: "agent:main:a" }} />
    </ContentPresentation>
  ));
  flush();
  const slot = view.container.querySelector("openclaw-plugin-contributions");
  expect(slot).toMatchObject({ presented: true, messageId: "older" });
  setPresented(false);
  flush();
  expect(view.container.querySelector("openclaw-plugin-contributions")).toBe(slot);
  expect(slot).toMatchObject({ presented: false });
  setPresented(true);
  flush();
  expect(slot).toMatchObject({ presented: true });
});
