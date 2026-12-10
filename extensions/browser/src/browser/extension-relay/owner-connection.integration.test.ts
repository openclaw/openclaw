import { once } from "node:events";
import { clearRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { rawDataToString } from "openclaw/plugin-sdk/webhook-ingress";
import type { RawData, WebSocket } from "openclaw/plugin-sdk/websocket-runtime";
import { afterEach, expect, it, vi } from "vitest";
import {
  createBrowserControlContext,
  startBrowserControlServiceFromConfig,
  stopBrowserControlService,
} from "../../control-service.js";
import { authenticateRelayOwner } from "./owner-auth-client.js";
import * as ownerAuth from "./owner-auth-client.js";
import { RelayOwnerClient } from "./owner-client.js";
import { withConnectedDaemon } from "./relay-coexistence.test-support.js";

afterEach(clearRuntimeConfigSnapshot);
afterEach(() => vi.restoreAllMocks());

const connectOwner = (port: number, token: string) =>
  authenticateRelayOwner({ port, token, profile: "chrome", signal: new AbortController().signal });

function ownerRequests(ws: WebSocket) {
  let sequence = 0;
  return async (op: string, fields: object = {}) => {
    const id = ++sequence;
    const response = receive(ws, (value) => value.id === id);
    ws.send(JSON.stringify({ id, op, ...fields }));
    return await response;
  };
}

function receive(ws: WebSocket, accepts: (value: Record<string, unknown>) => boolean) {
  return new Promise<Record<string, unknown>>((resolve) => {
    const onMessage = (raw: RawData) => {
      const value: Record<string, unknown> = JSON.parse(rawDataToString(raw));
      if (!accepts(value)) {
        return;
      }
      ws.off("message", onMessage);
      resolve(value);
    };
    ws.on("message", onMessage);
  });
}

it("scopes references to their authenticated connection and releases native claims on peer loss", () =>
  withConnectedDaemon(async ({ port, token, extension, holdDetach }) => {
    const first = await connectOwner(port, token);
    const second = await connectOwner(port, token);
    const request = ownerRequests(first.ws);
    const other = ownerRequests(second.ws);
    const hold = holdDetach();
    try {
      await startBrowserControlServiceFromConfig();
      await createBrowserControlContext().forProfile("chrome").listTabs();
      const { result: ref } = await request("capture", { targetId: "fixture-target" });
      expect(ref).toBeTypeOf("string");
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 360_000);
      await expect(request("resolve", { ref })).resolves.toHaveProperty("result", "fixture-target");
      clock.mockRestore();
      await expect(other("resolve", { ref })).resolves.toEqual({ id: 1, result: null });
      await request("release", { ref });
      await expect(request("cdp.open", { ref })).resolves.toHaveProperty("error");

      // Give the first owner a real logical claimant before the Gateway drops its own.
      const { result: stream } = await request("cdp.open");
      const attached = receive(
        first.ws,
        (value) =>
          value.stream === stream &&
          typeof value.frame === "string" &&
          JSON.parse(value.frame).method === "Target.attachedToTarget",
      );
      const frame = JSON.stringify({
        id: 1,
        method: "Target.setAutoAttach",
        params: { autoAttach: true, flatten: true },
      });
      first.ws.send(JSON.stringify({ stream, frame }));
      await attached;
      await stopBrowserControlService();
      first.ws.terminate();
      await hold.entered;
      expect(extension.readyState).toBe(1);
      await expect(other("ready", { timeoutMs: 0 })).resolves.toMatchObject({
        result: { ready: true, identity: { extensionVersion: "2" } },
      });
      hold.release();
      const closed = once(second.ws, "close");
      await other("close");
      second.ws.close();
      await closed;
    } finally {
      hold.release();
      first.ws.terminate();
      second.ws.terminate();
    }
  }));

it("owns malformed-frame errors after owner authentication without stopping the relay", () =>
  withConnectedDaemon(async ({ port, token, extension }) => {
    const failed = await connectOwner(port, token);
    const healthy = await connectOwner(port, token);
    try {
      const closed = once(failed.ws, "close");
      failed.ws.send("invalid client frame", { mask: false });
      const [code] = await closed;
      expect(code).toBe(1002);
      await expect(ownerRequests(healthy.ws)("ready", { timeoutMs: 0 })).resolves.toMatchObject({
        result: { ready: true },
      });
      expect(extension.readyState).toBe(1);
    } finally {
      failed.ws.terminate();
      healthy.ws.terminate();
    }
  }));

it("recovers browser control on the next use after the borrowed CDP socket drops", async () => {
  const authentication = vi.spyOn(ownerAuth, "authenticateRelayOwner");
  try {
    await withConnectedDaemon(async ({ port }) => {
      await startBrowserControlServiceFromConfig();
      const profile = createBrowserControlContext().forProfile("chrome");
      await profile.ensureBrowserAvailable();
      await expect(profile.listTabs()).resolves.toMatchObject([{ targetId: "fixture-target" }]);
      const connection = await authentication.mock.results[0]?.value;
      if (!connection) {
        throw new Error("Expected an authenticated owner socket");
      }
      const closed = once(connection.ws, "close");
      connection.ws.terminate();
      await closed;

      await profile.ensureBrowserAvailable();
      await expect(profile.listTabs()).resolves.toMatchObject([{ targetId: "fixture-target" }]);
      expect(authentication.mock.calls.map(([params]) => [params.port, params.profile])).toEqual([
        [port, "chrome"],
        [port, "chrome"],
      ]);
    });
  } finally {
    authentication.mockRestore();
  }
});

it("closes a read-only policy inspection without retiring the serving relay", async () => {
  const authentication = vi.spyOn(ownerAuth, "authenticateRelayOwner");
  await withConnectedDaemon(async ({ port, token, extension }) => {
    await expect(
      RelayOwnerClient.inspect({
        port,
        token,
        profile: "chrome",
        signal: AbortSignal.timeout(5_000),
      }),
    ).resolves.toMatchObject({ minimumAuthVersion: 3, ready: true });
    const connection = await authentication.mock.results[0]?.value;
    expect(connection).toBeDefined();
    await expect.poll(() => connection?.ws.readyState).toBe(3);
    expect(extension.readyState).toBe(1);
  });
});
