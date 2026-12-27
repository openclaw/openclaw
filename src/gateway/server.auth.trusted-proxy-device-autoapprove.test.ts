import { randomUUID } from "node:crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  afterAll,
  afterEach,
  assert,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from "vitest";
import { WebSocket } from "ws";
import { buildDeviceAuthPayloadV3 } from "../../packages/gateway-client/src/device-auth.js";
import {
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../../packages/gateway-protocol/src/client-info.js";
import { PROTOCOL_VERSION, type ConnectParams } from "../../packages/gateway-protocol/src/index.js";
import { confirmGatewayReachable } from "../cli/daemon-cli/restart-health-probe.js";
import { loadConfig, writeConfigFile } from "../config/config.js";
import type { GatewayAuthConfig } from "../config/types.gateway.js";
import { loadCronJobsStore, resolveCronJobsStorePathAsync } from "../cron/store.js";
import { loadDeviceAuthTokenReadOnly, storeDeviceAuthToken } from "../infra/device-auth-store.js";
import { issueDeviceBootstrapToken } from "../infra/device-bootstrap.js";
import {
  loadDeviceIdentityIfPresent,
  loadOrCreateDeviceIdentity,
  publicKeyRawBase64UrlFromPem,
  signDevicePayload,
} from "../infra/device-identity.js";
import { approveDevicePairing } from "../infra/device-pairing-approval.js";
import { deviceAuthTokenForWire } from "../infra/device-pairing-token-utils.js";
import {
  ensureDeviceToken,
  revokeDeviceToken,
  rotateDeviceToken,
} from "../infra/device-pairing-tokens.js";
import {
  getPairedDevice,
  listDevicePairing,
  rejectDevicePairing,
  removePairedDevice,
  requestDevicePairing,
} from "../infra/device-pairing.js";
import { resetLogger, setLoggerOverride } from "../logging.js";
import { loggingState } from "../logging/state.js";
import {
  CONTROL_UI_OWNER_BOOTSTRAP_OPERATOR_SCOPES,
  CONTROL_UI_OWNER_BOOTSTRAP_PROFILE,
} from "../shared/device-bootstrap-profile.js";
import { resolveGatewayClientPlatformIdentity } from "../shared/gateway-client-platform.js";
import * as profileAuthority from "../state/user-channel-identity-operations.js";
import { ensureCanonicalUserProfileForEmail } from "../state/user-profile-writes.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { captureGatewayAuthPolicy } from "./auth-policy.js";
import {
  CONTROL_UI_ROLE_REFRESH_CAP,
  CONTROL_UI_OPERATOR_SCOPES,
} from "./control-ui-bootstrap-contract.js";
import { verifyHttpOperatorDeviceToken } from "./http-operator-device-token.js";
import { useAuthIdentityFixture } from "./server.auth.identity-fixture.test-support.js";
import {
  BROWSER_ORIGIN,
  TRUSTED_BROWSER_HEADERS,
  CONTROL_UI_CLIENT,
  NODE_CLIENT,
  openWs,
  waitForWsClose,
} from "./server.auth.test-helpers.js";
import { resolveSharedGatewaySessionGeneration } from "./server/ws-shared-generation.js";
import {
  connectReq,
  createGatewaySuiteHarness,
  installGatewayTestHooks,
  onceMessage,
  readConnectChallengeNonce,
  rpcReq,
  testState,
  withGatewayServer,
} from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

const makeIdentityPath = useAuthIdentityFixture();

let sharedProxyGateway: Awaited<ReturnType<typeof createGatewaySuiteHarness>> | undefined;
const clientSockets = new Set<WebSocket>();

beforeEach(async () => {
  if (!sharedProxyGateway) {
    return;
  }
  const pairing = await listDevicePairing();
  for (const pending of pairing.pending) {
    await rejectDevicePairing(pending.requestId);
  }
  for (const paired of pairing.paired) {
    await removePairedDevice(paired.deviceId);
  }
});
afterEach(async () => {
  await Promise.all(
    [...clientSockets].map(async (socket) => {
      if (socket.readyState === WebSocket.CLOSED) {
        return;
      }
      await new Promise<void>((resolve) => {
        socket.once("close", () => resolve());
        socket.close();
      });
    }),
  );
  clientSockets.clear();
});
afterAll(closeSharedProxyGateway);

async function closeSharedProxyGateway(): Promise<void> {
  if (sharedProxyGateway) {
    await sharedProxyGateway.close();
    sharedProxyGateway = undefined;
  }
}

async function sharedProxyPort(port?: number) {
  sharedProxyGateway ??= await createGatewaySuiteHarness({ port });
  return sharedProxyGateway.port;
}

async function connectSharedUi(
  identityPath: string,
  params: Omit<Parameters<typeof connectOperatorUi>[0], "port" | "identityPath"> = {},
) {
  return connectOperatorUi({ port: await sharedProxyPort(), identityPath, ...params });
}

const READ = ["operator.read"];
const READ_WRITE = [...READ, "operator.write"];
const WITH_APPROVALS = [...READ_WRITE, "operator.approvals"];
const NATIVE_UI_CLIENT = {
  id: GATEWAY_CLIENT_IDS.MACOS_APP,
  mode: GATEWAY_CLIENT_MODES.UI,
  platform: "macOS 26.0",
  version: "1.0.0",
} satisfies ConnectParams["client"];
const TRUSTED_PROXY_HEADERS = {
  ...TRUSTED_BROWSER_HEADERS,
  "x-forwarded-user": "operator@example.com",
};

function trustedProxyHeaders(declaredScopes?: string): Record<string, string> {
  return {
    ...TRUSTED_PROXY_HEADERS,
    ...(declaredScopes === undefined ? {} : { "x-openclaw-scopes": declaredScopes }),
  };
}

function deviceIdentityPath(label: string): string {
  return makeIdentityPath(`openclaw-${label}-${randomUUID()}.sqlite`);
}

async function writeGatewayAuthConfig(params: {
  mode: "token" | "trusted-proxy";
  deviceAutoApprove?: { enabled?: boolean; scopes?: string[] };
  narrowToDeviceGrant?: boolean;
  identityScopes?: GatewayAuthConfig["identityScopes"];
  allowUsers?: string[];
  trustedProxies?: string[];
}): Promise<void> {
  testState.gatewayAuth = undefined;
  await writeConfigFile({
    gateway: {
      auth: {
        mode: params.mode,
        ...(params.identityScopes ? { identityScopes: params.identityScopes } : {}),
        ...(params.mode === "token" ? { token: "secret" } : {}),
        trustedProxy: {
          userHeader: "x-forwarded-user",
          ...(params.mode === "trusted-proxy"
            ? {
                requiredHeaders: ["x-forwarded-proto"],
                allowUsers: params.allowUsers ?? ["operator@example.com"],
                allowLoopback: true,
              }
            : {}),
          ...(params.deviceAutoApprove ? { deviceAutoApprove: params.deviceAutoApprove } : {}),
          ...(params.narrowToDeviceGrant ? { narrowToDeviceGrant: true } : {}),
        },
      },
      trustedProxies: params.trustedProxies ?? ["127.0.0.1"],
      controlUi: { allowedOrigins: [BROWSER_ORIGIN] },
    },
  });
}

async function pendingFor(deviceId: string) {
  return (await listDevicePairing()).pending.filter((entry) => entry.deviceId === deviceId);
}

async function withBrowserWs<T>(
  port: number,
  headers: Record<string, string>,
  run: (ws: WebSocket) => Promise<T>,
) {
  const ws = await openWs(port, headers);
  clientSockets.add(ws);
  try {
    return await run(ws);
  } finally {
    ws.close();
  }
}

async function prepareAutoApproval(scopes?: string[]) {
  await writeGatewayAuthConfig({
    mode: "trusted-proxy",
    deviceAutoApprove: { enabled: true, scopes: scopes && [...scopes] },
  });
  const identityPath = deviceIdentityPath("auto-approval");
  return { identityPath, identity: loadOrCreateDeviceIdentity({ path: identityPath }) };
}

async function expectApprovedScopes(deviceId: string, scopes: string[]) {
  expect((await getPairedDevice(deviceId))?.approvedScopes).toEqual(scopes);
}

async function expectConnected(response: ReturnType<typeof connectOperatorUi>) {
  await expect(response).resolves.toMatchObject({ ok: true });
}

async function signedDevice(
  ws: WebSocket,
  identity: ReturnType<typeof loadOrCreateDeviceIdentity>,
  scopes: string[],
  deviceId = identity.deviceId,
) {
  const nonce = await readConnectChallengeNonce(ws);
  if (!nonce) {
    throw new Error("missing connect.challenge nonce");
  }
  const signedAt = Date.now();
  const payload = buildDeviceAuthPayloadV3({
    deviceId,
    clientId: CONTROL_UI_CLIENT.id,
    clientMode: CONTROL_UI_CLIENT.mode,
    role: "operator",
    scopes,
    signedAtMs: signedAt,
    token: null,
    nonce,
    platform: CONTROL_UI_CLIENT.platform,
  });
  return {
    id: deviceId,
    publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
    signature: signDevicePayload(identity.privateKeyPem, payload),
    signedAt,
    nonce,
  };
}

async function captureWarnings(run: () => Promise<void>): Promise<string[]> {
  const warnings: string[] = [];
  loggingState.rawConsole = {
    log: vi.fn(),
    info: vi.fn(),
    warn: vi.fn((message: string) => warnings.push(message)),
    error: vi.fn(),
  };
  setLoggerOverride({ level: "silent", consoleLevel: "warn" });
  try {
    await run();
  } finally {
    loggingState.rawConsole = null;
    resetLogger();
  }
  return warnings;
}

async function connectOperatorUi(params: {
  client?: ConnectParams["client"];
  port: number;
  identityPath: string;
  scopes?: string[];
  token?: string;
  trustedProxy?: boolean;
  declaredProxyScopes?: string;
}) {
  const { client = CONTROL_UI_CLIENT, identityPath, scopes, token } = params;
  const headers: Record<string, string> =
    params.trustedProxy === false
      ? { origin: BROWSER_ORIGIN, "x-forwarded-for": "203.0.113.50" }
      : trustedProxyHeaders(params.declaredProxyScopes);
  if (client.mode === GATEWAY_CLIENT_MODES.UI || client.mode === GATEWAY_CLIENT_MODES.CLI) {
    delete headers.origin;
  }
  return withBrowserWs(params.port, headers, (ws) =>
    connectReq(ws, {
      ...(token ? { token } : { skipDefaultAuth: true }),
      ...(scopes === undefined ? {} : { scopes: [...scopes] }),
      client,
      deviceIdentityPath: identityPath,
    }),
  );
}

async function connectBrowserWithoutScopes(params: {
  port: number;
  identityPath: string;
  declaredProxyScopes?: string;
}): Promise<{ ok: boolean }> {
  return withBrowserWs(params.port, trustedProxyHeaders(params.declaredProxyScopes), async (ws) => {
    const identity = loadOrCreateDeviceIdentity({ path: params.identityPath });
    const device = await signedDevice(ws, identity, []);
    const id = randomUUID();
    const response = onceMessage<{ type: "res"; id: string; ok: boolean }>(
      ws,
      (message) => message.type === "res" && message.id === id,
    );
    ws.send(
      JSON.stringify({
        type: "req",
        id,
        method: "connect",
        params: {
          minProtocol: PROTOCOL_VERSION,
          maxProtocol: PROTOCOL_VERSION,
          client: CONTROL_UI_CLIENT,
          caps: [],
          commands: [],
          role: "operator",
          device,
        },
      }),
    );
    return await response;
  });
}

describe("trusted-proxy operator device auto-approval", () => {
  test("restart health reuses the service profile's paired identity without proxy credentials", async () => {
    await writeGatewayAuthConfig({ mode: "trusted-proxy" });
    await withOpenClawTestState({ applyEnv: false }, async (clientState) => {
      const env = clientState.env;
      const identity = loadOrCreateDeviceIdentity({ env });
      const deviceAuth = { env, deviceId: identity.deviceId, role: "operator" };
      const pending = await requestDevicePairing({
        deviceId: identity.deviceId,
        publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
        clientId: GATEWAY_CLIENT_IDS.CLI,
        clientMode: GATEWAY_CLIENT_MODES.CLI,
        ...resolveGatewayClientPlatformIdentity(process.platform),
        role: "operator",
        scopes: ["operator.read"],
      });
      const approved = await approveDevicePairing(pending.request.requestId, {
        callerScopes: ["operator.read"],
      });
      expect(approved?.status).toBe("approved");
      await withGatewayServer(async ({ port }) => {
        const auth = (await getPairedDevice(identity.deviceId))?.tokens?.operator;
        if (!auth) {
          throw new Error("Fixture operator device was not paired");
        }
        await storeDeviceAuthToken({
          ...deviceAuth,
          token: auth.token,
          scopes: auth.scopes,
        });
        const stored = await loadDeviceAuthTokenReadOnly(deviceAuth);
        const health = await confirmGatewayReachable({
          env,
          port,
          config: loadConfig(),
          timeoutMs: 3_000,
        });
        expect(health, health.probeError).toMatchObject({
          reachable: true,
          activatedPluginErrors: [],
          channelProbeErrors: [],
          gatewayVersion: expect.any(String),
          gatewayBootId: expect.any(String),
        });
        expect(await loadDeviceAuthTokenReadOnly(deviceAuth)).toEqual(stored);
        expect(loadDeviceIdentityIfPresent({ env })).toEqual(identity);
        expect((await listDevicePairing()).pending).toEqual([]);
      });
    });
  });

  test("auto-approves operator.admin and warns once at startup", async () => {
    const { identityPath, identity } = await prepareAutoApproval(["operator.admin"]);
    const warnings = await captureWarnings(async () => {
      await withGatewayServer(async ({ port }) => {
        await expectConnected(
          connectOperatorUi({ port, identityPath, scopes: ["operator.admin"] }),
        );
      });
      await withGatewayServer(async () => {}, {
        serverOptions: { auth: { mode: "token", token: "secret" } },
      });
    });

    expect(
      warnings.filter((message) =>
        message.includes(
          "SECURITY WARNING: gateway.auth.trustedProxy.deviceAutoApprove.scopes includes operator.admin; every proxy-authenticated user can auto-approve a new operator device with full admin, and requests without scopes receive full admin automatically. Remove operator.admin and grant admin per identity via gateway.auth.identityScopes instead.",
        ),
      ),
    ).toHaveLength(1);
    expect(await getPairedDevice(identity.deviceId)).toMatchObject({
      approvedScopes: ["operator.admin"],
      tokens: { operator: { scopes: ["operator.admin", "operator.read", "operator.write"] } },
      approvedVia: "trusted-proxy",
    });
  });

  test("auto-approves a new control-ui operator with the default scopes", async () => {
    const { identityPath, identity } = await prepareAutoApproval();
    await expectConnected(connectSharedUi(identityPath, { scopes: WITH_APPROVALS }));

    expect(await pendingFor(identity.deviceId)).toEqual([]);
    expect(await getPairedDevice(identity.deviceId)).toMatchObject({
      approvedScopes: ["operator.approvals", "operator.questions", ...READ_WRITE],
      approvedVia: "trusted-proxy",
    });
  });

  test("keeps the default scope names for an admin-only request", async () => {
    const { identityPath, identity } = await prepareAutoApproval();
    const connected = await connectSharedUi(identityPath, { scopes: ["operator.admin"] });
    expect(connected).toMatchObject({
      ok: true,
      payload: { auth: { scopes: ["operator.questions"] } },
    });
    await expectApprovedScopes(identity.deviceId, ["operator.questions"]);
  });

  test("admits a manually approved node device on proxy identity without shared credentials", async () => {
    const { identityPath, identity } = await prepareAutoApproval(READ);
    const port = await sharedProxyPort();
    const connectNode = async (headers: Record<string, string>) =>
      await withBrowserWs(port, headers, async (ws) =>
        connectReq(ws, {
          skipDefaultAuth: true,
          client: NODE_CLIENT,
          role: "node",
          scopes: [],
          deviceIdentityPath: identityPath,
        }),
      );
    const headers = trustedProxyHeaders();
    delete headers.origin;

    expect((await connectNode(headers)).error?.message).toContain("pairing required");
    const [pending] = await pendingFor(identity.deviceId);
    await approveDevicePairing(pending.requestId, { callerScopes: ["operator.admin"] });

    expect(await connectNode(headers)).toMatchObject({
      ok: true,
      payload: { auth: { method: "trusted-proxy", role: "node", scopes: [] } },
    });
    const withoutIdentity = { ...headers };
    delete withoutIdentity["x-forwarded-user"];
    expect((await connectNode(withoutIdentity)).ok).toBe(false);
  });

  test("leaves mixed node and operator requests pending for manual approval", async () => {
    const { identityPath, identity } = await prepareAutoApproval(READ);

    const port = await sharedProxyPort();
    await withBrowserWs(port, trustedProxyHeaders(), async (nodeWs) => {
      const nodeRes = await connectReq(nodeWs, {
        skipDefaultAuth: true,
        client: NODE_CLIENT,
        role: "node",
        scopes: [],
        deviceIdentityPath: identityPath,
      });
      expect(nodeRes.ok).toBe(false);
    });
    expect((await connectSharedUi(identityPath, { scopes: READ })).ok).toBe(false);

    await expect(getPairedDevice(identity.deviceId)).resolves.toBeNull();
    expect(
      (await listDevicePairing()).pending.find((entry) => entry.deviceId === identity.deviceId),
    ).toMatchObject({ roles: ["node", "operator"] });
  });

  test.each<[string[], string, string[]]>([
    [WITH_APPROVALS, "operator.read", READ],
    [["operator.write"], "operator.read", READ],
    [WITH_APPROVALS, "", []],
  ])(
    "caps omitted scopes %j to declared proxy scopes '%s'",
    async (configuredScopes, declaredProxyScopes, expectedScopes) => {
      const { identityPath, identity } = await prepareAutoApproval(configuredScopes);

      expect(
        (
          await connectBrowserWithoutScopes({
            port: await sharedProxyPort(),
            identityPath,
            declaredProxyScopes,
          })
        ).ok,
      ).toBe(true);
      await expectApprovedScopes(identity.deviceId, expectedScopes);
    },
  );

  test("caps requested scopes to the configured and declared proxy scopes", async () => {
    const { identityPath, identity } = await prepareAutoApproval(WITH_APPROVALS);
    await expectConnected(
      connectSharedUi(identityPath, {
        scopes: [...READ_WRITE, "operator.admin"],
        declaredProxyScopes: "operator.read",
      }),
    );
    await expectApprovedScopes(identity.deviceId, READ);
  });

  test.each([
    { requested: CONTROL_UI_OPERATOR_SCOPES, expected: ["operator.sessions.write"] },
    { requested: ["operator.read"], expected: ["operator.sessions.read"] },
    { requested: ["operator.questions"], expected: [] },
  ])("limits a session-only device to the rights shared with $requested", async (testCase) => {
    const { identityPath, identity } = await prepareAutoApproval(["operator.sessions.write"]);
    const connected = await connectSharedUi(identityPath, { scopes: [...testCase.requested] });
    expect(connected).toMatchObject({ ok: true, payload: { auth: { scopes: testCase.expected } } });
    await expectApprovedScopes(identity.deviceId, testCase.expected);
  });

  test("keeps configured and requested scope behavior when the proxy header is absent", async () => {
    const { identityPath: omittedIdentityPath, identity: omittedIdentity } =
      await prepareAutoApproval(["operator.read", "operator.approvals"]);
    const requestedIdentityPath = deviceIdentityPath("trusted-proxy-requested-scopes-no-cap");
    const requestedIdentity = loadOrCreateDeviceIdentity({ path: requestedIdentityPath });

    expect(
      (
        await connectBrowserWithoutScopes({
          port: await sharedProxyPort(),
          identityPath: omittedIdentityPath,
        })
      ).ok,
    ).toBe(true);
    await expectConnected(connectSharedUi(requestedIdentityPath, { scopes: READ_WRITE }));
    await expectApprovedScopes(omittedIdentity.deviceId, ["operator.approvals", "operator.read"]);
    await expectApprovedScopes(requestedIdentity.deviceId, READ);
  });

  test("issues a usable native HTTP credential and auto-approves a same-key scope upgrade", async () => {
    const client = NATIVE_UI_CLIENT;
    const { identityPath, identity } = await prepareAutoApproval(READ_WRITE);
    const connected = await connectSharedUi(identityPath, { client, scopes: READ });
    const token = asOptionalRecord(connected.payload?.auth)?.deviceToken;
    assert(typeof token === "string", "Expected a device token from native sign-in");
    expect(
      await verifyHttpOperatorDeviceToken(token, undefined, READ, "operator@example.com"),
    ).toMatchObject({ scopes: READ });
    await expectConnected(connectSharedUi(identityPath, { client, scopes: READ_WRITE }));

    expect(await pendingFor(identity.deviceId)).toHaveLength(0);
    await expectApprovedScopes(identity.deviceId, READ_WRITE);
  });

  test("retires the original legacy socket after an inline personal scope upgrade", async () => {
    const { identityPath, identity } = await prepareAutoApproval(READ_WRITE);
    const pending = await requestDevicePairing({
      deviceId: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      clientId: CONTROL_UI_CLIENT.id,
      clientMode: CONTROL_UI_CLIENT.mode,
      role: "operator",
      scopes: READ,
    });
    await approveDevicePairing(pending.request.requestId, { callerScopes: READ });
    const legacy = await ensureDeviceToken({
      deviceId: identity.deviceId,
      role: "operator",
      scopes: READ,
      issuer: {
        kind: "shared-gateway-auth",
        generation: resolveSharedGatewaySessionGeneration(
          {
            mode: "trusted-proxy",
            allowTailscale: false,
            trustedProxy: loadConfig().gateway?.auth?.trustedProxy,
          },
          ["127.0.0.1"],
        )!,
      },
    });
    if (!legacy) {
      throw new Error("missing legacy credential");
    }
    const port = await sharedProxyPort();
    const bareHeaders = { origin: BROWSER_ORIGIN, "x-forwarded-for": "203.0.113.50" };
    const open = async (headers: Record<string, string>) => {
      const socket = await openWs(port, headers);
      clientSockets.add(socket);
      return socket;
    };
    const options = {
      client: CONTROL_UI_CLIENT,
      deviceIdentityPath: identityPath,
      prePairDevice: false,
      skipDefaultAuth: true,
      scopes: READ,
    };
    const old = await open(bareHeaders);
    const connected = await connectReq(old, { ...options, deviceToken: legacy.token });
    expect(connected, JSON.stringify(connected.error)).toMatchObject({
      ok: true,
      payload: { auth: { method: "device-token" } },
    });
    const independent = await open(trustedProxyHeaders());
    expect(
      await connectReq(independent, {
        ...options,
        deviceIdentityPath: deviceIdentityPath("independent-proxy-session"),
      }),
    ).toMatchObject({ ok: true, payload: { auth: { method: "trusted-proxy" } } });
    expect((await rpcReq(independent, "status")).ok).toBe(true);
    expect((await rpcReq(old, "status")).ok).toBe(true);
    const replacement = await open(trustedProxyHeaders());
    expect(await connectReq(replacement, { ...options, scopes: READ_WRITE })).toMatchObject({
      ok: true,
      payload: { auth: { deviceToken: expect.stringMatching(/^person\./) } },
    });
    await expectApprovedScopes(identity.deviceId, READ_WRITE);
    const fresh = await open(bareHeaders);
    expect((await connectReq(fresh, { ...options, deviceToken: legacy.token })).ok).toBe(false);
    const closed = await waitForWsClose(old, 1_000);
    if (!closed) {
      expect.soft((await rpcReq(old, "status")).ok).toBe(false);
    }
    expect.soft(closed).toBe(true);
    expect((await rpcReq(replacement, "status")).ok).toBe(true);
    expect((await rpcReq(independent, "status")).ok).toBe(true);
  });

  test("narrows same-key reconnects without a pairing round-trip", async () => {
    const { identityPath, identity } = await prepareAutoApproval(READ_WRITE);
    await expectConnected(connectSharedUi(identityPath, { scopes: READ_WRITE }));
    const warnings = await captureWarnings(async () => {
      const reconnect = await connectSharedUi(identityPath, {
        scopes: ["operator.read", "operator.write", "operator.admin", "operator.pairing"],
      });
      expect(reconnect.ok).toBe(true);
      expect((reconnect.payload as { auth?: { scopes?: string[] } })?.auth?.scopes).toEqual(
        READ_WRITE,
      );
    });

    expect(await pendingFor(identity.deviceId)).toEqual([]);
    await expectApprovedScopes(identity.deviceId, READ_WRITE);
    expect(
      warnings.filter((message) => /device access upgrade requested|auto-approved/.test(message)),
    ).toEqual([]);
  });

  test("keeps a revoked token's same-access reconnect on the owner approval path", async () => {
    const { identityPath, identity } = await prepareAutoApproval(READ_WRITE);
    await expectConnected(connectSharedUi(identityPath, { scopes: READ_WRITE }));
    expect(
      await revokeDeviceToken({ deviceId: identity.deviceId, role: "operator" }),
    ).toMatchObject({ ok: true });

    expect((await connectSharedUi(identityPath, { scopes: READ_WRITE })).ok).toBe(false);
    expect(await pendingFor(identity.deviceId)).toEqual([
      expect.objectContaining({ role: "operator", isRepair: true }),
    ]);
  });

  test("rejects a foreign-key connect for an already-paired deviceId", async () => {
    const { identityPath, identity } = await prepareAutoApproval(READ_WRITE);
    const attackerIdentity = loadOrCreateDeviceIdentity({
      path: deviceIdentityPath("trusted-proxy-key-mismatch-attacker"),
    });

    await expectConnected(connectSharedUi(identityPath, { scopes: READ }));
    await withBrowserWs(await sharedProxyPort(), trustedProxyHeaders(), async (ws) => {
      const response = await connectReq(ws, {
        skipDefaultAuth: true,
        client: CONTROL_UI_CLIENT,
        scopes: READ_WRITE,
        device: await signedDevice(ws, attackerIdentity, READ_WRITE, identity.deviceId),
      });
      expect(response.ok).toBe(false);
    });

    expect(await pendingFor(identity.deviceId)).toEqual([]);
    expect(await getPairedDevice(identity.deviceId)).toMatchObject({
      approvedScopes: ["operator.read"],
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
    });
  });

  test.each([
    { client: NATIVE_UI_CLIENT, role: "node", scopes: [] },
    {
      client: { ...NATIVE_UI_CLIENT, mode: GATEWAY_CLIENT_MODES.BACKEND },
      role: "operator",
      scopes: ["operator.read"],
    },
    {
      client: { ...NATIVE_UI_CLIENT, id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT },
      role: "operator",
      scopes: ["operator.read"],
    },
  ])(
    "does not auto-approve $client.id/$client.mode with role $role",
    async ({ client, role, scopes }) => {
      const { identityPath, identity } = await prepareAutoApproval();
      const headers = trustedProxyHeaders();
      delete headers.origin;
      await withBrowserWs(await sharedProxyPort(), headers, async (ws) => {
        const res = await connectReq(ws, {
          skipDefaultAuth: true,
          client,
          role,
          scopes,
          deviceIdentityPath: identityPath,
        });
        expect(res.ok).toBe(false);
        expect(res.error?.message).toContain("pairing required");
      });
      expect(await getPairedDevice(identity.deviceId)).toBeNull();
      expect(await pendingFor(identity.deviceId)).toHaveLength(1);
    },
  );

  test("does not auto-approve token-authenticated browser devices", async () => {
    await closeSharedProxyGateway();
    await writeGatewayAuthConfig({
      mode: "token",
      deviceAutoApprove: { enabled: true, scopes: ["operator.approvals"] },
    });
    const identityPath = deviceIdentityPath("token-auth-disabled");
    const identity = loadOrCreateDeviceIdentity({ path: identityPath });

    await withGatewayServer(async ({ port }) => {
      const res = await connectOperatorUi({
        port,
        identityPath,
        scopes: ["operator.read"],
        token: "secret",
        trustedProxy: false,
      });
      expect(res.ok).toBe(true);
    });

    expect(await pendingFor(identity.deviceId)).toEqual([]);
    const paired = await getPairedDevice(identity.deviceId);
    expect(paired?.approvedScopes).toEqual(["operator.read"]);
    expect(paired?.approvedVia).not.toBe("trusted-proxy");
  });
});

test.each(["now", "by an earlier version"])(
  "saves an automation from a browser paired with a one-time link %s",
  async (pairedBy) => {
    onTestFinished(closeSharedProxyGateway);
    await writeGatewayAuthConfig({ mode: "trusted-proxy" });
    const port = await sharedProxyPort();
    const identityPath = deviceIdentityPath("link-automation");
    const { deviceId } = loadOrCreateDeviceIdentity({ path: identityPath });
    const scopes = [...CONTROL_UI_OWNER_BOOTSTRAP_OPERATOR_SCOPES];
    const issued = await issueDeviceBootstrapToken({ profile: CONTROL_UI_OWNER_BOOTSTRAP_PROFILE });
    const connect = (ws: WebSocket, auth: { bootstrapToken?: string; deviceToken?: string }) =>
      connectReq(ws, {
        skipDefaultAuth: true,
        ...auth,
        scopes,
        client: CONTROL_UI_CLIENT,
        deviceIdentityPath: identityPath,
      });
    await withBrowserWs(port, trustedProxyHeaders(), async (ws) => {
      expect(await connect(ws, { bootstrapToken: issued.token })).toMatchObject({ ok: true });
    });
    let token = (await getPairedDevice(deviceId))?.tokens?.operator;
    assert(token?.person);
    if (pairedBy === "now") {
      expect(token.person.authPolicy.authMethod).toBe("trusted-proxy");
    } else {
      const { person } = token;
      const legacy = await ensureDeviceToken({
        deviceId,
        role: "operator",
        scopes: token.scopes,
        issuer: token.issuer,
        person: {
          ...person,
          authPolicy: captureGatewayAuthPolicy(loadConfig(), {
            ...person.authPolicy,
            authMethod: "bootstrap-token",
          }),
        },
      });
      assert(legacy?.person?.authPolicy.authMethod === "bootstrap-token");
      token = legacy;
    }
    const deviceToken = deviceAuthTokenForWire(token);
    await withBrowserWs(port, trustedProxyHeaders(), async (ws) => {
      expect(await connect(ws, { deviceToken })).toMatchObject({ ok: true });
      const added = await rpcReq<{ id: string }>(ws, "cron.add", {
        name: "Garden check",
        schedule: { kind: "every", everyMs: 3_600_000 },
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: { kind: "agentTurn", message: "Check the garden." },
        delivery: { mode: "none" },
      });
      expect(added).toMatchObject({ ok: true });
      const { jobs } = await loadCronJobsStore(await resolveCronJobsStorePathAsync());
      expect(
        jobs.find((job) => job.id === added.payload?.id)?.operatorSource?.source.snapshot,
      ).toMatchObject({
        authPolicy: { authMethod: "trusted-proxy", verifiedIdentity: "operator@example.com" },
        device: { deviceId },
      });
    });
    await closeSharedProxyGateway();
    await writeGatewayAuthConfig({
      mode: "trusted-proxy",
      allowUsers: ["operator@example.com", "added@example.com"],
    });
    await withBrowserWs(await sharedProxyPort(port), trustedProxyHeaders(), async (ws) => {
      expect(await connect(ws, {})).toMatchObject({ ok: true });
    });
    const renewed = (await getPairedDevice(deviceId))?.tokens?.operator;
    expect(renewed?.token).toBe(token.token);
    expect(renewed?.person?.authPolicy.authMethod).toBe("trusted-proxy");
  },
);

test("keeps a person's browser sign-in when the list of allowed users changes around them", async () => {
  onTestFinished(closeSharedProxyGateway);
  const identityPath = deviceIdentityPath("allowed-users-change");
  const { deviceId } = loadOrCreateDeviceIdentity({ path: identityPath });
  let port: number | undefined;
  const configure = (allowUsers: string[], trustedProxies?: string[]) =>
    writeGatewayAuthConfig({
      mode: "trusted-proxy",
      deviceAutoApprove: { enabled: true, scopes: READ_WRITE },
      identityScopes: { "operator@example.com": ["operator.approvals"] },
      allowUsers,
      trustedProxies,
    });
  const allow = async (allowUsers: string[]) => {
    await closeSharedProxyGateway();
    await configure(allowUsers);
  };
  const connect = async (
    scopes: string[],
    deviceToken?: string,
    beforeConnect?: () => Promise<void>,
    user = "operator@example.com",
  ) => {
    port = await sharedProxyPort(port);
    const headers = { ...trustedProxyHeaders(), "x-forwarded-user": user };
    const response = await withBrowserWs(port, headers, async (ws) => {
      await beforeConnect?.();
      return connectReq(ws, {
        client: CONTROL_UI_CLIENT,
        deviceIdentityPath: identityPath,
        scopes,
        skipDefaultAuth: true,
        deviceToken,
        caps: deviceToken ? [CONTROL_UI_ROLE_REFRESH_CAP] : [],
      });
    });
    const auth = asOptionalRecord(asOptionalRecord(response.payload)?.auth);
    const error = asOptionalRecord(response.error);
    return {
      ok: response.ok,
      deviceToken: auth?.deviceToken,
      retryable: error?.retryable,
      approvedScopes: asOptionalRecord(error?.details)?.approvedScopes,
    };
  };
  const stored = async () => {
    const entry = (await getPairedDevice(deviceId))?.tokens?.operator;
    return { token: entry?.token, issuer: entry?.issuer, person: entry?.person };
  };
  const requested = READ_WRITE.toReversed();
  await allow(["operator@example.com"]);
  const { deviceToken } = await connect(requested);
  expect(deviceToken).toMatch(/^person\./);
  const savedToken = String(deviceToken);

  await allow(["operator@example.com", "added@example.com"]);
  const beforeRetry = await stored();
  const outdated = await connect(WITH_APPROVALS, savedToken);
  expect(outdated).toMatchObject({ ok: false, retryable: true, approvedScopes: READ_WRITE });
  const someoneElse = await connect(WITH_APPROVALS, savedToken, undefined, "added@example.com");
  expect(someoneElse).toMatchObject({ ok: false, approvedScopes: undefined });
  expect(await stored()).toEqual(beforeRetry);
  expect(await connect(READ_WRITE)).toMatchObject({ ok: true, deviceToken });
  expect(await connect(WITH_APPROVALS, savedToken)).toMatchObject({ ok: true, deviceToken });

  const beforeProxyChange = await stored();
  const throughRemovedProxy = await connect(WITH_APPROVALS, savedToken, () =>
    configure(["operator@example.com"], ["192.0.2.1"]),
  );
  expect(throughRemovedProxy.ok).toBe(false);
  expect(await stored()).toEqual(beforeProxyChange);

  await allow(["added@example.com"]);
  expect((await connect(requested)).ok).toBe(false);
  const removed = await connect(WITH_APPROVALS, savedToken);
  expect(removed).toMatchObject({ ok: false, approvedScopes: undefined });
  expect(await stored()).toEqual(beforeProxyChange);

  await allow(["operator@example.com", "another@example.com"]);
  expect(await connect(requested)).toMatchObject({ ok: true, deviceToken });
});

test("caps personal proxy replays without replacing their approved grant", async () => {
  await writeGatewayAuthConfig({ mode: "trusted-proxy" });
  const port = await sharedProxyPort();
  const user = "operator@example.com";
  const profile = await ensureCanonicalUserProfileForEmail(user);
  const identityPath = deviceIdentityPath("personal-replay");
  const identity = loadOrCreateDeviceIdentity({ path: identityPath });
  const scopes = ["operator.admin"];
  const pending = await requestDevicePairing({
    deviceId: identity.deviceId,
    publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
    clientId: CONTROL_UI_CLIENT.id,
    clientMode: CONTROL_UI_CLIENT.mode,
    role: "operator",
    scopes,
  });
  await approveDevicePairing(pending.request.requestId, { callerScopes: scopes });
  const legacyDeviceToken = (await getPairedDevice(identity.deviceId))?.tokens?.operator?.token;
  if (!legacyDeviceToken) {
    throw new Error("expected legacy device credential");
  }
  const credential = await ensureDeviceToken({
    deviceId: identity.deviceId,
    role: "operator",
    scopes,
    person: {
      profileId: profile.id,
      deviceScopes: scopes,
      authPolicy: captureGatewayAuthPolicy(loadConfig(), {
        role: "operator",
        authMethod: "trusted-proxy",
        verifiedIdentity: user,
      }),
    },
  });
  if (!credential) {
    throw new Error("expected personal device credential");
  }
  const deviceToken = deviceAuthTokenForWire(credential);
  const connectPersonal = (
    ws: WebSocket,
    auth: NonNullable<ConnectParams["auth"]>,
    requested = scopes,
    device?: null,
  ) =>
    connectReq(ws, {
      client: CONTROL_UI_CLIENT,
      deviceIdentityPath: identityPath,
      scopes: requested,
      skipDefaultAuth: true,
      ...(device === null ? { device } : {}),
      ...auth,
    });
  const proofless = (auth: NonNullable<ConnectParams["auth"]>) =>
    withBrowserWs(port, trustedProxyHeaders(), (ws) => connectPersonal(ws, auth, READ, null));
  expect((await proofless({})).ok).toBe(true);
  expect((await proofless({ password: "person.invalid" })).ok).toBe(false);
  for (const token of [deviceToken, "person.invalid"]) {
    expect.soft((await proofless({ token })).ok).toBe(false);
    expect.soft((await proofless({ deviceToken: token })).ok).toBe(false);
  }
  const replay = (declared?: string, requested = scopes) =>
    withBrowserWs(port, trustedProxyHeaders(declared), async (ws) => {
      const connected = await connectPersonal(ws, { deviceToken }, requested);
      expect(connected.ok, JSON.stringify(connected)).toBe(true);
      return {
        hello: connected.payload as { auth?: { scopes?: string[]; deviceToken?: string } },
        admin: await rpcReq(ws, "exec.approvals.get", {}),
      };
    });
  for (const narrow of [
    await replay("operator.read"),
    await replay(undefined, ["operator.read"]),
  ]) {
    expect(narrow.hello.auth?.scopes).toEqual(["operator.read"]);
    expect(narrow.hello.auth?.deviceToken).toBe(deviceToken);
    expect(narrow.admin.ok).toBe(false);
  }
  const broad = await replay();
  expect(broad.hello.auth?.scopes).toContain("operator.admin");
  expect(broad.hello.auth?.deviceToken).toBe(deviceToken);
  expect(broad.admin.ok).toBe(true);
  expect((await getPairedDevice(identity.deviceId))?.tokens?.operator?.scopes).toEqual(
    credential.scopes,
  );
  let currentToken = deviceToken;
  for (const change of ["replace", "revoke"] as const) {
    const original = profileAuthority.prepareUserProfileRoleAuthority;
    const prepare = vi
      .spyOn(profileAuthority, "prepareUserProfileRoleAuthority")
      .mockImplementationOnce(async (...args) => {
        const prepared = await original(...args);
        if (change === "replace") {
          const rotated = await rotateDeviceToken({
            deviceId: identity.deviceId,
            role: "operator",
          });
          if (!rotated.ok) {
            throw new Error("expected replacement credential");
          }
          currentToken = deviceAuthTokenForWire(rotated.entry);
        } else {
          await revokeDeviceToken({ deviceId: identity.deviceId, role: "operator" });
        }
        return prepared;
      });
    const presented = change === "replace" ? deviceToken : currentToken;
    try {
      const rejected = await withBrowserWs(port, trustedProxyHeaders(), (ws) =>
        connectPersonal(ws, { deviceToken: presented }),
      );
      expect(rejected, change).toMatchObject({ ok: false, error: { code: "NOT_PAIRED" } });
    } finally {
      prepare.mockRestore();
    }
  }
  const mixedCases: Array<
    [
      name: string,
      auth: (personal: string) => NonNullable<ConnectParams["auth"]>,
      allowed?: boolean,
      revoke?: boolean,
    ]
  > = [
    ["personal before legacy", (token) => ({ token, deviceToken: legacyDeviceToken }), true],
    [
      "explicit personal",
      (personal) => ({ token: legacyDeviceToken, deviceToken: personal }),
      true,
    ],
    ["equal personal values", (token) => ({ token, deviceToken: token, password: token }), true],
    ["invalid before legacy", () => ({ token: "person.invalid", deviceToken: legacyDeviceToken })],
    [
      "invalid explicit personal",
      () => ({ token: legacyDeviceToken, deviceToken: "person.invalid" }),
    ],
    ["conflicting token", (personal) => ({ token: "person.invalid", deviceToken: personal })],
    ["conflicting device token", (token) => ({ token, deviceToken: "person.invalid" })],
    ["password only", () => ({ password: "person.invalid" })],
    [
      "password before legacy",
      () => ({ password: "person.invalid", deviceToken: legacyDeviceToken }),
    ],
    ["conflicting password and token", (token) => ({ token, password: "person.invalid" })],
    [
      "conflicting password and device",
      (personal) => ({ deviceToken: personal, password: "person.invalid" }),
    ],
    ["revoked before legacy", (token) => ({ token, deviceToken: legacyDeviceToken }), false, true],
    [
      "revoked explicit personal",
      (personal) => ({ token: legacyDeviceToken, deviceToken: personal }),
      false,
      true,
    ],
  ];
  for (const [name, auth, allowed = false, revoke = false] of mixedCases) {
    const entry = await ensureDeviceToken({
      deviceId: identity.deviceId,
      role: "operator",
      scopes: ["operator.read"],
      person: credential.person,
    });
    if (!entry) {
      throw new Error("expected personal credential");
    }
    const personal = deviceAuthTokenForWire(entry);
    if (revoke) {
      await revokeDeviceToken({ deviceId: identity.deviceId, role: "operator" });
    }
    await withBrowserWs(port, trustedProxyHeaders(), async (ws) => {
      const connected = await connectPersonal(ws, auth(personal), READ);
      expect.soft(connected.ok, name).toBe(allowed);
      if (allowed && connected.ok) {
        expect
          .soft((connected.payload as { auth?: { scopes?: string[]; deviceToken?: string } }).auth)
          .toMatchObject({ scopes: ["operator.read"], deviceToken: personal });
        expect.soft((await rpcReq(ws, "exec.approvals.get", {})).ok).toBe(false);
      }
    });
  }
});

describe("trusted-proxy narrowToDeviceGrant", () => {
  const SESSION_GRANT = ["operator.sessions.write"];
  const TUI_CLIENT = { ...NATIVE_UI_CLIENT, id: GATEWAY_CLIENT_IDS.TUI };
  const CLI_CLIENT = {
    ...NATIVE_UI_CLIENT,
    id: GATEWAY_CLIENT_IDS.CLI,
    mode: GATEWAY_CLIENT_MODES.CLI,
  };
  const TUI_SCOPES = ["operator.admin", "operator.read", "operator.write", "operator.approvals"];

  async function approveSessionOnlyDevice(
    client: ConnectParams["client"],
    narrow: boolean,
    identityScopes?: GatewayAuthConfig["identityScopes"],
  ) {
    await writeGatewayAuthConfig({
      mode: "trusted-proxy",
      narrowToDeviceGrant: narrow,
      identityScopes,
    });
    const identityPath = deviceIdentityPath("session-guest");
    const identity = loadOrCreateDeviceIdentity({ path: identityPath });
    const pending = await requestDevicePairing({
      deviceId: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      clientId: client.id,
      clientMode: client.mode,
      platform: client.platform,
      role: "operator",
      scopes: SESSION_GRANT,
    });
    await approveDevicePairing(pending.request.requestId, { callerScopes: ["operator.admin"] });
    return { identityPath, identity };
  }

  test.each([
    ["TUI", TUI_CLIENT, TUI_SCOPES, SESSION_GRANT, true],
    ["CLI", CLI_CLIENT, ["operator.read"], ["operator.sessions.read"], false],
  ] as const)(
    "connects an approved %s device within its grant without an upgrade request",
    async (_name, client, requested, connected, issuesToken) => {
      const { identityPath, identity } = await approveSessionOnlyDevice(client, true);
      const warnings = await captureWarnings(async () => {
        const response = await connectSharedUi(identityPath, { client, scopes: [...requested] });
        expect(response.ok).toBe(true);
        const auth = (response.payload as { auth?: { scopes?: string[]; deviceToken?: string } })
          .auth;
        expect(auth?.scopes).toEqual(connected);
        if (issuesToken) {
          expect(auth?.deviceToken).toEqual(expect.any(String));
        }
      });

      expect(await pendingFor(identity.deviceId)).toEqual([]);
      expect(
        warnings.filter((message) => message.includes("device access upgrade requested")),
      ).toEqual([]);
    },
  );

  test("keeps filing the scope-upgrade request when the option is off", async () => {
    const { identityPath, identity } = await approveSessionOnlyDevice(TUI_CLIENT, false);
    const response = await connectSharedUi(identityPath, {
      client: TUI_CLIENT,
      scopes: TUI_SCOPES,
    });

    expect(response.ok).toBe(false);
    const pending = await pendingFor(identity.deviceId);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.scopes).toEqual(expect.arrayContaining(TUI_SCOPES));
  });

  test("keeps the legacy TUI token on its approved device grant when identity adds scopes", async () => {
    const { identityPath, identity } = await approveSessionOnlyDevice(TUI_CLIENT, true, {
      "operator@example.com": ["operator.read"],
    });
    const response = await connectSharedUi(identityPath, {
      client: TUI_CLIENT,
      scopes: TUI_SCOPES,
    });
    expect(response.ok, JSON.stringify(response)).toBe(true);
    const auth = (response.payload as { auth?: { scopes?: string[]; deviceToken?: string } }).auth;
    expect(auth?.scopes).toContain("operator.read");
    expect(auth?.deviceToken).toEqual(expect.any(String));
    const paired = await getPairedDevice(identity.deviceId);
    expect(paired?.tokens?.operator?.scopes).toEqual(SESSION_GRANT);
    expect(paired?.tokens?.operator?.person).toBeUndefined();
    expect(await pendingFor(identity.deviceId)).toEqual([]);
  });
});
