import { KeysClaimRequest, OlmMachine } from "@matrix-org/matrix-sdk-crypto-wasm";
import { ConnectionError } from "matrix-js-sdk/lib/http-api/index.js";
import { createClient, MatrixEvent, Room, RoomEvent } from "matrix-js-sdk/lib/matrix.js";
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

async function createCryptoRoom(
  client: ReturnType<typeof createClient>,
  initial: "encrypted" | "plaintext" = "encrypted",
) {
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
  if (initial === "encrypted") {
    room.currentState.setStateEvents([encryption]);
  }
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

it("keeps a reaction behind its room's message when preparation fails", async () => {
  const scheduler = createScheduler();
  const first = message();
  const reaction = new MatrixEvent({
    room_id: first.getRoomId(),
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
      const { crypto, room } = await createCryptoRoom(client);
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

function createTestClient() {
  class TestClient extends MatrixClient {
    readonly sdk = this.client;

    setSync(state: "SYNCING" | "RECONNECTING", fromCache = false) {
      this.currentSyncState = state;
      this.currentSyncFromCache = fromCache;
    }
  }
  return new TestClient("http://127.0.0.1:8008", "fixture-token", {
    userId,
    deviceId: "DEVICE",
    ssrfPolicy: { allowPrivateNetwork: true },
  });
}

function stubSdkFetch(
  handle: (path: string, init?: RequestInit) => Response | Promise<Response> | undefined,
) {
  stubRuntimeFetch(async (url, init) => {
    const path = decodeURIComponent(new URL(url instanceof Request ? url.url : url).pathname);
    if (path.endsWith("/room_keys/version")) {
      return Response.json({ errcode: "M_NOT_FOUND" }, { status: 404 });
    }
    if (path.endsWith("/keys/upload")) {
      return Response.json({ one_time_key_counts: { signed_curve25519: 50 } });
    }
    return handle(path, init) ?? Response.json({ device_keys: { [userId]: {} } });
  });
}

it.each([
  "in flight",
  "left in flight",
  "canceled during backoff",
  "left during backoff",
  "active during backoff",
])("preserves delivery across rooms with a key claim %s", async (phase) => {
  const client = createTestClient();
  const sender = new AbortController();
  const started = createDeferred<AbortSignal>();
  const response = createDeferred<Response>();
  const canceled = new Error("sender canceled");
  const sent: string[] = [];
  let claims = 0;
  stubSdkFetch((path, init) => {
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
    return undefined;
  });

  try {
    const { crypto, room, encryption } = await createCryptoRoom(client.sdk);
    await crypto.onCryptoEvent(room, encryption);
    room.updateMyMembership("join");
    client.setSync("SYNCING");
    const membershipListeners = room.listenerCount(RoomEvent.MyMembership);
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
      () => client.sendMessage(room.roomId, { msgtype: "m.text", body: "first" }, "txn-first"),
      sender.signal,
    );
    const signal = await Promise.race([started.promise, first.then(() => undefined)]);
    expect.assert(signal);
    const second = client.sdk.sendTextMessage("!second:example.org", "second");
    const results = Promise.allSettled([first, second]);
    const left = phase === "left in flight" || phase === "left during backoff";
    const retire = () => {
      if (left) {
        room.updateMyMembership("leave");
        room.updateMyMembership("join");
      } else {
        sender.abort(canceled);
      }
    };
    try {
      const other = new Room("!unrelated:example.org", client.sdk, userId);
      other.updateMyMembership("leave");
      await vi.advanceTimersByTimeAsync(0);
      // Even an active key claim must not delay a ready message in another room.
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("/rooms/!second:example.org/send/m.room.message/");
      await expect(second).resolves.toEqual({ event_id: "$second" });
      if (phase === "in flight" || phase === "left in flight") {
        retire();
        await vi.advanceTimersByTimeAsync(0);
        // A single claim can also repair sessions for unrelated devices.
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
        if (phase !== "active during backoff") {
          retire();
        }
        await vi.advanceTimersByTimeAsync(16_999);
        expect(claims).toBe(1);
        expect(sent).toHaveLength(1);
        expect(room.getEventForTxnId("txn-first")?.status).toBe(EventStatus.ENCRYPTING);
        await vi.advanceTimersByTimeAsync(1);
      }
      const [initial, next] = await results;
      if (phase === "active during backoff") {
        expect(initial).toEqual({ status: "fulfilled", value: "$first" });
        expect(claims).toBe(2);
        expect(sent).toHaveLength(2);
        expect(sent[1]).toContain("/rooms/!first:example.org/send/m.room.encrypted/");
      } else {
        expect.assert(initial.status === "rejected");
        if (left) {
          expect(sender.signal.aborted).toBe(false);
          expect(initial.reason).toMatchObject({
            message: expect.stringContaining("room changed"),
          });
        } else {
          expect(initial.reason).toBe(canceled);
        }
        expect(claims).toBe(1);
        expect(sent).toHaveLength(1);
      }
      expect(next).toEqual({ status: "fulfilled", value: { event_id: "$second" } });
      expect(room.listenerCount(RoomEvent.MyMembership)).toBe(membershipListeners);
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
});

it.each(["connected", "reconnecting", "left", "canceled", "cached"] as const)(
  "retries the same encrypted request only for a current sender and room (%s)",
  async (state) => {
    const client = createTestClient();
    const sender = new AbortController();
    const canceled = new Error("caller retired");
    const puts: { path: string; body: RequestInit["body"] }[] = [];
    stubSdkFetch((path, init) => {
      if (!path.includes("/send/")) {
        return undefined;
      }
      puts.push({ path, body: init?.body });
      if (puts.length === 1) {
        if (state !== "connected") {
          client.setSync("RECONNECTING", state === "cached");
        }
        if (state === "left") {
          client.sdk.getRoom("!first:example.org")?.updateMyMembership("leave");
        } else if (state === "canceled") {
          sender.abort(canceled);
        }
        return Response.json(
          { errcode: "M_LIMIT_EXCEEDED", error: "retry later", retry_after_ms: 1 },
          { status: 429 },
        );
      }
      return Response.json({ event_id: "$retried" });
    });

    try {
      const { crypto, room, encryption } = await createCryptoRoom(client.sdk);
      room.updateMyMembership("join");
      await crypto.onCryptoEvent(room, encryption);
      client.setSync("SYNCING");
      const sent = withMatrixSendCurrentness(
        client,
        () => sender.signal.throwIfAborted(),
        () => client.sendMessage(room.roomId, { msgtype: "m.text", body: "first" }, "txn"),
        sender.signal,
      );
      if (state === "connected" || state === "reconnecting") {
        await expect(sent).resolves.toBe("$retried");
        expect(puts).toHaveLength(2);
        expect(puts[1]).toEqual(puts[0]);
      } else {
        await expect(sent).rejects.toThrow(state === "canceled" ? canceled : "room changed");
        expect(puts).toHaveLength(1);
      }
      expect(puts[0]?.path).toContain("/rooms/!first:example.org/send/m.room.encrypted/txn");
    } finally {
      await client.stopWithoutPersist();
      clearTestUndiciRuntimeDepsOverride();
    }
  },
);

const image = { msgtype: "m.image", body: "photo.png", url: "mxc://example.org/plain" };
const encryptedImage = {
  msgtype: image.msgtype,
  body: image.body,
  file: {
    url: "mxc://example.org/encrypted",
    key: { alg: "A256CTR", key_ops: ["encrypt", "decrypt"], kty: "oct", k: "key", ext: true },
    iv: "iv",
    hashes: { sha256: "hash" },
    v: "v2",
  },
};

it.each(["room state", "crypto memory", "SDK", "dispatch", "crypto at dispatch"] as const)(
  "stops a queued plaintext send when %s enables encryption",
  async (source) => {
    const client = createTestClient();
    const first = createDeferred<Response>();
    const puts: string[] = [];
    stubSdkFetch((path) => {
      if (path.includes("/state/m.room.encryption")) {
        return Response.json({ errcode: "M_NOT_FOUND" }, { status: 404 });
      }
      if (path.includes("/send/")) {
        puts.push(path);
        return puts.length === 1 ? first.promise : Response.json({ event_id: "$later" });
      }
      return undefined;
    });
    try {
      const { crypto, room, encryption } = await createCryptoRoom(client.sdk, "plaintext");
      room.updateMyMembership("join");
      client.setSync("SYNCING");
      const encryptEvent = crypto.encryptEvent.bind(crypto);
      const encrypt = vi.spyOn(crypto, "encryptEvent");
      const alreadyEncrypted = source === "SDK";
      const original = { ...image };
      const pending = Promise.allSettled([
        client.sdk.sendTextMessage(room.roomId, "first"),
        client.sendMessage(room.roomId, original, "txn", async () => {
          if (source === "dispatch") {
            room.currentState.setStateEvents([encryption]);
          } else if (source === "crypto at dispatch") {
            await crypto.onCryptoEvent(room, encryption);
          }
        }),
      ]);
      try {
        await expect.poll(() => room.getEventForTxnId("txn")?.status).toBe(EventStatus.QUEUED);
        if (source === "room state") {
          room.currentState.setStateEvents([encryption]);
        } else if (source === "crypto memory" || alreadyEncrypted) {
          await crypto.onCryptoEvent(room, encryption);
          if (alreadyEncrypted) {
            await crypto.encryptEvent(message(), room);
            encrypt.mockClear();
            vi.spyOn(crypto, "isEncryptionEnabledInRoom").mockResolvedValueOnce(false);
          }
        }
        client.setSync("RECONNECTING");
      } finally {
        first.resolve(Response.json({ event_id: "$first" }));
      }
      const [sent, refused] = await pending;
      expect(sent).toEqual({ status: "fulfilled", value: { event_id: "$first" } });
      expect.assert(refused.status === "rejected");
      expect(refused.reason).toMatchObject({
        message: expect.stringContaining("encryption changed"),
      });
      expect(encrypt).toHaveBeenCalledTimes(alreadyEncrypted ? 1 : 0);
      expect(puts).toHaveLength(1);
      const pendingEvent = room.getEventForTxnId("txn");
      expect(pendingEvent?.isEncrypted()).toBe(alreadyEncrypted);
      expect(pendingEvent?.status).toBe(EventStatus.NOT_SENT);
      client.setSync("SYNCING");
      if (source === "room state" || source === "dispatch") {
        await crypto.onCryptoEvent(room, encryption);
      }
      encrypt.mockImplementationOnce((event, target) => {
        expect(event.getContent()).toEqual(encryptedImage);
        return encryptEvent(event, target);
      });
      const retry = () => client.sendMessage(room.roomId, encryptedImage, "txn");
      await expect(retry()).resolves.toBe("$later");
      await expect(retry()).resolves.toBe("$later");
      expect(room.getEventForTxnId("txn")).toBe(pendingEvent);
      expect(encrypt).toHaveBeenCalledTimes(alreadyEncrypted ? 2 : 1);
      expect(original).toEqual(image);
      expect(pendingEvent?.getContent()).toEqual(encryptedImage);
      expect(puts).toHaveLength(2);
      expect(puts[1]).toContain("/rooms/!first:example.org/send/m.room.encrypted/txn");
    } finally {
      vi.restoreAllMocks();
      await client.stopWithoutPersist();
      clearTestUndiciRuntimeDepsOverride();
    }
  },
);

it("keeps a rate-limited plaintext attachment when encryption changes", async () => {
  const client = createTestClient();
  const puts: string[] = [];
  try {
    const { room, encryption } = await createCryptoRoom(client.sdk, "plaintext");
    room.updateMyMembership("join");
    client.setSync("SYNCING");
    stubSdkFetch((path) => {
      if (path.includes("/state/m.room.encryption")) {
        return Response.json({ errcode: "M_NOT_FOUND" }, { status: 404 });
      }
      if (path.includes("/send/")) {
        puts.push(path);
        room.currentState.setStateEvents([encryption]);
        return Response.json(
          { errcode: "M_LIMIT_EXCEEDED", error: "retry later", retry_after_ms: 1 },
          { status: 429 },
        );
      }
      return undefined;
    });
    await expect(client.sendMessage(room.roomId, image, "txn")).rejects.toThrow(
      "encryption changed",
    );
    await expect(client.sendMessage(room.roomId, encryptedImage, "txn")).rejects.toThrow(
      "unencrypted media",
    );
    expect(room.getEventForTxnId("txn")?.getContent()).toEqual(image);
    expect(puts).toHaveLength(1);
    expect(puts[0]).toContain("/rooms/!first:example.org/send/m.room.message/txn");
  } finally {
    await client.stopWithoutPersist();
    clearTestUndiciRuntimeDepsOverride();
  }
});

it.each(["lost response", "redirect"])(
  "keeps the original transaction path after a plaintext PUT with a %s",
  async (failure) => {
    const client = createTestClient();
    const puts: string[] = [];
    try {
      const { crypto, room, encryption } = await createCryptoRoom(client.sdk, "plaintext");
      room.updateMyMembership("join");
      client.setSync("SYNCING");
      stubSdkFetch((path) => {
        if (path.includes("/state/m.room.encryption")) {
          return Response.json({ errcode: "M_NOT_FOUND" }, { status: 404 });
        }
        if (path.includes("/send/")) {
          puts.push(path);
          if (puts.length === 1) {
            room.currentState.setStateEvents([encryption]);
            if (failure === "redirect") {
              return new Response(null, { status: 307, headers: { location: "/next" + path } });
            }
            throw new Error("response lost");
          }
          return Response.json({ event_id: "$duplicate" });
        }
        return undefined;
      });
      const send = () =>
        client.sendMessage(room.roomId, { msgtype: "m.text", body: "hello" }, "txn");
      await expect(send()).rejects.toThrow();
      const pending = room.getEventForTxnId("txn");
      expect(pending?.status).toBe(EventStatus.NOT_SENT);
      await crypto.onCryptoEvent(room, encryption);
      await expect(send()).rejects.toThrow("transaction");
      expect(room.getEventForTxnId("txn")).toBe(pending);
      expect(pending?.status).toBe(EventStatus.NOT_SENT);
      expect(pending?.isEncrypted()).toBe(false);
      expect(puts).toHaveLength(1);
      expect(puts[0]).toContain("/rooms/!first:example.org/send/m.room.message/txn");
    } finally {
      await client.stopWithoutPersist();
      clearTestUndiciRuntimeDepsOverride();
    }
  },
);
