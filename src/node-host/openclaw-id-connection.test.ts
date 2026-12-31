import { afterEach, expect, test, vi } from "vitest";
import type { Connection, Endpoint } from "../../crates/openclaw-iroh-node/index.js";
import { NodeTunnelConnection } from "./openclaw-id-connection.js";

const sessions: NodeTunnelConnection[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) {
    await session.close();
  }
  vi.useRealTimers();
});
function fixture(
  code?: number,
  resolveTarget = async (_signal: AbortSignal) => ({ serverKey: `iroh:${"aa".repeat(32)}` }),
) {
  const closed = new Promise<Awaited<ReturnType<Connection["closed"]>>>((resolve) => {
    if (code !== undefined) {
      resolve({ code, kind: "application", reason: "deliberately unrelated text" });
    }
  });
  const close = vi.fn();
  const conn: Connection = {
    remoteId: () => "aa".repeat(32),
    tlsExporterBinding: vi.fn(),
    openBi: vi.fn(),
    acceptBi: vi.fn(),
    setMaxConcurrentBiStreams: vi.fn(),
    close,
    closed: () => closed,
    pathKind: () => "direct",
    receivedDatagrams: () => 0,
    rttMs: () => 1,
  };
  const connect = vi.fn(async () => conn);
  const endpoint: Endpoint = {
    id: () => "bb".repeat(32),
    boundSockets: () => [],
    online: vi.fn(),
    homeRelayStatus: () => [],
    watchHomeRelay: vi.fn(),
    accept: vi.fn(),
    connect,
    close: vi.fn(),
  };
  const terminal = vi.fn();
  const options = {
    endpoint,
    resolveTarget,
    onTerminal: terminal,
  };
  const session = new NodeTunnelConnection(options);
  sessions.push(session);
  return { session, endpoint, conn, terminal, connect, close };
}

test.each([1, 2])(
  "stops on admission/removal code %s, independent of reason text",
  async (code) => {
    const { session, connect, terminal } = fixture(code);
    await expect(session.connection()).rejects.toThrow("re-join this node");
    await expect(session.connection()).rejects.toThrow("re-join this node");
    expect(connect).toHaveBeenCalledTimes(1);
    expect(terminal).toHaveBeenCalledTimes(1);
  },
);

test("shares one dial and keeps probing when the native addon has no packet count", async () => {
  vi.useFakeTimers();
  const { session, connect, conn, close } = fixture();
  Reflect.deleteProperty(conn, "receivedDatagrams");
  expect(session.pathKind()).toBe("none");
  const first = session.connection();
  const second = session.connection();
  await vi.advanceTimersByTimeAsync(500);
  expect(await first).toBe(conn);
  expect(await second).toBe(conn);
  expect(session.pathKind()).toBe("direct");
  conn.pathKind = () => "relay";
  expect(session.pathKind()).toBe("relay");
  expect(connect).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(connect).toHaveBeenCalledTimes(2);
  expect(close).toHaveBeenCalledWith(0, "probe complete");
});

test("backs off relay-denied dials instead of a tight retry loop", async () => {
  vi.useFakeTimers();
  const { session, endpoint, connect } = fixture();
  endpoint.homeRelayStatus = () => [
    {
      url: "https://relay.invalid",
      connected: false,
      protocolIncompatible: false,
      authDeniedReason: "denied",
    },
  ];
  connect.mockRejectedValue(new Error("relay denied"));
  const first = session.connection();
  const firstRejected = expect(first).rejects.toThrow("relay denied");
  await vi.advanceTimersByTimeAsync(0);
  await firstRejected;
  const next = session.connection();
  const nextRejected = expect(next).rejects.toThrow("relay denied");
  await vi.advanceTimersByTimeAsync(9_999);
  expect(connect).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  await nextRejected;
  expect(connect).toHaveBeenCalledTimes(2);
});

test("retires the connected server when a freshness probe discovers its replacement", async () => {
  vi.useFakeTimers();
  let serverKey = `iroh:${"aa".repeat(32)}`;
  const { session, connect, close } = fixture(undefined, async () => ({ serverKey }));
  const first = session.connection();
  await vi.advanceTimersByTimeAsync(500);
  await first;
  serverKey = `iroh:${"cc".repeat(32)}`;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(connect).toHaveBeenNthCalledWith(
    2,
    "cc".repeat(32),
    expect.any(Buffer),
    expect.any(Object),
  );
  expect(close).toHaveBeenCalledWith(10, "server identity changed; reconnect");
});

test("does not dial after cancellation during authority refresh", async () => {
  vi.useFakeTimers();
  let finishRefresh!: (value: { serverKey: string }) => void;
  const refreshed = new Promise<{ serverKey: string }>((resolve) => {
    finishRefresh = resolve;
  });
  const { session, connect } = fixture(undefined, () => refreshed);
  const connection = session.connection();
  const rejected = expect(connection).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(0);
  await session.close();
  finishRefresh({ serverKey: `iroh:${"aa".repeat(32)}` });
  await rejected;
  expect(connect).not.toHaveBeenCalled();
});

test("an answering connection rechecks its route without opening another connection", async () => {
  vi.useFakeTimers();
  const resolveTarget = vi.fn(async () => ({ serverKey: `iroh:${"aa".repeat(32)}` }));
  const { session, connect, conn, close } = fixture(undefined, resolveTarget);
  conn.receivedDatagrams = () => Math.floor(Date.now() / 2_000);
  const first = session.connection();
  await vi.advanceTimersByTimeAsync(180_000);
  expect(await session.connection()).toBe(await first);
  expect(connect).toHaveBeenCalledTimes(1);
  expect(close).not.toHaveBeenCalled();
  expect(resolveTarget.mock.calls.length).toBeGreaterThanOrEqual(3);
  expect(resolveTarget.mock.calls.length).toBeLessThanOrEqual(5);
});

test("replaces a connection that stays silent without replaying its streams", async () => {
  vi.useFakeTimers();
  const { session, connect, conn, close } = fixture();
  const first = session.connection();
  await vi.advanceTimersByTimeAsync(500);
  const openBi = vi.fn<Connection["openBi"]>();
  const freshOpenBi = vi.fn<Connection["openBi"]>();
  conn.openBi = openBi;
  await (await first).openBi();
  const fresh = fixture().conn;
  fresh.openBi = freshOpenBi;
  connect.mockResolvedValue(fresh);
  await vi.advanceTimersByTimeAsync(5_500);
  expect(await session.connection()).toBe(fresh);
  expect(connect).toHaveBeenCalledTimes(2);
  expect(close).toHaveBeenCalledWith(10, "claw lost");
  expect(openBi).toHaveBeenCalledTimes(1);
  expect(freshOpenBi).not.toHaveBeenCalled();
});

test.each(["refused", "moved"])(
  "drops an answering connection whose route was %s",
  async (kind) => {
    vi.useFakeTimers();
    let serverKey = `iroh:${"aa".repeat(32)}`;
    let refused = false;
    const { session, connect, conn, close } = fixture(undefined, async () => {
      if (refused) {
        throw new Error("route refused");
      }
      return { serverKey };
    });
    conn.receivedDatagrams = () => Date.now();
    const first = session.connection();
    await vi.advanceTimersByTimeAsync(500);
    await first;
    if (kind === "refused") {
      refused = true;
    } else {
      serverKey = `iroh:${"cc".repeat(32)}`;
    }
    await vi.advanceTimersByTimeAsync(62_000);
    expect(close).toHaveBeenCalledWith(10, expect.any(String));
    expect(session.pathKind()).toBe("none");
    expect(connect).toHaveBeenCalledTimes(1);
  },
);
