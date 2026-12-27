import { KeysClaimRequest, OlmMachine } from "@matrix-org/matrix-sdk-crypto-wasm";
import { ConnectionError } from "matrix-js-sdk/lib/http-api/index.js";
import { createClient, MatrixEvent, Room } from "matrix-js-sdk/lib/matrix.js";
import { EventStatus } from "matrix-js-sdk/lib/models/event-status.js";
import { RustCrypto } from "matrix-js-sdk/lib/rust-crypto/rust-crypto.js";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { expect, it, vi } from "vitest";
import { MatrixClient } from "../sdk.js";
import { MatrixMessageWireDispatchGuards } from "./message-wire-dispatch.js";
import { captureMatrixSendCurrentness, withMatrixSendCurrentness } from "./send-currentness.js";
import { MatrixSendScheduler } from "./send-scheduler.js";
import { clearTestUndiciRuntimeDepsOverride, stubRuntimeFetch } from "./undici.test-support.js";

const userId = "@bot:example.org";

async function encryptedRoom(client: ReturnType<typeof createClient>) {
  await client.initRustCrypto({ useIndexedDB: false });
  const crypto = client.getCrypto();
  expect.assert(crypto instanceof RustCrypto);
  const room = new Room("!first:example.org", client, userId);
  const encryption = new MatrixEvent({
    room_id: room.roomId,
    type: "m.room.encryption",
    state_key: "",
    content: { algorithm: "m.megolm.v1.aes-sha2" },
  });
  room.currentState.setStateEvents([encryption]);
  client.store.storeRoom(room);
  return { crypto, room, encryption };
}

function createScheduler() {
  return new MatrixSendScheduler({}, new MatrixMessageWireDispatchGuards());
}

function message() {
  return new MatrixEvent({
    room_id: "!first:example.org",
    type: "m.room.message",
    content: { msgtype: "m.text", body: "hello" },
  });
}

it("does not retry a send when the connection drops", async () => {
  const scheduler = createScheduler();
  const disconnected = new ConnectionError("connection lost");
  let attempts = 0;
  scheduler.setProcessFunction(async () => {
    if (++attempts === 1) {
      throw disconnected;
    }
    return { event_id: "$retried" };
  });

  await expect(scheduler.queueEvent(message())).rejects.toBe(disconnected);
  expect(attempts).toBe(1);
});

it("keeps a reaction in order across rooms when preparing the first message fails", async () => {
  const scheduler = createScheduler();
  const first = message();
  const reaction = new MatrixEvent({
    room_id: "!second:example.org",
    type: "m.reaction",
    content: { "m.relates_to": { rel_type: "m.annotation", event_id: "$target", key: "ok" } },
  });
  const preparationError = new Error("cannot prepare message");
  const calls: string[] = [];
  scheduler.setProcessFunction(async (event) => {
    calls.push(event.getType());
    if (event === first) {
      throw preparationError;
    }
    return { event_id: "$reaction" };
  });

  const sending = scheduler.queueEvent(first);
  const reacting = scheduler.queueEvent(reaction);
  expect.assert(sending !== null && reacting !== null);
  const queue = scheduler.getQueueForEvent(reaction)?.map((event) => event.getType());
  const results = await Promise.allSettled([sending, reacting]);
  expect(queue).toEqual(["m.room.message", "m.reaction"]);
  expect(calls).toEqual(queue);
  expect(results).toEqual([
    { status: "rejected", reason: preparationError },
    { status: "fulfilled", value: { event_id: "$reaction" } },
  ]);

  const topic = new MatrixEvent({ type: "m.room.topic", state_key: "", content: { topic: "hi" } });
  expect(scheduler.queueEvent(topic)).toBeNull();
});

it.each(["key sharing", "key query", "dispatch", "guarded dispatch"])(
  "sends the next room's message when %s fails for an encrypted event",
  async (reason) => {
    const sent: string[] = [];
    const owner = {};
    const guards = new MatrixMessageWireDispatchGuards();
    let current = true;
    let queries = 0;
    const changed = new Error("live room changed");
    const assertRoom = () => {
      if (!current) {
        throw changed;
      }
    };
    const client = createClient({
      baseUrl: "https://matrix.example.org",
      userId,
      deviceId: "DEVICE",
      accessToken: "test-token",
      scheduler: new MatrixSendScheduler(owner, guards),
      fetchFn: async (url, init) => {
        const href = url instanceof Request ? url.url : url;
        const path = decodeURIComponent(new URL(href).pathname);
        if (path.endsWith("/keys/query")) {
          queries++;
        }
        guards.captureCurrentness(url, init, captureMatrixSendCurrentness(owner))?.();
        if (path.includes("/send/")) {
          sent.push(path);
        }
        return Response.json({ event_id: "$second" });
      },
    });

    try {
      const { crypto, room } = await encryptedRoom(client);
      const failure = new ConnectionError("key sharing failed");
      vi.spyOn(crypto, "encryptEvent").mockImplementation(async (event) => {
        if (reason === "key sharing") {
          throw failure;
        }
        current = false;
        if (reason === "key query") {
          // This uses the SDK's outgoing key request processor and its own retry loop.
          await crypto.maybeAcceptKeyBundle(room.roomId, "@peer:example.org");
          return;
        }
        event.makeEncrypted("m.room.encrypted", { ciphertext: "fixture" }, "fixture", "fixture");
      });

      const first = guards.run({
        transactionId: "first",
        guard: reason === "guarded dispatch" ? async () => {} : undefined,
        run: () =>
          withMatrixSendCurrentness(owner, assertRoom, () =>
            client.sendTextMessage(room.roomId, "first", "first"),
          ),
      });
      const results = await Promise.allSettled([
        first,
        client.sendTextMessage("!second:example.org", "second"),
      ]);
      expect(queries).toBe(reason === "key query" ? 1 : 0);
      const expectedError = reason === "key sharing" ? failure : expect.any(ConnectionError);
      expect(results).toEqual([
        { status: "rejected", reason: reason === "key query" ? changed : expectedError },
        { status: "fulfilled", value: { event_id: "$second" } },
      ]);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("/rooms/!second:example.org/send/m.room.message/");
    } finally {
      client.stopClient();
    }
  },
);

it.each(["in flight", "canceled during backoff", "active during backoff"])(
  "preserves delivery across rooms with a key claim %s",
  async (phase) => {
    class TestClient extends MatrixClient {
      readonly sdk = this.client;
    }
    const client = new TestClient("http://127.0.0.1:8008", "fixture-token", {
      userId,
      deviceId: "DEVICE",
      ssrfPolicy: { allowPrivateNetwork: true },
    });
    const sender = new AbortController();
    const started = createDeferred<AbortSignal>();
    const response = createDeferred<Response>();
    const canceled = new Error("sender canceled");
    const sent: string[] = [];
    let claims = 0;
    stubRuntimeFetch(async (url, init) => {
      const path = decodeURIComponent(new URL(url instanceof Request ? url.url : url).pathname);
      if (path.endsWith("/room_keys/version")) {
        return Response.json({ errcode: "M_NOT_FOUND" }, { status: 404 });
      }
      if (path.endsWith("/keys/upload")) {
        return Response.json({ one_time_key_counts: { signed_curve25519: 50 } });
      }
      if (path.endsWith("/keys/claim")) {
        if (++claims > 1) {
          return Response.json({ one_time_keys: {} });
        }
        const signal = init?.signal;
        expect.assert(signal);
        signal.addEventListener("abort", () => response.reject(signal.reason), { once: true });
        started.resolve(signal);
        return response.promise;
      }
      if (path.includes("/send/")) {
        sent.push(path);
        return Response.json({ event_id: path.includes("!first:") ? "$first" : "$second" });
      }
      return Response.json({ device_keys: { [userId]: {} } });
    });

    try {
      const { crypto, room, encryption } = await encryptedRoom(client.sdk);
      await crypto.onCryptoEvent(room, encryption);
      // Keep the SDK session manager, HTTP retry loop and queue in the test.
      vi.spyOn(OlmMachine.prototype, "getMissingSessions").mockResolvedValueOnce(
        new KeysClaimRequest(
          "claim",
          JSON.stringify({ one_time_keys: { "@peer:example.org": { PEER: "signed_curve25519" } } }),
        ),
      );
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const timers = vi.spyOn(globalThis, "setTimeout");
      const first = withMatrixSendCurrentness(
        client,
        () => sender.signal.throwIfAborted(),
        () => client.sdk.sendTextMessage(room.roomId, "first", "txn-first"),
        sender.signal,
      );
      const results = Promise.allSettled([
        first,
        client.sdk.sendTextMessage("!second:example.org", "second"),
      ]);
      try {
        const signal = await Promise.race([started.promise, first.then(() => undefined)]);
        expect.assert(signal);
        if (phase === "in flight") {
          sender.abort(canceled);
          await vi.advanceTimersByTimeAsync(0);
          // A single claim can also repair sessions for unrelated devices. The
          // next room can send before this response arrives, without losing it.
          expect(signal.aborted).toBe(false);
          expect(sent).toHaveLength(1);
          expect(room.getEventForTxnId("txn-first")?.status).toBe(EventStatus.ENCRYPTING);
          response.resolve(Response.json({ one_time_keys: {} }));
        } else {
          response.resolve(
            Response.json(
              { errcode: "M_LIMIT_EXCEEDED", error: "retry later" },
              { status: 429, headers: { "Retry-After": "17" } },
            ),
          );
          await vi.advanceTimersByTimeAsync(0);
          expect(timers.mock.calls.some(([, ms]) => ms === 17_000)).toBe(true);
          if (phase === "canceled during backoff") {
            sender.abort(canceled);
          }
          await vi.advanceTimersByTimeAsync(16_999);
          expect(claims).toBe(1);
          expect(sent).toHaveLength(phase === "canceled during backoff" ? 1 : 0);
          expect(room.getEventForTxnId("txn-first")?.status).toBe(EventStatus.ENCRYPTING);
          await vi.advanceTimersByTimeAsync(1);
        }
        const [initial, next] = await results;
        if (phase === "active during backoff") {
          expect(initial).toEqual({ status: "fulfilled", value: { event_id: "$first" } });
          expect(claims).toBe(2);
          expect(sent).toHaveLength(2);
          expect(sent[0]).toContain("/rooms/!first:example.org/send/m.room.encrypted/");
        } else {
          expect.assert(initial.status === "rejected");
          expect(initial.reason).toBe(canceled);
          expect(claims).toBe(1);
          expect(sent).toHaveLength(1);
        }
        expect(next).toEqual({ status: "fulfilled", value: { event_id: "$second" } });
        expect(sent.at(-1)).toContain("/rooms/!second:example.org/send/m.room.message/");
      } finally {
        response.resolve(Response.json({ one_time_keys: {} }));
        await vi.advanceTimersByTimeAsync(17_000);
        await results;
      }
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
      await client.stopWithoutPersist();
      clearTestUndiciRuntimeDepsOverride();
    }
  },
);
