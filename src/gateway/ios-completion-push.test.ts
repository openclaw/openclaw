import { afterEach, expect, it, vi } from "vitest";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-run-registry.js";
import { mockApnsRelayFetch } from "../infra/push-apns.relay.test-support.js";
import { createIosCompletionDestination } from "./ios-completion-push.js";
import { NodeRegistry } from "./node-registry.js";
import { createNotificationDelivery } from "./notification-delivery.js";
import { captureIosCompletion, captureNotificationRunFacts } from "./notification-run-facts.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { resolveGlobalAwareNodeChatDeliveryKeys } from "./server-methods/chat-broadcast.js";
import { pushHandlers } from "./server-methods/push.js";
import { fixedStoreOwnershipConfig } from "./server-methods/sessions-fixed-store.test-support.js";
import type { GatewayClient } from "./server-methods/types.js";
import { registerNodeApnsEvent } from "./server-node-events-apns.js";

const state = vi.hoisted(() => ({
  sessionId: "8cb333dc-b9ce-47b7-a643-07ccbd8e1026",
  currentSessionId: vi.fn<() => string>(),
  allowed: vi.fn<({ client }: { client: GatewayClient }) => boolean>(() => true),
  registration: vi.fn(),
  register: vi.fn(),
  paired: vi.fn(),
}));
vi.mock("../infra/push-apns.js", async (original) => ({
  ...(await original<typeof import("../infra/push-apns.js")>()),
  loadApnsRegistration: state.registration,
  registerApnsRegistration: state.register,
}));
vi.mock("../infra/device-pairing-worker.js", async (original) => ({
  ...(await original<typeof import("../infra/device-pairing-worker.js")>()),
  withCurrentDevicePairingSnapshot: (async (_dir, prepare, publish) => {
    await publish?.();
    return prepare(state.paired())?.start();
  }) satisfies typeof import("../infra/device-pairing-worker.js").withCurrentDevicePairingSnapshot,
}));
vi.mock("./session-sharing-preparation.js", async (original) => ({
  ...(await original<typeof import("./session-sharing-preparation.js")>()),
  prepareSessionMutationFacts: async ({
    agentId,
    sessionKey,
  }: {
    agentId: string;
    sessionKey: string;
  }) => ({
    prepareRead: () => undefined,
    readCurrent: () => ({
      target: { agentId, canonicalKey: sessionKey, entry: { sessionId: state.currentSessionId() } },
      membership: new Set<string>(),
    }),
    release: () => {},
  }),
}));
vi.mock("./session-sharing.js", async (original) => ({
  ...(await original<typeof import("./session-sharing.js")>()),
  canReceiveSessionEvent: state.allowed,
}));

const deviceId = "iphone";
const client: GatewayClient = {
  connect: {
    minProtocol: 1,
    maxProtocol: 1,
    client: { id: "openclaw-ios", mode: "ui", platform: "ios", version: "test" },
    device: { id: deviceId, publicKey: "test", signature: "test", signedAt: 1, nonce: "test" },
    role: "operator",
    scopes: ["operator.read"],
  },
};
const key = "agent:main:private-session-name";
function setup(sessionKey = key, agentId = "main", cfg = {}) {
  const send = mockApnsRelayFetch({ ok: true, status: 200 });
  state.currentSessionId.mockReturnValue(state.sessionId);
  state.registration.mockResolvedValue({
    nodeId: deviceId,
    transport: "relay",
    relayOrigin: "https://ios-push-relay.openclaw.ai",
    relayHandle: "iphone-only",
    sendGrant: "synthetic",
    updatedAtMs: 7,
  });
  state.paired.mockReturnValue(
    [deviceId, "other-iphone"].map((id) => ({
      deviceId: id,
      roles: ["operator"],
      approvedScopes: ["operator.read"],
      tokens: { operator: { role: "operator", scopes: ["operator.read"] } },
    })),
  );
  const versions = new Map([[deviceId, { destinationHash: "initial", version: 7 }]]);
  const viewed = vi.fn<(deviceId: string, sessionKey: string) => boolean>(() => false);
  const delivery = createNotificationDelivery([createIosCompletionDestination(() => cfg, viewed)]);
  const iosCompletion = captureIosCompletion(client, versions);
  registerAgentRunContext("run", {
    sessionId: state.sessionId,
    sessionKey,
    agentId,
    iosCompletion,
  });
  const finish = (sessionKeys: string[] = [sessionKey]) =>
    delivery.handleEvent(
      "chat",
      {
        state: "final",
        sessionKey,
        runId: "run",
        message: { role: "assistant", content: "private reply" },
      },
      { sessionKeys, agentId, notificationRun: captureNotificationRunFacts("run") },
    );
  return { send, finish, versions, viewed };
}
afterEach(() => {
  clearAgentRunContext("run");
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function explicitPush(params: Record<string, unknown> = {}) {
  const respond = vi.fn();
  await pushHandlers["push.test"]({
    req: { type: "req", id: "alert", method: "push.test" },
    context: createDirectChatContext({ getRuntimeConfig: () => ({}) }),
    client,
    params: { nodeId: deviceId, sessionKey: key, title: "Report", body: "Ready", ...params },
    isWebchatConnect: () => false,
    respond,
  });
  return respond.mock.calls[0];
}

it("links an explicit push to the authorized conversation without disclosing its key", async () => {
  const { send } = setup();
  const response = await explicitPush({ expectedSessionId: state.sessionId });
  expect(response).toMatchObject([true, expect.objectContaining({ ok: true }), undefined]);
  expect(send).toHaveBeenCalledOnce();
  const raw = send.mock.calls[0]?.[1]?.body;
  if (typeof raw !== "string") {
    throw new Error("Missing JSON relay request");
  }
  expect(raw).not.toContain(key);
  expect(JSON.parse(raw).payload).toMatchObject({
    aps: { alert: { title: "Report", body: "Ready" } },
    openclaw: {
      kind: "push.test",
      sessionId: state.sessionId,
      gatewayDeviceId: expect.any(String),
    },
  });
});

it("refuses an explicit push when the session was reset or the phone cannot read it", async () => {
  const { send } = setup();
  const replacement = "ad49c0ea-5a81-4c98-9e1d-cce62b7b9e44";
  expect((await explicitPush({ expectedSessionId: replacement }))?.[0]).toBe(false);
  await state.allowed.withImplementation(
    () => false,
    async () => {
      expect(await explicitPush()).toMatchObject([false, undefined, { code: "FORBIDDEN" }]);
    },
  );
  await state.allowed.withImplementation(
    ({ client: actor }: { client: GatewayClient }) => actor === client,
    async () => {
      expect(await explicitPush()).toMatchObject([false, undefined, { code: "FORBIDDEN" }]);
    },
  );
  expect((await explicitPush({ sessionKey: " ", expectedSessionId: state.sessionId }))?.[0]).toBe(
    false,
  );
  expect(send).not.toHaveBeenCalled();
});

it("sends only one generic relay alert for the originating iPhone", async () => {
  const { finish, send } = setup();
  finish();
  finish();
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(state.registration).toHaveBeenCalledExactlyOnceWith(deviceId);
  const raw = send.mock.calls[0]?.[1]?.body;
  if (typeof raw !== "string") {
    throw new Error("Missing JSON relay request");
  }
  const body: unknown = JSON.parse(raw);
  expect(body).toEqual({
    relayHandle: "iphone-only",
    pushType: "alert",
    priority: 10,
    payload: {
      aps: {
        alert: { title: "Agent finished", body: "An agent completed its response." },
        sound: "default",
      },
      openclaw: {
        kind: "agent.finished",
        gatewayDeviceId: expect.any(String),
        sessionId: state.sessionId,
      },
    },
  });
});

it("skips unregistered, opted-out and already viewed runs", () => {
  const { finish, versions, viewed } = setup();
  expect(
    captureIosCompletion(
      client,
      new Map([["other-iphone", { destinationHash: "other", version: 7 }]]),
    ),
  ).toBeUndefined();
  expect(captureIosCompletion(undefined, versions)).toBeUndefined();
  viewed.mockReturnValue(true);
  finish();
  expect(viewed).toHaveBeenCalledWith(deviceId, key);
  expect(state.registration).not.toHaveBeenCalled();
});

it("honors an opt-out between submission and completion", () => {
  const { finish, versions } = setup();
  versions.clear();
  finish();
  expect(state.registration).not.toHaveBeenCalled();
});

it("rechecks session access after relay preparation", async () => {
  const { finish, send } = setup();
  state.allowed.mockReturnValueOnce(true).mockReturnValueOnce(false);
  finish();
  await vi.waitFor(() => expect(state.allowed).toHaveBeenCalledTimes(2));
  expect(send).not.toHaveBeenCalled();
});

it("skips a conversation replaced under the same key during delivery", async () => {
  const { finish, send } = setup();
  state.currentSessionId
    .mockReturnValueOnce(state.sessionId)
    .mockReturnValue("ad49c0ea-5a81-4c98-9e1d-cce62b7b9e44");
  finish();
  await vi.waitFor(() => expect(state.currentSessionId).toHaveBeenCalledTimes(2));
  expect(send).not.toHaveBeenCalled();
});

it("does not route an ambiguous or unscoped completion", () => {
  const { finish } = setup();
  finish([]);
  finish([key, "agent:main:elsewhere"]);
  expect(state.registration).not.toHaveBeenCalled();
});

it("delivers one authorized alert for both global aliases in a fixed store", async () => {
  const cfg = fixedStoreOwnershipConfig("/stores/shared.sqlite");
  const keys = resolveGlobalAwareNodeChatDeliveryKeys({
    cfg,
    agentId: "ops",
    sessionKey: "global",
  });
  expect(keys).toEqual(["agent:ops:global", "global"]);
  const { finish, send } = setup("global", "ops", cfg);
  finish(keys);
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(state.allowed).toHaveBeenCalledWith(expect.objectContaining({ sessionKeys: keys }));
});

it.each(["global", "agent:ops:global"])("suppresses a global viewed as %s", (viewedKey) => {
  const { finish, viewed } = setup(
    "global",
    "ops",
    fixedStoreOwnershipConfig("/stores/shared.sqlite"),
  );
  viewed.mockImplementation((_, sessionKey) => sessionKey === viewedKey);
  finish(["agent:ops:global", "global"]);
  expect(state.registration).not.toHaveBeenCalled();
});

it("does not reuse consent after a registration replacement", async () => {
  const { finish, send } = setup();
  state.registration.mockResolvedValueOnce({ nodeId: deviceId, updatedAtMs: 8 });
  finish();
  await vi.waitFor(() => expect(state.registration).toHaveBeenCalledOnce());
  expect(state.paired).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it.each(["refresh", "replace", "revoke and re-enable"] as const)(
  "binds a running completion to its original consent on %s",
  async (change) => {
    const versions = new NodeRegistry().agentFinishedPushVersions;
    const publish = (payload: Record<string, unknown>) =>
      registerNodeApnsEvent(
        { agentFinishedPushVersions: versions, logGateway: { warn: vi.fn() } },
        deviceId,
        payload,
        { resolveApnsRegistrationGeneration: () => "paired" },
      );
    const register = (version: number, token: string) => {
      const destination = { token, topic: "ai.openclaw.ios", environment: "sandbox" };
      state.register.mockResolvedValueOnce({
        ...destination,
        nodeId: deviceId,
        transport: "direct",
        updatedAtMs: version,
      });
      return publish({ ...destination, agentFinished: true });
    };
    const initialToken = "a".repeat(64);
    await expect(register(7, initialToken)).resolves.toBe("registered");
    const original = captureIosCompletion(client, versions);
    expect(original?.currentVersion()).toBe(7);
    if (change === "revoke and re-enable") {
      await expect(publish({ revokeOnly: true, agentFinished: false })).resolves.toBe("revoked");
      expect(original?.currentVersion()).toBeUndefined();
    }
    await expect(register(8, change === "replace" ? "b".repeat(64) : initialToken)).resolves.toBe(
      "registered",
    );
    expect(captureIosCompletion(client, versions)?.currentVersion()).toBe(8);
    expect(original?.currentVersion()).toBe(change === "refresh" ? 8 : undefined);
  },
);
