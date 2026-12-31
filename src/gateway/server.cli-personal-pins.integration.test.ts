import { expect, test } from "vitest";
import { WebSocket } from "ws";
import { acquireGatewayTestWebSocket } from "../../test/helpers/gateway-websocket.js";
import { callGatewayFromCliRuntime } from "../cli/gateway-rpc.runtime.js";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import {
  connectOk,
  installGatewayTestHooks,
  rpcReq,
  startTestGatewayServer,
  trackConnectChallengeNonce,
} from "./test-helpers.js";
import { reserveGatewayTestListener } from "./test-helpers.listener.js";

installGatewayTestHooks({ scope: "suite" });

test("authenticated CLI Gateway RPC reads, sets, and clears personal session pins shared with Control UI", async () => {
  const token = "cli-personal-pins-token";
  const reservation = await reserveGatewayTestListener();
  const { port } = reservation;
  const server = await reservation.start(() =>
    startTestGatewayServer(
      { port, release: reservation.closeUnadopted },
      { auth: { mode: "token", token }, bind: "loopback", controlUiEnabled: false },
    ),
  );
  const sockets: WebSocket[] = [];
  const openClient = async (caps: string[]) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    sockets.push(ws);
    trackConnectChallengeNonce(ws);
    await acquireGatewayTestWebSocket(ws, 10_000, async () => {
      await connectOk(ws, { token, caps });
    });
    return ws;
  };
  try {
    const legacyKey = "agent:main:dashboard:legacy-pin-only";
    const personalKey = "agent:main:dashboard:personal-pin";
    const legacy = await openClient([]);
    const controlUi = await openClient(["personal-session-pins"]);

    for (const key of [legacyKey, personalKey]) {
      expect(
        await rpcReq(controlUi, "sessions.create", { key, visibility: "shared" }),
      ).toMatchObject({ ok: true });
    }
    expect(await rpcReq(legacy, "sessions.patch", { key: legacyKey, pinned: true })).toMatchObject({
      ok: true,
    });
    expect(
      await rpcReq(controlUi, "sessions.patch", { key: personalKey, pinned: true }),
    ).toMatchObject({ ok: true });

    const deviceIdentity = loadOrCreateDeviceIdentity();
    const cliOpts = { port: String(port), token, json: true };
    const cli = <T = Record<string, unknown>>(method: string, params: Record<string, unknown>) =>
      callGatewayFromCliRuntime<T>(method, cliOpts, params, { deviceIdentity });

    await expect(
      cli<{ sessions: Array<{ key: string; pinned?: boolean }> }>("sessions.list", {
        agentId: "main",
        pinned: true,
      }),
    ).resolves.toMatchObject({
      sessions: [{ key: personalKey, pinned: true }],
    });

    await expect(
      cli<{ session: { key: string; pinned?: boolean } }>("sessions.describe", {
        key: personalKey,
        agentId: "main",
      }),
    ).resolves.toMatchObject({
      session: { key: personalKey, pinned: true },
    });
    await expect(
      cli<{ session: { key: string; pinned?: boolean } }>("sessions.describe", {
        key: legacyKey,
        agentId: "main",
      }),
    ).resolves.toMatchObject({
      session: { key: legacyKey, pinned: false },
    });

    await expect(cli("sessions.patch", { key: personalKey, pinned: false })).resolves.toMatchObject(
      { key: personalKey },
    );

    expect(
      await rpcReq<{ sessions: Array<{ key: string }> }>(controlUi, "sessions.list", {
        agentId: "main",
        pinned: true,
      }),
    ).toMatchObject({ ok: true, payload: { sessions: [] } });

    await expect(cli("sessions.patch", { key: legacyKey, pinned: true })).resolves.toMatchObject({
      key: legacyKey,
    });

    expect(
      await rpcReq<{ sessions: Array<{ key: string; pinned?: boolean }> }>(
        controlUi,
        "sessions.list",
        {
          agentId: "main",
          pinned: true,
        },
      ),
    ).toMatchObject({ ok: true, payload: { sessions: [{ key: legacyKey, pinned: true }] } });

    await expect(
      cli("sessions.patch", { key: legacyKey, label: "Mixed", pinned: true }),
    ).rejects.toThrow(/pinned separately/);
  } finally {
    for (const ws of sockets) {
      ws.close();
    }
    await server.close();
  }
});
