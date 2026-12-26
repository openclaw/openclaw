import { createSignal, flush } from "solid-js";
import { beforeAll, afterEach, expect, it, onTestFinished, vi } from "vitest";
import { page } from "vitest/browser";
import "../../styles.css";
import "../../styles/chat.ts";
import { createGatewayBrowserClientFixture } from "./chat-application-context.test-support.ts";
import { createComposerContainer } from "./chat-composer.test-support.ts";
import { createRefreshChatPane } from "./chat-pane-history.test-support.ts";
import { stopChatRealtimeTalk } from "./chat-realtime.ts";
import { nativeMessage, toolResult } from "./chat-thread-fixtures.test-support.ts";
import { compileTranscriptSearch } from "./chat-transcript-query.ts";
import { createChatProps, disposeChatView, renderChatPropsInto } from "./chat-view.test-helpers.ts";
import { RealtimeTalkConversation } from "./components/chat-realtime-row.ts";
import { getTranscriptState } from "./components/chat-thread-interactions.ts";
import { createChatTranscript } from "./components/chat-transcript-controller.ts";
import { RealtimeTalkSession } from "./talk/session.ts";

beforeAll(async () => {
  await RealtimeTalkConversation.preload();
});
let fixture: HTMLElement | undefined;
afterEach(() => {
  if (fixture) {
    disposeChatView(fixture);
    fixture.remove();
    fixture = undefined;
  }
});
it("reconciles persisted voice while preserving the live tail", async () => {
  await page.viewport(1440, 900);
  fixture = createComposerContainer();
  fixture.style.cssText = "display:block;height:900px;width:100%";
  document.body.append(fixture);
  const transcript = createChatTranscript(() => "talk-reconciliation", {
    canFollowEnd: () => true,
  });
  const props = createChatProps({
    transcript,
    paneId: "talk-reconciliation",
    chatBubbleMode: true,
    assistantName: "Assistant",
    realtimeTalkActive: true,
    messages: [],
    readRealtimeTalkConversation: () => [
      {
        id: "rt-1",
        role: "user",
        text: "Tell me about otters.",
        isStreaming: false,
        transcriptId: "voice:call:1",
      },
      {
        id: "rt-2",
        role: "assistant",
        text: "Otters use rocks to open shellfish.",
        isStreaming: false,
        transcriptId: "voice:call:2",
      },
      { id: "rt-3", role: "user", text: "Now check the room temperature.", isStreaming: true },
    ],
  });
  renderChatPropsInto(fixture, props);
  await expect.poll(() => fixture!.querySelectorAll(".agent-chat__voice-turn").length).toBe(3);
  const firstCorners = () => [
    getComputedStyle(fixture!.querySelector(".chat-group.user .chat-bubble")!).borderTopRightRadius,
    getComputedStyle(fixture!.querySelector(".chat-group.assistant .chat-bubble")!)
      .borderTopLeftRadius,
  ];
  const speechBorder = () =>
    getComputedStyle(fixture!.querySelector(".chat-spoken-response")!).borderStyle;
  expect(speechBorder()).toBe("dashed");
  const liveCorners = firstCorners();
  props.messages = [
    {
      role: "user",
      content: "Tell me about otters.",
      __openclaw: { id: "voice:call:1" },
    },
    {
      role: "assistant",
      content: "Otters use rocks to open shellfish.",
      __openclaw: { id: "voice:call:2", voiceTranscript: "provider-owned" },
    },
  ];
  renderChatPropsInto(fixture, props);
  transcript.scrollToEnd();
  await expect.poll(() => fixture!.querySelectorAll(".chat-text").length).toBe(2);
  expect(fixture.querySelectorAll(".agent-chat__voice-turn")).toHaveLength(1);
  // The rounded theme can override the user corner. Both speakers must match their saved row.
  const savedCorners = firstCorners();
  expect(speechBorder()).toBe("dashed");
  expect(savedCorners[1]).toBe("4px");
  expect(liveCorners).toEqual(savedCorners);
  const renderedMessages = [...fixture.querySelectorAll(".chat-text")]
    .map((element) => element.textContent)
    .join("\n");
  expect(renderedMessages.match(/Tell me about otters\./g)).toHaveLength(1);
  expect(renderedMessages.match(/Otters use rocks to open shellfish\./g)).toHaveLength(1);
  expect(fixture.querySelector(".agent-chat__voice-turn")?.textContent).toContain(
    "Now check the room temperature.",
  );
});

it("keeps an unsaved voice caption above messages typed after it", async () => {
  await page.viewport(1440, 900);
  fixture = createComposerContainer();
  fixture.style.cssText = "display:block;height:900px;width:100%";
  document.body.append(fixture);
  const typedExchange = [
    { role: "user", content: "Typed question.", __openclaw: { id: "m-1", runId: "run-1" } },
    { role: "assistant", content: "Typed answer.", __openclaw: { id: "m-2", runId: "run-1" } },
  ];
  const props = createChatProps({
    transcript: createChatTranscript(() => "talk-chronology", { canFollowEnd: () => true }),
    paneId: "talk-chronology",
    assistantName: "Assistant",
    realtimeTalkActive: true,
    messages: typedExchange,
    readRealtimeTalkConversation: () => [
      {
        id: "rt-1",
        role: "user",
        text: "Spoken question.",
        isStreaming: false,
        afterMessageId: "m-2",
      },
    ],
  });
  renderChatPropsInto(fixture, props);
  await expect.poll(() => fixture!.querySelectorAll(".agent-chat__voice-turn").length).toBe(1);
  props.messages = [
    ...typedExchange,
    { role: "assistant", content: "Spoken answer.", __openclaw: { id: "voice:call:2" } },
    { role: "user", content: "Typed follow-up.", __openclaw: { id: "m-3", runId: "run-2" } },
  ];
  renderChatPropsInto(fixture, props);
  const order = () =>
    [...fixture!.querySelectorAll(".chat-text, .agent-chat__voice-turn-text")].map((element) =>
      element.textContent?.trim(),
    );
  await expect.poll(() => order().length).toBe(5);
  expect(order()).toEqual([
    "Typed question.",
    "Typed answer.",
    "Spoken question.",
    "Spoken answer.",
    "Typed follow-up.",
  ]);
});

async function mobileTalk(paneId: string, overrides: Parameters<typeof createChatProps>[0]) {
  await page.viewport(440, 956);
  const root = createComposerContainer();
  fixture = root;
  root.style.cssText = "display:block;height:956px;width:100%";
  document.body.append(root);
  const props = createChatProps({
    transcript: createChatTranscript(() => paneId, { canFollowEnd: () => true }),
    paneId,
    realtimeTalkActive: true,
    ...overrides,
  });
  const order = () =>
    Array.from(
      root.querySelectorAll(".chat-text, .chat-activity-group, .agent-chat__voice-turn-text"),
      (row) => (row.matches(".chat-activity-group") ? "Search" : row.textContent?.trim()),
    );
  return { props, root, order, render: () => renderChatPropsInto(root, props) };
}

it("keeps the mobile voice reply in place while the first user caption is saved", async () => {
  const question = "Fetch me all news items";
  const { props, render, root } = await mobileTalk("mobile-voice", {
    chatBubbleMode: true,
    realtimeTalkConsultRunId: "consult",
    runId: null,
    runActive: true,
    streamStartedAt: Date.now(),
    readRealtimeTalkConversation: () => [
      {
        id: "rt-1",
        role: "user",
        text: question,
        isStreaming: false,
        transcriptId: "voice:call:1",
        afterMessageId: null,
      },
      {
        id: "rt-2",
        role: "assistant",
        text: "Sure, I’ll gather",
        isStreaming: true,
        afterMessageId: null,
      },
    ],
  });
  render();
  const positions = () =>
    Array.from(root.querySelectorAll(".chat-group"), (group) =>
      Math.round(group.getBoundingClientRect().top),
    );
  await expect.poll(() => root.querySelectorAll(".agent-chat__voice-turn").length).toBe(2);
  await expect.poll(() => root.querySelector(".chat-group--working")).not.toBeNull();
  const indicator = () => root.querySelector(".chat-group--working .chat-working-indicator");
  const working = indicator();
  expect(working).not.toBeNull();
  const captions = Array.from(root.querySelectorAll(".agent-chat__voice-turn"));
  props.loading = true;
  render();
  expect(
    captions.every((caption) => caption.isConnected && caption.getBoundingClientRect().height > 0),
  ).toBe(true);
  expect(indicator() === working, "through initial refresh").toBe(true);
  props.loading = false;
  props.runId = "consult";
  render();
  await expect.poll(() => root.querySelector(".chat-group--working")).not.toBeNull();
  expect(indicator() === working, "through run id adoption").toBe(true);
  const before = positions();
  props.messages = [
    { role: "user", content: question, __openclaw: { id: "voice:call:1", seq: 1 } },
  ];
  render();
  // A later ResizeObserver pass can hide a one-frame jump during the handoff.
  expect(root.querySelectorAll(".agent-chat__voice-turn")).toHaveLength(1);
  expect(root.querySelectorAll(".chat-group.user")).toHaveLength(1);
  expect(positions()).toEqual(before);
  expect(indicator() === working, "through first persisted row").toBe(true);

  const startedAt = Date.now();
  props.messages = [
    ...props.messages,
    nativeMessage("assistant", "Looking up the headlines.", startedAt, {
      id: "progress",
      runId: "consult",
    }),
  ];
  render();
  await expect
    .poll(() => root.querySelector(".chat-group.assistant .chat-text")?.textContent)
    .toContain("Looking up the headlines.");
  expect(indicator()).toBe(working);
  props.toolMessages = [
    toolResult("news", "web_search", "Latest headlines.", startedAt + 1, { runId: "consult" }),
  ];
  render();
  await expect.poll(() => root.querySelector(".chat-activity-group")).not.toBeNull();
  expect(indicator()).toBe(working);

  props.runId = "typed";
  props.messages = [
    nativeMessage("assistant", "Checking.", startedAt + 2, {
      id: "typed-progress",
      runId: "typed",
    }),
  ];
  props.toolMessages = [];
  render();
  expect(indicator()).toBeNull();
  expect(
    root.querySelector(".chat-working-indicator")?.closest(".chat-group")?.textContent,
  ).toContain("Checking.");
});

it("keeps an interruption between the reply and later typing through both saves", async () => {
  const saved = [
    { role: "assistant", content: "Typed answer.", __openclaw: { id: "m-1" } },
    { role: "user", content: "Spoken question.", __openclaw: { id: "voice:call:1" } },
  ];
  const { props, render, root, order } = await mobileTalk("talk-interrupt", {
    messages: saved,
    readRealtimeTalkConversation: () => [
      {
        id: "rt-1",
        role: "user",
        text: "Spoken question.",
        isStreaming: false,
        transcriptId: "voice:call:1",
        afterMessageId: "m-1",
      },
      {
        id: "rt-2",
        role: "assistant",
        text: "Interrupted answer.",
        isStreaming: false,
        transcriptId: "voice:call:2",
        afterMessageId: "m-1",
      },
      {
        id: "rt-3",
        role: "user",
        text: "Wait, shorter please.",
        isStreaming: false,
        transcriptId: "voice:call:3",
        afterMessageId: "voice:call:1",
      },
    ],
  });
  const expected = [
    "Typed answer.",
    "Spoken question.",
    "Interrupted answer.",
    "Wait, shorter please.",
  ];
  render();
  await expect.poll(order).toEqual(expected);
  props.messages = [...saved, { role: "user", content: "Add links.", __openclaw: { id: "typed" } }];
  const withTyping = [...expected, "Add links."];
  render();
  await expect.poll(order).toEqual(withTyping);
  props.messages = [
    ...props.messages,
    { role: "assistant", content: "Interrupted answer.", __openclaw: { id: "voice:call:2" } },
  ];
  render();
  await expect.poll(() => root.querySelectorAll(".chat-text").length).toBe(4);
  expect(order()).toEqual(withTyping);
  props.messages = [
    ...props.messages,
    { role: "user", content: "Wait, shorter please.", __openclaw: { id: "voice:call:3" } },
  ];
  render();
  await expect.poll(() => root.querySelectorAll(".chat-text").length).toBe(5);
  expect(order()).toEqual(withTyping);
});

it("keeps a recorded search at dispatch and captions in call order when the second call saves first", async () => {
  const { state } = createRefreshChatPane(createGatewayBrowserClientFixture());
  const start = vi.spyOn(RealtimeTalkSession.prototype, "start").mockResolvedValue(undefined);
  onTestFinished(() => {
    start.mockRestore();
    stopChatRealtimeTalk(state);
  });
  const meta = (rawSeq: number, id: string) => ({
    id,
    seq: rawSeq + 1,
    transcriptPosition: { source: "snapshot", rawSeq },
  });
  state.chatMessages = [
    nativeMessage("user", "Fetch the news.", 1, meta(1, "first")),
    nativeMessage("assistant", "Here are the headlines.", 2, meta(2, "second")),
    toolResult("news", "web_search", "Headlines", 3, {
      __openclaw: {
        ...meta(3, "news"),
        transcriptPosition: {
          source: "snapshot",
          rawSeq: 3,
          activity: { afterRawSeq: 1, scopeId: "news", startOrder: 0 },
        },
      },
    }),
  ];
  const speak = (text: string, transcriptId: string) =>
    state.realtimeTalk.snapshot.realtimeTalkSession!["callbacks"].onTranscript?.({
      role: "user",
      text,
      itemId: "question",
      transcriptId,
      final: true,
    });
  await state.toggleRealtimeTalk();
  speak("Which story?", "voice:call:1");
  const { props, render, order, root } = await mobileTalk("talk-recorded-activity", {
    messages: state.chatMessages,
    sessionKey: state.sessionKey,
    readRealtimeTalkConversation: () =>
      state.realtimeTalk.snapshot.realtimeTalkConversationState.entries,
  });
  const before = ["Fetch the news.", "Search", "Here are the headlines."];
  render();
  await expect.poll(order).toEqual([...before, "Which story?"]);
  props.messages = [...props.messages, nativeMessage("user", "Summarize it.", 5, meta(5, "typed"))];
  state.chatMessages = props.messages;
  render();
  await expect.poll(order).toEqual([...before, "Which story?", "Summarize it."]);

  await state.toggleRealtimeTalk();
  props.realtimeTalkActive = state.realtimeTalk.snapshot.realtimeTalkActive;
  render();
  await expect.poll(order).toEqual([...before, "Summarize it."]);
  await state.toggleRealtimeTalk();
  props.realtimeTalkActive = state.realtimeTalk.snapshot.realtimeTalkActive;
  speak("Read the links.", "voice:next:1");
  props.messages = [
    ...props.messages,
    nativeMessage("user", "Read the links.", 6, meta(6, "voice:next:1")),
  ];
  render();
  await expect.poll(order).toEqual([...before, "Summarize it.", "Read the links."]);
  props.messages = [
    ...props.messages,
    nativeMessage("user", "Which story?", 7, meta(7, "voice:call:1")),
  ];
  render();
  await expect.poll(order).toEqual([...before, "Which story?", "Summarize it.", "Read the links."]);
  expect(root.querySelector(".agent-chat__voice-turn")).toBeNull();
});

it("previews the saved order before rewinding from Find across a late voice save", async () => {
  const question = "Focus on Europe.";
  const progress = "Checking the latest headlines.";
  const rewind = vi.fn<(entryId: string) => boolean>(() => true);
  const { props, render, root } = await mobileTalk("talk-cut", {
    chatBubbleMode: true,
    onRewindMessage: rewind,
    messages: [
      { role: "user", content: "Earlier question.", __openclaw: { id: "earlier" } },
      { role: "assistant", content: "Earlier news.", __openclaw: { id: "news" } },
      {
        role: "assistant",
        content: "Hidden activity",
        __openclaw: { id: "quiet", silentTurnActivity: true },
      },
      {
        role: "assistant",
        stopReason: "toolUse",
        content: [
          { type: "text", text: progress },
          { type: "toolCall", id: "news-search", name: "web_search", arguments: {} },
        ],
        __openclaw: { id: "checking" },
      },
      { role: "user", content: question, __openclaw: { id: "voice:call:1" } },
    ],
    readRealtimeTalkConversation: () => [
      {
        id: "rt-1",
        role: "user",
        text: question,
        isStreaming: false,
        transcriptId: "voice:call:1",
        afterMessageId: "quiet",
      },
    ],
  });
  render();
  const texts = () =>
    Array.from(root.querySelectorAll(".chat-text"), (el) => el.textContent?.trim());
  await expect.poll(texts).toEqual(["Earlier question.", "Earlier news.", question, progress]);
  const search = getTranscriptState(props.paneId).search;
  search.toggle();
  search.setQuery(compileTranscriptSearch(question));
  render();
  await expect.poll(texts).toEqual([question]);
  root
    .querySelector(".chat-text")!
    .closest(".chat-bubble")!
    .dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        composed: true,
        cancelable: true,
        clientX: 150,
        clientY: 300,
      }),
    );
  const action = () =>
    [...document.querySelectorAll<HTMLButtonElement>(".chat-reply-context-menu button")].find(
      (e) => e.textContent?.trim() === "Rewind to here",
    );
  await expect.poll(action).toBeTruthy();
  action()!.click();
  const dialog = document.querySelector<HTMLElement>(".chat-confirm-popover")!;
  expect(dialog.textContent).not.toContain("Hidden activity");
  expect(dialog.textContent).toContain(progress);
  expect(dialog.textContent).toContain(question);
  expect(rewind).not.toHaveBeenCalled();
  dialog.querySelector<HTMLButtonElement>(".chat-confirm-popover__yes")!.click();
  expect(rewind).toHaveBeenCalledExactlyOnceWith("voice:call:1");
});

it.each([390, 1280])(
  "keeps saved speech retired when a history window slides at %i px",
  async (width) => {
    await page.viewport(width, 844);
    fixture = createComposerContainer();
    fixture.style.cssText = "display:block;height:844px;width:100%";
    document.body.append(fixture);
    const paneId = `talk-window-${width}`;
    const transcript = createChatTranscript(() => paneId, { canFollowEnd: () => true });
    const saved = [
      "Hi there",
      "Hi! How can I help?",
      "Any local news?",
      "I’ll check the headlines.",
    ].map((content, index) =>
      nativeMessage(index % 2 ? "assistant" : "user", content, index + 1, {
        seq: index + 1,
        id: `voice:call:${index + 1}`,
      }),
    );
    const latest = nativeMessage("assistant", "The trail reopens on Sunday.", 7, {
      seq: 7,
      id: "trail",
    });
    const entries = [
      ...saved.map((message, index) => ({
        id: `caption-${index}`,
        role: index % 2 ? ("assistant" as const) : ("user" as const),
        text: message.content,
        isStreaming: false,
        transcriptId: `voice:call:${index + 1}`,
        afterMessageId: index ? `voice:call:${index}` : "intro",
      })),
      {
        id: "unsaved",
        role: "user" as const,
        text: "Is it accessible?",
        transcriptId: "voice:call:7",
        isStreaming: false,
        afterMessageId: "trail",
      },
    ];
    const history = [nativeMessage("assistant", "Welcome", 0, { id: "intro" }), ...saved, latest];
    const props = createChatProps({
      transcript,
      paneId,
      chatBubbleMode: true,
      assistantName: "Assistant",
      realtimeTalkActive: true,
      messages: history,
      readRealtimeTalkConversation: () => entries,
    });
    const live = () =>
      [...fixture!.querySelectorAll(".agent-chat__voice-turn-text")].map((row) => row.textContent);
    renderChatPropsInto(fixture, props);
    await expect.poll(live).toEqual(["Is it accessible?"]);
    props.messages = [latest];
    renderChatPropsInto(fixture, props);
    transcript.scrollToEnd();
    await expect.poll(() => fixture!.textContent).not.toContain("Any local news?");
    await expect.poll(() => fixture!.textContent).toContain("The trail reopens on Sunday.");
    expect(live()).toEqual(["Is it accessible?"]);
    props.messages = history;
    renderChatPropsInto(fixture, props);
    await expect.poll(() => fixture!.textContent).toContain("Any local news?");
    expect(live()).toEqual(["Is it accessible?"]);
    const thread = fixture.querySelector(".chat-thread")!;
    thread.scrollTop = 0;
    thread.dispatchEvent(new Event("scroll"));
    await expect.poll(() => fixture!.textContent).toContain("Hi there");
    expect(fixture.textContent?.match(/Hi there/g)).toHaveLength(1);
  },
);

it("keeps Working at the bottom while Talk adds a caption in a long chat", async () => {
  await page.viewport(390, 844);
  fixture = createComposerContainer();
  fixture.style.cssText = "display:block;height:844px;width:100%";
  document.body.append(fixture);
  const paneId = "talk-follow";
  const transcript = createChatTranscript(() => paneId, { canFollowEnd: () => true });
  const messages = Array.from({ length: 20 }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    content: "Earlier turn " + i + " in a conversation with saved history.",
    __openclaw: { id: "past-" + i },
  }));
  const question = {
    id: "u",
    role: "user" as const,
    text: "What upcoming conferences am I attending?",
    isStreaming: false,
    afterMessageId: "past-19",
  };
  const [speaking, setSpeaking] = createSignal(false);
  const props = createChatProps({
    transcript,
    paneId,
    sessionKey: paneId,
    chatBubbleMode: false,
    realtimeTalkActive: true,
    runId: "talk-realtime-consult-42",
    runActive: true,
    messages,
    stream: null,
    streamStartedAt: Date.now(),
    readRealtimeTalkConversation: () =>
      speaking()
        ? [
            question,
            {
              id: "a",
              role: "assistant",
              text: "I’ll check your calendar for upcoming conferences.",
              isStreaming: true,
              afterMessageId: "past-19",
            },
          ]
        : [question],
  });
  renderChatPropsInto(fixture, props);
  const frame = () =>
    new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
  const working = () => fixture!.querySelector(".chat-working-indicator");
  await expect.poll(working).not.toBeNull();
  await document.fonts.ready;
  await expect.poll(() => transcript.isPositionSettled).toBe(true);
  for (let i = 0; i < 12; i++) {
    await frame();
  }
  transcript.scrollToEnd();
  const thread = fixture.querySelector(".chat-thread")!;
  await expect
    .poll(
      () =>
        thread.scrollTop > 0 && thread.scrollHeight - thread.clientHeight - thread.scrollTop <= 1,
    )
    .toBe(true);
  const top = () => Math.round(working()!.getBoundingClientRect().top);
  await frame();
  expect(thread.scrollHeight - thread.clientHeight - thread.scrollTop).toBeLessThanOrEqual(1);
  const before = top();
  setSpeaking(true);
  flush();
  // A later resize notification can mask the initial displacement.
  const positions = [top()];
  for (let i = 0; i < 3; i++) {
    await frame();
    positions.push(top());
  }
  expect(fixture.querySelectorAll(".agent-chat__voice-turn")).toHaveLength(2);
  expect(Math.max(...positions.map((y) => Math.abs(y - before)))).toBeLessThanOrEqual(1);
});
