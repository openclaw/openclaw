import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import { expect, it, vi } from "vitest";
import { WebSocketServer } from "../../../packages/gateway-client/src/websocket.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { emitSessionIdentityMutation } from "../../sessions/session-lifecycle-events.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  closeServer,
  expectUnauthorizedUpgrade,
  listenLoopback,
  setupDesktopDiagnostics,
} from "./desktop.test-support.js";
import { connectRfbObserver, RFB_VERSION, startObserveGateway } from "./observe.test-support.js";
import { observeSandboxDesktop } from "./sandbox-source.js";
import { createDesktopSessionRegistry } from "./session-registry.js";

const cleanup: Array<() => Promise<void>> = [];
setupDesktopDiagnostics(cleanup, "sandbox-observer-relay-", true);
const KEY = Buffer.from([4, 1, 0, 0, 0, 0, 0, 65]);
const UPDATE = Buffer.from([3, 1, 0, 0, 0, 0, 0, 64, 0, 64]);

it("authenticates single-use observations on the current noVNC port and closes the viewer when the browser restarts and control after reset", async () => {
  const received: Buffer[][] = [];
  const backendA = http.createServer();
  const backendB = http.createServer();
  const backends = [backendA, backendB];
  const websockify = new WebSocketServer({
    noServer: true,
    path: "/websockify",
    maxPayload: 64 * 1024,
  });
  let connectedBackend: number | undefined;
  for (const [index, backend] of backends.entries()) {
    backend.on("upgrade", (req, socket, head) =>
      websockify.handleUpgrade(req, socket, head, (peer) => {
        connectedBackend = index;
        websockify.emit("connection", peer);
      }),
    );
  }
  websockify.on("connection", (peer) => {
    const input: Buffer[] = [];
    received.push(input);
    let phase = 0;
    peer.send(RFB_VERSION);
    peer.on("message", (bytes) => {
      const frame = Buffer.from(bytes as Buffer);
      if (phase === 0) {
        expect(frame).toEqual(RFB_VERSION);
        peer.send(Buffer.from([1, 2]));
      } else if (phase === 1) {
        expect(frame).toEqual(Buffer.from([2]));
        peer.send(Buffer.from("0123456789abcdef"));
      } else if (phase === 2) {
        expect(frame.toString("hex")).toBe("5645abeb5f1e6475e8feb11beb66ea19");
        peer.send(Buffer.alloc(4));
      } else {
        input.push(frame);
      }
      phase++;
    });
  });
  const [noVncPort, restartedPort] = await Promise.all([
    listenLoopback(backendA),
    listenLoopback(backendB),
  ]);
  cleanup.push(async () => {
    for (const peer of websockify.clients) {
      peer.terminate();
    }
    await new Promise<void>((resolve) => {
      websockify.close(() => resolve());
    });
    await Promise.all(backends.map(closeServer));
  });
  const registry = createDesktopSessionRegistry();
  cleanup.push(() => registry.stopAll());
  const url = await startObserveGateway(cleanup, registry);
  const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
  const chat = chatRef({
    agentId: "main",
    sessionKey: "agent:main:sandbox-observer",
    storePath: "/sandbox-observer-test/sessions.sqlite",
  });
  const databaseIdentity = "test-store";
  const reset = (store: string) => {
    const target = { sessionId: "observer-session", sessionKeys: [chat.sessionKey] };
    emitSessionIdentityMutation({
      kind: "reset",
      databaseIdentity: store,
      agentId: chat.agentId,
      previous: target,
      current: target,
    });
  };
  let admitted = true;
  const options = {
    target: {
      containerId: "a".repeat(64),
      noVncHost: "127.0.0.1" as const,
      noVncPort,
      password: "password",
    },
    registry,
    requester: { connId: "sandbox-operator", isCurrent: () => true },
    isAdmitted: async () => admitted,
    session: {
      chat,
      databaseIdentity,
      assertCurrent: () => {},
    },
  };
  const expired = await observeSandboxDesktop({ ...options, control: false });
  clock.mockReturnValue(61_001);
  await expectUnauthorizedUpgrade(url + expired.wsPath, cleanup);
  clock.mockReturnValue(1_000);
  const refused = await observeSandboxDesktop({ ...options, control: false });
  admitted = false;
  await expectUnauthorizedUpgrade(url + refused.wsPath, cleanup);
  clock.mockReturnValue(61_001);
  for (const control of [false, true]) {
    admitted = true;
    const observed = await observeSandboxDesktop({
      ...options,
      target: { ...options.target, noVncPort: control ? restartedPort : noVncPort },
      control,
    });
    expect(observed.expiresAtMs).toBe(121_001);
    expect(observed).not.toHaveProperty("vncPassword");
    expect(observed).not.toHaveProperty("credentials");
    await expectUnauthorizedUpgrade(url + "/desktop/observe?token=not-a-ticket", cleanup);
    const viewer = await connectRfbObserver(cleanup, url + observed.wsPath);
    expect(connectedBackend).toBe(control ? 1 : 0);
    expect(await viewer.nextFrame()).toEqual(Buffer.alloc(4));
    admitted = false;
    if (control) {
      reset("unrelated-store");
    }
    viewer.ws.send(Buffer.concat([KEY, UPDATE]));
    const expected = Buffer.concat([
      Buffer.from([control ? 0 : 1]),
      ...(control ? [KEY] : []),
      UPDATE,
    ]);
    await expect.poll(() => Buffer.concat(received.at(-1) ?? [])).toEqual(expected);
    await expectUnauthorizedUpgrade(url + observed.wsPath, cleanup);
    const closed = once(viewer.ws, "close");
    if (control) {
      reset(databaseIdentity);
      expect((await closed)[0]).toBe(4006);
    } else {
      for (const peer of websockify.clients) {
        peer.terminate();
      }
      expect((await closed)[0]).toBe(1000);
    }
    const { containerId, noVncHost } = options.target;
    const sourceKey = `sandbox:${containerId}:${noVncHost}:${control ? restartedPort : noVncPort}`;
    expect(registry.isOwnerEpochCurrent(sourceKey, 1)).toBe(true);
    await registry.stop(sourceKey);
    expect(registry.isOwnerEpochCurrent(sourceKey, 1)).toBe(false);
  }
});

async function startViewer(upgradeDelayMs = 0) {
  const backend = http.createServer();
  const websockify = new WebSocketServer({ noServer: true });
  const delays = new Set<ReturnType<typeof setTimeout>>();
  const sockets = new Set<Duplex>();
  backend.on("upgrade", (req, socket, head) => {
    sockets.add(socket);
    socket.on("error", () => {});
    const upgrade = () => websockify.handleUpgrade(req, socket, head, () => {});
    if (upgradeDelayMs === 0) {
      upgrade();
      return;
    }
    const delay = setTimeout(() => {
      delays.delete(delay);
      if (!socket.destroyed) {
        upgrade();
      }
    }, upgradeDelayMs);
    delays.add(delay);
  });
  const noVncPort = await listenLoopback(backend);
  const registry = createDesktopSessionRegistry();
  cleanup.push(async () => {
    await registry.stopAll();
    delays.forEach(clearTimeout);
    sockets.forEach((socket) => socket.destroy());
    websockify.close();
    await closeServer(backend);
  });
  const url = await startObserveGateway(cleanup, registry);
  const observe = async (isAdmitted: () => Promise<boolean>, signal?: AbortSignal) => {
    const observed = await observeSandboxDesktop({
      target: {
        containerId: "b".repeat(64),
        noVncHost: "127.0.0.1",
        noVncPort,
        password: "password",
      },
      registry,
      control: false,
      requester: {
        connId: "sandbox-operator",
        isCurrent: () => !signal?.aborted,
        ...(signal ? { signal } : {}),
      },
      isAdmitted,
      session: {
        chat: chatRef({
          agentId: "main",
          sessionKey: "agent:main:sandbox-observer",
          storePath: "/sandbox-observer-test/sessions.sqlite",
        }),
        databaseIdentity: "test-store",
        assertCurrent: () => {},
      },
    });
    return url + observed.wsPath;
  };
  const sourceKey = `sandbox:${"b".repeat(64)}:127.0.0.1:${noVncPort}`;
  return { observe, isOpen: () => registry.hasSession(sourceKey, 1) };
}

it("opens a view whose ticket is redeemed just before it expires and releases every unused source", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { observe, isOpen } = await startViewer();
  const checking = createDeferredCore();
  const checked = createDeferredCore();
  const late = await observe(async () => {
    checking.resolve();
    await checked.promise;
    return true;
  });
  await vi.advanceTimersByTimeAsync(59_000);
  const opening = connectRfbObserver(cleanup, late);
  await checking.promise;
  await vi.advanceTimersByTimeAsync(5_000);
  checked.resolve();
  const viewer = await opening;
  expect(isOpen()).toBe(true);
  viewer.ws.terminate();
  await viewer.closed;

  const disconnected = new AbortController();
  for (const finish of [
    async () => {
      await observe(async () => true);
      await vi.advanceTimersByTimeAsync(60_000);
    },
    async () => {
      await expectUnauthorizedUpgrade(await observe(async () => false), cleanup);
    },
    async () => {
      await observe(async () => true, disconnected.signal);
      disconnected.abort();
    },
    async () => {
      await observe(async () => true, disconnected.signal).catch(() => {});
    },
  ]) {
    await finish();
    await vi.advanceTimersByTimeAsync(60_000);
    await expect.poll(isOpen).toBe(false);
  }
});

it.each([
  [undefined, true],
  [100, false],
  [45_000, true],
] as const)("gives a slow viewer the configured %s ms to connect", async (configured, opens) => {
  vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "gateway.desktop-connect": configured }));
  const { observe } = await startViewer(400);
  const viewer = await connectRfbObserver(cleanup, await observe(async () => true));
  const outcome = await Promise.race([
    viewer.closed.then(({ code }) => code),
    new Promise<string>((resolve) => {
      setTimeout(() => resolve("open"), 1_000);
    }),
  ]);
  expect(outcome).toBe(opens ? "open" : 1011);
});

it.each([
  [undefined, 1_000],
  [0, 1_000],
  [45_000, 45_000],
] as const)("checks the viewer for the configured %s ms", async (configured, expected) => {
  vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "gateway.sandbox-desktop-probe": configured }));
  const { observe } = await startViewer();
  vi.spyOn(Date, "now").mockReturnValue(1_000);
  const wait = vi.spyOn(net.Socket.prototype, "setTimeout");
  await observe(async () => true);
  expect(wait).toHaveBeenCalledWith(expected, expect.any(Function));
});
