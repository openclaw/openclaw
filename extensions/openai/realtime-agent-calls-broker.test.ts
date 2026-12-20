import { setImmediate as nextEventLoopTurn } from "node:timers/promises";
import type { RealtimeVoiceGatewayControl } from "openclaw/plugin-sdk/realtime-voice";
import { expect, it, vi } from "vitest";
import {
  AUDIO_ONLY_SDP,
  createBroker,
  emitSideband,
  parseSent,
  postOffer,
  reserveSession,
} from "./realtime-quicksilver.test-helpers.js";

it("routes a spoken stop once and keeps the router call usable after host cancellation", async () => {
  const { realtime, sockets } = createBroker({
    fetchImpl: async () =>
      new Response("audio-answer", {
        headers: { "content-type": "application/sdp", location: "/calls/test-handle" },
      }),
  });
  const work = Promise.withResolvers<{ text: string }>();
  const runAgentConsult = vi
    .fn(async () => ({ text: "Next answer" }))
    .mockReturnValueOnce(work.promise);
  const handleDelegationInput = vi.fn<
    NonNullable<RealtimeVoiceGatewayControl["handleDelegationInput"]>
  >((text, respond) => {
    if (text !== "stop") {
      return "consult";
    }
    work.reject(new DOMException("Stopped", "AbortError"));
    respond("Stopped.");
    respond("Duplicate response");
    return "control";
  });
  try {
    const request = await reserveSession(realtime, {
      providerConfig: {},
      model: "router/voice",
      agentCallsUrl: "https://voice.example/calls",
      clientControl: { owner: "gateway" },
      gatewayControl: { bindBridge: vi.fn(), bindControl: vi.fn(), handleDelegationInput },
      runAgentConsult,
    });
    await postOffer(realtime, { token: request.clientSecret, body: AUDIO_ONLY_SDP });
    const socket = sockets[0]!;
    emitSideband(socket, { type: "controller.registered" });
    emitSideband(socket, { type: "agent.ready" });
    const delegate = (id: string, task: string) =>
      emitSideband(socket, { type: "delegation.created", request_id: id, task });
    delegate("one", "Long task");
    await nextEventLoopTurn();
    expect(runAgentConsult).toHaveBeenCalledOnce();
    delegate("two", "stop");
    delegate("two", "stop");
    await nextEventLoopTurn();
    expect(handleDelegationInput).toHaveBeenCalledTimes(2);
    expect(runAgentConsult).toHaveBeenCalledOnce();
    expect(socket.closed).toBe(false);
    const canceled = {
      type: "delegation.result",
      request_id: "one",
      text: "The request was canceled.",
    };
    expect(parseSent(socket)).toContainEqual(canceled);
    delegate("one", "Long task");
    delegate("three", "Next task");
    await nextEventLoopTurn();
    expect(runAgentConsult).toHaveBeenCalledTimes(2);
    expect(parseSent(socket)).toEqual([
      { type: "delegation.result", request_id: "two", text: "Stopped." },
      canceled,
      canceled,
      { type: "delegation.result", request_id: "three", text: "Next answer" },
    ]);
  } finally {
    work.resolve({ text: "cleanup" });
    await realtime.cleanup();
  }
});

it("returns direct SDP while the selected agent's call waits for the router controller", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
    if (!(init?.body instanceof FormData)) {
      throw new Error("Missing multipart call");
    }
    const session = init.body.get("session");
    expect(JSON.parse(String(session))).toMatchObject({ voice: "SoftVoice" });
    return new Response("audio-answer", {
      headers: { "content-type": "application/sdp", location: "/calls/test-handle" },
    });
  });
  const { realtime, sockets, socketRequests } = createBroker({ fetchImpl });
  const onReady = vi.fn(),
    onUnavailable = vi.fn(),
    runAgentConsult = vi.fn(async () => ({ text: "Synthetic value 83" }));
  try {
    const request = await reserveSession(
      realtime,
      {
        providerConfig: {},
        model: "router/voice",
        voice: "SoftVoice",
        agentCallsUrl: "https://voice.example/calls",
        clientControl: { owner: "gateway" },
        gatewayControl: { bindBridge: vi.fn(), bindControl: vi.fn(), onReady, onUnavailable },
        runAgentConsult,
      },
      { type: "api-key", token: "test-router-key" },
    );
    expect(request.voice).toBe("SoftVoice");
    expect(request.clientSecret).not.toBe("test-router-key");
    const response = await postOffer(realtime, {
      token: request.clientSecret,
      body: AUDIO_ONLY_SDP,
    });
    expect(response.res.statusCode).toBe(200);
    expect(response.readBody()).toBe("audio-answer");
    expect(onReady).not.toHaveBeenCalled();
    expect(socketRequests).toEqual([
      {
        url: "wss://voice.example/calls/test-handle/control",
        headers: { Authorization: "Bearer test-router-key" },
      },
    ]);
    const socket = sockets[0]!;
    emitSideband(socket, { type: "controller.registered" });
    emitSideband(socket, { type: "agent.ready" });
    expect(onReady).toHaveBeenCalledOnce();
    emitSideband(socket, {
      type: "delegation.created",
      request_id: "id",
      task: "Return the fresh value",
    });
    await vi.waitFor(() =>
      expect(socket.sent.map((text) => JSON.parse(text))).toContainEqual({
        type: "delegation.result",
        request_id: "id",
        text: "Synthetic value 83",
      }),
    );
    emitSideband(socket, { type: "provider.unavailable" });
    expect(onUnavailable).toHaveBeenCalledOnce();
    await realtime.broker.cancelBrowserSession(request);
    expect(socket.sent.map((text) => JSON.parse(text))).toContainEqual({ type: "session.close" });
  } finally {
    await realtime.cleanup();
  }
});
