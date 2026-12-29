import { Value } from "typebox/value";
import { afterEach, aroundEach, expect, it, onTestFinished, vi } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../../../packages/gateway-protocol/src/client-info.js";
import { HelloOkSchema } from "../../../../packages/gateway-protocol/src/schema/frames.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import {
  issueDeviceBootstrapToken,
  issueDevicePairSetupBootstrapToken,
  readDevicePairSetupCompletion as readCompletion,
  verifyDeviceBootstrapToken,
} from "../../../infra/device-bootstrap.js";
import { persistDevicePairingStoreState } from "../../../infra/device-pairing-store.js";
import { getPairedDevice } from "../../../infra/device-pairing.js";
import type { PairedDevice } from "../../../infra/device-pairing.types.js";
import { PAIRING_SETUP_BOOTSTRAP_PROFILE as bootstrapProfile } from "../../../shared/device-bootstrap-profile.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../../../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { createPresencePublisher } from "../presence-events.js";

// mock-isolation: Hello completion uses a fixed health snapshot without starting health refreshes.
vi.mock("../health-state.js", () => ({
  buildGatewaySnapshot: vi.fn(() => ({
    presence: [],
    uptimeMs: 0,
    health: {},
    stateVersion: { presence: 1, health: 1 },
  })),
  getHealthCache: vi.fn(() => null),
  getHealthVersion: vi.fn(() => 1),
}));

vi.mock("../../../state/user-profile-list.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../state/user-profile-list.js")>()),
  hasMultipleResidentSessionSharingIdentities: vi.fn(() => false),
}));

vi.mock("../../control-ui-plugin-tabs.js", () => ({
  listControlUiLinkReaders: vi.fn(() => []),
  listControlUiPluginTabs: vi.fn(() => []),
  listControlUiPluginWidgetKinds: vi.fn(() => []),
}));

// mock-isolation: Synthetic bootstrap attempts must not write to the security event journal.
vi.mock("./connect-auth-security.js", () => ({ emitGatewayAuthSecurityEvent: vi.fn() }));

import { sendGatewayHello } from "./connect-hello.js";

function persistPaired(paired: PairedDevice) {
  persistDevicePairingStoreState(
    { pendingById: {}, pairedByDeviceId: { [paired.deviceId]: paired } },
    undefined,
    "paired",
  );
}

function createPaired(name: string, overrides: Partial<PairedDevice> = {}): PairedDevice {
  const paired = {
    deviceId: `device-${name}`,
    publicKey: `public-key-${name}`,
    createdAtMs: 1,
    approvedAtMs: 2,
    ...overrides,
  };
  persistPaired(paired);
  return paired;
}

async function verifyBootstrap(paired: PairedDevice, token: string) {
  const params = {
    token,
    deviceId: paired.deviceId,
    publicKey: paired.publicKey,
    role: "operator" as const,
    scopes: bootstrapProfile.scopes,
  };
  await expect(verifyDeviceBootstrapToken(params)).resolves.toEqual({ ok: true });
  return params;
}

async function createSetup(name: string, overrides: Partial<PairedDevice> = {}) {
  const paired = createPaired(name, overrides);
  const issued = await issueDevicePairSetupBootstrapToken({ profile: bootstrapProfile });
  const verifyParams = await verifyBootstrap(paired, issued.token);
  return { paired, issued, verifyParams, state: createBootstrapState(paired, issued.token) };
}

function createBootstrapState(paired: PairedDevice, bootstrapTokenCandidate: string) {
  return {
    resolvedAuth: { mode: "none" },
    role: "operator",
    scopes: bootstrapProfile.scopes,
    device: { id: paired.deviceId },
    devicePublicKey: paired.publicKey,
    hasTokenAuth: false,
    hasPasswordAuth: false,
    bootstrapTokenCandidate,
    authResult: { ok: true, method: "bootstrap-token" },
    authMethod: "bootstrap-token",
    issuedBootstrapProfile: bootstrapProfile,
    handoffBootstrapProfile: bootstrapProfile,
    deviceToken: null,
    bootstrapDeviceTokens: [],
  };
}

function createFailedHelloContext(
  sendFrame: (frame: unknown) => Promise<void> = rejectHello,
  broadcast = vi.fn(),
) {
  return {
    handler: {
      getClient: () => null,
      connId: "conn-setup",
      ingressAttribution: { kind: "direct-local" },
      gatewayMethods: [],
      events: [],
      buildRequestContext: () => ({ broadcast, publishPresence: vi.fn() }),
      refreshHealthSnapshot: vi.fn(async () => ({})),
      close: vi.fn(),
      advanceHandshakePhase: vi.fn(),
      setCloseCause: vi.fn(),
      logGateway: { warn: vi.fn() },
      logHealth: { error: vi.fn() },
    },
    frame: { id: "hello-setup" },
    connectParams: {
      client: { id: "openclaw-ios", version: "dev", platform: "test", mode: "backend" },
      role: "operator",
      scopes: bootstrapProfile.scopes,
    },
    configSnapshot: {},
    sendHandshakeErrorResponse: vi.fn(),
    sendFrame: vi.fn(sendFrame),
    onHelloDelivered: vi.fn(),
    pendingNodePairingCleanup: {},
    releasePendingNodePairingCleanup: vi.fn(async () => undefined),
  };
}

async function rejectHello() {
  throw new Error("socket closed");
}

afterEach(() => vi.clearAllMocks());

aroundEach((runTest) =>
  withOpenClawTestState({ label: "ws-setup-completion", layout: "state-only" }, runTest),
);

it.each([false, true])(
  "confirms setup status before queued presence delivery (failure=%s)",
  async (presenceFails) => {
    const { paired, issued, state } = await createSetup("setup-order", {
      displayName: "Test phone",
    });

    const handoffStarted = createDeferred();
    const releaseHandoff = createDeferred();
    const releaseMetadata = createDeferred();
    let metadataTail: Promise<void> | undefined;
    const onHelloDelivered = vi.fn();
    const broadcast = vi.fn((event: string) => {
      if (presenceFails && event === "presence") {
        throw new Error("test presence publication failure");
      }
    });
    const clock = createGatewaySchedulerClock();
    const scheduler = createTestGatewayScheduler(clock.clock);
    const presence = createPresencePublisher({
      scheduler,
      broadcast,
      incrementPresenceVersion: () => 2,
      getHealthVersion: () => 1,
      prepare: () => undefined,
    });
    onTestFinished(async () => {
      presence.stop();
      await scheduler.stop();
    });
    const base = createFailedHelloContext(async () => {
      handoffStarted.resolve();
      await releaseHandoff.promise;
    }, broadcast);
    const context = {
      ...base,
      handler: {
        ...base.handler,
        getClient: () => ({
          connect: base.connectParams,
          presenceKey: "conn-setup-order",
          socket: { readyState: 1 },
        }),
        isClosed: () => false,
        buildRequestContext: () => ({ broadcast, publishPresence: presence.publish }),
      },
      onHelloDelivered,
      pendingDeviceMetadata: {
        deviceId: paired.deviceId,
        identity: paired,
        patch: { displayName: "After hello" },
      },
      runDetachedConnectWork: vi.fn((run: () => Promise<void>) => {
        metadataTail = releaseMetadata.promise.then(run);
      }),
    };

    const hello = sendGatewayHello(context as never, state as never, {});
    await handoffStarted.promise;
    const completionAtHandoff = await readCompletion({ setupId: issued.setupId });
    releaseHandoff.resolve();
    try {
      await hello;
      expect(context.sendFrame).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({
            features: expect.objectContaining({
              capabilities: expect.arrayContaining(["session-side-chat-v1"]),
            }),
          }),
        }),
      );
      expect(context.runDetachedConnectWork).toHaveBeenCalledOnce();
      expect((await getPairedDevice(paired.deviceId))?.displayName).toBe(paired.displayName);
    } finally {
      releaseMetadata.resolve();
      await metadataTail;
    }
    expect((await getPairedDevice(paired.deviceId))?.displayName).toBe("After hello");
    expect(broadcast.mock.calls.some(([event]) => event === "presence")).toBe(false);
    await clock.advanceBy(200);
    const completionAfterHandoff = await readCompletion({ setupId: issued.setupId });

    expect(completionAtHandoff).toMatchObject({
      setupId: issued.setupId,
      deviceId: paired.deviceId,
      deviceName: paired.displayName,
      access: "limited",
      deliveryState: "uncertain",
    });
    expect(completionAfterHandoff).toMatchObject({ deliveryState: "confirmed" });
    expect(onHelloDelivered).toHaveBeenCalledOnce();
    expect(onHelloDelivered.mock.invocationCallOrder[0]).toBeLessThan(
      broadcast.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    expect(broadcast).toHaveBeenCalledWith(
      "device.pair.setup.completed",
      expect.objectContaining({ setupId: issued.setupId }),
      { dropIfSlow: true },
    );
    const publications = broadcast.mock.calls.map(([event]) => event);
    expect(publications.indexOf("device.pair.setup.completed")).toBeLessThan(
      publications.indexOf("presence"),
    );
  },
);

it.each([
  "correlated transport",
  "replaced identity",
  "preparation",
  "transport",
  "membership",
] as const)("preserves bootstrap ownership when hello fails at %s", async (failure) => {
  const paired = createPaired("hello-failure", { displayName: "Test phone" });
  const correlated = failure === "correlated transport" || failure === "replaced identity";
  const issued = correlated
    ? await issueDevicePairSetupBootstrapToken({ profile: bootstrapProfile })
    : await issueDeviceBootstrapToken({ profile: bootstrapProfile });
  const setupId = "setupId" in issued && typeof issued.setupId === "string" ? issued.setupId : "";
  const verifyParams = await verifyBootstrap(paired, issued.token);
  const context = createFailedHelloContext(
    failure === "replaced identity" ? async () => undefined : rejectHello,
  );
  const { close } = context.handler;
  const broadcast = context.handler.buildRequestContext().broadcast;
  const state = createBootstrapState(paired, issued.token);
  if (failure === "replaced identity") {
    persistPaired({ ...paired, publicKey: "public-key-replacement" });
  }
  if (failure === "membership") {
    Object.assign(state, {
      deviceToken: {
        token: "synthetic-token",
        role: "operator",
        scopes: ["operator.admin"],
        createdAtMs: 1,
      },
      isDeviceTokenSubjectCurrent: () => false,
    });
    await expect(sendGatewayHello(context as never, state as never, {})).rejects.toThrow(
      "Credential delivery requires current profile membership",
    );
    expect(close).not.toHaveBeenCalled();
    expect(context.sendFrame).not.toHaveBeenCalled();
  } else if (failure === "preparation") {
    const identity = await import("../../control-ui-identity.js");
    const preparationFailure = vi
      .spyOn(identity, "resolveControlUiIdentity")
      .mockImplementationOnce(() => {
        throw new Error("synthetic identity preparation failure");
      });
    try {
      await expect(sendGatewayHello(context as never, state as never, {})).rejects.toThrow(
        "synthetic identity preparation failure",
      );
      expect(close).not.toHaveBeenCalled();
      expect(context.sendFrame).not.toHaveBeenCalled();
    } finally {
      preparationFailure.mockRestore();
    }
  } else {
    await sendGatewayHello(context as never, state as never, {});
    if (failure === "transport") {
      expect(close).toHaveBeenCalledWith(1011, "gateway hello delivery failed");
    } else {
      expect(close).toHaveBeenCalled();
    }
  }
  if (failure === "correlated transport") {
    expect(context.onHelloDelivered).not.toHaveBeenCalled();
    expect(broadcast).toHaveBeenCalledWith(
      "device.pair.setup.deliveryUncertain",
      expect.objectContaining({ setupId, deviceId: paired.deviceId }),
      { dropIfSlow: true },
    );
    expect(broadcast.mock.calls.some(([event]) => event === "device.pair.setup.completed")).toBe(
      false,
    );
    await expect(readCompletion({ setupId })).resolves.toMatchObject({
      setupId,
      deviceId: paired.deviceId,
      deliveryState: "uncertain",
    });
    await expect(verifyDeviceBootstrapToken(verifyParams)).resolves.toEqual({
      ok: false,
      reason: "bootstrap_token_invalid",
    });
  } else {
    if (failure === "replaced identity") {
      expect(context.sendFrame).not.toHaveBeenCalled();
      await expect(readCompletion({ setupId })).resolves.toBeNull();
    }
    await expect(verifyDeviceBootstrapToken(verifyParams)).resolves.toEqual({ ok: true });
  }
});

it("projects only explicit desktop onboarding waits to local Mac administrators", async () => {
  const configured = {
    "desktop.mac-onboarding-status": 250,
    "desktop.mac-onboarding-reconnect": 16000,
    "desktop.mac-onboarding-start": 50000,
    "desktop.mac-onboarding-next": 1400000,
    "desktop.mac-onboarding-cancel": 15000,
    "desktop.mac-onboarding-cancel-reconnect": 2000,
  };
  vi.stubEnv("OPENCLAW_TIMEOUTS", '{"desktop.mac-onboarding-status":987,"other":321}');
  try {
    const send = async (
      id: string,
      admin: boolean,
      kind: string,
      timeouts?: Record<string, number>,
    ) => {
      const base = createFailedHelloContext(async () => {});
      const scopes = admin ? ["operator.admin"] : ["operator.read"];
      const context = {
        ...base,
        handler: { ...base.handler, ingressAttribution: { kind } },
        configSnapshot: { timeouts },
        connectParams: {
          ...base.connectParams,
          scopes,
          client: { ...base.connectParams.client, id, mode: "ui" },
        },
      };
      const state = {
        resolvedAuth: { mode: "none" },
        authResult: { ok: true, method: "none" },
        authMethod: "none",
        role: "operator",
        scopes,
        bootstrapDeviceTokens: [],
      };
      await sendGatewayHello(context as never, state as never, {});
      const frame = context.sendFrame.mock.calls[0]?.[0];
      if (!frame || typeof frame !== "object" || !("payload" in frame)) {
        throw new Error("No hello payload");
      }
      const serialized = JSON.stringify(frame.payload);
      const wire: unknown = JSON.parse(serialized);
      if (!Value.Check(HelloOkSchema, wire)) {
        throw new Error("Invalid hello response");
      }
      return wire.policy.desktopOnboardingTimeouts;
    };
    const mac = "openclaw-macos";
    const local = "direct-local";
    expect(await send(mac, true, local, { ...configured, other: 123 })).toEqual(configured);
    expect(await send(mac, true, local)).toEqual({ "desktop.mac-onboarding-status": 987 });
    expect(await send(mac, false, local, configured)).toBeUndefined();
    expect(await send(mac, true, "openclaw-id-tunnel", configured)).toBeUndefined();
    expect(await send("openclaw-ios", true, local, configured)).toBeUndefined();
    vi.stubEnv("OPENCLAW_TIMEOUTS", undefined);
    expect(await send(mac, true, local)).toBeUndefined();
    expect(
      await send(mac, true, local, {
        "desktop.mac-onboarding-status": 0,
        "desktop.mac-onboarding-start": 2147000001,
      }),
    ).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
  }
});

it("emits legacy, full and compact feature catalogs through the hello response", async () => {
  const sendHello = async (
    helloFeatureCatalogRevision?: string,
    caps?: string[],
    browser = false,
    controlUi?: { enabled?: boolean; root?: string },
  ) => {
    const base = createFailedHelloContext(async () => {});
    const context = {
      ...base,
      helloFeatureCatalogRevision,
      configSnapshot: { gateway: { controlUi } },
      connectParams: {
        ...base.connectParams,
        caps,
        ...(browser
          ? { client: { ...base.connectParams.client, id: "openclaw-control-ui", mode: "webchat" } }
          : {}),
      },
      handler: { ...base.handler, gatewayMethods: ["chat.history"], events: ["chat"] },
    };
    const state = {
      resolvedAuth: { mode: "none" },
      authResult: { ok: true, method: "none" },
      authMethod: "none",
      role: "operator",
      scopes: [],
      bootstrapDeviceTokens: [],
    };
    await sendGatewayHello(context as never, state as never, {});
    expect(context.sendFrame).toHaveBeenCalledOnce();
    const [frame] = context.sendFrame.mock.calls[0] as unknown as [
      { payload: import("../../../../packages/gateway-protocol/src/index.js").HelloOk },
    ];
    // Validate the serialized response, where undefined fields are omitted.
    const wirePayload = JSON.stringify(frame.payload);
    const payload = JSON.parse(wirePayload) as typeof frame.payload;
    expect(
      [...Value.Errors(HelloOkSchema, payload)].map(({ instancePath, message }) => ({
        instancePath,
        message,
      })),
    ).toEqual([]);
    return payload;
  };
  const legacy = await sendHello();
  const parts = "session-reply-parts-v1";
  expect((await sendHello("", [parts])).features.capabilities).not.toContain(parts);
  expect((await sendHello("", [parts], true)).features.capabilities).toContain(parts);
  const full = await sendHello("");
  const { catalogRevision, ...legacyFeatures } = full.features;
  expect(catalogRevision).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(legacy.features).toEqual(legacyFeatures);
  expect(legacy.features).toMatchObject({ methods: ["chat.history"], events: ["chat"] });

  expect(full.features.capabilities).toContain("control-ui-dashboard-panels");
  expect(full.features.capabilities).toContain("computer-desktop-setup-v1");
  for (const controlUi of [{ enabled: false }, { root: "/custom-ui" }]) {
    const other = await sendHello(catalogRevision, undefined, false, controlUi);
    expect(other.features.capabilities).not.toContain("control-ui-dashboard-panels");
  }

  const compact = await sendHello(catalogRevision);
  expect(compact.features).toEqual({
    methods: [],
    events: [],
    catalogRevision,
    catalogUnchanged: true,
  });
  const { catalogRevision: _revision, ...invalid } = compact.features;
  for (const features of [
    invalid,
    { ...compact.features, methods: ["chat.history"] },
    { ...compact.features, capabilities: [] },
  ]) {
    expect(Value.Check(HelloOkSchema, { ...compact, features })).toBe(false);
  }

  const changed = await sendHello(catalogRevision, [
    GATEWAY_CLIENT_CAPS.SESSION_SCOPED_STREAM_DELTAS,
  ]);
  expect(changed.features.catalogRevision).not.toBe(catalogRevision);
  expect(changed.features.catalogUnchanged).toBeUndefined();
  expect(changed.features.capabilities).toContain(GATEWAY_CLIENT_CAPS.SESSION_SCOPED_STREAM_DELTAS);
});
