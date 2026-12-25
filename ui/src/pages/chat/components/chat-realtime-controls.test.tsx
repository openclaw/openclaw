/* @vitest-environment jsdom */
import { createRoot, createSignal } from "solid-js";
import { expect, it } from "vitest";
import { mountSolid } from "../../../test-helpers/solid-render.tsx";
import { flush } from "../../../test-helpers/solid-settle.ts";
import {
  createRealtimeTalkConversationState,
  type RealtimeTalkConversationEntry,
} from "../talk/conversation-state.ts";
import { placeTalkCaptions, projectRealtimeTalkConversation } from "./chat-realtime-controls.ts";
import { RealtimeTalkConversation } from "./chat-realtime-controls.tsx";
import { getTranscriptState } from "./chat-thread-interactions.ts";

it("keeps voice rows keyed through streaming updates and reordered speaker turns", () => {
  const user: RealtimeTalkConversationEntry = {
    id: "user-a",
    role: "user",
    text: "Please check",
    isStreaming: true,
  };
  const assistant: RealtimeTalkConversationEntry = {
    id: "assistant-a",
    role: "assistant",
    text: "Checking",
    findConsultReply: () => undefined,
    isStreaming: true,
  };
  const props = {
    assistantName: "Scout",
    avatar: { show: true, assistant: { name: "Scout", agentId: "main", avatar: null } },
    userName: "  Mira  ",
    entries: [user, assistant],
  };
  const view = mountSolid(RealtimeTalkConversation, props);
  const rows = Array.from(view.container.querySelectorAll(".agent-chat__voice-turn"));
  expect(
    rows.map((row) => row.querySelector(".agent-chat__voice-turn-speaker")?.textContent),
  ).toEqual(["Mira", "Scout"]);

  const avatar = rows[1]?.querySelector('[role="img"][aria-label="Scout"]');
  expect(avatar?.getAttribute("aria-hidden")).toBe("true");
  expect(
    rows[1]?.querySelector(".agent-chat__voice-turn-speaker")?.closest('[aria-hidden="true"]'),
  ).toBeNull();

  view.update({
    ...props,
    entries: [
      assistant,
      { ...user, text: "Please check <strong>the report</strong>", isStreaming: false },
    ],
  });

  const updated = Array.from(view.container.querySelectorAll(".agent-chat__voice-turn"));
  expect(updated[0]).toBe(rows[1]);
  expect(updated[1]).toBe(rows[0]);
  expect(updated[1]?.querySelector(".agent-chat__voice-turn-text")?.textContent).toBe(
    "Please check <strong>the report</strong>",
  );
  expect(updated[1]?.querySelector(".agent-chat__voice-turn-stream")).toBeNull();
  expect(updated[0]?.querySelector(".agent-chat__voice-turn-stream")).not.toBeNull();
  expect(view.container.querySelector("strong")).toBeNull();
});

it("trims caption text like the saved message it becomes", () => {
  const view = mountSolid(RealtimeTalkConversation, {
    assistantName: "Scout",
    entries: [{ id: "a", role: "assistant", text: " No problem.\n\n", isStreaming: false }],
  });
  expect(view.container.querySelector(".agent-chat__voice-turn-text")?.textContent).toBe(
    "No problem.",
  );
});

it("keeps a retained answer subscribed after its transcript projection is replaced", () => {
  const [entries, publish] = createSignal<RealtimeTalkConversationEntry[]>([]);
  const props = {
    assistantName: "Scout",
    messages: [{ role: "assistant", content: "The linked article.", __openclaw: { id: "answer" } }],
    readRealtimeTalkConversation: entries,
  };
  const { read, dispose } = createRoot((disposeProjection) => {
    const projection = projectRealtimeTalkConversation(props);
    return { read: projection.liveSpeech, dispose: disposeProjection };
  });
  expect(read("answer")).toBeUndefined();
  dispose();
  publish([
    {
      id: "voice",
      transcriptId: "voice:call:1",
      role: "assistant",
      text: "Here's the story.",
      isStreaming: true,
      findConsultReply: () => ({ id: "answer", hasSpeech: false }),
    },
  ]);
  flush();
  expect(read("answer")?.text).toBe("Here's the story.");
  props.messages = [
    ...props.messages,
    { role: "assistant", content: "Here's the story.", __openclaw: { id: "voice:call:1" } },
  ];
  expect(read("answer")).toBeUndefined();
});

it.each(["saved", "reset", "other session"])(
  "retires finalized End Talk placements after %s",
  (outcome) => {
    const state = getTranscriptState("retire-old-captions-" + outcome);
    const caption = {
      id: "one",
      role: "user" as const,
      text: "Old question.",
      isStreaming: false,
      afterMessageId: null,
      transcriptId: "voice:q:1",
    };
    const live = [caption, { ...caption, id: "two", isStreaming: true, transcriptId: "voice:q:2" }];
    placeTalkCaptions(
      { sessionKey: "main", messages: [], readRealtimeTalkConversation: () => live },
      state,
    );
    const ended = createRealtimeTalkConversationState(live, "main");
    const readRealtimeTalkConversation = () => ended.entries;
    placeTalkCaptions({ sessionKey: "main", messages: [], readRealtimeTalkConversation }, state);
    const messages = live.map(({ transcriptId, text }) => ({
      role: "user",
      __openclaw: { id: transcriptId },
      content: text,
    }));
    const read =
      outcome === "reset"
        ? () => createRealtimeTalkConversationState().entries
        : readRealtimeTalkConversation;
    const sessionKey = outcome === "other session" ? "other" : "main";
    placeTalkCaptions({ sessionKey, messages, readRealtimeTalkConversation: read }, state);
    expect([...state.talkCaptionAnchors!.keys()]).toEqual(outcome === "saved" ? ["voice:q:1"] : []);
    placeTalkCaptions({ sessionKey, messages: [], readRealtimeTalkConversation: read }, state);
    expect(state.talkCaptionAnchors?.size).toBe(0);
  },
);

it("keeps consecutive captions together after an earlier saved caption moved", () => {
  const state = getTranscriptState("sibling-captions");
  const row = (id: string, role = "user") => ({ role, content: id, __openclaw: { id } });
  const prompt = row("prompt");
  const reply = row("reply", "assistant");
  const followUp = row("follow-up");
  const first = row("voice:q:1");
  const second = row("voice:q:2");
  const third = row("voice:q:3");
  const messages = [prompt, reply, first, followUp, second, third];
  const captions = [first, second, third].map(({ content }, index) => ({
    id: content,
    role: "user" as const,
    text: content,
    isStreaming: false,
    afterMessageId: index ? first.content : prompt.content,
    transcriptId: content,
  }));
  const expected = [prompt, first, reply, second, third, followUp];
  expect(
    placeTalkCaptions(
      { sessionKey: "main", messages, readRealtimeTalkConversation: () => captions },
      state,
    ).messages,
  ).toEqual(expected);
  expect(
    placeTalkCaptions({ sessionKey: "main", messages: [...messages] }, state).messages,
  ).toEqual(expected);
});

it("keeps an introduction anchored to the last progress row before its written answer", () => {
  const runId = "talk-realtime-consult-news";
  const progress = {
    role: "assistant",
    content: "Looking up the news.",
    stopReason: "toolUse",
    __openclaw: { id: "progress", runId },
  };
  const answer = {
    role: "assistant",
    content: "News summary.",
    stopReason: "stop",
    __openclaw: { id: "reply", runId, runTerminal: true },
  };
  const intro = {
    role: "assistant" as const,
    content: "Here's the context.",
    provenance: { kind: "realtime_voice", sourceChannel: "talk" },
    __openclaw: { id: "voice:call:2" },
  };
  const state = getTranscriptState("intro-after-progress");
  const { messages } = placeTalkCaptions(
    {
      sessionKey: "main",
      messages: [progress, answer, intro],
      readRealtimeTalkConversation: () => [
        {
          id: "intro",
          role: intro.role,
          text: intro.content,
          isStreaming: false,
          afterMessageId: "progress",
          transcriptId: "voice:call:2",
        },
      ],
    },
    state,
  );
  expect(messages).toEqual([progress, intro, answer]);
});
