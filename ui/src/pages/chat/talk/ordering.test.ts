import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createTalkEventSequencer } from "../../../../../src/talk/talk-events.js";
import { createDeferred } from "../../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../../api/gateway.ts";
import { useMockCleanup } from "../../../test-helpers/mock-cleanup.ts";
import { waitForFast } from "../../../test-helpers/wait-for.ts";
import { consultRunResult } from "./consult.test-support.ts";
// @vitest-environment jsdom
import { createRealtimeTalkConversationState } from "./conversation-state.ts";
import {
  bindRealtimeTalkDelivery,
  orderRealtimeTalkConversation,
  updateRealtimeTalkConversation,
} from "./conversation.ts";
import { useRealtimeTalkMicrophoneFixture } from "./input.test-support.ts";
import { RealtimeTalkSession } from "./session.ts";
import type { RealtimeTalkConsultDelivery, RealtimeTalkTranscript } from "./shared.ts";
import {
  dispatchCompletedToolCall,
  dispatchRealtimeEvent as emit,
  FakePeerConnection as Peer,
  requirePeer,
  sentRealtimeEvents,
} from "./webrtc.test-support.ts";

useRealtimeTalkMicrophoneFixture();

function added(peer: Peer, previous: string | null, entry: Record<string, unknown>) {
  emit(peer, { type: "conversation.item.added", previous_item_id: previous, item: entry });
}
function delta(peer: Peer, itemId: string, text: string) {
  emit(peer, { type: "response.output_audio_transcript.delta", item_id: itemId, delta: text });
}

function item(peer: Peer, id: string, role: "user" | "assistant", previous: string | null): void {
  added(peer, previous, {
    id,
    type: "message",
    role,
    content: role === "user" ? [{ type: "input_audio", transcript: null }] : [],
  });
}

function final(peer: Peer, id: string, role: "user" | "assistant", text: string): void {
  emit(peer, {
    type:
      role === "user"
        ? "conversation.item.input_audio_transcription.completed"
        : "response.output_audio_transcript.done",
    item_id: id,
    transcript: text,
  });
}

function createCall(
  onTranscript?: (entry: RealtimeTalkTranscript) => void,
  expectedCloseError?: Error,
  model?: string,
  linkedReadbacks = model?.startsWith("gpt-live-"),
) {
  let conversation = createRealtimeTalkConversationState();
  const transcripts: RealtimeTalkTranscript[] = [];
  let nextVoiceSession = 0;
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
    requests.push({ method, params });
    if (method === "talk.client.toolCall") {
      return consultRunResult();
    }
    return method === "talk.client.create"
      ? {
          provider: "openai",
          transport: "webrtc",
          model,
          voiceSessionId: `voice-${++nextVoiceSession}`,
          clientSecret: "test-secret",
        }
      : { ok: true };
  });
  type Listener = (event: { event: string; payload?: unknown }) => void;
  const listeners = new Set<Listener>();
  const addEventListener = (listener: Listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const dispatch = (event: Parameters<Listener>[0]) => {
    for (const listener of listeners) {
      listener(event);
    }
  };
  const onStatus = vi.fn();
  const onTalkEvent = vi.fn();
  const session = new RealtimeTalkSession(
    {
      request,
      addEventListener,
      hello: { features: { capabilities: linkedReadbacks ? ["talk-linked-readbacks"] : [] } },
    } as unknown as GatewayBrowserClient,
    "agent:main:main",
    {
      onStatus,
      onTalkEvent,
      onTranscriptDelivery: (itemId, delivery) => {
        conversation = bindRealtimeTalkDelivery(conversation, itemId, delivery);
      },
      onTranscriptOrder: (orders) => {
        conversation = orderRealtimeTalkConversation(conversation, orders);
      },
      onTranscript: (entry) => {
        transcripts.push(entry);
        conversation = updateRealtimeTalkConversation(conversation, entry);
        onTranscript?.(entry);
      },
    },
    { transport: "webrtc" },
  );
  onTestFinished(() =>
    expectedCloseError ? expect(session.stop()).rejects.toBe(expectedCloseError) : session.stop(),
  );
  return {
    session,
    request,
    requests,
    onStatus,
    onTalkEvent,
    transcripts,
    dispatch,
    finishConsult: (text: string) =>
      dispatch({
        event: "chat",
        payload: {
          runId: consultRunResult().runId,
          state: "final",
          message: { role: "assistant", content: [{ type: "text", text }] },
        },
      }),
    entries: () => conversation.entries.map(({ role, text }) => ({ role, text })),
    entryStates: () => conversation.entries,
    texts: () => conversation.entries.map(({ text }) => text),
    saved: () =>
      requests
        .filter(({ method }) => method === "talk.client.transcript")
        .map(({ params }) => params.text),
    writes: () => requests.filter(({ method }) => method === "talk.client.transcript"),
  };
}

async function start(expectedCloseError?: Error, model?: string) {
  const close = vi.spyOn(Peer.prototype, "close");
  const call = createCall(undefined, expectedCloseError, model);
  await call.session.start();
  return { ...call, peer: requirePeer(), close };
}

describe("browser Talk provider item ordering", () => {
  beforeEach(() => {
    Peer.instances = [];
    vi.stubGlobal("RTCPeerConnection", Peer);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("answer-sdp")),
    );
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  useMockCleanup({ realTimers: true, unstubGlobals: true });

  const greetings = [
    {
      name: "public Live turns",
      speak: (peer: Peer) => {
        emit(peer, { type: "turn.done", turn: { id: "t-1", role: "user", transcript: "Hi Tars" } });
        emit(peer, {
          type: "turn.done",
          turn: { id: "t-2", role: "assistant", transcript: "Hi there." },
        });
      },
    },
    {
      name: "provider items",
      speak: (peer: Peer) => {
        item(peer, "u-1", "user", null);
        item(peer, "a-1", "assistant", "u-1");
        final(peer, "u-1", "user", "Hi Tars");
        final(peer, "a-1", "assistant", "Hi there.");
      },
    },
  ];

  it.each(greetings)(
    "tags $name captions with the id of their persisted message",
    async ({ speak }) => {
      const { peer, entryStates, writes } = await start();
      speak(peer);
      await waitForFast(() => expect(writes()).toHaveLength(2));
      const persistedIds = new Map(
        writes().map(({ params }) => [
          params.text,
          `voice:${String(params.voiceSessionId)}:${String(params.entryId)}`,
        ]),
      );
      expect(entryStates().map(({ text, transcriptId }) => ({ text, transcriptId }))).toEqual([
        { text: "Hi Tars", transcriptId: persistedIds.get("Hi Tars") },
        { text: "Hi there.", transcriptId: persistedIds.get("Hi there.") },
      ]);
    },
  );

  it("preserves speech combining a consult result and a camera error", async () => {
    const call = await start();
    const turn = (id: string, transcript: string) =>
      emit(call.peer, { type: "turn.done", turn: { id, role: "assistant", transcript } });
    const response = (id: string, phase: "created" | "done") =>
      emit(call.peer, {
        type: `response.${phase}`,
        response: { id, status: "completed", output: [] },
      });
    response("response-1", "created");
    turn("t-0", "Sure, I'll take a look in the workspace folder.");
    dispatchCompletedToolCall(call.peer, {
      callId: "consult-1",
      name: "openclaw_agent_consult",
      arguments: JSON.stringify({ question: "list the files" }),
    });
    await waitForFast(() =>
      expect(call.requests.some(({ method }) => method === "talk.client.toolCall")).toBe(true),
    );
    response("filler", "created");
    call.finishConsult("I found five files: AGENTS.md and USER.md.");
    await waitForFast(() =>
      expect(sentRealtimeEvents(call.peer).map(({ type }) => type)).toContain(
        "conversation.item.create",
      ),
    );
    turn("t-1", "Let me check.");
    dispatchCompletedToolCall(call.peer, {
      callId: "camera-1",
      responseId: "filler",
      itemId: "camera-item",
      name: "describe_view",
      arguments: "{}",
    });
    expect(
      sentRealtimeEvents(call.peer).filter(({ type }) => type === "conversation.item.create"),
    ).toHaveLength(2);
    response("delivery", "created");
    emit(call.peer, { type: "output_transcript.added", item: { text: "I found five" } });
    expect(call.transcripts.at(-1)?.consultDelivery).toBeUndefined();
    turn("t-2", "I found five files. The camera is off.");
    response("delivery", "done");
    turn("t-3", "Anything else?");

    await waitForFast(() => expect(call.writes()).toHaveLength(4));
    expect(call.writes().map(({ params }) => [params.text, params.delegationItemId])).toEqual([
      ["Sure, I'll take a look in the workspace folder.", undefined],
      ["Let me check.", undefined],
      ["I found five files. The camera is off.", undefined],
      ["Anything else?", undefined],
    ]);
  });

  it("keeps public WebRTC captions on Gateways that do not negotiate linked speech", async () => {
    const call = createCall(undefined, undefined, "gpt-live-test", false);
    await call.session.start();
    const peer = requirePeer();
    emit(peer, { type: "session.input_transcript.delta", delta: "Hours?" });
    emit(peer, { type: "session.output_transcript.delta", delta: "Open today." });
    call.dispatch({
      event: "talk.event",
      payload: {
        voiceSessionId: "voice-1",
        talkEvent: {
          sessionId: "voice-1",
          type: "output.text.done",
          final: true,
          payload: { text: "Open today." },
        },
      },
    });
    expect(call.texts()).toEqual(["Hours?", "Open today."]);
    expect(call.writes()).toEqual([]);
  });

  it("omits the delegation field from legacy browser transcript writes", async () => {
    const call = createCall(undefined, undefined, "gpt-live-test", false);
    await call.session.start();
    const peer = requirePeer();
    emit(peer, { type: "delegation.context.appended", delegation_item_id: "hours" });
    emit(peer, {
      type: "turn.done",
      turn: { role: "assistant", id: "answer", transcript: "Open today." },
    });
    await call.session.stop();
    expect(call.saved()).toEqual(["Open today."]);
    expect(call.writes()[0]?.params).not.toHaveProperty("delegationItemId");
  });

  it("ends placement without linking fallback speech when a consult has no saved answer", async () => {
    const call = await start(undefined, "gpt-live-test");
    const runId = "fallback-run";
    const name = "openclaw_agent_consult";
    call.onTalkEvent.mockClear();
    call.dispatch({
      event: "talk.event",
      payload: {
        voiceSessionId: "voice-1",
        talkEvent: {
          sessionId: "voice-1",
          type: "tool.result",
          turnId: runId,
          final: true,
          payload: { name, result: { runId } },
        },
      },
    });
    expect(call.onTalkEvent).toHaveBeenCalledExactlyOnceWith({ type: "tool.result", name, runId });
    expect(call.writes()).toHaveLength(0);
  });

  async function startHoursReadback(publicTiming?: "before" | "after" | "interrupted") {
    const call = await start(undefined, publicTiming ? "gpt-live-1" : "gpt-live-test");
    const sideband = (
      type: string,
      text: string,
      consultDelivery?: RealtimeTalkConsultDelivery,
    ) => {
      const done = type.endsWith(".done");
      call.dispatch({
        event: "talk.event",
        payload: {
          voiceSessionId: "voice-1",
          talkEvent: {
            sessionId: "voice-1",
            type,
            final: done,
            payload: {
              text,
              consultDelivery,
              transcriptId: done ? "voice:voice-1:" + text : undefined,
            },
          },
        },
      });
    };
    if (publicTiming) {
      emit(call.peer, { type: "session.input_transcript.delta", delta: "Hours?" });
      sideband("transcript.delta", "Hours?");
      sideband("transcript.done", "Hours?");
      emit(call.peer, { type: "session.output_transcript.delta", delta: "Checking." });
      sideband("output.text.delta", "Checking.");
      sideband("output.text.done", "Checking.");
      if (publicTiming === "before") {
        emit(call.peer, { type: "session.output_transcript.delta", delta: "Open" });
      }
    }
    const itemId = "item_hours";
    const binding = { runId: "consult-run", messageId: "consult-reply", spokenResponseOrder: 2 };
    const bind = (id: string, result: RealtimeTalkConsultDelivery) =>
      call.dispatch({
        event: "talk.event",
        payload: {
          voiceSessionId: "voice-1",
          talkEvent: {
            sessionId: "voice-1",
            type: "tool.result",
            itemId: id,
            final: true,
            payload: { name: "openclaw_agent_consult", result },
          },
        },
      });
    bind(itemId, binding);
    if (!publicTiming) {
      emit(call.peer, { type: "delegation.context.appended", delegation_item_id: itemId });
    }
    return { call, itemId, binding, sideband, bind };
  }

  it.each(["before", "after"] as const)(
    "pairs all public speech when WebRTC starts %s the Gateway binding",
    async (timing) => {
      const { call, binding, sideband } = await startHoursReadback(timing);
      if (timing === "after") {
        emit(call.peer, { type: "session.output_transcript.delta", delta: "Open" });
      }
      sideband("output.text.delta", "Open", binding);
      expect(call.transcripts.at(-1)?.consultDelivery).toEqual(binding);
      const readback = call.entryStates()[2];
      expect(readback?.findConsultReply?.([], binding.runId)).toBeDefined();
      emit(call.peer, { type: "session.output_transcript.delta", delta: " on Sundays" });
      sideband("output.text.delta", " on Sundays", binding);
      expect(call.entryStates()).toMatchObject([
        { text: "Hours?", isStreaming: false },
        { text: "Checking.", isStreaming: false },
        { id: readback?.id, text: "Open on Sundays", isStreaming: true },
      ]);
      expect(call.entryStates()[1]?.findConsultReply).toBeUndefined();
      emit(call.peer, { type: "session.input_transcript.delta", delta: "And Monday?" });
      sideband("output.text.done", "Open on Sundays.", binding);
      sideband("transcript.delta", "And Monday?");
      sideband("output.text.delta", "Closed.");
      expect(call.texts()).toEqual([
        "Hours?",
        "Checking.",
        "Open on Sundays.",
        "And Monday?",
        "Closed.",
      ]);
      expect(call.entryStates()[2]).toMatchObject({
        id: readback?.id,
        isStreaming: false,
        transcriptId: "voice:voice-1:Open on Sundays.",
      });
      expect(call.entryStates().at(-1)?.findConsultReply).toBeUndefined();
      await call.session.stop();
      expect(call.writes()).toEqual([]);
    },
  );

  it("drops a pending public readback if the listener speaks first", async () => {
    const { call, sideband, binding } = await startHoursReadback("interrupted");
    // A whitespace-only sideband final has no stored message or done event.
    sideband("output.text.delta", " ", binding);
    expect(call.texts()).toEqual(["Hours?", "Checking."]);
    emit(call.peer, { type: "session.input_transcript.delta", delta: "Never mind." });
    sideband("transcript.delta", "Never mind.");
    emit(call.peer, { type: "session.output_transcript.delta", delta: "Okay." });
    sideband("output.text.delta", "Okay.");
    expect(call.entryStates().at(-1)?.text).toBe("Okay.");
    expect(call.entryStates().at(-1)?.findConsultReply).toBeUndefined();
  });

  it("saves a readback that has neither a turn ID nor final words", async () => {
    const { call, itemId } = await startHoursReadback();
    emit(call.peer, { type: "output_transcript.added", item: { text: "Open on Sundays" } });
    emit(call.peer, { type: "turn.done", turn: { role: "assistant" } });
    await call.session.stop();
    expect(call.saved()).toEqual(["Open on Sundays"]);
    expect(call.writes()[0]?.params.delegationItemId).toBe(itemId);
  });

  it.each([undefined, "", "  "])(
    "closes a linked caption when its own turn ends without words (%j)",
    async (transcript) => {
      const { call, itemId } = await startHoursReadback();
      const turn = { id: "hours", role: "assistant" };
      emit(call.peer, { type: "turn.created", turn });
      emit(call.peer, { type: "output_transcript.added", item: { text: "Open on Sundays" } });
      expect(call.entryStates()[0]?.findConsultReply).toBeDefined();
      emit(call.peer, { type: "turn.done", turn: { ...turn, transcript } });
      emit(call.peer, { type: "turn.created", turn: { id: "next", role: "assistant" } });
      emit(call.peer, { type: "output_transcript.added", item: { text: "New reply." } });
      expect(call.entryStates()).toMatchObject([
        { text: "Open on Sundays", isStreaming: false },
        { text: "New reply.", isStreaming: true },
      ]);
      expect(call.entryStates()[1]?.findConsultReply).toBeUndefined();
      emit(call.peer, {
        type: "turn.done",
        turn: { id: "next", role: "assistant", transcript: "New reply." },
      });
      await waitForFast(() => expect(call.saved()).toEqual(["Open on Sundays", "New reply."]));
      expect(call.writes().map(({ params }) => params.delegationItemId)).toEqual([
        itemId,
        undefined,
      ]);
    },
  );

  it.each([
    { created: true, text: "Other question." },
    { created: true, text: "" },
    { created: false, text: "Other question." },
    { created: false, text: "Open until five." },
    { created: false, text: "Open" },
    { created: false, text: "" },
    { created: false, text: "  " },
  ])(
    "keeps another turn's final ($text) out of a readback with turn.created=$created",
    async ({ created, text }) => {
      const { call, itemId, binding } = await startHoursReadback();
      const turn = { id: "hours", role: "assistant" };
      if (created) {
        emit(call.peer, { type: "turn.created", turn });
      }
      emit(call.peer, { type: "output_transcript.added", item: { text: "Open" } });
      const active = call.entryStates()[0]!;
      expect(call.transcripts.at(-1)?.consultDelivery).toEqual(binding);
      expect(active.findConsultReply).toBeDefined();
      emit(call.peer, { type: "turn.done", turn: { ...turn, id: "other", transcript: text } });
      expect(call.entryStates()[0]).toMatchObject({
        id: active.id,
        text: "Open",
        isStreaming: true,
      });
      emit(call.peer, { type: "output_transcript.added", item: { text: " on Sundays" } });
      expect(call.entryStates()[0]?.text).toBe("Open on Sundays");
      if (!created) {
        emit(call.peer, { type: "turn.created", turn });
      }
      const reply = "Open on Sundays.";
      emit(call.peer, { type: "turn.done", turn: { ...turn, transcript: reply } });
      const expected = text.trim() ? [text, reply] : [reply];
      await waitForFast(() => expect(call.saved()).toEqual(expected));
      const [readback, other] = call.entryStates();
      expect(readback).toMatchObject({
        id: active.id,
        text: reply,
        isStreaming: false,
        transcriptId: call.transcripts.at(-1)?.transcriptId,
      });
      expect(readback?.findConsultReply).toBeDefined();
      expect(call.writes().at(-1)?.params.delegationItemId).toBe(itemId);
      if (text.trim()) {
        expect(other?.text).toBe(text);
        expect(other?.transcriptId).toBeDefined();
        expect(other?.transcriptId).not.toBe(readback?.transcriptId);
        expect(other?.findConsultReply).toBeUndefined();
        expect(call.writes()[0]?.params.delegationItemId).toBeUndefined();
      } else {
        expect(other).toBeUndefined();
      }
    },
  );

  it.each(["", "  ", undefined])(
    "keeps a pending readback when a late final contains %j before speech starts",
    async (transcript) => {
      const call = await start(undefined, "gpt-live-test");
      const itemId = "item_hours";
      emit(call.peer, { type: "delegation.context.appended", delegation_item_id: itemId });
      emit(call.peer, { type: "turn.done", turn: { id: "other", role: "assistant", transcript } });
      expect(call.entryStates()).toHaveLength(0);
      const reply = "Open on Sundays.";
      emit(call.peer, {
        type: "turn.done",
        turn: { id: "hours", role: "assistant", transcript: reply },
      });
      await waitForFast(() => expect(call.saved()).toEqual([reply]));
      expect(call.writes()[0]?.params.delegationItemId).toBe(itemId);
    },
  );

  it.each(["delegation", "user"] as const)(
    "keeps the next delegation pending across a late final after a %s interrupts speech",
    async (boundary) => {
      const { call, itemId } = await startHoursReadback();
      emit(call.peer, { type: "output_transcript.added", item: { text: "Open" } });
      if (boundary === "user") {
        emit(call.peer, { type: "turn.created", turn: { role: "user", id: "interrupt" } });
      }
      const pending = { type: "delegation.context.appended", delegation_item_id: "weather" };
      emit(call.peer, pending);
      emit(call.peer, pending);
      emit(call.peer, {
        type: "turn.done",
        turn: { role: "assistant", id: "hours", transcript: "Open on Sundays." },
      });
      const turn = { role: "assistant", id: "forecast" };
      if (boundary === "user") {
        emit(call.peer, { type: "turn.created", turn });
      }
      emit(call.peer, { type: "output_transcript.added", item: { text: "Sunny." } });
      emit(call.peer, { type: "turn.done", turn: { role: "assistant", transcript: "Sunny." } });
      await call.session.stop();
      expect(call.writes().map(({ params }) => [params.text, params.delegationItemId])).toEqual([
        ["Open", itemId],
        ["Open on Sundays.", undefined],
        ["Sunny.", "weather"],
      ]);
    },
  );

  it.each(["pending", "active", "identified", "empty", "handoff"] as const)(
    "keeps a late final off the next readback after a named interruption (%s)",
    async (phase) => {
      const { call, itemId, bind } = await startHoursReadback();
      const startTurn = (id: string) =>
        emit(call.peer, { type: "turn.created", turn: { id, role: "assistant" } });
      const speak = (text: string) =>
        emit(call.peer, { type: "output_transcript.added", item: { text } });
      const done = (transcript: string, id?: string) =>
        emit(call.peer, { type: "turn.done", turn: { role: "assistant", id, transcript } });
      startTurn("hours");
      speak("Open");
      if (phase !== "handoff") {
        emit(call.peer, { type: "turn.created", turn: { id: "stop", role: "user" } });
      }
      const result = { runId: "forecast-run", messageId: "forecast-answer" };
      bind("weather", result);
      emit(call.peer, { type: "delegation.context.appended", delegation_item_id: "weather" });
      const pending = phase === "pending" || phase === "empty";
      const identified = phase === "identified";
      if (pending) {
        done(phase === "empty" ? "" : "Open on Sundays.");
      }
      startTurn("forecast");
      speak("Sunny");
      expect(call.transcripts.at(-1)?.consultDelivery).toEqual(result);
      if (!pending) {
        done("Open on Sundays.", identified ? "hours" : undefined);
      }
      expect(call.entryStates().find((entry) => entry.text === "Sunny")?.isStreaming).toBe(true);
      speak(" tomorrow.");
      done("Sunny tomorrow.", identified || pending ? undefined : "forecast");
      expect(call.transcripts.at(-1)?.consultDelivery).toEqual(result);

      emit(call.peer, { type: "delegation.context.appended", delegation_item_id: "travel" });
      startTurn("traffic");
      speak("All");
      done("All clear.");
      await call.session.stop();
      expect(call.writes().map(({ params }) => [params.text, params.delegationItemId])).toEqual([
        ["Open", itemId],
        ...(identified || phase === "empty" ? [] : [["Open on Sundays.", undefined]]),
        ["Sunny tomorrow.", "weather"],
        ["All clear.", "travel"],
      ]);
    },
  );

  async function startInterruptedForecast(previous = "Open") {
    const { call, itemId, bind } = await startHoursReadback();
    emit(call.peer, { type: "turn.created", turn: { id: "hours", role: "assistant" } });
    emit(call.peer, { type: "output_transcript.added", item: { text: previous } });
    emit(call.peer, { type: "turn.created", turn: { id: "stop", role: "user" } });
    const binding = { runId: "forecast-run", messageId: "forecast-answer" };
    bind("weather", binding);
    emit(call.peer, { type: "delegation.context.appended", delegation_item_id: "weather" });
    emit(call.peer, { type: "turn.created", turn: { id: "forecast", role: "assistant" } });
    emit(call.peer, { type: "output_transcript.added", item: { text: "Sunny" } });
    return { call, itemId, binding };
  }

  it.each([undefined, "", "  "])(
    "drains the linked forecast before close after an ambiguous empty final (%j)",
    async (transcript) => {
      const { call, itemId, binding } = await startInterruptedForecast();
      emit(call.peer, { type: "turn.done", turn: { role: "assistant", transcript } });
      expect(call.entryStates().at(-1)).toMatchObject({ text: "Sunny", isStreaming: true });
      await call.session.stop();
      expect(call.writes().map(({ params }) => [params.text, params.delegationItemId])).toEqual([
        ["Open", itemId],
        ["Sunny", "weather"],
      ]);
      expect(call.transcripts.at(-1)).toMatchObject({
        final: true,
        text: "Sunny",
        consultDelivery: binding,
      });
      expect(call.requests.at(-1)?.method).toBe("talk.client.close");
    },
  );

  it.each(["pending", "active"])(
    "keeps an empty unkeyed final from clearing the interruption while the forecast is %s",
    async (phase) => {
      const { call, itemId } = await startHoursReadback();
      emit(call.peer, { type: "turn.created", turn: { role: "assistant", id: "hours" } });
      emit(call.peer, { type: "output_transcript.added", item: { text: "Open" } });
      emit(call.peer, { type: "turn.created", turn: { role: "user", id: "stop" } });
      emit(call.peer, { type: "delegation.context.appended", delegation_item_id: "weather" });
      const forecast = { role: "assistant", id: "forecast" };
      const startForecast = () => {
        emit(call.peer, { type: "turn.created", turn: forecast });
        emit(call.peer, { type: "output_transcript.added", item: { text: "Sunny" } });
      };
      if (phase === "active") {
        startForecast();
      }
      emit(call.peer, { type: "turn.done", turn: { role: "assistant" } });
      emit(call.peer, {
        type: "turn.done",
        turn: { role: "assistant", transcript: "Open on Sundays." },
      });
      if (phase === "pending") {
        startForecast();
      }
      emit(call.peer, { type: "turn.done", turn: { ...forecast, transcript: "Sunny tomorrow." } });
      await call.session.stop();
      expect(call.writes().map(({ params }) => [params.text, params.delegationItemId])).toEqual([
        ["Open", itemId],
        ["Open on Sundays.", undefined],
        ["Sunny tomorrow.", "weather"],
      ]);
    },
  );

  it.each([8000, 9100])(
    "attaches an unkeyed completion after %i streamed characters without comparing display markers",
    async (length) => {
      const common = "Sunny" + "x".repeat(300);
      const previous = common + " yesterday " + "a".repeat(8100);
      const forecast = (common + " today ").padEnd(length, "b");
      const { call, itemId, binding } = await startInterruptedForecast(previous);
      emit(call.peer, {
        type: "output_transcript.added",
        item: { text: forecast.slice("Sunny".length) },
      });
      emit(call.peer, {
        type: "turn.done",
        turn: { role: "assistant", transcript: forecast + " and tomorrow." },
      });
      emit(call.peer, {
        type: "turn.done",
        turn: { role: "assistant", id: "hours", transcript: previous },
      });
      await call.session.stop();
      expect(call.writes().map(({ params }) => params.delegationItemId)).toEqual([
        itemId,
        "weather",
      ]);
      expect(call.transcripts.at(-1)?.consultDelivery).toEqual(binding);
      const saved = String(call.saved()[1]);
      expect(saved.length).toBeLessThanOrEqual(8000);
      expect(saved).toContain("\n…\n");
      expect(saved.endsWith(" and tomorrow.")).toBe(true);
      expect(call.texts()).toEqual(call.saved());
    },
  );

  it("keeps the unkeyed forecast completion attached before the old named final", async () => {
    const { call, itemId, binding } = await startInterruptedForecast();
    emit(call.peer, {
      type: "turn.done",
      turn: { role: "assistant", transcript: "Sunny tomorrow." },
    });
    emit(call.peer, {
      type: "turn.done",
      turn: { role: "assistant", id: "hours", transcript: "Open on Sundays." },
    });
    expect(call.entryStates()).toMatchObject([
      { text: "Open", isStreaming: false },
      { text: "Sunny tomorrow.", isStreaming: false },
    ]);
    expect(call.transcripts.at(-1)?.consultDelivery).toEqual(binding);
    await call.session.stop();
    expect(call.writes().map(({ params }) => [params.text, params.delegationItemId])).toEqual([
      ["Open", itemId],
      ["Sunny tomorrow.", "weather"],
    ]);
  });

  it.each([
    ["Sunny", "Sunny on Sundays."],
    ["Sunny on Sundays.", "Sunny on Sundays"],
    ["Sunny on Sundays.", "Sunny on Sundays!"],
  ])("keeps ambiguous corrections of %j off the next forecast", async (previous, transcript) => {
    const { call } = await startInterruptedForecast(previous);
    emit(call.peer, { type: "turn.done", turn: { role: "assistant", transcript } });
    expect(call.transcripts.at(-1)?.consultDelivery).toBeUndefined();
    emit(call.peer, { type: "output_transcript.added", item: { text: " tomorrow." } });
    emit(call.peer, { type: "turn.done", turn: { role: "assistant", id: "forecast" } });
    await call.session.stop();
    expect(call.saved()).toEqual([previous, transcript, "Sunny tomorrow."]);
  });

  it("drains continued speech on provider close after an empty ambiguous final", async () => {
    const { call } = await startInterruptedForecast();
    emit(call.peer, { type: "turn.done", turn: { role: "assistant" } });
    emit(call.peer, { type: "output_transcript.added", item: { text: " tomorrow." } });
    emit(call.peer, { type: "session.closed" });
    await call.session.stop();
    expect(call.saved()).toEqual(["Open", "Sunny tomorrow."]);
    expect(call.writes().at(-1)?.params.delegationItemId).toBe("weather");
    expect(call.requests.filter(({ method }) => method === "talk.client.close")).toHaveLength(1);
  });

  it("does not drain a named turn twice when its final triggers stop", async () => {
    const call = createCall((entry) => {
      if (entry.final) {
        void call.session.stop();
      }
    });
    await call.session.start();
    const peer = requirePeer();
    const turn = { id: "forecast", role: "assistant" };
    emit(peer, { type: "turn.created", turn });
    emit(peer, { type: "output_transcript.added", item: { text: "Sunny" } });
    emit(peer, { type: "turn.done", turn: { ...turn, transcript: "Sunny tomorrow." } });
    await call.session.stop();
    expect(call.saved()).toEqual(["Sunny tomorrow."]);
  });

  it.each(["Open", ""])(
    "settles a named readback on user interruption after streaming %j",
    async (streamed) => {
      const { call, itemId } = await startHoursReadback();
      const turn = { id: "hours", role: "assistant" };
      emit(call.peer, { type: "turn.created", turn });
      if (streamed) {
        emit(call.peer, { type: "output_transcript.added", item: { text: streamed } });
      }
      emit(call.peer, { type: "turn.created", turn: { id: "stop", role: "user" } });
      const interrupted = call.entryStates();
      const transcript = "Open on Sundays.";
      emit(call.peer, { type: "turn.done", turn: { ...turn, transcript } });
      emit(call.peer, { type: "delegation.context.appended", delegation_item_id: "weather" });
      emit(call.peer, { type: "turn.done", turn: { ...turn, transcript } });
      emit(call.peer, {
        type: "turn.done",
        turn: { id: "forecast", role: "assistant", transcript: "Sunny." },
      });
      await call.session.stop();
      expect(call.writes().map(({ params }) => [params.text, params.delegationItemId])).toEqual([
        [streamed || transcript, itemId],
        ["Sunny.", "weather"],
      ]);
      expect(interrupted).toMatchObject(streamed ? [{ text: streamed, isStreaming: false }] : []);
    },
  );

  it.each(["user", "assistant"])(
    "keeps the visible tail when interrupted by the next %s turn",
    async (role) => {
      const readback = role === "user";
      const call = readback
        ? (await startHoursReadback()).call
        : await start(undefined, "gpt-live-test");
      emit(call.peer, { type: "turn.created", turn: { id: "long", role: "assistant" } });
      for (const text of ["a".repeat(8_000), " 🚀", " Sunday."]) {
        emit(call.peer, { type: "output_transcript.added", item: { text } });
      }
      const live = call.texts()[0];
      expect(live).toContain("\n…\n");
      expect(live).toMatch(/🚀 Sunday\.$/);
      emit(call.peer, { type: "turn.created", turn: { id: "next", role } });
      await call.session.stop();
      expect(call.saved()).toEqual([live]);
      expect(call.texts()).toEqual([live]);
    },
  );

  it.each(["", "  ", undefined])(
    "saves a named acknowledgement with a blank final (%j)",
    async (transcript) => {
      const call = await start(undefined, "gpt-live-test");
      const turn = { id: "ack", role: "assistant" };
      emit(call.peer, { type: "turn.created", turn });
      emit(call.peer, { type: "output_transcript.added", item: { text: "Let me check." } });
      emit(call.peer, { type: "turn.done", turn: { ...turn, transcript } });
      await call.session.stop();
      expect(call.saved()).toEqual(["Let me check."]);
      expect(call.entryStates()).toMatchObject([{ text: "Let me check.", isStreaming: false }]);
    },
  );

  async function startSpeechOverlap(spoken: string, deferred: string, lateAck = false) {
    const call = await start(undefined, "gpt-live-test");
    const ack = { id: "ack", role: "assistant" };
    const forecast = { id: "forecast", role: "assistant" };
    if (!lateAck) {
      emit(call.peer, { type: "turn.created", turn: ack });
    }
    emit(call.peer, { type: "output_transcript.added", item: { text: spoken } });
    emit(call.peer, { type: "delegation.context.appended", delegation_item_id: "weather" });
    emit(call.peer, { type: "output_transcript.added", item: { text: deferred } });
    const writes = () => call.writes().map(({ params }) => [params.text, params.delegationItemId]);
    return { call, ack, forecast, writes };
  }

  it.each(["Let me check.", undefined, "  "])(
    "retains early words through the acknowledgement final (%j) until a forecast snapshot",
    async (transcript) => {
      const { call, ack, forecast, writes } = await startSpeechOverlap("Let me check.", "Sunny");
      emit(call.peer, { type: "turn.done", turn: { ...ack, transcript } });
      emit(call.peer, { type: "output_transcript.added", item: { text: " " } });
      emit(call.peer, { type: "turn.created", turn: { ...forecast, transcript: "Sunny" } });
      // Live text retains the separator for a following delta. Only the write trims it.
      expect(call.texts()).toEqual(["Let me check.", "Sunny "]);
      emit(call.peer, { type: "turn.done", turn: forecast });
      await call.session.stop();
      expect(writes()).toEqual([
        ["Let me check.", undefined],
        ["Sunny", "weather"],
      ]);
    },
  );

  it.each(["spaced", "bounded"])(
    "recognizes a late %s acknowledgement snapshot before assigning the next delivery",
    async (kind) => {
      const call = await start(undefined, "gpt-live-test");
      const words = kind === "bounded" ? "Checking".padEnd(8100, "x") : "Checking.";
      emit(call.peer, { type: "output_transcript.added", item: { text: words } });
      emit(call.peer, { type: "delegation.context.appended", delegation_item_id: "weather" });
      const ack = {
        id: "ack",
        role: "assistant",
        transcript: kind === "bounded" ? words : words + " ",
      };
      emit(call.peer, { type: "turn.created", turn: ack });
      emit(call.peer, { type: "turn.done", turn: ack });
      const forecast = { id: "forecast", role: "assistant", transcript: "Sunny" };
      emit(call.peer, { type: "turn.created", turn: forecast });
      emit(call.peer, { type: "turn.done", turn: forecast });
      await call.session.stop();
      expect(call.writes().map(({ params }) => params.delegationItemId)).toEqual([
        undefined,
        "weather",
      ]);
      expect(call.saved()[1]).toBe("Sunny");
    },
  );

  it.each([
    ["Sunny", [" tomorrow."]],
    ["Sunny tomorrow.", [" tomorrow."]],
    ["Sunny", [" ", "tomorrow."]],
  ] as const)(
    "prepends a confirmed forecast prefix to the same live caption (%j, %j)",
    async (transcript, deltas) => {
      const { call, ack, forecast, writes } = await startSpeechOverlap("Checking.", "Sunny");
      emit(call.peer, { type: "turn.done", turn: ack });
      for (const text of deltas) {
        emit(call.peer, { type: "output_transcript.added", item: { text } });
      }
      if (deltas.length > 1) {
        // An invalid early snapshot must not consume the unresolved words.
        emit(call.peer, { type: "turn.created", turn: { ...forecast, transcript: {} } });
      }
      const id = call.entryStates().at(-1)?.id;
      const named = { type: "turn.created", turn: { ...forecast, transcript } };
      emit(call.peer, named);
      emit(call.peer, named);
      expect(call.entryStates()).toMatchObject([
        { text: "Checking.", isStreaming: false },
        { id, text: "Sunny tomorrow.", isStreaming: true },
      ]);
      emit(call.peer, { type: "turn.done", turn: forecast });
      await call.session.stop();
      expect(writes()).toEqual([
        ["Checking.", undefined],
        ["Sunny tomorrow.", "weather"],
      ]);
    },
  );

  it.each([
    [false, "Sunny"],
    [true, "Sunny"],
    [true, "Sunny tomorrow"],
  ] as const)(
    "keeps later forecast deltas when its ID repeats a prefix (mixed %s, %j)",
    async (mixed, transcript) => {
      const { call, ack, forecast, writes } = mixed
        ? await startSpeechOverlap("Let me", " check.")
        : await startSpeechOverlap("Let me check.", " Sunny");
      if (mixed) {
        emit(call.peer, { type: "output_transcript.added", item: { text: " Sunny" } });
      }
      emit(call.peer, { type: "output_transcript.added", item: { text: " tomorrow" } });
      emit(call.peer, { type: "output_transcript.added", item: { text: "." } });
      emit(call.peer, { type: "turn.done", turn: { ...ack, transcript: "Let me check." } });
      emit(call.peer, { type: "turn.created", turn: { ...forecast, transcript } });
      expect(call.texts()).toEqual(["Let me check.", " Sunny tomorrow."]);
      emit(call.peer, { type: "turn.done", turn: forecast });
      await call.session.stop();
      expect(writes()).toEqual([
        ["Let me check.", undefined],
        ["Sunny tomorrow.", "weather"],
      ]);
    },
  );

  it.each([
    [" check.", "Sunny", "Let me check. "],
    [" check. ", "Sunny", "Let me check."],
    [" check.", " Sunny", "Let me check."],
  ])("matches complete deltas across snapshot whitespace (%j, %j, %j)", async (tail, sun, text) => {
    const { call, ack, forecast, writes } = await startSpeechOverlap("Let me", tail);
    emit(call.peer, { type: "output_transcript.added", item: { text: sun } });
    emit(call.peer, { type: "turn.done", turn: { ...ack, transcript: text } });
    emit(call.peer, { type: "turn.created", turn: { ...forecast, transcript: "Sunny" } });
    emit(call.peer, { type: "turn.done", turn: forecast });
    await call.session.stop();
    expect(writes()).toEqual([
      ["Let me check.", undefined],
      ["Sunny", "weather"],
    ]);
  });

  it.each(["ack first", "forecast first", "after forecast", "no snapshot"])(
    "keeps an acknowledgement continuation off a blank forecast final (%s)",
    async (phase) => {
      const { call, ack, forecast, writes } = await startSpeechOverlap("  Let me", " check.");
      const finish = () =>
        emit(call.peer, {
          type: "turn.done",
          turn: { ...ack, transcript: phase === "no snapshot" ? undefined : "Let me check." },
        });
      if (phase === "ack first" || phase === "no snapshot") {
        finish();
      }
      emit(call.peer, { type: "turn.created", turn: forecast });
      emit(call.peer, { type: "output_transcript.added", item: { text: "Sunny" } });
      if (phase === "forecast first") {
        finish();
      }
      emit(call.peer, { type: "turn.done", turn: forecast });
      if (phase === "after forecast") {
        finish();
      }
      await call.session.stop();
      expect(writes()).toEqual([
        ...(phase === "ack first"
          ? [["Let me check.", undefined]]
          : [
              ["Let me", undefined],
              ["check.", undefined],
            ]),
        ["Sunny", "weather"],
      ]);
    },
  );

  it.each(["close", "blank", "completed"])(
    "resolves only words identified by the forecast after an empty acknowledgement (%s)",
    async (phase) => {
      const { call, ack, forecast, writes } = await startSpeechOverlap("Let me check.", "Sunny");
      emit(call.peer, { type: "turn.done", turn: ack });
      if (phase !== "close") {
        emit(call.peer, { type: "turn.created", turn: forecast });
        emit(call.peer, {
          type: "turn.done",
          turn: { ...forecast, transcript: phase === "completed" ? "Sunny tomorrow." : undefined },
        });
      }
      await call.session.stop();
      expect(writes()).toEqual([
        ["Let me check.", undefined],
        phase === "completed" ? ["Sunny tomorrow.", "weather"] : ["Sunny", undefined],
      ]);
    },
  );

  it.each(["ack", "forecast", "extended forecast"])(
    "uses both snapshots when deferred deltas span two turns (%s snapshot first)",
    async (first) => {
      const { call, ack, forecast, writes } = await startSpeechOverlap("Let me", " check.");
      emit(call.peer, { type: "output_transcript.added", item: { text: "Sunny" } });
      const finish = () =>
        emit(call.peer, { type: "turn.done", turn: { ...ack, transcript: "Let me check." } });
      if (first === "ack") {
        finish();
      }
      const extended = first === "extended forecast";
      emit(call.peer, {
        type: "turn.created",
        turn: extended ? forecast : { ...forecast, transcript: "Sunny" },
      });
      if (first === "forecast") {
        finish();
      }
      const transcript = extended ? "Sunny tomorrow." : undefined;
      emit(call.peer, { type: "turn.done", turn: { ...forecast, transcript } });
      if (extended) {
        finish();
      }
      await call.session.stop();
      expect(writes()).toEqual([
        ...(first === "ack"
          ? [["Let me check.", undefined]]
          : [
              ["Let me", undefined],
              ["check.", undefined],
            ]),
        [transcript ?? "Sunny", "weather"],
      ]);
    },
  );

  it("keeps bounded unresolved words until stop after the acknowledgement saves", async () => {
    const { call, ack } = await startSpeechOverlap("Checking.", "a".repeat(8100) + " latest.");
    emit(call.peer, { type: "turn.done", turn: ack });
    await call.session.stop();
    expect(call.writes().map(({ params }) => params.delegationItemId)).toEqual([
      undefined,
      undefined,
    ]);
    expect(String(call.saved()[1]).length).toBeLessThanOrEqual(8000);
    expect(String(call.saved()[1]).endsWith(" latest.")).toBe(true);
  });

  it("matches a long readback that starts streaming before its turn ID", async () => {
    const call = await start(undefined, "gpt-live-test");
    emit(call.peer, { type: "output_transcript.added", item: { text: "Checking." } });
    emit(call.peer, { type: "delegation.context.appended", delegation_item_id: "weather" });
    const text = "Sunny".padEnd(8200, "x");
    emit(call.peer, { type: "output_transcript.added", item: { text } });
    emit(call.peer, { type: "turn.created", turn: { role: "assistant", id: "forecast" } });
    emit(call.peer, {
      type: "turn.done",
      turn: { role: "assistant", transcript: text + " tomorrow." },
    });
    await call.session.stop();
    expect(call.writes().map(({ params }) => params.delegationItemId)).toEqual([
      undefined,
      "weather",
    ]);
    expect(String(call.saved()[1]).endsWith(" tomorrow.")).toBe(true);
  });

  it("does not carve a forecast out of a suffix inside one unkeyed delta", async () => {
    const { call, forecast, writes } = await startSpeechOverlap("Checking.", "Monday");
    emit(call.peer, { type: "turn.created", turn: { ...forecast, transcript: "day" } });
    emit(call.peer, { type: "turn.done", turn: { ...forecast, transcript: "day forecast" } });
    await call.session.stop();
    expect(writes()).toEqual([
      ["Checking.", undefined],
      ["Monday", undefined],
      ["day forecast", "weather"],
    ]);
  });

  it("keeps a space-prefixed forecast out of the unassigned acknowledgement", async () => {
    const { call, forecast, writes } = await startSpeechOverlap("Let me", " check.");
    emit(call.peer, { type: "output_transcript.added", item: { text: " Sunny" } });
    emit(call.peer, { type: "turn.created", turn: forecast });
    emit(call.peer, { type: "turn.done", turn: { ...forecast, transcript: "Sunny tomorrow." } });
    await call.session.stop();
    expect(writes()).toEqual([
      ["Let me", undefined],
      ["check.", undefined],
      ["Sunny tomorrow.", "weather"],
    ]);
  });

  describe.each(["ack", "forecast"])("repeated words with %s completing first", (first) => {
    const repeated = "Right. Right. Sunny tomorrow.";
    const forecastText = "Right. Sunny tomorrow.";
    it.each([
      { opening: "I'll check.", ackText: "Right.", expected: forecastText },
      { opening: "I'll check.", ackText: "Right.", expected: forecastText, lateAck: true },
      { opening: "", ackText: "Right.", expected: forecastText },
      { opening: "I'll check.", ackText: "Right. Hold on.", expected: forecastText },
      { opening: "", ackText: "Right. Hold on.", expected: forecastText },
      { opening: "I'll check.", ackText: "Right!", expected: undefined },
      { opening: "", ackText: "Right!", expected: undefined },
      { opening: "", phrase: "Okay.", ackText: "OK.", expected: undefined },
      { opening: "", phrase: "OK.", ackText: "Okay.", expected: undefined },
      { opening: "", phrase: "O K.", ackText: "Okay.", expected: undefined },
      { opening: "", phrase: "Can't.", ackText: "Cannot.", expected: undefined },
      { opening: "", ackText: "Right!", expected: undefined, parts: ["Right", ".", " Right."] },
      { opening: "", ackText: "Right!", expected: undefined, parts: ["R", "ight.", " Right."] },
      {
        opening: "",
        ackText: "Right. Hold on.",
        expected: forecastText,
        parts: ["Right", ".", " Right."],
      },
      {
        opening: "",
        ackText: "Right. Right now.",
        expected: forecastText,
        parts: ["Right.", " Right", "."],
      },
      { opening: "I'll check.", ackText: "Sure.", expected: repeated },
      { opening: "", ackText: "Sure.", expected: repeated },
      { opening: "", ackText: "Ready.", expected: repeated },
    ])(
      "settles the named acknowledgement %j",
      async ({ opening, ackText, expected, lateAck, parts, phrase = "Right." }) => {
        const [fragment, ...rest] = parts ?? [opening ? " " + phrase : phrase, " " + phrase];
        const { call, ack, forecast, writes } = await startSpeechOverlap(
          opening,
          fragment!,
          lateAck,
        );
        for (const text of [...rest, " Sunny tomorrow."]) {
          emit(call.peer, { type: "output_transcript.added", item: { text } });
        }
        if (lateAck) {
          emit(call.peer, { type: "turn.created", turn: { ...ack, transcript: opening } });
        }
        emit(call.peer, { type: "turn.created", turn: { ...forecast, transcript: phrase } });
        expect(call.texts().join(" ")).not.toContain(phrase + " " + phrase);
        const acknowledgement = { ...ack, transcript: [opening, ackText].join(" ").trim() };
        for (const turn of first === "forecast"
          ? [forecast, forecast, acknowledgement, acknowledgement]
          : [acknowledgement, forecast]) {
          emit(call.peer, { type: "turn.done", turn });
        }
        await call.session.stop();
        expect(writes()).toEqual([
          ...(opening ? [[opening, undefined]] : []),
          ...(!opening || expected ? [[ackText, undefined]] : []),
          expected
            ? [expected, "weather"]
            : [[phrase, phrase, "Sunny tomorrow."].join(" "), undefined],
        ]);
      },
    );
  });

  it.each(["stop", "next turn", "user"])(
    "saves unresolved words separately at %s",
    async (phase) => {
      const { call, forecast, writes } = await startSpeechOverlap("Checking.", " Right.");
      emit(call.peer, { type: "output_transcript.added", item: { text: " Right." } });
      emit(call.peer, { type: "turn.created", turn: { ...forecast, transcript: "Right." } });
      emit(call.peer, { type: "turn.done", turn: forecast });
      if (phase !== "stop") {
        if (phase === "user") {
          emit(call.peer, { type: "turn.created", turn: { role: "user", id: "next-user" } });
        }
        emit(call.peer, { type: "output_transcript.added", item: { text: "Next" } });
        emit(call.peer, {
          type: "turn.done",
          turn: { role: "assistant", transcript: "Next question?" },
        });
        expect(call.texts().map((t) => t.trim())).toEqual([
          "Checking.",
          "Right. Right.",
          "Next question?",
        ]);
      }
      await call.session.stop();
      expect(writes()).toEqual([
        ["Checking.", undefined],
        ["Right. Right.", undefined],
        ...(phase !== "stop" ? [["Next question?", undefined]] : []),
      ]);
    },
  );

  it.each(["Let me", "Let me check."])(
    "keeps repeated words in one readback after confirming %j",
    async (started) => {
      const { call, ack, forecast, writes } = await startSpeechOverlap(
        started,
        started === "Let me" ? " check." : " I",
      );
      for (const text of [...(started === "Let me" ? [" I"] : []), " think", " I", " can help."]) {
        emit(call.peer, { type: "output_transcript.added", item: { text } });
      }
      emit(call.peer, { type: "turn.done", turn: { ...ack, transcript: "Let me check." } });
      emit(call.peer, { type: "turn.created", turn: { ...forecast, transcript: "I" } });
      emit(call.peer, { type: "turn.done", turn: forecast });
      await call.session.stop();
      expect(writes()).toEqual([
        ["Let me check.", undefined],
        ["I think I can help.", "weather"],
      ]);
    },
  );

  describe.each(["ack", "forecast"])("delayed acknowledgement with %s finishing first", (first) => {
    it.each([false, true])(
      "writes only the unsaved continuation (partial flush %s)",
      async (partial) => {
        const { call, ack, forecast, writes } = await startSpeechOverlap(
          "Checking",
          partial ? " the weather" : "Sunny",
        );
        if (partial) {
          emit(call.peer, { type: "output_transcript.added", item: { text: "Sunny" } });
        }
        emit(call.peer, { type: "turn.created", turn: { ...forecast, transcript: "Sunny" } });
        const transcript = partial ? "Checking the weather now." : "Checking -2°C";
        const complete = { ...ack, transcript };
        for (const turn of first === "forecast"
          ? [forecast, ack, complete]
          : [complete, forecast]) {
          emit(call.peer, { type: "turn.done", turn });
        }
        emit(call.peer, { type: "turn.done", turn: complete });
        await call.session.stop();
        const tail = [partial ? "now." : "-2°C", undefined];
        const linked = ["Sunny", "weather"];
        expect(writes()).toEqual([
          ["Checking", undefined],
          ...(partial ? [["the weather", undefined]] : []),
          ...(first === "forecast" ? [linked, tail] : [tail, linked]),
        ]);
      },
    );
  });

  it.each(["now.", "-2°C"])(
    "preserves the named tail %s before the forecast snapshot",
    async (tail) => {
      const { call, ack, forecast, writes } = await startSpeechOverlap("Checking", "Sunny");
      emit(call.peer, { type: "turn.created", turn: forecast });
      emit(call.peer, { type: "turn.done", turn: { ...ack, transcript: "Checking " + tail } });
      emit(call.peer, { type: "turn.done", turn: { ...forecast, transcript: "Sunny" } });
      await call.session.stop();
      expect(writes()).toEqual([
        ["Checking", undefined],
        [tail, undefined],
        ["Sunny", "weather"],
      ]);
    },
  );

  it("ignores surrounding whitespace when a saved acknowledgement ends", async () => {
    const { call, ack, forecast, writes } = await startSpeechOverlap("", " Checking ");
    emit(call.peer, { type: "turn.created", turn: forecast });
    emit(call.peer, { type: "output_transcript.added", item: { text: "Sunny" } });
    emit(call.peer, { type: "turn.done", turn: forecast });
    emit(call.peer, { type: "turn.done", turn: { ...ack, transcript: "Checking" } });
    await call.session.stop();
    expect(writes()).toEqual([
      ["Checking", undefined],
      ["Sunny", "weather"],
    ]);
  });

  it.each([7999, 8000, 8100])(
    "slices a late final at the original %i character boundary",
    async (size) => {
      const spoken = " Checking".padEnd(size, "x");
      const { call, ack, forecast, writes } = await startSpeechOverlap("", spoken);
      emit(call.peer, { type: "turn.created", turn: forecast });
      emit(call.peer, { type: "output_transcript.added", item: { text: "Sunny" } });
      emit(call.peer, { type: "turn.done", turn: forecast });
      emit(call.peer, { type: "turn.done", turn: { ...ack, transcript: spoken + " now." } });
      await call.session.stop();
      expect(writes().map(([text, id]) => [String(text).slice(0, 10), id])).toEqual([
        ["Checkingxx", undefined],
        ["Sunny", "weather"],
        ["now.", undefined],
      ]);
    },
  );

  it.each(["Checking now.", "  Checking now. "])(
    "writes just the new words of a late acknowledgement (%j)",
    async (transcript) => {
      const { call, ack, forecast, writes } = await startSpeechOverlap("", " Checking");
      emit(call.peer, { type: "turn.created", turn: forecast });
      emit(call.peer, { type: "output_transcript.added", item: { text: "Sunny" } });
      emit(call.peer, { type: "turn.done", turn: forecast });
      // An unresolved phrase first became visible when the forecast
      // closed. Its late completion must not move either existing row.
      const visible = call.entryStates().map(({ id, text }) => ({ id, text }));
      expect(visible.map(({ text }) => text.trim())).toEqual(["Sunny", "Checking"]);
      const late = { type: "turn.done", turn: { ...ack, transcript } };
      emit(call.peer, late);
      emit(call.peer, late);
      await call.session.stop();
      expect(writes()).toEqual([
        ["Checking", undefined],
        ["Sunny", "weather"],
        ["now.", undefined],
      ]);
      expect(call.entryStates()).toMatchObject([...visible, { text: "now.", isStreaming: false }]);
    },
  );

  it.each(["before", "during", "after"])(
    "saves a wholly deferred acknowledgement once when confirmed %s the forecast",
    async (phase) => {
      const { call, ack, forecast, writes } = await startSpeechOverlap("", "Checking.");
      const finish = () =>
        emit(call.peer, { type: "turn.done", turn: { ...ack, transcript: "Checking." } });
      if (phase === "before") {
        finish();
      }
      emit(call.peer, { type: "turn.created", turn: forecast });
      emit(call.peer, { type: "output_transcript.added", item: { text: "Sunny" } });
      if (phase === "during") {
        finish();
      }
      emit(call.peer, { type: "turn.done", turn: forecast });
      if (phase === "after") {
        finish();
      }
      await call.session.stop();
      expect(writes()).toEqual([
        ["Checking.", undefined],
        ["Sunny", "weather"],
      ]);
    },
  );

  it("does not replay the forecast on an acknowledgement with no words", async () => {
    const call = await start(undefined, "gpt-live-test");
    emit(call.peer, { type: "turn.created", turn: { role: "assistant", id: "ack" } });
    emit(call.peer, { type: "delegation.context.appended", delegation_item_id: "weather" });
    for (const text of ["Sunny", " ", "tomorrow."]) {
      emit(call.peer, { type: "output_transcript.added", item: { text } });
    }
    const turn = { role: "assistant", id: "forecast" };
    emit(call.peer, { type: "turn.created", turn: { ...turn, transcript: "Sunny tomorrow." } });
    emit(call.peer, { type: "turn.done", turn });
    await call.session.stop();
    expect(call.writes().map(({ params }) => [params.text, params.delegationItemId])).toEqual([
      ["Sunny tomorrow.", "weather"],
    ]);
  });

  it("drains unresolved words separately when stopped between an append and the next turn", async () => {
    const call = await start(undefined, "gpt-live-test");
    emit(call.peer, { type: "turn.created", turn: { role: "assistant", id: "ack" } });
    emit(call.peer, { type: "output_transcript.added", item: { text: "Let me check." } });
    emit(call.peer, { type: "delegation.context.appended", delegation_item_id: "weather" });
    emit(call.peer, { type: "output_transcript.added", item: { text: "Sunny" } });
    await call.session.stop();
    expect(call.writes().map(({ params }) => [params.text, params.delegationItemId])).toEqual([
      ["Let me check.", undefined],
      ["Sunny", undefined],
    ]);
    expect(call.requests.at(-1)?.method).toBe("talk.client.close");
  });

  it("waits for visible speech before claiming a pending readback and keeps interword spaces", async () => {
    const { call, itemId } = await startHoursReadback();
    emit(call.peer, { type: "output_transcript.added", item: { text: " " } });
    emit(call.peer, { type: "turn.done", turn: { role: "assistant" } });
    expect(call.entryStates()).toEqual([]);
    const turn = { role: "assistant", id: "hours" };
    emit(call.peer, { type: "turn.created", turn });
    for (const text of ["Open", " ", "today."]) {
      emit(call.peer, { type: "output_transcript.added", item: { text } });
    }
    emit(call.peer, { type: "turn.done", turn });
    await call.session.stop();
    expect(call.writes().map(({ params }) => [params.text, params.delegationItemId])).toEqual([
      ["Open today.", itemId],
    ]);
  });

  it.each(["created", "delta"])(
    "keeps the forecast after blank-only speech when its %s arrives first",
    async (first) => {
      const call = await start(undefined, "gpt-live-test");
      emit(call.peer, { type: "output_transcript.added", item: { text: " " } });
      emit(call.peer, { type: "delegation.context.appended", delegation_item_id: "weather" });
      const created = { type: "turn.created", turn: { role: "assistant", id: "forecast" } };
      if (first === "created") {
        emit(call.peer, created);
      }
      emit(call.peer, { type: "output_transcript.added", item: { text: "Sunny" } });
      if (first === "delta") {
        emit(call.peer, created);
      }
      emit(call.peer, {
        type: "turn.done",
        turn: { role: "assistant", transcript: "Sunny tomorrow." },
      });
      await call.session.stop();
      expect(call.writes().map(({ params }) => [params.text, params.delegationItemId])).toEqual([
        ["Sunny tomorrow.", "weather"],
      ]);
    },
  );

  it.each(["unnamed", "late ID", "late snapshot", "delta first", "named delta first"])(
    "separates an acknowledgement (%s) when a delegation precedes the forecast turn",
    async (phase) => {
      const call = await start(undefined, "gpt-live-test");
      emit(call.peer, { type: "output_transcript.added", item: { text: "Let me check" } });
      const firstId = call.entryStates()[0]?.id;
      if (phase === "late ID" || phase === "named delta first") {
        emit(call.peer, { type: "turn.created", turn: { role: "assistant", id: "ack" } });
      }
      emit(call.peer, { type: "delegation.context.appended", delegation_item_id: "weather" });
      if (phase === "late snapshot") {
        const ack = { role: "assistant", id: "ack", transcript: "Let me check" };
        emit(call.peer, { type: "turn.created", turn: ack });
        emit(call.peer, { type: "turn.done", turn: ack });
      }
      const turn = { role: "assistant", id: "forecast", transcript: "Sunny" };
      const deltaFirst = phase.endsWith("delta first");
      if (!deltaFirst) {
        emit(call.peer, { type: "turn.created", turn });
      }
      emit(call.peer, { type: "output_transcript.added", item: { text: "Sunny" } });
      if (deltaFirst) {
        expect(call.texts()).toEqual(["Let me check"]);
        emit(call.peer, { type: "turn.created", turn });
      }
      expect(call.entryStates()).toMatchObject([
        { id: firstId, text: "Let me check", isStreaming: false },
        { text: "Sunny", isStreaming: true },
      ]);
      emit(call.peer, { type: "turn.done", turn: { ...turn, transcript: "Sunny tomorrow." } });
      await call.session.stop();
      expect(call.writes().map(({ params }) => [params.text, params.delegationItemId])).toEqual([
        ["Let me check", undefined],
        ["Sunny tomorrow.", "weather"],
      ]);
    },
  );

  it("closes a spoken acknowledgement before the next named readback", async () => {
    const call = await start(undefined, "gpt-live-test");
    const ack = { id: "ack", role: "assistant" };
    const forecast = { id: "forecast", role: "assistant" };
    emit(call.peer, { type: "turn.created", turn: ack });
    emit(call.peer, { type: "output_transcript.added", item: { text: "Let me " } });
    emit(call.peer, { type: "output_transcript.added", item: { text: "check" } });
    const firstId = call.entryStates()[0]?.id;
    emit(call.peer, { type: "delegation.context.appended", delegation_item_id: "weather" });
    emit(call.peer, { type: "turn.created", turn: forecast });
    emit(call.peer, { type: "output_transcript.added", item: { text: "Sunny" } });
    expect(call.entryStates()).toMatchObject([
      { id: firstId, text: "Let me check", isStreaming: false },
      { text: "Sunny", isStreaming: true },
    ]);
    const late = { type: "turn.done", turn: { ...ack, transcript: "Let me check." } };
    emit(call.peer, late);
    emit(call.peer, { type: "output_transcript.added", item: { text: " today." } });
    expect(call.texts()).toEqual(["Let me check", "Sunny today."]);
    emit(call.peer, { type: "turn.done", turn: { ...forecast, transcript: "Sunny today." } });
    emit(call.peer, late);
    await call.session.stop();
    expect(call.writes().map(({ params }) => [params.text, params.delegationItemId])).toEqual([
      ["Let me check", undefined],
      ["Sunny today.", "weather"],
    ]);
  });

  it("settles a retired readback only once without disturbing the next turn", async () => {
    const { call, itemId } = await startHoursReadback();
    const speak = (id: string, text: string) => {
      emit(call.peer, { type: "turn.created", turn: { role: "assistant", id } });
      emit(call.peer, { type: "output_transcript.added", item: { text } });
    };
    const done = (id: string, transcript: string) =>
      emit(call.peer, { type: "turn.done", turn: { role: "assistant", id, transcript } });
    const append = (id: string) =>
      emit(call.peer, { type: "delegation.context.appended", delegation_item_id: id });

    speak("hours", "Open");
    append("weather");
    speak("forecast", "Sunny");
    done("hours", "Open on Sundays.");
    expect(call.entryStates()).toMatchObject([
      { text: "Open", isStreaming: false },
      { text: "Sunny", isStreaming: true },
    ]);
    speak("scores", "Two.");
    done("forecast", "Sunny tomorrow.");
    done("scores", "Two.");
    append("travel");
    done("hours", "Open on Sundays.");
    done("forecast", "Sunny tomorrow.");
    done("traffic", "Clear.");
    await call.session.stop();
    expect(call.writes().map(({ params }) => [params.text, params.delegationItemId])).toEqual([
      ["Open", itemId],
      ["Sunny", "weather"],
      ["Two.", undefined],
      ["Clear.", "travel"],
    ]);
  });

  it("saves the visible tail of a late final that supplied the first words", async () => {
    const { call } = await startHoursReadback();
    const turn = { id: "hours", role: "assistant" };
    emit(call.peer, { type: "turn.created", turn });
    emit(call.peer, { type: "turn.created", turn: { id: "forecast", role: "assistant" } });
    emit(call.peer, {
      type: "turn.done",
      turn: { ...turn, transcript: "a".repeat(8_000) + " Sunday." },
    });
    await call.session.stop();
    expect(call.texts()[0]).toMatch(/Sunday\.$/);
    expect(String(call.saved()[0]).slice(-7)).toBe("Sunday.");
    expect(call.saved()).toEqual(call.texts());
  });

  it("saves the first words of a retired readback through its original delivery", async () => {
    const { call, itemId, binding } = await startHoursReadback();
    const turn = { id: "hours", role: "assistant" };
    emit(call.peer, { type: "turn.created", turn });
    emit(call.peer, { type: "turn.created", turn: { id: "forecast", role: "assistant" } });
    emit(call.peer, { type: "output_transcript.added", item: { text: "Sunny." } });
    const done = { type: "turn.done", turn: { ...turn, transcript: "Open on Sundays." } };
    emit(call.peer, done);
    emit(call.peer, done);
    expect(call.transcripts.at(-1)).toMatchObject({
      text: done.turn.transcript,
      textMode: "standalone",
      delegationItemId: itemId,
      consultDelivery: binding,
    });
    expect(call.entryStates()[0]).toMatchObject({ text: "Sunny.", isStreaming: true });
    emit(call.peer, {
      type: "turn.done",
      turn: { id: "forecast", role: "assistant", transcript: "Sunny." },
    });
    await call.session.stop();
    expect(call.writes().map(({ params }) => [params.text, params.delegationItemId])).toEqual([
      [done.turn.transcript, itemId],
      ["Sunny.", undefined],
    ]);
  });

  it("saves an interruption before turn.created without reusing the retired binding", async () => {
    const { call, itemId, binding } = await startHoursReadback();
    emit(call.peer, { type: "output_transcript.added", item: { text: "Open" } });
    emit(call.peer, { type: "turn.created", turn: { role: "user", id: "stop" } });
    expect(call.transcripts.at(-1)).toMatchObject({
      text: "Open",
      final: true,
      delegationItemId: itemId,
      consultDelivery: binding,
    });
    emit(call.peer, { type: "delegation.context.appended", delegation_item_id: itemId });
    const next = { id: "next", role: "assistant" };
    emit(call.peer, { type: "turn.created", turn: next });
    emit(call.peer, { type: "output_transcript.added", item: { text: "Okay." } });
    emit(call.peer, {
      type: "turn.done",
      turn: { role: "assistant", id: "other", transcript: "Earlier." },
    });
    expect(call.entryStates()[1]).toMatchObject({ text: "Okay.", isStreaming: true });
    emit(call.peer, { type: "turn.done", turn: { ...next, transcript: "Okay." } });
    await call.session.stop();
    expect(call.writes().map(({ params }) => [params.text, params.delegationItemId])).toEqual([
      ["Open", itemId],
      ["Earlier.", undefined],
      ["Okay.", undefined],
    ]);
  });

  it.each([
    { created: true, transcript: "", boundary: "user" },
    { created: false, transcript: "", boundary: "user" },
    { created: false, transcript: "Corrected words.", boundary: "user" },
    { created: false, transcript: "Open until five.", boundary: "user" },
    { created: false, transcript: "Open until five.", boundary: "delegation" },
    { created: true, transcript: "Open until five.", boundary: "assistant" },
  ])(
    "retires an interrupted readback at the next $boundary after '$transcript' (turn.created=$created)",
    async ({ created, transcript, boundary }) => {
      const { call, itemId, binding } = await startHoursReadback();
      const append = (id: string) =>
        emit(call.peer, { type: "delegation.context.appended", delegation_item_id: id });
      emit(call.peer, { type: "output_transcript.added", item: { text: "Open" } });
      if (created) {
        emit(call.peer, { type: "turn.created", turn: { id: "old", role: "assistant" } });
      }
      const id = boundary === "assistant" ? "other" : "old";
      emit(call.peer, { type: "turn.done", turn: { id, role: "assistant", transcript } });
      expect(call.entryStates()[0]?.isStreaming).toBe(!created || id === "other");
      if (boundary === "delegation") {
        append(itemId);
        expect(call.entryStates()[0]?.isStreaming).toBe(true);
        append("item_next");
      } else if (boundary === "user") {
        emit(call.peer, { type: "turn.created", turn: { id: "user", role: "user" } });
      }
      if (boundary !== "assistant") {
        expect(call.entryStates()[0]?.isStreaming).toBe(false);
      }
      const turn = { id: "new", role: "assistant" };
      emit(call.peer, { type: "turn.created", turn });
      expect(call.entryStates()[0]).toMatchObject({
        text: "Open",
        isStreaming: false,
        transcriptId: expect.any(String),
      });
      expect(call.entryStates()[0]?.findConsultReply?.([], binding.runId)).toBeDefined();
      append(itemId);
      emit(call.peer, { type: "output_transcript.added", item: { text: "New reply." } });
      expect(call.entryStates().at(-1)?.text).toBe("New reply.");
      emit(call.peer, { type: "turn.done", turn: { ...turn, transcript: "New reply." } });
      await call.session.stop();
      expect(call.writes().map(({ params }) => [params.text, params.delegationItemId])).toEqual([
        ...(transcript ? [[transcript, undefined]] : []),
        ["Open", itemId],
        ["New reply.", boundary === "delegation" ? "item_next" : undefined],
      ]);
    },
  );

  it.each([
    { created: false, finalId: undefined, interrupted: true },
    { created: true, finalId: "turn_late" },
    { created: false, finalId: "turn_late" },
    { created: true, finalId: undefined },
  ])(
    "saves a late binding after the caption settles (start: $created, final ID: $finalId)",
    async ({ created, finalId, interrupted }) => {
      const call = await start(undefined, "gpt-live-test");
      const turn = { id: "turn_late", role: "assistant", transcript: "Open on Sundays." };
      const itemId = "item_late";
      emit(call.peer, { type: "delegation.context.appended", delegation_item_id: itemId });
      if (created) {
        emit(call.peer, { type: "turn.created", turn });
      }
      if (interrupted) {
        emit(call.peer, { type: "output_transcript.added", item: { text: turn.transcript } });
        emit(call.peer, { type: "turn.created", turn: { role: "user" } });
      } else {
        emit(call.peer, { type: "turn.done", turn: { ...turn, id: finalId } });
      }
      await waitForFast(() => expect(call.writes()).toHaveLength(1));
      expect(call.writes()[0]?.params).toMatchObject({
        text: turn.transcript,
        delegationItemId: itemId,
      });
      const binding = { runId: "consult-run", messageId: "consult-reply" };
      call.dispatch({
        event: "talk.event",
        payload: {
          voiceSessionId: "voice-1",
          talkEvent: {
            sessionId: "voice-1",
            type: "tool.result",
            itemId,
            final: true,
            payload: { name: "openclaw_agent_consult", result: binding },
          },
        },
      });
      const messages = [
        {
          role: "assistant",
          content: "Library hours",
          __openclaw: {
            id: binding.messageId,
            runId: binding.runId,
            spokenResponse: turn.transcript,
          },
        },
      ];
      expect(call.entryStates().at(-1)?.findConsultReply?.(messages)).toEqual({
        id: binding.messageId,
        hasSpeech: true,
      });
      expect(call.writes()).toHaveLength(1);
    },
  );

  it.each([
    { name: "finishes", ackDoneBeforeAppend: true },
    { name: "is still speaking", ackDoneBeforeAppend: false },
    { name: "starts with a delta alone", ackDoneBeforeAppend: false, deltaAck: true },
    {
      name: "finishes and the readback has no turn ID",
      ackDoneBeforeAppend: true,
      snapshotOnly: true,
    },
  ])(
    "tags the GPT Live turn after a delegation result when the acknowledgement $name",
    async ({ ackDoneBeforeAppend, snapshotOnly = false, deltaAck = false }) => {
      const call = await start(undefined, "gpt-live-1.1-codex");
      const runId = "consult-run-for-delegation";
      const binding = { runId, messageId: "consult-reply" };
      const turn = (
        phase: "created" | "done",
        id: string | undefined,
        role: "user" | "assistant",
        transcript: string,
      ) => emit(call.peer, { type: `turn.${phase}`, turn: { id, role, transcript } });
      const ack = "Sure, I\u2019ll check what\u2019s there.";
      const delivery =
        "I found five files: AGENTS, BOOTSTRAP, IDENTITY, SOUL, and USER, all Markdown files. There are also two hidden folders: .git and .openclaw.";
      const appendResult = (delegationItemId: string) =>
        emit(call.peer, {
          type: "delegation.context.appended",
          delegation_item_id: delegationItemId,
          start_ms: 13400,
          end_ms: 13600,
        });
      const events = createTalkEventSequencer({
        sessionId: "voice-1",
        mode: "realtime",
        transport: "webrtc",
        brain: "agent-consult",
        provider: "openai",
      });
      const bind = (
        itemId: string,
        { voiceSessionId = "voice-1", final: isFinal = true, name = "openclaw_agent_consult" } = {},
      ) =>
        call.dispatch({
          event: "talk.event",
          payload: {
            voiceSessionId,
            talkEvent: events.next({
              type: "tool.result",
              turnId: runId,
              itemId,
              final: isFinal,
              payload: { name, result: binding },
            }),
          },
        });
      turn("created", "turn_user", "user", " Can you");
      emit(call.peer, {
        type: "delegation.created",
        item: {
          id: "item_delegation",
          type: "delegation",
          content: [
            { type: "input_text", text: "Can you check what files are in your workspace folder" },
          ],
        },
        handoff_id: "handoff_1",
        target: "client",
      });
      turn("done", "turn_user", "user", " Can you check what files are in your workspace folder?");
      if (deltaAck) {
        emit(call.peer, { type: "output_transcript.added", item: { text: " Sure," } });
      } else {
        turn("created", "turn_ack", "assistant", " Sure, I\u2019ll");
      }
      call.onTalkEvent.mockClear();
      const announce = (voiceSessionId: string, name: string) =>
        call.dispatch({
          event: "talk.event",
          payload: {
            voiceSessionId,
            talkEvent: events.next({
              type: "tool.call",
              turnId: runId,
              final: false,
              payload: { name, runId },
            }),
          },
        });
      announce("voice-2", "openclaw_agent_consult");
      announce("voice-1", "describe_view");
      expect(call.onTalkEvent).not.toHaveBeenCalled();
      announce("voice-1", "openclaw_agent_consult");
      expect(call.onTalkEvent).toHaveBeenCalledExactlyOnceWith({
        type: "tool.call",
        name: "openclaw_agent_consult",
        runId,
      });
      expect(call.transcripts.at(-1)?.consultDelivery).toBeUndefined();
      if (ackDoneBeforeAppend) {
        turn("done", "turn_ack", "assistant", ` ${ack}`);
        bind("item_delegation");
        appendResult("item_delegation");
      } else {
        appendResult("item_delegation");
        turn("done", "turn_ack", "assistant", ` ${ack}`);
      }
      // As recorded, the delivery's first words arrive before its turn.created.
      emit(call.peer, { type: "output_transcript.added", item: { text: " I found" } });
      expect(call.transcripts.at(-1)?.consultDelivery).toEqual(
        ackDoneBeforeAppend ? binding : undefined,
      );
      if (!snapshotOnly) {
        turn("created", "turn_delivery", "assistant", " I found");
      }
      if (!ackDoneBeforeAppend) {
        bind("item_delegation");
      }
      emit(call.peer, { type: "output_transcript.added", item: { text: " five files" } });
      expect(call.transcripts.at(-1)?.consultDelivery).toEqual(binding);
      expect(call.onTalkEvent).toHaveBeenLastCalledWith({
        type: "tool.result",
        name: "openclaw_agent_consult",
        runId,
      });
      turn("done", snapshotOnly ? undefined : "turn_delivery", "assistant", ` ${delivery}`);
      expect(call.transcripts.at(-1)?.consultDelivery).toEqual(binding);
      turn("created", "turn_extra", "assistant", " More");
      turn("done", "turn_extra", "assistant", " More details?");
      expect(call.transcripts.at(-1)?.consultDelivery).toBeUndefined();
      bind("item_expired", { voiceSessionId: "other-voice-session" });
      bind("item_expired", { final: false });
      bind("item_expired", { name: "describe_view" });
      appendResult("item_expired");
      emit(call.peer, { type: "output_transcript.added", item: { text: " Could you" } });
      expect(call.transcripts.at(-1)?.consultDelivery).toBeUndefined();
      turn("created", "turn_repeat", "assistant", " Could you");
      turn("done", "turn_repeat", "assistant", " Could you repeat that?");
      bind("item_expired");
      appendResult("item_expired");
      appendResult("item_interrupted");
      turn("created", "turn_thanks", "user", " Thanks");
      call.onTalkEvent.mockClear();
      bind("item_interrupted");
      expect(call.onTalkEvent).toHaveBeenCalledExactlyOnceWith({
        type: "tool.result",
        name: "openclaw_agent_consult",
        runId,
      });
      turn("done", "turn_thanks", "user", " Thanks.");
      appendResult("item_interrupted");
      appendResult("x".repeat(513));
      turn("created", "turn_welcome", "assistant", " You\u2019re welcome.");
      turn("done", "turn_welcome", "assistant", " You\u2019re welcome.");

      await waitForFast(() => expect(call.writes()).toHaveLength(7));
      expect(call.writes().map(({ params }) => [params.text, params.delegationItemId])).toEqual([
        ["Can you check what files are in your workspace folder?", undefined],
        [ack, undefined],
        [delivery, "item_delegation"],
        ["More details?", undefined],
        ["Could you repeat that?", "item_expired"],
        ["Thanks.", undefined],
        ["You\u2019re welcome.", undefined],
      ]);
      expect(call.texts().map((text) => text.trim())).toContain("Could you repeat that?");
    },
  );

  it.each([
    {
      name: "repeated fragments",
      user: ["ha", "ha"],
      assistant: ["no", "no"],
      expected: ["haha", "nono"],
    },
    {
      name: "leading whitespace",
      user: [" ", "hel", "lo "],
      assistant: ["\n", "a", "a "],
      expected: [" hello ", "\naa "],
    },
  ])(
    "preserves public Live $name through the browser transcript pipeline",
    async ({ user, assistant, expected }) => {
      const transcripts: RealtimeTalkTranscript[] = [];
      const call = createCall((entry) => transcripts.push(entry));
      await call.session.start();
      const peer = requirePeer();
      for (let index = 0; index < user.length; index += 1) {
        emit(peer, {
          type: "session.input_transcript.delta",
          delta: user[index],
          start_ms: index * 100,
          end_ms: index * 100 + 100,
        });
        emit(peer, {
          type: "session.output_transcript.delta",
          delta: assistant[index],
          start_ms: index * 100,
          end_ms: index * 100 + 100,
        });
      }
      expect(call.entries()).toEqual([
        { role: "user", text: expected[0] },
        { role: "assistant", text: expected[1] },
      ]);
      expect(call.entryStates().every((entry) => entry.isStreaming)).toBe(true);
      expect(transcripts.every((entry) => !entry.final && entry.itemId === undefined)).toBe(true);
      expect(call.writes()).toEqual([]);
      void call.session.stop();
      await waitForFast(() => expect(call.requests.at(-1)?.method).toBe("talk.client.close"));
      expect(call.writes()).toEqual([]);
    },
  );

  it.each(["user", "assistant"] as const)(
    "replaces Codex %s caption fragments with their complete final snapshots",
    async (role) => {
      const call = await start();
      const deltaType = role === "user" ? "input_transcript.added" : "output_transcript.added";
      const utterances = [
        { fragments: [" Hello"], snapshot: " Hello" },
        {
          fragments: [" Please check", " the full sentence."],
          snapshot: " Please check the full sentence.",
        },
        { fragments: [" go", " go"], snapshot: " go go" },
        { fragments: ["Tomorrow morning."], snapshot: "Next week instead." },
      ];
      for (const [index, utterance] of utterances.entries()) {
        for (const text of utterance.fragments) {
          emit(call.peer, { type: deltaType, item: { text } });
        }
        emit(call.peer, {
          type: "turn.done",
          turn: { id: `turn-${index}`, role, transcript: utterance.snapshot },
        });
      }

      expect(call.entries()).toEqual(utterances.map(({ snapshot }) => ({ role, text: snapshot })));
      expect(call.entryStates().every((entry) => !entry.isStreaming)).toBe(true);
      await waitForFast(() => expect(call.writes()).toHaveLength(utterances.length));
      expect(call.writes().map(({ params }) => [params.role, params.text])).toEqual(
        utterances.map(({ snapshot }) => [role, snapshot.trim()]),
      );
    },
  );

  it("keeps interleaved Codex speaker captions open until their own final snapshot", async () => {
    const call = await start();
    for (const event of [
      { type: "input_transcript.added", item: { text: " Friday" } },
      { type: "output_transcript.added", item: { text: " I can check" } },
      { type: "turn.done", turn: { id: "user-1", role: "user", transcript: " Monday instead" } },
      { type: "input_transcript.added", item: { text: "And the weather?" } },
      { type: "output_transcript.added", item: { text: " that." } },
      {
        type: "turn.done",
        turn: { id: "assistant-1", role: "assistant", transcript: " I can check that." },
      },
      { type: "turn.done", turn: { id: "user-2", role: "user", transcript: "And the weather?" } },
    ]) {
      emit(call.peer, event);
    }

    expect(call.entries()).toEqual([
      { role: "user", text: " Monday instead" },
      { role: "assistant", text: " I can check that." },
      { role: "user", text: "And the weather?" },
    ]);
    await waitForFast(() => expect(call.writes()).toHaveLength(3));
    expect(call.writes().map(({ params }) => [params.role, params.text])).toEqual([
      ["user", "Monday instead"],
      ["assistant", "I can check that."],
      ["user", "And the weather?"],
    ]);
  });

  it.each(["ready", "stop", "replacement", "failure"])(
    "owns early provider items during SDP setup through %s",
    async (outcome) => {
      const setup = createDeferred();
      const setRemoteDescription = vi
        .spyOn(Peer.prototype, "setRemoteDescription")
        .mockImplementationOnce(() => setup.promise);
      const call = createCall();
      const starting = call.session.start();
      const settled = starting.catch((error: unknown) => error);
      await waitForFast(() => expect(setRemoteDescription).toHaveBeenCalled());
      const peer = requirePeer();
      item(peer, "early-answer", "assistant", "early-user");
      final(peer, "early-answer", "assistant", "answer during setup");
      item(peer, "early-user", "user", null);
      if (outcome === "ready") {
        setup.resolve();
        await starting;
        final(peer, "early-user", "user", "question after setup");
        await waitForFast(() => expect(call.writes()).toHaveLength(2));
        expect(call.saved()).toEqual(["question after setup", "answer during setup"]);
        void call.session.stop();
      } else {
        if (outcome === "failure") {
          setup.reject(new Error("SDP rejected"));
          expect(await settled).toEqual(new Error("SDP rejected"));
        } else {
          if (outcome === "replacement") {
            await call.session.start();
          } else {
            void call.session.stop();
          }
          setup.resolve();
          await starting;
        }
        await waitForFast(() => expect(call.writes()).toHaveLength(1));
        expect(call.writes()[0]?.params).toMatchObject({
          voiceSessionId: "voice-1",
          text: "answer during setup",
        });
        final(peer, "early-user", "user", "retired question");
        expect(call.writes()).toHaveLength(1);
      }
      await waitForFast(() =>
        expect(
          call.requests.filter(
            ({ method, params }) =>
              method === "talk.client.close" && params.voiceSessionId === "voice-1",
          ),
        ).toHaveLength(1),
      );
    },
  );

  it("streams immediately but persists a long utterance before its earlier-arriving reply", async () => {
    const call = await start();
    emit(call.peer, { type: "input_audio_buffer.speech_started", item_id: "u1" });
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(10_000);
    vi.useRealTimers();
    item(call.peer, "u1", "user", null);
    item(call.peer, "a1", "assistant", "u1");
    delta(call.peer, "a1", "answer");
    expect(call.entries()).toEqual([{ role: "assistant", text: "answer" }]);
    final(call.peer, "a1", "assistant", "answer");
    expect(call.writes()).toEqual([]);
    final(call.peer, "u1", "user", "a long question");
    await waitForFast(() => expect(call.writes()).toHaveLength(2));
    expect(call.writes().map(({ params }) => [params.role, params.text])).toEqual([
      ["user", "a long question"],
      ["assistant", "answer"],
    ]);
    expect(call.entries()).toEqual([
      { role: "user", text: "a long question" },
      { role: "assistant", text: "answer" },
    ]);
    void call.session.stop();
  });

  it("keeps overlapping turns and identical speech tied to their exact items", async () => {
    const call = await start();
    item(call.peer, "u1", "user", null);
    item(call.peer, "a1", "assistant", "u1");
    item(call.peer, "u2", "user", "a1");
    item(call.peer, "a2", "assistant", "u2");
    final(call.peer, "a2", "assistant", "second answer");
    final(call.peer, "u2", "user", "yes");
    final(call.peer, "a1", "assistant", "first answer");
    final(call.peer, "u1", "user", "yes");
    await waitForFast(() => expect(call.writes()).toHaveLength(4));
    expect(call.saved()).toEqual(["yes", "first answer", "yes", "second answer"]);
    expect(call.texts()).toEqual(["yes", "first answer", "yes", "second answer"]);
    void call.session.stop();
  });

  it.each(["speech", "non-speech"])(
    "connects an early successor through a late %s predecessor without delaying streaming",
    async (predecessor) => {
      const call = await start();
      item(call.peer, "a2", "assistant", "middle");
      delta(call.peer, "a2", "second answer");
      expect(call.close).not.toHaveBeenCalled();
      expect(call.entries()).toEqual([{ role: "assistant", text: "second answer" }]);
      final(call.peer, "a2", "assistant", "second answer");
      item(call.peer, "u1", "user", null);
      item(call.peer, "a1", "assistant", "u1");
      final(call.peer, "a1", "assistant", "first answer");
      final(call.peer, "u1", "user", "first question");
      await waitForFast(() => expect(call.writes()).toHaveLength(2));
      added(
        call.peer,
        "a1",
        predecessor === "speech"
          ? { id: "middle", type: "message", role: "user", content: [{ type: "input_audio" }] }
          : { id: "middle", type: "function_call_output" },
      );
      expect(call.texts()).toEqual(["first question", "first answer", "second answer"]);
      if (predecessor === "speech") {
        expect(call.writes()).toHaveLength(2);
        final(call.peer, "middle", "user", "second question");
      }
      const expected = [
        "first question",
        "first answer",
        ...(predecessor === "speech" ? ["second question"] : []),
        "second answer",
      ];
      await waitForFast(() => expect(call.saved()).toEqual(expected));
      expect(call.texts()).toEqual(expected);
      const persistedIds = new Map(
        call
          .writes()
          .map(({ params }) => [
            params.text,
            `voice:${String(params.voiceSessionId)}:${String(params.entryId)}`,
          ]),
      );
      expect(call.entryStates().map(({ text, transcriptId }) => [text, transcriptId])).toEqual(
        expected.map((text) => [text, persistedIds.get(text)]),
      );
      expect(call.close).not.toHaveBeenCalled();
    },
  );

  it("drains a known successor when its predecessor never arrives before stop", async () => {
    const call = await start();
    item(call.peer, "a2", "assistant", "a1");
    final(call.peer, "a2", "assistant", "next answer");
    item(call.peer, "a1", "assistant", "missing-user");
    final(call.peer, "a1", "assistant", "known answer");
    expect(call.close).not.toHaveBeenCalled();
    expect(call.writes()).toEqual([]);
    expect(call.texts()).toEqual(["next answer", "known answer"]);
    void call.session.stop();
    await waitForFast(() => expect(call.requests.at(-1)?.method).toBe("talk.client.close"));
    expect(call.saved()).toEqual(["known answer", "next answer"]);
    // The late order determines storage IDs without swapping captions already on screen.
    expect(call.entryStates().map(({ text, transcriptId }) => [text, transcriptId])).toEqual([
      ["next answer", "voice:voice-1:2"],
      ["known answer", "voice:voice-1:1"],
    ]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("unfinished transcript"));
    item(call.peer, "missing-user", "user", null);
    final(call.peer, "missing-user", "user", "too late");
    expect(call.writes()).toHaveLength(2);
    expect(call.requests.filter(({ method }) => method === "talk.client.close")).toHaveLength(1);
  });

  it("reports a failed predecessor save while its accepted successor still awaits ASR", async () => {
    const error = new Error("transcript store unavailable");
    const call = await start(error);
    call.request
      .mockRejectedValueOnce(error)
      .mockRejectedValueOnce(error)
      .mockRejectedValueOnce(error);
    vi.useFakeTimers();
    item(call.peer, "u2", "user", "u1");
    item(call.peer, "u1", "user", null);
    final(call.peer, "u1", "user", "first question");
    await vi.advanceTimersByTimeAsync(2_500);
    expect(call.onStatus).toHaveBeenLastCalledWith(
      "error",
      "Voice transcript could not be saved: transcript store unavailable",
    );
    expect(call.close).not.toHaveBeenCalled();
    vi.useRealTimers();
    final(call.peer, "u2", "user", "second question");
    void call.session.stop();
    await waitForFast(() => expect(call.requests.at(-1)?.method).toBe("talk.client.close"));
    expect(call.saved()).toEqual(["second question"]);
    expect(call.onStatus.mock.calls.filter(([status]) => status === "error")).toHaveLength(1);
  });

  it("keeps a consult flush bound to the accepted successor while its predecessor arrives", async () => {
    const call = await start();
    item(call.peer, "a1", "assistant", "u1");
    final(call.peer, "a1", "assistant", "answer");
    dispatchCompletedToolCall(call.peer, {
      responseId: null,
      itemId: null,
      itemStatus: null,
      callId: "consult-1",
      name: "openclaw_agent_consult",
      arguments: JSON.stringify({ question: "check status" }),
    });
    item(call.peer, "u1", "user", null);
    final(call.peer, "u1", "user", "question");
    await waitForFast(() =>
      expect(call.requests.some(({ method }) => method === "talk.client.toolCall")).toBe(true),
    );
    expect(
      call.requests
        .filter(({ method }) => method !== "talk.client.create")
        .map(({ method }) => method),
    ).toEqual(["talk.client.transcript", "talk.client.transcript", "talk.client.toolCall"]);
  });

  it.each(["failed", "empty"])(
    "settles %s ASR without inventing text or blocking its reply",
    async (outcome) => {
      const call = await start();
      item(call.peer, "u1", "user", null);
      item(call.peer, "a1", "assistant", "u1");
      final(call.peer, "a1", "assistant", "heard you");
      expect(call.writes()).toEqual([]);
      if (outcome === "failed") {
        emit(call.peer, {
          type: "conversation.item.input_audio_transcription.failed",
          item_id: "u1",
          error: { message: "speech decoder failed" },
        });
        expect(call.onStatus).toHaveBeenLastCalledWith("error", "speech decoder failed");
      } else {
        final(call.peer, "u1", "user", "");
      }
      await waitForFast(() => expect(call.writes()).toHaveLength(1));
      expect(call.writes()[0]?.params.text).toBe("heard you");
      expect(call.close).not.toHaveBeenCalled();
      item(call.peer, "u2", "user", "a1");
      final(call.peer, "u2", "user", "next question");
      await waitForFast(() => expect(call.writes()).toHaveLength(2));
      void call.session.stop();
    },
  );

  it("deduplicates commit announcements and follows non-speech conversation links", async () => {
    const call = await start();
    emit(call.peer, {
      type: "input_audio_buffer.committed",
      item_id: "u1",
      previous_item_id: null,
    });
    item(call.peer, "u1", "user", null);
    added(call.peer, "u1", { id: "tool", type: "function_call" });
    added(call.peer, "tool", { id: "tool-result", type: "function_call_output" });
    added(call.peer, "tool-result", {
      id: "control-text",
      type: "message",
      role: "user",
      content: [{ type: "input_text" }],
    });
    item(call.peer, "a1", "assistant", "control-text");
    final(call.peer, "a1", "assistant", "answer");
    final(call.peer, "u1", "user", "question");
    final(call.peer, "u1", "user", "duplicate must not replace question");
    await waitForFast(() => expect(call.writes()).toHaveLength(2));
    expect(call.writes().map(({ params }) => [params.entryId, params.text])).toEqual([
      ["1", "question"],
      ["2", "answer"],
    ]);
    expect(call.texts()).toEqual(["question", "answer"]);
  });

  it("releases an assistant item cancelled before it produced any text", async () => {
    const call = await start();
    item(call.peer, "u1", "user", null);
    item(call.peer, "cancelled-answer", "assistant", "u1");
    final(call.peer, "u1", "user", "first question");
    emit(call.peer, {
      type: "response.output_item.done",
      item: {
        id: "cancelled-answer",
        type: "message",
        role: "assistant",
        status: "incomplete",
        content: [],
      },
    });
    item(call.peer, "u2", "user", "cancelled-answer");
    final(call.peer, "u2", "user", "next question");
    await waitForFast(() => expect(call.writes()).toHaveLength(2));
    expect(call.saved()).toEqual(["first question", "next question"]);
  });

  it.each([null, "missing-root"])(
    "bounds pending items with predecessor %s and drains accepted finals on overflow",
    async (previous) => {
      const call = await start();
      item(call.peer, "u1", "user", previous);
      for (let index = 0; index < 40; index += 1) {
        item(call.peer, `a${index}`, "assistant", index === 0 ? "u1" : `a${index - 1}`);
        final(call.peer, `a${index}`, "assistant", `answer-${index}`);
      }
      expect(call.writes()).toEqual([]);
      item(call.peer, "overflow", "user", "a39");
      expect(call.onStatus).toHaveBeenLastCalledWith(
        "error",
        expect.stringContaining("could not keep up"),
      );
      await waitForFast(() => expect(call.requests.at(-1)?.method).toBe("talk.client.close"));
      expect(call.writes().map(({ params }) => params.text)).toEqual(
        Array.from({ length: 40 }, (_, index) => `answer-${index}`),
      );
      final(call.peer, "u1", "user", "too late");
      expect(call.writes()).toHaveLength(40);
    },
  );

  it("persists a keyed final before a consumer synchronously stops the call", async () => {
    const call = createCall((entry) => {
      if (entry.final) {
        void call.session.stop();
      }
    });
    await call.session.start();
    const peer = requirePeer();
    item(peer, "u1", "user", null);
    item(peer, "a1", "assistant", "u1");
    final(peer, "a1", "assistant", "known before callback");
    await waitForFast(() => expect(call.requests.at(-1)?.method).toBe("talk.client.close"));
    expect(call.saved()).toEqual(["known before callback"]);
    expect(call.requests.filter(({ method }) => method === "talk.client.close")).toHaveLength(1);
    final(peer, "u1", "user", "late after callback");
    expect(call.writes()).toHaveLength(1);
  });

  it("drains known finals before close when an earlier ASR item never finishes", async () => {
    const call = await start();
    item(call.peer, "u1", "user", null);
    item(call.peer, "a1", "assistant", "u1");
    final(call.peer, "a1", "assistant", "known answer");
    expect(call.writes()).toEqual([]);
    void call.session.stop();
    await waitForFast(() => expect(call.requests.at(-1)?.method).toBe("talk.client.close"));
    expect(
      call.requests
        .filter(({ method }) => method !== "talk.client.create")
        .map(({ method }) => method),
    ).toEqual(["talk.client.transcript", "talk.client.close"]);
    expect(call.writes()[0]?.params.text).toBe("known answer");
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("unfinished transcript"));
    final(call.peer, "u1", "user", "too late");
    expect(call.writes()).toHaveLength(1);
  });
});
