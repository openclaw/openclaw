import path from "node:path";
import { rawDataToString } from "@openclaw/gateway-client/websocket-data";
import { afterEach, expect, test, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  connectReq,
  CONTROL_UI_CLIENT,
  installGatewayTestHooks,
  onceMessage,
  openWs,
  rpcReq,
  withGatewayServer,
} from "./server.auth.test-helpers.js";

installGatewayTestHooks({ scope: "suite" });
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

test("releases the joining browser's roster on refusal or after history without waiting for a pong", async () => {
  await withGatewayServer(async ({ port }) => {
    const origin = `http://127.0.0.1:${port}`;
    const join = (instanceId: string, caps: string[] = []) => ({
      client: { ...CONTROL_UI_CLIENT, instanceId },
      browserOrigin: origin,
      deviceIdentityPath: path.join(
        tempDirs.make("initial-presence-"),
        "client",
        "credentials.sqlite",
      ),
      prePairDevice: true,
      caps,
    });
    const caps = ["hello-presence-self", "presence-deltas", "chat-startup-commands-on-demand"];
    const rejected = await openWs(port, { origin });
    try {
      const roster = onceMessage(rejected, (frame) => frame.event === "presence");
      expect((await connectReq(rejected, join("rejected", caps))).ok).toBe(true);
      const refused = await rpcReq(rejected, "sessions.messages.subscribe", {
        key: "agent:main:main",
        initialHistory: { limit: 0 },
      });
      expect(refused).toMatchObject({ ok: false, error: { code: "INVALID_REQUEST" } });
      expect(await roster).toMatchObject({ payload: { reset: true } });
    } finally {
      rejected.close();
    }
    const peer = await openWs(port, { origin });
    const browser = await openWs(port, { origin });
    try {
      expect((await connectReq(peer, join("observer"))).ok).toBe(true);
      const published = onceMessage<{
        event?: string;
        payload?: { presence?: { instanceId?: string }[] };
      }>(
        peer,
        (frame) =>
          frame.event === "presence" &&
          frame.payload?.presence?.some((row) => row.instanceId === "joining") === true,
      );
      const events: string[] = [];
      browser.on("message", (data) => {
        const frame = JSON.parse(rawDataToString(data));
        if (
          frame.event === "presence" ||
          frame.payload?.type === "hello-ok" ||
          frame.payload?.initialHistory
        ) {
          events.push(frame.event ?? frame.payload.type ?? "history");
        }
      });
      using pong = vi.spyOn(browser, "pong").mockImplementation(() => {});
      const roster = onceMessage(browser, (frame) => frame.event === "presence");
      const hello = await connectReq(browser, join("joining", caps));
      expect(hello.ok).toBe(true);
      const subscription = await rpcReq(browser, "sessions.messages.subscribe", {
        key: "agent:main:main",
        initialHistory: { limit: 1 },
      });
      expect(subscription).toMatchObject({
        ok: true,
        payload: { subscribed: true, initialHistory: { ok: true } },
      });
      await published;
      expect((await rpcReq(browser, "health", {})).ok).toBe(true);
      expect(await roster).toMatchObject({ payload: { reset: true } });
      expect(pong).not.toHaveBeenCalled();
      expect(events).toEqual(["hello-ok", "history", "presence"]);
    } finally {
      browser.close();
      peer.close();
    }
  });
});
