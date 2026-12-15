import { expect, test } from "vitest";
import {
  seedApprovedOperatorReadPairing,
  withControlUiGatewayServer,
} from "./server.auth.control-ui.fixtures.test-support.js";
import {
  connectReq,
  configureTrustedProxyControlUiAuth,
  CONTROL_UI_CLIENT,
  ConnectErrorDetailCodes,
  createSignedDevice,
  openWs,
  readConnectChallengeNonce,
  rpcReq,
  TRUSTED_PROXY_CONTROL_UI_HEADERS,
} from "./server.auth.test-helpers.js";

export function registerControlUiTrustedProxySuite(): void {
  test("requires device identity when loopback trusted-proxy authentication is rejected", async () => {
    await configureTrustedProxyControlUiAuth();
    await withControlUiGatewayServer(async ({ port }) => {
      const ws = await openWs(port, TRUSTED_PROXY_CONTROL_UI_HEADERS);
      try {
        const res = await connectReq(ws, {
          skipDefaultAuth: true,
          role: "operator",
          scopes: ["operator.admin"],
          device: null,
          client: CONTROL_UI_CLIENT,
        });
        expect(res.ok).toBe(false);
        expect(res.error?.details).toMatchObject({
          code: ConnectErrorDetailCodes.CONTROL_UI_DEVICE_IDENTITY_REQUIRED,
          authReason: "trusted_proxy_loopback_source",
        });
      } finally {
        ws.close();
      }
    });
  });

  test("reports the trusted-proxy reason when a required proxy header is missing", async () => {
    await configureTrustedProxyControlUiAuth({ allowLoopback: true });
    await withControlUiGatewayServer(async ({ port }) => {
      const { "x-forwarded-proto": _omitted, ...headers } = TRUSTED_PROXY_CONTROL_UI_HEADERS;
      const ws = await openWs(port, headers);
      try {
        const res = await connectReq(ws, {
          skipDefaultAuth: true,
          role: "operator",
          scopes: ["operator.admin"],
          device: null,
          client: CONTROL_UI_CLIENT,
        });
        expect(res.ok).toBe(false);
        expect(res.error?.details).toMatchObject({
          code: ConnectErrorDetailCodes.CONTROL_UI_DEVICE_IDENTITY_REQUIRED,
          authReason: "trusted_proxy_missing_header",
        });
      } finally {
        ws.close();
      }
    });
  });

  test("rejects loopback trusted-proxy control ui node role before pairing", async () => {
    await configureTrustedProxyControlUiAuth();
    await withControlUiGatewayServer(async ({ port }) => {
      const ws = await openWs(port, TRUSTED_PROXY_CONTROL_UI_HEADERS);
      try {
        const { device } = await createSignedDevice({
          token: null,
          role: "node",
          scopes: [],
          clientId: CONTROL_UI_CLIENT.id,
          clientMode: CONTROL_UI_CLIENT.mode,
          nonce: await readConnectChallengeNonce(ws),
        });
        const res = await connectReq(ws, {
          skipDefaultAuth: true,
          role: "node",
          scopes: [],
          device,
          client: CONTROL_UI_CLIENT,
        });
        expect(res.ok).toBe(false);
        expect(res.error?.message).toContain("unauthorized");
      } finally {
        ws.close();
      }
    });
  });

  const withTrustedProxyControlUiServer = async (
    run: (port: number) => Promise<void>,
  ): Promise<void> => {
    await configureTrustedProxyControlUiAuth({ allowLoopback: true });
    await withControlUiGatewayServer(async ({ port }) => await run(port));
  };

  test("requires pairing for trusted-proxy control ui device identity", async () => {
    await withTrustedProxyControlUiServer(async (port) => {
      const ws = await openWs(port, TRUSTED_PROXY_CONTROL_UI_HEADERS);
      try {
        const challengeNonce = await readConnectChallengeNonce(ws);
        const { device } = await createSignedDevice({
          token: null,
          role: "operator",
          scopes: ["operator.admin", "operator.read"],
          clientId: CONTROL_UI_CLIENT.id,
          clientMode: CONTROL_UI_CLIENT.mode,
          nonce: challengeNonce,
        });
        const res = await connectReq(ws, {
          skipDefaultAuth: true,
          scopes: ["operator.admin", "operator.read"],
          device,
          client: { ...CONTROL_UI_CLIENT },
        });
        expect(res.ok).toBe(false);
        expect(res.error?.message ?? "").toContain("pairing required");
        expect((res.error?.details as { code?: string } | undefined)?.code).toBe(
          ConnectErrorDetailCodes.PAIRING_REQUIRED,
        );
      } finally {
        ws.close();
      }
    });
  });

  test("clears trusted-proxy control ui scopes without device identity", async () => {
    await withTrustedProxyControlUiServer(async (port) => {
      const ws = await openWs(port, TRUSTED_PROXY_CONTROL_UI_HEADERS);
      try {
        const res = await connectReq(ws, {
          skipDefaultAuth: true,
          scopes: ["operator.admin", "operator.read"],
          device: null,
          client: { ...CONTROL_UI_CLIENT },
        });
        expect(res.ok).toBe(true);
        expect(res.payload).toMatchObject({ auth: { method: "trusted-proxy" } });
        const payload = res.payload as
          | {
              auth?: { scopes?: string[]; deviceToken?: string };
            }
          | undefined;
        expect(payload?.auth?.scopes).toEqual([]);
        expect(payload?.auth?.deviceToken).toBeUndefined();

        const admin = await rpcReq(ws, "exec.approvals.get", {});
        expect(admin.ok).toBe(false);
        expect(admin.error?.message ?? "").toContain("missing scope");
      } finally {
        ws.close();
      }
    });
  });

  test("bounds trusted-proxy control ui scopes to proxy-declared scope header", async () => {
    await withTrustedProxyControlUiServer(async (port) => {
      const seeded = await seedApprovedOperatorReadPairing({
        identityPrefix: "openclaw-control-ui-trusted-proxy-bounded-",
        clientId: CONTROL_UI_CLIENT.id,
        clientMode: CONTROL_UI_CLIENT.mode,
        displayName: "Control UI",
        platform: "web",
        scopes: ["operator.admin", "operator.read"],
      });
      const ws = await openWs(port, {
        ...TRUSTED_PROXY_CONTROL_UI_HEADERS,
        "x-openclaw-scopes": "operator.read",
      });
      try {
        const challengeNonce = await readConnectChallengeNonce(ws);
        const { device } = await createSignedDevice({
          token: null,
          role: "operator",
          scopes: ["operator.admin", "operator.read"],
          clientId: CONTROL_UI_CLIENT.id,
          clientMode: CONTROL_UI_CLIENT.mode,
          identityPath: seeded.identityPath,
          nonce: challengeNonce,
        });
        const res = await connectReq(ws, {
          skipDefaultAuth: true,
          scopes: ["operator.admin", "operator.read"],
          device,
          client: { ...CONTROL_UI_CLIENT },
        });
        expect(res.ok).toBe(true);
        const payload = res.payload as
          | {
              auth?: { scopes?: string[]; deviceToken?: string };
            }
          | undefined;
        expect(payload?.auth?.scopes).toEqual(["operator.read"]);
        const token = payload?.auth?.deviceToken;
        if (!token) {
          throw new Error("expected personal browser credential");
        }
        const self = await rpcReq<{ profile: { id: string } }>(ws, "users.self", {});
        expect(self.ok).toBe(true);
        const boundedReplay = await openWs(port, TRUSTED_PROXY_CONTROL_UI_HEADERS);
        try {
          const accepted = await connectReq(boundedReplay, {
            skipDefaultAuth: true,
            scopes: ["operator.read"],
            deviceToken: token,
            deviceIdentityPath: seeded.identityPath,
            client: { ...CONTROL_UI_CLIENT },
          });
          expect(accepted.ok, JSON.stringify(accepted.error)).toBe(true);
          expect(accepted.payload).toMatchObject({
            auth: { scopes: ["operator.read"], deviceToken: token },
          });
          const replaySelf = await rpcReq<{ profile: { id: string } }>(
            boundedReplay,
            "users.self",
            {},
          );
          expect(replaySelf.ok).toBe(true);
          expect(replaySelf.payload?.profile.id).toBe(self.payload?.profile.id);
          expect((await rpcReq(boundedReplay, "exec.approvals.get", {})).ok).toBe(false);
        } finally {
          boundedReplay.close();
        }
        const replay = await openWs(port, {
          ...TRUSTED_PROXY_CONTROL_UI_HEADERS,
          "x-openclaw-scopes": "operator.admin",
        });
        try {
          const escalation = await connectReq(replay, {
            skipDefaultAuth: true,
            scopes: ["operator.admin"],
            deviceToken: token,
            deviceIdentityPath: seeded.identityPath,
            client: { ...CONTROL_UI_CLIENT },
          });
          expect(escalation.ok).toBe(false);
          expect(escalation.error?.details).toMatchObject({
            code: ConnectErrorDetailCodes.AUTH_SCOPE_MISMATCH,
          });
        } finally {
          replay.close();
        }

        const admin = await rpcReq(ws, "exec.approvals.get", {});
        expect(admin.ok).toBe(false);
        expect(admin.error?.message ?? "").toContain("missing scope");

        const health = await rpcReq(ws, "health");
        expect(health.ok).toBe(true);
      } finally {
        ws.close();
      }
    });
  });
}
