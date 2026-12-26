import { afterEach, expect, it, onTestFinished, vi } from "vitest";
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
import { getTranscriptState } from "./components/chat-thread-interactions.ts";
import { createChatTranscript } from "./components/chat-transcript-controller.ts";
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
    getComputedStyle(fixture!.querySelector(".chat-group.assistant .chat-bubble")!)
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
      __openclaw: { id: "voice:call:2" },
    },
  ];
  renderChatPropsInto(fixture, props);
  transcript.scrollToEnd();
  await expect.poll(() => fixture!.querySelectorAll(".chat-text").length).toBe(2);
  expect(fixture.querySelectorAll(".agent-chat__voice-turn")).toHaveLength(1);
  // The rounded theme can override the user corner. Both speakers must match their saved row.
  const savedCorners = firstCorners();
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
