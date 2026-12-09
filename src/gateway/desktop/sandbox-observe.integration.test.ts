import { once } from "node:events";
import http from "node:http";
import { expect, it, vi } from "vitest";
import { WebSocketServer } from "../../../packages/gateway-client/src/websocket.js";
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

it("opens fresh single-use observations over websockify after expiry, with server-side auth and explicit control", async () => {
  const received: Buffer[][] = [];
  const backend = http.createServer();
  const websockify = new WebSocketServer({ server: backend, path: "/websockify" });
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
  const noVncPort = await listenLoopback(backend);
  cleanup.push(async () => {
    for (const peer of websockify.clients) {
      peer.terminate();
    }
    await new Promise<void>((resolve) => {
      websockify.close(() => resolve());
    });
    await closeServer(backend);
  });
  const registry = createDesktopSessionRegistry();
  cleanup.push(() => registry.stopAll());
  const url = await startObserveGateway(cleanup, registry);
  const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
  const options = {
    target: { containerId: "a".repeat(64), noVncPort, password: "password" },
    registry,
    requester: { connId: "sandbox-operator", isCurrent: () => true },
  };
  const expired = await observeSandboxDesktop({ ...options, control: false });
  clock.mockReturnValue(61_001);
  await expectUnauthorizedUpgrade(url + expired.wsPath, cleanup);
  for (const control of [false, true]) {
    const observed = await observeSandboxDesktop({ ...options, control });
    expect(observed.expiresAtMs).toBe(121_001);
    expect(observed).not.toHaveProperty("vncPassword");
    expect(observed).not.toHaveProperty("credentials");
    await expectUnauthorizedUpgrade(url + "/desktop/observe?token=not-a-ticket", cleanup);
    const viewer = await connectRfbObserver(cleanup, url + observed.wsPath);
    expect(await viewer.nextFrame()).toEqual(Buffer.alloc(4));
    viewer.ws.send(Buffer.concat([KEY, UPDATE]));
    const expected = Buffer.concat([
      Buffer.from([control ? 0 : 1]),
      ...(control ? [KEY] : []),
      UPDATE,
    ]);
    await expect.poll(() => Buffer.concat(received.at(-1) ?? [])).toEqual(expected);
    await expectUnauthorizedUpgrade(url + observed.wsPath, cleanup);
    const closed = once(viewer.ws, "close");
    viewer.ws.close();
    await closed;
  }
});
