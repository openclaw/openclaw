import { once } from "node:events";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type {
  RealtimeVoiceBridge,
  RealtimeVoiceBridgeCreateRequest as BridgeRequest,
} from "openclaw/plugin-sdk/realtime-voice";
import { rawDataToString } from "openclaw/plugin-sdk/webhook-ingress";
import { expect, it, onTestFinished, vi } from "vitest";
import { WebSocket } from "ws";
import type { CallRecord } from "../types.js";
import { connectWs, startUpgradeWsServer, waitForClose } from "../websocket-test-support.js";
import { makeBridge, makeCall, makeHandler } from "./realtime-call-control.test-helpers.js";
import type { RealtimeCallHandler } from "./realtime-handler.js";
import { sendCarrierStart } from "./realtime-handler.lifecycle.test-helpers.js";

async function openCall(call: CallRecord, handler: RealtimeCallHandler) {
  const stream = handler.issueStreamSession({
    providerName: "twilio",
    callId: expectDefined(call.providerCallId, "test call provider ID"),
    direction: call.direction,
  });
  const server = await startUpgradeWsServer({
    urlPath: new URL(stream.streamUrl).pathname,
    onUpgrade: (request, socket, head) => handler.handleWebSocketUpgrade(request, socket, head),
  });
  const ws = await connectWs(server.url);
  const marks: string[] = [];
  const receivedAudio: Buffer[] = [];
  ws.on("message", (data) => {
    const frame = JSON.parse(rawDataToString(data)) as {
      event?: string;
      mark?: { name?: string };
      media?: { payload?: string };
    };
    if (frame.event === "mark" && frame.mark?.name) {
      marks.push(frame.mark.name);
    }
    if (frame.event === "media" && frame.media?.payload) {
      receivedAudio.push(Buffer.from(frame.media.payload, "base64"));
    }
  });
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  sendCarrierStart(ws, `MZ-${call.providerCallId}`, call.providerCallId);
  onTestFinished(async () => {
    vi.useRealTimers();
    if (ws.readyState !== WebSocket.CLOSED && ws.readyState !== WebSocket.CLOSING) {
      const closed = waitForClose(ws);
      ws.close();
      await closed;
    }
    await handler.close();
    await server.close();
  });
  return {
    server,
    ws,
    receivedAudio,
    acknowledgePlayback: async () => {
      await flushCarrier(ws);
      for (const name of marks.splice(0)) {
        ws.send(JSON.stringify({ event: "mark", mark: { name } }));
      }
      await flushCarrier(ws);
    },
  };
}
async function connectCall(
  providerCallId: string,
  options: Omit<Parameters<typeof makeHandler>[0], "call" | "createBridge"> & {
    call?: CallRecord;
    bridge?: Partial<RealtimeVoiceBridge>;
  } = {},
) {
  const call = options.call ?? makeCall(providerCallId);
  let created = createDeferred<BridgeRequest>();
  const triggerGreeting = vi.fn<NonNullable<RealtimeVoiceBridge["triggerGreeting"]>>();
  const createBridge = (request: BridgeRequest) => {
    triggerGreeting.mockImplementation((_instructions, playback) => {
      playback?.onDispatch("requested");
      if (
        options.bridge?.announcesResponseStart !== false &&
        options.bridge?.outputAudioMode !== "continuous"
      ) {
        request.onEvent?.({ direction: "client", type: "response.create" });
      }
    });
    created.resolve(request);
    return makeBridge({ triggerGreeting, ...options.bridge });
  };
  const fixture = makeHandler({ ...options, call, createBridge });
  async function connectStream(now = Date.now()) {
    const connection = await openCall(call, fixture.handler);
    vi.useFakeTimers({ now });
    const request = await created.promise;
    await flushCarrier(connection.ws);
    return { ...connection, request };
  }
  const replaceStream = () => {
    const now = Date.now();
    vi.useRealTimers();
    created = createDeferred<BridgeRequest>();
    return connectStream(now);
  };
  return { ...fixture, ...(await connectStream()), call, triggerGreeting, replaceStream };
}
async function flushCarrier(ws: WebSocket) {
  const pong = once(ws, "pong");
  ws.ping();
  await pong;
}
async function sendFrames(ws: WebSocket, count: number, byte = 0x00) {
  for (let i = 0; i < count; i++) {
    ws.send(
      JSON.stringify({
        event: "media",
        media: { payload: Buffer.alloc(160, byte).toString("base64") },
      }),
    );
  }
  await flushCarrier(ws);
}
const opening = "Buenas tardes. ¿A qué hora cierran hoy?";
const outbound = (metadata: CallRecord["metadata"]) =>
  makeCall("CA-outbound", { direction: "outbound", metadata });
const twoPassages = "A short sentence. ".repeat(26) + "One last sentence.";

function completePassage(request: BridgeRequest, id: string) {
  request.onEvent?.({ direction: "server", type: "response.created", responseId: id });
  request.onAudio(Buffer.alloc(160, 0x80));
  request.onResponseDone?.({ status: "completed", responseId: id });
}

it("plays 180 seconds generated at 4x speed without losing or duplicating audio", async () => {
  const text = "word ".repeat(1800);
  const audio = Buffer.alloc(text.length * 160);
  for (let frame = 0; frame < text.length; frame++) {
    audio.writeUInt32LE(frame, frame * 160);
  }
  const { request, triggerGreeting, acknowledgePlayback, receivedAudio, ws } = await connectCall(
    "CA-reading",
    { call: makeCall("CA-reading", { metadata: { initialMessage: text } }) },
  );
  request.onReady?.();
  let offset = 0;
  for (let index = 0; offset < text.length; index++) {
    const prompt = expectDefined(triggerGreeting.mock.calls[index]?.[0], "passage request");
    const answer = expectDefined(prompt.split("Answer: ").at(1), "prepared passage");
    const passage: string = JSON.parse(answer);
    expect(passage.length).toBeGreaterThan(0);
    expect(passage).toBe(text.slice(offset, offset + passage.length));
    const responseId = String(index);
    request.onEvent?.({ direction: "server", type: "response.created", responseId });
    const end = offset + passage.length;
    while (offset < end) {
      const next = Math.min(end, offset + 50);
      request.onAudio(audio.subarray(offset * 160, next * 160), { itemId: responseId });
      offset = next;
      await vi.advanceTimersByTimeAsync(250);
    }
    request.onResponseDone?.({ status: "completed", responseId });
    await vi.advanceTimersByTimeAsync(passage.length * 20 + 500);
    await sendFrames(ws, 1, 0xff);
    expect(triggerGreeting).toHaveBeenCalledTimes(index + 1);
    await acknowledgePlayback();
  }
  expect(Buffer.concat(receivedAudio).equals(audio)).toBe(true);
  expect(ws.readyState).toBe(WebSocket.OPEN);
});

it("protects an opening from its first audio through the final carrier mark", async () => {
  const sendAudio = vi.fn();
  const { request, triggerGreeting, acknowledgePlayback, ws } = await connectCall("CA-opening", {
    call: makeCall("CA-opening", { metadata: { initialMessage: twoPassages } }),
    bridge: { sendAudio },
    idleHangupMs: 1_000,
  });
  request.onReady?.();
  await sendFrames(ws, 4);
  expect(sendAudio).toHaveBeenCalledTimes(4);
  completePassage(request, "first");
  await vi.advanceTimersByTimeAsync(1_500);
  request.onClearAudio("barge-in");
  await sendFrames(ws, 4);
  expect(triggerGreeting).toHaveBeenCalledTimes(1);
  await acknowledgePlayback();
  expect(triggerGreeting.mock.calls[1]?.[0]).toContain("One last sentence.");
  await sendFrames(ws, 4);
  completePassage(request, "last");
  await sendFrames(ws, 4);
  expect(sendAudio).toHaveBeenCalledTimes(4);
  await acknowledgePlayback();
  await sendFrames(ws, 1);
  expect(sendAudio).toHaveBeenCalledTimes(5);
  expect(triggerGreeting).toHaveBeenCalledTimes(2);
});

it.each(["opening", "statement"])(
  "allows carrier playback longer than the lost-mark timeout for a long %s",
  async (kind) => {
    const { call, handler, request, ws, triggerGreeting, acknowledgePlayback } = await connectCall(
      "CA-buffer",
      kind === "opening"
        ? { call: makeCall("CA-buffer", { metadata: { initialMessage: twoPassages } }) }
        : {},
    );
    request.onReady?.();
    if (kind === "statement") {
      handler.speak(call.callId, twoPassages, "statement");
    }
    request.onEvent?.({ direction: "server", type: "response.created", responseId: "first" });
    for (let i = 0; i < 700; i++) {
      request.onAudio(Buffer.alloc(800, 0x80));
      await vi.advanceTimersByTimeAsync(25);
    }
    request.onResponseDone?.({ status: "completed", responseId: "first" });
    for (let i = 0; i < 4; i++) {
      await sendFrames(ws, 1, 0xff);
      await vi.advanceTimersByTimeAsync(13_200);
    }
    expect(triggerGreeting).toHaveBeenCalledOnce();
    await acknowledgePlayback();
    expect(triggerGreeting.mock.calls[1]?.[0]).toContain("One last sentence.");
  },
);

it("uses the passage outcome even if an automatic reply takes over the talk turn", async () => {
  const { handler, call, request, triggerGreeting, acknowledgePlayback } =
    await connectCall("CA-other");
  request.onReady?.();
  handler.speak(call.callId, twoPassages, "statement");
  request.onEvent?.({ direction: "server", type: "response.created", responseId: "passage" });
  request.onAudio(Buffer.alloc(160, 0x80));
  request.onEvent?.({ direction: "server", type: "response.created", responseId: "other" });
  for (const responseId of ["passage", "other"]) {
    request.onResponseDone?.({ status: "completed", responseId });
    request.onEvent?.({
      direction: "server",
      type: "response.done",
      responseId,
      responseStatus: "completed",
    });
  }
  await acknowledgePlayback();
  expect(triggerGreeting.mock.calls[1]?.[0]).toContain("One last sentence.");
});

it("does not advance a silent passage using audio from a different response", async () => {
  const { handler, call, request, triggerGreeting, acknowledgePlayback } =
    await connectCall("CA-silent");
  request.onReady?.();
  handler.speak(call.callId, twoPassages, "statement");
  request.onEvent?.({ direction: "server", type: "response.created", responseId: "passage" });
  request.onAudio(Buffer.alloc(160, 0x80), { itemId: "other", responseId: "automatic" });
  request.onResponseDone?.({ status: "completed", responseId: "passage" });
  await acknowledgePlayback();
  expect(triggerGreeting).toHaveBeenCalledOnce();
});

it("releases caller input without skipping ahead if the carrier loses the opening mark", async () => {
  const sendAudio = vi.fn();
  const { request, ws, triggerGreeting, acknowledgePlayback } = await connectCall("CA-mark", {
    call: makeCall("CA-mark", { metadata: { initialMessage: twoPassages } }),
    bridge: { sendAudio },
  });
  request.onReady?.();
  completePassage(request, "first");
  for (let i = 0; i < 3; i++) {
    await vi.advanceTimersByTimeAsync(16_000);
    await sendFrames(ws, 1, 0xff);
  }
  expect(sendAudio).toHaveBeenCalledOnce();
  await acknowledgePlayback();
  expect(triggerGreeting).toHaveBeenCalledTimes(1);
});

it.each(["short", "continuous", "native", "steering"])(
  "preserves the %s speech path",
  async (kind) => {
    const { handler, call, request, triggerGreeting } = await connectCall("CA-preserved", {
      bridge: { outputAudioMode: kind === "continuous" ? "continuous" : "response" },
      nativeConsult: kind === "native",
    });
    request.onReady?.();
    const text = kind === "short" ? "Hello there." : twoPassages;
    handler.speak(call.callId, text, kind === "steering" ? "prompt" : "statement");
    expect(triggerGreeting.mock.calls).toEqual([[text]]);
  },
);

it.each(["local", "provider", "reset", "failure", "replacement"])(
  "discards unfinished mid-call speech after %s even if the carrier returns a late mark",
  async (reason) => {
    const { call, handler, request, triggerGreeting, acknowledgePlayback, ws } = await connectCall(
      "CA-interrupt",
      { bridge: { handlesInputAudioBargeIn: reason === "provider" } },
    );
    request.onReady?.();
    expect(handler.speak(call.callId, twoPassages, "statement")).toEqual({ success: true });
    expect(triggerGreeting.mock.calls[0]?.[0]).not.toContain("One last sentence.");
    if (reason === "failure") {
      request.onEvent?.({ direction: "server", type: "response.created", responseId: "failed" });
      request.onResponseDone?.({ status: "failed", responseId: "failed", message: "failed" });
    } else {
      completePassage(request, "first");
      if (reason === "provider") {
        request.onEvent?.({ direction: "server", type: "input_audio_buffer.speech_started" });
        request.onClearAudio("barge-in");
      } else if (reason === "local") {
        await sendFrames(ws, 4);
      } else if (reason === "reset") {
        request.onEvent?.({ direction: "client", type: "session.continuity.reset" });
      } else {
        handler.speak(call.callId, "New request");
      }
    }
    await acknowledgePlayback();
    completePassage(request, "unrelated");
    await acknowledgePlayback();
    expect(triggerGreeting).toHaveBeenCalledTimes(reason === "replacement" ? 2 : 1);
    expect(ws.readyState).toBe(WebSocket.OPEN);
  },
);

it.each(["provider", "local"])(
  "keeps later speech playing when %s interruption is disabled",
  async (source) => {
    const { call, handler, request, triggerGreeting, acknowledgePlayback, ws } = await connectCall(
      "CA-uninterrupted",
      {
        bridge: { handlesInputAudioBargeIn: source === "provider" },
        interruptResponseOnInputAudio: false,
      },
    );
    request.onReady?.();
    handler.speak(call.callId, twoPassages, "statement");
    completePassage(request, "first");
    request.onEvent?.({ direction: "server", type: "input_audio_buffer.speech_started" });
    await sendFrames(ws, 4);
    await acknowledgePlayback();
    expect(triggerGreeting.mock.calls[1]?.[0]).toContain("One last sentence.");
  },
);

it("releases a protected opening when the next create is rejected before response.created", async () => {
  const sendAudio = vi.fn();
  const { request, ws, triggerGreeting, acknowledgePlayback } = await connectCall("CA-rejected", {
    call: makeCall("CA-rejected", { metadata: { initialMessage: twoPassages } }),
    bridge: { sendAudio },
  });
  request.onReady?.();
  completePassage(request, "first");
  await acknowledgePlayback();
  expect(triggerGreeting).toHaveBeenCalledTimes(2);
  request.onResponseDone?.({ status: "failed", message: "create rejected" });
  await sendFrames(ws, 1);
  expect(sendAudio).toHaveBeenCalledOnce();
});

it("keeps the partial opening protected until playback drains without requesting more", async () => {
  const sendAudio = vi.fn();
  const { request, ws, triggerGreeting, acknowledgePlayback } = await connectCall("CA-partial", {
    call: makeCall("CA-partial", { metadata: { initialMessage: twoPassages } }),
    bridge: { sendAudio },
  });
  request.onReady?.();
  request.onEvent?.({ direction: "server", type: "response.created", responseId: "partial" });
  request.onAudio(Buffer.alloc(8000, 0x80));
  request.onResponseDone?.({ status: "incomplete", responseId: "partial", message: "limit" });
  await sendFrames(ws, 4);
  expect(sendAudio).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1500);
  await acknowledgePlayback();
  await sendFrames(ws, 1);
  expect(sendAudio).toHaveBeenCalledOnce();
  expect(triggerGreeting).toHaveBeenCalledOnce();
});

it.each(["prompt", "statement"] as const)("finishes the opening before a new %s", async (kind) => {
  const sendAudio = vi.fn();
  const { call, handler, request, ws, triggerGreeting, acknowledgePlayback } = await connectCall(
    "CA-command",
    {
      call: makeCall("CA-command", { metadata: { initialMessage: twoPassages } }),
      bridge: { sendAudio },
    },
  );
  request.onReady?.();
  completePassage(request, "first");
  expect(handler.speak(call.callId, "New instructions.", kind)).toEqual({ success: true });
  expect(handler.speak(call.callId, "Next request.", "statement")).toEqual({ success: true });
  expect(handler.speak(call.callId, "Final request.", "statement")).toEqual({ success: true });
  await sendFrames(ws, 4);
  expect(sendAudio).not.toHaveBeenCalled();
  await acknowledgePlayback();
  expect(triggerGreeting.mock.calls[1]?.[0]).toContain("One last sentence.");
  completePassage(request, "last");
  await acknowledgePlayback();
  expect(triggerGreeting).toHaveBeenCalledTimes(3);
  expect(triggerGreeting.mock.calls[2]?.[0]).toBe("New instructions.");
  completePassage(request, "first-command");
  await acknowledgePlayback();
  expect(triggerGreeting).toHaveBeenCalledTimes(4);
  expect(triggerGreeting.mock.calls[3]?.[0]).toBe("Next request.");
  completePassage(request, "second-command");
  await acknowledgePlayback();
  expect(triggerGreeting.mock.calls[4]?.[0]).toBe("Final request.");
});

it("waits for the deferred response.create when an earlier prompt is still in flight", async () => {
  const { call, handler, request, triggerGreeting, acknowledgePlayback } =
    await connectCall("CA-deferred");
  request.onReady?.();
  handler.speak(call.callId, "Earlier prompt");
  triggerGreeting.mockImplementationOnce(() => {});
  handler.speak(call.callId, twoPassages, "statement");
  completePassage(request, "earlier");
  triggerGreeting.mock.calls[1]?.[1]?.onDispatch("requested");
  request.onEvent?.({ direction: "client", type: "response.create" });
  await acknowledgePlayback();
  expect(triggerGreeting).toHaveBeenCalledTimes(2);
  completePassage(request, "first");
  await acknowledgePlayback();
  expect(triggerGreeting.mock.calls[2]?.[0]).toContain("One last sentence.");
});

it("keeps reading when the provider rejects early speech as echo", async () => {
  const { call, handler, request, triggerGreeting, acknowledgePlayback } = await connectCall(
    "CA-echo",
    {
      bridge: { handlesInputAudioBargeIn: true },
    },
  );
  request.onReady?.();
  handler.speak(call.callId, twoPassages, "statement");
  completePassage(request, "first");
  request.onEvent?.({ direction: "server", type: "input_audio_buffer.speech_started" });
  request.onEvent?.({ direction: "client", type: "conversation.item.truncate.skipped" });
  await acknowledgePlayback();
  expect(triggerGreeting.mock.calls[1]?.[0]).toContain("One last sentence.");
});

it("delays fallback speech for a final caller question until non-interruptible playback ends", async () => {
  const sendUserMessage = vi.fn();
  const { call, handler, request, ws, triggerGreeting, acknowledgePlayback } = await connectCall(
    "CA-question",
    {
      bridge: { sendUserMessage, handlesInputAudioBargeIn: true },
      interruptResponseOnInputAudio: false,
      consultPolicy: "always",
    },
  );
  handler.registerToolHandler("openclaw_agent_consult", async () => ({ text: "The answer." }));
  request.onReady?.();
  handler.speak(call.callId, twoPassages, "statement");
  completePassage(request, "first");
  await sendFrames(ws, 4);
  request.onTranscript?.("user", "What time is it?", true);
  await vi.advanceTimersByTimeAsync(500);
  expect(sendUserMessage).not.toHaveBeenCalled();
  await acknowledgePlayback();
  expect(triggerGreeting.mock.calls[1]?.[0]).toContain("One last sentence.");
  completePassage(request, "last");
  await acknowledgePlayback();
  await vi.advanceTimersByTimeAsync(500);
  expect(sendUserMessage).toHaveBeenCalledWith(expect.stringContaining("The answer."));
});

async function startTwoQuestions() {
  const sendUserMessage = vi.fn();
  const submitToolResult = vi.fn();
  const consult = vi.fn(async (_args: unknown) => ({ text: "Rain is likely." }));
  consult.mockResolvedValueOnce({ text: "It is noon." });
  const { call, handler, request, ws, acknowledgePlayback } = await connectCall(
    "CA-two-questions",
    {
      bridge: { sendUserMessage, submitToolResult, handlesInputAudioBargeIn: true },
      interruptResponseOnInputAudio: false,
      consultPolicy: "always",
    },
  );
  handler.registerToolHandler("openclaw_agent_consult", consult);
  request.onReady?.();
  handler.speak(call.callId, twoPassages, "statement");
  completePassage(request, "first");
  await sendFrames(ws, 4);
  request.onTranscript?.("user", "What time is it?", true);
  await vi.advanceTimersByTimeAsync(500);
  expect(sendUserMessage).not.toHaveBeenCalled();
  await acknowledgePlayback();
  completePassage(request, "last");
  await sendFrames(ws, 16, 0xff);
  await sendFrames(ws, 4);
  request.onTranscript?.("user", "Will it rain?", true);
  return { consult, request, ws, acknowledgePlayback, sendUserMessage, submitToolResult };
}

it.each(["play", "reset"])(
  "retains two completed consult answers through deferred delivery (%s)",
  async (action) => {
    const { consult, request, acknowledgePlayback, sendUserMessage } = await startTwoQuestions();
    await vi.advanceTimersByTimeAsync(500);
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(consult.mock.calls.map(([args]) => args)).toEqual([
      { question: "What time is it?" },
      { question: "Will it rain?" },
    ]);
    if (action === "reset") {
      request.onEvent?.({ direction: "client", type: "session.continuity.reset" });
    }
    await acknowledgePlayback();
    await vi.advanceTimersByTimeAsync(500);
    if (action === "reset") {
      expect(sendUserMessage).not.toHaveBeenCalled();
    } else {
      expect(sendUserMessage).toHaveBeenCalledOnce();
      expect(sendUserMessage).toHaveBeenCalledWith(
        expect.stringMatching(/It is noon\.[\s\S]*Rain is likely\./),
      );
    }
  },
);

it("keeps the first answer playing when the second fallback timer crosses the final mark", async () => {
  const { ws, request, acknowledgePlayback, sendUserMessage } = await startTwoQuestions();
  const clear = vi.fn();
  ws.on("message", (data) => {
    if (JSON.parse(rawDataToString(data)).event === "clear") {
      clear();
    }
  });
  await vi.advanceTimersByTimeAsync(100);
  await acknowledgePlayback();
  expect(sendUserMessage).toHaveBeenCalledWith(expect.stringContaining("It is noon."));
  request.onAudio(modelAudio(1_000));
  await vi.advanceTimersByTimeAsync(500);
  await flushCarrier(ws);
  expect(sendUserMessage).toHaveBeenNthCalledWith(2, expect.stringContaining("Rain is likely."));
  expect(clear).not.toHaveBeenCalled();
});

it.each(["completed", "failed"])(
  "suppresses duplicate native requests for a queued answer after the next consult %s",
  async (outcome) => {
    const { consult, request, submitToolResult, acknowledgePlayback, sendUserMessage } =
      await startTwoQuestions();
    if (outcome === "failed") {
      consult.mockRejectedValueOnce(new Error("second consult failed"));
    }
    await vi.advanceTimersByTimeAsync(2_600);
    request.onToolCall?.({
      itemId: "native",
      callId: "native",
      name: "openclaw_agent_consult",
      args: { question: "What time is it?" },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(consult).toHaveBeenCalledTimes(2);
    expect(submitToolResult).toHaveBeenCalledWith(
      "native",
      expect.objectContaining({ status: "already_delivered" }),
      { suppressResponse: true },
    );
    expect(sendUserMessage).not.toHaveBeenCalled();
    await acknowledgePlayback();
    expect(sendUserMessage).toHaveBeenCalledOnce();
    expect(sendUserMessage).toHaveBeenCalledWith(expect.stringContaining("It is noon."));
  },
);

it.each(["auto", "always", "quiet", "reset", "fresh speech after reset"])(
  "reports only outstanding caller speech at the last mark (%s)",
  async (mode) => {
    const { handler, call, request, ws, triggerGreeting, acknowledgePlayback } = await connectCall(
      "CA-late",
      {
        ...(mode === "always" ? { consultPolicy: "always" as const } : {}),
        interruptResponseOnInputAudio: false,
      },
    );
    handler.registerToolHandler("openclaw_agent_consult", async () => ({ text: "Answer." }));
    request.onReady?.();
    if (mode === "reset" || mode === "fresh speech after reset") {
      await sendFrames(ws, 4);
      request.onEvent?.({ direction: "client", type: "session.continuity.reset" });
    }
    handler.speak(call.callId, twoPassages, "statement");
    completePassage(request, "first");
    await acknowledgePlayback();
    completePassage(request, "last");
    const playback = expectDefined(triggerGreeting.mock.calls[1]?.[1], "protected playback");
    let waiting = false;
    playback.signal.addEventListener("abort", () => {
      waiting = playback.hasPendingCallerSpeech?.() === true;
    });
    if (mode !== "quiet" && mode !== "reset") {
      await sendFrames(ws, 4);
      request.onEvent?.({ direction: "server", type: "input_audio_buffer.speech_started" });
    }
    await acknowledgePlayback();
    expect(waiting).toBe(mode === "auto" || mode === "fresh speech after reset");
  },
);

it.each(["auto", "always", "no handler", "late transcript", "previous turn", "echo"])(
  "preserves exactly the suppressed reply after playback (%s)",
  async (policy) => {
    const { handler, call, request, ws, triggerGreeting, acknowledgePlayback } = await connectCall(
      "CA-after",
      {
        ...(policy === "always" || policy === "no handler"
          ? { consultPolicy: "always" as const }
          : {}),
        interruptResponseOnInputAudio: false,
      },
    );
    if (policy === "always") {
      handler.registerToolHandler("openclaw_agent_consult", async () => ({ text: "An answer." }));
    }
    request.onReady?.();
    handler.speak(call.callId, twoPassages, "statement");
    completePassage(request, "first");
    await acknowledgePlayback();
    completePassage(request, "last");
    const playback = expectDefined(triggerGreeting.mock.calls[1]?.[1], "pending playback");
    let requested: boolean | undefined;
    playback.signal.addEventListener("abort", () => {
      requested = playback.shouldReplyAfterPlayback?.();
    });
    if (policy !== "echo") {
      await sendFrames(ws, 4);
    }
    if (policy !== "previous turn") {
      request.onEvent?.({ direction: "server", type: "input_audio_buffer.speech_stopped" });
    }
    if (policy !== "late transcript") {
      request.onTranscript?.("user", "What time is it?", true);
    }
    expect(requested).toBeUndefined();
    await acknowledgePlayback();
    if (policy === "late transcript") {
      request.onTranscript?.("user", "What time is it?", true);
    }
    expect(requested).toBe(["auto", "no handler", "late transcript"].includes(policy));
  },
);

it("keeps a pending opening when a caller question triggers an early consult", async () => {
  const sendUserMessage = vi.fn();
  const { handler, call, request, triggerGreeting, acknowledgePlayback } = await connectCall(
    "CA-early-consult",
    {
      call: makeCall("CA-early-consult", { metadata: { initialMessage: twoPassages } }),
      bridge: { sendUserMessage },
      consultPolicy: "always",
    },
  );
  handler.registerToolHandler("openclaw_agent_consult", async () => ({ text: "The answer." }));
  request.onReady?.();
  request.onTranscript?.("user", "What time is it?", true);
  await vi.advanceTimersByTimeAsync(500);
  expect(sendUserMessage).not.toHaveBeenCalled();
  handler.speak(call.callId, twoPassages, "statement");
  completePassage(request, "first");
  await acknowledgePlayback();
  expect(triggerGreeting.mock.calls[1]?.[0]).toContain("One last sentence.");
  completePassage(request, "last");
  await acknowledgePlayback();
  expect(sendUserMessage).not.toHaveBeenCalled();
  completePassage(request, "queued");
  await acknowledgePlayback();
  expect(triggerGreeting.mock.calls[3]?.[0]).toContain("One last sentence.");
  completePassage(request, "queued-last");
  await acknowledgePlayback();
  expect(sendUserMessage).toHaveBeenCalledWith(expect.stringContaining("The answer."));
});

it("drains accepted host requests after rejected and interrupted readings", async () => {
  const { handler, call, request, triggerGreeting, acknowledgePlayback } = await connectCall(
    "CA-drain",
    {
      call: makeCall("CA-drain", { metadata: { initialMessage: twoPassages } }),
    },
  );
  request.onReady?.();
  handler.speak(call.callId, twoPassages, "statement");
  handler.speak(call.callId, "Still available.");
  request.onResponseDone?.({ status: "failed", message: "rejected" });
  expect(triggerGreeting).toHaveBeenCalledTimes(2);
  completePassage(request, "statement");
  request.onClearAudio("barge-in");
  await acknowledgePlayback();
  expect(triggerGreeting.mock.calls[2]).toEqual(["Still available."]);
});

it("protects buffered greeting audio when the provider never reports completion", async () => {
  const sendAudio = vi.fn();
  const handleBargeIn = vi.fn();
  const { request, ws, triggerGreeting } = await connectCall("CA-audio-timeout", {
    call: makeCall("CA-audio-timeout", { metadata: { initialMessage: twoPassages } }),
    bridge: { sendAudio, handleBargeIn },
  });
  request.onReady?.();
  request.onEvent?.({ direction: "server", type: "response.created", responseId: "stalled" });
  request.onAudio(Buffer.alloc(60 * 8000, 0x80));
  for (let i = 0; i < 3; i++) {
    await vi.advanceTimersByTimeAsync(16000);
    await sendFrames(ws, 1, 0xff);
  }
  expect(sendAudio).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(14000);
  expect(handleBargeIn).toHaveBeenCalledWith({ force: true });
  await sendFrames(ws, 1);
  expect(sendAudio).toHaveBeenCalledOnce();
  expect(triggerGreeting).toHaveBeenCalledOnce();
});

it("abandons a pending realtime admission when carrier voicemail takes ownership", async () => {
  const call = makeCall("CA-pending-playback");
  const entered = createDeferred<void>();
  const release = createDeferred<void>();
  const createBridge = vi.fn(() => makeBridge());
  const { handler, manager, endCall } = makeHandler({ call, createBridge });
  manager.updateCallMetadata = vi.fn(async (record, update) => {
    entered.resolve();
    await release.promise;
    record.metadata = update(record.metadata);
  });
  const { ws } = await openCall(call, handler);
  try {
    await entered.promise;
    call.metadata = { ...call.metadata, voicemailStatus: "pending" };
    await handler.prepareCarrierPlayback(call.callId);
    const closed = waitForClose(ws);
    release.resolve();
    await closed;
    expect(createBridge).not.toHaveBeenCalled();
    expect(endCall).not.toHaveBeenCalled();
  } finally {
    release.resolve();
  }
});
it("keeps a native consult running when far-side speech arrives during silent model output", async () => {
  const consultStarted = createDeferred<AbortSignal | undefined>();
  const consultResult = createDeferred<{ text: string }>();
  const handleBargeIn = vi.fn();
  const sendAudioToModel = vi.fn();
  const { handler, ws, request } = await connectCall("CA-silent-consult", {
    nativeConsult: true,
    bridge: { handleBargeIn, sendAudio: sendAudioToModel },
  });
  handler.registerToolHandler("openclaw_agent_consult", (_args, _callId, context) => {
    consultStarted.resolve(context?.abortSignal);
    return consultResult.promise;
  });
  try {
    const pending = request.runAgentConsult?.({ prompt: "Check reservation availability" });
    const signal = await consultStarted.promise;
    request.onAudio?.(Buffer.alloc(160, 0xff));
    await sendFrames(ws, 4);
    expect(sendAudioToModel).toHaveBeenCalledTimes(4);
    expect(handleBargeIn).not.toHaveBeenCalled();
    expect(signal?.aborted).toBe(false);
    consultResult.resolve({ text: "Reservations are available" });
    await expect(pending).resolves.toEqual({ text: "Reservations are available" });
  } finally {
    consultResult.resolve({ text: "Finished" });
  }
});
const CHECK_IN = expect.stringContaining("Line: Hello? Are you still there?");
const modelAudio = (ms: number) => Buffer.alloc(8 * ms, Buffer.from([0x00, 0x80]));
async function keepSilent(ws: WebSocket, seconds: number) {
  for (let second = 0; second < seconds; second++) {
    await sendFrames(ws, 1, 0xff);
    await vi.advanceTimersByTimeAsync(1_000);
  }
}
async function startCheckIn(bridge: Partial<RealtimeVoiceBridge> = {}) {
  const call = await connectCall("CA-check-in", { idleHangupMs: 1_000, bridge });
  call.request.onTranscript?.("user", "One moment", true);
  await vi.advanceTimersByTimeAsync(1_000);
  if (!bridge.triggerGreeting) {
    expect(call.triggerGreeting).toHaveBeenCalledExactlyOnceWith(CHECK_IN);
  }
  return call;
}
async function expectReplyWindow(endCall: ReturnType<typeof makeHandler>["endCall"], ms = 1_000) {
  await vi.advanceTimersByTimeAsync(ms - 1);
  expect(endCall).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
}
async function finishUnansweredCheckIn(call: Awaited<ReturnType<typeof connectCall>>) {
  expect(call.triggerGreeting).toHaveBeenLastCalledWith(CHECK_IN);
  call.request.onAudio(modelAudio(100));
  call.request.onResponseDone?.({ status: "completed" });
  await vi.advanceTimersByTimeAsync(1_500);
  await call.acknowledgePlayback();
  await expectReplyWindow(call.endCall);
}
it("pauses speech-idle hang-up while an agent consult is in flight", async () => {
  const call = await connectCall("CA-idle", { idleHangupMs: 1_000 });
  const { handler, endCall, request } = call;
  const consulted = createDeferred<{ text: string }>();
  handler.registerToolHandler("openclaw_agent_consult", () => consulted.promise);
  request.onEvent?.({ direction: "server", type: "input_audio_buffer.speech_started" });
  request.onToolCall?.({
    itemId: "consult-idle",
    callId: "consult-idle",
    name: "openclaw_agent_consult",
    args: { question: "Check it" },
  });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(call.triggerGreeting).not.toHaveBeenCalledWith(CHECK_IN);
  expect(endCall).not.toHaveBeenCalled();
  consulted.resolve({ text: "Done" });
  await vi.advanceTimersByTimeAsync(1_000);
  await finishUnansweredCheckIn(call);
});
it.each(["expires", "is interrupted"])(
  "keeps a consult active when a check-in %s",
  async (mode) => {
    const { handler, ws, endCall, request, triggerGreeting } = await startCheckIn();
    const consulted = createDeferred<{ text: string }>();
    handler.registerToolHandler("openclaw_agent_consult", () => consulted.promise);
    if (mode === "is interrupted") {
      request.onAudio(modelAudio(100));
      request.onClearAudio("barge-in");
    }
    request.onToolCall?.({
      itemId: "consult-pending",
      callId: "consult-pending",
      name: "openclaw_agent_consult",
      args: { question: "Check it" },
    });
    if (mode === "is interrupted") {
      request.onReady?.();
    }
    await keepSilent(ws, 45);
    expect(triggerGreeting).toHaveBeenCalledOnce();
    expect(endCall).not.toHaveBeenCalled();
    consulted.resolve({ text: "Done" });
    await expectReplyWindow(endCall);
  },
);
it("keeps the call alive while buffered assistant audio is still playing out", async () => {
  const call = await connectCall("CA-playout", { idleHangupMs: 1_000 });
  const { endCall, request } = call;
  request.onAudio(modelAudio(3_000));
  await vi.advanceTimersByTimeAsync(2_500);
  expect(endCall).not.toHaveBeenCalled();
  expect(call.triggerGreeting).not.toHaveBeenCalledWith(CHECK_IN);
  await vi.advanceTimersByTimeAsync(1_500);
  await finishUnansweredCheckIn(call);
});
it("gives the caller a full reply window when check-in audio arrives just before its deadline", async () => {
  const { ws, endCall, request, triggerGreeting, acknowledgePlayback } = await startCheckIn();
  request.onResponseDone?.({ status: "completed" });
  await acknowledgePlayback();
  await keepSilent(ws, 44);
  expect(triggerGreeting).toHaveBeenLastCalledWith(CHECK_IN);
  expect(endCall).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(990);
  request.onEvent?.({ direction: "client", type: "response.create" });
  request.onAudio(modelAudio(1_000).fill(0xff, 0, 1_600));
  request.onResponseDone?.({ status: "completed" });
  await vi.advanceTimersByTimeAsync(2_400);
  expect(endCall).not.toHaveBeenCalled();
  await acknowledgePlayback();
  await expectReplyWindow(endCall);
  expect(triggerGreeting).toHaveBeenCalledOnce();
});
it.each(["carrier mark", "mark after leading silence", "provider completion"] as const)(
  "bounds a missing %s without consuming the reply window",
  async (missing) => {
    const { request, ws, endCall, receivedAudio, triggerGreeting } = await startCheckIn();
    const audio = modelAudio(3_000);
    if (missing === "mark after leading silence") {
      audio.fill(0xff, 0, 1_600);
    }
    request.onAudio(audio);
    if (missing !== "provider completion") {
      request.onResponseDone?.({ status: "completed" });
    }
    await vi.advanceTimersByTimeAsync(3_999);
    await sendFrames(ws, 1, 0xff);
    expect(Buffer.concat(receivedAudio)).toHaveLength(24_000);
    expect(endCall).not.toHaveBeenCalled();
    if (missing === "provider completion") {
      request.onReady?.();
      await keepSilent(ws, 40);
      expect(triggerGreeting).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1_501);
      request.onReady?.();
      await vi.advanceTimersByTimeAsync(499);
      expect(endCall).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    } else {
      await vi.advanceTimersByTimeAsync(3_000);
    }
    expect(endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
  },
);
it("recovers an unheard opening and a cut-off check-in after a provider reset", async () => {
  const { request, triggerGreeting } = await connectCall("CA-fresh", {
    call: makeCall("CA-fresh", { metadata: { initialMessage: "Welcome" } }),
    idleHangupMs: 1_000,
  });
  const reconnect = () => {
    request.onEvent?.({ direction: "client", type: "session.continuity.reset" });
    request.onReady?.();
  };
  request.onReady?.();
  request.onTranscript?.("assistant", "Welcome", false);
  request.onAudio(modelAudio(1_000).fill(0xff, 0, 1_600));
  reconnect();
  expect(triggerGreeting).toHaveBeenCalledTimes(2);
  expect(triggerGreeting).toHaveBeenLastCalledWith(expect.stringContaining("Welcome"));
  request.onAudio(modelAudio(100));
  request.onResponseDone?.({ status: "completed" });
  await vi.advanceTimersByTimeAsync(250);
  request.onReady?.();
  expect(triggerGreeting).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(750);
  expect(triggerGreeting).toHaveBeenLastCalledWith(CHECK_IN);
  request.onAudio(modelAudio(3_000));
  reconnect();
  expect(triggerGreeting).toHaveBeenCalledTimes(4);
  expect(triggerGreeting).toHaveBeenLastCalledWith(CHECK_IN);
});
it("accepts the check-in answer when the opening never signalled completion", async () => {
  const sendAudio = vi.fn();
  const { request, triggerGreeting, ws, endCall } = await connectCall("CA-no-terminal", {
    call: makeCall("CA-no-terminal", { metadata: { initialMessage: "Welcome" } }),
    bridge: { announcesResponseStart: false, handlesInputAudioBargeIn: true, sendAudio },
    idleHangupMs: 1_000,
  });
  request.onReady?.();
  request.onAudio(modelAudio(100));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(triggerGreeting).toHaveBeenLastCalledWith(CHECK_IN);
  request.onAudio(modelAudio(100));
  request.onTranscript?.("user", "Are you still there?", true);
  await keepSilent(ws, 45);
  expect(endCall).not.toHaveBeenCalled();
  sendAudio.mockClear();
  await sendFrames(ws, 4);
  expect(sendAudio).toHaveBeenCalledTimes(4);
  request.onTranscript?.("user", "Yes, I am here", true);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(endCall).not.toHaveBeenCalled();
  expect(triggerGreeting).toHaveBeenCalledTimes(3);
  expect(triggerGreeting).toHaveBeenLastCalledWith(CHECK_IN);
});
it("keeps the check-in deadline through resume and stream replacement", async () => {
  let connected = false;
  const triggerGreeting = vi.fn();
  const { request, acknowledgePlayback, endCall, replaceStream } = await startCheckIn({
    announcesResponseStart: false,
    isConnected: () => connected,
    triggerGreeting,
  });
  expect(triggerGreeting).not.toHaveBeenCalled();
  connected = true;
  request.onReady?.();
  request.onAudio(modelAudio(1_000));
  request.onResponseDone?.({ status: "completed" });
  await vi.advanceTimersByTimeAsync(1_000);
  request.onReady?.();
  expect(triggerGreeting).toHaveBeenCalledExactlyOnceWith(CHECK_IN);
  await acknowledgePlayback();
  await vi.advanceTimersByTimeAsync(875);
  const replacement = await replaceStream();
  replacement.request.onReady?.();
  expect(triggerGreeting).toHaveBeenCalledOnce();
  await expectReplyWindow(endCall, 125);
});
it("retries a silent check-in once after resumption under its original deadline", async () => {
  const { request, triggerGreeting, ws, endCall } = await startCheckIn({
    announcesResponseStart: false,
  });
  await keepSilent(ws, 5);
  request.onReady?.();
  await keepSilent(ws, 2);
  expect(triggerGreeting).toHaveBeenCalledTimes(2);
  expect(triggerGreeting).toHaveBeenLastCalledWith(CHECK_IN);
  request.onReady?.();
  await keepSilent(ws, 37);
  expect(triggerGreeting).toHaveBeenCalledTimes(2);
  await expectReplyWindow(endCall);
});
it("invalidates a quiet mark when continuous speech resumes before acknowledgement", async () => {
  const { request, acknowledgePlayback, endCall } = await startCheckIn({
    outputAudioMode: "continuous",
  });
  request.onAudio(modelAudio(100));
  await vi.advanceTimersByTimeAsync(1_700);
  request.onAudio(modelAudio(100));
  await acknowledgePlayback();
  await vi.advanceTimersByTimeAsync(1_700);
  expect(endCall).not.toHaveBeenCalled();
  await acknowledgePlayback();
  await expectReplyWindow(endCall);
});
it.each(["silent", "audible", "answered"])(
  "settles interrupted speech without an announced response start (%s)",
  async (mode) => {
    const { request, ws, acknowledgePlayback, endCall, triggerGreeting } = await startCheckIn({
      announcesResponseStart: false,
    });
    if (mode === "silent") {
      await sendFrames(ws, 1, 0xff);
      await vi.advanceTimersByTimeAsync(20_000);
    } else {
      request.onAudio(modelAudio(100));
      await vi.advanceTimersByTimeAsync(100);
    }
    request.onClearAudio("barge-in");
    if (mode === "answered") {
      request.onTranscript?.("user", "I am here", true);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    request.onResponseDone?.({ status: "cancelled" });
    if (mode === "answered") {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(endCall).not.toHaveBeenCalled();
      request.onAudio(modelAudio(100));
      request.onResponseDone?.({ status: "completed" });
      await vi.advanceTimersByTimeAsync(1_700);
      await acknowledgePlayback();
    } else if (mode === "silent") {
      await sendFrames(ws, 1, 0xff);
      await vi.advanceTimersByTimeAsync(24_000);
    }
    expect(triggerGreeting).toHaveBeenCalledTimes(mode === "answered" ? 2 : 1);
    await expectReplyWindow(endCall);
  },
);
it.each(["model opt-out", "missing hook"])(
  "ends speech-idle calls on time when prompted speech is unavailable (%s)",
  async (reason) => {
    const { ws, endCall, request, triggerGreeting } = await connectCall("CA-audio-only", {
      idleHangupMs: 8_000,
      ...(reason === "model opt-out"
        ? { capabilities: { supportsPromptedSpeech: false as const } }
        : { bridge: { triggerGreeting: undefined } }),
    });
    request.onTranscript?.("user", "Hello", true);
    await sendFrames(ws, 1, 0xff);
    await vi.advanceTimersByTimeAsync(7_999);
    expect(endCall).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
    expect(triggerGreeting).not.toHaveBeenCalledWith(CHECK_IN);
  },
);
it("bounds a check-in even with silence queued at the deadline", async () => {
  const { ws, endCall, request } = await startCheckIn();
  await keepSilent(ws, 44);
  request.onAudio(Buffer.alloc(16_000, 0xff));
  expect(endCall).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
});
it.each([false, true])(
  "lets replacement host speech finish without an old check-in deadline (new stream=%s)",
  async (replaceStream) => {
    const first = await startCheckIn();
    const { handler, endCall, triggerGreeting } = first;
    const { request, acknowledgePlayback } = replaceStream ? await first.replaceStream() : first;
    const replacement = handler.playVoicemail("call-1", "Leave the requested message");
    request.onAudio(modelAudio(1_000));
    request.onResponseDone?.({ status: "completed" });
    await vi.advanceTimersByTimeAsync(2_400);
    await acknowledgePlayback();
    await expect(replacement).resolves.toBeUndefined();
    expect(endCall).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(900);
    expect(endCall).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
    expect(triggerGreeting).toHaveBeenCalledTimes(2);
  },
);
it("resumes speech idle when ordinary host speech fails without audio", async () => {
  const { handler, ws, request, endCall } = await connectCall("CA-host-speech-timeout", {
    call: outbound({}),
    idleHangupMs: 1_000,
  });
  request.onTranscript?.("assistant", "Connected", true);
  const result = handler.playVoicemail("call-1", "Leave the requested message")?.catch(String);
  request.onResponseDone?.({ status: "incomplete", message: "Response interrupted" });
  await keepSilent(ws, 45);
  expect(await result).toContain("45 seconds");
  expect(endCall).not.toHaveBeenCalled();
  await expectReplyWindow(endCall);
});
it("ends the call when the check-in cannot be sent", async () => {
  const { endCall } = await startCheckIn({
    triggerGreeting() {
      throw new Error("No active realtime bridge for call");
    },
  });
  expect(endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
});
it.each(["failed", "incomplete", "cancelled"] as const)(
  "keeps the full reply window after queued check-in audio (%s)",
  async (status) => {
    const { request, endCall, acknowledgePlayback, receivedAudio } = await startCheckIn();
    request.onAudio(modelAudio(3_000));
    request.onResponseDone?.(
      status === "cancelled" ? { status } : { status, message: "Provider response did not finish" },
    );
    await vi.advanceTimersByTimeAsync(3_000);
    expect(endCall).not.toHaveBeenCalled();
    await acknowledgePlayback();
    expect(Buffer.concat(receivedAudio)).toHaveLength(24_000);
    await expectReplyWindow(endCall);
  },
);
it("keeps an answering caller connected and asks again at every later silence", async () => {
  const sendAudio = vi.fn();
  const { ws, endCall, request, triggerGreeting, acknowledgePlayback } = await connectCall(
    "CA-still-here",
    {
      idleHangupMs: 1_000,
      bridge: { sendAudio },
    },
  );
  request.onTranscript?.("user", "Please wait", true);
  for (let round = 0; round < 6; round += 1) {
    await vi.advanceTimersByTimeAsync(1_000);
    expect(triggerGreeting).toHaveBeenCalledTimes(round + 1);
    request.onAudio(modelAudio(100));
    await vi.advanceTimersByTimeAsync(700);
    await sendFrames(ws, 1);
    expect(sendAudio).toHaveBeenCalled();
    request.onResponseDone?.(
      round === 0 ? { status: "failed", message: "Response interrupted" } : { status: "cancelled" },
    );
    await vi.advanceTimersByTimeAsync(100);
    request.onTranscript?.("user", "Yes, I am still here", true);
    expect(endCall).not.toHaveBeenCalled();
  }
  await vi.advanceTimersByTimeAsync(1_000);
  expect(triggerGreeting).toHaveBeenCalledTimes(7);
  expect(endCall).not.toHaveBeenCalled();
  request.onAudio(modelAudio(100));
  request.onResponseDone?.({ status: "completed" });
  await vi.advanceTimersByTimeAsync(1_500);
  await acknowledgePlayback();
  expect(endCall).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_100);
  expect(endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
  expect(triggerGreeting).toHaveBeenCalledTimes(7);
});
it.each(["outbound", "inbound"] as const)(
  "does not count rejected playback echo as an answer on an %s call",
  async (direction) => {
    let providerClear = () => {};
    const { endCall, request, triggerGreeting, acknowledgePlayback } = await connectCall(
      "CA-echo",
      {
        call: makeCall("CA-echo", { direction }),
        idleHangupMs: 1_000,
        bridge: { handleBargeIn: () => providerClear() },
      },
    );
    providerClear = () => request.onClearAudio("barge-in");
    request.onTranscript?.("assistant", "Hello", true);
    if (direction === "inbound") {
      await vi.advanceTimersByTimeAsync(1_000);
    }
    request.onAudio(modelAudio(2_000));
    await vi.advanceTimersByTimeAsync(100);
    request.onEvent?.({ direction: "server", type: "input_audio_buffer.speech_started" });
    request.onTranscript?.("user", "Hello", true);
    request.onResponseDone?.({ status: "completed" });
    if (direction === "inbound") {
      await vi.advanceTimersByTimeAsync(3_400);
      await acknowledgePlayback();
      await vi.advanceTimersByTimeAsync(1_200);
    } else {
      await vi.advanceTimersByTimeAsync(4_600);
    }
    expect(endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
    expect(triggerGreeting).toHaveBeenCalledTimes(direction === "inbound" ? 1 : 0);
  },
);
it.each([
  "outbound",
  "inbound",
  "estimated inbound",
  "overlapping inbound",
  "unannounced inbound",
  "late completion inbound",
  "incomplete inbound",
  "undelivered inbound",
  "playing inbound",
  "delivery gap inbound",
  "continuous inbound",
] as const)(
  "retains caller presence and unanswered check-ins when an %s call changes streams",
  async (scenario) => {
    const continuous = scenario === "continuous inbound";
    const overlap = scenario === "overlapping inbound";
    const late = scenario === "late completion inbound";
    const unannounced = scenario === "unannounced inbound" || late;
    const delivered =
      scenario === "inbound" || scenario === "estimated inbound" || overlap || unannounced;
    const direction = scenario === "outbound" ? "outbound" : "inbound";
    const first = await connectCall("CA-replacement", {
      call: makeCall("CA-replacement", { direction }),
      bridge: {
        outputAudioMode: continuous ? "continuous" : "response",
        announcesResponseStart: !unannounced,
      },
      idleHangupMs: 1_000,
    });
    const { triggerGreeting, endCall, request: firstRequest } = first;
    firstRequest.onTranscript?.("user", "Please wait", true);
    if (direction === "inbound") {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(triggerGreeting).toHaveBeenCalledOnce();
      if (delivered || continuous || scenario === "incomplete inbound") {
        firstRequest.onAudio(overlap ? modelAudio(3_000).fill(0xff, 0, 1_600) : modelAudio(100));
        if (scenario === "incomplete inbound") {
          firstRequest.onResponseDone?.({ status: "incomplete", message: "Cut short" });
        } else if (!continuous && !late) {
          firstRequest.onResponseDone?.({ status: "completed" });
        }
        if (scenario === "unannounced inbound") {
          firstRequest.onAudio(modelAudio(100));
        }
        if (overlap) {
          firstRequest.onEvent?.({ direction: "server", type: "response.created" });
        }
        if (scenario === "estimated inbound") {
          await vi.advanceTimersByTimeAsync(3_200);
        } else {
          await vi.advanceTimersByTimeAsync(overlap ? 3_200 : 1_700);
          if (late) {
            firstRequest.onResponseDone?.({ status: "completed" });
          }
          await first.acknowledgePlayback();
        }
      } else if (scenario === "playing inbound") {
        firstRequest.onAudio(Buffer.alloc(8_000, 0xff));
        firstRequest.onResponseDone?.({ status: "completed" });
        firstRequest.onEvent?.({ direction: "server", type: "response.created" });
        firstRequest.onAudio(modelAudio(3_000));
        await vi.advanceTimersByTimeAsync(1_200);
        await first.acknowledgePlayback();
      } else if (scenario === "delivery gap inbound") {
        firstRequest.onAudio(modelAudio(100));
        await vi.advanceTimersByTimeAsync(2_000);
        expect(endCall).not.toHaveBeenCalled();
      }
    }
    const second = await first.replaceStream();
    const secondRequest = second.request;
    if (scenario === "undelivered inbound") {
      await vi.advanceTimersByTimeAsync(2_000);
      expect(triggerGreeting).toHaveBeenCalledOnce();
      expect(endCall).not.toHaveBeenCalled();
    }
    secondRequest.onReady?.();
    if (scenario === "undelivered inbound") {
      expect(triggerGreeting).toHaveBeenCalledTimes(2);
    }
    secondRequest.onTranscript?.("assistant", "Connected", true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(triggerGreeting).toHaveBeenCalledTimes(direction === "outbound" || delivered ? 1 : 2);
    if (!delivered) {
      expect(endCall).not.toHaveBeenCalled();
      secondRequest.onAudio(modelAudio(3_000));
      if (!continuous) {
        secondRequest.onResponseDone?.({ status: "completed" });
      }
      await vi.advanceTimersByTimeAsync(continuous ? 4_600 : 3_000);
      expect(endCall).not.toHaveBeenCalled();
      await second.acknowledgePlayback();
      await vi.advanceTimersByTimeAsync(999);
      expect(endCall).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
  },
);
it("does not renew the no-audio deadline when replacement precedes a long idle interval", async () => {
  const first = await connectCall("CA-pending-deadline", { idleHangupMs: 30_000 });
  const { triggerGreeting, endCall } = first;
  first.request.onTranscript?.("user", "Please wait", true);
  await keepSilent(first.ws, 70);
  expect(triggerGreeting).toHaveBeenCalledOnce();
  expect(endCall).not.toHaveBeenCalled();
  const { request: replacementRequest } = await first.replaceStream();
  replacementRequest.onReady?.();
  expect(triggerGreeting).toHaveBeenCalledTimes(2);
  replacementRequest.onTranscript?.("assistant", "Connected", true);
  await vi.advanceTimersByTimeAsync(4_999);
  expect(endCall).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
  expect(triggerGreeting).toHaveBeenCalledTimes(2);
});
it("keeps the call alive during sustained caller speech and ends after silence", async () => {
  const call = await connectCall("CA-sustained-speech", { idleHangupMs: 1_000 });
  const { ws, endCall } = call;
  for (let index = 0; index < 5; index += 1) {
    await sendFrames(ws, 1);
    await vi.advanceTimersByTimeAsync(600);
    expect(endCall).not.toHaveBeenCalled();
  }
  await vi.advanceTimersByTimeAsync(400);
  await finishUnansweredCheckIn(call);
});
it.each([
  ["silence", undefined, 0],
  ["line click", undefined, 1],
  ["playback echo", undefined, 2],
  ["caller speech then silence", undefined, 4],
  ["configured timeout", 1_000, 0],
] as const)(
  "ends an unanswered outbound call despite continuous silent media (%s)",
  async (_scenario, idleHangupMs, loudFrames) => {
    const close = vi.fn();
    const { ws, endCall, request, handler, triggerGreeting } = await connectCall("CA-unanswered", {
      call: outbound({}),
      idleHangupMs,
      bridge: { close },
    });
    request.onTranscript?.("assistant", "Hello, is anyone there?", true);
    request.onAudio(Buffer.alloc(160, 0x00));
    await vi.advanceTimersByTimeAsync(0);
    await sendFrames(ws, loudFrames);
    const timeoutMs = idleHangupMs ?? 30_000;
    for (let elapsed = 0; elapsed < timeoutMs - 1_000; elapsed += 1_000) {
      await sendFrames(ws, 1, 0xff);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    await sendFrames(ws, 1, 0xff);
    await vi.advanceTimersByTimeAsync(999);
    expect(endCall).not.toHaveBeenCalled();
    const closed = waitForClose(ws);
    await vi.advanceTimersByTimeAsync(1);
    expect(endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
    expect(triggerGreeting).not.toHaveBeenCalledWith(CHECK_IN);
    await closed;
    expect(close).toHaveBeenCalledOnce();
    expect(handler.speak("call-1", "Too late").success).toBe(false);
  },
);
it.each(["extended outbound", "inbound"])(
  "keeps an %s call connected through the default outbound silence window",
  async (kind) => {
    const { ws, request, endCall } = await connectCall("CA-not-unanswered", {
      call: kind === "inbound" ? makeCall("CA-inbound") : outbound({}),
      idleHangupMs: kind === "inbound" ? undefined : 60_000,
    });
    request.onTranscript?.("assistant", "Hello", true);
    for (let elapsed = 0; elapsed < 31_000; elapsed += 1_000) {
      await sendFrames(ws, 1, 0xff);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(endCall).not.toHaveBeenCalled();
  },
);
it.each([false, true])(
  "preserves outbound greeting timing (native consult=%s)",
  async (nativeConsult) => {
    const { request, triggerGreeting } = await connectCall("CA-opening", {
      call: outbound({ initialMessage: opening }),
      nativeConsult,
    });
    request.onReady?.();
    if (nativeConsult) {
      expect(request.instructions).toContain(JSON.stringify(opening));
      expect(triggerGreeting).not.toHaveBeenCalled();
      request.onEvent?.({ direction: "server", type: "input_audio_buffer.speech_started" });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(triggerGreeting).not.toHaveBeenCalled();
    } else {
      expect(request.instructions).toBe("Be helpful.");
      expect(triggerGreeting).toHaveBeenCalledOnce();
      const greeting = triggerGreeting.mock.calls[0]?.[0];
      expect(greeting).toMatch(/^Be helpful\.\n\n/);
      expect(greeting).toContain(JSON.stringify(opening));
    }
  },
);
it("acknowledges sustained speech once during AMD while holding the opening", async () => {
  const call = outbound({
    initialMessage: "The opening",
    voicemailManagedByHost: true,
    brief: { language: "Spanish" },
  });
  const forwardAudio = vi.fn();
  const { ws, request, triggerGreeting } = await connectCall("CA-chatty", {
    call,
    bridge: { sendAudio: forwardAudio },
  });
  request.onReady?.();
  await sendFrames(ws, 200);
  await vi.advanceTimersByTimeAsync(3100);
  expect(triggerGreeting).toHaveBeenCalledTimes(1);
  expect(triggerGreeting.mock.calls[0]?.[0]).toContain("Sí, un momento");
  expect(forwardAudio).not.toHaveBeenCalled();
  request.onAudio(Buffer.alloc(160, 0x00));
  await vi.advanceTimersByTimeAsync(1500);
  expect(triggerGreeting).toHaveBeenCalledTimes(1);
  call.metadata = { ...call.metadata, answeredBy: "human" };
  await sendFrames(ws, 1, 0xff);
  await vi.advanceTimersByTimeAsync(1);
  expect(triggerGreeting).toHaveBeenCalledTimes(2);
  expect(triggerGreeting.mock.calls[1]?.[0]).toContain("The opening");
});
it("retires realtime playback without ending the call and rejects speech during closure", async () => {
  const closed = createDeferred<void>();
  const close = vi.fn(() => closed.promise);
  const { call, handler, request, processEvent } = await connectCall("CA-closing", {
    bridge: { close },
  });
  try {
    request.onReady?.();
    const interrupted = expect(handler.playVoicemail(call.callId, "Speak")).rejects.toThrow();
    const closing = handler.prepareCarrierPlayback(call.callId);
    const late = expect(handler.playVoicemail(call.callId, "too late")).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([interrupted, late]);
    closed.resolve();
    await closing;
    expect(close).toHaveBeenCalledOnce();
    expect(handler.speak(call.callId, "Too late")).toMatchObject({ success: false });
    expect(processEvent.mock.calls).not.toContainEqual([
      expect.objectContaining({ type: "call.ended" }),
    ]);
  } finally {
    closed.resolve();
  }
});
it.each(["audible", "silent", "continuous"] as const)(
  "settles realtime voicemail after audible silence or bounded failure (%s)",
  async (mode) => {
    const { call, handler, ws, request, triggerGreeting } = await connectCall("CA-voicemail", {
      call: outbound({ voicemailManagedByHost: true, answeredBy: "machine_end_beep" }),
      bridge: mode === "audible" ? { outputAudioMode: "continuous" } : undefined,
    });
    request.onReady?.();
    const playback = handler.playVoicemail(call.callId, "Speak the voicemail");
    const settled = vi.fn();
    const result = playback?.then(
      () => settled("done"),
      () => settled("failed"),
    );
    expect(triggerGreeting).toHaveBeenCalledWith("Speak the voicemail");
    await vi.advanceTimersByTimeAsync(2000);
    expect(settled).not.toHaveBeenCalled();
    if (mode === "audible") {
      request.onAudio(Buffer.alloc(160, 0x00));
      await vi.advanceTimersByTimeAsync(1400);
      request.onAudio(Buffer.alloc(160, 0x00));
      await vi.advanceTimersByTimeAsync(1400);
      request.onAudio(Buffer.alloc(160, 0xff));
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
    } else {
      for (let i = 0; i < 43; i++) {
        await sendFrames(ws, 1, 0xff);
        request.onAudio(Buffer.alloc(160, mode === "silent" ? 0xff : 0x00));
        await vi.advanceTimersByTimeAsync(1000);
      }
    }
    await result;
    expect(settled).toHaveBeenCalledWith(mode === "audible" ? "done" : "failed");
  },
);
