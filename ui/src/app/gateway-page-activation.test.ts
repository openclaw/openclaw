/* @vitest-environment jsdom */

import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { MockWebSocket, wsInstances } from "../api/gateway-socket.test-support.ts";
import { GatewayBrowserClient } from "../api/gateway.ts";
import { startGatewayPageActivation } from "./gateway-page-activation.ts";
import type { ApplicationGatewayPhase } from "./gateway.ts";
import { refreshControlUiServiceWorker } from "./sw-refresh.runtime.ts";

vi.mock("./sw-refresh.runtime.ts", () => ({
  refreshControlUiServiceWorker: vi.fn(async () => false),
}));

afterEach(() => {
  vi.mocked(refreshControlUiServiceWorker).mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function setup(phase: ApplicationGatewayPhase, stale = true, hidden = false) {
  const connect = vi.fn();
  const visibility = vi.spyOn(document, "visibilityState", "get");
  visibility.mockReturnValue(hidden ? "hidden" : "visible");
  const snapshot = {
    phase,
    lastErrorCode: null,
    client: {
      needsWakeReconnect: stale,
      needsReachabilityReconnect: false,
      checkInboundSilence: () => {},
      gatewayUrl: "ws://localhost",
    },
  };
  const dispose = startGatewayPageActivation(
    { snapshot, connect, subscribe: () => () => {} },
    document,
    window,
  );
  onTestFinished(dispose);
  const foreground = () => {
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
  };
  return { connect, visibility, dispose, foreground };
}
const online = () => window.dispatchEvent(new Event("online"));
const pageshow = (persisted: boolean) =>
  window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted }));

it.each(["stopped", "offline", "reload-required"] as const)(
  "preserves %s across page restoration, online, and visibility signals",
  async (phase: ApplicationGatewayPhase) => {
    const { connect, visibility, foreground } = setup(phase);
    for (const activate of [
      () => pageshow(true),
      online,
      () => {
        visibility.mockReturnValue("hidden");
        document.dispatchEvent(new Event("visibilitychange"));
        foreground();
      },
    ]) {
      const refreshed = Promise.withResolvers<void>();
      vi.mocked(refreshControlUiServiceWorker).mockImplementationOnce(async () => {
        refreshed.resolve();
        return false;
      });
      activate();
      await refreshed.promise;
    }
    expect(connect).not.toHaveBeenCalled();
    expect(refreshControlUiServiceWorker).toHaveBeenCalledTimes(3);
  },
);

it.each([
  ["reconnecting", true, 1],
  ["connected", false, 0],
] as const)("coalesces online/foreground signals for a %s client", async (phase, stale, calls) => {
  const { connect, foreground } = setup(phase, stale, stale);
  if (stale) {
    foreground();
  }
  online();
  await Promise.resolve();
  expect(connect).toHaveBeenCalledTimes(calls);
  await vi.waitFor(() => expect(refreshControlUiServiceWorker).toHaveBeenCalledOnce());
});

it("ignores initial pageshow and removes every listener on dispose", async () => {
  const { connect, dispose } = setup("connecting");
  pageshow(false);
  await Promise.resolve();
  expect(connect).not.toHaveBeenCalled();

  dispose();
  pageshow(true);
  online();
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  expect(connect).not.toHaveBeenCalled();
  expect(refreshControlUiServiceWorker).not.toHaveBeenCalled();
});

function setupRecovery() {
  vi.useFakeTimers({
    toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  vi.stubGlobal("WebSocket", MockWebSocket);
  wsInstances.length = 0;
  const fetchProbe = vi.fn(async (_url: URL, _options: RequestInit) =>
    Response.json({ ok: true, status: "live" }),
  );
  vi.stubGlobal("fetch", fetchProbe);
  const listeners = new Set<() => void>();
  const makeClient = () =>
    new GatewayBrowserClient({
      url: `ws://${window.location.host}`,
      onConnecting: () => {
        snapshot.reconnectAt = undefined;
        notify();
      },
      onReconnectScheduled: (delayMs) => {
        snapshot.reconnectAt = Date.now() + delayMs;
        notify();
      },
      onClose: (info) => {
        snapshot.lastErrorCode = info.busy ? "GATEWAY_BUSY" : null;
        notify();
      },
    });
  const snapshot: {
    client: GatewayBrowserClient;
    phase: ApplicationGatewayPhase;
    lastErrorCode: string | null;
    reconnectAt?: number;
    restartPending?: boolean;
    suspensionPhase?: "draining" | "accepting";
  } = { client: makeClient(), phase: "reconnecting", lastErrorCode: null };
  const notify = () => listeners.forEach((listener) => listener());
  const connect = vi.fn(() => {
    snapshot.client.stop();
    snapshot.client = makeClient();
    snapshot.client.start();
    notify();
  });
  snapshot.client.start();
  const dispose = startGatewayPageActivation(
    {
      snapshot,
      connect,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    document,
    window,
  );
  onTestFinished(() => {
    dispose();
    snapshot.client.stop();
  });
  return { snapshot, connect, fetchProbe, visibility, notify, dispose };
}

async function connectRecovery() {
  // Without crypto.subtle the plan skips device identity and sends connect at once.
  let requestId = 0;
  vi.stubGlobal("crypto", { randomUUID: () => `wake-${++requestId}` });
  const recovery = setupRecovery();
  const socket = wsInstances[0]!;
  socket.emitOpen();
  socket.emitConnectChallenge({ nonce: "wake-challenge", ts: Date.now() });
  await vi.advanceTimersByTimeAsync(0);
  const request = JSON.parse(socket.sent.at(-1)!);
  expect(request.method).toBe("connect");
  socket.emitMessage({
    type: "res",
    id: request.id,
    ok: true,
    payload: {
      type: "hello-ok",
      protocol: 4,
      auth: { role: "operator", scopes: [] },
      policy: { tickIntervalMs: 30_000 },
    },
  });
  await vi.advanceTimersByTimeAsync(0);
  recovery.snapshot.phase = "connected";
  recovery.notify();
  return { ...recovery, socket };
}
const healthProbes = (socket: MockWebSocket) =>
  socket.sent.map((frame) => JSON.parse(frame)).filter((frame) => frame.method === "health");

it.each(["visibility", "focus"])(
  "probes a recently active open socket on %s and retires it within 20 s if silent",
  async (trigger) => {
    const { socket, visibility } = await connectRecovery();
    if (trigger === "visibility") {
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    }
    // Return between the watchdog's once-a-second checks.
    await vi.advanceTimersByTimeAsync(1_500);
    visibility.mockReturnValue("visible");
    if (trigger === "visibility") {
      document.dispatchEvent(new Event("visibilitychange"));
    }
    window.dispatchEvent(new FocusEvent("focus"));
    await vi.advanceTimersByTimeAsync(0);
    const probes = healthProbes(socket);
    expect(probes).toHaveLength(1);
    expect(probes[0].params).toEqual({ probe: false, livenessOnly: true });
    await vi.advanceTimersByTimeAsync(5_000);
    // Switching back again keeps the running probe and its deadline.
    window.dispatchEvent(new FocusEvent("focus"));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(healthProbes(socket)).toHaveLength(1);
    expect(socket.lastClose).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.lastClose).toBeNull();
    expect(healthProbes(socket)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(socket.lastClose).toEqual({ code: 4000, reason: "inbound silence probe timeout" });
    await vi.advanceTimersByTimeAsync(0);
    expect(wsInstances).toHaveLength(2);
  },
);

it("keeps a healthy socket when its wake probe answers", async () => {
  const { socket, visibility, connect } = await connectRecovery();
  visibility.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(1_000);
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new FocusEvent("focus"));
  // A local Gateway can send a frame, take the probe, and answer within one millisecond.
  socket.emitMessage({ type: "event", event: "tick", seq: 1, payload: {} });
  await vi.advanceTimersByTimeAsync(0);
  const [probe] = healthProbes(socket);
  expect(probe).toBeDefined();
  socket.emitMessage({ type: "res", id: probe.id, ok: true, payload: {} });
  await vi.advanceTimersByTimeAsync(15_000);
  expect(socket.lastClose).toBeNull();
  expect(connect).not.toHaveBeenCalled();
  expect(wsInstances).toHaveLength(1);
});

it("probes an admitted socket on wake even past the tick window", async () => {
  const { socket, visibility, connect } = await connectRecovery();
  visibility.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(60_000);
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
  expect(connect).not.toHaveBeenCalled();
  expect(healthProbes(socket)).toHaveLength(1);
});

it.each([false, true])(
  "replaces a blackholed opening without an online event (HTTP initially live: %s)",
  async (initiallyLive) => {
    const { connect, fetchProbe, snapshot, notify } = setupRecovery();
    if (initiallyLive) {
      await vi.advanceTimersByTimeAsync(9_000);
    } else {
      fetchProbe.mockRejectedValue(new TypeError("offline"));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(connect).not.toHaveBeenCalled();
      fetchProbe.mockResolvedValue(Response.json({ ok: true, status: "live" }));
      await vi.advanceTimersByTimeAsync(2_500);
    }
    expect(connect).toHaveBeenCalledOnce();
    expect(wsInstances).toHaveLength(2);
    expect(wsInstances[0]?.lastClose).not.toBeNull();
    snapshot.phase = "connected";
    notify();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(connect).toHaveBeenCalledOnce();
  },
);

it("cuts short transport backoff after a successful fresh probe", async () => {
  const { connect, fetchProbe } = setupRecovery();
  fetchProbe.mockRejectedValue(new TypeError("offline"));
  // Grow the real protocol backoff past the 2.5-second reachability interval.
  for (const wait of [800, 1_360, 2_312]) {
    wsInstances.at(-1)!.emitClose(1006, "network lost");
    await vi.advanceTimersByTimeAsync(wait);
  }
  wsInstances.at(-1)!.emitClose(1006, "network lost");
  fetchProbe.mockResolvedValue(Response.json({ ok: true, status: "live" }));
  await vi.advanceTimersByTimeAsync(2_500);
  expect(connect).toHaveBeenCalledOnce();
});

it("preserves connect backoff while HTTP health remains live", async () => {
  vi.stubGlobal("crypto", { randomUUID: () => "synthetic-connect" });
  const { connect, fetchProbe } = setupRecovery();
  for (const delay of [880, 1_496, 2_544]) {
    const socket = wsInstances.at(-1)!;
    socket.emitOpen();
    socket.emitConnectChallenge({ nonce: "synthetic-challenge", ts: Date.now() });
    await vi.advanceTimersByTimeAsync(0);
    const request = JSON.parse(socket.sent.at(-1)!);
    expect(request.method).toBe("connect");
    socket.emitMessage({
      type: "res",
      id: request.id,
      ok: false,
      error: { code: "UNAVAILABLE", message: "temporarily unavailable", retryable: true },
    });
    await vi.advanceTimersByTimeAsync(0);
    const attempts = wsInstances.length;
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(wsInstances).toHaveLength(attempts);
    await vi.advanceTimersByTimeAsync(1);
    expect(wsInstances).toHaveLength(attempts + 1);
  }
  expect(fetchProbe).toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
});

it("finds a restored link within one second during a short outage", async () => {
  const { snapshot, connect, fetchProbe } = setupRecovery();
  // A refused transport is waiting, rather than holding a live upgrade open.
  snapshot.client.stop();
  fetchProbe.mockRejectedValue(new TypeError("offline"));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(connect).not.toHaveBeenCalled();
  fetchProbe.mockResolvedValue(Response.json({ ok: true, status: "live" }));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(connect).toHaveBeenCalledOnce();
});

it("backs off failed health checks without ordinary notifications restarting the fast window", async () => {
  const { snapshot, notify, connect, fetchProbe } = setupRecovery();
  snapshot.client.stop();
  fetchProbe.mockRejectedValue(new TypeError("offline"));
  for (let elapsed = 0; elapsed < 60_000; elapsed += 5_000) {
    await vi.advanceTimersByTimeAsync(5_000);
    notify();
  }
  expect(fetchProbe).toHaveBeenCalledTimes(20);
  expect(connect).not.toHaveBeenCalled();
});

it("recovers at once when an app switch returns focus to a still-visible window", async () => {
  const { snapshot, connect, fetchProbe } = setupRecovery();
  snapshot.client.stop();
  fetchProbe.mockRejectedValue(new TypeError("offline"));
  // Sustained failures back the health check off to one per 4–5 seconds.
  await vi.advanceTimersByTimeAsync(30_000);
  fetchProbe.mockResolvedValue(Response.json({ ok: true, status: "live" }));
  window.dispatchEvent(new FocusEvent("focus"));
  await vi.advanceTimersByTimeAsync(50);
  expect(connect).toHaveBeenCalledOnce();
  expect(refreshControlUiServiceWorker).not.toHaveBeenCalled();
});

it("retries an inferred busy upgrade once when its health check straddles link restoration", async () => {
  const { snapshot, connect, fetchProbe } = setupRecovery();
  fetchProbe.mockRejectedValue(new TypeError("offline"));
  wsInstances[0]!.emitClose(1006, "");
  await vi.advanceTimersByTimeAsync(875);
  expect(connect).not.toHaveBeenCalled();
  // The first retry starts after the activation owner has observed a failed probe.
  await vi.advanceTimersByTimeAsync(5);
  const restored = Promise.withResolvers<Response>();
  fetchProbe.mockReturnValueOnce(restored.promise);
  wsInstances.at(-1)!.emitClose(1006, "");
  fetchProbe.mockImplementation(async () => Response.json({ ok: true, status: "live" }));
  restored.resolve(Response.json({ ok: true, status: "live" }));
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshot.lastErrorCode).toBe("GATEWAY_BUSY");
  await vi.advanceTimersByTimeAsync(875);
  expect(connect).toHaveBeenCalledOnce();

  // A second rejected upgrade with an already-live endpoint is genuinely busy.
  wsInstances.at(-1)!.emitClose(1006, "");
  await vi.advanceTimersByTimeAsync(0);
  expect(snapshot.lastErrorCode).toBe("GATEWAY_BUSY");
  await vi.advanceTimersByTimeAsync(4_000);
  expect(connect).toHaveBeenCalledOnce();
});

it.each(["online", "visible"])("restarts a backed-off probe immediately on %s", async (trigger) => {
  const { snapshot, visibility, connect, fetchProbe } = setupRecovery();
  snapshot.client.stop();
  fetchProbe.mockRejectedValue(new TypeError("offline"));
  await vi.advanceTimersByTimeAsync(10_000);
  const previousCalls = fetchProbe.mock.calls.length;
  // An activation must also refresh a stalled opening once it is old enough.
  snapshot.client.start();
  await vi.advanceTimersByTimeAsync(8_000);
  if (trigger === "visible") {
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
  } else {
    online();
  }
  fetchProbe.mockResolvedValue(Response.json({ ok: true, status: "live" }));
  await vi.advanceTimersByTimeAsync(0);
  expect(fetchProbe.mock.calls.length).toBeGreaterThan(previousCalls);
  expect(connect).toHaveBeenCalledOnce();
});

it("does not treat a refused reachability probe as a live Gateway", async () => {
  const { connect, fetchProbe } = setupRecovery();
  // A sign-in proxy refusal is browser-access evidence, not Gateway liveness.
  fetchProbe.mockImplementation(async () => Response.json({}, { status: 401 }));
  await vi.advanceTimersByTimeAsync(20_000);
  expect(fetchProbe).toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
});

it.each([
  "young opening",
  "opened socket",
  "hidden",
  "restart",
  "suspension",
  "starting",
  "busy",
  "stopped",
])("does not replace a %s client on periodic reachability evidence", async (kind) => {
  const { connect, fetchProbe, visibility, snapshot, notify } = setupRecovery();
  if (kind === "opened socket") {
    wsInstances[0]!.emitOpen();
  }
  if (kind === "hidden") {
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
  }
  if (kind === "restart") {
    snapshot.restartPending = true;
  }
  if (kind === "suspension") {
    snapshot.suspensionPhase = "draining";
  }
  if (kind === "starting") {
    snapshot.phase = "starting";
  }
  if (kind === "stopped") {
    snapshot.phase = "stopped";
  }
  if (kind === "busy") {
    snapshot.lastErrorCode = "GATEWAY_BUSY";
  }
  notify();
  await vi.advanceTimersByTimeAsync(kind === "young opening" ? 7_999 : 15_000);
  expect(connect).not.toHaveBeenCalled();
  expect(fetchProbe).not.toHaveBeenCalled();
});

it.each(["hidden", "connected", "opened", "replaced", "restart", "dispose"])(
  "ignores a probe that succeeds after the page is %s",
  async (kind) => {
    const { connect, fetchProbe, snapshot, visibility, notify, dispose } = setupRecovery();
    const pending = Promise.withResolvers<Response>();
    fetchProbe.mockReturnValue(pending.promise);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchProbe).toHaveBeenCalledOnce();
    if (kind === "hidden") {
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    }
    if (kind === "connected") {
      snapshot.phase = "connected";
    }
    if (kind === "opened") {
      wsInstances[0]!.emitOpen();
    }
    if (kind === "restart") {
      snapshot.restartPending = true;
    }
    if (kind === "replaced") {
      snapshot.client.stop();
      snapshot.client = new GatewayBrowserClient({ url: `ws://${window.location.host}` });
      snapshot.client.start();
    }
    if (kind === "dispose") {
      dispose();
    }
    notify();
    pending.resolve(Response.json({ ok: true, status: "live" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(connect).not.toHaveBeenCalled();
  },
);

it("does not overlap slow probes or replace a socket on a response past the deadline", async () => {
  const { connect, fetchProbe } = setupRecovery();
  const pending = Promise.withResolvers<Response>();
  fetchProbe.mockReturnValue(pending.promise);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(fetchProbe).toHaveBeenCalledOnce();
  expect(fetchProbe.mock.calls[0]?.[1].signal?.aborted).toBe(true);
  pending.resolve(Response.json({ ok: true, status: "live" }));
  await vi.advanceTimersByTimeAsync(0);
  expect(connect).not.toHaveBeenCalled();
});

it("includes failed fetch time in the probe interval instead of delaying the next recovery check", async () => {
  const { fetchProbe, connect } = setupRecovery();
  fetchProbe.mockImplementation(
    (_url, options) =>
      new Promise((_resolve, reject) => {
        options.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      }),
  );
  // The first stale-opening check falls at 8.75 s. Two 5 s deadlines
  // consume the retry intervals, so the third probe starts before 19 s.
  await vi.advanceTimersByTimeAsync(19_000);
  expect(fetchProbe).toHaveBeenCalledTimes(3);
  expect(connect).not.toHaveBeenCalled();
});
