import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../../test/helpers/promise.js";
import { waitForFast } from "../../../test-helpers/wait-for.ts";
import { consultRunResult } from "./consult.test-support.ts";
import {
  audioContexts,
  beginTransport,
  createClient,
  createdSources,
  createSession,
  createTransport,
  encodeJsonFrame,
  flushMicrotasks,
  getGoogleLiveToolOwnerState,
  googleLiveTestFixture,
  inputProcessors,
  installGoogleLiveTestFixture,
  latestWebSocket,
  pumpMicrophone,
  startTransport,
  wsInstances,
} from "./google-live.test-support.ts";
import { GoogleLiveRealtimeTalkTransport } from "./google-live.ts";
import { prepareRealtimeTalkTestInput } from "./input.test-support.ts";
import {
  REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
  REALTIME_VOICE_AGENT_CONTROL_TOOL_NAME,
} from "./shared.ts";
import type { RealtimeTalkTransportContext } from "./shared.ts";

const LIVE4_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";

function consultCall(id: string, args: unknown) {
  return { id, name: REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME, args };
}

function toolClient(
  reply: (method: string, params: Record<string, unknown>) => unknown = () => consultRunResult(),
) {
  const listeners = new Set<(event: { event: string; payload?: unknown }) => void>();
  const addEventListener = vi.fn(
    (listener: (event: { event: string; payload?: unknown }) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  );
  const request = vi.fn(async (method: string, params: Record<string, unknown>) =>
    reply(method, params),
  );
  const client = { addEventListener, request } as unknown as RealtimeTalkTransportContext["client"];
  return { client, listeners, request };
}

function finishConsult(listeners: ReturnType<typeof toolClient>["listeners"]) {
  for (const listener of listeners) {
    listener({
      event: "chat",
      payload: { runId: "run-1", state: "final", message: { text: "done" } },
    });
  }
}

function expectToolResponse(
  ws: ReturnType<typeof latestWebSocket>,
  id: string,
  name: string,
  response: unknown,
  scheduling: { scheduling?: string } = {},
) {
  expect(ws.messages).toContainEqual({
    toolResponse: { functionResponses: [{ id, name, ...scheduling, response }] },
  });
}

async function expectConsultDelivery(
  ws: ReturnType<typeof latestWebSocket>,
  listeners: ReturnType<typeof toolClient>["listeners"],
  question: string,
  scheduled: boolean,
) {
  ws.emitCalls(consultCall("call-1", { question }));
  await waitForFast(() => expect(listeners.size).toBe(1));
  finishConsult(listeners);
  await waitForFast(() =>
    expectToolResponse(
      ws,
      "call-1",
      REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
      { result: "done" },
      scheduled ? { scheduling: "WHEN_IDLE" } : {},
    ),
  );
}

function audioParts(length = 1, data = "AAAAAA==") {
  return {
    modelTurn: {
      parts: Array.from({ length }, () => ({
        inlineData: { data, mimeType: "audio/pcm;rate=24000" },
      })),
    },
  };
}

function expectMediaClosed() {
  expect(googleLiveTestFixture.stopInputTrack).toHaveBeenCalledOnce();
  expect(inputProcessors.at(-1)?.disconnect).toHaveBeenCalledOnce();
  for (const context of audioContexts) {
    expect(context.close).toHaveBeenCalledOnce();
  }
}

async function sessionTransport(
  session: ConstructorParameters<typeof GoogleLiveRealtimeTalkTransport>[0],
  client = createClient(),
  callbacks: RealtimeTalkTransportContext["callbacks"] = {},
) {
  return new GoogleLiveRealtimeTalkTransport(session, {
    input: await prepareRealtimeTalkTestInput(),
    callbacks,
    client,
    sessionKey: "main",
  });
}

function abortTarget(runId: string) {
  return { sessionKey: "agent:main:main", agentId: "main", runId };
}
function hasToolResponse(ws: ReturnType<typeof latestWebSocket>, id: string) {
  return ws.sent
    .map((payload) => JSON.parse(payload))
    .some((payload) => payload.toolResponse?.functionResponses?.[0]?.id === id);
}

async function startFixture(...args: Parameters<typeof createTransport>) {
  const transport = await createTransport(...args);
  return { transport, ws: await startTransport(transport) };
}

function cancelCall(ws: ReturnType<typeof latestWebSocket>, id: string) {
  ws.emitMessage(encodeJsonFrame({ toolCallCancellation: { ids: [id] } }));
}

async function cancelPendingTool(
  call: { id: string; name: string; args: unknown },
  method: string,
) {
  const pending = createDeferred<unknown>();
  const { client, request } = toolClient((name) => {
    if (name === method) {
      return pending.promise;
    }
    expect(name).toBe("chat.abort");
    return { ok: true, aborted: true };
  });
  const { transport, ws } = await startFixture({}, client);
  ws.emitCalls(call);
  await waitForFast(() =>
    expect(request).toHaveBeenCalledExactlyOnceWith(method, expect.anything()),
  );
  cancelCall(ws, call.id);
  await waitForFast(() =>
    expect(getGoogleLiveToolOwnerState(transport).pendingCalls.get(call.id)?.cancelled).toBe(true),
  );
  return { transport, ws, request, pending };
}

describe("GoogleLiveRealtimeTalkTransport", () => {
  installGoogleLiveTestFixture();

  it("connects only to the allowlisted endpoint with the ephemeral token", async () => {
    const transport = await sessionTransport(
      createSession(
        "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained?ignored=1",
      ),
    );

    const { start } = await beginTransport(transport);

    expect(latestWebSocket().url).toBe(
      "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained?access_token=auth_tokens%2Fbrowser-session",
    );
    transport.stop();
    await expect(start).resolves.toBe("cancelled");
  });

  it.each([
    "ws://generativelanguage.googleapis.com/ws/google.ai",
    "wss://attacker.test/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained",
    "wss://generativelanguage.googleapis.com/evil",
  ])("rejects attacker-controlled WebSocket URL %s", async (websocketUrl) => {
    const transport = await sessionTransport(createSession(websocketUrl));

    await expect(transport.start()).rejects.toThrow(/wss:\/\/|Untrusted Google Live WebSocket/u);
    expect(wsInstances).toHaveLength(0);
  });

  it("requests ArrayBuffer frames and decodes binary setup messages", async () => {
    const onStatus = vi.fn();
    const onTalkEvent = vi.fn();
    const transport = await createTransport({ onStatus, onTalkEvent });

    const { start, ws } = await beginTransport(transport);
    onStatus.mockClear();
    ws.emitOpen();
    ws.emitMessage(encodeJsonFrame({ setupComplete: {} }));
    await expect(start).resolves.toBe("ready");

    expect(ws.binaryType).toBe("arraybuffer");
    expect(onStatus).not.toHaveBeenCalled();
    expect(onTalkEvent).not.toHaveBeenCalled();
    transport.activate();
    transport.activate();
    expect(onStatus).toHaveBeenCalledExactlyOnceWith("listening");
    expect(onTalkEvent).toHaveBeenCalledExactlyOnceWith({ type: "session.ready" });
  });

  it("closes Google audio and its socket when the microphone ends", async () => {
    const track = Object.assign(new EventTarget(), { stop: vi.fn() });
    googleLiveTestFixture.getUserMedia.mockResolvedValueOnce({ getTracks: () => [track] });
    const onStatus = vi.fn();
    const { transport, ws } = await startFixture({ onStatus });

    track.dispatchEvent(new Event("ended"));

    expect(onStatus).toHaveBeenLastCalledWith("error", expect.stringContaining("Microphone"));
    expect(track.stop).toHaveBeenCalledOnce();
    expect(ws.readyState).toBe(3);
    expect(inputProcessors[0]?.onaudioprocess).toBeNull();
    expect(audioContexts.every((context) => context.close.mock.calls.length === 1)).toBe(true);
    transport.stop();
  });

  it.each(["close", "goAway", "late handle"] as const)(
    "resumes on %s without repeating an in-flight consult",
    async (event) => {
      const { client, listeners, request } = toolClient();
      const onTranscript = vi.fn();
      const onStatus = vi.fn();
      const transport = await sessionTransport(
        { ...createSession(LIVE4_URL), initialMessage: { setup: { sessionResumption: {} } } },
        client,
        { onTranscript, onStatus },
      );
      const ws = await startTransport(transport);
      const call = consultCall("call-1", { question: "status?" });
      ws.emitCalls(call);
      await waitForFast(() => expect(listeners.size).toBe(1));
      ws.emitJson({ sessionResumptionUpdate: { resumable: true, newHandle: "old" } });
      ws.emitJson({ sessionResumptionUpdate: { resumable: true, newHandle: "latest" } });
      if (event === "close") {
        ws.emitError();
        ws.emitClose(1011);
      } else if (event === "late handle") {
        ws.emitJson({ sessionResumptionUpdate: { resumable: false } });
        ws.emitJson({ goAway: { timeLeft: "30s" } });
        expect(wsInstances).toHaveLength(1);
        ws.emitJson({ sessionResumptionUpdate: { resumable: true, newHandle: "latest" } });
        ws.emitClose(1008);
      } else {
        ws.emitJson({ goAway: { timeLeft: "30s" } });
      }
      const resumed = latestWebSocket();
      expect(resumed).not.toBe(ws);
      expect(resumed.url).toBe(ws.url);
      expect(googleLiveTestFixture.stopInputTrack).not.toHaveBeenCalled();
      resumed.emitOpen();
      expect(resumed.messages).toEqual([{ setup: { sessionResumption: { handle: "latest" } } }]);
      finishConsult(listeners);
      await waitForFast(() =>
        expect(getGoogleLiveToolOwnerState(transport).pendingCalls.size).toBe(0),
      );
      pumpMicrophone(new Float32Array(4096));
      expect(resumed.messages).toHaveLength(1);
      expect(onStatus).toHaveBeenLastCalledWith("connecting");
      ws.emitContent({ inputTranscription: { text: "late", finished: true } });
      expect(onTranscript).not.toHaveBeenCalled();
      resumed.emitJson({ setupComplete: {} });
      expectToolResponse(resumed, "call-1", REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME, {
        result: "done",
      });
      resumed.emitCalls(call);
      await flushMicrotasks();
      expect(
        request.mock.calls.filter(([method]) => method === "talk.client.toolCall"),
      ).toHaveLength(1);
      resumed.emitJson({ sessionResumptionUpdate: { resumable: true, newHandle: "next" } });
      expect(wsInstances).toHaveLength(2);
      pumpMicrophone(new Float32Array(4096));
      expect(resumed.messages.at(-1)).toMatchObject({
        realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000" } },
      });
      transport.stop();
      resumed.emitClose(1011);
      expect(wsInstances).toHaveLength(2);
      expectMediaClosed();
    },
  );

  it.each(["rejected", "stopped"] as const)(
    "releases a %s resume attempt without reconnecting again",
    async (outcome) => {
      const transport = await sessionTransport({
        ...createSession(LIVE4_URL),
        initialMessage: { setup: { sessionResumption: {} } },
      });
      const ws = await startTransport(transport);
      ws.emitJson({ sessionResumptionUpdate: { resumable: true, newHandle: "latest" } });
      ws.emitClose(1011);
      const resumed = latestWebSocket();
      resumed.emitOpen();
      if (outcome === "stopped") {
        transport.stop();
      }
      resumed.emitClose(1011);
      resumed.emitJson({ setupComplete: {} });
      expect(wsInstances).toHaveLength(2);
      expectMediaClosed();
    },
  );

  it.each([
    ["close", 1000, "Realtime connection closed"],
    ["error then close", 1000, "Realtime connection failed"],
    ["disabled", 1011, "Realtime connection closed"],
    ["invalidated", 1011, "Realtime connection closed"],
    ["authorization", 1008, "Realtime connection closed"],
  ] as const)("releases media on %s and ignores late frames", async (event, code, detail) => {
    const onStatus = vi.fn();
    const onTranscript = vi.fn();
    const transport = await sessionTransport(
      {
        ...createSession(LIVE4_URL),
        initialMessage: {
          setup:
            event === "invalidated" || event === "authorization" ? { sessionResumption: {} } : {},
        },
      },
      createClient(),
      { onStatus, onTranscript },
    );
    const ws = await startTransport(transport);
    pumpMicrophone(new Float32Array(4096));
    onStatus.mockClear();
    if (event === "error then close") {
      ws.emitError();
    }
    if (code === 1011 || code === 1008) {
      ws.emitJson({ sessionResumptionUpdate: { resumable: true, newHandle: "old" } });
      if (event === "invalidated") {
        ws.emitJson({ sessionResumptionUpdate: { resumable: false } });
      }
    }
    ws.emitClose(code);
    expect(wsInstances).toHaveLength(1);
    expect(onStatus).toHaveBeenCalledExactlyOnceWith("error", detail);
    expectMediaClosed();
    expect(audioContexts).toHaveLength(2);
    ws.emitContent({ inputTranscription: { text: "too late", finished: true } });
    await flushMicrotasks();
    expect(onTranscript).not.toHaveBeenCalled();
  });

  it.each(["status", "talk event"] as const)(
    "releases socket resources when the terminal %s callback throws",
    async (callbackKind) => {
      const transport = await createTransport(
        callbackKind === "status"
          ? {
              onStatus: vi.fn((status) => {
                if (status === "error") {
                  throw new Error("consumer failed");
                }
              }),
            }
          : {
              onTalkEvent: vi.fn((event) => {
                if (event.type === "session.closed") {
                  throw new Error("consumer failed");
                }
              }),
            },
      );

      const ws = await startTransport(transport);
      expect(() => ws.emitError()).toThrow("consumer failed");

      expectMediaClosed();
      ws.emitClose();
    },
  );

  it("finishes cleanup when the input-level callback throws during activation", async () => {
    const onInputLevel = vi.fn(() => {
      throw new Error("meter callback failed");
    });
    const transport = await createTransport({ onInputLevel });
    const { start, ws } = await beginTransport(transport);
    ws.emitOpen();
    ws.emitMessage(encodeJsonFrame({ setupComplete: {} }));
    await expect(start).resolves.toBe("ready");

    expect(() => transport.activate()).toThrow("meter callback failed");
    expect(googleLiveTestFixture.stopInputTrack).toHaveBeenCalledOnce();
    expect(inputProcessors).toHaveLength(0);
    expect(ws.readyState).toBe(3);
    for (const context of audioContexts) {
      expect(context.close).toHaveBeenCalledOnce();
    }
  });

  it("stops queued output when Google Live sends interruption", async () => {
    const { ws } = await startFixture();

    ws.emitContent(audioParts());
    await waitForFast(() => expect(createdSources).toHaveLength(1));

    const source = createdSources[0];
    ws.emitContent({ interrupted: true });

    await waitForFast(() => expect(source?.stop).toHaveBeenCalledTimes(1));
  });

  it("closes an overflowing playback response and ignores late provider audio", async () => {
    const onStatus = vi.fn();
    const { ws } = await startFixture({ onStatus });

    ws.emitContent(audioParts(4_097, "AAAA"));

    await waitForFast(() =>
      expect(onStatus).toHaveBeenCalledWith(
        "error",
        "Realtime Talk playback exceeded the browser audio buffer limit",
      ),
    );
    expect(createdSources).toHaveLength(4_096);
    expect(createdSources.every((source) => source.stop.mock.calls.length === 1)).toBe(true);
    expect(ws.readyState).toBe(3);

    ws.emitContent(audioParts(1, "AAAA"));
    await flushMicrotasks();
    expect(createdSources).toHaveLength(4_096);
  });

  it("rejects an oversized first frame before decoding provider audio", async () => {
    const onStatus = vi.fn();
    const { ws } = await startFixture({ onStatus });
    ws.emitContent(audioParts(1, "!".repeat(3_904_000)));

    await waitForFast(() =>
      expect(onStatus).toHaveBeenCalledWith(
        "error",
        "Realtime Talk playback exceeded the browser audio buffer limit",
      ),
    );
    expect(createdSources).toHaveLength(0);
    expect(ws.readyState).toBe(3);
  });

  it("publishes transcripts and plays Google Live audio frames", async () => {
    const onTranscript = vi.fn();
    const { ws } = await startFixture({ onTranscript });
    ws.emitContent({
      inputTranscription: { text: "hello", finished: true },
      outputTranscription: { text: "hi", finished: false },
      modelTurn: {
        parts: [
          { inlineData: { data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" } },
          { text: "there" },
        ],
      },
      turnComplete: true,
    });

    await waitForFast(() =>
      expect(onTranscript).toHaveBeenLastCalledWith({ role: "assistant", text: "hi", final: true }),
    );
    expect(onTranscript).toHaveBeenCalledWith({ role: "user", text: "hello", final: true });
    expect(onTranscript).toHaveBeenCalledWith({ role: "assistant", text: "hi", final: false });
    expect(onTranscript).toHaveBeenLastCalledWith({ role: "assistant", text: "hi", final: true });
    expect(onTranscript).toHaveBeenCalledTimes(3);
    expect(createdSources).toHaveLength(1);
  });

  it("stops processing the current provider message when a transcript callback closes it", async () => {
    const onTalkEvent = vi.fn();
    const onTranscript = vi.fn(() => transport.stop());
    const { transport, ws } = await startFixture({ onTalkEvent, onTranscript });
    onTalkEvent.mockClear();
    ws.emitContent({
      inputTranscription: { text: "overflow", finished: true },
      outputTranscription: { text: "too late", finished: true },
      turnComplete: true,
    });
    await flushMicrotasks();

    expect(onTranscript).toHaveBeenCalledOnce();
    expect(onTalkEvent.mock.calls.map(([event]) => event.type)).toEqual(["session.closed"]);
  });

  it("silently disposes a provisional transport and ignores its late socket events", async () => {
    const onTalkEvent = vi.fn();
    const onStatus = vi.fn();
    const transport = await createTransport({ onTalkEvent, onStatus });
    const { start, ws } = await beginTransport(transport);
    onStatus.mockClear();

    transport.stop({ emitClosed: false });
    await expect(start).resolves.toBe("cancelled");

    expect(onTalkEvent).not.toHaveBeenCalled();
    expect(ws.readyState).toBe(3);
    ws.emitOpen();
    ws.emitMessage(encodeJsonFrame({ setupComplete: {} }));

    await flushMicrotasks();
    expect(ws.sent).toStrictEqual([]);
    expect(onStatus).not.toHaveBeenCalled();
  });

  it("reports an accepted consult run even when Google Live closes before the acknowledgment", async () => {
    const acknowledgment = createDeferred<ReturnType<typeof consultRunResult>>();
    const onConsultRun = vi.fn();
    const { client, request } = toolClient(() => acknowledgment.promise);
    const { transport, ws } = await startFixture({ onConsultRun }, client);

    ws.emitCalls(consultCall("call-1", { question: "check the session" }));
    await waitForFast(() =>
      expect(request).toHaveBeenCalledWith(
        "talk.client.toolCall",
        expect.objectContaining({ callId: "call-1" }),
      ),
    );
    expect(onConsultRun).not.toHaveBeenCalled();

    transport.stop();
    acknowledgment.resolve(consultRunResult());

    await waitForFast(() =>
      expect(onConsultRun).toHaveBeenCalledExactlyOnceWith({
        runId: "run-1",
        sessionKey: "main",
      }),
    );
  });

  it("does not revive Talk status or abort an accepted consult after stop", async () => {
    const onStatus = vi.fn();
    const { listeners, client } = toolClient((method, params) => {
      expect(method).toBe("talk.client.toolCall");
      expect(params.callId).toBe("call-1");
      expect(params.name).toBe(REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME);
      return consultRunResult();
    });
    const { transport, ws } = await startFixture({ onStatus }, client);
    onStatus.mockClear();

    ws.emitCalls(consultCall("call-1", { question: "check the session" }));
    await waitForFast(() => expect(onStatus).toHaveBeenCalledWith("thinking", undefined));
    await waitForFast(() => expect(listeners.size).toBe(1));

    transport.stop();
    await waitForFast(() => expect(listeners.size).toBe(0));
    finishConsult(listeners);
    await flushMicrotasks();

    expect(client["request"]).not.toHaveBeenCalledWith("chat.abort", expect.anything());
    expect(onStatus).not.toHaveBeenCalledWith("listening");
  });

  it("streams only microphone audio to Live Translate, even for command-like speech and unexpected tool calls", async () => {
    const model = "models/gemini-4-live-translate";
    const initialMessage = { setup: { model } };
    const client = createClient();
    const request = vi.spyOn(client, "request");
    const onTranscript = vi.fn();
    const transport = await sessionTransport(
      { ...createSession(LIVE4_URL), model, initialMessage },
      client,
      { onTranscript },
    );
    const ws = await startTransport(transport);
    expect(transport.setVideoEnabled).toBeUndefined();
    expect(transport.switchCamera).toBeUndefined();
    ws.emitCalls(consultCall("consult", { question: "Status?" }), {
      id: "control",
      name: REALTIME_VOICE_AGENT_CONTROL_TOOL_NAME,
      args: { text: "cancel that" },
    });
    ws.emitContent({
      inputTranscription: { text: "Cancel that.", finished: true },
      outputTranscription: { text: "Annulez ça.", finished: true },
      ...audioParts(),
    });
    pumpMicrophone(new Float32Array([0, -1]));
    await flushMicrotasks();
    expect(request).not.toHaveBeenCalled();
    expect(googleLiveTestFixture.getUserMedia).toHaveBeenCalledOnce();
    expect(createdSources).toHaveLength(1);
    expect(onTranscript).toHaveBeenCalledWith({ role: "user", text: "Cancel that.", final: true });
    expect(onTranscript).toHaveBeenCalledWith({
      role: "assistant",
      text: "Annulez ça.",
      final: true,
    });
    expect(ws.messages).toEqual([
      initialMessage,
      { realtimeInput: { audio: { data: "AAAAgA==", mimeType: "audio/pcm;rate=16000" } } },
    ]);
    transport.stop();
  });

  describe.each(["gemini-4-live", "gemini-live-1"])("%s", (model) => {
    it.each([
      { level: undefined, scheduled: true },
      { level: "MINIMAL", scheduled: true },
      { level: "LOW", scheduled: false },
      { level: "MEDIUM", scheduled: false },
      { level: "HIGH", scheduled: false },
    ])("uses the $level tool and interaction contract", async ({ level, scheduled }) => {
      const { listeners, client } = toolClient();
      const onStatus = vi.fn();
      const onTranscript = vi.fn();
      const setup = {
        model: `models/${model}`,
        ...(level ? { generationConfig: { thinkingConfig: { thinkingLevel: level } } } : {}),
      };
      const transport = await sessionTransport(
        { ...createSession(LIVE4_URL), model, initialMessage: { setup } },
        client,
        { onStatus, onTranscript },
      );
      const ws = await startTransport(transport);
      expect(ws.messages).toEqual([{ setup }]);
      ws.emitContent({ inputTranscription: { text: "Status?" } });
      expect(onTranscript).toHaveBeenCalledExactlyOnceWith({
        role: "user",
        text: "Status?",
        final: true,
      });
      onStatus.mockClear();
      if (!scheduled) {
        ws.emitContent({ turnComplete: true, interactionStatus: "IN_PROGRESS" });
        expect(onStatus).toHaveBeenLastCalledWith("thinking");
      }
      await expectConsultDelivery(ws, listeners, "Status?", scheduled);
      if (!scheduled) {
        ws.emitContent({ turnComplete: true });
        expect(onStatus.mock.calls.map(([status]) => status)).not.toContain("listening");
        ws.emitContent({ turnComplete: true, interactionStatus: "IDLE" });
        expect(onStatus).toHaveBeenLastCalledWith("listening");
      }
      transport.stop();
    });
  });

  it.each([
    { model: undefined, scheduled: false },
    { model: "gemini-3.8-live-extended-thinking", scheduled: false },
    { model: "gemini-3.8-live", scheduled: true },
  ])("submits consults with the expected scheduling for $model", async ({ model, scheduled }) => {
    const { listeners, client } = toolClient((method) => {
      expect(method).toBe("talk.client.toolCall");
      return consultRunResult();
    });
    const transport = await sessionTransport(
      {
        ...createSession(
          "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained",
        ),
        model,
      },
      client,
    );
    const ws = await startTransport(transport);
    await expectConsultDelivery(ws, listeners, "check the session", scheduled);
    transport.stop();
  });

  it("does not retain browser tool arguments while a consult is pending", async () => {
    const client = createClient();
    vi.mocked(client["request"]).mockResolvedValue({ runId: "run-1" });
    const { transport, ws } = await startFixture({}, client);

    ws.emitCalls(consultCall("call-1", { prompt: "x".repeat(64 * 1024) }));

    await waitForFast(() =>
      expect(getGoogleLiveToolOwnerState(transport).pendingCalls.get("call-1")).toStrictEqual({
        name: REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
        cancelled: false,
        controller: expect.any(AbortController),
      }),
    );
    transport.stop();
  });

  it("answers unsupported browser tools once without retaining them", async () => {
    const transport = await createTransport();
    const ws = await startTransport(transport);

    ws.emitCalls({ id: "call-unknown", name: "unknown_tool", args: { value: 1 } });

    await waitForFast(() =>
      expectToolResponse(ws, "call-unknown", "unknown_tool", {
        error: 'Tool "unknown_tool" is not available in browser Talk',
      }),
    );
    expect(getGoogleLiveToolOwnerState(transport).pendingCalls.size).toBe(0);
    ws.emitCalls({ id: "call-unknown", name: "unknown_tool", args: { value: 2 } });
    await flushMicrotasks();
    expect(
      ws.sent
        .map((payload) => JSON.parse(payload))
        .filter((payload) => payload.toolResponse?.functionResponses?.[0]?.id === "call-unknown"),
    ).toHaveLength(1);
    transport.stop();
  });

  it("fails closed when an unsupported browser tool response cannot be sent", async () => {
    const onStatus = vi.fn();
    const { transport, ws } = await startFixture({ onStatus });
    vi.spyOn(ws, "send").mockImplementationOnce(() => {
      throw new Error("Google Live socket rejected the unsupported tool result");
    });

    ws.emitCalls({ id: "call-unknown", name: "unknown_tool", args: { value: 1 } });

    await waitForFast(() =>
      expect(onStatus).toHaveBeenCalledWith(
        "error",
        "Google Live socket rejected the unsupported tool result",
      ),
    );
    expect(getGoogleLiveToolOwnerState(transport).pendingCalls.has("call-unknown")).toBe(false);
    expect(ws.readyState).toBe(3);
  });

  it("aborts only the browser consult cancelled by Google", async () => {
    const { listeners, client } = toolClient((method, params) => {
      if (method === "chat.abort") {
        return { ok: true, aborted: true };
      }
      expect(method).toBe("talk.client.toolCall");
      return {
        runId: `run-${String(params.callId)}`,
        idempotencyKey: `run-${String(params.callId)}`,
        agentId: "main",
        agentSessionKey: "agent:main:main",
      };
    });
    const onStatus = vi.fn();
    const { transport, ws } = await startFixture({ onStatus }, client);

    ws.emitCalls(
      consultCall("call-1", { question: "first" }),
      consultCall("call-2", { question: "second" }),
    );
    await waitForFast(() => expect(listeners.size).toBe(2));
    onStatus.mockClear();

    cancelCall(ws, "call-1");

    await waitForFast(() =>
      expect(client["request"]).toHaveBeenCalledWith("chat.abort", abortTarget("run-call-1")),
    );
    expect(client["request"]).not.toHaveBeenCalledWith("chat.abort", abortTarget("run-call-2"));
    await waitForFast(() =>
      expect(getGoogleLiveToolOwnerState(transport).pendingCalls.has("call-1")).toBe(false),
    );
    expect(onStatus).not.toHaveBeenCalledWith("listening");
    expect(hasToolResponse(ws, "call-1")).toBe(false);
    expect(onStatus).not.toHaveBeenCalledWith("error", expect.anything());

    cancelCall(ws, "call-2");
    await waitForFast(() =>
      expect(client["request"]).toHaveBeenCalledWith("chat.abort", abortTarget("run-call-2")),
    );
    await waitForFast(() => expect(onStatus).toHaveBeenCalledWith("listening"));
    transport.stop();
  });

  it("aborts an initial consult request and ignores a replay of its cancelled call id", async () => {
    const toolCall = consultCall("call-1", { question: "check the session" });
    const { transport, ws, request, pending } = await cancelPendingTool(
      toolCall,
      "talk.client.toolCall",
    );
    pending.resolve({
      runId: "run-1",
      agentId: "main",
      agentSessionKey: "agent:main:main",
    });
    await waitForFast(() =>
      expect(request).toHaveBeenCalledWith("chat.abort", abortTarget("run-1")),
    );
    await waitForFast(() =>
      expect(getGoogleLiveToolOwnerState(transport).pendingCalls.has("call-1")).toBe(false),
    );

    ws.emitCalls(toolCall);
    await flushMicrotasks();
    expect(request.mock.calls.filter(([method]) => method === "talk.client.toolCall")).toHaveLength(
      1,
    );
    expect(hasToolResponse(ws, "call-1")).toBe(false);
    transport.stop();
  });

  it("aborts browser control requests without submitting their result", async () => {
    const { transport, ws, request, pending } = await cancelPendingTool(
      {
        id: "call-control",
        name: REALTIME_VOICE_AGENT_CONTROL_TOOL_NAME,
        args: { text: "status", mode: "status" },
      },
      "talk.client.steer",
    );
    pending.resolve({ ok: true, mode: "status" });
    await waitForFast(() =>
      expect(getGoogleLiveToolOwnerState(transport).pendingCalls.has("call-control")).toBe(false),
    );

    expect(request).toHaveBeenCalledExactlyOnceWith("talk.client.steer", expect.anything());
    expect(hasToolResponse(ws, "call-control")).toBe(false);
    transport.stop();
  });

  it("fails closed before evicting seen browser tool-call ids", async () => {
    const onStatus = vi.fn();
    const { ws } = await startFixture({ onStatus });
    ws.emitCalls(
      ...Array.from({ length: 1_024 }, (_, index) => ({
        id: `call-${index}`,
        name: "unknown_tool",
      })),
    );
    await flushMicrotasks();
    expect(ws.sent).toHaveLength(1_025);
    expect(ws.readyState).toBe(1);
    ws.emitCalls({ id: "overflow", name: "unknown_tool", args: {} });

    await flushMicrotasks();
    expect(onStatus).toHaveBeenCalledWith("error", "Google Live tool-call session limit exceeded");
    expect(ws.readyState).toBe(3);
    expect(ws.sent).toHaveLength(1_025);
  });
});
