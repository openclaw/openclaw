import { setImmediate as nextTurn } from "node:timers/promises";
// WebSocket message-handler health tests cover post-connect startup-unavailable and health-gated dispatch.
import { expectDefined } from "@openclaw/normalization-core";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { buildDeviceAuthPayload } from "../../../../packages/gateway-client/src/device-auth.js";
import { ConnectErrorDetailCodes } from "../../../../packages/gateway-protocol/src/connect-error-details.js";
import {
  ErrorCodes,
  validateUpdateStatusParams,
  type ConnectParams,
} from "../../../../packages/gateway-protocol/src/index.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { captureSecurityEvents } from "../../../agents/test-helpers/security-events.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import {
  loadOrCreateDeviceIdentity,
  publicKeyRawBase64UrlFromPem,
  signDevicePayload,
} from "../../../infra/device-identity.js";
import { approveDevicePairing } from "../../../infra/device-pairing-approval.js";
import { ensureDeviceToken } from "../../../infra/device-pairing-tokens.js";
import { requestDevicePairing } from "../../../infra/device-pairing.js";
import { resetDiagnosticEventsForTest } from "../../../infra/diagnostic-events.js";
import { tryBeginGatewaySuspendAdmission } from "../../../process/gateway-work-admission.js";
import { prepareUserProfileCatalog } from "../../../state/user-profile-list.js";
import { ensureCanonicalGatewayOwnerProfile } from "../../../state/user-profile-writes.js";
import {
  linkEmail,
  setAvatar,
  setDisplayName,
  syncGitHubIdentity,
} from "../../../state/user-profile-writes.worker.js";
import {
  ensureProfileForEmail,
  ensureProfileForTailscaleIdentity,
} from "../../../state/user-profiles.js";
import { observeMainThreadSql } from "../../../test-utils/main-thread-sql-spies.test-support.js";
import {
  createOpenClawTestState,
  withOpenClawTestState,
} from "../../../test-utils/openclaw-test-state.js";
import type { AuthRateLimiter } from "../../auth-rate-limit.js";
import { gitHubPublicApi } from "../../github-public-api.js";
import type { HealthSummary } from "../../health/types.js";
import { getOperatorApprovalRuntimeToken } from "../../operator-approval-runtime-token.js";
import { prepareGatewayOperatorRunAuthority } from "../../operator-run-authority.js";
import {
  HEALTH_REFRESH_INTERVAL_MS,
  MAX_PREAUTH_PAYLOAD_BYTES,
  MAX_QUEUED_GATEWAY_PREAUTH_FRAMES,
} from "../../server-constants.js";
import { handleGatewayRequest } from "../../server-methods.js";
import { healthHandlers } from "../../server-methods/health.js";
import type { GatewayRequestContext } from "../../server-methods/types.js";
import {
  enforceSharedGatewaySessionGenerationForConfigWrite,
  SharedGatewaySessionGenerationState,
} from "../../server-shared-auth-generation.js";
import * as wsLog from "../../ws-log.js";
import { createGatewaySnapshotFixture } from "../health-state.test-support.js";
import { createGatewayWsTestLogger as createLogger } from "../ws-connection.test-helpers.js";
import { disconnectDisallowedGatewayPolicyClients } from "../ws-origin-policy.js";
import { resolveSharedGatewaySessionGeneration } from "../ws-shared-generation.js";
import type { GatewayWsClient } from "../ws-types.js";
import {
  expectAuthenticatedOwnerReconnect,
  expectEphemeralOwnerConnect,
} from "./message-handler.owner-reconnect.test-support.js";
import {
  attachGatewayHarness,
  BACKEND_CONNECT_PARAMS,
  cleanupGatewayHarnesses,
  connectTrustedProxyUser,
  createGatewayHarnessGate,
  createCloseMock,
  createConnectedTestClient,
  createHealthSummary,
  createSetCloseCauseMock,
  createTestAgentRuntimeIdentityLease,
  DEVICE_TOKEN_MUTATION_PARAMS,
  expectIdentityScopeAudit,
  IDENTITY_SCOPE_AUDIT_CASES,
  localUserIngressFor,
  useGatewayTestConfig,
  waitForFast,
  withGatewayTestState,
  type CloseGatewayConnection,
} from "./message-handler.post-connect-health.test-support.js";

const TEST_CONNECT_PARAMS = {
  ...BACKEND_CONNECT_PARAMS,
  client: { id: "test", version: "dev", platform: "test", mode: "test" },
};

const REMOTE_BACKEND_OPTIONS = {
  requestHost: "gateway.example.com:18789",
  remoteAddr: "203.0.113.50",
  resolvedAuth: { mode: "token", token: "gateway-token", allowTailscale: false },
} as const;

const {
  commitPresenceMock,
  buildGatewaySnapshotMock,
  getHealthCacheMock,
  getHealthVersionMock,
  loadConfigMock,
  createAuthenticatedGitHubIdentitySyncMock,
  adoptTailscaleProfileAvatarMock,
  ensureProfileForEmailMock,
  ensureGatewayOwnerProfileMock,
  prepareGatewayNodeConnectMock,
  prewarmGatewaySessionHistoryMock,
  resolveConnectAuthStateMock,
  resolveHostAccountNameMock,
  upsertPresenceMock,
} = vi.hoisted(() => ({
  commitPresenceMock: vi.fn(),
  buildGatewaySnapshotMock: vi.fn(() => createGatewaySnapshotFixture()),
  getHealthCacheMock: vi.fn(() => null),
  getHealthVersionMock: vi.fn(() => 1),
  loadConfigMock: vi.fn(() => ({
    gateway: {
      auth: { mode: "none" },
      controlUi: {
        allowedOrigins: ["http://127.0.0.1:19001"],
      },
    },
  })),
  createAuthenticatedGitHubIdentitySyncMock: vi.fn(),
  adoptTailscaleProfileAvatarMock: vi.fn(),
  ensureProfileForEmailMock: vi.fn(),
  ensureGatewayOwnerProfileMock: vi.fn(),
  prepareGatewayNodeConnectMock: vi.fn(),
  prewarmGatewaySessionHistoryMock: vi.fn(async () => {}),
  resolveConnectAuthStateMock: vi.fn(),
  resolveHostAccountNameMock: vi.fn(async () => "Gateway Person"),
  upsertPresenceMock: vi.fn(),
}));

vi.mock("../../../state/user-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../state/user-profiles.js")>();
  adoptTailscaleProfileAvatarMock.mockImplementation(actual.adoptTailscaleProfileAvatar);
  return {
    ...actual,
    adoptTailscaleProfileAvatar: adoptTailscaleProfileAvatarMock,
  };
});

vi.mock("../../../state/user-profile-writes.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../state/user-profile-writes.js")>();
  ensureProfileForEmailMock.mockImplementation(actual.ensureCanonicalUserProfileForEmail);
  ensureGatewayOwnerProfileMock.mockImplementation(actual.ensureCanonicalGatewayOwnerProfile);
  return {
    ...actual,
    ensureCanonicalUserProfileForEmail: ensureProfileForEmailMock,
    ensureCanonicalGatewayOwnerProfile: ensureGatewayOwnerProfileMock,
  };
});

vi.mock("../../../infra/host-account-name.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../infra/host-account-name.js")>()),
  resolveHostAccountName: resolveHostAccountNameMock,
}));

// mock-isolation: Keep remote enrichment synthetic while native connection admission stays real.
vi.mock("../../github-user-identity.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../github-user-identity.js")>()),
  createAuthenticatedGitHubIdentitySync: createAuthenticatedGitHubIdentitySyncMock,
}));

vi.mock("./auth-context.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auth-context.js")>();
  resolveConnectAuthStateMock.mockImplementation(actual.resolveConnectAuthState);
  return { ...actual, resolveConnectAuthState: resolveConnectAuthStateMock };
});

vi.mock("./connect-node-session.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./connect-node-session.js")>();
  prepareGatewayNodeConnectMock.mockImplementation(actual.prepareGatewayNodeConnect);
  return { ...actual, prepareGatewayNodeConnect: prepareGatewayNodeConnectMock };
});

vi.mock("../../server-history-prewarm.js", () => ({
  prewarmGatewaySessionHistory: prewarmGatewaySessionHistoryMock,
}));

vi.mock("../../../config/config.js", () => ({
  getRuntimeConfig: loadConfigMock,
  loadConfig: loadConfigMock,
}));

vi.mock("../../../config/io.js", () => ({
  getRuntimeConfig: loadConfigMock,
}));
vi.mock("../../../config/runtime-snapshot.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../config/runtime-snapshot.js")>()),
  readRuntimeConfig: loadConfigMock,
}));
vi.mock("../../../infra/system-presence.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../infra/system-presence.js")>()),
  commitPresence: commitPresenceMock,
  upsertPresence: upsertPresenceMock,
  listSystemPresence: vi.fn(() => []),
}));

vi.mock("../../server-methods.js", () => ({
  handleGatewayRequest: vi.fn(),
}));

vi.mock("../health-state.js", () => ({
  buildGatewaySnapshot: buildGatewaySnapshotMock,
  getHealthCache: getHealthCacheMock,
  getHealthVersion: getHealthVersionMock,
}));

beforeEach(() => {
  loadConfigMock.mockReset();
});

describe("attachGatewayWsMessageHandler post-connect health refresh", () => {
  beforeEach(async () => {
    const state = await createOpenClawTestState({
      label: "post-connect-health",
      prepareProfileCatalog: true,
    });
    onTestFinished(async () => {
      await cleanupGatewayHarnesses();
      await state.cleanup();
    });
  });

  beforeEach(() => {
    resetDiagnosticEventsForTest();
    vi.clearAllMocks();
    createAuthenticatedGitHubIdentitySyncMock.mockImplementation(
      (params: {
        authResult: { method?: string; tailscaleIdentity?: { login: string } };
        authConfig?: { trustedProxy?: { userHeader?: string; requiredHeaders?: string[] } };
      }) => {
        const tailscaleGitHub = params.authResult.tailscaleIdentity?.login.endsWith("@github");
        const trustedProxy = params.authConfig?.trustedProxy;
        const cloudflareAccess =
          params.authResult.method === "trusted-proxy" &&
          trustedProxy?.userHeader?.toLowerCase() === "cf-access-authenticated-user-email" &&
          trustedProxy.requiredHeaders?.some(
            (header) => header.toLowerCase() === "cf-access-jwt-assertion",
          );
        if (!tailscaleGitHub && !cloudflareAccess) {
          return undefined;
        }
        return vi.fn(async () => {
          const profile = params.authResult.tailscaleIdentity
            ? ensureProfileForTailscaleIdentity(params.authResult.tailscaleIdentity)
            : await ensureProfileForEmailMock("authenticated@example.test");
          return { profileId: profile.id, updatedAt: profile.updatedAt };
        });
      },
    );
  });

  it("attributes ephemeral backend connections in the normal journal", async () => {
    const mode = "backend";
    const harness = attachGatewayHarness({
      connId: `conn-${mode}`,
      connectNonce: `nonce-${mode}`,
    });
    harness.sendConnect("connect", {
      ...BACKEND_CONNECT_PARAMS,
      client: { ...BACKEND_CONNECT_PARAMS.client, mode, displayName: "synthetic-poller" },
    });
    await harness.runWhenIdle();
    expect(harness.frames).toContainEqual(expect.objectContaining({ id: "connect", ok: true }));
    const connections = harness.logWsControl.info.mock.calls
      .map(([message]) => message)
      .filter((message) => message.startsWith("client connected "));
    expect(connections).toHaveLength(1);
    expect(connections[0]).toContain(`conn=conn-${mode}`);
    expect(connections[0]).toContain("client=gateway-client name=synthetic-poller");
    expect(connections[0]).toContain(`mode=${mode} role=operator`);
  });

  it("prewarms cold session history for an admitted operator without delaying hello", async () => {
    const prewarm = createGatewayHarnessGate();
    const prewarmStarted = createGatewayHarnessGate();
    const helloSent = createGatewayHarnessGate();
    prewarmGatewaySessionHistoryMock.mockImplementationOnce(() => {
      prewarmStarted.resolve();
      return prewarm.promise;
    });
    const harness = connectTrustedProxyUser(loadConfigMock, "history-prewarm");
    harness.socketSend.mockImplementation((_payload, callback) => {
      callback?.();
      helloSent.resolve();
    });
    try {
      await harness.whenAttached;
      await Promise.all([prewarmStarted.promise, helloSent.promise]);
      expect(prewarmGatewaySessionHistoryMock).toHaveBeenCalledWith(
        loadConfigMock(),
        expect.objectContaining({ isCancelled: expect.any(Function) }),
      );
      expect(JSON.parse(harness.socketSend.mock.calls[0]![0])).toMatchObject({
        ok: true,
        payload: { type: "hello-ok" },
      });
    } finally {
      prewarm.resolve();
    }
  });

  it("keeps one editable owner profile across shared-secret and device-token reconnects", async () => {
    await withGatewayTestState({ label: "gateway-owner-reconnect" }, async () => {
      let profileId: string | undefined;
      let releaseCatalog = () => {};
      try {
        for (const authMethod of ["token", "password", "device-token", "none"] as const) {
          let device: ConnectParams["device"];
          let auth: ConnectParams["auth"];
          if (authMethod === "device-token") {
            const identity = loadOrCreateDeviceIdentity();
            const publicKey = publicKeyRawBase64UrlFromPem(identity.publicKeyPem);
            const pairing = await requestDevicePairing({
              deviceId: identity.deviceId,
              publicKey,
              role: "operator",
              scopes: ["operator.read"],
              clientId: TEST_CONNECT_PARAMS.client.id,
              clientMode: TEST_CONNECT_PARAMS.client.mode,
              platform: TEST_CONNECT_PARAMS.client.platform,
            });
            expect(
              (
                await approveDevicePairing(pairing.request.requestId, {
                  callerScopes: ["operator.admin"],
                })
              )?.status,
            ).toBe("approved");
            const token = expectDefined(
              await ensureDeviceToken({
                deviceId: identity.deviceId,
                role: "operator",
                scopes: ["operator.read"],
              }),
              "paired owner token",
            );
            const signedAt = Date.now();
            const nonce = `nonce-${authMethod}`;
            device = {
              id: identity.deviceId,
              publicKey,
              signature: signDevicePayload(
                identity.privateKeyPem,
                buildDeviceAuthPayload({
                  deviceId: identity.deviceId,
                  clientId: TEST_CONNECT_PARAMS.client.id,
                  clientMode: TEST_CONNECT_PARAMS.client.mode,
                  role: "operator",
                  scopes: ["operator.read"],
                  signedAtMs: signedAt,
                  token: token.token,
                  nonce,
                }),
              ),
              signedAt,
              nonce,
            };
            auth = { deviceToken: token.token };
          } else {
            resolveConnectAuthStateMock.mockResolvedValueOnce({
              authResult: { ok: true, method: authMethod },
              authOk: true,
              authMethod,
              sharedAuthOk: true,
            });
          }
          const harness = attachGatewayHarness({
            connId: `owner-${authMethod}`,
            connectNonce: `nonce-${authMethod}`,
            ...(authMethod === "device-token"
              ? {
                  resolvedAuth: { mode: "token", token: "owner-fixture", allowTailscale: false },
                }
              : {}),
          });
          harness.sendConnect(`connect-${authMethod}`, {
            ...TEST_CONNECT_PARAMS,
            scopes: ["operator.read"],
            caps: [],
            device,
            auth,
          });
          await harness.whenAttached;
          const resolvedProfileId = expectAuthenticatedOwnerReconnect(harness.client, {
            authMethod,
            previousProfileId: profileId,
            registeredProfileId: harness.registeredProfileId,
          });
          expect(resolveHostAccountNameMock).toHaveBeenCalledTimes(1);
          if (!profileId) {
            releaseCatalog = (await prepareUserProfileCatalog()).release;
            setDisplayName(resolvedProfileId, "Saved Owner");
          }
          profileId = resolvedProfileId;
          expect(upsertPresenceMock).toHaveBeenCalledWith(
            `owner-${authMethod}`,
            expect.objectContaining({
              user: expect.objectContaining({
                id: profileId,
                identity: { type: "profile", id: profileId },
              }),
            }),
            { pending: true },
          );
        }
      } finally {
        releaseCatalog();
      }
    });
  });

  it.each(["password", "none"] as const)(
    "limits owner attribution to shared-secret %s access when roles are configured",
    async (authMethod) => {
      await withGatewayTestState({ label: "gateway-owner-role-gate" }, async () => {
        useGatewayTestConfig(loadConfigMock, () => ({
          gateway: {
            auth: { mode: "none" },
            roles: {
              default: "reader",
              definitions: {
                reader: {
                  sessions: { others: "view" as const },
                  agents: "*" as const,
                  scopes: ["operator.read" as const],
                },
              },
            },
            controlUi: { allowedOrigins: ["http://127.0.0.1:19001"] },
          },
        }));
        resolveConnectAuthStateMock.mockResolvedValueOnce({
          authResult: { ok: true, method: authMethod },
          authOk: true,
          authMethod,
          sharedAuthOk: true,
        });
        const harness = attachGatewayHarness({
          connId: `roles-${authMethod}`,
          connectNonce: `roles-${authMethod}`,
        });
        harness.sendConnect("connect", {
          ...TEST_CONNECT_PARAMS,
          auth: { token: "owner-fixture" },
          scopes: ["operator.read", "operator.admin"],
          caps: [],
        });
        const owner = authMethod === "password";
        if (!owner) {
          await waitForFast(() =>
            expect(harness.frames).toContainEqual(
              expect.objectContaining({
                ok: false,
                error: expect.objectContaining({
                  details: expect.objectContaining({
                    code: ConnectErrorDetailCodes.AUTH_VERIFIED_USER_REQUIRED,
                  }),
                }),
              }),
            ),
          );
          expect(harness.client).toBeNull();
          expect(ensureGatewayOwnerProfileMock).not.toHaveBeenCalled();
          return;
        }
        await harness.whenAttached;
        const client = harness.client as {
          authenticatedUserId?: string;
          authenticatedUserProfile?: unknown;
          connect: { scopes: string[] };
          internal?: { operatorRoleActor?: unknown };
        };
        expect(client.authenticatedUserId).toBeUndefined();
        expect(Boolean(client.authenticatedUserProfile)).toBe(owner);
        expect(client.connect.scopes).toEqual([]);
        expect(client.internal?.operatorRoleActor).toEqual(owner ? { kind: "system" } : undefined);
      });
    },
  );

  it.each([
    ["cli", "token"],
    ["backend", "token"],
    ["probe", "token"],
    ["probe", "none"],
  ] as const)(
    "keeps %s admission and identity independent of presence (auth: %s)",
    async (mode, authMethod) => {
      await withOpenClawTestState(
        { label: "gateway-owner-ephemeral", prepareProfileCatalog: true },
        async () => {
          await expectEphemeralOwnerConnect(mode, authMethod);
          expect(upsertPresenceMock).not.toHaveBeenCalled();
          expect(prewarmGatewaySessionHistoryMock).not.toHaveBeenCalled();
        },
      );
    },
  );

  it("retains the watchdog through registration and holds pipelined frames until hello completion", async () => {
    const close = createCloseMock();
    const clearHandshakeTimer = vi.fn();
    const harness = attachGatewayHarness({
      connId: "conn-registered-hello-pending",
      connectNonce: "nonce-registered-hello-pending",
      deferSocketSend: true,
      close,
      clearHandshakeTimer,
    });

    try {
      harness.sendConnect("connect-before-registered-burst", BACKEND_CONNECT_PARAMS);
      for (let index = 0; index < MAX_QUEUED_GATEWAY_PREAUTH_FRAMES - 1; index += 1) {
        harness.sendRequest(`registered-request-${index}`, "status.summary");
      }

      await waitForFast(() => {
        expect(harness.setClient).toHaveBeenCalledOnce();
        expect(harness.socketSend).toHaveBeenCalledOnce();
      });
      expect(clearHandshakeTimer).toHaveBeenCalledOnce();
      expect(harness.handoffAuthenticatedReceive).toHaveBeenCalledOnce();
      expect(harness.setClient.mock.invocationCallOrder[0]).toBeLessThan(
        clearHandshakeTimer.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
      );
      expect(clearHandshakeTimer.mock.invocationCallOrder[0]).toBeLessThan(
        harness.handoffAuthenticatedReceive.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
      );
      expect(handleGatewayRequest).not.toHaveBeenCalled();

      harness.finishSocketSend();
      await waitForFast(() => {
        expect(handleGatewayRequest).toHaveBeenCalledTimes(MAX_QUEUED_GATEWAY_PREAUTH_FRAMES - 1);
      });
      expect(vi.mocked(handleGatewayRequest).mock.calls.map(([options]) => options.req.id)).toEqual(
        Array.from(
          { length: MAX_QUEUED_GATEWAY_PREAUTH_FRAMES - 1 },
          (_, index) => `registered-request-${index}`,
        ),
      );
      expect(close).not.toHaveBeenCalled();
    } finally {
      harness.finishSocketSend();
    }
  });

  it("keeps an admitted socket usable after hello snapshot construction fails", async () => {
    await withGatewayTestState({ label: "snapshot-failure-update-status" }, async () => {
      const { createGatewayUpdateLifecycle } =
        await import("../../../infra/update-check-lifecycle.js");
      const { createTestGatewayScheduler } =
        await import("../../../test-utils/gateway-scheduler-clock.js");
      const scheduler = createTestGatewayScheduler();
      const lifecycle = createGatewayUpdateLifecycle(scheduler);
      try {
        const close = createCloseMock();
        const harness = attachGatewayHarness({
          connId: "conn-failed-snapshot",
          connectNonce: "nonce-failed-snapshot",
          close,
        });
        buildGatewaySnapshotMock.mockImplementationOnce(() => {
          throw new Error("Session row facts require worker reconciliation");
        });
        const { updateStatusHandlers } = await import("../../server-methods/update-status.js");
        vi.mocked(handleGatewayRequest).mockImplementationOnce(async (options) => {
          const params = options.req.params;
          if (!validateUpdateStatusParams(params)) {
            throw new Error("Invalid update.status fixture params");
          }
          await updateStatusHandlers["update.status"]!({
            ...options,
            params,
            context: {
              ...options.context,
              getRuntimeConfig: () => ({ update: { channel: "stable" } }),
            },
          });
        });

        harness.sendConnect("connect", BACKEND_CONNECT_PARAMS);
        harness.sendRequest("update-after-snapshot", "update.status");
        await harness.runWhenIdle();

        expect(close).not.toHaveBeenCalled();
        expect(harness.frames).toContainEqual(
          expect.objectContaining({
            id: "connect",
            ok: false,
            error: expect.objectContaining({ code: ErrorCodes.UNAVAILABLE }),
          }),
        );
        expect(harness.frames).toContainEqual(
          expect.objectContaining({ id: "update-after-snapshot", ok: true }),
        );
        expect(harness.logGateway.error).toHaveBeenCalledWith(
          expect.stringContaining("Session row facts require worker reconciliation"),
        );
      } finally {
        await lifecycle.stop();
        await scheduler.stop();
      }
    });
  });

  it("returns a connect preparation error and allows a fresh connect on the same socket", async () => {
    const close = createCloseMock();
    const harness = attachGatewayHarness({
      connId: "conn-failed-preparation",
      connectNonce: "nonce-failed-preparation",
      close,
    });
    prepareGatewayNodeConnectMock.mockRejectedValueOnce(new Error("synthetic preparation failure"));
    harness.sendConnect("failed-connect", BACKEND_CONNECT_PARAMS);
    await harness.runWhenIdle();
    expect(close).not.toHaveBeenCalled();
    expect(harness.client).toBeNull();
    expect(harness.frames).toContainEqual(
      expect.objectContaining({
        id: "failed-connect",
        ok: false,
        error: expect.objectContaining({ code: ErrorCodes.UNAVAILABLE }),
      }),
    );
    harness.sendConnect("retry-connect", BACKEND_CONNECT_PARAMS);
    await harness.runWhenIdle();
    expect(harness.frames).toContainEqual(
      expect.objectContaining({
        id: "retry-connect",
        ok: true,
        payload: expect.objectContaining({ type: "hello-ok" }),
      }),
    );
    expect(close).not.toHaveBeenCalled();
  });

  it("closes with an explicit transport failure when hello delivery fails", async () => {
    const close = createCloseMock();
    const harness = attachGatewayHarness({
      connId: "conn-failed-hello-write",
      connectNonce: "nonce-failed-hello-write",
      close,
    });
    harness.socketSend.mockImplementationOnce((_payload, callback) =>
      callback?.(new Error("synthetic hello delivery failure")),
    );
    harness.sendConnect("connect", BACKEND_CONNECT_PARAMS);
    harness.sendRequest("queued", "update.status");
    await harness.runWhenIdle();

    expect(close).toHaveBeenCalledWith(1011, "gateway hello delivery failed");
    expect(handleGatewayRequest).not.toHaveBeenCalled();
  });

  it("returns a handler error and serves the next operator request on the same socket", async () => {
    const close = createCloseMock();
    const harness = attachGatewayHarness({
      connId: "conn-failed-handler",
      connectNonce: "nonce-failed-handler",
      close,
    });
    vi.mocked(handleGatewayRequest)
      .mockImplementationOnce(async () => {
        throw new Error("synthetic request failure");
      })
      .mockImplementationOnce(async ({ respond }) => {
        respond(true, { available: true });
      });
    harness.sendConnect("connect", BACKEND_CONNECT_PARAMS);
    await harness.runWhenIdle();
    harness.sendRequest("failed", "sessions.list");
    await harness.runWhenIdle();
    harness.sendRequest("update-after-handler", "update.status");
    await harness.runWhenIdle();

    expect(close).not.toHaveBeenCalled();
    expect(harness.frames).toContainEqual(
      expect.objectContaining({
        id: "failed",
        ok: false,
        error: expect.objectContaining({ code: ErrorCodes.UNAVAILABLE }),
      }),
    );
    expect(harness.frames).toContainEqual(
      expect.objectContaining({ id: "update-after-handler", ok: true }),
    );
  });

  it.each(["commit", "publication", "health"] as const)(
    "keeps hello successful after a post-connect %s failure",
    async (step) => {
      await withGatewayTestState({ label: `post-connect-${step}-failure` }, async () => {
        const close = createCloseMock();
        const failure = () => {
          throw new Error(`synthetic ${step} failure`);
        };
        if (step === "commit") {
          commitPresenceMock.mockImplementationOnce(failure);
        }
        resolveConnectAuthStateMock.mockResolvedValueOnce({
          authResult: { ok: true, method: "token" },
          authOk: true,
          authMethod: "token",
          sharedAuthOk: true,
        });
        const harness = attachGatewayHarness({
          connId: `conn-failed-${step}`,
          connectNonce: `nonce-failed-${step}`,
          close,
          ...(step === "publication" ? { publishPresence: failure } : {}),
          ...(step === "health" ? { refreshHealthSnapshot: vi.fn(failure) } : {}),
        });
        harness.sendConnect("connect", TEST_CONNECT_PARAMS);
        await harness.runWhenIdle();
        expect(close).not.toHaveBeenCalled();
        expect(JSON.parse(harness.socketSend.mock.calls[0]![0])).toMatchObject({
          id: "connect",
          ok: true,
          payload: { type: "hello-ok" },
        });
        expect(
          harness.send.mock.calls.filter(([frame]) => (frame as { id?: string }).id === "connect"),
        ).toEqual([]);
        expect(
          [...harness.logGateway.error.mock.calls, ...harness.logGateway.warn.mock.calls]
            .map(([message]) => message)
            .join(" "),
        ).toContain(`synthetic ${step} failure`);
        vi.mocked(handleGatewayRequest).mockImplementationOnce(async ({ respond }) => {
          respond(true, {});
        });
        harness.sendRequest("after-post-connect", "update.status");
        await harness.runWhenIdle();
        expect(harness.frames).toContainEqual(
          expect.objectContaining({
            id: "after-post-connect",
            ok: true,
          }),
        );
      });
    },
  );

  it("closes malformed JSON explicitly on an authenticated connection", async () => {
    const close = createCloseMock();
    const setCloseCause = createSetCloseCauseMock();
    const websocketLog = vi.spyOn(wsLog, "logWs");
    onTestFinished(() => websocketLog.mockRestore());
    const harness = attachGatewayHarness({
      connId: "conn-malformed-json",
      connectNonce: "nonce-malformed-json",
      close,
      setCloseCause,
    });
    harness.sendConnect("connect", BACKEND_CONNECT_PARAMS);
    await harness.runWhenIdle();
    websocketLog.mockClear();
    harness.logGateway.error.mockClear();
    const marker = "PRIVATE_JSON_FRAME";
    harness.sendMessage(marker);
    await harness.runWhenIdle();
    expect(close).toHaveBeenCalledWith(1007, "invalid JSON");
    expect(harness.logGateway.error).toHaveBeenCalledWith("parse error: invalid JSON");
    expect(setCloseCause).toHaveBeenCalledWith("parse-error", { error: "invalid JSON" });
    expect(websocketLog).toHaveBeenCalledWith("out", "parse-error", {
      connId: "conn-malformed-json",
      error: "invalid JSON",
    });
    expect(
      JSON.stringify([
        harness.logGateway.error.mock.calls,
        websocketLog.mock.calls,
        setCloseCause.mock.calls,
      ]),
    ).not.toContain(marker);
  });

  it.each(["bytes", "count"] as const)(
    "rejects queued handshake %s overflow before registration",
    async (limit) => {
      let closed = false;
      const close = vi.fn<CloseGatewayConnection>(() => {
        closed = true;
      });
      const setCloseCause = createSetCloseCauseMock();
      const refreshHealthSnapshot = vi.fn(async () => createHealthSummary());
      const harness = attachGatewayHarness({
        connId: "handshake-overflow",
        connectNonce: "handshake-overflow",
        close,
        isClosed: () => closed,
        setCloseCause,
        refreshHealthSnapshot,
      });
      harness.sendConnect("connect", BACKEND_CONNECT_PARAMS);
      if (limit === "bytes") {
        harness.sendConnect("oversized", {
          ...BACKEND_CONNECT_PARAMS,
          pathEnv: "x".repeat(MAX_PREAUTH_PAYLOAD_BYTES + 1),
        });
      } else {
        for (let index = 0; index < MAX_QUEUED_GATEWAY_PREAUTH_FRAMES; index++) {
          harness.sendConnect(`overflow-${index}`, BACKEND_CONNECT_PARAMS);
        }
      }
      await waitForFast(() =>
        expect(close).toHaveBeenCalledWith(
          limit === "bytes" ? 1009 : 1008,
          limit === "bytes" ? "preauth payload too large" : "too many pending handshake frames",
        ),
      );
      if (limit === "bytes") {
        expect(setCloseCause).toHaveBeenCalledWith(
          "preauth-payload-too-large",
          expect.objectContaining({
            limitBytes: MAX_PREAUTH_PAYLOAD_BYTES,
            payloadBytes: expect.any(Number),
          }),
        );
      } else {
        expect(setCloseCause).toHaveBeenCalledWith("handshake-message-overflow", {
          queuedFrames: MAX_QUEUED_GATEWAY_PREAUTH_FRAMES - 1,
        });
      }
      expect(harness.client).toBeNull();
      expect(harness.setClient).not.toHaveBeenCalled();
      expect(harness.socketSend).not.toHaveBeenCalled();
      expect(refreshHealthSnapshot).not.toHaveBeenCalled();
      expect(handleGatewayRequest).not.toHaveBeenCalled();
    },
  );

  it("drains credential mutation barriers installed by earlier queued requests", async () => {
    const firstMutation = createGatewayHarnessGate();
    const secondMutation = createGatewayHarnessGate();
    let releaseFirstMutation: (() => void) | undefined;
    let releaseSecondMutation: (() => void) | undefined;
    const close = createCloseMock();
    const client = createConnectedTestClient({ connId: "conn-chained-invalidating" });
    vi.mocked(handleGatewayRequest).mockImplementation(async (opts) => {
      if (opts.req.method === "device.token.rotate") {
        releaseFirstMutation = firstMutation.resolve;
        await firstMutation.promise;
        return;
      }
      expect(opts.req.method).toBe("device.token.revoke");
      releaseSecondMutation = secondMutation.resolve;
      await secondMutation.promise;
      client.invalidated = true;
      client.invalidatedReason = "device-token-revoked";
    });

    const harness = attachGatewayHarness({
      connId: "conn-chained-invalidating",
      connectNonce: "nonce-chained-invalidating",
      client,
      close,
    });

    harness.sendRequest("rotate-1", "device.token.rotate", DEVICE_TOKEN_MUTATION_PARAMS);
    harness.sendRequest("revoke-1", "device.token.revoke", DEVICE_TOKEN_MUTATION_PARAMS);
    harness.sendRequest("queued-1", "status.summary");

    await waitForFast(() => {
      expect(handleGatewayRequest).toHaveBeenCalledTimes(1);
      expect(releaseFirstMutation).toBeTypeOf("function");
    });

    releaseFirstMutation?.();
    await waitForFast(() => {
      expect(handleGatewayRequest).toHaveBeenCalledTimes(2);
      expect(releaseSecondMutation).toBeTypeOf("function");
    });
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(handleGatewayRequest).toHaveBeenCalledTimes(2);

    releaseSecondMutation?.();
    await waitForFast(() => {
      expect(close).toHaveBeenCalledWith(4001, "client invalidated: device-token-revoked");
    });
    expect(handleGatewayRequest).toHaveBeenCalledTimes(2);
  });

  it("shares the background health cadence after cached health without delaying explicit health", async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const cached = createHealthSummary();
    cached.ts = now;
    const refreshHealthSnapshot = vi.fn<GatewayRequestContext["refreshHealthSnapshot"]>(
      async () => cached,
    );
    let connection = 0;
    const connect = async (refresh = refreshHealthSnapshot) => {
      const id = `background-health-${++connection}`;
      const harness = attachGatewayHarness({
        connId: id,
        connectNonce: id,
        refreshHealthSnapshot: refresh,
      });
      harness.sendConnect(id, {
        ...BACKEND_CONNECT_PARAMS,
        caps: [],
      });
      await waitForFast(() => expect(harness.socketSend).toHaveBeenCalled());
      await nextTurn();
      const hello = JSON.parse(harness.socketSend.mock.calls[0]![0]);
      expect(hello.ok).toBe(true);
    };
    const health = async (probe = false, snapshot: HealthSummary | null = cached) => {
      const respond = vi.fn();
      await healthHandlers.health!({
        params: { probe },
        context: {
          getHealthCache: () => snapshot,
          getRuntimeSnapshot: () => ({ channels: {}, channelAccounts: {} }),
          refreshHealthSnapshot,
          logHealth: createLogger(),
        },
        respond,
      } as never);
      expect(respond.mock.calls[0]?.[0]).toBe(true);
    };
    try {
      await health();
      await connect();
      await connect();
      expect(refreshHealthSnapshot).toHaveBeenCalledTimes(1);

      await health(true);
      await health(false, null);
      await health(false, { ...cached, ts: now - HEALTH_REFRESH_INTERVAL_MS });
      expect(refreshHealthSnapshot).toHaveBeenCalledTimes(2);
      expect(refreshHealthSnapshot).toHaveBeenNthCalledWith(2, {
        probe: true,
        includeSensitive: false,
      });

      now += HEALTH_REFRESH_INTERVAL_MS;
      await connect();
      expect(refreshHealthSnapshot).toHaveBeenCalledTimes(3);
      expect(refreshHealthSnapshot).toHaveBeenLastCalledWith({ probe: false });
      const otherOwner = vi.fn<GatewayRequestContext["refreshHealthSnapshot"]>(async () => cached);
      await connect(otherOwner);
      expect(otherOwner).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
    }
  });

  it("waits for SQL-free profile acquisition, projects durable presence, and refreshes avatars on reconnect", async () => {
    await withGatewayTestState({ label: "gateway-profile-presence" }, async () => {
      const writes = await vi.importActual<typeof import("../../../state/user-profile-writes.js")>(
        "../../../state/user-profile-writes.js",
      );
      const started = createGatewayHarnessGate();
      const release = createGatewayHarnessGate();
      ensureProfileForEmailMock.mockImplementationOnce(
        async (...args: Parameters<typeof writes.ensureCanonicalUserProfileForEmail>) => {
          started.resolve();
          await release.promise;
          return writes.ensureCanonicalUserProfileForEmail(...args);
        },
      );
      const connect = async (suffix: string) => {
        const connId = `conn-trusted-proxy-user-${suffix}`;
        let sql: ReturnType<typeof observeMainThreadSql> | undefined;
        const harness = connectTrustedProxyUser(
          loadConfigMock,
          connId,
          { timeZone: "Europe/Vienna" },
          [],
          () => {
            try {
              sql?.expectIdle();
            } finally {
              sql?.restore();
            }
          },
        );
        try {
          if (suffix === "first") {
            await Promise.race([
              started.promise,
              harness.whenAttached.then(() => {
                throw new Error("Profile acquisition was skipped");
              }),
            ]);
            expect(harness.client).toBeNull();
            expect(upsertPresenceMock).not.toHaveBeenCalled();
            sql = observeMainThreadSql();
            release.resolve();
          }
          await harness.whenAttached;
        } finally {
          release.resolve();
          sql?.restore();
        }
        const presence = upsertPresenceMock.mock.calls.find(([key]) => key === connId)?.[1] as {
          user?: { id: string; email?: string; name?: string; avatarUrl?: string };
        };
        return { connId, harness, presence };
      };

      const first = await connect("first");
      expect(upsertPresenceMock).toHaveBeenCalledWith(
        first.connId,
        expect.objectContaining({ timeZone: "Europe/Vienna" }),
        { pending: true },
      );
      expect(createAuthenticatedGitHubIdentitySyncMock).toHaveBeenCalledWith(
        expect.objectContaining({
          authResult: expect.objectContaining({ method: "trusted-proxy" }),
          authConfig: expect.objectContaining({
            trustedProxy: expect.objectContaining({ userHeader: "x-forwarded-user" }),
          }),
        }),
      );
      expect(first.harness.client).not.toHaveProperty("authenticatedGitHubIdentitySync");
      const profileId = first.presence.user?.id;
      expect(first.presence.user).toEqual({
        id: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
        ),
        identity: { type: "profile", id: profileId },
        name: "alice",
        avatarUrl: expect.stringMatching(
          new RegExp(`^/api/users/${profileId}/avatar\\?v=\\d+$`, "u"),
        ),
      });
      expect(
        first.harness.client,
        JSON.stringify(first.harness.logWsControl.warn.mock.calls),
      ).toMatchObject({
        authenticatedUserId: "alice@example.com",
        authenticatedUserProfile: {
          profileId,
          displayName: "alice",
          hasAvatar: false,
        },
        preparedSessionProfile: { profileId, aliases: expect.any(Set) },
      });
      expect(localUserIngressFor(first.harness.client)).toMatchObject({
        facts: {
          ingress: {
            kind: "gateway-client",
            rawSourceRef: profileId,
            state: "present",
          },
          invoker: {
            state: "present",
            kind: "person",
            rawPrincipalRef: profileId,
            displayLabel: "alice",
          },
          assurance: expect.arrayContaining([
            expect.objectContaining({ kind: "durable-profile" }),
            expect.objectContaining({ kind: "trusted-proxy" }),
          ]),
        },
      });

      expect(setAvatar(profileId!, new Uint8Array([1, 2, 3]), "image/png").ok).toBe(true);
      const second = await connect("second");
      const secondAvatarUrl = second.presence.user?.avatarUrl;
      expect(second.presence.user).toEqual({
        ...first.presence.user,
        avatarUrl: expect.stringMatching(
          new RegExp(`^/api/users/${profileId}/avatar\\?v=[0-9a-f]{64}-png$`, "u"),
        ),
      });
      expect(second.harness.client).toMatchObject({
        authenticatedUserProfile: { profileId, hasAvatar: true },
      });

      expect(setAvatar(profileId!, new Uint8Array([4, 5, 6]), "image/png").ok).toBe(true);
      const third = await connect("third");
      expect(third.presence.user?.avatarUrl).not.toBe(secondAvatarUrl);
      expect(third.presence.user?.avatarUrl).toMatch(
        new RegExp(`^/api/users/${profileId}/avatar\\?v=[0-9a-f]{64}-png$`, "u"),
      );

      const connections = first.harness.logWsControl.info.mock.calls
        .map(([message]) => message)
        .filter((message) => message.includes(" connected "));
      expect(connections).toHaveLength(1);
      expect(connections[0]).toContain("client connected conn=conn-trusted-proxy-user-first");
      expect(connections[0]).toContain("user=alice@example.com");
    });
  });

  it("registers a verified profile before detached Tailscale avatar adoption completes", async () => {
    await withGatewayTestState({ label: "gateway-tailscale-avatar-detached" }, async () => {
      const avatar =
        createGatewayHarnessGate<ReturnType<typeof ensureProfileForTailscaleIdentity>>();
      let resolveAvatar: typeof avatar.resolve | undefined;
      adoptTailscaleProfileAvatarMock.mockImplementationOnce(async () => {
        resolveAvatar = avatar.resolve;
        return await avatar.promise;
      });
      resolveConnectAuthStateMock.mockResolvedValueOnce({
        authResult: {
          ok: true,
          method: "tailscale",
          user: "ada@passkey",
          tailscaleIdentity: {
            login: "ada@passkey",
            name: "Ada Lovelace",
            profilePic: "https://avatars.example.test/ada.png",
          },
        },
        authOk: true,
        authMethod: "tailscale",
        sharedAuthOk: true,
      });
      const harness = attachGatewayHarness({
        connId: "conn-tailscale-avatar-detached",
        connectNonce: "nonce-tailscale-avatar-detached",
      });

      harness.sendConnect("connect-tailscale-avatar-detached", {
        ...BACKEND_CONNECT_PARAMS,
        caps: [],
      });

      await harness.whenAttached;
      await waitForFast(() => {
        expect(harness.client).toMatchObject({
          authenticatedUserId: "ada@passkey",
          authenticatedUserIsTailscaleProvider: true,
          authenticatedUserProfile: { displayName: "Ada Lovelace", hasAvatar: false },
        });
        expect(localUserIngressFor(harness.client)).toMatchObject({
          facts: {
            invoker: { state: "present", kind: "person", displayLabel: "Ada Lovelace" },
            assurance: expect.arrayContaining([
              expect.objectContaining({ kind: "durable-profile" }),
              expect.objectContaining({ kind: "tailscale-whois" }),
            ]),
          },
        });
        expect(adoptTailscaleProfileAvatarMock).toHaveBeenCalledOnce();
      });
      expect(harness.socketSend).toHaveBeenCalled();

      const profile = (
        harness.client as {
          authenticatedUserProfile: { profileId: string; displayName: string; updatedAt: number };
        }
      ).authenticatedUserProfile;
      expect(setAvatar(profile.profileId, new Uint8Array([7, 8, 9]), "image/png").ok).toBe(true);
      const adoptedUpdatedAt = profile.updatedAt + 1;
      resolveAvatar?.({
        id: profile.profileId,
        displayName: profile.displayName,
        avatarMime: "image/png",
        mergedInto: null,
        createdAt: profile.updatedAt,
        updatedAt: adoptedUpdatedAt,
      });
      await waitForFast(() => {
        expect(harness.client).toMatchObject({
          authenticatedUserProfile: { hasAvatar: true, updatedAt: adoptedUpdatedAt },
        });
      });
      expect(createAuthenticatedGitHubIdentitySyncMock).toHaveBeenCalledWith(
        expect.objectContaining({
          authResult: expect.objectContaining({ method: "tailscale", user: "ada@passkey" }),
        }),
      );
    });
  });

  it.each(["closed", "merged"] as const)(
    "prepares deferred identity before publication only while its socket is live (%s)",
    async (state) => {
      await withGatewayTestState({ label: "gateway-github-profile-deferred" }, async () => {
        const canonical = ensureProfileForEmail("canonical@example.test");
        const mergedTarget = ensureProfileForEmail("canonical-target@example.test");
        const expectedProfileId = state === "merged" ? mergedTarget.id : canonical.id;
        const syncCompletion = createGatewayHarnessGate<{ profileId: string; updatedAt: number }>();
        let finishSync: (() => void) | undefined;
        const sync = vi.fn(async () => {
          finishSync = () =>
            syncCompletion.resolve({ profileId: canonical.id, updatedAt: canonical.updatedAt });
          return await syncCompletion.promise;
        });
        createAuthenticatedGitHubIdentitySyncMock.mockReturnValueOnce(sync);
        resolveConnectAuthStateMock.mockResolvedValueOnce({
          authResult: {
            ok: true,
            method: "tailscale",
            user: "ada@github",
            tailscaleIdentity: { login: "ada@github", name: "Ada Lovelace" },
          },
          authOk: true,
          authMethod: "tailscale",
          sharedAuthOk: true,
        });
        let closed = false;
        const harness = attachGatewayHarness({
          connId: "conn-github-identity-detached",
          connectNonce: "nonce-github-identity-detached",
          isClosed: () => closed,
        });

        harness.sendConnect("connect-github-identity-detached", {
          ...TEST_CONNECT_PARAMS,
          scopes: ["operator.read"],
        });

        await waitForFast(() => {
          expect(harness.socketSend).toHaveBeenCalled();
          expect(harness.client).toMatchObject({
            authenticatedUserId: "ada@github",
            authenticatedGitHubIdentitySync: expect.any(Function),
          });
          expect(harness.client).not.toHaveProperty("authenticatedUserProfile");
          expect(localUserIngressFor(harness.client)).toMatchObject({
            facts: { invoker: { state: "unknown" } },
          });
          expect(createAuthenticatedGitHubIdentitySyncMock).toHaveBeenCalledWith(
            expect.objectContaining({
              authResult: expect.objectContaining({ method: "tailscale", user: "ada@github" }),
            }),
          );
          expect(sync).toHaveBeenCalledOnce();
        });
        const initialPresence = upsertPresenceMock.mock.calls.find(
          ([key]) => key === "conn-github-identity-detached",
        )?.[1];
        expect(initialPresence).toHaveProperty("user", undefined);
        expect(harness.registeredProfileId).toBeUndefined();
        expect(harness.socketSend.mock.invocationCallOrder[0]).toBeLessThan(
          sync.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
        );
        expect(finishSync).toBeTypeOf("function");
        closed = state === "closed";
        if (state === "merged") {
          linkEmail("canonical@example.test", mergedTarget.id);
        }
        finishSync?.();

        if (closed) {
          await vi.dynamicImportSettled();
          expect(harness.client).not.toHaveProperty("authenticatedUserProfile");
          expect(harness.refreshConnectedUserProfile).not.toHaveBeenCalled();
          return;
        }

        await waitForFast(() => {
          expect(harness.client).toMatchObject({
            authenticatedUserProfile: { profileId: expectedProfileId },
            preparedRecipientProfileId: expectedProfileId,
          });
          expect(localUserIngressFor(harness.client)).toMatchObject({
            facts: {
              invoker: { state: "present", kind: "person", rawPrincipalRef: expectedProfileId },
            },
          });
          expect(harness.refreshConnectedUserProfile).toHaveBeenCalledWith(
            expect.objectContaining({ id: expectedProfileId }),
          );
        });
        expect(harness.refreshedProfileIds).toEqual([expectedProfileId]);
      });
    },
  );

  it.each(["resume", "close"] as const)(
    "settles identity sync parked by suspension when the Gateway handles %s",
    async (action) => {
      await withGatewayTestState({ label: "gateway-suspended-identity" }, async () => {
        const canonical = ensureProfileForEmail("canonical@example.test");
        const sync = vi.fn(async () => ({
          profileId: canonical.id,
          updatedAt: canonical.updatedAt,
        }));
        createAuthenticatedGitHubIdentitySyncMock.mockReturnValueOnce(sync);
        resolveConnectAuthStateMock.mockResolvedValueOnce({
          authResult: {
            ok: true,
            method: "tailscale",
            user: "ada@github",
            tailscaleIdentity: { login: "ada@github", name: "Ada Lovelace" },
          },
          authOk: true,
          authMethod: "tailscale",
          sharedAuthOk: true,
        });
        const suspension = tryBeginGatewaySuspendAdmission(() => {});
        expect(suspension?.commit()).toBe(true);
        let closing: Promise<void> | undefined;
        try {
          const harness = attachGatewayHarness({
            connId: "conn-suspended-identity",
            connectNonce: "nonce-suspended-identity",
          });
          harness.sendConnect("connect-suspended-identity", {
            ...TEST_CONNECT_PARAMS,
            scopes: ["operator.read"],
          });
          await waitForFast(() => expect(harness.socketSend).toHaveBeenCalled());
          await nextTurn();
          expect(sync).not.toHaveBeenCalled();
          if (action === "resume") {
            suspension?.release();
            await waitForFast(() => expect(sync).toHaveBeenCalledOnce());
            return;
          }
          let drained = false;
          closing = cleanupGatewayHarnesses().then(() => {
            drained = true;
          });
          await nextTurn();
          expect.soft(drained, "closing does not wait for suspension expiry").toBe(true);
          suspension?.release();
          await closing;
          expect(sync).not.toHaveBeenCalled();
        } finally {
          suspension?.release();
          await closing;
        }
      });
    },
  );

  it("resolves a GitHub-backed role before registering the connection or sending hello", async () => {
    await withGatewayTestState({ label: "gateway-github-role-before-hello" }, async () => {
      const canonical = ensureProfileForEmail("canonical@example.test");
      const syncCompletion = createGatewayHarnessGate<{ profileId: string; updatedAt: number }>();
      const sync = vi.fn(async () => await syncCompletion.promise);
      createAuthenticatedGitHubIdentitySyncMock.mockReturnValueOnce(sync);
      useGatewayTestConfig(loadConfigMock, () => ({
        gateway: {
          auth: {
            mode: "none",
            identityScopes: { "ada@github": ["operator.read", "operator.admin"] },
          },
          roles: {
            default: "guest",
            definitions: {
              guest: {
                sessions: { others: "view" as const },
                agents: "*" as const,
                scopes: ["operator.read" as const],
              },
            },
          },
          controlUi: { allowedOrigins: ["http://127.0.0.1:19001"] },
        },
      }));
      resolveConnectAuthStateMock.mockResolvedValueOnce({
        authResult: {
          ok: true,
          method: "tailscale",
          user: "ada@github",
          tailscaleIdentity: { login: "ada@github", name: "Ada Lovelace" },
        },
        authOk: true,
        authMethod: "tailscale",
        sharedAuthOk: true,
      });
      const harness = attachGatewayHarness({
        connId: "conn-github-role-before-hello",
        connectNonce: "nonce-github-role-before-hello",
      });

      harness.sendConnect("connect-github-role-before-hello", {
        ...TEST_CONNECT_PARAMS,
        caps: [],
      });

      await waitForFast(() => expect(sync).toHaveBeenCalledOnce());
      expect(harness.client).toBeNull();
      expect(harness.socketSend).not.toHaveBeenCalled();
      syncCompletion.resolve({ profileId: canonical.id, updatedAt: canonical.updatedAt });

      await waitForFast(() => {
        expect(harness.client).toMatchObject({
          connect: { scopes: ["operator.read"] },
          authenticatedUserProfile: { profileId: canonical.id },
        });
        expect(harness.socketSend).toHaveBeenCalled();
      });
      expect(sync.mock.invocationCallOrder[0]).toBeLessThan(
        harness.socketSend.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
      );
    });
  });

  it.each([
    {
      error: new Error("private upstream failure"),
      message: "profile verification is unavailable",
      retryAfterMs: 1_000,
    },
    {
      error: new gitHubPublicApi.ControlUiGitHubError(429, "private upstream failure", {
        retryAtMs: 1_800_000_090_000,
      }),
      message: "GitHub is rate limiting profile verification",
      retryAfterMs: 90_000,
    },
  ])(
    "rejects unavailable configured-role identity with actionable guidance ($message)",
    async ({ error, message, retryAfterMs }) => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
      onTestFinished(() => clock.mockRestore());
      await withGatewayTestState(
        { label: "gateway-github-role-verification-failure" },
        async () => {
          createAuthenticatedGitHubIdentitySyncMock.mockReturnValueOnce(
            vi.fn(async () => {
              throw error;
            }),
          );
          useGatewayTestConfig(loadConfigMock, () => ({
            gateway: {
              auth: {
                mode: "none",
                identityScopes: { "ada@github": ["operator.admin"] },
              },
              roles: {
                default: "guest",
                definitions: {
                  guest: {
                    sessions: { others: "view" as const },
                    agents: "*" as const,
                    scopes: ["operator.read" as const],
                  },
                },
              },
              controlUi: { allowedOrigins: ["http://127.0.0.1:19001"] },
            },
          }));
          resolveConnectAuthStateMock.mockResolvedValueOnce({
            authResult: {
              ok: true,
              method: "tailscale",
              user: "ada@github",
              tailscaleIdentity: { login: "ada@github", name: "Ada Lovelace" },
            },
            authOk: true,
            authMethod: "tailscale",
            sharedAuthOk: true,
          });
          const close = createCloseMock();
          const harness = attachGatewayHarness({
            connId: "conn-github-role-verification-failure",
            connectNonce: "nonce-github-role-verification-failure",
            close,
          });

          harness.sendConnect("connect-github-role-verification-failure", {
            ...TEST_CONNECT_PARAMS,
            caps: [],
          });

          await waitForFast(() => {
            expect(harness.frames).toContainEqual(
              expect.objectContaining({
                id: "connect-github-role-verification-failure",
                ok: false,
                error: expect.objectContaining({
                  code: ErrorCodes.UNAVAILABLE,
                  message: expect.stringContaining(message),
                  retryable: true,
                  retryAfterMs,
                  details: { code: "AUTHENTICATED_PROFILE_UNAVAILABLE" },
                }),
              }),
            );
            expect(close).toHaveBeenCalledWith(1013, expect.stringContaining(message));
          });
          expect(harness.client).toBeNull();
          expect(harness.frames).toHaveLength(1);
          expect(JSON.stringify(harness.frames)).not.toContain("private upstream failure");
        },
      );
    },
  );

  it("keeps a mutable GitHub alias unattributed when immutable sync fails", async () => {
    await withGatewayTestState({ label: "gateway-github-profile-failure" }, async () => {
      syncGitHubIdentity({
        identity: { accountId: 10, login: "prior-owner" },
        authenticationAlias: { kind: "github-login", login: "released-login" },
        initialDisplayName: "Prior Verified Owner",
      });
      const sync = vi.fn(async () => {
        throw new Error("GitHub unavailable");
      });
      createAuthenticatedGitHubIdentitySyncMock.mockReturnValueOnce(sync);
      resolveConnectAuthStateMock.mockResolvedValueOnce({
        authResult: {
          ok: true,
          method: "tailscale",
          user: "released-login@github",
          tailscaleIdentity: { login: "released-login@github", name: "New Account" },
        },
        authOk: true,
        authMethod: "tailscale",
        sharedAuthOk: true,
      });
      const harness = attachGatewayHarness({
        connId: "conn-github-identity-failure",
        connectNonce: "nonce-github-identity-failure",
      });

      harness.sendConnect("connect-github-identity-failure", {
        ...TEST_CONNECT_PARAMS,
        scopes: ["operator.read"],
      });

      await waitForFast(() => {
        expect(harness.socketSend).toHaveBeenCalled();
        expect(sync).toHaveBeenCalledOnce();
      });
      await waitForFast(() => {
        expect(harness.client).not.toHaveProperty("authenticatedUserProfile");
        expect(localUserIngressFor(harness.client)).toMatchObject({
          facts: { invoker: { state: "unknown" } },
        });
      });
      const presence = upsertPresenceMock.mock.calls.find(
        ([key]) => key === "conn-github-identity-failure",
      )?.[1];
      expect(presence).toHaveProperty("user", undefined);
      expect(harness.refreshConnectedUserProfile).not.toHaveBeenCalled();
    });
  });

  it.each(["owner", "proxy"] as const)(
    "handles unavailable %s profile storage without inventing an identity",
    async (source) => {
      const profileWriter =
        source === "owner" ? ensureGatewayOwnerProfileMock : ensureProfileForEmailMock;
      profileWriter.mockImplementationOnce(() => {
        throw new Error("profile store unavailable");
      });
      let harness: ReturnType<typeof attachGatewayHarness>;
      if (source === "owner") {
        resolveConnectAuthStateMock.mockResolvedValueOnce({
          authResult: { ok: true, method: "token" },
          authOk: true,
          authMethod: "token",
          sharedAuthOk: true,
        });
        harness = attachGatewayHarness({
          connId: "owner-storage-failure",
          connectNonce: "owner-storage-failure",
        });
        harness.sendConnect("connect", {
          ...TEST_CONNECT_PARAMS,
          auth: { token: "owner-fixture" },
        });
        await waitForFast(() => expect(harness.client).not.toBeNull());
        expect(harness.client).not.toHaveProperty("authenticatedUserProfile");
        expect(harness.logWsControl.warn).toHaveBeenCalledWith(
          expect.stringContaining("user profile resolution failed"),
        );
        expect(harness.socketSend).toHaveBeenCalled();
        return;
      }
      harness = connectTrustedProxyUser(loadConfigMock, "conn-profile-store-failure");
      await expect(harness.whenAttached).rejects.toThrow("1013");
      expect(harness.frames).toContainEqual(
        expect.objectContaining({
          id: "connect-conn-profile-store-failure",
          ok: false,
          error: expect.objectContaining({
            code: ErrorCodes.UNAVAILABLE,
            retryable: true,
            details: { code: "AUTHENTICATED_PROFILE_UNAVAILABLE" },
          }),
        }),
      );
      expect(harness.client).toBeNull();
      expect(
        upsertPresenceMock.mock.calls.some(([key]) => key === "conn-profile-store-failure"),
      ).toBe(false);
      expect(harness.logWsControl.warn).toHaveBeenCalledTimes(1);
      expect(harness.logWsControl.warn).toHaveBeenCalledWith(
        expect.stringContaining("profile store unavailable"),
      );
    },
  );

  it.each(["credentials", "Tailscale policy"])(
    "rejects a handshake when %s changes before session attachment",
    async (changed) => {
      const config = loadConfigMock();
      let allowTailscale = false;
      useGatewayTestConfig(loadConfigMock, () => ({
        ...config,
        gateway: { ...config.gateway, auth: { ...config.gateway.auth, allowTailscale } },
      }));
      const oldAuth = {
        mode: "token" as const,
        token: "gateway-token-old",
        allowTailscale: false,
      };
      const oldGeneration = resolveSharedGatewaySessionGeneration(oldAuth, []);
      const newGeneration = resolveSharedGatewaySessionGeneration(
        { ...oldAuth, token: "gateway-token-new" },
        [],
      );
      expect(oldGeneration).toBeTypeOf("string");
      expect(newGeneration).toBeTypeOf("string");
      const generationState = new SharedGatewaySessionGenerationState({
        current: oldGeneration,
        required: null,
      });
      const preparationStarted = createDeferred();
      const releasePreparation = createGatewayHarnessGate();
      prepareGatewayNodeConnectMock.mockImplementationOnce(async () => {
        preparationStarted.resolve();
        await releasePreparation.promise;
        return true;
      });
      const completed = createDeferred();
      const close = createCloseMock().mockImplementation(() => completed.resolve());
      const setCloseCause = createSetCloseCauseMock();
      const harness = attachGatewayHarness({
        connId: "conn-token-rotated-during-connect",
        connectNonce: "nonce-token-rotated-during-connect",
        resolvedAuth: oldAuth,
        getRequiredSharedGatewaySessionGeneration: generationState.reader,
        close,
        setCloseCause,
        handoffAuthenticatedReceive: () => completed.resolve(),
      });

      harness.sendConnect("connect-token-rotated-during-connect", {
        ...BACKEND_CONNECT_PARAMS,
        caps: [],
        auth: { token: oldAuth.token },
      });
      await preparationStarted.promise;
      if (changed === "credentials") {
        enforceSharedGatewaySessionGenerationForConfigWrite({
          state: generationState,
          nextConfig: {
            gateway: {
              auth: { mode: "token", token: "gateway-token-new" },
              reload: { mode: "off" },
            },
          },
          resolveRuntimeSnapshotGeneration: () => newGeneration,
          clients: [],
        });
      } else {
        allowTailscale = true;
      }
      releasePreparation.resolve();

      await completed.promise;
      expect(close).toHaveBeenCalledWith(4001, "gateway auth changed");
      expect(setCloseCause).toHaveBeenCalledWith("gateway-auth-rotated", {
        authGenerationStale: true,
      });
      expect(harness.client).toBeNull();
      expect(harness.socketSend).not.toHaveBeenCalled();
      expect(harness.send).not.toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
    },
  );

  it("rejects a pending handshake after host-header fallback stops allowing its browser origin", async () => {
    const origin = "https://browser.example.test";
    const previousLoadConfig = loadConfigMock.getMockImplementation();
    let controlUi: {
      allowedOrigins: string[];
      dangerouslyAllowHostHeaderOriginFallback: boolean;
    } = {
      allowedOrigins: [],
      dangerouslyAllowHostHeaderOriginFallback: true,
    };
    loadConfigMock.mockImplementation(() => ({
      gateway: { auth: { mode: "none" }, controlUi },
    }));
    const preparationStarted = createDeferred();
    const releasePreparation = createDeferred();
    prepareGatewayNodeConnectMock.mockImplementationOnce(async () => {
      preparationStarted.resolve();
      await releasePreparation.promise;
      return true;
    });
    const close = createCloseMock();
    const harness = attachGatewayHarness({
      connId: "origin-revoked-fallback",
      connectNonce: "origin-revoked-fallback",
      requestOrigin: origin,
      requestHost: "browser.example.test",
      remoteAddr: "203.0.113.50",
      resolvedAuth: { mode: "token", token: "gateway-token", allowTailscale: false },
      close,
    });

    try {
      harness.sendConnect("connect-origin-revoked", {
        ...BACKEND_CONNECT_PARAMS,
        caps: [],
        auth: { token: "gateway-token" },
      });
      await preparationStarted.promise;
      controlUi = {
        allowedOrigins: ["https://other.example.test"],
        dangerouslyAllowHostHeaderOriginFallback: false,
      };
      releasePreparation.resolve();

      await waitForFast(() => {
        expect(harness.frames).toContainEqual(
          expect.objectContaining({
            ok: false,
            error: expect.objectContaining({
              details: expect.objectContaining({
                code: ConnectErrorDetailCodes.CONTROL_UI_ORIGIN_NOT_ALLOWED,
              }),
            }),
          }),
        );
      });
      expect(close).toHaveBeenCalledWith(1008, expect.stringContaining("origin not allowed"));
      expect(harness.client).toBeNull();
      expect(harness.frames).toHaveLength(1);
    } finally {
      releasePreparation.resolve();
      if (previousLoadConfig) {
        loadConfigMock.mockImplementation(previousLoadConfig);
      }
    }
  });

  it("emits a security event for rejected gateway auth", async () => {
    const close = createCloseMock();
    const harness = attachGatewayHarness({
      connId: "conn-auth-failed",
      connectNonce: "nonce-auth-failed",
      requestHost: "gateway.example.com:18789",
      remoteAddr: "203.0.113.50",
      resolvedAuth: {
        mode: "token",
        token: "gateway-token",
        allowTailscale: false,
      },
      close,
    });
    const captured = captureSecurityEvents();

    try {
      harness.sendConnect("connect-auth-failed", {
        ...BACKEND_CONNECT_PARAMS,
        scopes: ["operator.admin"],
        caps: [],
        auth: { token: "wrong-token" },
      });

      await waitForFast(() => {
        expect(close).toHaveBeenCalledWith(1008, expect.stringContaining("unauthorized"));
      });
    } finally {
      captured.stop();
    }

    expect(captured.events).toHaveLength(1);
    expect(captured.events[0]).toMatchObject({
      action: "gateway.auth.failed",
      outcome: "denied",
      severity: "medium",
      reason: "token_mismatch",
      actor: { kind: "operator", role: "operator" },
      target: { kind: "gateway", name: "websocket" },
      policy: {
        id: "gateway.websocket-auth",
        decision: "deny",
        reason: "token_mismatch",
      },
      control: { id: "gateway.ws.connect", family: "auth" },
      attributes: {
        auth_mode: "token",
        auth_method: "token",
        auth_provided: "token",
        client_mode: "backend",
        has_device_identity: false,
        scope_count: 0,
        rate_limited: false,
      },
    });
    expect(JSON.stringify(captured.events)).not.toContain("wrong-token");
    expect(JSON.stringify(captured.events)).not.toContain("gateway-token");
    const response = harness.frames.at(0) as { error?: Record<string, unknown> } | undefined;
    expect(response?.error).not.toHaveProperty("retryable");
    expect(response?.error).not.toHaveProperty("retryAfterMs");
    await harness.runWhenIdle();
    expect(prewarmGatewaySessionHistoryMock).not.toHaveBeenCalled();
  });

  it("returns retry timing when gateway auth is rate-limited", async () => {
    const retryAfterMs = 15_000;
    const rateLimiter: AuthRateLimiter = {
      check: vi.fn(() => ({ allowed: false, remaining: 0, retryAfterMs })),
      recordFailure: vi.fn(),
      recordFailureAndDelay: vi.fn(async () => {}),
      reset: vi.fn(),
      size: vi.fn(() => 0),
      prune: vi.fn(),
      dispose: vi.fn(),
    };
    const close = createCloseMock();
    const harness = attachGatewayHarness({
      connId: "conn-auth-rate-limited",
      connectNonce: "nonce-auth-rate-limited",
      requestHost: "gateway.example.com:18789",
      remoteAddr: "203.0.113.51",
      resolvedAuth: {
        mode: "token",
        token: "test-token",
        allowTailscale: false,
      },
      rateLimiter,
      close,
    });

    harness.sendConnect("connect-auth-rate-limited", {
      ...BACKEND_CONNECT_PARAMS,
      scopes: [],
      caps: [],
      auth: { token: "test-token" },
    });

    await waitForFast(() => {
      expect(close).toHaveBeenCalledWith(1008, expect.stringContaining("retry later"));
    });

    const response = harness.frames.at(0) as { error?: Record<string, unknown> } | undefined;
    expect(response?.error).toMatchObject({
      code: ErrorCodes.INVALID_REQUEST,
      message: "unauthorized: too many failed authentication attempts (retry later)",
      retryable: true,
      details: {
        code: ConnectErrorDetailCodes.AUTH_RATE_LIMITED,
        authReason: "rate_limited",
      },
    });
    expect(response?.error?.retryAfterMs).toBeGreaterThan(0);
  });

  it("admits an authless local socket as the local host, with the owner's automations", async () => {
    const harness = attachGatewayHarness({
      connId: "operator-authority",
      connectNonce: "operator-authority",
    });
    harness.sendConnect("connect", { ...BACKEND_CONNECT_PARAMS, scopes: ["operator.admin"] });
    await harness.whenAttached;
    const client = harness.client as GatewayWsClient;
    expect(client.internal?.isLocalClient).toBe(true);
    expect(client.authPolicy?.authMethod).toBe("none");
    // Gateway startup creates the owner profile for an authless Gateway.
    await ensureCanonicalGatewayOwnerProfile("Owner");
    const admitted = await prepareGatewayOperatorRunAuthority({
      client,
      context: { getRuntimeConfig: () => loadConfigMock() as OpenClawConfig },
    });
    onTestFinished(() => admitted?.release());
    expect(admitted?.authority).toMatchObject({
      profileId: "gateway-owner",
      grant: { owner: true, automations: "manage" },
    });
  });

  it.each([
    ["openclaw-control-ui", "operator.admin", "manage"],
    ["openclaw-control-ui", "operator.read", "none"],
    ["openclaw-control-ui", "operator.write", "self"],
    ["openclaw-control-ui", "operator.cron", "self"],
    ["openclaw-tui", "operator.admin", "manage"],
  ] as const)(
    "admits a remote %s person with %s for %s automations",
    async (id, scope, expected) => {
      await withOpenClawTestState(
        { label: "gateway-control-ui-admin", prepareProfileCatalog: true },
        async () => {
          const harness = connectTrustedProxyUser(loadConfigMock, "control-ui-authority", { id }, [
            scope,
          ]);
          await harness.whenAttached;
          const admitted = await prepareGatewayOperatorRunAuthority({
            client: harness.client as never,
            context: { getRuntimeConfig: () => loadConfigMock() as OpenClawConfig },
          });
          onTestFinished(() => admitted?.release());
          expect(admitted?.authority.grant.automations).toBe(expected);
        },
      );
    },
  );

  it("binds handshake policy to the verified login rather than unrelated identity grants", async () => {
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      const preparationStarted = createDeferred();
      const releasePreparation = createGatewayHarnessGate();
      prepareGatewayNodeConnectMock.mockImplementationOnce(async () => {
        preparationStarted.resolve();
        await releasePreparation.promise;
        return true;
      });
      const harness = connectTrustedProxyUser(
        loadConfigMock,
        "identity-policy",
        { id: "openclaw-control-ui" },
        ["operator.read"],
      );
      await preparationStarted.promise;
      const config = structuredClone(loadConfigMock());
      const next: OpenClawConfig = {
        ...config,
        gateway: {
          ...config.gateway,
          auth: { ...config.gateway.auth, mode: "trusted-proxy" },
        },
      };
      const scopes = next.gateway!.auth!.identityScopes!;
      scopes["other@example.test"] = ["operator.admin"];
      useGatewayTestConfig(loadConfigMock, () => next as ReturnType<typeof loadConfigMock>);
      releasePreparation.resolve();
      await harness.whenAttached;
      const client = harness.client as GatewayWsClient;
      expect(client.authenticatedUserId).toBe("alice@example.com");
      expect(client.connect.scopes).toEqual(["operator.read"]);
      disconnectDisallowedGatewayPolicyClients([client], next);
      expect(client.invalidated).not.toBe(true);
      const removed = structuredClone(next);
      delete removed.gateway!.auth!.identityScopes!["alice@example.com"];
      disconnectDisallowedGatewayPolicyClients([client], removed);
      expect(client.invalidated).toBe(true);
    });
  });

  it("keeps each identity scope grant in the info audit trail across reconnects and grant changes", async () => {
    await withGatewayTestState({ scenario: "minimal" }, async () => {
      for (const [connId, identityScopes, scopes, scopeCap] of IDENTITY_SCOPE_AUDIT_CASES) {
        const harness = connectTrustedProxyUser(
          loadConfigMock,
          connId,
          {},
          identityScopes,
          undefined,
          scopeCap,
        );
        await harness.whenAttached;
        expectIdentityScopeAudit(harness, connId, scopes);
      }
    });
  });

  it.each(["missing", "local", "remote"] as const)(
    "attests approval runtime authority for a %s token",
    async (kind) => {
      const harness = attachGatewayHarness({
        connId: "approval-runtime",
        connectNonce: "approval-runtime",
        ...(kind === "remote" ? REMOTE_BACKEND_OPTIONS : {}),
      });
      harness.sendConnect("connect", {
        ...BACKEND_CONNECT_PARAMS,
        scopes: ["operator.approvals"],
        auth: {
          ...(kind === "remote" ? { token: "gateway-token" } : {}),
          ...(kind === "missing"
            ? {}
            : { approvalRuntimeToken: await getOperatorApprovalRuntimeToken() }),
        },
      });
      await harness.whenAttached;
      const client = harness.client as GatewayWsClient;
      if (kind === "missing") {
        expect(client.connect.scopes).toEqual(["operator.approvals"]);
      }
      if (kind === "local") {
        expect(client.internal?.approvalRuntime).toBe(true);
      } else {
        expect(client.internal?.approvalRuntime).not.toBe(true);
      }
    },
  );

  it.each([
    { kind: "local", error: undefined },
    {
      kind: "remote",
      error: "agent runtime identity token is only accepted from local backend gateway clients",
    },
    { kind: "invalid", error: "invalid agent runtime identity token" },
  ] as const)("attests agent runtime identity for a $kind token", async ({ kind, error }) => {
    const close = createCloseMock();
    const harness = attachGatewayHarness({
      connId: "agent-runtime",
      connectNonce: "agent-runtime",
      ...(kind === "remote" ? REMOTE_BACKEND_OPTIONS : {}),
      close,
    });
    const identityLease =
      kind === "invalid" ? undefined : await createTestAgentRuntimeIdentityLease();
    try {
      harness.sendConnect("connect", {
        ...BACKEND_CONNECT_PARAMS,
        scopes: ["operator.write"],
        auth: {
          ...(kind === "remote" ? { token: "gateway-token" } : {}),
          agentRuntimeIdentityToken: identityLease?.token ?? "not-a-valid-token",
        },
      });
      if (error) {
        await harness.runWhenIdle().then(() => expect(close).toHaveBeenCalledWith(1008, error));
        expect(harness.client).toBeNull();
      } else {
        await harness.runWhenIdle().then(() => expect(harness.socketSend).toHaveBeenCalled());
        expect((harness.client as GatewayWsClient).internal?.agentRuntimeIdentity).toMatchObject({
          agentId: "ops",
          sessionKey: "agent:ops:telegram:direct:alice",
        });
      }
    } finally {
      identityLease?.close();
    }
  });
});
