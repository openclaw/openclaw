// Shared auth rotation uses the real config writer and managed publication owner.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { buildDeviceAuthPayloadV3 } from "../../packages/gateway-client/src/device-auth.js";
import { PROTOCOL_VERSION, type HelloOk } from "../../packages/gateway-protocol/src/index.js";
import {
  acquireGatewayTestWebSocket,
  closeGatewayTestWebSocket,
  onceMessage,
} from "../../test/helpers/gateway-websocket.js";
import { withTestTimeout } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { getRuntimeConfig } from "../config/io.js";
import type { GatewayAuthConfig } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  loadOrCreateDeviceIdentity,
  publicKeyRawBase64UrlFromPem,
  signDevicePayload,
} from "../infra/device-identity.js";
import { approveDevicePairing } from "../infra/device-pairing-approval.js";
import { deviceAuthTokenForWire } from "../infra/device-pairing-token-utils.js";
import {
  ensureDeviceToken,
  rotateDeviceToken,
  verifyDeviceToken,
} from "../infra/device-pairing-tokens.js";
import { getPairedDevice, requestDevicePairing } from "../infra/device-pairing.js";
import { resetLogger } from "../logging/logger.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import { createDeferredCore } from "../shared/deferred.js";
import { ensureCanonicalUserProfileForEmail } from "../state/user-profile-writes.js";
import { setTestEnvValue } from "../test-utils/env.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { getFreePort } from "../test-utils/ports.js";
import { captureGatewayAuthPolicy, captureGatewayCredentialAuthPolicy } from "./auth-policy.js";
import { GatewayClient, type GatewayClientOptions } from "./client.js";
import { PUBLICATION_READ_SCOPE, PUBLICATION_STEER_SCOPE } from "./operator-scopes.js";
import { startGatewayServerCore } from "./server-start.js";
import { resolveSharedGatewaySessionGeneration } from "./server/ws-shared-generation.js";

const OLD_TOKEN = "shared-token-old";
const NEW_TOKEN = "shared-token-new";
const SECRET_REF_TOKEN_ID = "OPENCLAW_SHARED_AUTH_ROTATION_SECRET_REF";
type ConfigSnapshot = { hash: string; config: OpenClawConfig };
type ConfigAck = { hash: string; sentinel: { payload: { stats: { requiresRestart: boolean } } } };

describe("gateway shared auth rotation", () => {
  let state: Awaited<ReturnType<typeof createOpenClawTestState>>;
  let server: Awaited<ReturnType<typeof startGatewayServerCore>> | undefined;
  let port: number;
  const clients: GatewayClient[] = [];
  const sockets: WebSocket[] = [];

  beforeEach(async () => {
    state = await createOpenClawTestState({
      label: "shared-auth-rotation",
      env: {
        OPENCLAW_GATEWAY_TOKEN: undefined,
        OPENCLAW_GATEWAY_PASSWORD: undefined,
        [SECRET_REF_TOKEN_ID]: undefined,
        OPENCLAW_TEST_MINIMAL_GATEWAY: "0",
        OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
        OPENCLAW_SKIP_CANVAS_HOST: "1",
        OPENCLAW_SKIP_CHANNELS: "1",
        OPENCLAW_SKIP_CRON: "1",
        OPENCLAW_SKIP_GMAIL_WATCHER: "1",
        OPENCLAW_SKIP_PROVIDERS: "1",
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      },
    });
    port = await getFreePort();
  });

  afterEach(async () => {
    await runQaGatewayFixture(
      async () => {},
      ...clients.splice(0).map((client) => () => client.stopAndWait()),
      ...sockets.splice(0).map((socket) => () => closeGatewayTestWebSocket(socket)),
      async () => {
        await server?.close();
        server = undefined;
      },
      () => state.cleanup(),
      () => resetLogger(),
      () => clearPluginMetadataLifecycleCaches(),
    );
  });

  async function startGateway(
    token: GatewayAuthConfig["token"] = OLD_TOKEN,
    readerEnabled = false,
    overrides?: OpenClawConfig["gateway"],
  ) {
    await state.writeConfig({
      gateway: {
        mode: "local",
        sessionControl: {
          publicationReadEnabled: readerEnabled,
          publicationWriteEnabled: readerEnabled,
        },
        bind: "loopback",
        auth: { mode: "token", token },
        controlUi: { enabled: false, allowedOrigins: [`http://127.0.0.1:${port}`] },
        reload: { mode: "hybrid" },
        ...overrides,
      },
      logging: { level: "silent", consoleLevel: "silent" },
      agents: { defaults: { workspace: state.workspaceDir } },
    });
    server = await startGatewayServerCore(port, { controlUiEnabled: false });
    await server.startupSettled;
  }

  async function connect(
    options: Pick<
      GatewayClientOptions,
      "token" | "deviceToken" | "deviceIdentity" | "clientName" | "mode" | "origin" | "scopes"
    >,
  ) {
    const connected = createDeferredCore<HelloOk>();
    const closed = createDeferredCore<{ code: number; reason: string }>();
    const closeEvents: Array<{ code: number; reason: string }> = [];
    let hellos = 0;
    const client = new GatewayClient({
      url: `ws://127.0.0.1:${port}`,
      clientName: "gateway-client",
      clientVersion: "1.0.0",
      platform: "test",
      mode: "backend",
      deviceIdentity: null,
      scopes: ["operator.admin"],
      ...options,
      // Each connection presents only its declared credential, never a cached fallback.
      hostDeps: {
        loadDeviceAuthToken: () => null,
        storeDeviceAuthToken: () => {},
        clearDeviceAuthToken: () => {},
      },
      onHelloOk: (hello) => {
        hellos += 1;
        connected.resolve(hello);
      },
      onConnectError: (error) => connected.reject(error),
      onClose: (code, reason) => {
        closeEvents.push({ code, reason });
        connected.reject(new Error(`closed ${code}: ${reason}`));
        closed.resolve({ code, reason });
      },
    });
    clients.push(client);
    client.start();
    const hello = await withTestTimeout(connected.promise, 10_000, "gateway connect timeout");
    return { client, hello, closed: closed.promise, closeEvents, hellos: () => hellos };
  }

  async function openDeviceTokenClient(
    params: { issuerGeneration?: string; browserClient?: boolean; scopes?: string[] } = {},
  ) {
    const scopes = params.scopes ?? ["operator.admin"];
    const identity = loadOrCreateDeviceIdentity({
      path: state.path("device-identity", "client", "credentials.sqlite"),
    });
    const clientName = params.browserClient ? "openclaw-control-ui" : "test";
    const mode = params.browserClient ? "webchat" : "test";
    const pending = await requestDevicePairing({
      deviceId: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      clientId: clientName,
      clientMode: mode,
      role: "operator",
      scopes,
    });
    await approveDevicePairing(pending.request.requestId, { callerScopes: ["operator.admin"] });
    let issued;
    if (params.issuerGeneration) {
      issued = await ensureDeviceToken({
        deviceId: identity.deviceId,
        role: "operator",
        scopes,
        issuer: { kind: "shared-gateway-auth", generation: params.issuerGeneration },
      });
    } else {
      const rotated = await rotateDeviceToken({
        deviceId: identity.deviceId,
        role: "operator",
        scopes,
      });
      expect(rotated.ok).toBe(true);
      issued = rotated.ok ? rotated.entry : undefined;
    }
    expect(issued?.token).toBeTypeOf("string");
    if (!issued) {
      throw new Error("expected issued device token");
    }
    const connection = await connect({
      clientName,
      mode,
      deviceIdentity: identity,
      deviceToken: issued.token,
      scopes,
      ...(params.browserClient ? { origin: `http://127.0.0.1:${port}` } : {}),
    });
    return { ...connection, deviceId: identity.deviceId };
  }

  function requiredSharedGeneration() {
    const generation = resolveSharedGatewaySessionGeneration({
      mode: "token",
      token: OLD_TOKEN,
      allowTailscale: false,
    });
    expect(generation).toBeTypeOf("string");
    if (!generation) {
      throw new Error("expected shared gateway generation");
    }
    return generation;
  }

  async function rotateSharedToken(client: GatewayClient) {
    const before = await client.request<ConfigSnapshot>("config.get");
    const ack = await client.request<ConfigAck>("config.patch", {
      baseHash: before.hash,
      raw: JSON.stringify({ gateway: { auth: { token: NEW_TOKEN } } }),
      restartDelayMs: 1_000,
    });
    expect(ack).toMatchObject({
      hash: expect.any(String),
      sentinel: { payload: { stats: { requiresRestart: false } } },
    });
    return ack;
  }

  async function expectAuthChangedClose(connection: Awaited<ReturnType<typeof connect>>) {
    await expect(
      withTestTimeout(connection.closed, 10_000, "gateway auth rotation did not close socket"),
    ).resolves.toEqual({ code: 4001, reason: "gateway auth changed" });
    await connection.client.stopAndWait();
  }

  it("disconnects existing shared-token websocket sessions after config.patch rotates auth", async () => {
    await startGateway();
    const connection = await connect({ token: OLD_TOKEN });
    await rotateSharedToken(connection.client);
    await expectAuthChangedClose(connection);
  });

  it("keeps existing device-token websocket sessions connected after shared token rotation", async () => {
    await startGateway();
    const connection = await openDeviceTokenClient();
    const ack = await rotateSharedToken(connection.client);
    const followUp = await connection.client.request<ConfigSnapshot>("config.get");
    expect(followUp.hash).toBe(ack.hash);
    expect(connection.closeEvents).toEqual([]);
    expect(connection.hellos()).toBe(1);
  });

  it.each([
    { label: "browser", browserClient: true },
    { label: "non-browser", browserClient: false },
  ])(
    "preserves $label token issuers on reconnect and revokes sessions on rotation",
    async ({ browserClient }) => {
      await startGateway();
      const issuerGeneration = requiredSharedGeneration();
      const connection = await openDeviceTokenClient({ issuerGeneration, browserClient });
      const { deviceId, hello } = connection;
      const token = hello.auth?.deviceToken;
      expect(token).toBeTypeOf("string");
      if (typeof token !== "string") {
        throw new Error("expected hello device token");
      }
      expect((await getPairedDevice(deviceId))?.tokens?.operator?.issuer).toEqual({
        kind: "shared-gateway-auth",
        generation: issuerGeneration,
      });
      await expect(
        verifyDeviceToken({
          deviceId,
          token,
          role: "operator",
          scopes: ["operator.admin"],
          requiredSharedGatewaySessionGeneration: issuerGeneration,
        }),
      ).resolves.toEqual({
        ok: true,
        issuer: { kind: "shared-gateway-auth", generation: issuerGeneration },
      });
      await rotateSharedToken(connection.client);
      await expectAuthChangedClose(connection);
    },
  );

  it.each([PUBLICATION_READ_SCOPE, PUBLICATION_STEER_SCOPE])(
    "revokes established publication transport %s when its shared-auth issuer rotates",
    async (scope) => {
      await startGateway(OLD_TOKEN, true);
      const reader = await openDeviceTokenClient({
        issuerGeneration: requiredSharedGeneration(),
        scopes: [scope],
      });
      expect(reader.hello.auth?.scopes).toEqual([scope]);
      const admin = await connect({ token: OLD_TOKEN });
      await rotateSharedToken(admin.client);
      await expectAuthChangedClose(reader);
      await expect(
        reader.client.request("publication-proof.read", {}, { timeoutMs: 1_000 }),
      ).rejects.toThrow();
    },
  );

  it("caps personal proxy replays without replacing their approved grant", async () => {
    const user = "proxy-reader@example.test";
    const origin = "https://gateway.example.test";
    const auth: GatewayAuthConfig = {
      mode: "trusted-proxy",
      trustedProxy: { userHeader: "x-forwarded-user", allowLoopback: true },
    };
    await startGateway(OLD_TOKEN, false, {
      auth,
      trustedProxies: ["127.0.0.1"],
      controlUi: { enabled: false, allowedOrigins: [origin] },
    });
    const profile = await ensureCanonicalUserProfileForEmail(user);
    const identity = loadOrCreateDeviceIdentity({
      path: state.path("device-identity", "proxy-reader", "client", "credentials.sqlite"),
    });
    const scopes = ["operator.admin"];
    const pending = await requestDevicePairing({
      deviceId: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      clientId: "openclaw-control-ui",
      clientMode: "webchat",
      role: "operator",
      scopes,
    });
    await approveDevicePairing(pending.request.requestId, { callerScopes: scopes });
    const credential = await ensureDeviceToken({
      deviceId: identity.deviceId,
      role: "operator",
      scopes,
      person: {
        profileId: profile.id,
        deviceScopes: scopes,
        authPolicy: captureGatewayCredentialAuthPolicy(
          captureGatewayAuthPolicy(getRuntimeConfig(), {
            role: "operator",
            authMethod: "trusted-proxy",
            verifiedIdentity: user,
          }),
        ),
      },
    });
    if (!credential) {
      throw new Error("expected personal device credential");
    }
    const deviceToken = deviceAuthTokenForWire(credential);
    const client = {
      id: "openclaw-control-ui",
      mode: "webchat",
      platform: "web",
      version: "1.0.0",
    };
    const replay = async (declared?: string) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}`, {
        headers: {
          origin,
          "x-forwarded-user": user,
          "x-forwarded-for": "100.64.0.1",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "gateway.example.test",
          ...(declared === undefined ? {} : { "x-openclaw-scopes": declared }),
        },
      });
      sockets.push(socket);
      const challenge = onceMessage(socket, (message) => message.event === "connect.challenge");
      await acquireGatewayTestWebSocket(socket, 10_000);
      const nonce = (await challenge).payload?.nonce;
      if (typeof nonce !== "string") {
        throw new Error("missing connect nonce");
      }
      const signedAtMs = Date.now();
      const payload = buildDeviceAuthPayloadV3({
        deviceId: identity.deviceId,
        clientId: client.id,
        clientMode: client.mode,
        role: "operator",
        scopes,
        signedAtMs,
        token: deviceToken,
        nonce,
        platform: client.platform,
      });
      const response = onceMessage(
        socket,
        (message) => message.type === "res" && message.id === "connect-proof",
      );
      socket.send(
        JSON.stringify({
          type: "req",
          id: "connect-proof",
          method: "connect",
          params: {
            minProtocol: PROTOCOL_VERSION,
            maxProtocol: PROTOCOL_VERSION,
            client,
            role: "operator",
            scopes,
            auth: { deviceToken },
            device: {
              id: identity.deviceId,
              publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
              signature: signDevicePayload(identity.privateKeyPem, payload),
              signedAt: signedAtMs,
              nonce,
            },
          },
        }),
      );
      const connected = await response;
      expect(connected.ok, JSON.stringify(connected)).toBe(true);
      const result = onceMessage(
        socket,
        (message) => message.type === "res" && message.id === "admin-proof",
      );
      socket.send(
        JSON.stringify({
          type: "req",
          id: "admin-proof",
          method: "exec.approvals.get",
          params: {},
        }),
      );
      return { hello: connected.payload as HelloOk, admin: await result };
    };
    const narrow = await replay("operator.read");
    expect.soft(narrow.hello.auth?.scopes).toEqual(["operator.read"]);
    expect.soft(narrow.hello.auth?.deviceToken).toBe(deviceToken);
    expect.soft(narrow.admin.ok).toBe(false);
    const broad = await replay();
    expect(broad.hello.auth?.scopes).toContain("operator.admin");
    expect(broad.hello.auth?.deviceToken).toBe(deviceToken);
    expect(broad.admin.ok).toBe(true);
    expect((await getPairedDevice(identity.deviceId))?.tokens?.operator?.scopes).toEqual(
      credential.scopes,
    );
  });

  it("retires a personal replay when its original sign-in origin is removed", async () => {
    const originA = "https://first.example.test";
    const originB = "https://second.example.test";
    await startGateway(OLD_TOKEN, false, {
      auth: { mode: "token", token: OLD_TOKEN, allowTailscale: true },
      controlUi: { enabled: false, allowedOrigins: [originA, originB] },
    });
    const owner = await connect({ token: OLD_TOKEN });
    const before = await owner.client.request<ConfigSnapshot>("config.get");
    const user = "origin-reader@example.test";
    const profile = await ensureCanonicalUserProfileForEmail(user);
    const identity = loadOrCreateDeviceIdentity({
      path: state.path("device-identity", "origin-reader", "client", "credentials.sqlite"),
    });
    const scopes = ["operator.read"];
    const pending = await requestDevicePairing({
      deviceId: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      clientId: "openclaw-control-ui",
      clientMode: "webchat",
      role: "operator",
      scopes,
    });
    await approveDevicePairing(pending.request.requestId, { callerScopes: ["operator.admin"] });
    const credential = await ensureDeviceToken({
      deviceId: identity.deviceId,
      role: "operator",
      scopes,
      person: {
        profileId: profile.id,
        deviceScopes: scopes,
        authPolicy: captureGatewayCredentialAuthPolicy(
          captureGatewayAuthPolicy(before.config, {
            role: "operator",
            authMethod: "tailscale",
            verifiedIdentity: user,
            browserOrigin: {
              origin: originA,
              requestHost: "first.example.test",
              isLocalClient: false,
            },
          }),
        ),
      },
    });
    expect(credential).not.toBeNull();
    if (!credential) {
      throw new Error("expected personal device credential");
    }
    const replay = await connect({
      clientName: "openclaw-control-ui",
      mode: "webchat",
      deviceIdentity: identity,
      deviceToken: deviceAuthTokenForWire(credential),
      origin: originB,
      scopes,
    });
    expect(replay.hello.auth?.deviceToken).toBe(deviceAuthTokenForWire(credential));
    await owner.client.request<ConfigAck>("config.patch", {
      baseHash: before.hash,
      raw: JSON.stringify({ gateway: { controlUi: { allowedOrigins: [originB] } } }),
      replacePaths: ["gateway.controlUi.allowedOrigins"],
      restartDelayMs: 1_000,
    });
    await expect(
      withTestTimeout(
        replay.closed,
        10_000,
        "original sign-in origin removal did not retire replay",
      ),
    ).resolves.toEqual({ code: 4001, reason: "gateway policy changed" });
    await replay.client.stopAndWait();
  });

  it("disconnects shared-auth websocket sessions when config.apply rewrites a SecretRef token", async () => {
    setTestEnvValue(SECRET_REF_TOKEN_ID, OLD_TOKEN);
    await startGateway({ source: "env", provider: "default", id: SECRET_REF_TOKEN_ID });
    const connection = await connect({ token: OLD_TOKEN });
    const before = await connection.client.request<ConfigSnapshot>("config.get");
    setTestEnvValue(SECRET_REF_TOKEN_ID, NEW_TOKEN);
    const ack = await connection.client.request<ConfigAck>("config.apply", {
      baseHash: before.hash,
      raw: JSON.stringify(before.config),
    });
    expect(ack).toMatchObject({
      hash: expect.any(String),
      sentinel: { payload: { stats: { requiresRestart: false } } },
    });
    await expectAuthChangedClose(connection);
  });
});
