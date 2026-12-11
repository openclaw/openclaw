import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { getRuntimeConfig } from "../config/io.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { approveDevicePairing } from "../infra/device-pairing-approval.js";
import { deviceAuthTokenForWire } from "../infra/device-pairing-token-utils.js";
import { ensureDeviceToken } from "../infra/device-pairing-tokens.js";
import { requestDevicePairing } from "../infra/device-pairing.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { removeUserBackground, uploadUserBackground } from "../state/user-background.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { captureGatewayAuthPolicy } from "./auth-policy.js";
import { createTestGatewayHttpServer } from "./http-server.test-support.js";
import { handleUserBackgroundHttpRequest } from "./user-background-http.js";

// Configuration and image computation are fixtures; HTTP identity, scope and origin checks are real.
vi.mock("../config/io.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/io.js")>()),
  getRuntimeConfig: vi.fn(() => ({})),
}));
vi.mock("../state/user-background-image.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/user-background-image.js")>()),
  normalizeUserBackgroundImage: vi.fn(async () => ({
    image: Buffer.from([255, 216, 255, 217]),
    width: 1,
    height: 1,
  })),
}));
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  closeOpenClawStateDatabaseForTest();
  vi.unstubAllEnvs();
});

const auth = {
  mode: "trusted-proxy" as const,
  allowTailscale: false,
  trustedProxy: {
    userHeader: "x-forwarded-user",
    requiredHeaders: ["x-forwarded-proto"],
    allowLoopback: true,
  },
};
function headers(
  user = "one@example.test",
  scopes = "operator.read",
  origin = "https://control.example.test",
) {
  return {
    "x-forwarded-for": "198.51.100.23",
    "x-forwarded-user": user,
    "x-forwarded-proto": "https",
    "x-openclaw-scopes": scopes,
    Origin: origin,
  };
}

it("authorizes ordinary profile readers, denies foreign/admin access, and supports configured remote UI origins", async () => {
  vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make("background-http-"));
  const config: OpenClawConfig = {
    gateway: {
      auth,
      trustedProxies: ["127.0.0.1"],
      controlUi: { allowedOrigins: ["https://control.example.test"] },
    },
  };
  vi.mocked(getRuntimeConfig).mockReturnValue(config);
  const first = ensureProfileForEmail("one@example.test").id;
  const second = ensureProfileForEmail("two@example.test").id;
  const issuePersonToken = async (profileId: string, email: string, scopes: string[]) => {
    const deviceId = `background-${profileId}`;
    const pending = await requestDevicePairing({
      deviceId,
      publicKey: `${deviceId}-key`,
      role: "operator",
      scopes,
      clientId: "openclaw-control-ui",
      clientMode: "webchat",
    });
    const approved = await approveDevicePairing(pending.request.requestId, {
      callerScopes: scopes,
    });
    expect(approved?.status).toBe("approved");
    const credential = await ensureDeviceToken({
      deviceId,
      role: "operator",
      scopes,
      person: {
        profileId,
        deviceScopes: scopes,
        authPolicy: captureGatewayAuthPolicy(config, {
          role: "operator",
          authMethod: "trusted-proxy",
          verifiedIdentity: email,
        }),
      },
    });
    if (!credential) {
      throw new Error("Missing approved person credential");
    }
    return deviceAuthTokenForWire(credential);
  };
  const readerToken = await issuePersonToken(first, "one@example.test", ["operator.read"]);
  const foreignToken = await issuePersonToken(second, "two@example.test", ["operator.admin"]);
  const readerHeaders = (scopes = "operator.read", origin?: string) => ({
    ...headers("one@example.test", scopes, origin),
    Authorization: `Bearer ${readerToken}`,
  });
  const uploaded = await uploadUserBackground(first, {
    expectedAssetId: null,
    expectedPreference: null,
    imageBase64: "fixture",
  });
  if (uploaded.status !== "ok" || !uploaded.asset) {
    throw new Error("Missing fixture");
  }
  const path = "/control/__openclaw__/users/background/" + uploaded.asset.assetId;
  const expected = {
    expectedAssetId: uploaded.asset.assetId,
    expectedPreference: uploaded.preference,
  };
  const server = createTestGatewayHttpServer((req, res) =>
    handleUserBackgroundHttpRequest(req, res, new URL(req.url!, "http://localhost").pathname, {
      auth,
      basePath: "/control",
      trustedProxies: ["127.0.0.1"],
    }),
  );
  const url = `http://127.0.0.1:${await server.listen()}${path}`;
  const expectStatus = async (status: number, init?: RequestInit, suffix = "") => {
    expect((await fetch(url + suffix, init)).status).toBe(status);
  };
  try {
    await expectStatus(403, { headers: headers() });
    const result = await fetch(url, { headers: readerHeaders() });
    expect(result.status).toBe(200);
    expect(Object.fromEntries(result.headers)).toMatchObject({
      "content-type": "image/jpeg",
      "cache-control": "private, no-store",
      "access-control-allow-origin": "https://control.example.test",
      "access-control-allow-credentials": "true",
    });
    expect(new Uint8Array(await result.arrayBuffer())).toEqual(
      new Uint8Array([255, 216, 255, 217]),
    );
    const head = await fetch(url, { method: "HEAD", headers: readerHeaders() });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    const preflight = await fetch(url, {
      method: "OPTIONS",
      headers: {
        Origin: "https://control.example.test",
        "Access-Control-Request-Headers": "authorization",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-headers")).toBe(
      "Authorization, X-OpenClaw-Gateway-Authorization",
    );
    await expectStatus(404, {
      headers: {
        ...headers("two@example.test", "operator.admin"),
        Authorization: `Bearer ${foreignToken}`,
      },
    });
    await expectStatus(401, {
      headers: {
        ...headers("two@example.test"),
        Authorization: `Bearer ${readerToken}`,
      },
    });
    await expectStatus(403, { headers: readerHeaders("") });
    await expectStatus(401, {
      headers: readerHeaders("operator.read", "https://untrusted.example.test"),
    });
    await expectStatus(401);
    await expectStatus(401, undefined, "?token=not-authority");
    await removeUserBackground(first, expected);
    await expectStatus(404, { headers: readerHeaders() });
  } finally {
    await server.close();
  }
});
