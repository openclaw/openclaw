// Auth modes suite covers password, token, none, Tailscale, and control-UI
// origin behavior across gateway WebSocket authentication modes.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { UsersSelfResult } from "../../packages/gateway-protocol/src/schema/users.js";
import { createSolidPngBuffer } from "../../test/helpers/image-fixtures.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { persistSessionTranscriptTurn } from "../config/sessions/session-accessor.js";
import type { GatewayAuthConfig } from "../config/types.gateway.js";
import { saveMediaBuffer } from "../media/store.js";
import { acquireTestPortBlock } from "../test-utils/port-claims.js";
import {
  connectReq,
  CONTROL_UI_CLIENT,
  ConnectErrorDetailCodes,
  openTailscaleWs,
  openWs,
  originForPort,
  rpcReq,
  restoreGatewayToken,
  startTestGatewayServer,
  testState,
  testTailscaleWhois,
} from "./server.auth.test-helpers.js";
import { loadGatewayTestConfig } from "./test-helpers.config-runtime.js";

async function requestModels(port: number, secret: string): Promise<Response> {
  return await fetch(`http://127.0.0.1:${port}/v1/models`, {
    headers: {
      authorization: `Bearer ${secret}`,
    },
  });
}

export function registerAuthModesSuite(): void {
  describe.each(["password", "token"] as const)("%s auth", (mode) => {
    let server: Awaited<ReturnType<typeof startTestGatewayServer>>;
    let port: number;
    let prevToken: string | undefined;

    function configureAuth() {
      if (mode === "token") {
        process.env.OPENCLAW_GATEWAY_TOKEN = "secret";
      }
      testState.gatewayAuth =
        mode === "token" ? { mode, token: "secret" } : { mode, password: "secret" }; // pragma: allowlist secret
    }

    beforeAll(async () => {
      prevToken = process.env.OPENCLAW_GATEWAY_TOKEN;
      configureAuth();
      const portClaim = await acquireTestPortBlock({ offsets: [0, 1, 2, 3, 4] });
      port = portClaim.port;
      server = await startTestGatewayServer(portClaim, { openAiChatCompletionsEnabled: true });
    });

    beforeEach(configureAuth);

    afterAll(async () => {
      await server.close();
      if (mode === "token") {
        restoreGatewayToken(prevToken);
      }
    });

    test(`accepts ${mode} auth when configured`, async () => {
      const ws = await openWs(port);
      const res = await connectReq(
        ws,
        mode === "token" ? { token: "secret" } : { password: "secret" }, // pragma: allowlist secret
      );
      expect(res.ok).toBe(true);
      if (mode === "token") {
        expect(res.payload).toMatchObject({ auth: { method: "token" } });
      }
      ws.close();
    });

    test(`rejects invalid ${mode}`, async () => {
      const ws = await openWs(port);
      const res = await connectReq(
        ws,
        mode === "token" ? { token: "wrong" } : { password: "wrong" }, // pragma: allowlist secret
      );
      expect(res.ok).toBe(false);
      expect(res.error?.message ?? "").toContain("unauthorized");
      ws.close();
    });

    test(`accepts the configured ${mode} in the alternate credential field`, async () => {
      const ws = await openWs(port);
      const res = await connectReq(ws, {
        skipDefaultAuth: true,
        ...(mode === "token" ? { password: "secret" } : { token: "secret" }), // pragma: allowlist secret
      });
      expect(res.ok).toBe(true);
      ws.close();
    });

    test(`authorizes the models HTTP endpoint with only the configured ${mode}`, async () => {
      const authorized = await requestModels(port, "secret");
      expect(authorized.status).toBe(200);
      await authorized.body?.cancel();

      const unauthorized = await requestModels(port, "wrong");
      expect(unauthorized.status).toBe(401);
      await unauthorized.body?.cancel();
    });

    if (mode === "token") {
      test("returns control ui hint when token is missing", async () => {
        const ws = await openWs(port, { origin: originForPort(port) });
        const res = await connectReq(ws, {
          skipDefaultAuth: true,
          client: {
            ...CONTROL_UI_CLIENT,
          },
        });
        expect(res.ok).toBe(false);
        expect(res.error?.message ?? "").toContain(
          "run openclaw dashboard on the Gateway host for a one-time sign-in link",
        );
        ws.close();
      });

      test("rejects control ui without device identity by default", async () => {
        const ws = await openWs(port, { origin: originForPort(port) });
        const res = await connectReq(ws, {
          token: "secret",
          device: null,
          client: {
            ...CONTROL_UI_CLIENT,
          },
        });
        expect(res.ok).toBe(false);
        expect(res.error?.message ?? "").toContain("secure context");
        expect((res.error?.details as { code?: string } | undefined)?.code).toBe(
          ConnectErrorDetailCodes.CONTROL_UI_DEVICE_IDENTITY_REQUIRED,
        );
        ws.close();
      });
    }
  });

  describe("explicit none auth", () => {
    let server: Awaited<ReturnType<typeof startTestGatewayServer>>;
    let port: number;
    let prevToken: string | undefined;

    beforeAll(async () => {
      prevToken = process.env.OPENCLAW_GATEWAY_TOKEN;
      delete process.env.OPENCLAW_GATEWAY_TOKEN;
      testState.gatewayAuth = { mode: "none" };
      const portClaim = await acquireTestPortBlock({ offsets: [0, 1, 2, 3, 4] });
      port = portClaim.port;
      server = await startTestGatewayServer(portClaim);
    });

    beforeEach(() => {
      delete process.env.OPENCLAW_GATEWAY_TOKEN;
      testState.gatewayAuth = { mode: "none" };
    });

    afterAll(async () => {
      await server.close();
      restoreGatewayToken(prevToken);
    });

    test("allows loopback connect without shared secret when mode is none", async () => {
      const ws = await openWs(port);
      const res = await connectReq(ws, { skipDefaultAuth: true });
      expect(res.ok).toBe(true);
      ws.close();
    });
  });

  describe("startup auth validation", () => {
    test.each([
      {
        mode: "token" as const,
        envKey: "OPENCLAW_GATEWAY_TOKEN" as const,
        expected: "gateway auth token is blank",
      },
      {
        mode: "password" as const,
        envKey: "OPENCLAW_GATEWAY_PASSWORD" as const,
        expected: "gateway auth password is blank",
      },
    ])("rejects $mode mode before startup when its credential is empty", async (testCase) => {
      const previous = process.env[testCase.envKey];
      delete process.env[testCase.envKey];
      // Use an explicit empty override so suite-level credentials cannot satisfy
      // the mode under test before runtime validation runs.
      const auth =
        testCase.mode === "token"
          ? { mode: "token" as const, token: "", allowTailscale: false }
          : { mode: "password" as const, password: "", allowTailscale: false };
      testState.gatewayAuth = auth;
      const portClaim = await acquireTestPortBlock({ offsets: [0, 1, 2, 3, 4] });

      try {
        await expect(startTestGatewayServer(portClaim, { auth })).rejects.toThrow(
          testCase.expected,
        );
      } finally {
        if (previous === undefined) {
          delete process.env[testCase.envKey];
        } else {
          process.env[testCase.envKey] = previous;
        }
      }
    });

    test("rejects non-loopback exposure without effective auth before listening", async () => {
      testState.gatewayAuth = { mode: "none" };
      const portClaim = await acquireTestPortBlock({ offsets: [0, 1, 2, 3, 4] });

      await expect(
        startTestGatewayServer(portClaim, {
          bind: "lan",
          host: "0.0.0.0",
          auth: { mode: "none" },
          controlUiEnabled: false,
        }),
      ).rejects.toThrow(
        "without auth (set gateway.auth.token/password, or set OPENCLAW_GATEWAY_TOKEN/OPENCLAW_GATEWAY_PASSWORD",
      );
    });
  });

  describe("tailscale auth", () => {
    let server: Awaited<ReturnType<typeof startTestGatewayServer>>;
    let tailscaleEndpoint: NonNullable<
      ReturnType<Awaited<ReturnType<typeof startTestGatewayServer>>["getTailscaleIngressEndpoint"]>
    >;
    const tailscaleOrigin = "https://gateway.tailnet.ts.net";
    const mediaIdentity = { login: "peter@example.com", name: "Peter" };
    const tailscaleAuth = {
      mode: "token",
      token: "secret",
      allowTailscale: true,
      identityScopes: { [mediaIdentity.login]: ["operator.read"] },
    } satisfies GatewayAuthConfig;

    beforeAll(async () => {
      testState.gatewayAuth = tailscaleAuth;
      testState.gatewayControlUi = { allowedOrigins: [tailscaleOrigin] };
      const { replaceConfigFile } = await import("../config/config.js");
      await replaceConfigFile({
        nextConfig: {
          gateway: {
            auth: testState.gatewayAuth,
            tailscale: { mode: "serve" },
            controlUi: testState.gatewayControlUi,
          },
        },
        afterWrite: { mode: "auto" },
      });
      const portClaim = await acquireTestPortBlock({ offsets: [0, 1, 2, 3, 4] });
      server = await startTestGatewayServer(portClaim, {
        controlUiEnabled: true,
      });
      const endpoint = server.getTailscaleIngressEndpoint();
      if (!endpoint) {
        throw new Error("expected managed Tailscale listener");
      }
      tailscaleEndpoint = endpoint;
    });

    afterAll(async () => {
      await server.close();
    });

    beforeEach(() => {
      testState.gatewayAuth = tailscaleAuth;
      testState.gatewayControlUi = { allowedOrigins: [tailscaleOrigin] };
      // The shared-server reset published defaults before this suite restored its policy.
      setRuntimeConfigSnapshot(loadGatewayTestConfig());
      testTailscaleWhois.value = { login: "peter", name: "Peter" };
    });

    afterEach(() => {
      testTailscaleWhois.value = null;
    });

    test("requires device identity when only tailscale auth is available", async () => {
      const ws = await openTailscaleWs(tailscaleEndpoint);
      const res = await connectReq(ws, { skipDefaultAuth: true, device: null });
      expect(res.ok).toBe(false);
      expect(res.error?.message ?? "").toContain("device identity required");
      ws.close();
    });

    test("authorizes assistant media through the live Tailscale identity", async () => {
      testTailscaleWhois.value = mediaIdentity;
      const ws = await openTailscaleWs(tailscaleEndpoint, {
        origin: tailscaleOrigin,
        "tailscale-user-login": mediaIdentity.login,
      });
      const res = await connectReq(ws, {
        skipDefaultAuth: true,
        scopes: ["operator.read"],
        client: {
          ...CONTROL_UI_CLIENT,
        },
      });
      expect(res.ok, JSON.stringify(res)).toBe(true);
      // SAFETY: a successful connect response carries the hello-ok payload shape.
      const payload = res.payload as { auth?: { deviceToken?: string } } | undefined;
      expect(payload?.auth?.deviceToken).toBe(undefined);
      const reader = await rpcReq<UsersSelfResult>(ws, "users.self");
      const profileId = reader.payload?.profile.id;
      if (!profileId) {
        throw new Error("Expected the authenticated media reader");
      }
      const session = {
        agentId: "main",
        sessionKey: "agent:main:dashboard:tailscale-media",
        sessionId: "tailscale-media",
        storePath: testState.sessionStorePath ?? undefined,
      };
      const image = await saveMediaBuffer(
        createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 }),
        "image/png",
      );
      const source = `media://inbound/${image.id}`;
      const saved = await persistSessionTranscriptTurn(session, {
        expectedSessionId: session.sessionId,
        initialSessionEntry: {
          sessionId: session.sessionId,
          updatedAt: Date.now(),
          createdActor: { type: "human", source: "profile", id: profileId },
          visibility: "draft",
        },
        messages: [
          {
            message: {
              role: "assistant",
              content: [{ type: "attachment", attachment: { url: source } }],
            },
          },
        ],
      });
      testTailscaleWhois.calls.length = 0;

      const mediaUrl = new URL(
        "/__openclaw__/assistant-media",
        `http://${tailscaleEndpoint.host}:${tailscaleEndpoint.port}`,
      );
      mediaUrl.searchParams.set("meta", "1");
      mediaUrl.searchParams.set("source", source);
      mediaUrl.searchParams.set("sessionKey", session.sessionKey);
      mediaUrl.searchParams.set("messageId", saved.messages[0]!.messageId);
      const headers = {
        origin: tailscaleOrigin,
        "sec-fetch-site": "same-origin",
        "x-forwarded-for": "100.64.0.1",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "gateway.tailnet.ts.net",
        "tailscale-user-login": mediaIdentity.login,
        "tailscale-user-name": "Peter",
      };

      const media = await fetch(mediaUrl, { headers });
      const mediaBody = await media.json();
      expect(media.status, JSON.stringify(mediaBody)).toBe(200);
      expect(mediaBody).toMatchObject({ available: true, mimeType: "image/png" });

      testTailscaleWhois.value = null;
      const revokedMedia = await fetch(mediaUrl, { headers });
      expect(revokedMedia.status).toBe(401);
      const revokedBytesUrl = new URL(mediaUrl);
      revokedBytesUrl.searchParams.delete("meta");
      const revokedBytes = await fetch(revokedBytesUrl, { headers });
      expect(revokedBytes.status).toBe(401);
      expect(testTailscaleWhois.calls).toEqual([
        {
          ip: "100.64.0.1",
          opts: { cacheTtlMs: 0, errorTtlMs: 0 },
        },
        {
          ip: "100.64.0.1",
          opts: { cacheTtlMs: 0, errorTtlMs: 0 },
        },
        {
          ip: "100.64.0.1",
          opts: { cacheTtlMs: 0, errorTtlMs: 0 },
        },
      ]);

      const status = await rpcReq(ws, "status");
      expect(status.ok).toBe(true);
      ws.close();
    });

    test("connects with shared token but clears scopes when tailscale auth skips device", async () => {
      const ws = await openTailscaleWs(tailscaleEndpoint);
      const res = await connectReq(ws, { token: "secret", device: null });
      expect(res.ok).toBe(true);
      const status = await rpcReq(ws, "status");
      expect(status.ok).toBe(false);
      expect(status.error?.message ?? "").toContain("missing scope");
      const health = await rpcReq(ws, "health");
      expect(health.ok).toBe(true);
      ws.close();
    });
  });
}
