import { once } from "node:events";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import type { RealtimeVoiceBridge } from "openclaw/plugin-sdk/realtime-voice";
import { WebSocket } from "openclaw/plugin-sdk/websocket-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  makeCall as makeCallRecord,
  makeRealtimeProvider,
} from "./realtime-call-control.test-helpers.js";
import {
  callTool,
  expectToolResult,
  closeCallHarnessTransports,
  makeCallHarness,
  parseWebSocketMessage,
  resetContinuity,
  waitFor,
  waitForCalls,
} from "./realtime-handler.test-helpers.js";

afterEach(async () => {
  vi.useRealTimers();
  await closeCallHarnessTransports();
});

// Exercise real carrier frame ordering, optionally acknowledging every mark immediately.
function carrier(ws: WebSocket, autoAck = false) {
  const marks: string[] = [],
    clears: unknown[] = [],
    receivedAudio: number[] = [];
  const ack = (name: string) => ws.send(JSON.stringify({ event: "mark", mark: { name } }));
  ws.on("message", (data) => {
    const frame = parseWebSocketMessage(data);
    if (frame.event === "mark") {
      const { name } = frame.mark as { name: string };
      marks.push(name);
      if (autoAck) {
        ack(name);
      }
    } else if (frame.event === "clear") {
      clears.push(frame);
    } else if (frame.event === "media") {
      receivedAudio.push(Buffer.from((frame.media as { payload: string }).payload, "base64")[0]!);
    }
  });
  const sync = async () => {
    const pong = once(ws, "pong");
    ws.ping();
    await pong;
  };
  const sendCallerAudio = async (frames = 1) => {
    const payload = Buffer.alloc(160, 0x00).toString("base64");
    for (let i = 0; i < frames; i++) {
      ws.send(JSON.stringify({ event: "media", media: { payload } }));
    }
    await sync();
  };
  return { marks, clears, receivedAudio, ack, sync, sendCallerAudio };
}

describe("RealtimeCallHandler paced statements", () => {
  it("paces a long reading by completed responses and carrier playback acknowledgments", async () => {
    const text = "A synthetic sentence about markets and patient investing. ".repeat(360);
    const triggerGreeting = vi.fn<NonNullable<RealtimeVoiceBridge["triggerGreeting"]>>();
    const sendAudio = vi.fn<RealtimeVoiceBridge["sendAudio"]>();
    const fixture = makeCallHarness(
      { triggerGreeting, sendAudio, outputAudioMode: "response" },
      {
        call: makeCallRecord("CA-reading", { metadata: { initialMessage: text } }),
      },
    );
    const { ws, callbacks } = await fixture.start();
    const { marks, clears, ack, sendCallerAudio, sync } = carrier(ws);
    // No pre-audio mute: match the protection of an ordinary opening greeting.
    await sendCallerAudio();
    expect(sendAudio).toHaveBeenCalledOnce();
    callbacks.onReady?.();
    await sendCallerAudio();
    expect(sendAudio).toHaveBeenCalledTimes(2);
    sendAudio.mockClear();
    const preAudioClears = clears.length;
    const spoken: string[] = [];
    while (spoken.join("").length < text.length) {
      const count = spoken.length + 1;
      await waitForCalls(triggerGreeting, count);
      const prompt = triggerGreeting.mock.calls.at(-1)?.[0] ?? "";
      expect(prompt.length).toBeLessThan(2_000);
      const passage = JSON.parse(prompt.slice(prompt.lastIndexOf("Answer: ") + 8)) as string;
      expect(passage.length).toBeLessThanOrEqual(481);
      expect(passage.trimEnd()).toMatch(/[.!?]$/u);
      spoken.push(passage);
      callbacks.onEvent?.({ direction: "server", type: "response.created" });
      if (count > 1) {
        await sendCallerAudio();
        expect(sendAudio).not.toHaveBeenCalled();
      }
      callbacks.onAudio(Buffer.alloc(160, 0x80));
      callbacks.onEvent?.({ direction: "server", type: "input_audio_buffer.speech_started" });
      callbacks.onClearAudio("barge-in");
      callbacks.onResponseDone?.({ status: "completed" });
      await waitFor(() => expect(marks).toHaveLength(count));
      callbacks.onEvent?.({ direction: "server", type: "input_audio_buffer.speech_started" });
      callbacks.onClearAudio("barge-in");
      await sendCallerAudio();
      expect(sendAudio).not.toHaveBeenCalled();
      // Generation completion and media writes are not proof of carrier playback.
      expect(triggerGreeting).toHaveBeenCalledTimes(count);
      ack(marks[count - 1]!);
    }
    // A transport round-trip proves the final acknowledgment was handled.
    await sync();
    expect(clears).toHaveLength(preAudioClears);
    await sendCallerAudio();
    expect(sendAudio).toHaveBeenCalledTimes(1);
    // Protection ends with the final carrier acknowledgment, not the session.
    callbacks.onAudio(Buffer.alloc(8_000, 0x80));
    callbacks.onClearAudio("barge-in");
    await waitFor(() => expect(clears).toHaveLength(preAudioClears + 1));
    expect(spoken.join("")).toBe(text);
    expect(triggerGreeting).toHaveBeenCalledTimes(spoken.length);
    expect(fixture.endCall).not.toHaveBeenCalled();
    expect(ws.readyState).toBe(WebSocket.OPEN);
  });

  it("answers an interruption, waits for explicit continuation, finishes, then stops a second statement", async () => {
    const triggerGreeting = vi.fn<NonNullable<RealtimeVoiceBridge["triggerGreeting"]>>();
    const submitToolResult = vi.fn<RealtimeVoiceBridge["submitToolResult"]>();
    const fixture = makeCallHarness({
      triggerGreeting,
      submitToolResult,
      handlesInputAudioBargeIn: true,
    });
    const text =
      "Opening. ".repeat(53) + "The market passage. ".repeat(24) + "Eight green lanterns.";
    const { ws, callbacks } = await fixture.start();
    const { marks, clears, receivedAudio, ack, sync } = carrier(ws);
    const response = (id: string, frame = 0x80) => {
      callbacks.onEvent?.({ direction: "server", type: "response.created", responseId: id });
      callbacks.onAudio(Buffer.alloc(160, frame));
      callbacks.onResponseDone?.({ status: "completed", responseId: id });
    };
    const control = (action: string, replacement?: string) =>
      callTool(callbacks, action, "openclaw_statement", { action, text: replacement });
    callbacks.onReady?.();
    expect(fixture.handler.speak(fixture.call.callId, text, text)).toEqual({ success: true });
    response("first");
    await waitFor(() => expect(marks).toHaveLength(1));
    ack(marks[0]!);
    await waitForCalls(triggerGreeting, 2);
    const interrupted = triggerGreeting.mock.calls[1]?.[0];
    response("second");
    await waitFor(() => expect(marks).toHaveLength(2));
    callbacks.onEvent?.({ direction: "server", type: "input_audio_buffer.speech_started" });
    callbacks.onClearAudio("barge-in");
    await waitFor(() => expect(clears).toHaveLength(1));
    callbacks.onTranscript?.("user", "Go ahead", false);
    callbacks.onTranscript?.("user", "Go ahead and tell me the weather tomorrow.", true);
    // A model can mistakenly request resume instead of answering the question.
    control("resume");
    await expectToolResult(
      submitToolResult,
      "resume",
      expect.objectContaining({ reading: "paused" }),
      true,
    );
    callbacks.onTranscript?.("assistant", "Rain in this fictional forecast.", true);
    response("answer", 0x96);
    await waitFor(() => expect(receivedAudio).toContain(0x96));
    ack(marks[1]!); // Twilio can return a cleared mark; it must not skip the interrupted passage.
    // A model cannot replace the host's retained statement by recursively invoking start.
    control("start", "A recursive replacement. ".repeat(40));
    await expectToolResult(
      submitToolResult,
      "start",
      expect.objectContaining({ error: expect.any(String) }),
      true,
    );
    expect(triggerGreeting).toHaveBeenCalledTimes(2);
    callbacks.onEvent?.({ direction: "server", type: "input_audio_buffer.speech_started" });
    callbacks.onClearAudio("barge-in");
    control("resume"); // The function call can arrive before final ASR.
    callbacks.onTranscript?.("user", "Please pick up", false);
    await sync();
    expect(marks).toHaveLength(2);
    callbacks.onTranscript?.("user", "Please pick up where you left off.", true);
    await waitFor(() => expect(marks).toHaveLength(3));
    expect(triggerGreeting).toHaveBeenCalledTimes(2); // Wait for the answer's playback.
    ack(marks[2]!);
    await waitForCalls(triggerGreeting, 3);
    expect(triggerGreeting.mock.calls[2]?.[0]).toBe(interrupted);
    response("resumed");
    await waitFor(() => expect(marks).toHaveLength(4));
    ack(marks[3]!);
    await waitForCalls(triggerGreeting, 4);
    expect(triggerGreeting.mock.calls[3]?.[0]).toContain("Eight green lanterns.");
    response("ending");
    await waitFor(() => expect(marks).toHaveLength(5));
    ack(marks[4]!);
    await sync();
    const later = "A second host supplied statement. ".repeat(40);
    expect(fixture.handler.speak(fixture.call.callId, later, later)).toEqual({ success: true });
    await waitForCalls(triggerGreeting, 5);
    response("later");
    await waitFor(() => expect(marks).toHaveLength(6));
    callbacks.onEvent?.({ direction: "server", type: "input_audio_buffer.speech_started" });
    callbacks.onClearAudio("barge-in");
    callbacks.onTranscript?.("user", "Stop the statement entirely.", true);
    control("stop");
    await expectToolResult(submitToolResult, "stop", { stopped: true });
    ack(marks[5]!);
    control("resume");
    await expectToolResult(
      submitToolResult,
      "resume",
      expect.objectContaining({ error: expect.any(String) }),
      true,
    );
    callbacks.onTranscript?.("user", "Are you still there?", true);
    callbacks.onTranscript?.("assistant", "Yes, I am here.", true);
    response("still-here", 0x94);
    await waitFor(() => expect(receivedAudio).toContain(0x94));
    expect(triggerGreeting).toHaveBeenCalledTimes(5);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    expect(fixture.endCall).not.toHaveBeenCalled();
  });

  it.each(["provider", "local"])(
    "keeps pacing when %s speech interruption is disabled",
    async (source) => {
      const triggerGreeting = vi.fn<NonNullable<RealtimeVoiceBridge["triggerGreeting"]>>();
      const { call, handler, start } = makeCallHarness(
        { triggerGreeting, handlesInputAudioBargeIn: source === "provider" },
        { deps: { providerConfig: { interruptResponseOnInputAudio: false } } },
      );
      const { ws, callbacks } = await start();
      const wire = carrier(ws, true);
      const text = "A paced passage. ".repeat(28) + "Now the final sentence.";
      handler.speak(call.callId, text, text);
      callbacks.onEvent?.({ direction: "server", type: "response.created", responseId: "one" });
      callbacks.onAudio(Buffer.alloc(160, 0x80));
      if (source === "provider") {
        callbacks.onEvent?.({ direction: "server", type: "input_audio_buffer.speech_started" });
      } else {
        await wire.sendCallerAudio(4);
      }
      callbacks.onResponseDone?.({ status: "completed", responseId: "one" });
      await waitForCalls(triggerGreeting, 2);
      expect(triggerGreeting.mock.calls[1]?.[0]).toContain("Now the final sentence.");
    },
  );

  it.each(["before", "during"])(
    "resumes %s the forced consult without losing the next passage",
    async (when) => {
      const triggerGreeting = vi.fn<NonNullable<RealtimeVoiceBridge["triggerGreeting"]>>();
      const sendUserMessage = vi.fn();
      const { call, handler, start } = makeCallHarness(
        { triggerGreeting, sendUserMessage, handlesInputAudioBargeIn: true },
        { config: { consultPolicy: "always" } },
      );
      const { ws, callbacks } = await start();
      carrier(ws, true);
      const text = "A paced passage. ".repeat(28) + "Now the final sentence.";
      handler.speak(call.callId, text, text);
      const speak = (words: string) => {
        callbacks.onEvent?.({ direction: "server", type: "input_audio_buffer.speech_started" });
        callbacks.onTranscript?.("user", words, true);
      };
      const fallback = createDeferred<{ text: string }>();
      const consult = vi
        .fn(() => fallback.promise)
        .mockResolvedValueOnce({ text: "Rain tomorrow." });
      handler.registerToolHandler("openclaw_agent_consult", consult);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      speak("What is the weather tomorrow?");
      await vi.advanceTimersByTimeAsync(200);
      expect(sendUserMessage).toHaveBeenCalledWith(expect.stringContaining("Rain tomorrow."));
      speak("Go ahead.");
      await vi.advanceTimersByTimeAsync(when === "during" ? 200 : 0);
      callTool(callbacks, "go", "openclaw_statement", { action: "resume" });
      await waitForCalls(triggerGreeting, 2);
      expect(triggerGreeting.mock.calls[1]).toEqual(triggerGreeting.mock.calls[0]);
      fallback.resolve({ text: "Consult result for the playback command." });
      // Cross the fallback delay; a pending or late result must not clear the resumed passage.
      await vi.advanceTimersByTimeAsync(250);
      vi.useRealTimers();
      callbacks.onEvent?.({ direction: "server", type: "response.created", responseId: "resumed" });
      callbacks.onResponseDone?.({ status: "completed", responseId: "resumed" });
      await waitForCalls(triggerGreeting, 3);
      expect(triggerGreeting.mock.calls[2]?.[0]).toContain("Now the final sentence.");
      expect(consult).toHaveBeenCalledTimes(when === "during" ? 2 : 1);
      expect(sendUserMessage).toHaveBeenCalledOnce();
    },
  );

  it.each(["reset", "failed", "closed"] as const)(
    "does not resume a long reading after %s and a late playback acknowledgment",
    async (reason) => {
      const triggerGreeting = vi.fn<NonNullable<RealtimeVoiceBridge["triggerGreeting"]>>();
      const fixture = makeCallHarness(
        { triggerGreeting, outputAudioMode: "response" },
        {
          call: makeCallRecord("CA-reading-cancel", {
            metadata: { initialMessage: "A long synthetic passage. ".repeat(60) },
          }),
        },
      );
      const { ws, callbacks } = await fixture.start();
      const { marks, ack, sync } = carrier(ws);
      callbacks.onReady?.();
      callbacks.onEvent?.({ direction: "server", type: "response.created" });
      callbacks.onAudio(Buffer.alloc(160, 0x80));
      if (reason === "failed") {
        callbacks.onResponseDone?.({ status: "failed", message: "generation failed" });
        // A later unrelated completed response must not resurrect the reading.
        callbacks.onResponseDone?.({ status: "completed" });
      } else {
        callbacks.onResponseDone?.({ status: "completed" });
        await waitFor(() => expect(marks).toHaveLength(1));
        if (reason === "reset") {
          resetContinuity(callbacks);
        }
        if (reason === "closed") {
          await fixture.handler.close();
        }
        if (ws.readyState === WebSocket.OPEN) {
          ack(marks[0]!);
        }
      }
      if (reason !== "closed" && ws.readyState === WebSocket.OPEN) {
        await sync();
      }
      expect(triggerGreeting).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["short", "continuous"] as const)("preserves the %s opening path", async (kind) => {
    const text =
      kind === "short" ? "Hello there." : "An unsegmented continuous opening. ".repeat(60);
    const triggerGreeting = vi.fn<NonNullable<RealtimeVoiceBridge["triggerGreeting"]>>();
    const fixture = makeCallHarness(
      { triggerGreeting, outputAudioMode: kind === "continuous" ? "continuous" : "response" },
      {
        call: makeCallRecord("CA-reading-unchanged", { metadata: { initialMessage: text } }),
        deps:
          kind === "continuous"
            ? {
                realtimeProvider: makeRealtimeProvider(vi.fn(), { id: "continuous-provider" }),
              }
            : undefined,
      },
    );
    const { callbacks } = await fixture.start();
    if (kind === "continuous") {
      expect(callbacks.tools?.some((tool) => tool.name === "openclaw_statement")).toBe(false);
    }
    callbacks.onReady?.();
    expect(triggerGreeting).toHaveBeenCalledTimes(1);
    expect(triggerGreeting.mock.calls[0]?.[0]).toContain(text.trim());
    callbacks.onResponseDone?.({ status: "completed" });
    expect(triggerGreeting).toHaveBeenCalledTimes(1);
  });
});
