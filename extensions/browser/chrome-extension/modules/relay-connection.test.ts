import { afterEach, expect, it, vi } from "vitest";
import {
  AUTH_INSTANCE_ID,
  AUTH_SERVER_NONCE,
  AUTH_SESSION_ID,
  configureFakeWebSockets,
  FakeWebSocket,
} from "../background.test-support.js";
import { computeRelayAuthProof } from "./relay-auth-v2-crypto.js";
import { verifyLegacyRelayOwner, verifyRelayAuthV2 } from "./relay-connection.js";

afterEach(() => vi.unstubAllGlobals());

it.each([undefined, AUTH_SESSION_ID])(
  "binds an older-host probe to the expected instance %s",
  async (expectedInstanceId) => {
    const token = "a".repeat(64);
    const relayUrl = "ws://127.0.0.1:18797/extension";
    const sockets: FakeWebSocket[] = [];
    configureFakeWebSockets({ sockets, deferSocketClose: false });
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const probe = verifyRelayAuthV2({ token, relayUrl, expectedInstanceId });
    const outcome = expectedInstanceId
      ? expect(probe).rejects.toThrow("serving owner changed")
      : expect(probe).resolves.toBe(AUTH_INSTANCE_ID);
    const socket = sockets[0]!;
    socket.open();
    await vi.waitFor(() => expect(socket.send).toHaveBeenCalled());
    const hello = JSON.parse(socket.send.mock.calls[0]![0]);
    const issuedAtMs = Date.now();
    const fields = {
      keyId: hello.keyId,
      instanceId: AUTH_INSTANCE_ID,
      sessionId: AUTH_SESSION_ID,
      clientNonce: hello.clientNonce,
      serverNonce: AUTH_SERVER_NONCE,
      issuedAtMs,
      expiresAtMs: issuedAtMs + 10_000,
      role: "extension" as const,
      transport: "websocket" as const,
      method: "GET" as const,
      resource: "/extension",
      flow: "extension" as const,
    };
    socket.receive({
      type: "auth.challenge",
      v: 2,
      ...fields,
      serverProof: await computeRelayAuthProof(token, "server", fields),
    });
    await vi.waitFor(() => expect(socket.send).toHaveBeenCalledTimes(2));
    const response = JSON.parse(socket.send.mock.calls[1]![0]);
    expect(socket.close).not.toHaveBeenCalled();
    socket.receive({
      type: "auth.ok",
      v: 2,
      sessionId: fields.sessionId,
      acceptProof: await computeRelayAuthProof(token, "accept", fields, response.clientProof),
    });
    await outcome;
    expect(socket.close).toHaveBeenCalledOnce();
    expect(socket.send.mock.calls.map(([raw]) => JSON.parse(raw).type)).toEqual([
      "auth.hello",
      "auth.response",
    ]);
  },
);

it.each([false, true])(
  "accepts only exact old serving-owner status (modern=%s)",
  async (modern) => {
    const token = "a".repeat(64);
    const sockets: FakeWebSocket[] = [];
    configureFakeWebSockets({ sockets, deferSocketClose: false });
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const probe = verifyLegacyRelayOwner({ token, port: 18797, profile: "chrome" });
    const outcome = modern
      ? expect(probe).rejects.toThrow("not a verified older owner")
      : expect(probe).resolves.toBe(AUTH_INSTANCE_ID);
    const socket = sockets[0]!;
    socket.open();
    await vi.waitFor(() => expect(socket.send).toHaveBeenCalled());
    const hello = JSON.parse(socket.send.mock.calls[0]![0]);
    const issuedAtMs = Date.now();
    const fields = {
      keyId: hello.keyId,
      instanceId: AUTH_INSTANCE_ID,
      sessionId: AUTH_SESSION_ID,
      clientNonce: hello.clientNonce,
      serverNonce: AUTH_SERVER_NONCE,
      issuedAtMs,
      expiresAtMs: issuedAtMs + 10000,
      role: "cdp" as const,
      transport: "websocket" as const,
      method: "GET" as const,
      resource: "/_openclaw/relay/owner?port=18797&profile=chrome&owner=" + AUTH_INSTANCE_ID,
      flow: "owner" as const,
    };
    socket.receive({
      type: "auth.challenge",
      v: 2,
      ...fields,
      serverProof: await computeRelayAuthProof(token, "server", fields),
    });
    await vi.waitFor(() => expect(socket.send).toHaveBeenCalledTimes(2));
    const response = JSON.parse(socket.send.mock.calls[1]![0]);
    socket.receive({
      type: "auth.ok",
      v: 2,
      sessionId: fields.sessionId,
      acceptProof: await computeRelayAuthProof(token, "accept", fields, response.clientProof),
    });
    await vi.waitFor(() => expect(socket.send).toHaveBeenCalledTimes(3));
    expect(JSON.parse(socket.send.mock.calls[2]![0])).toEqual({ id: 1, op: "ready", timeoutMs: 0 });
    socket.receive({
      id: 1,
      result: {
        ready: true,
        allowLegacyAuth: false,
        identity: null,
        generation: 0,
        ...(modern ? { minimumAuthVersion: 2, v2ExpiresAt: "2030-01-01T00:00:00.000Z" } : {}),
      },
    });
    await outcome;
    expect(socket.close).toHaveBeenCalledOnce();
    expect(socket.send.mock.calls.slice(2).map(([raw]) => JSON.parse(raw).op)).toEqual(
      modern ? ["ready"] : ["ready", "close"],
    );
  },
);
