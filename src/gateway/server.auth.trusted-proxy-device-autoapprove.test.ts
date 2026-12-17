import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { writeSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect as connectSocket, type Socket } from "node:net";
import nodePath from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  afterAll,
  afterEach,
  assert,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import { WebSocket } from "ws";
import { buildDeviceAuthPayloadV3 } from "../../packages/gateway-client/src/device-auth.js";
import {
  GATEWAY_CLIENT_CAPS,
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../../packages/gateway-protocol/src/client-info.js";
import { PROTOCOL_VERSION, type ConnectParams } from "../../packages/gateway-protocol/src/index.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import { recordAgentRunTerminalOutcome } from "../channels/turn/agent-run-terminal-outcome.js";
import { confirmGatewayReachable } from "../cli/daemon-cli/restart-health-probe.js";
import { loadConfig, writeConfigFile } from "../config/config.js";
import { readSessionSubmittedInput } from "../config/sessions/session-accessor.js";
import type { TranscriptTurnAdmission } from "../config/sessions/transcript-entry-anchor.js";
import type { GatewayAuthConfig, GatewayConfig } from "../config/types.gateway.js";
import { loadDeviceAuthTokenReadOnly, storeDeviceAuthToken } from "../infra/device-auth-store.js";
import {
  loadDeviceIdentityIfPresent,
  loadOrCreateDeviceIdentity,
  publicKeyRawBase64UrlFromPem,
  signDevicePayload,
} from "../infra/device-identity.js";
import { approveDevicePairing } from "../infra/device-pairing-approval.js";
import { approveNodePairing, listNodePairing } from "../infra/device-pairing-node.js";
import * as devicePairingNode from "../infra/device-pairing-node.js";
import { deviceAuthTokenForWire } from "../infra/device-pairing-token-utils.js";
import {
  ensureDeviceToken,
  revokeDeviceToken,
  rotateDeviceToken,
} from "../infra/device-pairing-tokens.js";
import {
  getPairedDevice,
  getPendingDevicePairing,
  listDevicePairing,
  rejectDevicePairing,
  removePairedDevice,
  requestDevicePairing,
} from "../infra/device-pairing.js";
import { onInternalDiagnosticEvent } from "../infra/diagnostic-events.js";
import { getSystemPresenceKey, listSystemPresence } from "../infra/system-presence.js";
import { rawDataToString } from "../infra/ws.js";
import { resetLogger, setLoggerOverride } from "../logging.js";
import { loggingState } from "../logging/state.js";
import { resolveGatewayClientPlatformIdentity } from "../shared/gateway-client-platform.js";
import * as profileAuthority from "../state/user-channel-identity-operations.js";
import {
  ensureCanonicalUserProfileForEmail,
  setCanonicalUserProfileRole,
} from "../state/user-profile-writes.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { captureGatewayAuthPolicy } from "./auth-policy.js";
import { CONTROL_UI_OPERATOR_SCOPES } from "./control-ui-bootstrap-contract.js";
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
  dispatchInboundMessageMock,
  installGatewayTestHooks,
  onceMessage,
  readConnectChallengeNonce,
  rpcReq,
  testState,
  withGatewayServer,
} from "./test-helpers.js";

const iosReadinessProof =
  process.env.OPENCLAW_NATIVE_PERSONAL_PLATFORM === "ios" &&
  Boolean(process.env.OPENCLAW_NATIVE_PERSONAL_PROOF_DIR);

function iosProofStage(stage: string) {
  if (iosReadinessProof) {
    try {
      writeSync(2, `[ios-proof-stage] ${stage}\n`);
    } catch {}
  }
}

if (iosReadinessProof) {
  iosProofStage("suite-imported");
  beforeAll(() => iosProofStage("suite-setup"));
}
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

async function sharedProxyPort() {
  sharedProxyGateway ??= await createGatewaySuiteHarness();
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
  allowUsers?: string[];
  roles?: GatewayConfig["roles"];
  identityScopes?: GatewayAuthConfig["identityScopes"];
}): Promise<void> {
  testState.gatewayAuth = undefined;
  await writeConfigFile({
    gateway: {
      ...(params.roles ? { roles: params.roles } : {}),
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
      trustedProxies: ["127.0.0.1"],
      controlUi: { allowedOrigins: [BROWSER_ORIGIN] },
    },
  });
}

function historyUserContents(payload: unknown): string[] {
  const messages = asOptionalRecord(payload)?.messages;
  assert(Array.isArray(messages));
  return messages
    .filter((value) => asOptionalRecord(value)?.role === "user")
    .map((value) => {
      const content = asOptionalRecord(value)?.content;
      assert(typeof content === "string", "expected the plain native user input");
      return content;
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

async function prepareAutoApproval(
  scopes?: string[],
  config: Pick<Parameters<typeof writeGatewayAuthConfig>[0], "allowUsers" | "roles"> = {},
) {
  await writeGatewayAuthConfig({
    mode: "trusted-proxy",
    deviceAutoApprove: { enabled: true, scopes: scopes && [...scopes] },
    ...config,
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
  if (!credential?.person?.authPolicy) {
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

test("lets a signed-in native device enroll only its own personal node without pairing scope", async ({
  signal,
}) => {
  await closeSharedProxyGateway();
  const { identityPath, identity } = await prepareAutoApproval(READ_WRITE, {
    allowUsers: ["operator@example.com", "other@example.com"],
    roles: {
      default: "member",
      definitions: {
        member: {
          scopes: ["operator.read", "operator.write"],
          agents: "*",
          sessions: { others: "none" },
        },
      },
    },
  });
  const port = await sharedProxyPort();
  const headers = trustedProxyHeaders();
  delete headers.origin;
  const native = { ...NATIVE_UI_CLIENT, id: GATEWAY_CLIENT_IDS.IOS_APP, platform: "iOS" };
  await withBrowserWs(port, headers, async (operator) => {
    const connected = await connectReq(operator, {
      skipDefaultAuth: true,
      client: native,
      scopes: READ_WRITE,
      deviceIdentityPath: identityPath,
    });
    expect(connected.ok, JSON.stringify(connected)).toBe(true);
    await withBrowserWs(port, headers, async (node) => {
      const pending = await connectReq(node, {
        skipDefaultAuth: true,
        client: { ...native, mode: GATEWAY_CLIENT_MODES.NODE },
        role: "node",
        scopes: [],
        deviceIdentityPath: identityPath,
      });
      expect(pending.ok).toBe(false);
    });
    const pending = (await pendingFor(identity.deviceId))[0];
    expect(pending?.requestId).toBeTruthy();
    expect(
      (await rpcReq(operator, "device.pair.approve", { requestId: pending!.requestId })).ok,
    ).toBe(false);
    const unrelated = await requestDevicePairing({
      deviceId: "another-phone",
      publicKey: "other-key",
      role: "node",
      scopes: [],
    });
    expect(
      (
        await rpcReq(operator, "device.pair.approvePersonal", {
          requestId: unrelated.request.requestId,
        })
      ).ok,
    ).toBe(false);
    expect(
      (await rpcReq(operator, "device.pair.approvePersonal", { requestId: pending!.requestId })).ok,
    ).toBe(true);
    const paired = await getPairedDevice(identity.deviceId);
    const operatorPerson = paired?.tokens?.operator?.person;
    expect(operatorPerson).toMatchObject({
      profileId: expect.any(String),
      authPolicy: expect.any(Object),
      deviceScopes: READ_WRITE,
    });
    expect(paired?.tokens?.node?.person).toStrictEqual({ profileId: operatorPerson?.profileId });
    expect(paired?.tokens?.node?.scopes).toEqual([]);
    expect(paired?.nodeSurface).toBeUndefined();
    await withBrowserWs(port, headers, async (node) => {
      const reconnected = await connectReq(node, {
        skipDefaultAuth: true,
        client: { ...native, mode: GATEWAY_CLIENT_MODES.NODE },
        role: "node",
        scopes: [],
        deviceIdentityPath: identityPath,
        commands: ["system.run", "worker.launch.v1", "camera.snap"],
      });
      expect(reconnected.ok, JSON.stringify(reconnected)).toBe(true);
      expect(await rpcReq(node, "node.runnerInventory.update", {})).toMatchObject({
        ok: false,
        error: { code: "FORBIDDEN" },
      });
      expect(await rpcReq(node, "skills.bins", {})).toMatchObject({
        ok: false,
        error: { code: "FORBIDDEN" },
      });
    });
    const surface = (await listNodePairing()).pending.find(
      (request) => request.nodeId === identity.deviceId,
    );
    expect(surface).toBeDefined();
    await approveNodePairing(surface!.requestId, {
      callerScopes: ["operator.admin", "operator.pairing", "operator.write"],
    });
    const created = await rpcReq<{ key: string }>(operator, "sessions.create", {
      agentId: "main",
      label: "Personal node proof",
    });
    expect(created.ok, JSON.stringify(created)).toBe(true);
    const sameKeyRequest = await requestDevicePairing({
      deviceId: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      role: "node",
      scopes: [],
      platform: native.platform,
      clientId: native.id,
      clientMode: GATEWAY_CLIENT_MODES.NODE,
    });
    const privateSessionKey = await withBrowserWs(
      port,
      { ...headers, "x-forwarded-user": "other@example.com" },
      async (otherOperator) => {
        const otherConnected = await connectReq(otherOperator, {
          skipDefaultAuth: true,
          client: native,
          scopes: READ_WRITE,
          deviceIdentityPath: identityPath,
        });
        expect(otherConnected.ok, JSON.stringify(otherConnected)).toBe(true);
        const otherCreated = await rpcReq<{ key: string }>(otherOperator, "sessions.create", {
          agentId: "main",
          label: "Other person's private session",
        });
        expect(otherCreated.ok, JSON.stringify(otherCreated)).toBe(true);
        expect(otherCreated.payload!.key).toEqual(expect.any(String));
        const inventory = await rpcReq<{ nodes: Array<{ nodeId: string }> }>(
          otherOperator,
          "node.list",
          {},
        );
        expect(inventory.ok).toBe(true);
        expect(inventory.payload!.nodes.map((node) => node.nodeId)).not.toContain(
          identity.deviceId,
        );
        const invoke = await rpcReq(otherOperator, "node.invoke", {
          nodeId: identity.deviceId,
          command: "system.notify",
          idempotencyKey: randomUUID(),
        });
        expect(invoke).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
        const queued = await rpcReq(otherOperator, "node.pending.enqueue", {
          nodeId: identity.deviceId,
          type: "status.request",
          wake: false,
        });
        expect(queued).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
        expect(
          await rpcReq(otherOperator, "device.pair.approvePersonal", {
            requestId: sameKeyRequest.request.requestId,
          }),
        ).toMatchObject({ ok: false, error: { code: "INVALID_REQUEST" } });
        return otherCreated.payload!.key;
      },
    );
    expect((await pendingFor(identity.deviceId)).map((request) => request.requestId)).toContain(
      sameKeyRequest.request.requestId,
    );
    expect(
      (
        await rpcReq(operator, "device.pair.approvePersonal", {
          requestId: sameKeyRequest.request.requestId,
        })
      ).ok,
    ).toBe(true);
    await withBrowserWs(port, headers, async (node) => {
      expect(
        (
          await connectReq(node, {
            skipDefaultAuth: true,
            client: { ...native, mode: GATEWAY_CLIENT_MODES.NODE },
            role: "node",
            scopes: [],
            deviceIdentityPath: identityPath,
            commands: ["system.run", "worker.launch.v1", "camera.snap"],
          })
        ).ok,
      ).toBe(true);
      const hostEvent = await rpcReq(node, "node.event", {
        event: "worker.processes.changed",
        payload: {},
      });
      expect(hostEvent).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
      const subscribed = await rpcReq(node, "node.event", {
        event: "chat.subscribe",
        payload: { sessionKey: created.payload!.key },
      });
      expect(subscribed, JSON.stringify(subscribed)).toMatchObject({
        ok: true,
        payload: { handled: true },
      });
      expect(
        (
          await rpcReq(node, "node.event", {
            event: "chat.subscribe",
            payload: { sessionKey: privateSessionKey },
          })
        ).ok,
      ).toBe(false);
      const linked = await rpcReq(node, "node.event", {
        event: "agent.request",
        payload: { message: "hello from a link", sessionKey: created.payload!.key },
      });
      expect(linked, JSON.stringify(linked)).toMatchObject({
        ok: true,
        payload: { handled: true },
      });
      const history = await rpcReq<{ messages: unknown[] }>(operator, "chat.history", {
        sessionKey: created.payload!.key,
      });
      expect(historyUserContents(history.payload)).toEqual(["hello from a link"]);
      const transcript = {
        text: "spoken once",
        sessionKey: created.payload!.key,
        eventId: "voice-replay-1",
      };
      const nodeEvents = await import("./server-node-events.js");
      const attachments = await import("./server-methods/chat-send-attachments.js");
      const reserve = nodeEvents.reservePersonalVoiceTranscript;
      const prepareAttachments = attachments.prepareChatSendAttachments;
      const reserved = createDeferred<string>();
      const dispatchReceipt = createDeferred<TranscriptTurnAdmission>();
      const releaseDispatch = createDeferred();
      const sendVoice = () =>
        rpcReq(node, "node.event", { event: "voice.transcript", payload: transcript });
      const previousDispatch = dispatchInboundMessageMock.getMockImplementation();
      const previousCalls = dispatchInboundMessageMock.mock.calls.length;
      const expectSingleVoice = async () => {
        const voiceHistory = await rpcReq<{ messages: unknown[] }>(operator, "chat.history", {
          sessionKey: created.payload!.key,
        });
        expect(historyUserContents(voiceHistory.payload).toSorted()).toEqual([
          "hello from a link",
          "spoken once",
        ]);
        expect(dispatchInboundMessageMock.mock.calls).toHaveLength(previousCalls + 1);
      };
      const releaseFirst = createDeferred();
      const admitted = createDeferred();
      const releaseSecond = createDeferred();
      const reservation = vi
        .spyOn(nodeEvents, "reservePersonalVoiceTranscript")
        .mockImplementation(async (params) => {
          const value = await reserve(params);
          if (reservation.mock.calls.length === 1) {
            reserved.resolve(value.idempotencyKey);
            await releaseFirst.promise;
          } else {
            expect(value.idempotencyKey).toBe(await reserved.promise);
          }
          return value;
        });
      const preparation = vi
        .spyOn(attachments, "prepareChatSendAttachments")
        .mockImplementationOnce(async (params) => {
          admitted.resolve();
          await releaseSecond.promise;
          return prepareAttachments(params);
        });
      const first = sendVoice();
      let second: ReturnType<typeof rpcReq> | undefined;
      try {
        const runId = await withinTest(
          awaitGateBeforeSettlement(
            reserved.promise,
            first,
            "first voice delivery did not reserve",
          ),
          signal,
        );
        second = sendVoice();
        await withinTest(
          awaitGateBeforeSettlement(
            admitted.promise,
            second,
            "joined voice delivery did not admit",
          ),
          signal,
        );
        releaseFirst.resolve();
        expect(await withinTest(first, signal)).toMatchObject({
          ok: false,
          error: {
            code: "UNAVAILABLE",
            message: "Chat input is being admitted; retry the same request.",
            retryable: true,
          },
        });
        dispatchInboundMessageMock.mockImplementation(async ({ replyOptions }) => {
          try {
            expect(replyOptions?.runId).toBe(runId);
            const recorder = replyOptions?.userTurnTranscriptRecorder;
            assert(recorder);
            await recorder.persistApproved();
            await replyOptions?.onAgentRunStart?.(runId);
            const receipt = recorder.getAdmissionReceipt();
            assert(receipt);
            dispatchReceipt.resolve(receipt);
          } catch (error) {
            dispatchReceipt.reject(error);
            throw error;
          }
          await releaseDispatch.promise;
          return recordAgentRunTerminalOutcome(
            { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } },
            "failed",
          );
        });
        void dispatchReceipt.promise.catch(() => {});
        releaseSecond.resolve();
        expect(await withinTest(second, signal)).toMatchObject({ ok: true });
        const receipt = await withinTest(dispatchReceipt.promise, signal);
        expect(await sendVoice()).toMatchObject({ ok: true });
        await expectSingleVoice();

        releaseDispatch.resolve();
        await expect
          .poll(
            async () =>
              (
                await readSessionSubmittedInput(receipt, `${runId}:user`, {
                  includeSource: true,
                  includeCompletion: true,
                })
              )?.completion,
          )
          .toMatchObject({ status: "error", reason: "failed" });
        const failedReplay = await sendVoice();
        expect(failedReplay).toMatchObject({
          ok: false,
          error: { code: "UNAVAILABLE", details: { reason: "chat-input-failed" } },
        });
        expect(failedReplay.error).not.toHaveProperty("retryable", true);
        await expectSingleVoice();
      } finally {
        releaseFirst.resolve();
        releaseSecond.resolve();
        releaseDispatch.resolve();
        dispatchInboundMessageMock.mockReset();
        if (previousDispatch) {
          dispatchInboundMessageMock.mockImplementation(previousDispatch);
        }
        await Promise.allSettled([first, ...(second ? [second] : [])]);
        reservation.mockRestore();
        preparation.mockRestore();
      }
      expect(
        await rpcReq(node, "node.event", {
          event: "agent.request",
          payload: { message: "hello from a link", sessionKey: privateSessionKey },
        }),
      ).toMatchObject({ ok: false });
      expect(
        await rpcReq(node, "node.event", {
          event: "agent.request",
          payload: { message: "hello from a link" },
        }),
      ).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
      const described = await rpcReq<{ commands: string[] }>(operator, "node.describe", {
        nodeId: identity.deviceId,
      });
      expect(described.payload?.commands).not.toContain("system.run");
      expect(described.payload?.commands).not.toContain("worker.launch.v1");
    });
    const operatorScopes = (await getPairedDevice(identity.deviceId))?.tokens?.operator?.scopes;
    expect(operatorScopes).not.toContain("operator.admin");
    expect(operatorScopes).not.toContain("operator.pairing");
  });
});

test("publishes personal node presence and roster rows only to its owner and admins", async () => {
  await closeSharedProxyGateway();
  await writeGatewayAuthConfig({
    mode: "trusted-proxy",
    deviceAutoApprove: { enabled: true, scopes: [...READ_WRITE, "operator.admin"] },
    allowUsers: ["operator@example.com", "other@example.com", "admin@example.com"],
    roles: {
      default: "member",
      definitions: {
        member: {
          scopes: ["operator.read", "operator.write"],
          agents: "*",
          sessions: { others: "none" },
        },
        administrator: {
          scopes: ["operator.admin", "operator.read", "operator.write"],
          agents: "*",
          sessions: { others: "write" },
        },
      },
    },
  });
  const identityPath = deviceIdentityPath("presence-owner");
  const identity = loadOrCreateDeviceIdentity({ path: identityPath });
  const port = await sharedProxyPort();
  const native = { ...NATIVE_UI_CLIENT, id: GATEWAY_CLIENT_IDS.MACOS_APP, platform: "darwin" };
  const headersFor = (user: string) => {
    const headers: Record<string, string> = { ...trustedProxyHeaders(), "x-forwarded-user": user };
    delete headers.origin;
    return headers;
  };
  const presenceFrames = (ws: WebSocket, event = "node.presence") => {
    const frames: unknown[] = [];
    ws.on("message", (data) => {
      const frame = JSON.parse(rawDataToString(data)) as { event?: string; payload?: unknown };
      if (frame.event === event) {
        frames.push(
          event === "presence"
            ? (frame.payload as { presence?: unknown })?.presence
            : frame.payload,
        );
      }
    });
    return frames;
  };
  const connectOperator = async (ws: WebSocket, path: string, scopes: string[]) => {
    const connected = await connectReq(ws, {
      skipDefaultAuth: true,
      client: native,
      scopes,
      deviceIdentityPath: path,
    });
    expect(connected.ok, JSON.stringify(connected)).toBe(true);
    return connected.payload;
  };
  const adminFirst = deviceIdentityPath("presence-admin-first");
  const adminFirstId = loadOrCreateDeviceIdentity({ path: adminFirst }).deviceId;
  const adminProfile = await withBrowserWs(port, headersFor("admin@example.com"), async (ws) => {
    await connectOperator(ws, adminFirst, READ_WRITE);
    return listSystemPresence().find((entry) => entry.deviceId === adminFirstId)?.user?.id;
  });
  expect(adminProfile).toEqual(expect.any(String));
  await setCanonicalUserProfileRole(adminProfile!, "administrator");
  await withBrowserWs(port, headersFor("operator@example.com"), async (owner) => {
    await connectOperator(owner, identityPath, READ_WRITE);
    const pending = await requestDevicePairing({
      deviceId: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      role: "node",
      scopes: [],
    });
    expect(
      (await rpcReq(owner, "device.pair.approvePersonal", { requestId: pending.request.requestId }))
        .ok,
    ).toBe(true);
    await withBrowserWs(port, headersFor("other@example.com"), async (other) => {
      await connectOperator(other, deviceIdentityPath("presence-other"), READ_WRITE);
      await withBrowserWs(port, headersFor("admin@example.com"), async (admin) => {
        expect(
          await connectOperator(admin, deviceIdentityPath("presence-admin"), [
            ...READ_WRITE,
            "operator.admin",
          ]),
        ).toMatchObject({ auth: { scopes: expect.arrayContaining(["operator.admin"]) } });
        const seen = {
          owner: presenceFrames(owner),
          other: presenceFrames(other),
          admin: presenceFrames(admin),
          ownerRoster: presenceFrames(owner, "presence"),
          otherRoster: presenceFrames(other, "presence"),
        };
        const connectNode = (node: WebSocket) =>
          connectReq(node, {
            skipDefaultAuth: true,
            client: { ...native, mode: GATEWAY_CLIENT_MODES.NODE },
            role: "node",
            scopes: [],
            deviceIdentityPath: identityPath,
          });
        await withBrowserWs(port, headersFor("operator@example.com"), connectNode);
        const surface = (await listNodePairing()).pending.find(
          (request) => request.nodeId === identity.deviceId,
        );
        await approveNodePairing(surface!.requestId, {
          callerScopes: ["operator.admin", "operator.pairing", "operator.write"],
        });
        await withBrowserWs(port, headersFor("operator@example.com"), async (node) => {
          const connected = await connectNode(node);
          expect(connected.ok, JSON.stringify(connected)).toBe(true);
          const reported = await rpcReq(node, "node.event", {
            event: "node.presence.activity",
            payload: { idleSeconds: 3, source: "app" },
          });
          expect(reported, JSON.stringify(reported)).toMatchObject({
            ok: true,
            payload: { handled: true, reason: "updated" },
          });
          const rosterNode = (rows: unknown) =>
            (rows as Array<{ deviceId?: string; roles?: string[] }> | undefined)?.some(
              (row) => row.deviceId === identity.deviceId && row.roles?.includes("node"),
            ) ?? false;
          const roster = async (ws: WebSocket) =>
            rosterNode((await rpcReq(ws, "system-presence", {})).payload);
          expect(await roster(owner)).toBe(true);
          expect(await roster(admin)).toBe(true);
          expect(await roster(other)).toBe(false);
          const otherRows: unknown = (await rpcReq(other, "system-presence", {})).payload;
          assert(Array.isArray(otherRows));
          const personalRow = listSystemPresence().find(
            (row) => row.deviceId === identity.deviceId && row.roles?.includes("node"),
          );
          expect(personalRow).toBeDefined();
          expect(otherRows).not.toContainEqual({ ts: personalRow!.ts, text: "" });
          const hiddenKey = getSystemPresenceKey(personalRow!);
          const inventoryNodes = async (ws: WebSocket) => {
            const inventory = await rpcReq(ws, "presence.query", {
              include: ["devices", "network"],
            });
            expect(inventory.ok, JSON.stringify(inventory)).toBe(true);
            const payload = inventory.payload as {
              people: Array<{ devices?: Array<{ nodeId?: string }> }>;
              devices?: Array<{ nodeId?: string }>;
            };
            return [
              ...payload.people.flatMap((person) => person.devices ?? []),
              ...(payload.devices ?? []),
            ].flatMap((device) => (device.nodeId ? [device.nodeId] : []));
          };
          expect(await inventoryNodes(owner)).toContain(identity.deviceId);
          expect(await inventoryNodes(admin)).toContain(identity.deviceId);
          expect(await inventoryNodes(other)).not.toContain(identity.deviceId);
          await vi.waitFor(() => expect(seen.ownerRoster.some(rosterNode)).toBe(true));
          expect((await rpcReq(other, "system-presence", {})).ok).toBe(true);
          expect(seen.otherRoster.some(rosterNode)).toBe(false);
          await withBrowserWs(port, headersFor("other@example.com"), async (late) => {
            const hello = await connectReq(late, {
              skipDefaultAuth: true,
              client: native,
              scopes: READ_WRITE,
              deviceIdentityPath: deviceIdentityPath("presence-other-late"),
              caps: [GATEWAY_CLIENT_CAPS.PRESENCE_DELTAS],
            });
            const snapshot = (hello.payload as { snapshot?: { presence?: unknown } } | undefined)
              ?.snapshot;
            expect(snapshot?.presence).toEqual(expect.any(Array));
            expect(rosterNode(snapshot?.presence)).toBe(false);
            const reset = await rpcReq(late, "system-presence", { snapshot: true });
            expect(reset.ok, JSON.stringify(reset)).toBe(true);
            const resetPayload = reset.payload as {
              reset: boolean;
              keys: string[];
              presence: unknown[];
            };
            expect(resetPayload.reset).toBe(true);
            expect(resetPayload.keys).not.toContain(hiddenKey);
            expect(resetPayload.keys).toHaveLength(resetPayload.presence.length);
          });
        });
        await vi.waitFor(() => {
          expect(seen.owner).toContainEqual(expect.objectContaining({ nodeId: identity.deviceId }));
          expect(seen.admin).toContainEqual(expect.objectContaining({ nodeId: identity.deviceId }));
        });
        expect((await rpcReq(other, "node.list", {})).ok).toBe(true);
        expect(JSON.stringify(seen.other)).not.toContain(identity.deviceId);
      });
    });
  });
});

test("keeps the personal account on rotated node-token reconnect after a Gateway restart", async () => {
  await closeSharedProxyGateway();
  const { identityPath, identity } = await prepareAutoApproval(READ_WRITE);
  const native = { ...NATIVE_UI_CLIENT, id: GATEWAY_CLIENT_IDS.IOS_APP, platform: "iOS" };
  const headers = trustedProxyHeaders();
  delete headers.origin;
  await withBrowserWs(await sharedProxyPort(), headers, async (operator) => {
    expect(
      (
        await connectReq(operator, {
          skipDefaultAuth: true,
          client: native,
          scopes: READ_WRITE,
          deviceIdentityPath: identityPath,
        })
      ).ok,
    ).toBe(true);
    const pending = await requestDevicePairing({
      deviceId: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      role: "node",
      scopes: [],
    });
    expect(
      (
        await rpcReq(operator, "device.pair.approvePersonal", {
          requestId: pending.request.requestId,
        })
      ).ok,
    ).toBe(true);
  });
  const paired = await getPairedDevice(identity.deviceId);
  const ownerProfileId = paired?.tokens?.node?.person?.profileId;
  expect(ownerProfileId).toEqual(expect.any(String));
  const rotated = await rotateDeviceToken({ deviceId: identity.deviceId, role: "node" });
  if (!rotated.ok) {
    throw new Error(rotated.reason);
  }
  await closeSharedProxyGateway();
  await writeGatewayAuthConfig({ mode: "token" });
  await withBrowserWs(await sharedProxyPort(), {}, async (node) => {
    const connected = await connectReq(node, {
      token: rotated.entry.token,
      client: { ...native, mode: GATEWAY_CLIENT_MODES.NODE },
      role: "node",
      scopes: [],
      deviceIdentityPath: identityPath,
    });
    expect(connected.ok, JSON.stringify(connected)).toBe(true);
    const presence = listSystemPresence().find(
      (entry) => entry.deviceId === identity.deviceId && entry.roles?.includes("node"),
    );
    expect(presence?.user?.id).toBe(ownerProfileId);
    expect(connected).toMatchObject({ payload: { auth: { role: "node", scopes: [] } } });
  });
});

test("keeps another person's personal node out of a non-admin pairing manager's reach", async () => {
  await closeSharedProxyGateway();
  const { identityPath, identity } = await prepareAutoApproval(
    [...READ_WRITE, "operator.pairing"],
    {
      allowUsers: ["operator@example.com", "manager@example.com"],
      roles: {
        default: "member",
        definitions: {
          member: {
            scopes: ["operator.read", "operator.write"],
            agents: "*",
            sessions: { others: "none" },
          },
          manager: {
            scopes: ["operator.read", "operator.pairing"],
            agents: "*",
            sessions: { others: "none" },
          },
        },
      },
    },
  );
  const port = await sharedProxyPort();
  const native = { ...NATIVE_UI_CLIENT, id: GATEWAY_CLIENT_IDS.IOS_APP, platform: "iOS" };
  const headersFor = (user: string) => {
    const headers: Record<string, string> = { ...trustedProxyHeaders(), "x-forwarded-user": user };
    delete headers.origin;
    return headers;
  };
  await withBrowserWs(port, headersFor("operator@example.com"), async (operator) => {
    expect(
      (
        await connectReq(operator, {
          skipDefaultAuth: true,
          client: native,
          scopes: READ_WRITE,
          deviceIdentityPath: identityPath,
        })
      ).ok,
    ).toBe(true);
    const pending = await requestDevicePairing({
      deviceId: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      role: "node",
      scopes: [],
    });
    expect(
      (
        await rpcReq(operator, "device.pair.approvePersonal", {
          requestId: pending.request.requestId,
        })
      ).ok,
    ).toBe(true);
  });
  expect((await getPairedDevice(identity.deviceId))?.tokens?.node?.person?.profileId).toEqual(
    expect.any(String),
  );
  await withBrowserWs(port, headersFor("operator@example.com"), async (node) => {
    await connectReq(node, {
      skipDefaultAuth: true,
      client: { ...native, mode: GATEWAY_CLIENT_MODES.NODE },
      role: "node",
      scopes: [],
      deviceIdentityPath: identityPath,
      commands: ["system.notify"],
    });
  });
  const surface = (await listNodePairing()).pending.find(
    (request) => request.nodeId === identity.deviceId,
  );
  expect(surface).toBeDefined();
  await approveNodePairing(surface!.requestId, {
    callerScopes: ["operator.admin", "operator.pairing", "operator.write"],
  });
  const managerFirst = deviceIdentityPath("manager-first");
  const managerId = loadOrCreateDeviceIdentity({ path: managerFirst }).deviceId;
  const managerProfile = await withBrowserWs(
    port,
    headersFor("manager@example.com"),
    async (ws) => {
      expect(
        (
          await connectReq(ws, {
            skipDefaultAuth: true,
            client: native,
            scopes: READ_WRITE,
            deviceIdentityPath: managerFirst,
          })
        ).ok,
      ).toBe(true);
      return listSystemPresence().find((entry) => entry.deviceId === managerId)?.user?.id;
    },
  );
  expect(managerProfile).toEqual(expect.any(String));
  await setCanonicalUserProfileRole(managerProfile!, "manager");
  await withBrowserWs(port, headersFor("manager@example.com"), async (manager) => {
    const connected = await connectReq(manager, {
      skipDefaultAuth: true,
      client: native,
      scopes: ["operator.read", "operator.pairing"],
      deviceIdentityPath: deviceIdentityPath("manager"),
    });
    expect(connected, JSON.stringify(connected)).toMatchObject({
      ok: true,
      payload: { auth: { scopes: ["operator.pairing", "operator.read"] } },
    });
    const listed = async (method: string) =>
      JSON.stringify((await rpcReq(manager, method, {})).payload).includes(identity.deviceId);
    expect(await listed("node.list")).toBe(false);
    expect(await listed("node.pair.list")).toBe(false);
    expect(await listed("device.pair.list")).toBe(false);
    const denials: string[] = [];
    const stopDenials = onInternalDiagnosticEvent((event) => {
      if (event.type === "security.event" && event.action.startsWith("device.token.")) {
        denials.push(`${event.action}:${event.reason}`);
      }
    });
    try {
      for (const [operation, noun] of [
        ["rotate", "rotation"],
        ["revoke", "revocation"],
      ]) {
        expect(
          await rpcReq(manager, `device.token.${operation}`, {
            deviceId: identity.deviceId,
            role: "node",
          }),
        ).toMatchObject({
          ok: false,
          error: { code: "INVALID_REQUEST", message: `device token ${noun} denied` },
        });
      }
    } finally {
      stopDenials();
    }
    expect(denials).toEqual([
      "device.token.rotation_denied:role-management-requires-admin",
      "device.token.revocation_denied:role-management-requires-admin",
    ]);
    expect((await getPairedDevice(identity.deviceId))?.tokens?.node?.revokedAtMs).toBeUndefined();
    expect(
      await rpcReq(manager, "node.rename", {
        nodeId: identity.deviceId,
        displayName: "Taken over",
      }),
    ).toMatchObject({ ok: false, error: { message: "node rename denied" } });
    await withBrowserWs(port, headersFor("operator@example.com"), async (node) => {
      await connectReq(node, {
        skipDefaultAuth: true,
        client: { ...native, mode: GATEWAY_CLIENT_MODES.NODE },
        role: "node",
        scopes: [],
        deviceIdentityPath: identityPath,
        commands: ["system.notify", "location.get"],
      });
    });
    const widened = (await listNodePairing()).pending.find(
      (request) => request.nodeId === identity.deviceId,
    );
    expect(widened).toBeDefined();
    expect(
      await rpcReq(manager, "node.pair.reject", { requestId: widened!.requestId }),
    ).toMatchObject({ ok: false });
    expect(
      (await listNodePairing()).pending.some((request) => request.requestId === widened!.requestId),
    ).toBe(true);
    const deviceRequest = await requestDevicePairing({
      deviceId: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      role: "operator",
      scopes: ["operator.read", "operator.write", "operator.pairing"],
    });
    for (const [method, message] of [
      ["device.pair.approve", "device pairing approval denied"],
      ["device.pair.reject", "device pairing rejection denied"],
    ] as const) {
      expect(
        await rpcReq(manager, method, { requestId: deviceRequest.request.requestId }),
      ).toMatchObject({ ok: false, error: { message } });
    }
    expect(await getPendingDevicePairing(deviceRequest.request.requestId)).not.toBeNull();
    expect((await rpcReq(manager, "node.pair.remove", { nodeId: identity.deviceId })).ok).toBe(
      false,
    );
    expect((await rpcReq(manager, "device.pair.remove", { deviceId: identity.deviceId })).ok).toBe(
      false,
    );
  });
  const kept = await getPairedDevice(identity.deviceId);
  expect(kept?.tokens?.node?.person?.profileId).toEqual(expect.any(String));
  expect(kept?.tokens?.node?.revokedAtMs).toBeUndefined();
  expect(kept?.nodeSurface?.displayName).not.toBe("Taken over");
});

test("keeps another person's personal device tokens out of a non-admin pairing manager's reach", async () => {
  await closeSharedProxyGateway();
  const { identityPath, identity } = await prepareAutoApproval(
    [...READ_WRITE, "operator.pairing", "operator.admin"],
    {
      allowUsers: ["owner@example.com", "manager@example.com", "admin@example.com"],
      roles: {
        default: "member",
        definitions: {
          member: {
            scopes: ["operator.read", "operator.write"],
            agents: "*",
            sessions: { others: "none" },
          },
          manager: {
            scopes: ["operator.read", "operator.write", "operator.pairing"],
            agents: "*",
            sessions: { others: "none" },
          },
          administrator: { scopes: ["operator.admin"], agents: "*", sessions: { others: "none" } },
        },
      },
    },
  );
  const port = await sharedProxyPort();
  const native = { ...NATIVE_UI_CLIENT, id: GATEWAY_CLIENT_IDS.IOS_APP, platform: "iOS" };
  const headersFor = (user: string) => {
    const headers: Record<string, string> = { ...trustedProxyHeaders(), "x-forwarded-user": user };
    delete headers.origin;
    return headers;
  };
  await withBrowserWs(port, headersFor("owner@example.com"), async (owner) => {
    expect(
      (
        await connectReq(owner, {
          skipDefaultAuth: true,
          client: native,
          scopes: READ_WRITE,
          deviceIdentityPath: identityPath,
        })
      ).ok,
    ).toBe(true);
    const pending = await requestDevicePairing({
      deviceId: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      role: "node",
      scopes: [],
    });
    expect(
      (await rpcReq(owner, "device.pair.approvePersonal", { requestId: pending.request.requestId }))
        .ok,
    ).toBe(true);
  });
  const enrolled = await getPairedDevice(identity.deviceId);
  expect(enrolled?.tokens?.node?.person?.profileId).toEqual(expect.any(String));
  expect(enrolled?.tokens?.operator?.scopes).toEqual(READ_WRITE);
  const operatorToken = enrolled?.tokens?.operator?.token;
  const connectAs = async (user: string, role: string, scopes: string[]) => {
    const first = deviceIdentityPath(`${role}-first`);
    const firstId = loadOrCreateDeviceIdentity({ path: first }).deviceId;
    const profile = await withBrowserWs(port, headersFor(user), async (ws) => {
      expect(
        (
          await connectReq(ws, {
            skipDefaultAuth: true,
            client: native,
            scopes: READ,
            deviceIdentityPath: first,
          })
        ).ok,
      ).toBe(true);
      return listSystemPresence().find((entry) => entry.deviceId === firstId)?.user?.id;
    });
    expect(profile).toEqual(expect.any(String));
    await setCanonicalUserProfileRole(profile!, role);
    const ws = await openWs(port, headersFor(user));
    clientSockets.add(ws);
    expect(
      await connectReq(ws, {
        skipDefaultAuth: true,
        client: native,
        scopes,
        deviceIdentityPath: deviceIdentityPath(role),
      }),
    ).toMatchObject({ ok: true });
    return ws;
  };
  const manager = await connectAs("manager@example.com", "manager", [
    ...READ_WRITE,
    "operator.pairing",
  ]);
  const denials: string[] = [];
  const stopDenials = onInternalDiagnosticEvent((event) => {
    if (event.type === "security.event" && event.action.startsWith("device.token.")) {
      denials.push(`${event.action}:${event.reason}`);
    }
  });
  try {
    expect(
      await rpcReq(manager, "device.token.rotate", {
        deviceId: identity.deviceId,
        role: "operator",
        scopes: READ_WRITE,
      }),
    ).toMatchObject({ ok: false, error: { message: "device token rotation denied" } });
    expect(
      await rpcReq(manager, "device.token.revoke", {
        deviceId: identity.deviceId,
        role: "operator",
      }),
    ).toMatchObject({ ok: false, error: { message: "device token revocation denied" } });
  } finally {
    stopDenials();
  }
  expect(denials).toEqual([
    "device.token.rotation_denied:personal-node-owner-mismatch",
    "device.token.revocation_denied:personal-node-owner-mismatch",
  ]);
  const kept = (await getPairedDevice(identity.deviceId))?.tokens?.operator;
  expect(kept?.token).toBe(operatorToken);
  expect(kept?.revokedAtMs).toBeUndefined();
  const admin = await connectAs("admin@example.com", "administrator", ["operator.admin"]);
  expect(
    await rpcReq(admin, "device.token.rotate", {
      deviceId: identity.deviceId,
      role: "operator",
      scopes: READ_WRITE,
    }),
  ).toMatchObject({ ok: true });
  expect(
    await rpcReq(admin, "device.token.revoke", { deviceId: identity.deviceId, role: "operator" }),
  ).toMatchObject({ ok: true });
  expect((await getPairedDevice(identity.deviceId))?.tokens?.operator?.revokedAtMs).toEqual(
    expect.any(Number),
  );
});

test("gives a personal node's owner no pairing reach over another person's operator grant", async () => {
  await closeSharedProxyGateway();
  const { identityPath, identity } = await prepareAutoApproval(
    [...READ_WRITE, "operator.pairing"],
    {
      allowUsers: ["owner@example.com"],
      roles: {
        default: "member",
        definitions: {
          member: {
            scopes: ["operator.read", "operator.write"],
            agents: "*",
            sessions: { others: "none" },
          },
          manager: {
            scopes: ["operator.read", "operator.pairing"],
            agents: "*",
            sessions: { others: "none" },
          },
        },
      },
    },
  );
  const port = await sharedProxyPort();
  const native = { ...NATIVE_UI_CLIENT, id: GATEWAY_CLIENT_IDS.IOS_APP, platform: "iOS" };
  const headers: Record<string, string> = {
    ...trustedProxyHeaders(),
    "x-forwarded-user": "owner@example.com",
  };
  delete headers.origin;
  await withBrowserWs(port, headers, async (owner) => {
    expect(
      (
        await connectReq(owner, {
          skipDefaultAuth: true,
          client: native,
          scopes: READ_WRITE,
          deviceIdentityPath: identityPath,
        })
      ).ok,
    ).toBe(true);
    const pending = await requestDevicePairing({
      deviceId: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      role: "node",
      scopes: [],
    });
    expect(
      (
        await rpcReq(owner, "device.pair.approvePersonal", {
          requestId: pending.request.requestId,
        })
      ).ok,
    ).toBe(true);
  });
  const ownerProfile = (await getPairedDevice(identity.deviceId))?.tokens?.node?.person?.profileId;
  expect(ownerProfile).toEqual(expect.any(String));
  const control = loadOrCreateDeviceIdentity({ path: deviceIdentityPath("shared-control") });
  for (const role of ["node", "operator"]) {
    const request = await requestDevicePairing({
      deviceId: control.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(control.publicKeyPem),
      role,
      scopes: role === "operator" ? READ : [],
    });
    await approveDevicePairing(request.request.requestId, {
      callerScopes: ["operator.admin", ...READ],
    });
  }
  const bob = await ensureCanonicalUserProfileForEmail("bob@example.com");
  const bobGrant = {
    profileId: bob.id,
    deviceScopes: READ,
    authPolicy: captureGatewayAuthPolicy(loadConfig(), {
      role: "operator",
      authMethod: "trusted-proxy",
      verifiedIdentity: "bob@example.com",
    }),
  };
  const devices = [identity.deviceId, control.deviceId];
  for (const deviceId of devices) {
    expect(
      await ensureDeviceToken({ deviceId, role: "operator", scopes: READ, person: bobGrant }),
    ).not.toBeNull();
  }
  const bobToken = async (deviceId: string) => (await getPairedDevice(deviceId))?.tokens?.operator;
  const enrolled = await getPairedDevice(identity.deviceId);
  expect(enrolled?.tokens?.node?.person).toStrictEqual({ profileId: ownerProfile });
  expect(enrolled?.tokens?.operator?.person?.profileId).toBe(bob.id);
  expect((await getPairedDevice(control.deviceId))?.tokens?.node?.person).toBeUndefined();
  const bobTokenBefore = (await bobToken(identity.deviceId))?.token;

  const mutations = (deviceId: string): Array<[string, Record<string, unknown>]> => [
    ["node.rename", { nodeId: deviceId, displayName: "Renamed" }],
    ["device.pair.rename", { deviceId, label: "Renamed" }],
    ["device.token.rotate", { deviceId, role: "operator", scopes: READ }],
    ["device.token.revoke", { deviceId, role: "operator" }],
    ["node.pair.remove", { nodeId: deviceId }],
    ["device.pair.remove", { deviceId }],
  ];
  await withBrowserWs(port, headers, async (member) => {
    expect(
      (
        await connectReq(member, {
          skipDefaultAuth: true,
          client: native,
          scopes: READ_WRITE,
          deviceIdentityPath: deviceIdentityPath("owner-member"),
        })
      ).ok,
    ).toBe(true);
    for (const [method, params] of mutations(identity.deviceId)) {
      expect(await rpcReq(member, method, params), method).toMatchObject({
        ok: false,
        error: { code: "FORBIDDEN", message: "missing scope: operator.pairing" },
      });
    }
  });
  const afterMember = await bobToken(identity.deviceId);
  expect(afterMember?.token).toBe(bobTokenBefore);
  expect(afterMember?.revokedAtMs).toBeUndefined();
  expect(afterMember?.person?.profileId).toBe(bob.id);

  await setCanonicalUserProfileRole(ownerProfile!, "manager");
  await withBrowserWs(port, headers, async (manager) => {
    expect(
      await connectReq(manager, {
        skipDefaultAuth: true,
        client: native,
        scopes: ["operator.read", "operator.pairing"],
        deviceIdentityPath: deviceIdentityPath("owner-manager"),
      }),
    ).toMatchObject({
      ok: true,
      payload: { auth: { scopes: ["operator.pairing", "operator.read"] } },
    });
    const shared = new Map(mutations(control.deviceId));
    const outcomes: string[] = [];
    for (const [method, params] of mutations(identity.deviceId)) {
      const ownedResult = await rpcReq(manager, method, params);
      const sharedResult = await rpcReq(manager, method, shared.get(method));
      expect(
        { ok: ownedResult.ok, error: ownedResult.error },
        `${method} with node ownership`,
      ).toStrictEqual({ ok: sharedResult.ok, error: sharedResult.error });
      outcomes.push(ownedResult.ok ? "ok" : String(ownedResult.error?.message));
    }
    expect(outcomes).toEqual(["unknown nodeId", "ok", "ok", "ok", "ok", "ok"]);
  });
});

test("keeps a personal node with its owner after the owner's profile is merged", async () => {
  await closeSharedProxyGateway();
  const roles: GatewayConfig["roles"] = {
    default: "member",
    definitions: {
      member: {
        scopes: ["operator.read", "operator.write"],
        agents: "*",
        sessions: { others: "none" },
      },
      admin: { scopes: ["operator.admin"], agents: "*", sessions: { others: "none" } },
    },
  };
  const { identityPath, identity } = await prepareAutoApproval([...READ_WRITE, "operator.admin"], {
    allowUsers: [
      "operator@example.com",
      "second@example.com",
      "admin@example.com",
      "member@example.com",
    ],
    roles,
  });
  const port = await sharedProxyPort();
  const native = { ...NATIVE_UI_CLIENT, id: GATEWAY_CLIENT_IDS.IOS_APP, platform: "iOS" };
  const nodeClient = { ...native, mode: GATEWAY_CLIENT_MODES.NODE };
  const headersFor = (user: string) => {
    const headers: Record<string, string> = { ...trustedProxyHeaders(), "x-forwarded-user": user };
    delete headers.origin;
    return headers;
  };
  const profileOf = async (user: string, scopes: string[]) => {
    const path = deviceIdentityPath(user);
    const deviceId = loadOrCreateDeviceIdentity({ path }).deviceId;
    return withBrowserWs(port, headersFor(user), async (ws) => {
      const connected = await connectReq(ws, {
        skipDefaultAuth: true,
        client: native,
        scopes,
        deviceIdentityPath: path,
      });
      expect(connected.ok, JSON.stringify(connected)).toBe(true);
      const id = listSystemPresence().find((entry) => entry.deviceId === deviceId)?.user?.id;
      expect(id).toEqual(expect.any(String));
      return { id: id!, path };
    });
  };
  await withBrowserWs(port, headersFor("operator@example.com"), async (operator) => {
    expect(
      (
        await connectReq(operator, {
          skipDefaultAuth: true,
          client: native,
          scopes: READ_WRITE,
          deviceIdentityPath: identityPath,
        })
      ).ok,
    ).toBe(true);
    const pending = await requestDevicePairing({
      deviceId: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      role: "node",
      scopes: [],
    });
    expect(
      (
        await rpcReq(operator, "device.pair.approvePersonal", {
          requestId: pending.request.requestId,
        })
      ).ok,
    ).toBe(true);
  });
  const profileA = (await getPairedDevice(identity.deviceId))?.tokens?.node?.person?.profileId;
  expect(profileA).toEqual(expect.any(String));
  const profileB = await profileOf("second@example.com", READ_WRITE);
  const admin = await profileOf("admin@example.com", READ_WRITE);
  await setCanonicalUserProfileRole(admin.id, "admin");
  const observed: Record<string, unknown> = { profileA, profileB: profileB.id };
  const brief = (res: { ok: boolean; error?: unknown; payload?: unknown }) => ({
    ok: res.ok,
    error: res.error,
    auth: (res.payload as { auth?: unknown } | undefined)?.auth,
  });
  await withBrowserWs(port, headersFor("admin@example.com"), async (ws) => {
    expect(
      (
        await connectReq(ws, {
          skipDefaultAuth: true,
          client: native,
          scopes: ["operator.admin"],
          deviceIdentityPath: deviceIdentityPath("admin-after-role"),
        })
      ).ok,
    ).toBe(true);
    observed.merge = brief(
      await rpcReq(ws, "users.merge", {
        sourceProfileId: profileA,
        targetProfileId: profileB.id,
      }),
    );
  });
  observed.storedOwnerAfterMerge = (
    await getPairedDevice(identity.deviceId)
  )?.tokens?.node?.person?.profileId;
  await withBrowserWs(port, headersFor("operator@example.com"), async (operator) => {
    observed.ownerOperatorReconnect = brief(
      await connectReq(operator, {
        skipDefaultAuth: true,
        client: native,
        scopes: READ_WRITE,
        deviceIdentityPath: identityPath,
      }),
    );
    observed.ownerProfileAfterMerge = listSystemPresence().find(
      (entry) => entry.deviceId === identity.deviceId,
    )?.user?.id;
    await withBrowserWs(port, headersFor("operator@example.com"), async (node) => {
      observed.nodeProxyReconnect = brief(
        await connectReq(node, {
          skipDefaultAuth: true,
          client: nodeClient,
          role: "node",
          scopes: [],
          deviceIdentityPath: identityPath,
        }),
      );
      const inventory = await rpcReq<{ nodes: Array<{ nodeId: string }> }>(
        operator,
        "node.list",
        {},
      );
      observed.ownerSeesNode = inventory.payload?.nodes.some(
        (entry) => entry.nodeId === identity.deviceId,
      );
    });
  });
  await withBrowserWs(port, headersFor("second@example.com"), async (operator) => {
    expect(
      (
        await connectReq(operator, {
          skipDefaultAuth: true,
          client: native,
          scopes: READ_WRITE,
          deviceIdentityPath: profileB.path,
        })
      ).ok,
    ).toBe(true);
    const inventory = await rpcReq<{ nodes: Array<{ nodeId: string }> }>(operator, "node.list", {});
    observed.mergedTargetSeesNode = inventory.payload?.nodes.some(
      (entry) => entry.nodeId === identity.deviceId,
    );
  });
  const member = await profileOf("member@example.com", READ_WRITE);
  await withBrowserWs(port, headersFor("member@example.com"), async (operator) => {
    expect(
      (
        await connectReq(operator, {
          skipDefaultAuth: true,
          client: native,
          scopes: READ_WRITE,
          deviceIdentityPath: member.path,
        })
      ).ok,
    ).toBe(true);
    const inventory = await rpcReq<{ nodes: Array<{ nodeId: string }> }>(operator, "node.list", {});
    observed.memberSeesNode = inventory.payload?.nodes.some(
      (entry) => entry.nodeId === identity.deviceId,
    );
  });
  await withBrowserWs(port, headersFor("member@example.com"), async (node) => {
    observed.unrelatedNodeReconnect = brief(
      await connectReq(node, {
        skipDefaultAuth: true,
        client: nodeClient,
        role: "node",
        scopes: [],
        deviceIdentityPath: identityPath,
      }),
    );
  });
  const rotated = await rotateDeviceToken({ deviceId: identity.deviceId, role: "node" });
  observed.rotate = rotated.ok;
  observed.storedOwnerAfterRotate = (
    await getPairedDevice(identity.deviceId)
  )?.tokens?.node?.person?.profileId;
  await closeSharedProxyGateway();
  await writeGatewayAuthConfig({ mode: "token", roles });
  if (rotated.ok) {
    await withBrowserWs(await sharedProxyPort(), {}, async (node) => {
      observed.nodeTokenReconnectAfterRestart = brief(
        await connectReq(node, {
          token: rotated.entry.token,
          client: nodeClient,
          role: "node",
          scopes: [],
          deviceIdentityPath: identityPath,
        }),
      );
      observed.nodePresenceProfileAfterRestart = listSystemPresence().find(
        (entry) => entry.deviceId === identity.deviceId && entry.roles?.includes("node"),
      )?.user?.id;
    });
  }
  expect(observed.merge).toMatchObject({ ok: true });
  expect(observed.storedOwnerAfterMerge).toBe(profileB.id);
  expect(observed.unrelatedNodeReconnect).toMatchObject({
    ok: false,
    error: { message: "personal node belongs to another account" },
  });
  expect(observed.ownerOperatorReconnect).toMatchObject({ ok: true });
  expect(observed.nodeProxyReconnect).toMatchObject({ ok: true });
  expect(observed.memberSeesNode).toBe(false);
  expect(observed.ownerSeesNode).toBe(true);
  expect(observed.mergedTargetSeesNode).toBe(true);
  expect(observed.nodeTokenReconnectAfterRestart).toMatchObject({ ok: true });
  expect(observed.nodePresenceProfileAfterRestart).toBe(profileB.id);
});

async function preparePersonalMergeGateway(users: {
  owner: string;
  others: string[];
  admin: string;
}) {
  await closeSharedProxyGateway();
  const roles: GatewayConfig["roles"] = {
    default: "member",
    definitions: {
      member: {
        scopes: ["operator.read", "operator.write"],
        agents: "*",
        sessions: { others: "none" },
      },
      admin: { scopes: ["operator.admin"], agents: "*", sessions: { others: "none" } },
    },
  };
  const { identityPath, identity } = await prepareAutoApproval([...READ_WRITE, "operator.admin"], {
    allowUsers: [users.owner, ...users.others, users.admin],
    roles,
  });
  const port = await sharedProxyPort();
  const native = { ...NATIVE_UI_CLIENT, id: GATEWAY_CLIENT_IDS.IOS_APP, platform: "iOS" };
  const nodeClient = { ...native, mode: GATEWAY_CLIENT_MODES.NODE };
  const headersFor = (user: string) => {
    const headers: Record<string, string> = { ...trustedProxyHeaders(), "x-forwarded-user": user };
    delete headers.origin;
    return headers;
  };
  const connectAs = (ws: WebSocket, path: string, scopes: string[]) =>
    connectReq(ws, { skipDefaultAuth: true, client: native, scopes, deviceIdentityPath: path });
  const profileOf = async (user: string) => {
    const path = deviceIdentityPath(user);
    const deviceId = loadOrCreateDeviceIdentity({ path }).deviceId;
    const id = await withBrowserWs(port, headersFor(user), async (ws) => {
      expect((await connectAs(ws, path, READ_WRITE)).ok).toBe(true);
      return listSystemPresence().find((entry) => entry.deviceId === deviceId)?.user?.id;
    });
    expect(id).toEqual(expect.any(String));
    return id!;
  };
  await withBrowserWs(port, headersFor(users.owner), async (operator) => {
    expect((await connectAs(operator, identityPath, READ_WRITE)).ok).toBe(true);
    const pending = await requestDevicePairing({
      deviceId: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      role: "node",
      scopes: [],
    });
    expect(
      (
        await rpcReq(operator, "device.pair.approvePersonal", {
          requestId: pending.request.requestId,
        })
      ).ok,
    ).toBe(true);
  });
  await setCanonicalUserProfileRole(await profileOf(users.admin), "admin");
  const storedOwner = async () =>
    (await getPairedDevice(identity.deviceId))?.tokens?.node?.person?.profileId;
  return {
    identity,
    identityPath,
    nodeClient,
    roles,
    storedOwner,
    profileOf,
    merge: (sourceProfileId: string, targetProfileId: string) =>
      withBrowserWs(port, headersFor(users.admin), async (ws) => {
        const path = deviceIdentityPath(`${users.admin}-after-role`);
        expect((await connectAs(ws, path, ["operator.admin"])).ok).toBe(true);
        return rpcReq(ws, "users.merge", { sourceProfileId, targetProfileId });
      }),
    nodeConnect: (user: string, path = identityPath) =>
      withBrowserWs(port, headersFor(user), (ws) =>
        connectReq(ws, {
          skipDefaultAuth: true,
          client: nodeClient,
          role: "node",
          scopes: [],
          deviceIdentityPath: path,
        }),
      ),
    operatorConnect: (user: string) =>
      withBrowserWs(port, headersFor(user), (ws) => connectAs(ws, identityPath, READ_WRITE)),
    seesNode: (user: string) =>
      withBrowserWs(port, headersFor(user), async (ws) => {
        expect((await connectAs(ws, deviceIdentityPath(user), READ_WRITE)).ok).toBe(true);
        const inventory = await rpcReq<{ nodes: Array<{ nodeId: string }> }>(ws, "node.list", {});
        return inventory.payload?.nodes.some((entry) => entry.nodeId === identity.deviceId);
      }),
  };
}

test.each(["trusted-proxy", "token"] as const)(
  "heals a personal node on %s reconnect when the owner rebind after a merge failed",
  async (mode) => {
    const user = (name: string) => `heal-${name}-${mode}@example.com`;
    const [owner, target, member, admin] = [
      user("owner"),
      user("target"),
      user("member"),
      user("admin"),
    ];
    const gateway = await preparePersonalMergeGateway({ owner, others: [target, member], admin });
    const profileA = await gateway.storedOwner();
    const profileB = await gateway.profileOf(target);
    const memberProfile = await gateway.profileOf(member);
    expect(new Set([profileA, profileB, memberProfile]).size).toBe(3);
    const rebind = vi
      .spyOn(devicePairingNode, "rebindPersonalNodeOwners")
      .mockRejectedValueOnce(new Error("injected rebind failure"));
    expect((await gateway.merge(profileA!, profileB)).ok).toBe(true);
    expect(rebind).toHaveBeenCalledTimes(1);
    rebind.mockRestore();
    expect(await gateway.storedOwner()).toBe(profileA);
    expect(await gateway.nodeConnect(member)).toMatchObject({
      ok: false,
      error: { message: "personal node belongs to another account" },
    });
    expect(await gateway.seesNode(member)).toBe(false);
    expect(await gateway.storedOwner()).toBe(profileA);
    if (mode === "trusted-proxy") {
      const readAuthority = profileAuthority.prepareUserProfileRoleAuthority;
      const unavailable = vi
        .spyOn(profileAuthority, "prepareUserProfileRoleAuthority")
        .mockImplementation((...args: Parameters<typeof readAuthority>) =>
          args[0] === profileA
            ? Promise.reject(new Error("injected profile storage failure"))
            : readAuthority(...args),
        );
      try {
        const refused = await gateway.nodeConnect(owner);
        expect(refused, JSON.stringify(refused)).toMatchObject({
          ok: false,
          error: {
            code: "UNAVAILABLE",
            message: expect.stringContaining("Authenticated profile verification is unavailable"),
          },
        });
      } finally {
        unavailable.mockRestore();
      }
      expect(await gateway.storedOwner()).toBe(profileA);
      const failedHeal = vi
        .spyOn(devicePairingNode, "rebindPersonalNodeOwners")
        .mockRejectedValueOnce(new Error("injected heal rebind failure"));
      try {
        const refused = await gateway.nodeConnect(owner);
        expect(refused, JSON.stringify(refused)).toMatchObject({
          ok: false,
          error: {
            code: "UNAVAILABLE",
            message: expect.stringContaining("Authenticated profile verification is unavailable"),
          },
        });
        expect(failedHeal).toHaveBeenCalledTimes(1);
      } finally {
        failedHeal.mockRestore();
      }
      expect(await gateway.storedOwner()).toBe(profileA);
      const healed = await gateway.nodeConnect(owner);
      expect(healed.ok, JSON.stringify(healed)).toBe(true);
      expect(await gateway.seesNode(target)).toBe(true);
    } else {
      const rotated = await rotateDeviceToken({
        deviceId: gateway.identity.deviceId,
        role: "node",
      });
      assert(rotated.ok);
      expect(rotated.entry.person?.profileId).toBe(profileA);
      await closeSharedProxyGateway();
      await writeGatewayAuthConfig({ mode: "token", roles: gateway.roles });
      await withBrowserWs(await sharedProxyPort(), {}, async (node) => {
        const healed = await connectReq(node, {
          token: rotated.entry.token,
          client: gateway.nodeClient,
          role: "node",
          scopes: [],
          deviceIdentityPath: gateway.identityPath,
        });
        expect(healed.ok, JSON.stringify(healed)).toBe(true);
        expect(
          listSystemPresence().find(
            (entry) =>
              entry.deviceId === gateway.identity.deviceId && entry.roles?.includes("node"),
          )?.user?.id,
        ).toBe(profileB);
      });
    }
    expect(await gateway.storedOwner()).toBe(profileB);
    const before = (await getPairedDevice(gateway.identity.deviceId))?.tokens;
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(
        devicePairingNode.rebindPersonalNodeOwners({
          fromProfileIds: [profileA!],
          toProfileId: profileB,
        }),
      ).resolves.toEqual([]);
    }
    expect((await getPairedDevice(gateway.identity.deviceId))?.tokens).toStrictEqual(before);
  },
);

test("moves a personal node of an earlier merged profile when its merge head is merged", async () => {
  const user = (name: string) => `chain-${name}@example.com`;
  const [owner, middle, target, admin] = [
    user("owner"),
    user("middle"),
    user("target"),
    user("admin"),
  ];
  const gateway = await preparePersonalMergeGateway({ owner, others: [middle, target], admin });
  const profileC = await gateway.storedOwner();
  const profileA = await gateway.profileOf(middle);
  const profileB = await gateway.profileOf(target);
  const rebind = vi
    .spyOn(devicePairingNode, "rebindPersonalNodeOwners")
    .mockRejectedValueOnce(new Error("injected rebind failure"));
  expect((await gateway.merge(profileC!, profileA)).ok).toBe(true);
  rebind.mockRestore();
  expect(await gateway.storedOwner()).toBe(profileC);
  expect((await gateway.merge(profileA, profileB)).ok).toBe(true);
  expect(await gateway.storedOwner()).toBe(profileB);
  expect(await gateway.seesNode(target)).toBe(true);
});

test("tells only a personal node connection that it is personal", async () => {
  const owner = "flag-owner@example.com";
  const admin = "flag-admin@example.com";
  const gateway = await preparePersonalMergeGateway({ owner, others: [], admin });
  const helloAuth = (res: { payload?: unknown }) =>
    (res.payload as { auth?: Record<string, unknown> } | undefined)?.auth;
  const personal = await gateway.nodeConnect(owner);
  expect(personal.ok, JSON.stringify(personal)).toBe(true);
  expect(helloAuth(personal)).toMatchObject({ role: "node", personalNode: true });
  expect(JSON.stringify(helloAuth(personal))).not.toContain(
    (await gateway.storedOwner()) ?? "missing-owner",
  );
  const operator = await gateway.operatorConnect(owner);
  expect(operator.ok, JSON.stringify(operator)).toBe(true);
  expect(helloAuth(operator)).toMatchObject({ role: "operator" });
  expect(helloAuth(operator)).not.toHaveProperty("personalNode");
  const sharedPath = deviceIdentityPath("flag-shared-node");
  const shared = loadOrCreateDeviceIdentity({ path: sharedPath });
  const pending = await requestDevicePairing({
    deviceId: shared.deviceId,
    publicKey: publicKeyRawBase64UrlFromPem(shared.publicKeyPem),
    role: "node",
    scopes: [],
  });
  await approveDevicePairing(pending.request.requestId, {
    callerScopes: ["operator.admin", "operator.pairing"],
  });
  expect((await getPairedDevice(shared.deviceId))?.tokens?.node?.person).toBeUndefined();
  const sharedNode = await gateway.nodeConnect(admin, sharedPath);
  expect(sharedNode.ok, JSON.stringify(sharedNode)).toBe(true);
  expect(helloAuth(sharedNode)).toMatchObject({ role: "node" });
  expect(helloAuth(sharedNode)).not.toHaveProperty("personalNode");
});

test("binds first enrollment to the confirming account proving the same device key", async () => {
  await closeSharedProxyGateway();
  const firstUser = "first-enrollment-a@example.com";
  const confirmingUser = "first-enrollment-b@example.com";
  const { identityPath, identity } = await prepareAutoApproval(READ_WRITE, {
    allowUsers: [firstUser, confirmingUser],
    roles: {
      default: "member",
      definitions: {
        member: {
          scopes: ["operator.read", "operator.write"],
          agents: "*",
          sessions: { others: "none" },
        },
      },
    },
  });
  const port = await sharedProxyPort();
  const headers = (user: string) => {
    const result: Record<string, string> = { ...trustedProxyHeaders(), "x-forwarded-user": user };
    delete result.origin;
    return result;
  };
  const nodeConnect = (socket: WebSocket) =>
    connectReq(socket, {
      skipDefaultAuth: true,
      client: { ...NODE_CLIENT, id: GATEWAY_CLIENT_IDS.IOS_APP, platform: "iOS" },
      role: "node",
      scopes: [],
      deviceIdentityPath: identityPath,
    });
  let firstProfile: string | undefined;
  await withBrowserWs(port, headers(firstUser), async (operator) => {
    expect(
      (
        await connectReq(operator, {
          skipDefaultAuth: true,
          client: NATIVE_UI_CLIENT,
          scopes: READ_WRITE,
          deviceIdentityPath: identityPath,
        })
      ).ok,
    ).toBe(true);
    firstProfile = (await getPairedDevice(identity.deviceId))?.tokens?.operator?.person?.profileId;
    await withBrowserWs(port, headers(firstUser), async (node) => {
      expect((await nodeConnect(node)).ok).toBe(false);
    });
  });
  const pending = (await pendingFor(identity.deviceId))[0];
  assert(pending);
  expect((await getPairedDevice(identity.deviceId))?.tokens?.node).toBeUndefined();
  await withBrowserWs(port, headers(confirmingUser), async (operator) => {
    expect(
      (
        await connectReq(operator, {
          skipDefaultAuth: true,
          client: NATIVE_UI_CLIENT,
          scopes: READ_WRITE,
          deviceIdentityPath: identityPath,
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await rpcReq(operator, "device.pair.approvePersonal", {
          requestId: pending.requestId,
        })
      ).ok,
    ).toBe(true);
    const device = await getPairedDevice(identity.deviceId);
    const confirmingProfile = device?.tokens?.operator?.person?.profileId;
    expect(firstProfile).toEqual(expect.any(String));
    expect(confirmingProfile).toEqual(expect.any(String));
    expect(confirmingProfile).not.toBe(firstProfile);
    expect(device?.tokens?.node?.person).toEqual({ profileId: confirmingProfile });
    await withBrowserWs(port, headers(firstUser), async (node) => {
      expect((await nodeConnect(node)).ok).toBe(false);
    });
    await withBrowserWs(port, headers(confirmingUser), async (node) => {
      expect(await nodeConnect(node)).toMatchObject({
        ok: true,
        payload: { auth: { personalNode: true } },
      });
    });
  });
});

function createIosProofIngress(audience: string) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kid = randomUUID();
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claims = {
    iss: "https://example.cloudflareaccess.com",
    aud: [audience],
    type: "app",
    sub: "personal-proof",
    exp: Math.floor(Date.now() / 1000) + 900,
  };
  const payload = `${encode({ alg: "RS256", kid })}.${encode(claims)}`;
  const token = `${payload}.${sign("RSA-SHA256", Buffer.from(payload), privateKey).toString("base64url")}`;
  return {
    token,
    jwks: { keys: [{ ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" }] },
  };
}

async function nativeProofProxy(
  gatewayPort: number,
  ios?: ReturnType<typeof createIosProofIngress>,
) {
  const operatorsBeforeUpgrade: Set<string>[] = [];
  const isAllowed = (request: IncomingMessage) =>
    !ios || request.headers["cf-access-token"] === ios.token;
  const sockets = new Set<Socket>();
  let blocked = false;
  const headersFor = (request: IncomingMessage) => {
    const headers = { ...request.headers };
    if (ios) {
      delete headers["cf-access-token"];
    }
    return {
      ...headers,
      "x-forwarded-user": "operator@example.com",
      "x-forwarded-for": "203.0.113.10",
      "x-forwarded-proto": "https",
    };
  };
  const serve = (request: IncomingMessage, response: ServerResponse) => {
    if (!isAllowed(request)) {
      response.writeHead(403).end();
      return;
    }
    const upstream = httpRequest(
      {
        hostname: "127.0.0.1",
        port: gatewayPort,
        path: request.url,
        method: request.method,
        headers: headersFor(request),
      },
      (reply) => {
        response.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.pipe(response);
      },
    );
    upstream.on("error", () => {
      response.writeHead(502);
      response.end();
    });
    request.pipe(upstream);
  };
  const proxy = ios
    ? createHttpsServer(
        {
          pfx: await readFile("apps/ios/build/TestTLS/GatewayIngressIdentity.p12"),
          passphrase: "fixture",
        },
        serve,
      )
    : createHttpServer(serve);
  proxy.on("connection", (socket) => {
    if (blocked) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  proxy.on("upgrade", (request, socket, head) => {
    if (!isAllowed(request)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    if (ios) {
      const committed = listSystemPresence().flatMap((row) =>
        row.deviceId &&
        row.reason !== "disconnect" &&
        row.roles?.includes("operator") &&
        row.clientId === GATEWAY_CLIENT_IDS.IOS_APP
          ? [row.deviceId]
          : [],
      );
      operatorsBeforeUpgrade.push(new Set(committed));
    }
    const upstream = connectSocket(gatewayPort, "127.0.0.1", () => {
      const headers = Object.entries(headersFor(request))
        .flatMap(([name, value]) =>
          value === undefined
            ? []
            : (Array.isArray(value) ? value : [value]).map((part) => `${name}: ${part}\r\n`),
        )
        .join("");
      upstream.write(`${request.method} ${request.url} HTTP/1.1\r\n${headers}\r\n`);
      if (head.length) {
        upstream.write(head);
      }
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    sockets.add(upstream);
    upstream.once("close", () => {
      sockets.delete(upstream);
      socket.destroy();
    });
    upstream.once("error", () => socket.destroy());
    socket.once("error", () => upstream.destroy());
    socket.once("close", () => upstream.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", () => {
      proxy.off("error", reject);
      resolve();
    });
  });
  const address = proxy.address();
  assert(address && typeof address !== "string");
  return {
    port: address.port,
    assertIosOrder(deviceId: string) {
      assert(operatorsBeforeUpgrade.length >= 2, "expected distinct iPhone role upgrades");
      assert(!operatorsBeforeUpgrade[0]!.has(deviceId), "expected a fresh iPhone operator");
      assert(
        operatorsBeforeUpgrade.slice(1).every((snapshot) => snapshot.has(deviceId)),
        "first iPhone operator hello must precede subsequent iPhone upgrades",
      );
      return {
        signedIngress: true,
        operatorBeforeNode: true,
        upgrades: operatorsBeforeUpgrade.length,
      };
    },
    setBlocked(value: boolean) {
      blocked = value;
      if (blocked) {
        for (const socket of sockets) {
          socket.destroy();
        }
      }
    },
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve, reject) => {
        proxy.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

const nativeProofDirectory = process.env.OPENCLAW_NATIVE_PERSONAL_PROOF_DIR;

test.skipIf(!nativeProofDirectory)(
  "proves personal enrollment through a real native app",
  async () => {
    iosProofStage("case-entered");
    const directory = nodePath.resolve(nativeProofDirectory!);
    const platform = process.env.OPENCLAW_NATIVE_PERSONAL_PLATFORM;
    expect(["android", "ios"]).toContain(platform);
    const before = process.env.OPENCLAW_NATIVE_PERSONAL_EXPECT === "before";
    await closeSharedProxyGateway();
    const { identityPath, identity } = await prepareAutoApproval(READ_WRITE, {
      allowUsers: ["operator@example.com", "other@example.com"],
      roles: {
        default: "member",
        definitions: {
          member: {
            scopes: ["operator.read", "operator.write"],
            agents: "*",
            sessions: { others: "none" },
          },
        },
      },
    });
    const port = await sharedProxyPort();
    iosProofStage("gateway-listening");
    const nonce = process.env.OPENCLAW_NATIVE_PERSONAL_PROOF_NONCE;
    assert(platform !== "ios" || nonce, "missing iPhone proof nonce");
    const ios = platform === "ios" && nonce ? createIosProofIngress(nonce) : undefined;
    const proxy = await nativeProofProxy(port, ios);
    const headers = trustedProxyHeaders();
    delete headers.origin;
    try {
      await withBrowserWs(port, headers, async (owner) => {
        expect(
          (
            await connectReq(owner, {
              skipDefaultAuth: true,
              client: NATIVE_UI_CLIENT,
              scopes: READ_WRITE,
              deviceIdentityPath: identityPath,
            })
          ).ok,
        ).toBe(true);
        const ownSession = await rpcReq<{ key: string }>(owner, "sessions.create", {
          agentId: "main",
          label: "Native personal proof",
        });
        expect(ownSession.ok).toBe(true);
        await withBrowserWs(
          port,
          { ...headers, "x-forwarded-user": "other@example.com" },
          async (other) => {
            expect(
              (
                await connectReq(other, {
                  skipDefaultAuth: true,
                  client: NATIVE_UI_CLIENT,
                  scopes: READ_WRITE,
                  deviceIdentityPath: deviceIdentityPath("native-proof-other"),
                })
              ).ok,
            ).toBe(true);
            const otherSession = await rpcReq<{ key: string }>(other, "sessions.create", {
              agentId: "main",
              label: "Other person's native proof",
            });
            expect(otherSession.ok).toBe(true);
            await mkdir(directory, { recursive: true });
            iosProofStage("sessions-created");
            const metadataParams = { agentId: "main", sessionKey: ownSession.payload!.key };
            const diagnostics = [];
            for (const [method, params] of [
              ["chat.metadata", metadataParams],
              ["chat.metadata", { agentId: "main" }],
              ["models.list", { ...metadataParams, view: "configured", includeDetails: true }],
            ] as const) {
              const response = await rpcReq(owner, method, params);
              diagnostics.push({
                method,
                sessionScoped: "sessionKey" in params,
                ok: response.ok,
                error: response.error,
              });
            }
            await writeFile(
              nodePath.join(directory, "metadata-diagnostics.json"),
              JSON.stringify(diagnostics),
              { flag: "wx" },
            );
            iosProofStage("rpc-preflights-complete");
            const readyFile = nodePath.join(directory, "gateway.json");
            const readyWrite = ios ? readyFile + ".tmp" : readyFile;
            await writeFile(
              readyWrite,
              JSON.stringify({
                port: proxy.port,
                gatewayPort: port,
                ...(ios ? { iosToken: ios.token, iosJwks: ios.jwks } : {}),
                sessionKey: ownSession.payload!.key,
                deniedSessionKey: otherSession.payload!.key,
                platform,
                expected: before ? "manual-pairing" : "personal-enrollment",
              }),
              { flag: "wx", mode: 0o600 },
            );
            if (ios) {
              await rename(readyWrite, readyFile);
              iosProofStage("manifest-renamed");
            }
            let iosOrder: ReturnType<typeof proxy.assertIosOrder> | undefined;
            let pairingRecorded = false;
            let networkBlocked = false;
            let networkRecoveries = 0;
            let nativeResult: Record<string, unknown> | undefined;
            await vi.waitFor(
              async () => {
                const control = await readFile(
                  nodePath.join(directory, "network-control.json"),
                  "utf8",
                ).catch((error: unknown) => {
                  if (error instanceof Error && "code" in error && error.code === "ENOENT") {
                    return undefined;
                  }
                  throw error;
                });
                if (control !== undefined) {
                  const requested = asOptionalRecord(JSON.parse(control))?.blocked;
                  expect(typeof requested).toBe("boolean");
                  if (typeof requested === "boolean" && requested !== networkBlocked) {
                    if (!requested) {
                      networkRecoveries += 1;
                    }
                    networkBlocked = requested;
                    proxy.setBlocked(networkBlocked);
                    await writeFile(
                      nodePath.join(directory, "network-state.json"),
                      JSON.stringify({ blocked: networkBlocked }),
                    );
                  }
                }
                if (!before && !pairingRecorded) {
                  const devices = (await listDevicePairing()).paired.filter(
                    (device) => device.tokens?.node?.person,
                  );
                  if (devices.length === 1) {
                    const phone = devices[0]!;
                    const ownerProfile = (await getPairedDevice(identity.deviceId))?.tokens
                      ?.operator?.person?.profileId;
                    expect(phone.tokens?.node?.person).toEqual({ profileId: ownerProfile });
                    expect(phone.tokens?.operator?.scopes).not.toContain("operator.admin");
                    expect(phone.tokens?.operator?.scopes).not.toContain("operator.pairing");
                    await writeFile(
                      nodePath.join(directory, "pairing-result.json"),
                      JSON.stringify({
                        platform,
                        accountBound: true,
                        nodeId: phone.deviceId,
                        operatorScopes: phone.tokens?.operator?.scopes,
                        stage: "node-role-approved",
                      }),
                      { flag: "wx" },
                    );
                    pairingRecorded = true;
                  }
                }
                nativeResult = asOptionalRecord(
                  JSON.parse(
                    await readFile(nodePath.join(directory, "native-result.json"), "utf8"),
                  ),
                );
                expect(nativeResult).toBeDefined();
              },
              { timeout: 480_000, interval: 250 },
            );
            expect(nativeResult?.outcome).toBe(before ? "manual-pairing" : "personal-enrollment");
            expect(networkBlocked).toBe(false);
            const pairing = await listDevicePairing();
            const personal = pairing.paired.filter((device) => device.tokens?.node?.person);
            if (before) {
              expect(personal).toEqual([]);
              expect(
                pairing.pending.some(
                  (request) => request.role === "node" || request.roles?.includes("node"),
                ),
              ).toBe(true);
            } else {
              expect(personal).toHaveLength(1);
              const phone = personal[0]!;
              if (ios) {
                iosOrder = proxy.assertIosOrder(phone.deviceId);
              }
              const ownerProfile = (await getPairedDevice(identity.deviceId))?.tokens?.operator
                ?.person?.profileId;
              expect(ownerProfile).toEqual(expect.any(String));
              expect(phone.tokens?.node?.person).toEqual({ profileId: ownerProfile });
              expect(phone.tokens?.operator?.person?.profileId).toBe(ownerProfile);
              expect(phone.tokens?.node?.scopes).toEqual([]);
              expect(phone.tokens?.operator?.scopes?.toSorted()).toEqual(READ_WRITE.toSorted());
              expect(
                (await listNodePairing()).pending.some(
                  (request) => request.nodeId === phone.deviceId,
                ),
              ).toBe(true);
              const inventory = await rpcReq<{ nodes: Array<{ nodeId: string }> }>(
                other,
                "node.list",
                {},
              );
              expect(inventory.ok).toBe(true);
              expect(inventory.payload!.nodes.map((node) => node.nodeId)).not.toContain(
                phone.deviceId,
              );
              await vi.waitFor(
                async () => {
                  const history = await rpcReq(owner, "chat.history", {
                    sessionKey: ownSession.payload!.key,
                  });
                  expect(history.ok).toBe(true);
                  const expectedMessages =
                    platform === "ios"
                      ? ["native-personal-ios", "native-personal-ios-explicit"]
                      : ["native-personal-android"];
                  expect(historyUserContents(history.payload).toSorted()).toEqual(
                    expectedMessages.toSorted(),
                  );
                },
                { timeout: 30_000, interval: 250 },
              );
              const deniedHistory = await rpcReq(other, "chat.history", {
                sessionKey: otherSession.payload!.key,
              });
              expect(deniedHistory.ok).toBe(true);
              expect(JSON.stringify(deniedHistory.payload)).not.toContain("native-personal-denied");
            }
            await writeFile(
              nodePath.join(directory, "gateway-result.json"),
              JSON.stringify({
                outcome: before ? "baseline-reproduced" : "verified",
                platform,
                accountBound: !before,
                capabilityConsentPending: !before,
                ...(networkRecoveries ? { networkRecoveries } : {}),
                ...(iosOrder ? { iosOrder } : {}),
              }),
              { flag: "wx" },
            );
          },
        );
      });
    } finally {
      await proxy.close();
    }
  },
  540_000,
);
