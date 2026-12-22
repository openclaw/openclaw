import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import http, { type IncomingMessage } from "node:http";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import webPush from "web-push";
import { getRuntimeConfig, writeConfigFile } from "../config/config.js";
import { markGatewayIngressTransport } from "./ingress-attribution.js";
import { createTunnelChannelOwner } from "./openclaw-id/tunnel-channel-owner.js";
import { setOpenClawIdTunnelPrincipalLookup } from "./openclaw-id/tunnel-principal.js";
import { useAuthIdentityFixture } from "./server.auth.identity-fixture.test-support.js";
import { BROWSER_ORIGIN, CONTROL_UI_CLIENT, openWs } from "./server.auth.test-helpers.js";
import {
  connectReq,
  createGatewaySuiteHarness,
  installGatewayTestHooks,
  rpcReq,
  testState,
} from "./test-helpers.js";
import { listCurrentWebPushTargets, withCurrentWebPushAuthority } from "./web-push-authority.js";

installGatewayTestHooks({ scope: "suite" });

const makeIdentityPath = useAuthIdentityFixture();
const TEST_PEER_HEADER = "x-test-openclaw-id-peer";
const browserPeer = `iroh:${"ab".repeat(32)}` as const;
const lineage = { v: 2 as const, clawId: "studio", generation: "g1" };
let liveGrantId: string | undefined = "owner-1";
let browserChannel: ReturnType<typeof createTunnelChannelOwner> | undefined;
let started: Awaited<ReturnType<typeof createGatewaySuiteHarness>> | undefined;

function markTunnelRequests(this: http.Server, event: string | symbol, ...args: unknown[]) {
  if (event === "upgrade" || event === "request") {
    const req = args[0] as IncomingMessage;
    if (req.headers?.[TEST_PEER_HEADER] === browserPeer) {
      delete req.headers[TEST_PEER_HEADER];
      markGatewayIngressTransport(req, {
        kind: "openclaw-id-tunnel",
        peerKey: browserPeer,
        resolveChannel: () => browserChannel?.resolve(1, browserPeer),
        clientIp: "fd7a:115c:a1e0::1",
      });
    }
  }
  return EventEmitter.prototype.emit.call(this, event, ...args);
}

beforeAll(async () => {
  vi.spyOn(http.Server.prototype, "emit").mockImplementation(markTunnelRequests);
  testState.gatewayAuth = undefined;
  await writeConfigFile({
    gateway: {
      auth: { mode: "token", token: "v2-push-secret" },
      controlUi: { allowedOrigins: [BROWSER_ORIGIN] },
    },
  });
  started = await createGatewaySuiteHarness({ serverOptions: { controlUiEnabled: true } });
  setOpenClawIdTunnelPrincipalLookup(
    () => undefined,
    undefined,
    (peerKey, recorded) =>
      peerKey === browserPeer && recorded.kind === "owner" && liveGrantId
        ? { ...lineage, grantId: liveGrantId }
        : undefined,
  );
});

afterAll(async () => {
  setOpenClawIdTunnelPrincipalLookup(undefined);
  await started?.close();
  vi.restoreAllMocks();
});

async function admitV2OwnerChannel() {
  const channel = createTunnelChannelOwner(
    async () => ({
      challenge: new Uint8Array(4659),
      finish: async () => ({
        receipt: new Uint8Array(4627),
        isCurrent: () => liveGrantId === "owner-1",
        grant: {
          ...lineage,
          role: "owner",
          grantId: "owner-1",
          scopeDigest: "scope",
          bindingDigest: "binding",
          accountId: "acct_owner",
        },
      }),
    }),
    vi.fn(),
  );
  await channel.receive({
    type: "channel-hello",
    id: 1,
    clientKey: browserPeer,
    serverKey: `iroh:${"cd".repeat(32)}`,
    channelBinding: new Uint8Array(32),
    hello: new Uint8Array(32),
  });
  await channel.receive({ type: "channel-response", id: 1, response: new Uint8Array(4691) });
  browserChannel = channel;
}

async function currentTargets() {
  return (
    (await withCurrentWebPushAuthority({ getRuntimeConfig }, (authority) => ({
      start: () => listCurrentWebPushTargets({ ...authority, requiredScopes: [] }),
    }))) ?? []
  );
}

test("a v2 channel-admitted browser subscribes to Web Push bound to its current grant", async () => {
  await admitV2OwnerChannel();
  const ws = await openWs(started!.port, {
    origin: BROWSER_ORIGIN,
    [TEST_PEER_HEADER]: browserPeer,
  });
  const caller = await started!.openWs({ origin: BROWSER_ORIGIN });
  const endpoint = "https://push.example.test/v2-owner";
  try {
    const connected = await connectReq(ws, {
      client: CONTROL_UI_CLIENT,
      scopes: ["operator.read", "operator.write"],
      deviceIdentityPath: makeIdentityPath(`openclaw-v2-push-${randomUUID()}.sqlite`),
      skipDefaultAuth: true,
      browserOrigin: BROWSER_ORIGIN,
    });
    expect(connected.ok, JSON.stringify(connected.error)).toBe(true);

    const subscribed = await rpcReq(ws, "push.web.subscribe", {
      endpoint,
      keys: { p256dh: "v2-p256dh", auth: "v2-auth" },
    });
    expect(subscribed.ok, JSON.stringify(subscribed.error)).toBe(true);

    const [target, ...others] = await currentTargets();
    expect(others).toEqual([]);
    expect(target?.subscription).toMatchObject({
      endpoint,
      openclawIdPrincipal: {
        kind: "owner",
        peerKey: browserPeer,
        authority: { ...lineage, grantId: "owner-1" },
      },
    });
    expect(target?.principal).toMatchObject({ kind: "owner", peerKey: browserPeer });

    const local = await connectReq(caller, {
      client: CONTROL_UI_CLIENT,
      scopes: ["operator.read", "operator.write"],
      deviceIdentityPath: makeIdentityPath("local-push"),
      token: "v2-push-secret",
      browserOrigin: BROWSER_ORIGIN,
    });
    expect(local.ok, JSON.stringify(local.error)).toBe(true);
    const send = vi.spyOn(webPush, "sendNotification").mockResolvedValue({
      statusCode: 201,
      headers: {},
      body: "",
    });
    expect((await rpcReq(caller, "push.web.test", {})).ok).toBe(true);
    expect(send.mock.calls.map(([subscription]) => subscription.endpoint)).toEqual([endpoint]);

    liveGrantId = "owner-2";
    send.mockClear();
    const result = await rpcReq(caller, "push.web.test", {});
    expect(send).not.toHaveBeenCalled();
    expect(result.error?.code).toBe("INVALID_REQUEST");
    await expect(
      rpcReq(ws, "push.web.subscribe", {
        endpoint,
        keys: { p256dh: "v2-p256dh", auth: "v2-auth" },
      }),
    ).rejects.toThrow(/OpenClaw ID membership changed/);
    liveGrantId = undefined;
    expect(await currentTargets()).toEqual([]);
  } finally {
    caller.close();
    ws.close();
    browserChannel = undefined;
    liveGrantId = "owner-1";
  }
});
