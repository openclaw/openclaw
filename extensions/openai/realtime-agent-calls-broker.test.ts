import { expect, it, vi } from "vitest";
import {
  AUDIO_ONLY_SDP,
  createBroker,
  emitSideband,
  postOffer,
  reserveSession,
} from "./realtime-quicksilver.test-helpers.js";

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
