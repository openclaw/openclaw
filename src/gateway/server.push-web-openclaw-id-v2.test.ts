import { randomUUID } from "node:crypto";
import http from "node:http";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import webPush from "web-push";
import { getRuntimeConfig, writeConfigFile } from "../config/config.js";
import { createV2Browser } from "./openclaw-id/v2-browser.test-support.js";
import { gatewayWithRole } from "./operator-role.test-support.js";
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
let browser: ReturnType<typeof createV2Browser>;
let started: Awaited<ReturnType<typeof createGatewaySuiteHarness>> | undefined;

beforeAll(async () => {
  browser = createV2Browser(http.Server.prototype);
  testState.gatewayAuth = undefined;
  await writeConfigFile({
    gateway: {
      auth: { mode: "token", token: "v2-push-secret" },
      controlUi: { allowedOrigins: [BROWSER_ORIGIN] },
    },
  });
  started = await createGatewaySuiteHarness({ serverOptions: { controlUiEnabled: true } });
  browser.publishGrants();
});

afterAll(async () => {
  browser.restore();
  await started?.close();
});

async function currentTargets() {
  return (
    (await withCurrentWebPushAuthority({ getRuntimeConfig }, (authority) => ({
      start: () => listCurrentWebPushTargets({ ...authority, requiredScopes: [] }),
    }))) ?? []
  );
}

test("a v2 channel-admitted browser subscribes to Web Push bound to its current grant", async () => {
  await browser.open();
  const ws = await openWs(started!.port, {
    origin: BROWSER_ORIGIN,
    ...browser.headers,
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
        peerKey: browser.peerKey,
        authority: { ...browser.lineage, grantId: "owner-1" },
      },
    });
    expect(target?.principal).toMatchObject({ kind: "owner", peerKey: browser.peerKey });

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

    browser.state.grantId = "owner-2";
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
    browser.state.grantId = undefined;
    expect(await currentTargets()).toEqual([]);
  } finally {
    caller.close();
    ws.close();
    await browser.close();
    browser.state.grantId = "owner-1";
  }
});

test("a locally paired owner browser receives test notifications when a default role is set", async () => {
  const gateway = {
    auth: { mode: "token" as const, token: "v2-push-secret" },
    controlUi: { allowedOrigins: [BROWSER_ORIGIN] },
  };
  const endpoint = "https://push.example.test/local-owner";
  let owner: Awaited<ReturnType<typeof openWs>> | undefined;
  try {
    await writeConfigFile({
      gateway: {
        ...gateway,
        ...gatewayWithRole("guest", {
          scopes: ["operator.read"],
          agents: "*",
          sessions: { others: "none" },
        }),
      },
    });
    owner = await started!.openWs({ origin: BROWSER_ORIGIN });
    const connected = await connectReq(owner, {
      client: CONTROL_UI_CLIENT,
      scopes: ["operator.read", "operator.write"],
      deviceIdentityPath: makeIdentityPath("local-owner-push"),
      token: "v2-push-secret",
      browserOrigin: BROWSER_ORIGIN,
    });
    expect(connected.ok, JSON.stringify(connected.error)).toBe(true);
    const subscribed = await rpcReq(owner, "push.web.subscribe", {
      endpoint,
      keys: { p256dh: "local-p256dh", auth: "local-auth" },
    });
    expect(subscribed.ok, JSON.stringify(subscribed.error)).toBe(true);
    const send = vi.spyOn(webPush, "sendNotification").mockResolvedValue({
      statusCode: 201,
      headers: {},
      body: "",
    });
    const result = await rpcReq(owner, "push.web.test", {});
    expect(getRuntimeConfig().gateway?.roles?.default).toBe("guest");
    expect(send.mock.calls.map(([subscription]) => subscription.endpoint)).toContain(endpoint);
    expect(result.ok, JSON.stringify(result.error)).toBe(true);
  } finally {
    owner?.close();
    await writeConfigFile({ gateway });
  }
});
