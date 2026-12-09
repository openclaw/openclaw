import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { expect, it, vi } from "vitest";
import { deriveDeviceIdFromPublicKey, signDevicePayload } from "../infra/device-identity.js";
import { AsyncWorkScope, getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { buildChatSendHttpProof, CHAT_REPLY_HTTP_PATH } from "../shared/chat-send-http-proof.js";
import { createChatSendHttpHandler } from "./chat-send-http.js";
import type { GatewayRequestContext, GatewayRequestOptions } from "./server-methods/types.js";
import { resolveSharedGatewaySessionGeneration } from "./server/ws-shared-generation.js";

const mocks = vi.hoisted(() => ({
  authenticate: vi.fn(),
  proxy: vi.fn(),
  paired: vi.fn(),
  pairingCurrent: vi.fn(() => true),
  admit: vi.fn(),
  dispatch: vi.fn(async (options: GatewayRequestOptions) => {
    expect(getAsyncWorkSignal()).toBeUndefined();
    expect(options.hasCurrentClientAuthority?.()).toBe(true);
    options.respond(true, { runId: "test-key", status: "started" });
  }),
}));
vi.mock("./http-auth-utils.js", () => ({
  authorizeSignedChatDevice: mocks.authenticate,
  resolveHttpBrowserOriginPolicy: vi.fn(),
}));
vi.mock("./auth.js", () => ({ authorizeWsControlUiGatewayConnect: mocks.proxy }));
vi.mock("./server/ws-connection/connect-operator-admission.js", () => ({
  resolveGatewayOperatorAdmission: mocks.admit,
}));
vi.mock("../infra/device-pairing-publication.js", () => ({
  isPublishedPairedDeviceTokenExact: mocks.pairingCurrent,
}));
vi.mock("./server-methods.js", () => ({ handleGatewayRequest: mocks.dispatch }));
vi.mock("./server/ws-connection/connect-operator-access.js", () => ({
  prepareGatewayConnectOperatorAccess: vi.fn(),
}));
vi.mock("./server/ws-connection/connect-user-profile.js", () => ({
  resolveAuthenticatedProfile: async () => ({
    profile: { profileId: "owner" },
    authority: { isCurrent: () => true },
  }),
}));
vi.mock("../state/user-profile-writes.js", () => ({
  ensureCanonicalGatewayOwnerProfile: async () => ({ id: "owner", updatedAt: 0 }),
}));
vi.mock("../infra/device-pairing-identity.js", () => ({
  isPairedDeviceTokenIdentityCurrent: () => true,
  resolveAuthenticatedDeviceTokenIdentity: (paired: { deviceId: string }) => ({
    deviceId: paired.deviceId,
    key: "token-identity",
  }),
}));
vi.mock("../infra/device-pairing-store-readonly.js", () => ({
  loadPairedDevicePairingStoreRecordReadOnly: mocks.paired,
}));

it.each(["device-token", "trusted-proxy"] as const)(
  "admits %s signed bytes once and rejects altered proofs and missing write scope",
  async (mode) => {
    vi.clearAllMocks();
    const proxy = mode === "trusted-proxy";
    const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const deviceId = deriveDeviceIdFromPublicKey(publicKey)!;
    const device = {
      identity: { deviceId, key: "token-identity" },
      publicKey,
      clientId: "openclaw-control-ui",
      scopes: ["operator.read", "operator.write"],
    };
    mocks.authenticate.mockResolvedValue(device);
    const handle = createChatSendHttpHandler();
    const auth = proxy
      ? {
          mode: "trusted-proxy" as const,
          allowTailscale: false,
          trustedProxy: { userHeader: "x-user" },
        }
      : { mode: "token" as const, allowTailscale: false };
    const generation = resolveSharedGatewaySessionGeneration(auth);
    const context = {
      dedupe: new Map(),
      logGateway: { info: vi.fn() },
      sharedGatewaySessionGenerationState: { requiredGeneration: generation },
    } as unknown as GatewayRequestContext;
    const cfg = { gateway: { auth } };
    const paired = {
      ...device,
      deviceId,
      approvedVia: "trusted-proxy",
      tokens: { operator: { scopes: device.scopes, token: "fixture" } },
    };
    mocks.paired.mockResolvedValue(paired);
    mocks.proxy.mockResolvedValue({
      ok: true,
      method: "trusted-proxy",
      user: "operator@example.test",
    });
    mocks.admit.mockResolvedValue({
      scopes: device.scopes,
      preparedProfile: {
        profile: { profileId: "owner" },
        authority: { isCurrent: () => true },
      },
    });
    const server = createHttpServer((req, res) => {
      const scope = new AsyncWorkScope();
      void scope
        .run(() =>
          handle(
            req,
            res,
            {
              auth,
              cfg,
              getRuntimeConfig: () => cfg,
            },
            context,
            req.url === CHAT_REPLY_HTTP_PATH,
          ),
        )
        .catch((error: unknown) => {
          res.statusCode = 500;
          res.end(String(error));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const audience = proxy ? origin.replace("http:", "https:") : origin;
    Object.assign(cfg.gateway, { controlUi: { allowedOrigins: [audience] } });
    const path = "/api/chat/send";
    const params = {
      expectedProfileId: "owner",
      expectedSessionId: "session-1",
      sessionKey: "agent:main:main",
      idempotencyKey: "test-key",
      message: "hello 🛰️",
    };
    const body = JSON.stringify(params);
    const makeHeaders = (
      overrides: { timestamp?: number; sessionKey?: string; idempotencyKey?: string } = {},
      signedPath = path,
      signedBody = body,
    ) => {
      const timestamp = overrides.timestamp ?? Date.now();
      const nonce = randomBytes(16).toString("base64url");
      return {
        origin: audience,
        ...(proxy ? { "x-openclaw-device-id": deviceId } : {}),
        "x-openclaw-device-timestamp": String(timestamp),
        "x-openclaw-device-nonce": nonce,
        "x-openclaw-device-signature": signDevicePayload(
          privateKey,
          buildChatSendHttpProof({
            path: signedPath,
            audience,
            deviceId,
            timestamp,
            nonce,
            sessionKey: overrides.sessionKey ?? params.sessionKey,
            idempotencyKey: overrides.idempotencyKey ?? params.idempotencyKey,
            bodySha256: sha256Hex(signedBody),
          }),
        ),
      };
    };
    const post = (headers = makeHeaders(), bytes = body) =>
      fetch(origin + path, {
        method: "POST",
        headers,
        body: bytes,
      });
    try {
      const good = makeHeaders();
      const ack = await post(good);
      expect(ack.status, await ack.clone().text()).toBe(200);
      expect(await ack.json()).toEqual({
        ok: true,
        payload: { runId: "test-key", status: "started" },
      });
      expect((await post(good)).status).toBe(401);
      const read = {
        sessionId: "session-1",
        expectedProfileId: "owner",
        sessionKey: params.sessionKey,
        idempotencyKey: params.idempotencyKey,
      };
      const readHeaders = (input: typeof read) =>
        makeHeaders(input, CHAT_REPLY_HTTP_PATH, JSON.stringify(input));
      const fetchReply = (input = read, headers = readHeaders(input)) =>
        fetch(origin + CHAT_REPLY_HTTP_PATH, {
          method: "POST",
          headers,
          body: JSON.stringify(input),
        });
      expect((await fetchReply(read, makeHeaders(read, path, JSON.stringify(read)))).status).toBe(
        401,
      );
      expect((await fetchReply({ ...read, sessionId: "wrong-session" })).status).toBe(401);
      expect((await fetchReply({ ...read, idempotencyKey: "wrong-run" })).status).toBe(401);
      expect((await fetchReply({ ...read, expectedProfileId: "wrong-profile" })).status).toBe(401);
      const assistant = {
        role: "assistant",
        content: "final reply",
        __openclaw: { id: "message-id", runId: "test-key" },
      };
      mocks.dispatch.mockImplementationOnce(async ({ req, respond }) => {
        expect(req.method).toBe("chat.history");
        respond(true, { sessionId: "session-1", messages: [assistant, { role: "user" }] });
      });
      context.dedupe.set("chat:test-key", { ts: Date.now(), ok: true, payload: { status: "ok" } });
      const proof = readHeaders(read);
      expect(await (await fetchReply(read, proof)).json()).toEqual({
        ok: true,
        payload: { status: "final", messages: [assistant] },
      });
      expect((await fetchReply(read, proof)).status).toBe(401);
      expect((await post(makeHeaders({ timestamp: Date.now() - 121_000 }))).status).toBe(401);
      expect((await post(makeHeaders({ sessionKey: "agent:other:main" }))).status).toBe(401);
      expect((await post(makeHeaders(), body.replace("hello", "altered"))).status).toBe(401);
      expect(
        (await post({ ...makeHeaders(), "x-openclaw-device-signature": "A".repeat(86) })).status,
      ).toBe(401);
      if (proxy) {
        mocks.proxy.mockResolvedValueOnce({ ok: false, reason: "untrusted_proxy" });
        expect((await post()).status).toBe(401);
        mocks.paired.mockResolvedValueOnce(null);
        expect((await post()).status).toBe(401);
        expect(
          (await post({ ...makeHeaders(), origin: "https://other.example.test" })).status,
        ).toBe(401);
        mocks.pairingCurrent.mockReturnValueOnce(false);
        expect((await post()).status).toBe(401);
        mocks.admit.mockResolvedValueOnce({
          scopes: ["operator.read"],
          preparedProfile: {
            profile: { profileId: "owner" },
            authority: { isCurrent: () => true },
          },
        });
      } else {
        mocks.authenticate.mockResolvedValue({ ...device, scopes: ["operator.read"] });
      }
      expect((await post()).status).toBe(403);
      expect(mocks.dispatch).toHaveBeenCalledTimes(2);
      expect(mocks.dispatch.mock.calls[0]?.[0].req).toMatchObject({
        expectedProfileId: "owner",
        params: { idempotencyKey: "test-key" },
      });
      expect(context.logGateway.info).toHaveBeenCalledWith(
        expect.stringMatching(/key="test-key" receivedAtMs=\d+/u),
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);
