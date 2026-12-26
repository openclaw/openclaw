import { createSignal } from "solid-js";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { page } from "vitest/browser";
import { flush } from "../../test-helpers/solid-settle.ts";
import "../../styles.css";
import "../../styles/chat.ts";
import { createGatewayBrowserClientFixture } from "./chat-application-context.test-support.ts";
import { createComposerContainer } from "./chat-composer.test-support.ts";
import { createRefreshChatPane } from "./chat-pane-history.test-support.ts";
import { stopChatRealtimeTalk } from "./chat-realtime.ts";
import { nativeMessage, toolResult } from "./chat-thread-fixtures.test-support.ts";
import { compileTranscriptSearch } from "./chat-transcript-query.ts";
import { createChatProps, disposeChatView, renderChatPropsInto } from "./chat-view.test-helpers.ts";
import { resolveChatCommentAnchor } from "./components/chat-comment-anchor.ts";
import { getTranscriptState } from "./components/chat-thread-interactions.ts";
import { createChatTranscript } from "./components/chat-transcript-controller.ts";
import { createRealtimeTalkConversationState } from "./talk/conversation-state.ts";
import {
  orderRealtimeTalkConversation,
  updateRealtimeTalkConversation,
} from "./talk/conversation.ts";
import { RealtimeTalkSession } from "./talk/session.ts";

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
    getComputedStyle(fixture!.querySelector(".chat-group.assistant .chat-spoken-response")!)
      .borderTopLeftRadius,
  ];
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
      provenance: { kind: "realtime_voice", sourceChannel: "talk" },
      __openclaw: { id: "voice:call:2" },
    },
  ];
  renderChatPropsInto(fixture, props);
  transcript.scrollToEnd();
  await expect.poll(() => fixture!.querySelectorAll(".chat-text").length).toBe(2);
  expect(fixture.querySelectorAll(".agent-chat__voice-turn")).toHaveLength(1);
  // The rounded theme can override the user corner. Both speakers must match their saved row.
  const savedCorners = firstCorners();
  expect(savedCorners[1]).toBe("16px");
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

it("restores a comment on rendered Markdown from a saved standalone Talk turn", async () => {
  fixture = createComposerContainer();
  document.body.append(fixture);
  renderChatPropsInto(
    fixture,
    createChatProps({
      chatBubbleMode: true,
      messages: [
        {
          role: "assistant",
          content: "Open **today**.",
          api: "realtime",
          model: "realtime-voice",
          provenance: { kind: "realtime_voice", sourceChannel: "talk" },
          __openclaw: { id: "voice:call:2" },
        },
      ],
    }),
  );
  const source = { entryId: "voice:call:2", text: "today", start: 5, end: 10 };
  const saved = () => fixture!.querySelectorAll<HTMLElement>(".chat-spoken-response");
  await expect.poll(() => saved()[0]?.dataset.entryId).toBe(source.entryId);
  await expect
    .poll(() => resolveChatCommentAnchor(saved(), source)?.range.toString())
    .toBe("today");
  expect(saved()[0]?.querySelector("strong")?.textContent).toBe("today");
});

it.each([440, 1280])(
  "marks standalone assistant speech live and after history saves it separately at %i px",
  async (width) => {
    await page.viewport(width, 956);
    fixture = createComposerContainer();
    fixture.style.cssText = "display:block;height:956px;width:100%";
    document.body.append(fixture);
    const paneId = "talk-standalone-speech";
    const text = "I can hear you, but I can't see your screen.";
    const [entries, setEntries] = createSignal(createRealtimeTalkConversationState().entries);
    const props = createChatProps({
      paneId,
      transcript: createChatTranscript(() => paneId, { canFollowEnd: () => true }),
      realtimeTalkActive: true,
      messages: [
        { role: "user", content: "Can you see this?", __openclaw: { id: "voice:call:1" } },
        { role: "assistant", content: "I can see your message.", __openclaw: { id: "written" } },
      ],
      readRealtimeTalkConversation: entries,
    });
    const speech = () => fixture!.querySelectorAll<HTMLElement>(".chat-spoken-response");
    renderChatPropsInto(fixture, props);
    await expect.poll(() => fixture!.querySelectorAll(".chat-text").length).toBe(2);
    expect(speech()).toHaveLength(0);
    const voice = updateRealtimeTalkConversation(createRealtimeTalkConversationState(), {
      role: "assistant",
      text,
      final: false,
      transcriptId: "voice:call:2",
      afterMessageId: "written",
    });
    setEntries(voice.entries);
    await expect.poll(() => speech()[0]?.textContent).toContain(text);
    expect(speech()).toHaveLength(1);
    const frame = () =>
      new Promise<void>((done) => {
        requestAnimationFrame(() => done());
      });
    await frame();
    await frame();
    const live = speech()[0]!.getBoundingClientRect();
    const frames: number[][] = [];
    let handle = 0;
    const sample = () => {
      const box = speech()[0]?.getBoundingClientRect();
      frames.push(box ? [box.x, box.y, box.width, box.height] : []);
      handle = requestAnimationFrame(sample);
    };
    sample();
    onTestFinished(() => cancelAnimationFrame(handle));
    props.messages = [
      ...props.messages,
      {
        role: "assistant",
        content: text,
        api: "realtime",
        model: "realtime-voice",
        provenance: { kind: "realtime_voice", sourceChannel: "talk" },
        __openclaw: { id: "voice:call:2" },
      },
    ];

    renderChatPropsInto(fixture, props);
    await expect.poll(() => fixture!.querySelectorAll(".chat-text").length).toBe(3);
    expect(fixture!.querySelector(".agent-chat__voice-turn")).toBeNull();
    props.realtimeTalkActive = false;
    setEntries([]);
    renderChatPropsInto(fixture, props);
    expect(speech()).toHaveLength(1);
    const saved = speech()[0]!;
    expect(saved.textContent).toContain("Spoken response");
    expect(saved.textContent).toContain(text);
    expect(getComputedStyle(saved).borderTopStyle).toBe("dashed");
    await frame();
    await frame();
    cancelAnimationFrame(handle);
    expect(frames).toEqual(frames.map(() => [live.x, live.y, live.width, live.height]));
    expect([...fixture.querySelectorAll(".chat-text")].map((el) => el.textContent?.trim())).toEqual(
      ["Can you see this?", "I can see your message.", text],
    );
  },
);

it("keeps speech below its own answer when history arrives mid-sentence", async () => {
  fixture = createComposerContainer();
  fixture.style.cssText = "display:block;height:900px;width:100%";
  document.body.append(fixture);
  const delivery = updateRealtimeTalkConversation(createRealtimeTalkConversationState(), {
    role: "assistant",
    text: "Here is what I found.",
    itemId: "headlines",
    afterMessageId: "old-reply",
    final: false,
    consultDelivery: { runId: "current-consult", messageId: "current-reply" },
  });
  const interrupt = updateRealtimeTalkConversation(delivery, {
    role: "user",
    text: "Wait, focus on Europe.",
    final: false,
    afterMessageId: "old-reply",
  });
  const [turns, setTurns] = createSignal(interrupt.entries);
  const props = createChatProps({
    paneId: "talk-consult-caption",
    transcript: createChatTranscript(() => "talk-consult-caption", { canFollowEnd: () => true }),
    realtimeTalkActive: true,
    messages: [
      {
        role: "assistant",
        content: "I’ll check the headlines.",
        stopReason: "stop",
        openclawStreamFallback: {
          source: "segment",
          itemId: "progress",
          replacementText: "I’ll check the headlines.",
        },
        __openclaw: { id: "current-reply", runId: "current-consult" },
      },
      {
        role: "assistant",
        content: "Earlier consult answer.",
        __openclaw: { id: "old-reply", runId: "old-consult" },
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Hidden fallback.", openclawFallback: true }],
        __openclaw: { id: "current-reply", runId: "current-consult" },
      },
    ],
    readRealtimeTalkConversation: turns,
  });
  const caption = () => fixture!.querySelector(".agent-chat__voice-turn-text")?.textContent;
  renderChatPropsInto(fixture, props);
  await expect.poll(caption).toBe("Here is what I found.");
  props.messages = [
    ...props.messages.slice(0, -1),
    {
      role: "assistant",
      content: "Current consult answer.",
      __openclaw: { id: "current-reply", runId: "current-consult" },
    },
  ];
  renderChatPropsInto(fixture, props);
  await expect.poll(() => fixture!.textContent).toContain("Current consult answer.");
  await expect
    .poll(() => fixture!.querySelector(".chat-spoken-response")?.textContent)
    .toContain("Here is what I found.");
  await expect
    .poll(() => fixture!.textContent)
    .toMatch(/Current consult answer\..*Here is what I found\..*Wait, focus on Europe\./s);
  const announcement = () => fixture!.querySelector(".chat-spoken-announcement")?.textContent;
  const spokenResponse = "Here is what I found. Two headlines.";
  const late = updateRealtimeTalkConversation(interrupt, {
    role: "assistant",
    text: "Separate thought.",
    final: true,
    textMode: "standalone",
    transcriptId: "voice:other",
    afterMessageId: "current-reply",
  });
  const completed = updateRealtimeTalkConversation(late, {
    role: "assistant",
    itemId: "headlines",
    text: spokenResponse,
    final: true,
    consultDelivery: { runId: "current-consult", messageId: "current-reply" },
  });
  setTurns(completed.entries);
  await expect
    .poll(() => fixture!.textContent)
    .toMatch(/Two headlines\..*Wait, focus on Europe\./s);
  expect(announcement()).toBe(spokenResponse);
  props.messages = [
    ...props.messages.slice(0, -1),
    {
      role: "assistant",
      content: "Current consult answer.",
      __openclaw: { id: "current-reply", runId: "current-consult", spokenResponse },
    },
  ];
  renderChatPropsInto(fixture, props);
  await expect.poll(announcement).toBe("");
  expect(fixture!.textContent).toMatch(/Two headlines\..*Wait, focus on Europe\./s);
});

it.each([390, 1280])("shows a retry over the earlier saved readback at %i px", async (width) => {
  await page.viewport(width, 820);
  fixture = createComposerContainer();
  fixture.style.cssText = "display:block;height:820px;width:100%";
  document.body.append(fixture);
  const consultDelivery = { runId: "consult", messageId: "reply", spokenResponseOrder: 2 };
  const answer = (spokenResponse: string, spokenResponseOrder: number) => ({
    role: "assistant",
    content: "[Library](https://example.org/library) opens at noon on Sunday.",
    __openclaw: { id: "reply", runId: "consult", spokenResponse, spokenResponseOrder },
  });
  const previous = "The library opens on Sunday";
  const retry = "Doors open at noon.";
  const [entries, setEntries] = createSignal(createRealtimeTalkConversationState().entries);
  const props = createChatProps({
    messages: [answer(previous, 1)],
    chatBubbleMode: true,
    realtimeTalkActive: true,
    readRealtimeTalkConversation: entries,
  });
  const spoken = () => fixture!.querySelector(".chat-spoken-response")?.textContent;
  renderChatPropsInto(fixture, props);
  await expect.poll(spoken).toContain(previous);
  const delivery = { role: "assistant", itemId: "retry", consultDelivery } as const;
  const live = updateRealtimeTalkConversation(createRealtimeTalkConversationState(), {
    ...delivery,
    text: "Doors open",
    final: false,
  });
  setEntries(live.entries);
  flush();
  await expect.poll(spoken).toContain("Doors open");
  expect(spoken()).not.toContain(previous);
  setEntries(
    updateRealtimeTalkConversation(live, { ...delivery, text: retry, final: true }).entries,
  );
  await expect.poll(spoken).toContain(retry);
  const announcement = () => fixture!.querySelector(".chat-spoken-announcement")?.textContent;
  expect(announcement()).toBe(retry);
  props.messages = [answer(retry, 2)];
  renderChatPropsInto(fixture, props);
  await expect.poll(announcement).toBe("");
  expect(spoken()).toContain(retry);
  expect(fixture.querySelectorAll(".chat-spoken-response")).toHaveLength(1);
  expect(fixture.querySelectorAll(".chat-text a")).toHaveLength(1);
});

it.each([320, 390, 1280])("keeps a spoken response stable at %i px", async (width) => {
  await page.viewport(width, 820);
  fixture = createComposerContainer();
  fixture.style.cssText = "display:block;height:820px;width:100%";
  document.body.append(fixture);
  const content =
    "**Local news**\n\n- [River trail](https://example.org/trail) reopens Saturday.\n- [Library](https://example.org/library) adds Sunday hours.";
  const spokenResponse =
    "The trail opens again       this Saturday,     and you can now       visit the library cafe\u0301 on Sundays.";
  const question = {
    role: "user",
    content: "What’s in the local news?",
    __openclaw: { id: "question", spokenResponse: "Not an assistant answer." },
  };
  const answer = {
    role: "assistant",
    content,
    stopReason: "stop",
    __openclaw: { id: "reply", runId: "consult" },
  };
  const history = [
    question,
    {
      role: "assistant",
      content: [
        { type: "toolCall", id: "find", name: "web_search", arguments: { query: "local news" } },
      ],
      __openclaw: { id: "search", runId: "consult" },
    },
    {
      role: "toolResult",
      toolCallId: "find",
      toolName: "web_search",
      content: "Local results",
      __openclaw: { id: "found", runId: "consult" },
    },
  ];
  const [entries, setEntries] = createSignal(createRealtimeTalkConversationState().entries);
  const paneId = `talk-spoken-response-${width}`;
  const props = createChatProps({
    paneId,
    onReact: () => undefined,
    onSetReply: () => undefined,
    transcript: createChatTranscript(() => paneId, { canFollowEnd: () => true }),
    chatBubbleMode: true,
    showToolCalls: true,
    messages: [...history, answer],
    realtimeTalkActive: true,
    readRealtimeTalkConversation: entries,
  });
  const speech = () => fixture!.querySelectorAll<HTMLElement>(".chat-spoken-response");
  renderChatPropsInto(fixture, props);
  await expect.poll(() => fixture!.querySelectorAll(".chat-text a").length).toBe(2);
  expect(speech()).toHaveLength(0);
  const announcement = fixture.querySelector(".chat-spoken-announcement");
  expect(fixture.querySelectorAll('[role="log"]')).toHaveLength(1);
  expect(announcement?.getAttribute("aria-live")).toBe("polite");
  expect(announcement?.textContent).toBe("");
  const delivery = {
    role: "assistant" as const,
    itemId: "readback",
    consultDelivery: { runId: "consult", messageId: "reply" },
    afterMessageId: "question",
  };
  let conversation = updateRealtimeTalkConversation(createRealtimeTalkConversationState(), {
    ...delivery,
    text: " ",
    final: false,
  });
  setEntries(conversation.entries);
  flush();
  expect(speech()).toHaveLength(0);
  conversation = updateRealtimeTalkConversation(conversation, {
    ...delivery,
    text: "The trail opens",
    final: false,
  });
  setEntries(conversation.entries);
  await expect.poll(() => speech()[0]?.textContent).toContain("The trail opens");
  expect(announcement?.textContent).toBe("The trail opens");
  const live = speech()[0]!;
  const initial = live.getBoundingClientRect();
  const dot = live.querySelector(".agent-chat__voice-turn-stream")!;
  const label = live.querySelector(".chat-spoken-response__label")!;
  expect(dot.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    label.getBoundingClientRect().bottom,
  );
  expect(live.textContent).toContain("Spoken response");
  expect(getComputedStyle(live).borderTopStyle).toBe("dashed");
  await expect.poll(() => fixture!.querySelectorAll(".chat-text a").length).toBe(2);
  const written = () =>
    fixture!.querySelector(".chat-text a")!.closest<HTMLElement>(".chat-bubble")!;
  expect(live.getBoundingClientRect().top).toBeGreaterThanOrEqual(
    written().getBoundingClientRect().bottom,
  );
  conversation = updateRealtimeTalkConversation(conversation, {
    ...delivery,
    text: " again",
    final: false,
  });
  setEntries(conversation.entries);
  await expect.poll(() => speech()[0]?.textContent).toContain("The trail opens again");
  expect(speech()[0]).toBe(live);
  expect(announcement?.textContent).toBe("The trail opens again");
  expect(live.getBoundingClientRect().width).toBe(initial.width);
  expect(live.getBoundingClientRect().top).toBe(initial.top);
  props.messages = [
    { role: "user", content: "An earlier question.", __openclaw: { id: "older" } },
    ...props.messages,
  ];
  renderChatPropsInto(fixture, props);
  await expect.poll(() => fixture!.textContent).toContain("An earlier question.");
  const refreshed = speech()[0]!;
  expect(refreshed.textContent).toContain("The trail opens again");
  conversation = updateRealtimeTalkConversation(conversation, {
    ...delivery,
    text: spokenResponse,
    final: true,
  });
  setEntries(conversation.entries);
  await expect.poll(() => speech()[0]?.textContent).toContain(spokenResponse);
  expect(speech()[0]).toBe(refreshed);
  const liveHeight = refreshed.getBoundingClientRect().height;
  const liveWhitespace = getComputedStyle(
    refreshed.querySelector(".agent-chat__voice-turn-text")!,
  ).whiteSpace;
  const liveGap = refreshed.getBoundingClientRect().top - written().getBoundingClientRect().bottom;
  props.messages = [
    ...history,
    { ...answer, __openclaw: { ...answer["__openclaw"], spokenResponse } },
  ];
  renderChatPropsInto(fixture, props);
  await expect.poll(() => fixture!.querySelector(".agent-chat__voice-turn")).toBeNull();
  expect(speech()).toHaveLength(1);
  await expect.poll(() => announcement?.textContent).toBe("");
  setEntries([]);
  props.realtimeTalkActive = false;
  renderChatPropsInto(fixture, props);
  await expect.poll(() => speech()[0]?.textContent).toContain(spokenResponse);
  await expect.poll(() => fixture!.querySelectorAll(".chat-text a").length).toBe(2);
  const bubble = written();
  expect(speech()).toHaveLength(1);
  const saved = speech()[0]!;
  expect(saved.getBoundingClientRect().height).toBe(liveHeight);
  expect(getComputedStyle(saved.querySelector(".chat-text")!).whiteSpace).toBe(liveWhitespace);
  expect(getComputedStyle(saved).borderTopStyle).toBe("dashed");
  expect(getComputedStyle(bubble).borderTopStyle).not.toBe("dashed");
  expect(saved.getBoundingClientRect().top - bubble.getBoundingClientRect().bottom).toBe(liveGap);
  expect(saved.getBoundingClientRect().top).toBeGreaterThanOrEqual(
    bubble.getBoundingClientRect().bottom,
  );
  expect(saved.getBoundingClientRect().right).toBeLessThanOrEqual(width);
  expect(saved.getBoundingClientRect().height).toBeGreaterThan(0);
  expect(fixture.querySelectorAll(".chat-group.assistant")).toHaveLength(1);
  expect([...bubble.querySelectorAll("a")].map((link) => link.href)).toEqual([
    "https://example.org/trail",
    "https://example.org/library",
  ]);
  const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  onTestFinished(() => write.mockRestore());
  fixture
    .querySelector<HTMLButtonElement>(
      '.chat-group.assistant button[aria-label="Copy as markdown"]',
    )!
    .click();
  await expect.poll(() => write.mock.calls[0]?.[0]).toBe(content);

  const search = getTranscriptState(props.paneId).search;
  search.toggle();
  search.setQuery(compileTranscriptSearch("visit the library café"));
  renderChatPropsInto(fixture, props);
  await expect
    .poll(() =>
      Array.from(CSS.highlights.get("openclaw-chat-search") ?? [])
        .filter((range) => speech()[0]?.contains(range.startContainer))
        .map((range) => (range instanceof Range ? range.toString().normalize("NFC") : null)),
    )
    .toEqual(["visit the library café"]);
  expect(fixture.querySelectorAll(".chat-group.assistant")).toHaveLength(1);
  expect(fixture.querySelectorAll(".chat-text a")).toHaveLength(2);
});

it.each([true, false])("scopes the Working row to one run (Talk active: %s)", async (active) => {
  await page.viewport(1440, 900);
  fixture = createComposerContainer();
  fixture.style.cssText = "display:block;height:900px;width:100%";
  document.body.append(fixture);
  const props = createChatProps({
    transcript: createChatTranscript(() => "talk-working", {
      canFollowEnd: () => true,
    }),
    paneId: "talk-working",
    assistantName: "Assistant",
    realtimeTalkActive: true,
    realtimeTalkConsultRunId: "consult-run",
    runId: "consult-run",
    runActive: true,
    stream: null,
    streamStartedAt: Date.now(),
    messages: [],
    readRealtimeTalkConversation: () => [
      {
        id: "rt-1",
        role: "user",
        text: "Fetch the news.",
        isStreaming: false,
        transcriptId: "voice:call:1",
      },
      {
        id: "rt-2",
        role: "assistant",
        text: "Sure, one moment.",
        isStreaming: false,
        transcriptId: "voice:call:2",
      },
    ],
  });
  renderChatPropsInto(fixture, props);
  await expect.poll(() => fixture!.querySelectorAll(".agent-chat__voice-turn").length).toBe(2);
  props.messages = [
    {
      role: "user",
      content: "Fetch the news.",
      __openclaw: { id: "voice:call:1" },
    },
    {
      role: "assistant",
      content: "Sure, one moment.",
      __openclaw: { id: "voice:call:2" },
    },
  ];
  renderChatPropsInto(fixture, props);
  await expect.poll(() => fixture!.querySelectorAll(".chat-text").length).toBe(2);
  expect(fixture.querySelectorAll(".agent-chat__voice-turn")).toHaveLength(0);
  expect(fixture.querySelectorAll(".chat-group.assistant")).toHaveLength(2);
  props.realtimeTalkActive = active;
  renderChatPropsInto(fixture, props);
  await expect.poll(() => fixture!.querySelectorAll(".chat-group.assistant").length).toBe(2);
  props.runId = "later-typed-run";
  renderChatPropsInto(fixture, props);
  await expect.poll(() => fixture!.querySelectorAll(".chat-group.assistant").length).toBe(1);
});

it.each(["consult-run", "other-run", "pending", "ambiguous"])(
  "matches a Gateway-only Working indicator to its admitted consult (%s)",
  async (runId) => {
    await page.viewport(1440, 900);
    fixture = createComposerContainer();
    fixture.style.cssText = "display:block;height:900px;width:100%";
    document.body.append(fixture);
    const paneId = `talk-gateway-${runId}`;
    const props = createChatProps({
      transcript: createChatTranscript(() => paneId, { canFollowEnd: () => true }),
      paneId,
      sessionKey: paneId,
      realtimeTalkActive: true,
      realtimeTalkConsultRunId: "consult-run",
      runId: null,
      selectedSession: {
        key: paneId,
        kind: "direct",
        updatedAt: 1,
        hasActiveRun: true,
        activeRunIds:
          runId === "pending"
            ? undefined
            : runId === "ambiguous"
              ? ["consult-run", "other-run"]
              : [runId],
      },
      runActive: true,
      stream: null,
      streamStartedAt: Date.now(),
      messages: [{ role: "assistant", content: "Prior answer.", __openclaw: { id: "prior" } }],
      readRealtimeTalkConversation: () => [
        { id: "live", role: "user", text: "Fetch the news.", isStreaming: true },
      ],
    });
    renderChatPropsInto(fixture, props);
    await expect.poll(() => fixture!.querySelector(".chat-working-indicator")).not.toBeNull();
    const groups = () => fixture!.querySelectorAll(".chat-group.assistant").length;
    await expect.poll(groups).toBe(runId === "consult-run" || runId === "pending" ? 2 : 1);
    if (runId === "pending") {
      props.runId = "consult-run";
      props.readRealtimeTalkConversation = () => [];
      renderChatPropsInto(fixture, props);
      await expect.poll(() => fixture!.querySelector(".agent-chat__voice-turn")).toBeNull();
      expect(groups()).toBe(2);
      props.runId = "unrelated";
      renderChatPropsInto(fixture, props);
      await expect.poll(groups).toBe(1);
    }
  },
);

it("keeps Working attached to the same Talk reply when a tool arrives", async () => {
  await page.viewport(440, 956);
  fixture = createComposerContainer();
  fixture.style.cssText = "display:block;height:956px;width:100%";
  document.body.append(fixture);
  const runId = "consult-run";
  const startedAt = Date.now();
  const props = createChatProps({
    transcript: createChatTranscript(() => "attached", { canFollowEnd: () => true }),
    paneId: "attached",
    sessionKey: "attached",
    runActive: true,
    runId,
    realtimeTalkActive: true,
    realtimeTalkConsultRunId: runId,
    stream: null,
    streamStartedAt: startedAt,
    messages: [
      nativeMessage("user", "Fetch the news.", startedAt, { id: "voice:call:1" }),
      nativeMessage("assistant", "Looking up the headlines.", startedAt + 1, {
        id: "progress",
      }),
    ],
    readRealtimeTalkConversation: () => [
      {
        id: "rt-1",
        role: "user",
        text: "Fetch the news.",
        isStreaming: false,
        transcriptId: "voice:call:1",
        afterMessageId: null,
      },
    ],
  });
  renderChatPropsInto(fixture, props);
  const indicator = () => fixture!.querySelector(".chat-working-indicator");
  await expect
    .poll(() => indicator()?.closest(".chat-group")?.textContent)
    .toContain("Looking up the headlines.");
  await expect.poll(() => props.transcript.isPositionSettled).toBe(true);
  const working = indicator();
  props.toolMessages = [
    toolResult("news", "web_search", "Latest headlines.", startedAt + 2, { runId }),
  ];
  renderChatPropsInto(fixture, props);
  await expect.poll(() => fixture!.querySelector(".chat-activity-group")).not.toBeNull();
  expect(indicator() === working).toBe(true);
  expect(indicator()?.closest(".chat-group")?.textContent).toContain("Looking up the headlines.");
});

it.each([false, true])(
  "keeps the same Working row through voice consult progress (caption saved: %s)",
  async (saved) => {
    await page.viewport(440, 956);
    fixture = createComposerContainer();
    fixture.style.cssText = "display:block;height:956px;width:100%";
    document.body.append(fixture);
    const paneId = `talk-progress-${saved}`;
    const runId = "consult-run";
    const startedAt = Date.now();
    const question = nativeMessage("user", "Fetch the news.", startedAt, { id: "voice:call:1" });
    const props = createChatProps({
      transcript: createChatTranscript(() => paneId, { canFollowEnd: () => true }),
      paneId,
      sessionKey: paneId,
      realtimeTalkActive: true,
      realtimeTalkConsultRunId: runId,
      runActive: true,
      runId: null,
      streamStartedAt: startedAt,
      messages: saved ? [question] : [],
      readRealtimeTalkConversation: () => [
        {
          id: "rt-1",
          role: "user",
          text: question.content,
          transcriptId: "voice:call:1",
          isStreaming: false,
          afterMessageId: null,
        },
      ],
    });
    renderChatPropsInto(fixture, props);
    const indicator = () => fixture!.querySelector(".chat-group--working .chat-working-indicator");
    await expect.poll(indicator).not.toBeNull();
    const working = indicator();
    props.runId = runId;
    renderChatPropsInto(fixture, props);
    expect(indicator()).toBe(working);

    props.messages = [
      ...props.messages,
      nativeMessage("assistant", "Looking up the headlines.", startedAt + 1, {
        id: "progress",
        runId,
      }),
    ];
    renderChatPropsInto(fixture, props);
    await expect
      .poll(() => fixture!.querySelector(".chat-group.assistant .chat-text")?.textContent)
      .toContain("Looking up the headlines.");
    expect(indicator()).toBe(working);

    props.toolMessages = [
      toolResult("news", "web_search", "Latest headlines.", startedAt + 2, { runId }),
    ];
    renderChatPropsInto(fixture, props);
    await expect.poll(() => fixture!.querySelector(".chat-activity-group")).not.toBeNull();
    expect(indicator()).toBe(working);

    props.runId = "typed";
    props.messages = [
      nativeMessage("assistant", "Checking.", startedAt + 3, {
        id: "typed-progress",
        runId: "typed",
      }),
    ];
    props.toolMessages = [];
    renderChatPropsInto(fixture, props);
    expect(indicator()).toBeNull();
    expect(
      fixture.querySelector(".chat-working-indicator")?.closest(".chat-group")?.textContent,
    ).toContain("Checking.");
  },
);

it.each(["direct", "idle gap", "readback only", "during consult", "standalone"])(
  "scopes the Working row while a prior caption awaits history (%s)",
  async (scenario) => {
    const lateSpeech = scenario !== "direct";
    const duringConsult = scenario === "during consult" || scenario === "standalone";
    const savedQuestion = scenario === "readback only" || duringConsult;
    const question = {
      role: "user",
      content: "Fetch the news.",
      __openclaw: { id: "voice:call:1" },
    };
    await page.viewport(1440, 900);
    fixture = createComposerContainer();
    fixture.style.cssText = "display:block;height:900px;width:100%";
    document.body.append(fixture);
    const prior = { role: "assistant", content: "Prior answer.", __openclaw: { id: "prior" } };
    const props = createChatProps({
      transcript: createChatTranscript(() => `talk-pending-${scenario}`, {
        canFollowEnd: () => true,
      }),
      paneId: `talk-pending-${scenario}`,
      realtimeTalkActive: true,
      realtimeTalkConsultRunId: "consult-run",
      runId: "consult-run",
      runActive: true,
      stream: null,
      streamStartedAt: Date.now(),
      messages:
        scenario === "standalone" ? [question] : savedQuestion ? [question, prior] : [prior],
      readRealtimeTalkConversation: () => [
        {
          id: "rt-1",
          role: "user",
          text: "Fetch the news.",
          isStreaming: false,
          transcriptId: "voice:call:1",
        },
      ],
    });
    const groups = () =>
      fixture!.querySelectorAll(".chat-group.assistant:not(.agent-chat__voice-turn)").length;
    renderChatPropsInto(fixture, props);
    await expect.poll(groups).toBe(savedQuestion ? 1 : 2);
    if (lateSpeech) {
      if (!duringConsult) {
        props.runId = null;
        props.runActive = false;
      }
      const pending = props.readRealtimeTalkConversation!();
      props.readRealtimeTalkConversation = () => [
        ...pending,
        {
          id: "late",
          role: "assistant",
          text: "Checking.",
          isStreaming: false,
          transcriptId: "voice:call:2",
        },
      ];
      renderChatPropsInto(fixture, props);
      await expect.poll(() => fixture!.textContent).toContain("Checking.");
      await expect.poll(groups).toBe(1);
      props.runActive = true;
      if (scenario === "idle gap") {
        renderChatPropsInto(fixture, props);
        await expect.poll(() => fixture!.querySelector(".chat-working-indicator")).not.toBeNull();
        expect(groups()).toBe(1);
      }
    }
    const saveSpeech = async () => {
      props.messages = [
        question,
        lateSpeech
          ? { role: "assistant", content: "Checking.", __openclaw: { id: "voice:call:2" } }
          : prior,
      ];
      renderChatPropsInto(fixture!, props);
      await expect.poll(() => fixture!.querySelector(".agent-chat__voice-turn")).toBeNull();
    };
    if (duringConsult) {
      await saveSpeech();
      expect(groups()).toBe(scenario === "standalone" ? 2 : 1);
    }
    props.runId = "later-typed-run";
    renderChatPropsInto(fixture, props);
    await expect.poll(groups).toBe(1);
    if (!duringConsult) {
      await saveSpeech();
      expect(groups()).toBe(1);
    }
    props.readRealtimeTalkConversation = () => [
      { id: "rt-2", role: "user", text: "Next question.", isStreaming: true },
    ];
    props.runId = "next-consult";
    props.realtimeTalkConsultRunId = "next-consult";
    renderChatPropsInto(fixture, props);
    await expect.poll(groups).toBe(2);
  },
);

const modelChange = {
  role: "custom",
  customType: "session-model-change",
  details: { from: "primary/one", to: "secondary/two" },
  content: "Model changed",
  __openclaw: { id: "boundary" },
};

it.each(["none", "typed", "reply", "tool", "compaction", "model-change", "reset", "notice"])(
  "advances speech only across saved captions (intervening row: %s)",
  async (intervening) => {
    await page.viewport(1440, 900);
    fixture = createComposerContainer();
    fixture.style.cssText = "display:block;height:900px;width:100%";
    document.body.append(fixture);
    const typed = { role: "assistant", content: "Typed answer.", __openclaw: { id: "m-1" } };
    const props = createChatProps({
      transcript: createChatTranscript(() => `talk-handoff-${intervening}`, {
        canFollowEnd: () => true,
      }),
      paneId: `talk-handoff-${intervening}`,
      assistantName: "Assistant",
      realtimeTalkActive: true,
      messages: [typed],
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
          text: "Spoken answer.",
          isStreaming: true,
          transcriptId: "voice:call:2",
          afterMessageId: "m-1",
        },
      ],
    });
    renderChatPropsInto(fixture, props);
    const order = () =>
      [
        ...fixture!.querySelectorAll(
          ".chat-text:not(.chat-notice__body), .agent-chat__voice-turn-text, .chat-compaction-activity, .chat-notice, .chat-divider",
        ),
      ].map((element) =>
        element.matches(".chat-compaction-activity, .chat-notice, .chat-divider")
          ? "Notice"
          : element.textContent?.trim(),
      );
    await expect.poll(() => order().length).toBe(3);
    const expected = ["Typed answer.", "Spoken question.", "Spoken answer."];
    const followUp = ["typed", "reply", "tool"].includes(intervening);
    if (followUp) {
      const rows: unknown[] = [
        typed,
        { role: "user", content: "Typed follow-up.", __openclaw: { id: "typed-later" } },
      ];
      expected.push("Typed follow-up.");
      if (intervening === "tool") {
        rows.push(
          toolResult("news", "web_search", "Latest headlines.", Date.now(), {
            __openclaw: { id: "tool" },
          }),
        );
      }
      if (intervening !== "typed") {
        rows.push({ role: "assistant", content: "Typed reply.", __openclaw: { id: "reply" } });
        expected.push("Typed reply.");
      }
      props.messages = rows;
      renderChatPropsInto(fixture, props);
      await expect.poll(order).toEqual(expected);
    } else if (intervening !== "none") {
      const notice =
        intervening === "model-change"
          ? { ...modelChange, __openclaw: { id: "later" } }
          : {
              role: "system",
              content: "Updated settings",
              __openclaw: { kind: intervening, id: "later" },
            };
      props.messages = [typed, notice];
      expected.push("Notice");
      renderChatPropsInto(fixture, props);
      await expect.poll(order).toEqual(expected);
    }
    props.messages = [
      ...props.messages,
      { role: "user", content: "Spoken question.", __openclaw: { id: "voice:call:1" } },
    ];
    renderChatPropsInto(fixture, props);
    await expect
      .poll(() => fixture!.querySelectorAll(".agent-chat__voice-turn-text").length)
      .toBe(1);
    expect(order()).toEqual(expected);
    props.messages = [
      ...props.messages,
      { role: "assistant", content: "Spoken answer.", __openclaw: { id: "voice:call:2" } },
    ];
    renderChatPropsInto(fixture, props);
    await expect
      .poll(() => fixture!.querySelectorAll(".agent-chat__voice-turn-text").length)
      .toBe(0);
    expect(order()).toEqual(expected);
  },
);

it("keeps an interrupting voice caption below the reply it interrupted", async () => {
  await page.viewport(1440, 900);
  fixture = createComposerContainer();
  fixture.style.cssText = "display:block;height:900px;width:100%";
  document.body.append(fixture);
  const saved = [
    { role: "assistant", content: "Typed answer.", __openclaw: { id: "m-1" } },
    { role: "user", content: "Spoken question.", __openclaw: { id: "voice:call:1" } },
  ];
  const props = createChatProps({
    transcript: createChatTranscript(() => "talk-interrupt", { canFollowEnd: () => true }),
    paneId: "talk-interrupt",
    assistantName: "Assistant",
    realtimeTalkActive: true,
    messages: saved,
    readRealtimeTalkConversation: () => [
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
        isStreaming: true,
        afterMessageId: "voice:call:1",
      },
    ],
  });
  renderChatPropsInto(fixture, props);
  const order = () =>
    [...fixture!.querySelectorAll(".chat-text, .agent-chat__voice-turn-text")].map((element) =>
      element.textContent?.trim(),
    );
  await expect.poll(() => order().length).toBe(4);
  props.messages = [
    ...saved,
    { role: "assistant", content: "Interrupted answer.", __openclaw: { id: "voice:call:2" } },
  ];
  renderChatPropsInto(fixture, props);
  await expect.poll(() => fixture!.querySelectorAll(".chat-text").length).toBe(3);
  expect(order()).toEqual([
    "Typed answer.",
    "Spoken question.",
    "Interrupted answer.",
    "Wait, shorter please.",
  ]);
});

it.each([
  "typed",
  "heartbeat",
  "activity",
  "late search",
  "trailing heartbeat",
  "repeated fallback",
  "End Talk",
  "Talk restart",
  "second call saves first",
] as const)(
  "keeps a recorded tool at its dispatch position when a voice caption saves after %s",
  async (later) => {
    await page.viewport(390, 844);
    fixture = createComposerContainer();
    fixture.style.cssText = "display:block;height:844px;width:100%";
    document.body.append(fixture);
    const paneId = "talk-recorded-activity";
    const meta = (rawSeq: number, id: string) => ({
      id,
      seq: rawSeq + 1,
      transcriptPosition: { source: "snapshot", rawSeq },
    });
    const search = (id: string, seq: number, afterRawSeq: number) =>
      toolResult(id, "web_search", "Headlines", seq, {
        __openclaw: {
          ...meta(seq, id),
          transcriptPosition: {
            source: "snapshot",
            rawSeq: seq,
            activity: { afterRawSeq, scopeId: "news", startOrder: 0 },
          },
        },
      });
    const restart = later === "Talk restart" || later === "second call saves first";
    const ends = later === "End Talk" || restart;
    const repeated = later === "repeated fallback";
    const hasLinks = later === "typed" || later === "heartbeat" || later === "activity";
    const earlier = [
      ...(repeated ? [{ ...modelFallback, __openclaw: meta(0, "fallback") }] : []),
      nativeMessage("user", "Fetch the news.", 1, meta(1, "first")),
      nativeMessage("assistant", "Here are the headlines.", 2, meta(2, "second")),
      ...(later === "heartbeat"
        ? [nativeMessage("assistant", "HEARTBEAT_OK", 2, { id: "quiet" })]
        : []),
      search("news", 3, 1),
      ...(repeated ? [{ ...modelFallback, __openclaw: meta(4, "repeat") }] : []),
      ...(hasLinks ? [nativeMessage("user", "Show the links.", 4, meta(4, "links"))] : []),
      ...(later === "trailing heartbeat"
        ? [nativeMessage("assistant", "HEARTBEAT_OK", 4, { id: "quiet" })]
        : []),
    ];
    const { state } = createRefreshChatPane(createGatewayBrowserClientFixture());
    const start = vi.spyOn(RealtimeTalkSession.prototype, "start").mockResolvedValue(undefined);
    onTestFinished(() => {
      start.mockRestore();
      stopChatRealtimeTalk(state);
    });
    state.chatMessages = earlier;
    await state.toggleRealtimeTalk();
    const { onTranscript } = state.realtimeTalk.snapshot.realtimeTalkSession!["callbacks"];
    const caption = {
      role: "user",
      text: "Which story?",
      itemId: "question",
      transcriptId: "voice:call:1",
    } as const;
    onTranscript?.({
      ...caption,
      transcriptId: repeated ? undefined : caption.transcriptId,
      final: ends,
    });
    const props = createChatProps({
      transcript: createChatTranscript(() => paneId, { canFollowEnd: () => true }),
      paneId,
      realtimeTalkActive: true,
      showToolCalls: true,
      messages: earlier,
      sessionKey: state.sessionKey,
      readRealtimeTalkConversation: () =>
        state.realtimeTalk.snapshot.realtimeTalkConversationState.entries,
    });
    const order = () =>
      [
        ...fixture!.querySelectorAll(
          ".chat-text, .chat-activity-group, .agent-chat__voice-turn-text",
        ),
      ].map((el) => (el.matches(".chat-activity-group") ? "Search" : el.textContent?.trim()));
    renderChatPropsInto(fixture, props);
    const expected = [
      "Fetch the news.",
      "Search",
      "Here are the headlines.",
      ...(hasLinks ? ["Show the links."] : []),
      "Which story?",
    ];
    await expect.poll(order).toEqual(expected);
    props.messages = [
      ...earlier,
      later === "activity"
        ? search("more", 5, 4)
        : nativeMessage("user", "Summarize it.", 5, meta(5, "typed")),
    ];
    renderChatPropsInto(fixture, props);
    await expect.poll(() => order().length).toBe(expected.length + 1);
    const live = order();
    expect(live.slice(-2)).toEqual([
      "Which story?",
      later === "activity" ? "Search" : "Summarize it.",
    ]);
    state.chatMessages = props.messages;
    if (ends) {
      await state.toggleRealtimeTalk();
      props.realtimeTalkActive = state.realtimeTalk.snapshot.realtimeTalkActive;
      renderChatPropsInto(fixture, props);
      await expect.poll(order).toEqual([...expected.slice(0, -1), "Summarize it."]);
      if (restart) {
        await state.toggleRealtimeTalk();
        props.realtimeTalkActive = state.realtimeTalk.snapshot.realtimeTalkActive;
        renderChatPropsInto(fixture, props);
        expect(props.realtimeTalkActive).toBe(true);
        if (later === "second call saves first") {
          const second = { ...caption, transcriptId: "voice:next:1", text: "Read the links." };
          state.realtimeTalk.snapshot.realtimeTalkSession!["callbacks"].onTranscript?.({
            ...second,
            final: true,
          });
          props.messages = [
            ...props.messages,
            nativeMessage("user", second.text, 6, meta(6, second.transcriptId)),
          ];
          renderChatPropsInto(fixture, props);
          await expect
            .poll(order)
            .toEqual([...expected.slice(0, -1), "Summarize it.", second.text]);
          live.push(second.text);
        }
      }
    } else {
      onTranscript?.({ ...caption, final: true });
      renderChatPropsInto(fixture, props);
      await expect.poll(order).toEqual(live);
    }
    props.messages = [
      ...props.messages,
      nativeMessage("user", "Which story?", 7, meta(7, "voice:call:1")),
    ];
    renderChatPropsInto(fixture, props);
    await expect.poll(() => fixture!.querySelector(".agent-chat__voice-turn")).toBeNull();
    await expect.poll(() => order().length).toBe(live.length);
    expect(order()).toEqual(live);
  },
);

it("keeps an unsaved voice caption above unrelated agent output saved after it", async () => {
  await page.viewport(1440, 900);
  fixture = createComposerContainer();
  fixture.style.cssText = "display:block;height:900px;width:100%";
  document.body.append(fixture);
  const saved = [
    { role: "assistant", content: "Typed answer.", __openclaw: { id: "m-1" } },
    { role: "user", content: "Spoken question.", __openclaw: { id: "voice:call:1" } },
  ];
  const props = createChatProps({
    transcript: createChatTranscript(() => "talk-consult", { canFollowEnd: () => true }),
    paneId: "talk-consult",
    assistantName: "Assistant",
    realtimeTalkActive: true,
    messages: saved,
    readRealtimeTalkConversation: () => [
      {
        id: "rt-2",
        role: "assistant",
        text: "Sure, I will look.",
        isStreaming: false,
        transcriptId: "voice:call:2",
        afterMessageId: "voice:call:1",
      },
    ],
  });
  renderChatPropsInto(fixture, props);
  const order = () =>
    [...fixture!.querySelectorAll(".chat-text, .agent-chat__voice-turn-text")].map((element) =>
      element.textContent?.trim(),
    );
  await expect.poll(() => order().length).toBe(3);
  props.messages = [
    ...saved,
    {
      role: "assistant",
      content: "Unrelated typed reply.",
      __openclaw: { id: "c-1", runId: "typed-run-1" },
    },
  ];
  renderChatPropsInto(fixture, props);
  await expect.poll(() => fixture!.querySelectorAll(".chat-text").length).toBe(3);
  expect(order()).toEqual([
    "Typed answer.",
    "Spoken question.",
    "Sure, I will look.",
    "Unrelated typed reply.",
  ]);
});

const modelFallback = {
  role: "assistant",
  content: "Trying a fallback model.",
  openclawDeliveryMirror: {
    kind: "model-fallback",
    runId: "run-1",
    fromModel: "primary/one",
    toModel: "secondary/two",
  },
  __openclaw: { id: "boundary" },
};

it.each([
  { kind: "reset" },
  { kind: "notice" },
  {
    kind: "late",
    history: [
      { role: "user", content: "News?", timestamp: 1000, __openclaw: { id: "prompt" } },
      {
        role: "assistant",
        provider: "secondary",
        model: "two",
        content: "News summary.",
        stopReason: "stop",
        timestamp: 2000,
        __openclaw: {
          id: "summary",
          contextHandoff: { previousModel: "primary/one", omitted: 12 },
        },
      },
      { ...modelFallback, timestamp: 3000 },
    ],
  },
  { kind: "repeated", history: [{ ...modelFallback, __openclaw: { id: "first" } }, modelFallback] },
  { kind: "next-event", history: [modelFallback] },
  {
    kind: "repeated-next",
    history: [{ ...modelFallback, __openclaw: { id: "first" } }, modelFallback],
  },
  { kind: "fallback", history: [modelFallback] },
  {
    kind: "grouped",
    history: [
      {
        ...modelFallback,
        __openclaw: { id: "earlier" },
        openclawDeliveryMirror: {
          ...modelFallback.openclawDeliveryMirror,
          toModel: "another/model",
        },
      },
      modelFallback,
    ],
  },
  { kind: "model-change", history: [modelChange] },
  { kind: "compaction" },
  { kind: "compaction", idle: true },
  {
    kind: "same-run",
    runId: "run-1",
    history: [
      {
        role: "assistant",
        content: "Earlier update.",
        __openclaw: { id: "boundary", runId: "run-1" },
      },
    ],
  },
  { kind: "compaction", runId: "run-1", itemId: "compact-1" },
])(
  "keeps a question after a saved boundary and before the next message through save ($kind)",
  async (operation) => {
    fixture = createComposerContainer();
    fixture.style.cssText = "display:block;height:900px;width:100%";
    document.body.append(fixture);
    const props = createChatProps({
      paneId: "compacted-talk",
      transcript: createChatTranscript(() => "compacted-talk", { canFollowEnd: () => true }),
      realtimeTalkActive: true,
      messages:
        "history" in operation
          ? operation.history
          : [
              {
                role: "system",
                content: "Updated settings",
                __openclaw: { id: "boundary", ...operation },
              },
            ],
      readRealtimeTalkConversation: () => [
        {
          id: "rt-1",
          role: "user",
          text: "Which story?",
          isStreaming: false,
          afterMessageId: "boundary",
          transcriptId: "voice:call:1",
        },
      ],
    });
    const order = () =>
      [
        ...fixture!.querySelectorAll(
          ".chat-compaction-activity, .chat-notice, .chat-divider, .chat-system-events, .chat-text:not(.chat-notice__body), .agent-chat__voice-turn-text",
        ),
      ].map((el) =>
        el.matches(".chat-compaction-activity, .chat-notice, .chat-divider, .chat-system-events")
          ? "Boundary"
          : el.textContent?.trim(),
      );
    const initial =
      operation.kind === "late"
        ? ["Boundary", "News?", "News summary."]
        : operation.kind === "same-run"
          ? ["Earlier update."]
          : ["Boundary"];
    renderChatPropsInto(fixture, props);
    await expect.poll(order).toEqual([...initial, "Which story?"]);
    const nextEvent = operation.kind === "next-event" || operation.kind === "repeated-next";
    const later = nextEvent
      ? {
          ...modelFallback,
          __openclaw: { id: "later" },
          openclawDeliveryMirror: {
            ...modelFallback.openclawDeliveryMirror,
            toModel: "third/three",
          },
        }
      : "runId" in operation
        ? {
            role: "assistant",
            content: "Later answer.",
            stopReason: "stop",
            __openclaw: { id: "later", runId: operation.runId },
          }
        : { role: "user", content: "Typed follow-up.", __openclaw: { id: "later" } };
    props.messages = [...props.messages, later];
    renderChatPropsInto(fixture, props);
    await expect.poll(() => order().length).toBe(initial.length + 2);
    const live = order();
    props.messages = [
      ...props.messages,
      { role: "user", content: "Which story?", __openclaw: { id: "voice:call:1" } },
    ];
    renderChatPropsInto(fixture, props);
    await expect
      .poll(() => fixture!.querySelectorAll(".agent-chat__voice-turn-text").length)
      .toBe(0);
    expect(order()).toEqual(live);
    expect(live).toEqual([...initial, "Which story?", nextEvent ? "Boundary" : later.content]);
  },
);

it.each(["silent", "heartbeat", "first"])(
  "keeps the question above later messages when the last history entry is hidden (%s)",
  async (kind) => {
    fixture = createComposerContainer();
    fixture.style.cssText = "display:block;height:820px;width:100%";
    document.body.append(fixture);
    const earlier = kind === "first" ? [] : ["Earlier news."];
    const props = createChatProps({
      paneId: "quiet-talk",
      transcript: createChatTranscript(() => "quiet-talk", { canFollowEnd: () => true }),
      realtimeTalkActive: true,
      messages: [
        ...earlier.map((content) => ({ role: "assistant", content, __openclaw: { id: "news" } })),
        {
          role: "assistant",
          content: kind === "heartbeat" ? "HEARTBEAT_OK" : "Hidden activity",
          __openclaw: { id: "quiet", silentTurnActivity: kind !== "heartbeat" },
        },
      ],
      readRealtimeTalkConversation: () => [
        {
          id: "rt-1",
          role: "user",
          text: "Focus on Europe.",
          isStreaming: false,
          transcriptId: "voice:call:1",
          afterMessageId: "quiet",
        },
      ],
    });
    const order = () =>
      [...fixture!.querySelectorAll(".chat-text, .agent-chat__voice-turn-text")].map((el) =>
        el.textContent?.trim(),
      );
    renderChatPropsInto(fixture, props);
    await expect.poll(order).toEqual([...earlier, "Focus on Europe."]);
    props.messages = [
      ...props.messages,
      { role: "user", content: "Add links.", __openclaw: { id: "links" } },
    ];
    renderChatPropsInto(fixture, props);
    await expect.poll(() => order().length).toBe(earlier.length + 2);
    const live = order();
    props.messages = [
      ...props.messages,
      { role: "user", content: "Focus on Europe.", __openclaw: { id: "voice:call:1" } },
    ];
    renderChatPropsInto(fixture, props);
    await expect
      .poll(() => fixture!.querySelectorAll(".chat-text").length)
      .toBe(earlier.length + 2);
    expect(order()).toEqual(live);
    expect(live).toEqual([...earlier, "Focus on Europe.", "Add links."]);
  },
);

it("keeps a voice question between reports from one forwarded session through save", async () => {
  fixture = createComposerContainer();
  fixture.style.cssText = "display:block;height:900px;width:100%";
  document.body.append(fixture);
  const report = (id: string, content: string) => ({
    role: "assistant",
    content,
    timestamp: 1,
    senderLabel: "Forwarded from main",
    senderSession: { sessionKey: "agent:main:main", agentId: "main" },
    __openclaw: { id },
  });
  const props = createChatProps({
    paneId: "forwarded-talk",
    transcript: createChatTranscript(() => "forwarded-talk", { canFollowEnd: () => true }),
    realtimeTalkActive: true,
    messages: [report("first", "First report")],
    readRealtimeTalkConversation: () => [
      {
        id: "rt-1",
        role: "user",
        text: "Which story?",
        isStreaming: false,
        afterMessageId: "first",
        transcriptId: "voice:call:1",
      },
    ],
  });
  const order = () =>
    [...fixture!.querySelectorAll(".chat-text, .agent-chat__voice-turn-text")].map((el) =>
      el.textContent?.trim(),
    );
  renderChatPropsInto(fixture, props);
  await expect.poll(order).toEqual(["First report", "Which story?"]);
  props.messages = [...props.messages, report("second", "Second report")];
  renderChatPropsInto(fixture, props);
  await expect.poll(() => order().length).toBe(3);
  const live = order();
  props.messages = [
    ...props.messages,
    { role: "user", content: "Which story?", __openclaw: { id: "voice:call:1" } },
  ];
  renderChatPropsInto(fixture, props);
  await expect.poll(() => fixture!.querySelectorAll(".chat-text").length).toBe(3);
  expect(order()).toEqual(live);
  expect(live).toEqual(["First report", "Which story?", "Second report"]);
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

it.each(["direct", "gateway", "other", "ambiguous"])(
  "keeps the readback visible while an answer streams (%s)",
  async (source) => {
    await page.viewport(390, 844);
    fixture = createComposerContainer();
    fixture.style.cssText = "display:block;height:844px;width:100%";
    document.body.append(fixture);
    const paneId = "voice-stream-" + source;
    const delivery = updateRealtimeTalkConversation(createRealtimeTalkConversationState(), {
      role: "assistant",
      text: "Here is what I found.",
      final: false,
      afterMessageId: null,
      consultDelivery: { runId: "consult", messageId: "answer" },
    });
    const props = createChatProps({
      paneId,
      sessionKey: paneId,
      transcript: createChatTranscript(() => paneId, { canFollowEnd: () => true }),
      realtimeTalkActive: true,
      runActive: true,
      runId: source === "direct" ? "consult" : source === "other" ? "another" : null,
      selectedSession: {
        key: paneId,
        kind: "direct",
        updatedAt: 1,
        hasActiveRun: true,
        activeRunIds: source === "ambiguous" ? ["consult", "another"] : ["consult"],
      },
      messages: [],
      streamSegments:
        source === "ambiguous" ? [{ text: "Earlier activity", ts: 3, runId: "consult" }] : [],
      stream: "Read the linked report.",
      readRealtimeTalkConversation: () => delivery.entries,
    });
    const caption = () => fixture!.querySelector(".agent-chat__voice-turn-text")?.textContent;
    renderChatPropsInto(fixture, props);
    await expect.poll(() => fixture!.textContent).toContain("Read the linked report.");
    await expect.poll(caption).toBe("Here is what I found.");
    if (source === "direct" || source === "gateway") {
      expect(fixture.textContent!.indexOf("Read the linked report.")).toBeLessThan(
        fixture.textContent!.indexOf("Here is what I found."),
      );
    }
    props.stream = null;
    renderChatPropsInto(fixture, props);
    await expect.poll(caption).toBe("Here is what I found.");
  },
);

it("keeps a saved acknowledgement ahead of progress that arrived while it was speaking", async () => {
  await page.viewport(390, 844);
  fixture = createComposerContainer();
  fixture.style.cssText = "display:block;height:844px;width:100%";
  document.body.append(fixture);
  const runId = "talk-realtime-consult-42";
  const progress = "Searching for sources.";
  const props = createChatProps({
    paneId: "talk-ack-save",
    transcript: createChatTranscript(() => "talk-ack-save", { canFollowEnd: () => true }),
    realtimeTalkActive: true,
    messages: [
      { role: "user", content: "Fetch me all news items", __openclaw: { id: "q" } },
      {
        role: "assistant",
        content: progress,
        openclawStreamFallback: { source: "segment", itemId: "step", replacementText: progress },
        __openclaw: { id: "step", runId },
      },
    ],
    readRealtimeTalkConversation: () => [
      {
        role: "assistant",
        id: "a",
        text: "I'll check.",
        isStreaming: false,
        afterMessageId: "q",
        transcriptId: "voice:call:2",
      },
    ],
  });
  const order = () =>
    [...fixture!.querySelectorAll(".agent-chat__voice-turn-text, .chat-text")].map((el) =>
      el.textContent?.trim(),
    );
  renderChatPropsInto(fixture, props);
  await expect.poll(order).toEqual(["Fetch me all news items", "I'll check.", progress]);
  props.messages = [
    ...props.messages,
    { role: "assistant", content: "I'll check.", __openclaw: { id: "voice:call:2" } },
    {
      role: "assistant",
      content: "Four reports.",
      __openclaw: { id: "reply", runId, runTerminal: true },
    },
  ];
  renderChatPropsInto(fixture, props);
  await expect
    .poll(order)
    .toEqual(["Fetch me all news items", "I'll check.", progress, "Four reports."]);
  props.realtimeTalkActive = false;
  props.readRealtimeTalkConversation = () => [];
  props.messages = [...props.messages, { role: "user", content: "Next question." }];
  renderChatPropsInto(fixture, props);
  await expect
    .poll(order)
    .toEqual([
      "Fetch me all news items",
      "I'll check.",
      progress,
      "Four reports.",
      "Next question.",
    ]);
});

it.each(["stop", undefined])(
  "keeps the spoken acknowledgement visible and folds only Talk progress (%s)",
  async (stopReason) => {
    await page.viewport(390, 844);
    fixture = createComposerContainer();
    fixture.style.cssText = "display:block;height:844px;width:100%";
    document.body.append(fixture);
    const runId = "talk-realtime-consult-42";
    const segment = (id: string, owner: string, text: string) => ({
      role: "assistant",
      content: [{ type: "text", text }],
      stopReason: "stop",
      openclawStreamFallback: { source: "segment", itemId: id, replacementText: text },
      __openclaw: { id, runId: owner },
    });
    const props = createChatProps({
      paneId: "talk-progress",
      transcript: createChatTranscript(() => "talk-progress", { canFollowEnd: () => true }),
      messages: [
        {
          role: "assistant",
          content: "I’ll check your calendar.",
          __openclaw: { id: "voice:call:2" },
        },
        {
          ...segment("progress", runId, "I’ll check your calendar and the conference program."),
          stopReason,
        },
        {
          role: "assistant",
          content: "One confirmed event.",
          __openclaw: { id: "answer", runId, runTerminal: true },
        },
        segment("typed", "typed-run", "Checking a different calendar."),
        { ...segment("error", runId, "The calendar is unavailable."), stopReason: "error" },
      ],
    });
    renderChatPropsInto(fixture, props);
    const summaries = () =>
      fixture!.querySelectorAll<HTMLElement>('summary[aria-label="Progress"]');
    await expect.poll(() => summaries().length).toBe(1);
    expect(fixture.textContent).toContain("One confirmed event.");
    await expect.poll(() => fixture!.textContent).toContain("I’ll check your calendar.");
    expect(fixture.textContent).toContain("Checking a different calendar.");
    const summary = summaries()[0]!;
    const details = summary.closest("details");
    expect(details?.textContent).toContain("the conference program");
    expect(details?.open).toBe(false);
    summary.click();
    expect(details?.open).toBe(true);
  },
);
it.each([390, 1280])(
  "keeps interrupted captions together across a working row at %i px",
  async (width) => {
    await page.viewport(width, 900);
    fixture = createComposerContainer();
    fixture.style.cssText = "display:block;height:900px;width:100%";
    document.body.append(fixture);
    const runId = "talk-realtime-consult-42";
    const question = "Wait, one more thing.";
    const response = "Go ahead.";
    const props = createChatProps({
      transcript: createChatTranscript(() => "talk-interrupt", { canFollowEnd: () => true }),
      paneId: "talk-interrupt",
      sessionKey: "talk-interrupt",
      realtimeTalkActive: true,
      runId,
      realtimeTalkConsultRunId: runId,
      runActive: true,
      stream: null,
      streamStartedAt: Date.now(),
      messages: [
        { role: "user", content: "Fetch news", __openclaw: { id: "prev", runId } },
        {
          role: "assistant",
          content: "Searching",
          openclawStreamFallback: {
            source: "segment",
            itemId: "step",
            replacementText: "Searching",
          },
          __openclaw: { id: "step", runId },
        },
      ],
      readRealtimeTalkConversation: () => [
        {
          id: "u",
          role: "user",
          text: question,
          isStreaming: false,
          transcriptId: "voice:call:3",
          afterMessageId: "step",
        },
        { id: "a", role: "assistant", text: response, isStreaming: true, afterMessageId: "step" },
      ],
    });
    const order = () =>
      [...fixture!.querySelectorAll(".chat-text,.agent-chat__voice-turn-text")]
        .map((el) => el.textContent?.trim())
        .filter((text) => text === question || text === response);
    renderChatPropsInto(fixture, props);
    await expect.poll(order).toEqual([question, response]);
    await expect.poll(() => fixture!.querySelector(".chat-working-indicator")).not.toBeNull();
    await document.fonts.ready;
    await expect.poll(() => props.transcript?.isPositionSettled).toBe(true);
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
    const top = () =>
      Math.round(fixture!.querySelector(".chat-spoken-response")!.getBoundingClientRect().top);
    const before = top();
    props.messages = [
      ...props.messages,
      {
        role: "user",
        content: question,
        __openclaw: { id: "voice:call:3" },
        provenance: { kind: "realtime_voice", sourceChannel: "talk" },
      },
    ];
    renderChatPropsInto(fixture, props);
    expect(order()).toEqual([question, response]);
    expect(Math.abs(top() - before)).toBeLessThanOrEqual(1);
  },
);
it.each([390, 1280])(
  "preserves an interrupted aside between two saved voice inputs at %i px",
  async (width) => {
    await page.viewport(width, 900);
    fixture = createComposerContainer();
    fixture.style.cssText = "display:block;height:900px;width:100%";
    document.body.append(fixture);
    const first = "Wait, one more thing.";
    const second = "Include an article link.";
    const props = createChatProps({
      transcript: createChatTranscript(() => "aside", { canFollowEnd: () => true }),
      paneId: "aside",
      sessionKey: "aside",
      realtimeTalkActive: true,
      messages: [first, second].map((content, i) => ({
        role: "user",
        content,
        __openclaw: { id: "voice:call:" + (i + 1) },
        provenance: { kind: "realtime_voice", sourceChannel: "talk" },
      })),
      readRealtimeTalkConversation: () => [
        {
          id: "a",
          role: "assistant",
          text: "Sure.",
          isStreaming: false,
          afterMessageId: "voice:call:1",
        },
      ],
    });
    renderChatPropsInto(fixture, props);
    await expect.poll(() => fixture!.querySelector(".chat-spoken-response")).not.toBeNull();
    await expect
      .poll(() => fixture!.querySelectorAll(".chat-group.user").length)
      .toBeGreaterThan(0);
    expect(
      [...fixture.querySelectorAll(".chat-text,.agent-chat__voice-turn-text")].map((el) =>
        el.textContent?.trim(),
      ),
    ).toEqual([first, "Sure.", second]);
  },
);

it.each([false, true])(
  "keeps first-seen caption order through late provider IDs (answer still streaming: %s)",
  async (streaming) => {
    await page.viewport(440, 956);
    fixture = createComposerContainer();
    fixture.style.cssText = "display:block;height:956px;width:100%";
    document.body.append(fixture);
    const paneId = "talk-late-provider";
    const voice = {
      api: "realtime",
      model: "realtime-voice",
      provenance: { kind: "realtime_voice", sourceChannel: "talk" },
    };
    let state = createRealtimeTalkConversationState();
    const answer = {
      role: "assistant" as const,
      text: "Here are the headlines.",
      itemId: "a",
      afterMessageId: null,
      textMode: "snapshot" as const,
    };
    state = updateRealtimeTalkConversation(state, { ...answer, final: !streaming });
    state = updateRealtimeTalkConversation(state, {
      role: "user",
      itemId: "q",
      text: "Fetch me all news items.",
      afterMessageId: null,
      final: true,
    });
    const props = createChatProps({
      paneId,
      sessionKey: paneId,
      transcript: createChatTranscript(() => paneId, { canFollowEnd: () => true }),
      messages: [],
      realtimeTalkActive: true,
      readRealtimeTalkConversation: () => state.entries,
    });
    const redraw = () => {
      const entries = state.entries;
      props.readRealtimeTalkConversation = () => entries;
      renderChatPropsInto(fixture!, props);
    };
    const order = () =>
      [...fixture!.querySelectorAll(".chat-text, .agent-chat__voice-turn-text")].map((node) =>
        node.textContent?.trim(),
      );
    const expected = [answer.text, "Fetch me all news items."];
    redraw();
    await expect.poll(order).toEqual(expected);
    state = orderRealtimeTalkConversation(state, [
      { itemId: "q", order: 1, transcriptId: "voice:call:1" },
      { itemId: "a", order: 2, ...(streaming ? {} : { transcriptId: "voice:call:2" }) },
    ]);
    props.messages = [nativeMessage("user", expected[1]!, 1, { id: "voice:call:1" }, voice)];
    redraw();
    await expect.poll(() => fixture!.querySelectorAll(".chat-text").length).toBe(1);
    expect(order()).toEqual(expected);
    if (streaming) {
      state = updateRealtimeTalkConversation(state, {
        ...answer,
        order: 2,
        final: true,
        transcriptId: "voice:call:2",
      });
    }
    props.messages = [
      ...props.messages,
      nativeMessage("assistant", answer.text, 2, { id: "voice:call:2" }, voice),
    ];
    redraw();
    await expect.poll(() => fixture!.querySelectorAll(".chat-text").length).toBe(2);
    expect(order()).toEqual(expected);
    expect(fixture!.querySelectorAll(".chat-spoken-response")).toHaveLength(1);
    props.realtimeTalkActive = false;
    props.readRealtimeTalkConversation = () => [];
    props.messages = [...props.messages];
    renderChatPropsInto(fixture, props);
    expect(order()).toEqual(expected);
  },
);

it("keeps a spoken turn ahead of a reply to an earlier typed prompt", async () => {
  await page.viewport(440, 956);
  fixture = createComposerContainer();
  fixture.style.cssText = "display:block;height:956px;width:100%";
  document.body.append(fixture);
  const paneId = "talk-inflight-typed";
  const text = "Fetch me all news items.";
  const props = createChatProps({
    paneId,
    sessionKey: paneId,
    transcript: createChatTranscript(() => paneId, { canFollowEnd: () => true }),
    realtimeTalkActive: true,
    messages: [nativeMessage("user", "Include article links.", 1, { id: "prompt" })],
    readRealtimeTalkConversation: () => [
      {
        id: "spoken",
        role: "user",
        text,
        isStreaming: false,
        transcriptId: "voice:call:1",
        afterMessageId: "prompt",
      },
    ],
  });
  const order = () =>
    [...fixture!.querySelectorAll(".chat-text, .agent-chat__voice-turn-text")].map((node) =>
      node.textContent?.trim(),
    );
  renderChatPropsInto(fixture, props);
  await expect.poll(order).toEqual(["Include article links.", text]);
  props.messages = [
    ...props.messages,
    nativeMessage("assistant", "Here are the article links.", 2, { id: "reply", runId: "typed" }),
  ];
  renderChatPropsInto(fixture, props);
  const expected = ["Include article links.", text, "Here are the article links."];
  await expect.poll(order).toEqual(expected);
  props.messages = [...props.messages, nativeMessage("user", text, 3, { id: "voice:call:1" })];
  renderChatPropsInto(fixture, props);
  await expect.poll(() => fixture!.querySelectorAll(".chat-text").length).toBe(3);
  expect(order()).toEqual(expected);

  // The raw tail is the saved question, but the displayed tail is the reply.
  const previous = props.readRealtimeTalkConversation!();
  const next = "Read the headlines.";
  props.readRealtimeTalkConversation = () => [
    ...previous,
    {
      id: "next",
      role: "user",
      text: next,
      isStreaming: true,
      afterMessageId: "voice:call:1",
    },
  ];
  renderChatPropsInto(fixture, props);
  await expect.poll(() => order().length).toBe(4);
  expect(order()).toEqual([...expected, next]);
  props.readRealtimeTalkConversation = () => [
    ...previous,
    {
      id: "next",
      role: "user",
      text: next,
      isStreaming: false,
      afterMessageId: "voice:call:1",
      transcriptId: "voice:call:2",
    },
  ];
  props.messages = [...props.messages, nativeMessage("user", next, 4, { id: "voice:call:2" })];
  renderChatPropsInto(fixture, props);
  await expect.poll(() => fixture!.querySelectorAll(".chat-text").length).toBe(4);
  expect(order()).toEqual([...expected, next]);
});

const historyCuts = [
  ["Rewind to here", "tool only", "Chat"],
  ["Fork from here", "tool only", "Chat"],
  ["Rewind to here", "mixed reply", "Chat"],
  ["Fork from here", "mixed reply", "Chat"],
  ["Rewind to here", "mixed reply", "Find"],
  ["Fork from here", "mixed reply", "Find"],
  ["Rewind to here", "links", "Chat"],
  ["Fork from here", "links", "Chat"],
  ["Rewind to here", "earlier", "Chat"],
  ["Fork from here", "earlier", "Chat"],
  ["Rewind to here", "links", "Find"],
  ["Fork from here", "links", "Find"],
];
it.each(historyCuts)(
  "checks the saved history cut for %s at %s in %s after a late save",
  async (action, scenario, view) => {
    await page.viewport(390, 820);
    fixture = createComposerContainer();
    fixture.style.cssText = "display:block;height:820px;width:100%";
    document.body.append(fixture);
    const paneId = `talk-cut-${action}-${scenario}-${view}`;
    const requests: string[] = [];
    const mixed = scenario === "mixed reply";
    const toolOnly = scenario === "tool only";
    const voiceCut = mixed || toolOnly;
    const entryId = voiceCut ? "voice:call:1" : scenario;
    const progress = "Checking the latest headlines.";
    const question = "Focus on Europe.";
    const props = createChatProps({
      paneId,
      transcript: createChatTranscript(() => paneId, { canFollowEnd: () => true }),
      chatBubbleMode: true,
      onRewindMessage: (id) => {
        requests.push("rewind:" + id);
        return true;
      },
      onForkMessage: (id) => {
        requests.push("fork:" + id);
      },
      messages: [
        { role: "assistant", content: "HEARTBEAT_OK", __openclaw: { id: "heartbeat" } },
        { role: "user", content: "Earlier question.", __openclaw: { id: "earlier" } },
        { role: "assistant", content: "Earlier news.", __openclaw: { id: "news" } },
        {
          role: "assistant",
          content: "Hidden activity",
          __openclaw: { id: "quiet", silentTurnActivity: true },
        },
        voiceCut
          ? {
              role: "assistant",
              stopReason: "toolUse",
              content: [
                ...(mixed ? [{ type: "text", text: progress }] : []),
                { type: "toolCall", id: "news-search", name: "web_search", arguments: {} },
              ],
              __openclaw: { id: "checking" },
            }
          : { role: "user", content: "Add links.", __openclaw: { id: "links" } },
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
    renderChatPropsInto(fixture, props);
    const texts = () => [...fixture!.querySelectorAll(".chat-text")];
    await expect
      .poll(() => texts().map((e) => e.textContent?.trim()))
      .toEqual([
        "Earlier question.",
        "Earlier news.",
        question,
        ...(toolOnly ? [] : [mixed ? progress : "Add links."]),
      ]);
    const query = voiceCut ? question : scenario === "earlier" ? "Earlier question." : "Add links.";
    if (view === "Find") {
      const search = getTranscriptState(paneId).search;
      search.toggle();
      search.setQuery(compileTranscriptSearch(query));
      renderChatPropsInto(fixture, props);
      await expect.poll(() => texts().map((e) => e.textContent?.trim())).toEqual([query]);
    }
    const target = texts()
      .find((e) => e.textContent?.trim() === query)!
      .closest<HTMLElement>(".chat-bubble")!;
    target.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        composed: true,
        cancelable: true,
        clientX: 150,
        clientY: 300,
      }),
    );
    const menuAction = () =>
      [...document.querySelectorAll<HTMLButtonElement>(".chat-reply-context-menu button")].find(
        (e) => e.textContent?.trim() === action,
      );
    await expect.poll(menuAction).toBeTruthy();
    menuAction()!.click();
    if (entryId === "earlier" || toolOnly) {
      // Neither a filtered heartbeat nor a standalone tool is a visible conversation turn.
      if (action.startsWith("Fork")) {
        expect(requests).toEqual(["fork:" + entryId]);
      } else {
        expect(document.querySelector(".chat-confirm-popover input")).not.toBeNull();
        document.querySelector<HTMLButtonElement>(".chat-confirm-popover__yes")!.click();
        expect(requests).toEqual(["rewind:" + entryId]);
      }
      return;
    }
    expect(requests).toEqual([]);
    const dialog = document.querySelector<HTMLElement>(".chat-confirm-popover")!;
    expect(dialog.textContent).not.toContain("Hidden activity");
    expect(dialog.textContent).toContain(mixed ? progress : "Earlier news.");
    expect(dialog.querySelector<HTMLElement>('[role="region"]')?.tabIndex).toBe(0);
    expect(dialog.textContent).toContain(question);
    if (!mixed) {
      expect(dialog.textContent).toContain("Add links.");
    }
    expect(dialog.querySelector("input")).toBeNull();
    dialog.querySelector<HTMLButtonElement>(".chat-confirm-popover__cancel")!.click();
    expect(requests).toEqual([]);
    menuAction()!.click();
    document.querySelector<HTMLButtonElement>(".chat-confirm-popover__yes")!.click();
    expect(requests).toEqual([(action.startsWith("Fork") ? "fork:" : "rewind:") + entryId]);
  },
);

it("keeps the mobile voice reply in place while the first user caption is saved", async () => {
  await page.viewport(440, 956);
  fixture = createComposerContainer();
  fixture.style.cssText = "display:block;height:956px;width:100%";
  document.body.append(fixture);
  const question = "Fetch me all news items";
  const props = createChatProps({
    transcript: createChatTranscript(() => "mobile-voice", { canFollowEnd: () => true }),
    paneId: "mobile-voice",
    chatBubbleMode: true,
    realtimeTalkActive: true,
    realtimeTalkConsultRunId: "consult",
    runId: null,
    runActive: true,
    stream: null,
    streamStartedAt: Date.now(),
    messages: [],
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
  renderChatPropsInto(fixture, props);
  const positions = () =>
    Array.from(fixture!.querySelectorAll(".chat-group"), (group) =>
      Math.round(group.getBoundingClientRect().top),
    );
  await expect.poll(() => fixture!.querySelectorAll(".agent-chat__voice-turn").length).toBe(2);
  await expect.poll(() => fixture!.querySelector(".chat-group--working")).not.toBeNull();
  const captions = Array.from(fixture.querySelectorAll(".agent-chat__voice-turn"));
  props.loading = true;
  renderChatPropsInto(fixture, props);
  expect(
    captions.every((caption) => caption.isConnected && caption.getBoundingClientRect().height > 0),
  ).toBe(true);
  props.loading = false;
  props.runId = "consult";
  renderChatPropsInto(fixture, props);
  await expect.poll(() => fixture!.querySelector(".chat-group--working")).not.toBeNull();
  const before = positions();
  props.messages = [
    { role: "user", content: question, __openclaw: { id: "voice:call:1", seq: 1 } },
  ];
  renderChatPropsInto(fixture, props);
  // A later ResizeObserver pass can hide a one-frame jump during the handoff.
  expect(fixture.querySelectorAll(".agent-chat__voice-turn")).toHaveLength(1);
  expect(fixture.querySelectorAll(".chat-group.user")).toHaveLength(1);
  expect(positions()).toEqual(before);
});
