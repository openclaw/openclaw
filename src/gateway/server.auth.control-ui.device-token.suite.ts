import { Value } from "typebox/value";
import { expect, test } from "vitest";
import { readConnectErrorDetailCode } from "../../packages/gateway-protocol/src/connect-error-details.js";
import { HelloOkSchema } from "../../packages/gateway-protocol/src/schema/frames.js";
import {
  createOperatorIdentityFixture,
  startControlUiServerWithClient,
  startProxiedControlUiServer,
} from "./server.auth.control-ui.fixtures.test-support.js";
import {
  connectReq,
  CONTROL_UI_CLIENT,
  ConnectErrorDetailCodes,
  ensurePairedDeviceTokenForCurrentIdentity,
  openWs,
  restoreGatewayToken,
  startRateLimitedTokenServerWithPairedDeviceToken,
  testState,
} from "./server.auth.test-helpers.js";

export function registerControlUiDeviceTokenSuite(): void {
  test.each(["token", "password"] as const)(
    "refuses stale browser tokens after %s rotation without charging failed guesses",
    async (mode) => {
      const { issueDeviceBootstrapToken } = await import("../infra/device-bootstrap.js");
      const { CONTROL_UI_OWNER_BOOTSTRAP_PROFILE, CONTROL_UI_OWNER_BOOTSTRAP_OPERATOR_SCOPES } =
        await import("../shared/device-bootstrap-profile.js");
      const { identityPath } = await createOperatorIdentityFixture("rotated-browser-");
      testState.gatewayControlUi = { allowedOrigins: ["https://localhost"] };
      testState.gatewayAuth = { mode, [mode]: "secret" };
      const initial = await startProxiedControlUiServer();
      let server = initial.server;
      let port = initial.port;
      const connect = async (auth: {
        bootstrapToken?: string;
        deviceToken?: string;
        token?: string;
        password?: string;
      }) => {
        const ws = await openWs(port, {
          origin: "https://localhost",
          "x-forwarded-for": "203.0.113.50",
        });
        try {
          return await connectReq(ws, {
            skipDefaultAuth: true,
            ...auth,
            role: "operator",
            scopes: [...CONTROL_UI_OWNER_BOOTSTRAP_OPERATOR_SCOPES],
            client: CONTROL_UI_CLIENT,
            deviceIdentityPath: identityPath,
          });
        } finally {
          ws.close();
        }
      };
      try {
        const bootstrap = await issueDeviceBootstrapToken({
          profile: CONTROL_UI_OWNER_BOOTSTRAP_PROFILE,
        });
        const paired = await connect({ bootstrapToken: bootstrap.token });
        expect(paired.ok).toBe(true);
        if (!Value.Check(HelloOkSchema, paired.payload) || !paired.payload.auth.deviceToken) {
          throw new Error("expected paired browser device token");
        }
        const deviceToken = paired.payload.auth.deviceToken;
        expect((await connect({ deviceToken })).ok).toBe(true);
        await server.close();
        testState.gatewayAuth = { mode, [mode]: "rotated-secret" };
        ({ server, port } = await startProxiedControlUiServer());

        const stale = [];
        for (let attempt = 0; attempt < 11; attempt++) {
          stale.push(await connect({ deviceToken }));
        }
        expect.soft(stale).toEqual(
          Array.from({ length: 11 }, () =>
            expect.objectContaining({
              ok: false,
              error: expect.objectContaining({
                message: "The Gateway secret changed. Pair this browser again.",
                details: expect.objectContaining({ code: "AUTH_DEVICE_TOKEN_STALE" }),
              }),
            }),
          ),
        );
        for (let attempt = 0; attempt < 11; attempt++) {
          expect(await connect({ token: deviceToken })).toMatchObject({
            ok: false,
            error: { details: { code: "AUTH_DEVICE_TOKEN_STALE" } },
          });
        }
        if (mode === "password") {
          for (let attempt = 0; attempt < 10; attempt++) {
            expect(await connect({ token: deviceToken, password: "wrong-password" })).toMatchObject(
              {
                ok: false,
                error: { details: { code: "AUTH_DEVICE_TOKEN_STALE" } },
              },
            );
          }
          expect(await connect({ password: "rotated-secret" })).toMatchObject({
            ok: false,
            error: { details: { code: "AUTH_RATE_LIMITED" } },
          });
        }
        const garbage = [];
        for (let attempt = 0; attempt < 11; attempt++) {
          const response = await connect({ deviceToken: "garbage-device-token" });
          expect(response.ok).toBe(false);
          garbage.push(readConnectErrorDetailCode(response.error?.details));
        }
        expect(garbage).toEqual([
          ...Array.from({ length: 10 }, () => "AUTH_DEVICE_TOKEN_MISMATCH"),
          "AUTH_RATE_LIMITED",
        ]);
      } finally {
        await server.close();
        restoreGatewayToken(initial.prevToken);
      }
    },
  );

  test("device token auth matrix", async () => {
    const { server, ws, port, prevToken } = await startControlUiServerWithClient("secret");
    const { identity, deviceToken, deviceIdentityPath } =
      await ensurePairedDeviceTokenForCurrentIdentity(ws);
    const { getPairedDevice } = await import("../infra/device-pairing.js");
    ws.close();

    const scenarios: Array<{
      name: string;
      opts: Parameters<typeof connectReq>[1];
      assert: (res: Awaited<ReturnType<typeof connectReq>>) => void;
    }> = [
      {
        name: "accepts device token auth for paired device",
        opts: { token: deviceToken },
        assert: (res) => {
          expect(res.ok).toBe(true);
        },
      },
      {
        name: "accepts explicit auth.deviceToken when shared token is omitted",
        opts: {
          skipDefaultAuth: true,
          deviceToken,
        },
        assert: (res) => {
          expect(res.ok).toBe(true);
        },
      },
      {
        name: "uses explicit auth.deviceToken fallback when shared token is wrong",
        opts: {
          token: "wrong",
          deviceToken,
        },
        assert: (res) => {
          expect(res.ok).toBe(true);
        },
      },
      {
        name: "keeps shared token mismatch reason when fallback device-token check fails",
        opts: { token: "wrong" },
        assert: (res) => {
          expect(res.ok).toBe(false);
          expect(res.error?.message ?? "").toContain("gateway token mismatch");
          expect(res.error?.message ?? "").not.toContain("device token mismatch");
          const details = res.error?.details as
            | {
                code?: string;
                canRetryWithDeviceToken?: boolean;
                recommendedNextStep?: string;
              }
            | undefined;
          expect(details?.code).toBe(ConnectErrorDetailCodes.AUTH_TOKEN_MISMATCH);
          expect(details?.canRetryWithDeviceToken).toBe(true);
          expect(details?.recommendedNextStep).toBe("retry_with_device_token");
        },
      },
      {
        name: "reports device token mismatch when explicit auth.deviceToken is wrong",
        opts: {
          skipDefaultAuth: true,
          deviceToken: "not-a-valid-device-token",
        },
        assert: (res) => {
          expect(res.ok).toBe(false);
          expect(res.error?.message ?? "").toContain("device token mismatch");
          expect((res.error?.details as { code?: string } | undefined)?.code).toBe(
            ConnectErrorDetailCodes.AUTH_DEVICE_TOKEN_MISMATCH,
          );
        },
      },
    ];

    try {
      for (const scenario of scenarios) {
        const ws2 = await openWs(port);
        try {
          const res = await connectReq(ws2, {
            ...scenario.opts,
            deviceIdentityPath,
          });
          scenario.assert(res);
        } finally {
          ws2.close();
        }
      }
      const paired = await getPairedDevice(identity.deviceId);
      expect(paired?.lastSeenReason).toBe("device-token-auth");
      expect(typeof paired?.lastSeenAtMs).toBe("number");
    } finally {
      await server.close();
      restoreGatewayToken(prevToken);
    }
  });

  test("keeps shared-secret lockout separate from device-token auth", async () => {
    const { server, port, prevToken, deviceToken, deviceIdentityPath } =
      await startRateLimitedTokenServerWithPairedDeviceToken();
    try {
      const wsBadShared = await openWs(port);
      const badShared = await connectReq(wsBadShared, { token: "wrong", device: null });
      expect(badShared.ok).toBe(false);
      wsBadShared.close();

      const wsSharedLocked = await openWs(port);
      const sharedLocked = await connectReq(wsSharedLocked, { token: "secret", device: null });
      expect(sharedLocked.ok).toBe(false);
      expect(sharedLocked.error?.message ?? "").toContain("retry later");
      wsSharedLocked.close();

      const wsDevice = await openWs(port);
      const deviceOk = await connectReq(wsDevice, { token: deviceToken, deviceIdentityPath });
      expect(deviceOk.ok).toBe(true);
      wsDevice.close();

      const wsSharedStillLocked = await openWs(port);
      const sharedStillLocked = await connectReq(wsSharedStillLocked, {
        token: "secret",
        device: null,
      });
      expect(sharedStillLocked.ok).toBe(false);
      expect(sharedStillLocked.error?.message ?? "").toContain("retry later");
      wsSharedStillLocked.close();
    } finally {
      await server.close();
      restoreGatewayToken(prevToken);
    }
  });

  test("keeps device-token lockout separate from shared-secret auth", async () => {
    const { server, port, prevToken, deviceToken, deviceIdentityPath } =
      await startRateLimitedTokenServerWithPairedDeviceToken();
    try {
      const wsBadDevice = await openWs(port);
      const badDevice = await connectReq(wsBadDevice, {
        skipDefaultAuth: true,
        deviceToken: "wrong",
        deviceIdentityPath,
      });
      expect(badDevice.ok).toBe(false);
      wsBadDevice.close();

      const wsDeviceLocked = await openWs(port);
      const deviceLocked = await connectReq(wsDeviceLocked, {
        skipDefaultAuth: true,
        deviceToken: "wrong",
        deviceIdentityPath,
      });
      expect(deviceLocked.ok).toBe(false);
      expect(deviceLocked.error?.message ?? "").toContain("retry later");
      wsDeviceLocked.close();

      const wsShared = await openWs(port);
      const sharedOk = await connectReq(wsShared, { token: "secret", device: null });
      expect(sharedOk.ok).toBe(true);
      wsShared.close();

      const wsDeviceReal = await openWs(port);
      const deviceStillLocked = await connectReq(wsDeviceReal, {
        token: deviceToken,
        deviceIdentityPath,
      });
      expect(deviceStillLocked.ok).toBe(false);
      expect(deviceStillLocked.error?.message ?? "").toContain("retry later");
      wsDeviceReal.close();
    } finally {
      await server.close();
      restoreGatewayToken(prevToken);
    }
  });

  test("rejects revoked device token", async () => {
    const { revokeDeviceToken } = await import("../infra/device-pairing-tokens.js");
    const { server, ws, port, prevToken } = await startControlUiServerWithClient("secret");
    const { identity, deviceToken, deviceIdentityPath } =
      await ensurePairedDeviceTokenForCurrentIdentity(ws);

    await revokeDeviceToken({ deviceId: identity.deviceId, role: "operator" });

    ws.close();

    const ws2 = await openWs(port);
    const res2 = await connectReq(ws2, { token: deviceToken, deviceIdentityPath });
    expect(res2.ok).toBe(false);

    ws2.close();
    await server.close();
    if (prevToken === undefined) {
      delete process.env.OPENCLAW_GATEWAY_TOKEN;
    } else {
      process.env.OPENCLAW_GATEWAY_TOKEN = prevToken;
    }
  });
}
