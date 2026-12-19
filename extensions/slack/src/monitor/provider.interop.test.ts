import { EventEmitter } from "node:events";
import { rawDataToString } from "openclaw/plugin-sdk/webhook-ingress";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import {
  createSlackBoltApp,
  gracefulStopSlackApp,
  resolveSlackBoltInterop,
  startSlackSocketAndWaitForDisconnect,
} from "./provider-support.js";
import {
  isNonRecoverableSlackAuthError,
  registerSlackSocketModeConnectionDiagnostics,
} from "./reconnect-policy.js";

const socketOptions = {
  slackMode: "socket",
  token: "xoxb-test",
  appToken: "xapp-test",
  slackWebhookPath: "/slack/events",
  clientOptions: {},
} as const;

afterEach(() => vi.restoreAllMocks());

function expectNoSocketListeners(client: EventEmitter) {
  for (const event of ["disconnected", "unable_to_socket_mode_start", "error"]) {
    expect(client.listenerCount(event)).toBe(0);
  }
}

async function createSocketApp(clientOptions: Record<string, unknown> = {}) {
  const slackBoltModule = await import("@slack/bolt");
  const interop = resolveSlackBoltInterop(slackBoltModule);
  const result = createSlackBoltApp({ ...socketOptions, interop, clientOptions });
  if (!(result.receiver instanceof interop.SocketModeReceiver)) {
    throw new Error("expected a Socket Mode receiver");
  }
  return { ...result, receiver: result.receiver };
}

async function createSocketServer() {
  const socketServer = new WebSocketServer({ port: 0 });
  const acknowledgements: string[] = [];
  const connectionSizes: number[] = [];
  socketServer.on("connection", (socket) => {
    connectionSizes.push(socketServer.clients.size);
    socket.on("message", (data) => {
      acknowledgements.push(JSON.parse(rawDataToString(data)).envelope_id);
    });
    socket.send(JSON.stringify({ type: "hello", num_connections: socketServer.clients.size }));
  });
  await new Promise<void>((resolve) => {
    socketServer.once("listening", resolve);
  });
  const address = socketServer.address();
  if (!address || typeof address === "string") {
    throw new Error("expected a TCP Socket Mode test server");
  }
  const result = await createSocketApp({
    fetch: async () => Response.json({ ok: true, url: `ws://127.0.0.1:${address.port}` }),
  });
  return { ...result, socketServer, acknowledgements, connectionSizes };
}

async function stopSocketServer({
  app,
  receiver,
  socketServer,
}: Awaited<ReturnType<typeof createSocketServer>>) {
  const disconnected = new Promise<void>((resolve) => {
    receiver.client.once("disconnected", resolve);
  });
  await Promise.all([gracefulStopSlackApp(app), disconnected]);
  for (const socket of socketServer.clients) {
    socket.terminate();
  }
  await new Promise<void>((resolve, reject) => {
    socketServer.close((error) => (error ? reject(error) : resolve()));
  });
}

describe("createSlackBoltApp", () => {
  class FakeApp {
    middleware: unknown[] = [];
    constructor(readonly args: Record<string, unknown>) {}

    use(middleware: unknown) {
      this.middleware.push(middleware);
    }
  }

  class FakeHTTPReceiver {
    constructor(readonly args: Record<string, unknown>) {}
  }

  function createSocketClient() {
    return Object.assign(new EventEmitter(), {
      clientPingTimeoutMS: 0,
      numOfConsecutiveReconnectionFailures: 0,
      shuttingDown: false,
      send: async () => {},
      start: (): Promise<unknown> => Promise.reject(new Error("fetch failed")),
      delayReconnectAttempt: (..._args: unknown[]): Promise<unknown> => {
        throw new Error("native reconnect observer was not installed");
      },
    });
  }
  class FakeSocketModeReceiver extends FakeHTTPReceiver {
    client = createSocketClient();
    start = () => this.client.start();
  }

  const fakeInterop = {
    App: FakeApp as never,
    HTTPReceiver: FakeHTTPReceiver as never,
    SocketModeReceiver: FakeSocketModeReceiver as never,
  };

  it("resolves the App constructor with namespace receivers", () => {
    const { App, HTTPReceiver, SocketModeReceiver } = fakeInterop;
    expect(resolveSlackBoltInterop({ default: App, HTTPReceiver, SocketModeReceiver })).toEqual(
      fakeInterop,
    );
  });

  function createFakeApp(overrides: Partial<Parameters<typeof createSlackBoltApp>[0]> = {}) {
    const result = createSlackBoltApp({ ...socketOptions, interop: fakeInterop, ...overrides });
    return {
      ...result,
      app: result.app as unknown as FakeApp,
      receiver: result.receiver as unknown as FakeHTTPReceiver | FakeSocketModeReceiver,
    };
  }

  it("filters Socket Mode noise through the configured receiver logger", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { receiver, socketModeLogger } = createFakeApp({ accountId: "acct-one" });
    expect(receiver.args.logger).toBe(socketModeLogger);
    socketModeLogger.setName("SlackWebSocket:1");
    for (const message of [
      "A pong wasn't received from the server before the timeout of 15000ms!",
      "A ping wasn't received from the server before the timeout of 30000ms!",
      "The logLevel given to Socket Mode was ignored as you also gave logger",
      "Received unexpected ping diagnostics message format",
      "Received unexpected pong diagnostics message format",
    ]) {
      socketModeLogger.warn(message);
    }
    socketModeLogger.warn("another socket warning");
    expect(warn.mock.calls).toEqual([
      ["[acct-one]", "socket-mode:SlackWebSocket:1", "another socket warning"],
    ]);
  });

  it("reports Slack disconnect requests at info and keeps other SDK debug output quiet", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    try {
      const { socketModeLogger } = createSlackBoltApp({
        ...socketOptions,
        interop: fakeInterop,
        accountId: "acct-one",
      });

      socketModeLogger.setName("SlackWebSocket:1");
      socketModeLogger.debug("Sending close frame (status=1000).");
      socketModeLogger.debug(
        'Received "disconnect" (refresh_requested) message - disconnecting. Will reconnect.',
      );

      expect(debug).not.toHaveBeenCalled();
      expect(info).toHaveBeenCalledTimes(1);
      expect(info).toHaveBeenCalledWith(
        "[acct-one]",
        "socket-mode:SlackWebSocket:1",
        'Received "disconnect" (refresh_requested) message - disconnecting. Will reconnect.',
      );
    } finally {
      info.mockRestore();
      debug.mockRestore();
    }
  });

  it("applies OpenClaw self-event filtering through installed Bolt middleware", async () => {
    const { app } = createFakeApp();
    const middleware = app.middleware[0] as
      | ((args: {
          next: () => Promise<void>;
          context?: { botId?: string; botUserId?: string };
          event?: unknown;
          message?: unknown;
        }) => Promise<void>)
      | undefined;
    if (!middleware) {
      throw new Error("expected Slack self-event middleware");
    }

    const bot = { botUserId: "U_BOT", botId: "B_BOT" };
    const cases = [
      [{ event: { type: "reaction_added", user: "U_BOT" } }, false],
      [{ event: { type: "message", subtype: "message_changed", user: "U_BOT" } }, true],
      [
        {
          event: { type: "message", user: "U_OTHER" },
          message: { subtype: "bot_message", bot_id: "B_BOT" },
        },
        false,
      ],
    ] as const;

    for (const [args, forwarded] of cases) {
      const next = vi.fn(async () => {});
      await middleware({ ...args, context: bot, next });
      expect(next).toHaveBeenCalledTimes(forwarded ? 1 : 0);
    }
  });

  it("reports SDK reconnect and refresh start failures and stops on disconnect", async () => {
    const { receiver } = createFakeApp();
    if (!(receiver instanceof FakeSocketModeReceiver)) {
      throw new Error("expected Socket Mode receiver");
    }
    const client = receiver.client;
    const emit = vi.spyOn(client, "emit");
    const signal = new AbortController().signal;

    await expect(receiver.start()).rejects.toThrow("fetch failed");
    await expect(client.delayReconnectAttempt(() => client.start(), signal)).resolves.toBe(
      undefined,
    );
    await expect(client.start()).resolves.toBeUndefined();
    await expect(
      client.delayReconnectAttempt(() => Promise.reject(new Error("transient")), signal),
    ).rejects.toThrow("transient");
    vi.useFakeTimers();
    const stopped = client.delayReconnectAttempt(() => client.start(), signal);
    client.emit("disconnecting");
    await vi.runAllTimersAsync();
    vi.useRealTimers();
    await expect(stopped).resolves.toBeUndefined();
    expect(emit.mock.calls).toEqual([
      ["reconnecting"],
      ["unable_to_socket_mode_start", new Error("fetch failed")],
      ["unable_to_socket_mode_start", new Error("fetch failed")],
      ["reconnecting"],
      ["disconnecting"],
    ]);
  });

  function createReconnectObservedApp(accountId?: string) {
    class FakeSocketModeClient extends EventEmitter {
      clientPingTimeoutMS = 15_000;
      numOfConsecutiveReconnectionFailures = 0;
      logger = { debug: () => undefined };
      shuttingDown = false;
      send = async () => {};
      start = vi.fn(async () => {});

      delayReconnectAttempt(callback: (this: FakeSocketModeClient) => Promise<unknown>) {
        return Promise.resolve(callback.call(this));
      }
    }
    class FakeObservedSocketModeReceiver {
      client = new FakeSocketModeClient();
    }
    const { receiver } = createSlackBoltApp({
      ...socketOptions,
      interop: { ...fakeInterop, SocketModeReceiver: FakeObservedSocketModeReceiver as never },
      ...(accountId ? { accountId } : {}),
    });
    const client = (receiver as unknown as FakeObservedSocketModeReceiver).client;
    const frame = (payload: object) => client.emit("ws_message", JSON.stringify(payload), false);
    return {
      hello: () => frame({ type: "hello", num_connections: 1 }),
      frame,
      // The SDK resets the failure count once apps.connections.open succeeds, before every socket.
      lose: () => {
        client.numOfConsecutiveReconnectionFailures = 0;
        void client.delayReconnectAttempt(client.start);
      },
      startsAfter: async (ms: number) => {
        const before = client.start.mock.calls.length;
        await vi.advanceTimersByTimeAsync(ms);
        return client.start.mock.calls.length - before;
      },
    };
  }

  it("replaces a refreshed or long-lived socket after one second and backs off otherwise", async () => {
    vi.useFakeTimers();
    try {
      const socket = createReconnectObservedApp();

      socket.frame({ type: "disconnect", reason: "warning" });
      socket.lose();
      expect(await socket.startsAfter(999)).toBe(0);
      expect(await socket.startsAfter(1)).toBe(1);

      socket.frame({ type: "disconnect", reason: "too_many_websockets" });
      socket.lose();
      expect(await socket.startsAfter(14_999)).toBe(0);
      expect(await socket.startsAfter(1)).toBe(1);

      socket.frame({ type: "disconnect", reason: "refresh_requested" });
      await vi.advanceTimersByTimeAsync(120_000);
      socket.lose();
      expect(await socket.startsAfter(14_999)).toBe(0);
      expect(await socket.startsAfter(1)).toBe(1);

      socket.hello();
      await vi.advanceTimersByTimeAsync(60_000);
      socket.lose();
      expect(await socket.startsAfter(999)).toBe(0);
      expect(await socket.startsAfter(1)).toBe(1);

      socket.hello();
      await vi.advanceTimersByTimeAsync(59_999);
      socket.lose();
      expect(await socket.startsAfter(14_999)).toBe(0);
      expect(await socket.startsAfter(1)).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("backs off a failed replacement and reports the outage once Slack says hello", async () => {
    vi.useFakeTimers();
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const socket = createReconnectObservedApp("acct-one");
      socket.hello();
      await vi.advanceTimersByTimeAsync(60_000);

      socket.lose();
      expect(await socket.startsAfter(1_000)).toBe(1);
      socket.lose();
      expect(await socket.startsAfter(14_999)).toBe(0);
      expect(await socket.startsAfter(1)).toBe(1);
      await vi.advanceTimersByTimeAsync(400);
      socket.hello();
      socket.hello();

      expect(info).toHaveBeenCalledTimes(1);
      expect(info).toHaveBeenCalledWith(
        "[acct-one]",
        "slack socket mode reconnected after 16400 ms",
      );
    } finally {
      info.mockRestore();
      vi.useRealTimers();
    }
  });

  it("counts a refresh outage from Slack's disconnect request, not from the socket close", async () => {
    vi.useFakeTimers();
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const socket = createReconnectObservedApp("acct-one");
      socket.hello();
      await vi.advanceTimersByTimeAsync(60_000);

      socket.frame({ type: "disconnect", reason: "warning" });
      await vi.advanceTimersByTimeAsync(10_000);
      socket.lose();
      expect(await socket.startsAfter(1_000)).toBe(1);
      socket.hello();

      expect(info).toHaveBeenCalledWith(
        "[acct-one]",
        "slack socket mode reconnected after 11000 ms",
      );
    } finally {
      info.mockRestore();
      vi.useRealTimers();
    }
  });

  it("cancels a pending native reconnect when the app is stopped and started again", async () => {
    vi.useFakeTimers();
    try {
      const { app, receiver } = await createSocketApp();
      const client = receiver.client;
      const stop = vi.spyOn(app, "stop");
      const start = vi.fn(async () => {});
      Reflect.set(client, "start", start);
      const delayReconnectAttempt = Reflect.get(client, "delayReconnectAttempt");
      const lifecycle = new AbortController();
      if (typeof delayReconnectAttempt !== "function") {
        throw new Error("expected a native reconnect scheduler");
      }

      const reconnect = delayReconnectAttempt.call(client, () => client.start(), lifecycle.signal);
      await gracefulStopSlackApp(app);
      expect(stop).toHaveBeenCalledOnce();
      expect(Reflect.get(client, "shuttingDown")).toBe(true);
      await expect(reconnect).resolves.toBeUndefined();
      await app.start();
      await vi.advanceTimersByTimeAsync(15_000);

      expect(start).toHaveBeenCalledTimes(1);
      await gracefulStopSlackApp(app);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])(
    "settles Socket Mode startup stopped during a URL retry (late=%s)",
    async (late) => {
      vi.useFakeTimers();
      const response = Promise.withResolvers<Response>();
      const fetch = vi.fn(() => response.promise);
      const { app, receiver } = await createSocketApp({ fetch, retryConfig: { retries: 0 } });
      const controller = new AbortController();
      const startup = startSlackSocketAndWaitForDisconnect({
        app,
        socketClient: receiver.client,
        abortSignal: controller.signal,
      });
      const settled = vi.fn();
      void startup.then(settled, settled);
      try {
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
        if (!late) {
          response.resolve(Response.json({ ok: false, error: "internal_error" }));
          await vi.waitFor(() =>
            expect(Reflect.get(receiver.client, "reconnectionTimer")).toBeDefined(),
          );
        }
        controller.abort();
        await gracefulStopSlackApp(app);
        response.resolve(Response.json({ ok: false, error: "internal_error" }));
        await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
        await vi.advanceTimersByTimeAsync(15_000);
        expect(fetch).toHaveBeenCalledOnce();
      } finally {
        response.resolve(Response.json({ ok: false, error: "internal_error" }));
        await gracefulStopSlackApp(app);
        vi.useRealTimers();
      }
    },
  );

  it("recovers a transient error and close through one real SDK socket lifecycle", async () => {
    const fixture = await createSocketServer();
    const { app, receiver, socketServer, connectionSizes } = fixture;

    const client = receiver.client;
    Reflect.set(client, "clientPingTimeoutMS", 20);
    const appStart = vi.spyOn(app, "start");
    const abortController = new AbortController();
    const lifecycle = startSlackSocketAndWaitForDisconnect({
      app,
      socketClient: client,
      abortSignal: abortController.signal,
    });
    let lifecycleSettled = false;
    const lifecycleOutcome = lifecycle.then((value) => {
      lifecycleSettled = true;
      return value;
    });

    try {
      await vi.waitFor(() => expect(socketServer.clients.size).toBe(1));
      client.emit("error", new Error("transient transport error"));
      for (const socket of socketServer.clients) {
        socket.terminate();
      }
      await vi.waitFor(() => expect(connectionSizes).toHaveLength(2));
      await vi.waitFor(() => expect(socketServer.clients.size).toBe(1));

      expect(appStart).toHaveBeenCalledTimes(1);
      expect(Math.max(...connectionSizes)).toBe(1);
      expect(lifecycleSettled).toBe(false);
    } finally {
      abortController.abort();
      await lifecycleOutcome;
      await stopSocketServer(fixture);
    }
  });

  it("acknowledges overlapping socket events on their receiver and retires only that socket", async () => {
    const fixture = await createSocketServer();
    const { app, receiver, socketServer } = fixture;
    const connections: WebSocket[] = [];
    const acknowledgements = new Map<string, number>();
    socketServer.on("connection", (socket) => {
      const connection = connections.push(socket);
      socket.on("message", (data) => {
        acknowledgements.set(JSON.parse(rawDataToString(data)).envelope_id, connection);
      });
    });
    const processEvent = vi.spyOn(app, "processEvent").mockImplementation(async (event) => {
      await event.ack();
    });
    try {
      await app.start();
      const original = connections[0]!;
      const replacement = new Promise<void>((resolve) => {
        receiver.client.once("connected", () => resolve());
      });
      original.send(JSON.stringify({ type: "disconnect", reason: "warning" }));
      await replacement;
      expect(connections).toHaveLength(2);

      for (const [envelope_id, payload] of [
        ["message", { type: "event_callback", event: { type: "message", text: "overlap" } }],
        ["control", { type: "app_rate_limited" }],
      ]) {
        original.send(JSON.stringify({ type: "events_api", envelope_id, payload }));
      }
      await vi.waitFor(() => expect(acknowledgements.size).toBe(2));
      expect(acknowledgements.get("message")).toBe(1);
      expect(acknowledgements.get("control")).toBe(1);
      expect(processEvent).toHaveBeenCalledTimes(1);

      const reconnecting = vi.fn();
      receiver.client.on("reconnecting", reconnecting);
      const retired = new Promise<void>((resolve) => {
        original.once("close", () => resolve());
      });
      original.send(JSON.stringify({ type: "disconnect", reason: "refresh_requested" }));
      await retired;
      expect(reconnecting).not.toHaveBeenCalled();
      expect(connections).toHaveLength(2);
      expect(socketServer.clients.size).toBe(1);
      connections[1]!.send(
        JSON.stringify({
          type: "events_api",
          envelope_id: "after-refresh",
          payload: { type: "event_callback", event: { type: "message", text: "still connected" } },
        }),
      );
      await vi.waitFor(() => expect(acknowledgements.get("after-refresh")).toBe(2));
      expect(processEvent).toHaveBeenCalledTimes(2);
    } finally {
      await stopSocketServer(fixture);
    }
  });

  it.each([
    { type: "app_rate_limited", team_id: "T1", minute_rate_limited: 123, api_app_id: "A1" },
    { type: "event_callback" },
  ])(
    "acknowledges control or incomplete envelopes and keeps receiving messages: $type",
    async (body) => {
      const fixture = await createSocketServer();
      const { app, socketServer, socketModeLogger, acknowledgements } = fixture;
      const processEvent = vi.spyOn(app, "processEvent").mockImplementation(async (event) => {
        await event.ack();
      });
      const warning = vi.spyOn(socketModeLogger, "warn");
      try {
        await app.start();
        for (const socket of socketServer.clients) {
          const send = (envelope_id: string, payload: object) =>
            socket.send(JSON.stringify({ type: "events_api", envelope_id, payload }));
          send("control", body);
          send("message", {
            type: "event_callback",
            event: { type: "message", text: "still connected" },
          });
        }
        await vi.waitFor(() => expect(acknowledgements).toEqual(["control", "message"]));
        expect(processEvent).toHaveBeenCalledTimes(1);
        expect(processEvent.mock.calls[0]?.[0].body).toMatchObject({
          event: { text: "still connected" },
        });
        expect(warning).toHaveBeenCalledTimes(1);
        expect(socketServer.clients.size).toBe(1);
      } finally {
        await stopSocketServer(fixture);
      }
    },
  );

  it.each(["socket", "http"] as const)(
    "routes %s Events API receive through the durable receiver wrapper",
    async (slackMode) => {
      const wrappedReceiver = { durable: true };
      const wrapReceiver = vi.fn(() => wrappedReceiver as never);
      const { app, receiver } = createFakeApp({
        slackMode,
        signingSecret: "test-signing-secret",
        wrapReceiver,
      });

      expect(wrapReceiver).toHaveBeenCalledWith(receiver);
      expect(app.args).toMatchObject({
        receiver: wrappedReceiver,
        tokenVerificationEnabled: false,
      });
      await expect(
        (receiver.args.processEventErrorHandler as () => Promise<boolean>)(),
      ).resolves.toBe(false);
    },
  );
});

describe("slack socket reconnect helpers", () => {
  it("warns once when Slack reports a shared Socket Mode app token", () => {
    const client = new EventEmitter();
    const log = vi.fn();
    const unregister = registerSlackSocketModeConnectionDiagnostics({
      client,
      accountId: "acct-one",
      log,
    });

    const emit = (payload: object, binary = false) =>
      client.emit("ws_message", Buffer.from(JSON.stringify(payload)), binary);
    emit({ type: "events_api", payload: { text: "hello" } });
    emit({ type: "hello", num_connections: "2" });
    emit({ type: "hello", num_connections: 1 });
    emit({ type: "hello", num_connections: 4 }, true);
    client.emit("ws_message", JSON.stringify({ type: "hello", num_connections: 2 }), false);

    expect(log).toHaveBeenCalledTimes(1);
    const warning = String(log.mock.calls[0]?.[0]);
    expect(warning).toContain("[acct-one] slack socket mode reports 2 active connections");
    expect(warning).toContain("equivalent routing and authorization");

    unregister();
    emit({ type: "hello", num_connections: 2 });
    expect(log).toHaveBeenCalledTimes(1);
    expect(client.listenerCount("ws_message")).toBe(0);
  });

  it("keeps reporting Slack's connection count on later hellos", () => {
    const client = new EventEmitter();
    const log = vi.fn();
    registerSlackSocketModeConnectionDiagnostics({
      client,
      accountId: "acct-one",
      log,
    });
    const hello = (count: number) =>
      client.emit("ws_message", JSON.stringify({ type: "hello", num_connections: count }), false);

    hello(2);
    hello(1);
    hello(9);

    expect(log).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenLastCalledWith(
      "[acct-one] slack socket mode reconnected; Slack reports 9 active connections for this Slack app",
    );
  });

  it("installs the disconnect waiter before socket start completes", async () => {
    const client = new EventEmitter();
    const app = {
      start: vi.fn().mockImplementation(async () => {
        client.emit("disconnected");
      }),
    };
    const onStarted = vi.fn();

    await expect(
      startSlackSocketAndWaitForDisconnect({
        app,
        socketClient: client,
        onStarted,
      }),
    ).resolves.toEqual({ event: "disconnect" });

    expect(app.start).toHaveBeenCalledTimes(1);
    expect(onStarted).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["onStarted", "status sink failed"],
    ["start", "missing_scope"],
  ] as const)("cleans up %s failure and preserves its error detail", async (phase, message) => {
    const client = new EventEmitter();
    const err = new Error(message);
    const app = {
      start: vi.fn(async () => {
        if (phase === "start") {
          client.emit("unable_to_socket_mode_start", err);
          throw new Error();
        }
      }),
    };
    await expect(
      startSlackSocketAndWaitForDisconnect({
        app,
        socketClient: client,
        onStarted:
          phase === "onStarted"
            ? () => {
                throw err;
              }
            : undefined,
      }),
    ).rejects.toThrow(message);
    expectNoSocketListeners(client);
  });
});

it("does not treat missing or non-error values as permanent auth failures", () => {
  for (const value of [null, undefined, 42, {}]) {
    expect(isNonRecoverableSlackAuthError(value)).toBe(false);
  }
});
