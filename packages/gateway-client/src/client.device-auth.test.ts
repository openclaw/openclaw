import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PROTOCOL_VERSION } from "@openclaw/gateway-protocol/version";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type {
  DeviceAuthTokenRecord,
  GatewayClient as GatewayClientInstance,
  GatewayClientHostDeps,
  GatewayClientOptions,
} from "./client.js";
import { GatewayProtocolRequestTimeoutError } from "./protocol-request.js";
import { GatewayClientRequestTimeoutError } from "./request-error.js";
import { MAX_SAFE_TIMEOUT_DELAY_MS } from "./timeouts.js";

class MockWebSocket extends EventEmitter {
  static readonly OPEN = 1;
  static instances: MockWebSocket[] = [];
  readyState = 0;
  readonly send = vi.fn<(data: string) => void>();

  constructor(
    _url: string,
    readonly options: { handshakeTimeout?: number },
  ) {
    super();
    MockWebSocket.instances.push(this);
  }

  open() {
    this.readyState = MockWebSocket.OPEN;
    this.emit("open");
    this.receive({
      type: "event",
      event: "connect.challenge",
      payload: { nonce: "synthetic-nonce", ts: 1_800_000_000_000 },
    });
    return this;
  }

  receive(frame: unknown) {
    this.emit("message", JSON.stringify(frame));
  }

  respond(payload: unknown, error?: unknown) {
    const sent = this.send.mock.calls[0];
    assert(sent);
    const { id } = JSON.parse(sent[0]) as { id: string };
    this.receive({ type: "res", id, ok: !error, payload, error });
  }

  close(code = 1000, reason = "") {
    this.readyState = 3;
    this.emit("close", code, Buffer.from(reason));
  }

  terminate() {
    this.close();
  }
}

vi.mock("./websocket.js", () => ({ WebSocket: MockWebSocket }));
let GatewayClient: typeof GatewayClientInstance;
const clients: GatewayClientInstance[] = [];
const releaseStorage: Array<() => void> = [];
type ClearToken = NonNullable<GatewayClientHostDeps["clearDeviceAuthToken"]>;
type StoreToken = NonNullable<GatewayClientHostDeps["storeDeviceAuthToken"]>;

function storageGate() {
  const deferred = createDeferred();
  releaseStorage.push(deferred.resolve);
  return deferred;
}

function connectionAuthority() {
  let current = true;
  const failure = new Error("connection owner retired");
  return {
    failure,
    retire: () => {
      current = false;
    },
    assertCurrent(this: void) {
      if (!current) {
        throw failure;
      }
    },
  };
}

async function reconnectSocket() {
  await vi.advanceTimersByTimeAsync(1_000);
  const socket = MockWebSocket.instances[1];
  assert(socket);
  return socket.open();
}

function tokenStorage(initial: DeviceAuthTokenRecord | null = storedToken) {
  const gate = storageGate();
  const cache: { value: DeviceAuthTokenRecord | null; failure?: Error } = { value: initial };
  const host = {
    loadDeviceAuthToken: vi.fn(() => cache.value),
    clearDeviceAuthToken: vi.fn<ClearToken>((params) => {
      params.assertCurrent?.();
      if (params.expectedToken === undefined || params.expectedToken === cache.value?.token) {
        cache.value = null;
      }
    }),
    storeDeviceAuthToken: vi.fn<StoreToken>(async (params) => {
      await gate.promise;
      params.signal?.throwIfAborted();
      params.assertCurrent?.();
      if (
        params.expectedToken === undefined ||
        params.expectedToken === (cache.value?.token ?? null)
      ) {
        cache.value = { token: params.token, scopes: params.scopes };
      }
      if (cache.failure) {
        throw cache.failure;
      }
    }),
  };
  return { cache, gate, host };
}

beforeAll(async () => {
  ({ GatewayClient } = await import("./client.js"));
});
beforeEach(() => {
  vi.spyOn(Math, "random").mockReturnValue(0);
  vi.useFakeTimers();
  MockWebSocket.instances = [];
});
afterEach(async () => {
  for (const release of releaseStorage.splice(0)) {
    release();
  }
  for (const client of clients.splice(0)) {
    await client.stopAndWait();
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function connect(
  hostDeps: GatewayClientHostDeps,
  options: Pick<
    GatewayClientOptions,
    | "preferBootstrapToken"
    | "bootstrapToken"
    | "token"
    | "password"
    | "assertConnectionCurrent"
    | "tickWatchMinIntervalMs"
    | "tickWatchTimeoutMs"
  > = {},
  reportError?: ((error: Error) => void) | false,
) {
  const observers = {
    onHelloOk: vi.fn(),
    onConnectError: vi.fn<(error: Error) => void>(
      typeof reportError === "function" ? reportError : undefined,
    ),
    onClose: vi.fn(),
    onReconnectPaused: vi.fn(),
  };
  const client = new GatewayClient({
    ...observers,
    ...options,
    url: "ws://127.0.0.1:18789",
    deviceIdentity: {
      deviceId: "synthetic-device",
      privateKeyPem: "synthetic-private-key",
      publicKeyPem: "synthetic-public-key",
    },
    hostDeps: {
      signDevicePayload: () => "synthetic-signature",
      publicKeyRawBase64UrlFromPem: () => "synthetic-public-key",
      loadDeviceAuthToken: () => storedToken,
      ...hostDeps,
    },
    onConnectError: reportError === false ? undefined : observers.onConnectError,
  });
  clients.push(client);
  client.start();
  const socket = MockWebSocket.instances[0];
  assert(socket);
  socket.open();
  return { client, socket, ...observers };
}

const storedToken = { token: "synthetic-stored-token", scopes: ["operator.read"] };
const hello = {
  type: "hello-ok",
  protocol: PROTOCOL_VERSION,
  auth: { deviceToken: "synthetic-issued-token", role: "operator", scopes: ["operator.read"] },
};

describe("GatewayClient host token storage", () => {
  it.each([
    ["grant-revoked", false],
    ["plugin-lifetime-retired", true],
  ] as const)(
    "handles post-hello access close %s without a reconnect loop",
    async (cause, retry) => {
      const { socket, onClose, onReconnectPaused } = connect({});
      await vi.advanceTimersByTimeAsync(0);
      socket.respond({ type: "hello-ok", protocol: PROTOCOL_VERSION });
      await vi.advanceTimersByTimeAsync(0);
      const reason = `Gateway access stopped [access-cause=${cause}]; synthetic guidance`;
      socket.close(4001, reason);
      expect(onClose).toHaveBeenCalledWith(
        4001,
        reason,
        expect.objectContaining({
          phase: "post-hello",
          connectError: expect.objectContaining({
            details: { code: "OPERATOR_ACCESS_DENIED", accessCause: cause },
          }),
        }),
      );
      expect(onReconnectPaused).toHaveBeenCalledTimes(retry ? 0 : 1);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(MockWebSocket.instances).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(MockWebSocket.instances).toHaveLength(retry ? 2 : 1);
    },
  );

  it("rejects connection authority retired by socket registration and cleans the registration", () => {
    const authority = connectionAuthority();
    const onConnectError = vi.fn();
    const cleanup = vi.fn();
    const client = new GatewayClient({
      url: "wss://gateway.example.invalid",
      edgeAuthHeaders: { Authorization: "synthetic-edge-token" },
      assertConnectionCurrent: authority.assertCurrent,
      onConnectError,
      hostDeps: {
        registerGatewayLoopbackBypass() {
          authority.retire();
          return cleanup;
        },
      },
    });
    clients.push(client);
    expect(() => client.start()).toThrow(authority.failure.message);
    expect(MockWebSocket.instances).toEqual([]);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(onConnectError).toHaveBeenCalledWith(
      expect.objectContaining({ message: authority.failure.message }),
    );
  });

  it("rejects connection authority retired during asynchronous token loading", async () => {
    const loaded = createDeferred<DeviceAuthTokenRecord | null>();
    const authority = connectionAuthority();
    const { socket, onHelloOk, onConnectError } = connect(
      { loadDeviceAuthToken: () => loaded.promise },
      { assertConnectionCurrent: authority.assertCurrent },
    );
    expect(socket.send).not.toHaveBeenCalled();
    authority.retire();
    loaded.resolve(storedToken);
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.send).not.toHaveBeenCalled();
    expect(onHelloOk).not.toHaveBeenCalled();
    expect(onConnectError).toHaveBeenCalledWith(
      expect.objectContaining({ message: String(authority.failure) }),
    );
  });

  it("rejects a correlated startup retry after connection authority retires", async () => {
    const authority = connectionAuthority();
    const { client, socket, onHelloOk } = connect(
      { storeDeviceAuthToken: () => storedToken },
      { assertConnectionCurrent: authority.assertCurrent },
    );
    socket.respond(hello);
    await vi.advanceTimersByTimeAsync(0);
    expect(onHelloOk).toHaveBeenCalledOnce();
    const request = client.request("sessions.create", {}, { timeoutMs: 1_000 });
    const outcome = request.catch((error: unknown) => error);
    const sent = socket.send.mock.calls.at(-1);
    assert(sent);
    const frame = JSON.parse(sent[0]) as { id: string; method: string };
    expect(frame.method).toBe("sessions.create");
    socket.receive({
      type: "res",
      id: frame.id,
      ok: false,
      error: {
        code: "UNAVAILABLE",
        message: "agent is preparing",
        retryable: true,
        retryAfterMs: 250,
        details: { reason: "startup-sidecars", method: frame.method },
      },
    });
    authority.retire();
    await vi.advanceTimersByTimeAsync(250);
    expect(socket.send.mock.calls.map(([data]) => JSON.parse(data).method)).toEqual([
      "connect",
      "sessions.create",
    ]);
    expect(await outcome).toBe(authority.failure);
  });

  it("settles pending token loading after stop", async () => {
    const loaded = createDeferred<DeviceAuthTokenRecord | null>();
    const { client, socket, onHelloOk } = connect({ loadDeviceAuthToken: () => loaded.promise });
    expect(socket.send).not.toHaveBeenCalled();
    const stopped = client.stopAndWait();
    loaded.resolve(storedToken);
    await stopped;
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.send).not.toHaveBeenCalled();
    expect(onHelloOk).not.toHaveBeenCalled();
  });

  it.each(["ready", "closing", "stop"] as const)(
    "settles token persistence before completing %s",
    async (completion) => {
      const { gate, cache, host } = tokenStorage();
      const { client, socket, onHelloOk, onConnectError } = connect(host);
      socket.respond(hello);
      await vi.advanceTimersByTimeAsync(0);
      expect(onHelloOk).not.toHaveBeenCalled();
      if (completion === "closing") {
        socket.readyState = 2;
      }
      const stopped = vi.fn();
      const stop = completion === "stop" ? client.stopAndWait().then(stopped) : undefined;
      if (completion === "stop") {
        await vi.advanceTimersByTimeAsync(0);
        expect(stopped).not.toHaveBeenCalled();
      }
      gate.resolve();
      await vi.advanceTimersByTimeAsync(0);
      await stop;
      expect(cache.value).toEqual({ token: hello.auth.deviceToken, scopes: hello.auth.scopes });
      expect(onConnectError).not.toHaveBeenCalled();
      expect(onHelloOk).toHaveBeenCalledTimes(completion === "ready" ? 1 : 0);
    },
  );

  it("reconnects with the durable receipt after bootstrap hello's transport retires", async () => {
    const { gate, host } = tokenStorage(null);
    const { socket, onHelloOk } = connect(host, {
      bootstrapToken: "synthetic-bootstrap",
      preferBootstrapToken: true,
    });
    socket.respond(hello);
    await vi.advanceTimersByTimeAsync(0);
    socket.close(1006, "transport retired");
    const replacement = await reconnectSocket();
    expect(replacement.send).not.toHaveBeenCalled();
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    const sent = replacement.send.mock.calls[0];
    assert(sent);
    expect(JSON.parse(sent[0])).toMatchObject({
      method: "connect",
      params: { auth: { deviceToken: hello.auth.deviceToken } },
    });
    expect(JSON.parse(sent[0]).params.auth.bootstrapToken).toBeUndefined();
    expect(onHelloOk).not.toHaveBeenCalled();
  });

  it("updates a persistence-only token without signing in with it", async () => {
    const { cache, gate, host } = tokenStorage({ ...storedToken, persistenceOnly: true });
    gate.resolve();
    const { socket, onHelloOk } = connect(host, { token: "synthetic-shared-token" });
    const sent = socket.send.mock.calls[0];
    assert(sent);
    expect(JSON.parse(sent[0]).params.auth).toEqual({ token: "synthetic-shared-token" });
    socket.respond({
      ...hello,
      auth: {
        method: "token",
        deviceToken: storedToken.token,
        role: "operator",
        scopes: ["operator.admin"],
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(cache.value).toEqual({
      token: storedToken.token,
      scopes: ["operator.read", "operator.admin"],
    });
    expect(onHelloOk).toHaveBeenCalledOnce();
  });

  it("keeps a token the host replaced in place before hello", async () => {
    const record: DeviceAuthTokenRecord = { ...storedToken, persistenceOnly: true };
    const { cache, gate, host } = tokenStorage(record);
    gate.resolve();
    const { socket } = connect(host, { token: "synthetic-shared-token" });
    record.token = "synthetic-newer-token";
    socket.respond({ ...hello, auth: { ...hello.auth, deviceToken: storedToken.token } });
    await vi.advanceTimersByTimeAsync(0);
    expect(host.storeDeviceAuthToken).toHaveBeenCalledOnce();
    expect(cache.value?.token).toBe("synthetic-newer-token");
  });

  it("keeps a newer token after observing an empty cache", async () => {
    const { cache, host } = tokenStorage(null);
    const newer = { token: "synthetic-newer-token", scopes: ["operator.read"] };
    const { client, socket } = connect({
      ...host,
      loadDeviceAuthToken: () => Promise.resolve(cache.value),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.send).toHaveBeenCalledOnce();
    cache.value = newer;
    socket.close(1008, "device token mismatch");
    await client.stopAndWait();
    expect(host.clearDeviceAuthToken).not.toHaveBeenCalled();
    expect(cache.value).toEqual(newer);
  });

  it.each([
    { initial: storedToken, result: "committed", replaceWithNewer: false, bootstrap: true },
    { initial: storedToken, result: "committed", replaceWithNewer: true },
    { initial: null, result: "uncertain", replaceWithNewer: false },
  ] as const)("reconciles mismatch cleanup against the accepted receipt: %j", async (entry) => {
    const { initial, result, replaceWithNewer } = entry;
    const { gate, cache, host } = tokenStorage(initial);
    const { clearDeviceAuthToken } = host;
    const newer = { token: "synthetic-newer-token", scopes: ["operator.read"] };
    cache.failure = result === "uncertain" ? new Error("synthetic result unavailable") : undefined;
    const { socket, onHelloOk } = connect(
      host,
      "bootstrap" in entry
        ? {
            preferBootstrapToken: true,
            bootstrapToken: "synthetic-bootstrap",
            token: "synthetic-shared-token",
            password: "synthetic-shared-password",
          }
        : {},
    );
    socket.respond(hello);
    await vi.advanceTimersByTimeAsync(0);
    socket.close(1008, "device token mismatch");
    expect(clearDeviceAuthToken).not.toHaveBeenCalled();
    if (replaceWithNewer) {
      cache.value = newer;
    }
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(clearDeviceAuthToken).toHaveBeenCalled();
    expect(
      clearDeviceAuthToken.mock.calls.every(([params]) => params.expectedToken !== undefined),
    ).toBe(true);
    expect(cache.value).toEqual(replaceWithNewer ? newer : null);
    expect(onHelloOk).not.toHaveBeenCalled();
  });

  it.each([
    { storage: "sync", lifetime: "active", reporter: "reported" },
    { storage: "async", lifetime: "active", reporter: "reported" },
    { storage: "async", lifetime: "disconnected", reporter: "reported" },
    { storage: "async", lifetime: "disconnected", reporter: "missing" },
    { storage: "async", lifetime: "stopped", reporter: "throwing" },
  ] as const)(
    "preserves $storage storage errors when $lifetime with a $reporter reporter",
    async ({ storage, lifetime, reporter }) => {
      const permitStore = storageGate();
      const failure = new Error(`synthetic ${storage} persistence failure`);
      const fail = () => {
        throw failure;
      };
      const failReporter = () => {
        throw new Error("synthetic reporter failure");
      };
      const storeDeviceAuthToken = storage === "sync" ? fail : () => permitStore.promise.then(fail);
      const observer =
        reporter === "missing" ? false : reporter === "throwing" ? failReporter : undefined;
      const { client, socket, onConnectError } = connect({ storeDeviceAuthToken }, {}, observer);
      socket.respond(hello);
      await vi.advanceTimersByTimeAsync(0);
      if (storage === "sync") {
        expect(onConnectError).toHaveBeenCalledOnce();
        await expect(client.stopAndWait()).resolves.toBeUndefined();
        return;
      }
      if (lifetime === "disconnected") {
        socket.close(1006, "transport retired");
      }
      const stopped =
        lifetime === "stopped" ? expect(client.stopAndWait()).rejects.toBe(failure) : undefined;
      permitStore.resolve();
      if (reporter === "missing") {
        const replacement = await reconnectSocket();
        expect(replacement.send).toHaveBeenCalledOnce();
        await expect(client.stopAndWait()).rejects.toBe(failure);
      } else {
        await vi.advanceTimersByTimeAsync(0);
        await stopped;
        if (reporter === "reported") {
          expect(onConnectError).toHaveBeenCalledExactlyOnceWith(failure);
        }
      }
    },
  );

  it.each(["AUTH_DEVICE_TOKEN_STALE", "AUTH_DEVICE_TOKEN_LEGACY"])(
    "clears the rejected stored token and pauses reconnect for %s",
    async (code) => {
      const { cache, host } = tokenStorage();
      const { socket, onReconnectPaused } = connect(host);
      socket.respond(undefined, {
        code: "INVALID_REQUEST",
        message: "Pair this browser again.",
        details: { code },
      });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(cache.value).toBeNull();
      expect(onReconnectPaused).toHaveBeenCalledWith(expect.objectContaining({ detailCode: code }));
      expect(MockWebSocket.instances).toHaveLength(1);
    },
  );

  it.each(["closing", "reconnecting"])("settles token cleanup while %s", async (phase) => {
    const cleared = storageGate();
    const loadDeviceAuthToken = vi.fn(() => storedToken);
    const clearDeviceAuthToken = vi.fn<ClearToken>(() => cleared.promise);
    const { socket, onConnectError, onClose, onReconnectPaused } = connect({
      loadDeviceAuthToken,
      clearDeviceAuthToken,
    });
    if (phase === "closing") {
      socket.respond(undefined, {
        code: "INVALID_REQUEST",
        message: "synthetic token rejected",
        details: { code: "AUTH_DEVICE_TOKEN_MISMATCH" },
      });
      socket.readyState = 2;
      await vi.advanceTimersByTimeAsync(0);
      expect(onConnectError).toHaveBeenCalledOnce();
      expect(onConnectError.mock.calls[0]?.[0]).toMatchObject({
        message: "synthetic token rejected",
      });
    } else {
      socket.close(1008, "device token mismatch");
    }
    const cleanup = clearDeviceAuthToken.mock.calls[0]?.[0];
    assert(cleanup);
    expect(cleanup.expectedToken).toBe(storedToken.token);
    if (phase === "closing") {
      socket.close(1008, "connect failed");
      expect(onClose).toHaveBeenCalledWith(
        1008,
        "connect failed",
        expect.objectContaining({ connectError: onConnectError.mock.calls[0]?.[0] }),
      );
      expect(onReconnectPaused).toHaveBeenCalledWith(
        expect.objectContaining({ detailCode: "AUTH_DEVICE_TOKEN_MISMATCH" }),
      );
    }
    expect(() => cleanup.assertCurrent?.()).not.toThrow();
    if (phase === "closing") {
      cleared.resolve();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(onConnectError).toHaveBeenCalledOnce();
      expect(MockWebSocket.instances).toHaveLength(1);
    } else {
      const replacement = await reconnectSocket();
      expect(loadDeviceAuthToken).toHaveBeenCalledOnce();
      cleared.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(loadDeviceAuthToken).toHaveBeenCalledTimes(2);
      expect(replacement.send).toHaveBeenCalledOnce();
    }
  });
});

async function watchedClient(tickIntervalMs = 5) {
  const fixture = connect({}, { tickWatchMinIntervalMs: 5, tickWatchTimeoutMs: 10 });
  fixture.socket.respond({ ...hello, policy: { tickIntervalMs } });
  await vi.advanceTimersByTimeAsync(0);
  return fixture;
}

it("lets finite pending requests own their timeout when ticks are missing", async () => {
  const { client, onClose } = await watchedClient();
  const request = client.request("status", undefined, { timeoutMs: 100 });
  const outcome = request.catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(20);

  expect(onClose).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(80);
  const error = await outcome;
  expect(error).toBeInstanceOf(GatewayClientRequestTimeoutError);
  expect(error).toBeInstanceOf(GatewayProtocolRequestTimeoutError);
  expect(error).toMatchObject({
    message: "gateway request timeout for status",
    code: "CLIENT_TIMEOUT",
    method: "status",
    timeoutMs: 100,
    requestSent: true,
  });
  await vi.advanceTimersByTimeAsync(5);

  expect(onClose).toHaveBeenCalledWith(4000, "tick timeout", expect.anything());
  await client.stopAndWait();
});

it("closes a silent transport after a finite deadline despite overlapping requests", async () => {
  const { client, onClose } = await watchedClient();
  const first = client
    .request("health", undefined, { timeoutMs: 40 })
    .catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(20);
  const overlapping = client
    .request("health", undefined, { timeoutMs: 100 })
    .catch((error: unknown) => error);
  expect(onClose).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(25);

  expect(await first).toBeInstanceOf(GatewayClientRequestTimeoutError);
  expect(onClose).toHaveBeenCalledWith(4000, "tick timeout", expect.anything());
  expect(await overlapping).toMatchObject({ message: "gateway closed (4000): tick timeout" });
  await client.stopAndWait();
});

it("keeps an unbounded request alive while inbound ticks continue", async () => {
  const { client, socket, onClose } = await watchedClient();
  const request = client.request<{ status: string }>("chat.send", undefined, {
    expectFinal: true,
  });
  const requestFrame = JSON.parse(String(socket.send.mock.calls[1]?.[0])) as { id: string };

  for (let seq = 1; seq <= 4; seq += 1) {
    await vi.advanceTimersByTimeAsync(5);
    socket.receive({ type: "event", event: "tick", seq, payload: {} });
  }

  expect(onClose).not.toHaveBeenCalled();
  socket.receive({
    type: "res",
    id: requestFrame.id,
    ok: true,
    payload: { status: "ok" },
  });
  await expect(request).resolves.toEqual({ status: "ok" });
  await client.stopAndWait();
});

it("clamps oversized tick watchdog intervals before scheduling", async () => {
  const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
  const { client } = await watchedClient(Number.MAX_SAFE_INTEGER);

  expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), MAX_SAFE_TIMEOUT_DELAY_MS);
  client.stop();
});

it("uses the current outbound handshake budget for each dial, challenge, and connect", async () => {
  const onClose = vi.fn();
  const client = new GatewayClient({ env: {}, deviceIdentity: null, onClose });
  clients.push(client);
  vi.stubEnv("OPENCLAW_TIMEOUTS", '{"gateway-client.handshake":45000}');
  client.start();
  const first = MockWebSocket.instances[0];
  assert(first);
  expect(first.options.handshakeTimeout).toBe(45_000);
  first.open();
  await vi.advanceTimersByTimeAsync(44_999);
  expect(onClose).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(onClose).toHaveBeenLastCalledWith(4000, "connect timeout", expect.anything());

  vi.stubEnv("OPENCLAW_TIMEOUTS", '{"gateway-client.handshake":500}');
  await vi.advanceTimersByTimeAsync(1_000);
  const retry = MockWebSocket.instances[1];
  assert(retry);
  expect(retry.options.handshakeTimeout).toBe(500);
  retry.readyState = MockWebSocket.OPEN;
  retry.emit("open");
  await vi.advanceTimersByTimeAsync(499);
  expect(onClose).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(onClose).toHaveBeenLastCalledWith(1008, "connect challenge timeout", expect.anything());
});

it("reads the default RPC budget per request and preserves per-call overrides", async () => {
  const { client, socket } = connect({});
  socket.respond({ ...hello, policy: { tickIntervalMs: 60_000 } });
  for (const [configured, explicit, expected] of [
    [45_000, undefined, 45_000],
    [50, undefined, 50],
    [75, 10, 10],
  ] as const) {
    vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "gateway-client.request": configured }));
    const failed = vi.fn();
    void client.request("status", {}, { timeoutMs: explicit }).catch(failed);
    await vi.advanceTimersByTimeAsync(expected - 1);
    expect(failed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(failed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ timeoutMs: expected }),
    );
  }
});

it("keeps an explicit silence limit ahead of the negotiated default floor", async () => {
  vi.stubEnv("OPENCLAW_TIMEOUTS", '{"gateway-client.tick-watch":120000}');
  const { socket, onClose } = connect({}, { tickWatchTimeoutMs: 10_000 });
  socket.respond({ ...hello, policy: { tickIntervalMs: 30_000 } });
  await vi.advanceTimersByTimeAsync(29_999);
  expect(onClose).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(onClose).toHaveBeenCalledWith(4000, "tick timeout", expect.anything());
});

it("does not retire a healthy socket when the silence preference is shorter than a tick", async () => {
  vi.stubEnv("OPENCLAW_TIMEOUTS", '{"gateway-client.tick-watch":1000}');
  const { socket, onClose } = connect({});
  socket.respond({ ...hello, policy: { tickIntervalMs: 30_000 } });
  await vi.advanceTimersByTimeAsync(30_001);
  expect(onClose).not.toHaveBeenCalled();
  socket.receive({ type: "event", event: "tick", seq: 1, payload: {} });
  await vi.advanceTimersByTimeAsync(59_999);
  expect(onClose).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(onClose).toHaveBeenCalledWith(4000, "tick timeout", expect.anything());
});

it("only changes the silence deadline, not the negotiated tick cadence", async () => {
  vi.stubEnv("OPENCLAW_TIMEOUTS", '{"gateway-client.tick-watch":23}');
  const { socket, onClose } = connect({}, { tickWatchMinIntervalMs: 5 });
  socket.respond({ ...hello, policy: { tickIntervalMs: 5 } });
  await vi.advanceTimersByTimeAsync(24);
  expect(onClose).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(onClose).toHaveBeenCalledWith(4000, "tick timeout", expect.anything());
});

it("times out the stop wait without cancelling the later forced socket termination", async () => {
  vi.stubEnv(
    "OPENCLAW_TIMEOUTS",
    '{"gateway-client.stop-wait":30,"gateway-client.stop-grace":1500}',
  );
  const { client, socket } = connect({});
  const close = vi.spyOn(socket, "close").mockImplementation(() => {});
  try {
    const terminate = vi.spyOn(socket, "terminate");
    const failed = vi.fn();
    void client.stopAndWait().catch(failed);
    await vi.advanceTimersByTimeAsync(29);
    expect(failed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(failed).toHaveBeenCalledExactlyOnceWith(
      new Error("gateway client stop timed out after 30ms"),
    );
    await vi.advanceTimersByTimeAsync(1469);
    expect(terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(terminate).toHaveBeenCalledOnce();
  } finally {
    close.mockRestore();
    socket.close();
  }
});

it("clamps oversized stopAndWait timeouts before scheduling", async () => {
  const client = new GatewayClient({});
  const ws = { readyState: MockWebSocket.OPEN, close: vi.fn(), terminate: vi.fn() };
  (client as unknown as { ws: unknown }).ws = ws;
  const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");

  const stopPromise = client.stopAndWait({ timeoutMs: Number.MAX_SAFE_INTEGER });

  await vi.advanceTimersByTimeAsync(1);
  expect(ws.terminate).not.toHaveBeenCalled();
  expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), MAX_SAFE_TIMEOUT_DELAY_MS);

  await vi.advanceTimersByTimeAsync(249);
  await expect(stopPromise).resolves.toBeUndefined();
  expect(ws.terminate).toHaveBeenCalledTimes(1);
});
