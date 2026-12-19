import { expect, test } from "vitest";
import { issueDeviceBootstrapToken } from "../infra/device-bootstrap.js";
import { loadDeviceBootstrapTokenRecords } from "../infra/device-pairing-store.js";
import { getPairedDevice, listDevicePairingReadOnly } from "../infra/device-pairing.js";
import { CONTROL_UI_OWNER_BOOTSTRAP_PROFILE } from "../shared/device-bootstrap-profile.js";
import { loadDeviceIdentity, openTrackedWs } from "./device-authz.test-helpers.js";
import {
  BROWSER_ORIGIN,
  browserProxyAuth,
  configureBrowserAuth,
  connectReq,
  CONTROL_UI_CLIENT,
  installGatewayTestHooks,
  TRUSTED_BROWSER_HEADERS,
  withGatewayServer,
} from "./server.auth.test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

test("stages operator setup until the same device signs in under its named role", async () => {
  const auth = browserProxyAuth();
  await configureBrowserAuth(
    {
      ...auth,
      trustedProxy: {
        ...auth.trustedProxy!,
        deviceAutoApprove: { enabled: true, scopes: ["operator.read"] },
      },
    },
    {
      roles: {
        default: "reader",
        definitions: {
          reader: { agents: ["main"], scopes: ["operator.read"], sessions: { others: "none" } },
        },
      },
    },
  );
  await withGatewayServer(async ({ port }) => {
    const device = loadDeviceIdentity("named-role-setup");
    const issued = await issueDeviceBootstrapToken({ profile: CONTROL_UI_OWNER_BOOTSTRAP_PROFILE });
    const base = {
      deviceIdentityPath: device.identityPath,
      prePairDevice: false,
      skipDefaultAuth: true,
      client: CONTROL_UI_CLIENT,
      browserOrigin: BROWSER_ORIGIN,
    };
    const { "x-forwarded-user": _user, ...unsignedInHeaders } = TRUSTED_BROWSER_HEADERS;
    for (const headers of [unsignedInHeaders, TRUSTED_BROWSER_HEADERS]) {
      const ws = await openTrackedWs(port, headers);
      const result = await connectReq(ws, {
        ...base,
        bootstrapToken: issued.token,
        scopes: [...CONTROL_UI_OWNER_BOOTSTRAP_PROFILE.scopes],
      });
      ws.close();
      expect(result).toMatchObject({
        ok: false,
        error: { details: { code: "AUTH_VERIFIED_USER_REQUIRED" } },
      });
      const staged = loadDeviceBootstrapTokenRecords()[issued.token];
      expect(staged?.deviceId).toBe(device.identity.deviceId);
      expect(staged?.publicKey).toBe(device.publicKey);
      expect(staged?.pendingProfile).toEqual(CONTROL_UI_OWNER_BOOTSTRAP_PROFILE);
      expect(staged?.redeemedProfile).toMatchObject({ roles: [], scopes: [] });
      expect(await getPairedDevice(device.identity.deviceId)).toBeNull();
      expect((await listDevicePairingReadOnly()).pending.map((row) => row.deviceId)).not.toContain(
        device.identity.deviceId,
      );
    }
    const signedIn = await openTrackedWs(port, TRUSTED_BROWSER_HEADERS);
    const result = await connectReq(signedIn, {
      ...base,
      scopes: ["operator.read", "operator.write"],
    });
    signedIn.close();
    expect(result).toMatchObject({ ok: true, payload: { auth: { scopes: ["operator.read"] } } });
    expect(result.payload?.auth).toMatchObject({
      method: "trusted-proxy",
      deviceToken: expect.stringMatching(/^person\./),
      roleAllowsAdmin: false,
    });
    const paired = await getPairedDevice(device.identity.deviceId);
    expect(paired?.approvedScopes).toEqual(["operator.read"]);
    expect(paired?.tokens?.operator?.person?.profileId).toBeTruthy();
    expect(paired?.tokens?.operator?.scopes).toEqual(["operator.read"]);
  });
});

test.each(["no role configuration", "role catalog without a default"])(
  "keeps the ordinary operator setup handoff with %s",
  async (configuration) => {
    await configureBrowserAuth(
      { mode: "token", token: "synthetic-test-owner" },
      configuration === "role catalog without a default"
        ? {
            roles: {
              definitions: {
                reader: {
                  agents: ["main"],
                  scopes: ["operator.read"],
                  sessions: { others: "none" },
                },
              },
            },
          }
        : {},
    );
    await withGatewayServer(async ({ port }) => {
      const device = loadDeviceIdentity("ordinary-setup");
      const issued = await issueDeviceBootstrapToken({
        profile: CONTROL_UI_OWNER_BOOTSTRAP_PROFILE,
      });
      const ws = await openTrackedWs(port, { origin: BROWSER_ORIGIN });
      const result = await connectReq(ws, {
        prePairDevice: false,
        skipDefaultAuth: true,
        client: CONTROL_UI_CLIENT,
        browserOrigin: BROWSER_ORIGIN,
        deviceIdentityPath: device.identityPath,
        bootstrapToken: issued.token,
        scopes: [...CONTROL_UI_OWNER_BOOTSTRAP_PROFILE.scopes],
      });
      ws.close();
      expect(result.ok).toBe(true);
      expect(result.payload?.auth).toHaveProperty("deviceToken", expect.any(String));
      expect((await getPairedDevice(device.identity.deviceId))?.approvedScopes?.toSorted()).toEqual(
        [...CONTROL_UI_OWNER_BOOTSTRAP_PROFILE.scopes].toSorted(),
      );
    });
  },
);
