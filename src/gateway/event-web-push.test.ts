import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { SessionEntry } from "../config/sessions.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import { retainPreparedSessionSharingFacts } from "../config/sessions/session-accessor.sqlite-entry-cache-publication-state.js";
import { retainSessionEntryWorkerPublication } from "../config/sessions/session-accessor.sqlite-entry-worker-publication.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-run-registry.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import type { BoundWebPushSubscription } from "../infra/push-web.js";
import { readImageMetadataFromHeader } from "../media/image-header-metadata.js";
import { encodePngRgba } from "../media/png-encode.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db-lifecycle.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db-cache.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resolveGatewayAuth } from "./auth-resolve.js";
import {
  humanMentionNotificationIntent,
  type HumanMentionNotification,
} from "./notification-intent.js";
import { captureNotificationRunFacts } from "./notification-run-facts.js";
import { invalidateOperatorRolePolicy } from "./operator-role-policy.js";
import type { GatewayBroadcastOpts } from "./server-broadcast-types.js";
import { GatewayClientRegistry } from "./server/client-registry.js";
import { resolveSharedGatewaySessionGeneration } from "./server/ws-shared-generation.js";
import type { GatewayWsClient } from "./server/ws-types.js";
import {
  createTestProjection,
  holdForeground,
  seedRow,
} from "./session-row-projection.read-fixture.test-support.js";
import {
  createSessionViewerPresenceDeclarations,
  type SessionViewerPresenceDeclarations,
} from "./session-viewer-presence.js";

const mocks = vi.hoisted(() => ({
  pairing: vi.fn(),
  preparePairing: vi.fn(),
  profiles: vi.fn(),
  sessions: vi.fn(),
  readCapabilityEntry: vi.fn(),
  subscriptions: vi.fn(),
  hasSubscriptions: vi.fn(),
  sender: vi.fn(),
  send: vi.fn(),
  identity: vi.fn(),
  preferences: vi.fn(),
  rolePolicy: vi.fn(),
  canReceive: vi.fn(),
  mentionCurrent: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => {
      const logger = actual.createSubsystemLogger(subsystem);
      return subsystem === "gateway/web-push" ? { ...logger, warn: mocks.warn } : logger;
    },
  };
});

vi.mock("../infra/device-pairing-worker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/device-pairing-worker.js")>()),
  withCurrentDevicePairingSnapshot: (async (_stateDir, prepare, preparePublication) => {
    await mocks.preparePairing();
    const paired = mocks.pairing().paired;
    if (preparePublication) {
      await preparePublication();
    }
    return prepare(paired)?.start();
  }) satisfies typeof import("../infra/device-pairing-worker.js").withCurrentDevicePairingSnapshot,
}));

// mock-isolation: Control subscription snapshots and send settlement without network delivery.
vi.mock("../infra/push-web.js", () => ({
  withBoundWebPushSubscriptions: (async (stateDir, prepare) => {
    try {
      return await (await prepare(await mocks.subscriptions(stateDir), () => {}))?.start();
    } finally {
      authorityCompleted.resolve();
    }
  }) satisfies typeof import("../infra/push-web.js").withBoundWebPushSubscriptions,
  hasBoundWebPushSubscriptions: mocks.hasSubscriptions,
  prepareWebPushNotificationSender: mocks.sender,
}));

vi.mock("../state/user-profile-list.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/user-profile-list.js")>()),
  prepareUserProfileCatalog: mocks.profiles,
}));

vi.mock("./session-sharing-preparation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-sharing-preparation.js")>()),
  prepareSessionMutationFacts: mocks.sessions,
}));

vi.mock("../state/user-preferences.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/user-preferences.js")>()),
  getUserPreferenceValues: mocks.preferences,
}));

vi.mock("./operator-role-policy.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./operator-role-policy.js")>()),
  resolveOperatorRolePolicyForAssignment: mocks.rolePolicy,
}));

vi.mock("./session-sharing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-sharing.js")>()),
  canReceiveSessionEvent: mocks.canReceive,
}));

const { createWebPushNotificationDestination } = await import("./event-web-push.js");
const { createNotificationDelivery } = await import("./notification-delivery.js");
const createEventWebPushDelivery = (
  ...args: Parameters<typeof createWebPushNotificationDestination>
) => createNotificationDelivery([createWebPushNotificationDestination(...args)]);
let authorityCompleted = createDeferred();

function makeSubscription(
  id: string,
  profileId: string | null = PROFILE,
  preferences: Partial<BoundWebPushSubscription["devicePreferences"]> = {},
): BoundWebPushSubscription {
  return {
    subscriptionId: `subscription-${id}`,
    endpoint: `https://push.example.test/${id}`,
    keys: { p256dh: `p256dh-${id}`, auth: `auth-${id}` },
    createdAtMs: 1,
    updatedAtMs: 1,
    deviceId: id,
    userProfileId: profileId,
    devicePreferences: {
      enabled: true,
      label: "",
      detailLevel: "identified",
      // Every visible session; the involving-me scope has its own tests.
      sessionScope: "all",
      categories: {
        agentFinished: true,
        agentQuestion: true,
        humanMentioned: true,
        scheduledTaskFailed: true,
      },
      ...preferences,
    },
  };
}

const PROFILE = "member-1";
const REPLY = { role: "assistant", content: [{ type: "text", text: "Done." }] };

function humanMention(overrides: Partial<HumanMentionNotification> = {}): HumanMentionNotification {
  return {
    id: "mention-1",
    recipientProfileId: "bob",
    sessionKey: "agent:research:thread.1",
    agentId: "research",
    prepare: async () => {},
    isCurrent: mocks.mentionCurrent,
    ...overrides,
  };
}

function pairedOperator(deviceId: string, scopes = ["operator.read"], revokedAtMs?: number) {
  const operator = { role: "operator", scopes, revokedAtMs };
  return { deviceId, roles: ["operator"], approvedScopes: scopes, tokens: { operator } };
}

function createDelivery(
  getRuntimeConfig: () => OpenClawConfig = () => ({}),
  getSessionRowProjection: Parameters<typeof createEventWebPushDelivery>[2] = () => ({
    readCapabilityEntry: mocks.readCapabilityEntry,
  }),
) {
  return createEventWebPushDelivery(getRuntimeConfig, undefined, getSessionRowProjection);
}

function setCompletionSession() {
  mocks.sessions.mockResolvedValue({
    prepareRead: () => undefined,
    readCurrent: () => ({
      target: {
        agentId: "research",
        storePath: "/sessions/research.sqlite",
        canonicalKey: "agent:research:thread.1",
        entry: { sessionId: "session-1" },
      },
      membership: new Set<string>(),
    }),
    release: () => {},
  });
}

/** Finishes a registered run that produced an agent reply. */
function finishAgent(
  delivery = createDelivery(),
  data: { runId?: string } & Record<string, unknown> = {},
  opts?: GatewayBroadcastOpts,
) {
  const runId = data.runId ?? "run-1";
  registerAgentRunContext(runId, {});
  onTestFinished(() => clearAgentRunContext(runId));
  delivery.handleEvent(
    "chat",
    { state: "final", runId, message: REPLY, ...data },
    { ...opts, notificationRun: captureNotificationRunFacts(runId) },
  );
}

const gatewayConfig = (): OpenClawConfig => ({
  gateway: { publicOrigin: "https://gateway.example.test", controlUi: { basePath: "/operator" } },
});

function profileIdentity(profileId: string, aliases = [profileId]) {
  return { profileId, role: null, aliases: new Set(aliases) };
}

const setSubscriptions = (...subscriptions: BoundWebPushSubscription[]) =>
  mocks.subscriptions.mockResolvedValue(subscriptions);
const setPaired = (...paired: ReturnType<typeof pairedOperator>[]) =>
  mocks.pairing.mockReturnValue({ paired });

function setRecipients(...subscriptions: BoundWebPushSubscription[]) {
  setSubscriptions(...subscriptions);
  setPaired(...subscriptions.map(({ deviceId }) => pairedOperator(deviceId)));
}

const researchContext = { agentId: "research", sessionKeys: ["agent:research:thread.1"] };

type Viewers = {
  declarations: SessionViewerPresenceDeclarations;
  view: (deviceId: string | undefined, sessionKeys?: readonly string[]) => GatewayWsClient;
};

function createViewers(): Viewers {
  const clients = new GatewayClientRegistry();
  const declarations = createSessionViewerPresenceDeclarations({
    clients,
    publishPresence: () => {},
  });
  const view: Viewers["view"] = (deviceId, sessionKeys = researchContext.sessionKeys) => {
    const client: GatewayWsClient = {
      connId: `conn-${deviceId ?? "anonymous"}`,
      usesSharedGatewayAuth: false,
      socket: { readyState: 1 } as GatewayWsClient["socket"],
      connect: {
        minProtocol: 1,
        maxProtocol: 1,
        role: "operator",
        client: { id: "openclaw-control-ui", version: "test", platform: "test", mode: "webchat" },
        ...(deviceId
          ? {
              device: { id: deviceId, publicKey: "key", signature: "sig", signedAt: 1, nonce: "n" },
            }
          : {}),
      },
    };
    clients.add(client);
    declarations.replace(client.connId, sessionKeys);
    return client;
  };
  return { declarations, view };
}

function prepareSender() {
  const preparation = createDeferred<typeof mocks.send>();
  mocks.sender.mockReturnValue(preparation.promise);
  return preparation;
}

const expectSend = (expected: object) =>
  expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining(expected));
async function expectPayload(payload: object) {
  await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
  expectSend({ payload: expect.objectContaining(payload) });
}

describe("event Web Push classification", () => {
  beforeEach(() => {
    for (const runId of ["routed-run", "viewed-run"]) {
      registerAgentRunContext(runId, {});
      onTestFinished(() => clearAgentRunContext(runId));
    }
    vi.clearAllMocks();
    mocks.readCapabilityEntry.mockReset();
    setSubscriptions(makeSubscription("browser-device"));
    mocks.hasSubscriptions.mockResolvedValue(true);
    setPaired(pairedOperator("browser-device"));
    mocks.sender.mockResolvedValue(mocks.send);
    mocks.send.mockResolvedValue([]);
    mocks.preparePairing.mockResolvedValue(undefined);
    authorityCompleted = createDeferred();
    mocks.profiles.mockResolvedValue({
      readCurrentIdentity: mocks.identity,
      release: () => {},
    });
    mocks.sessions.mockResolvedValue({
      prepareRead: () => undefined,
      readCurrent: () => ({ target: null, membership: new Set<string>() }),
      release: () => {},
    });
    mocks.identity.mockImplementation(profileIdentity);
    mocks.preferences.mockResolvedValue({ values: new Map(), isCurrent: () => true });
    mocks.rolePolicy.mockReturnValue(undefined);
    mocks.canReceive.mockReturnValue(true);
    mocks.mentionCurrent.mockReturnValue(true);
  });

  afterEach(() => vi.restoreAllMocks());

  it("includes the selected avatar only for identified agent notifications", async () => {
    const identified = makeSubscription("identified");
    const privateTarget = makeSubscription("private", PROFILE, { detailLevel: "private" });
    setRecipients(identified, privateTarget);
    const pixels = Buffer.alloc(64 * 64 * 4, Buffer.from([255, 150, 0, 255]));
    const avatar = `data:image/png;base64,${encodePngRgba(pixels, 64, 64).toString("base64")}`;
    const cfg: OpenClawConfig = { agents: { entries: { research: { identity: { avatar } } } } };

    const delivery = createDelivery(() => cfg);
    finishAgent(delivery, {}, researchContext);
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(2), { timeout: 3_000 });
    const payloadFor = (subscription: BoundWebPushSubscription) =>
      mocks.send.mock.calls.find(([call]) => call.subscriptions[0] === subscription)?.[0].payload;
    const identifiedPayload = payloadFor(identified);
    expect(identifiedPayload.icon).toMatch(/^data:image\/png;base64,/);
    expect(identifiedPayload.icon.length).toBeLessThanOrEqual(2_400);
    expect(
      readImageMetadataFromHeader(Buffer.from(identifiedPayload.icon.split(",")[1], "base64")),
    ).toEqual({ width: 32, height: 32 });
    expect(payloadFor(privateTarget)).not.toHaveProperty("icon");
  });

  it.each([
    { detail: "identified", label: "Deployment review", expected: "Deployment review" },
    { detail: "detailed", label: "Deployment review", expected: "Deployment review" },
    { detail: "private", label: "Deployment review", expected: null },
    { detail: "identified", label: undefined, expected: "research" },
    { detail: "identified", label: "x".repeat(81), expected: "x".repeat(80) },
  ] as const)(
    "uses only authorized explicit completion labels ($detail, $label)",
    async ({ detail, label, expected }) => {
      const subscription = makeSubscription("browser-device");
      subscription.devicePreferences.detailLevel = detail;
      setSubscriptions(subscription);
      setCompletionSession();
      mocks.readCapabilityEntry.mockReturnValue({
        entry: {
          sessionId: "session-1",
          label,
          displayName: "Generated title",
          subject: "Content",
        },
      });
      finishAgent(
        undefined,
        { label: "Untrusted label", message: { role: "assistant", content: "Synthetic message" } },
        { agentId: "research", sessionKeys: ["agent:research:thread.1"] },
      );
      await expectPayload(
        expected === null
          ? { title: "Agent finished", body: "An agent completed its response." }
          : { title: expected, body: "Finished its response." },
      );
      if (detail === "private") {
        expect(mocks.readCapabilityEntry).not.toHaveBeenCalled();
      } else {
        expect(mocks.readCapabilityEntry).toHaveBeenCalledWith({
          agentId: "research",
          storePath: "/sessions/research.sqlite",
          key: "agent:research:thread.1",
        });
      }
    },
  );

  it.each([{ sessionKeys: ["agent:research:thread.1", "agent:research:thread.2"] }])(
    "does not choose a label without exactly one authoritative session: %j",
    async ({ sessionKeys }) => {
      setCompletionSession();
      mocks.readCapabilityEntry.mockReturnValue({
        entry: { sessionId: "session-1", label: "Deployment review" },
      });
      finishAgent(
        undefined,
        { sessionKey: "agent:research:thread.1" },
        { agentId: "research", sessionKeys },
      );
      await expectPayload({ title: "research", body: "Finished its response." });
      expect(mocks.readCapabilityEntry).not.toHaveBeenCalled();
    },
  );

  it("reads completion labels from resident metadata across renames and replacements", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const profiles = await vi.importActual<typeof import("../state/user-profile-list.js")>(
        "../state/user-profile-list.js",
      );
      mocks.profiles.mockImplementation(profiles.prepareUserProfileCatalog);
      const query = { agentId: "main", key: "agent:main:completion-label" };
      const entry = { sessionId: "completion-label", updatedAt: 1, label: "Deployment review" };
      seedRow(query, entry);
      using _ = holdForeground();
      using projection = await createTestProjection({
        cfg: { agents: { entries: { main: {} } } },
        modelCatalog: [],
      });
      await projection.ensureMaterialized();
      const captured = projection.capture(query);
      expect(captured).toBeDefined();
      const storePath = captured!.storeTarget.storePath;
      const residentQuery = { ...query, storePath };
      expect(projection.readCapabilityEntry(residentQuery)?.entry?.label).toBe(entry.label);
      mocks.sessions.mockResolvedValue({
        prepareRead: () => undefined,
        readCurrent: () => ({
          target: {
            ...query,
            storePath,
            canonicalKey: query.key,
            entry: { sessionId: entry.sessionId },
          },
          membership: new Set<string>(),
        }),
        release: () => {},
      });
      const requester = ensureProfileForEmail("completion-requester@example.test");
      const identified = makeSubscription("browser-device", requester.id);
      const detailed = makeSubscription("phone-device", requester.id);
      detailed.devicePreferences.detailLevel = "detailed";
      const privateTarget = makeSubscription("tablet-device", requester.id);
      privateTarget.devicePreferences.detailLevel = "private";
      setSubscriptions(identified, detailed, privateTarget);
      setPaired(
        pairedOperator("browser-device"),
        pairedOperator("phone-device"),
        pairedOperator("tablet-device"),
      );
      const delivery = createDelivery(undefined, () => projection);
      const scope = { agentId: query.agentId, sessionKeys: [query.key] };
      finishAgent(delivery, {}, scope);
      await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(2));
      expectSend({
        payload: expect.objectContaining({
          title: "Deployment review",
          body: "Finished its response.",
        }),
      });
      expectSend({
        payload: expect.objectContaining({ body: "An agent completed its response." }),
      });
      seedRow(query, { ...entry, updatedAt: 2, label: "Renamed session" });
      expect(projection.readCapabilityEntry(residentQuery)?.entry?.label).toBe("Renamed session");
      finishAgent(delivery, { runId: "run-2" }, scope);
      await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(4));
      expectSend({
        payload: expect.objectContaining({
          title: "Renamed session",
          body: "Finished its response.",
        }),
      });
      seedRow(query, {
        sessionId: "replacement-session",
        updatedAt: 3,
        label: "Replacement label",
      });
      expect(projection.readCapabilityEntry(residentQuery)?.entry?.sessionId).toBe(
        "replacement-session",
      );
      finishAgent(delivery, { runId: "run-3" }, scope);
      await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(6));
      expect(mocks.send.mock.calls[4]?.[0].payload.title).toBe("main");
    });
  });

  it("never obtains resident metadata for a private-only completion", async () => {
    setCompletionSession();
    const subscription = makeSubscription("browser-device");
    subscription.devicePreferences.detailLevel = "private";
    setSubscriptions(subscription);
    const getSessionRowProjection = vi.fn(() => {
      throw new Error("private metadata read");
    });
    finishAgent(
      createDelivery(undefined, getSessionRowProjection),
      {},
      {
        agentId: "research",
        sessionKeys: ["agent:research:thread.1"],
      },
    );
    await expectPayload({ body: "An agent completed its response." });
    expect(getSessionRowProjection).not.toHaveBeenCalled();
  });

  it("does not deliver label metadata when the existing access check denies a reader", async () => {
    setCompletionSession();
    mocks.canReceive.mockReturnValue(false);
    finishAgent(undefined, {}, { agentId: "research", sessionKeys: ["agent:research:thread.1"] });
    await authorityCompleted.promise;
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.readCapabilityEntry).not.toHaveBeenCalled();
  });

  it.each([undefined, { entry: { sessionId: "replacement-session", label: "Replacement label" } }])(
    "falls back when resident metadata is unavailable or replaced: %j",
    async (metadata) => {
      setCompletionSession();
      mocks.readCapabilityEntry.mockReturnValue(metadata);
      finishAgent(undefined, {}, { agentId: "research", sessionKeys: ["agent:research:thread.1"] });
      await expectPayload({ title: "research", body: "Finished its response." });
    },
  );

  it("drops a prepared avatar when identity changes during recipient preparation", async () => {
    const avatar = `data:image/png;base64,${encodePngRgba(Buffer.from([255, 150, 0, 255]), 1, 1).toString("base64")}`;
    const identity = { avatar };
    const cfg: OpenClawConfig = { agents: { entries: { research: { identity } } } };
    mocks.preparePairing.mockImplementationOnce(async () => {
      identity.avatar = "🌱";
    });

    finishAgent(
      createDelivery(() => cfg),
      {},
      researchContext,
    );
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    expect(mocks.send.mock.calls[0]?.[0].payload).not.toHaveProperty("icon");
  });

  it.each([false, true])("joins session publication (unknown: %s)", async (unknown) => {
    const sessionKey = "agent:main:publication";
    const databaseIdentity = "synthetic-web-push-publication";
    const retained = retainPreparedSessionSharingFacts({
      databaseIdentity: `file:${databaseIdentity}`,
      sessionKey,
      entry: { sessionId: "publication-session", updatedAt: 1 },
      membership: new Set<string>(),
    });
    const publication = retainSessionEntryWorkerPublication({
      agentId: "main",
      storePath: "/synthetic/web-push/sessions",
      databaseIdentity,
    });
    const pairingEntered = createDeferred();
    const publicationJoined = createDeferred();
    mocks.sessions.mockResolvedValue({
      prepareRead: () => {
        const pending = retained.prepareRead();
        publicationJoined.resolve();
        return pending;
      },
      readCurrent: () => {
        const current = retained.readCurrent();
        if (!current) {
          throw new Error("session publication unavailable");
        }
        return { target: null, membership: current.membership };
      },
      release: retained.release,
    });
    mocks.preparePairing.mockImplementationOnce(async () => {
      publication.begin([sessionKey], []);
      pairingEntered.resolve();
    });
    finishAgent(undefined, { runId: "publication-run" }, { sessionKeys: [sessionKey] });
    try {
      await pairingEntered.promise;
      await Promise.race([publicationJoined.promise, authorityCompleted.promise]);
      expect(mocks.warn).not.toHaveBeenCalled();
      expect(mocks.send).not.toHaveBeenCalled();
      publication.settle(undefined, unknown);
      await authorityCompleted.promise;
      if (unknown) {
        await vi.waitFor(() => expect(mocks.warn).toHaveBeenCalled());
        expect(mocks.send).not.toHaveBeenCalled();
      } else {
        expect(mocks.send).toHaveBeenCalledOnce();
        expect(mocks.warn).not.toHaveBeenCalled();
      }
    } finally {
      publication.settle(undefined, false);
      retained.release();
    }
  });

  it.each([
    ["question.requested", { id: "question:1" }, "ask/question%3A1"],
    [
      "chat",
      {
        state: "final",
        runId: "routed-run",
        sessionKey: "agent:research:thread.1",
        message: REPLY,
      },
      "chat/research/thread%2E1",
    ],
    [
      "cron",
      { action: "finished", jobId: "nightly", status: "error", runAtMs: 1234 },
      "automations?job=nightly&run=cron%3Anightly%3A1234",
    ],
  ] as const)("routes %s to its originating Gateway", async (event, payload, path) => {
    setPaired(pairedOperator("browser-device", ["operator.read", "operator.questions"]));
    createDelivery(gatewayConfig).handleEvent(event, payload, {
      ...researchContext,
      notificationRun: captureNotificationRunFacts("routed-run"),
    });
    await expectPayload({
      url: `${path}#gatewayUrl=wss%3A%2F%2Fgateway.example.test%2Foperator`,
    });
  });

  it.each<[string, string, (viewers: Viewers) => unknown, string[]]>([
    ["the viewing device", "chat", ({ view }) => view("phone"), ["desktop"]],
    ["no declaration", "chat", () => {}, ["phone", "desktop"]],
    [
      "a hidden document",
      "chat",
      ({ view, declarations }) => declarations.replace(view("phone").connId, []),
      ["phone", "desktop"],
    ],
    [
      "another session",
      "chat",
      ({ view }) => view("phone", ["agent:research:other"]),
      ["phone", "desktop"],
    ],
    [
      "a closed connection",
      "chat",
      ({ view }) => (view("phone").socket = { readyState: 3 } as GatewayWsClient["socket"]),
      ["phone", "desktop"],
    ],
    [
      "an invalidated connection",
      "chat",
      ({ view }) => (view("phone").invalidated = true),
      ["phone", "desktop"],
    ],
    [
      "a disconnect",
      "chat",
      ({ view, declarations }) => declarations.unsubscribe(view("phone").connId),
      ["phone", "desktop"],
    ],
    ["no device identity", "chat", ({ view }) => view(undefined), ["phone", "desktop"]],
    ["a question", "question.requested", ({ view }) => view("phone"), ["phone", "desktop"]],
  ])(
    "suppresses only the device viewing a finished session (%s)",
    async (_case, event, arrange, expected) => {
      const scopes = ["operator.read", "operator.questions"];
      setSubscriptions(makeSubscription("phone"), makeSubscription("desktop"));
      setPaired(pairedOperator("phone", scopes), pairedOperator("desktop", scopes));
      const viewers = createViewers();
      arrange(viewers);

      createEventWebPushDelivery(() => ({}), viewers.declarations).handleEvent(
        event,
        { state: "final", runId: "viewed-run", id: "question-1", message: REPLY },
        { ...researchContext, notificationRun: captureNotificationRunFacts("viewed-run") },
      );

      await authorityCompleted.promise;
      const sent = mocks.send.mock.calls.flatMap(([call]) =>
        call.subscriptions.map(({ deviceId }: BoundWebPushSubscription) => deviceId),
      );
      expect(sent).toEqual(expected);
    },
  );

  it("does not treat injected transcript updates as agent completion", async () => {
    finishAgent(undefined, {
      runId: "inject-message-1",
      message: {
        role: "assistant",
        provider: "openclaw",
        model: "gateway-injected",
      },
    });
    await Promise.resolve();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("honors implied question scopes without notifying read-only devices", async () => {
    const admin = makeSubscription("admin");
    const reviewer = makeSubscription("reviewer");
    setSubscriptions(admin, reviewer, makeSubscription("reader"));
    setPaired(
      pairedOperator("admin", ["operator.admin"]),
      pairedOperator("reviewer", ["operator.read", "operator.questions"]),
      pairedOperator("reader", ["operator.read"]),
    );
    createDelivery().handleEvent("question.requested", { id: "question\n1" });
    await expectPayload({ tag: "openclaw-question-question\\u{A}1" });
    expectSend({ subscriptions: [admin, reviewer] });
  });

  it("rereads subscriptions after transport preparation before sending", async () => {
    const preparation = prepareSender();
    setRecipients(makeSubscription("stale-device"));
    const getRuntimeConfig = vi.fn(() => ({}));
    finishAgent(createDelivery(getRuntimeConfig), {}, researchContext);
    await vi.waitFor(() => expect(mocks.sender).toHaveBeenCalledOnce());
    expect(getRuntimeConfig).not.toHaveBeenCalled();
    expect(mocks.subscriptions).not.toHaveBeenCalled();
    setSubscriptions();
    preparation.resolve(mocks.send);
    await authorityCompleted.promise;
    expect(mocks.subscriptions).toHaveBeenCalledOnce();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("skips transport preparation when no subscriptions exist", async () => {
    setSubscriptions();
    mocks.hasSubscriptions.mockResolvedValue(false);
    finishAgent(undefined, {}, researchContext);
    await vi.waitFor(() => expect(mocks.hasSubscriptions).toHaveBeenCalledOnce());
    expect(mocks.sender).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it.each([false, true])("rechecks device authority after reads (revoked: %s)", async (revoked) => {
    const subscriptions = createDeferred<BoundWebPushSubscription[]>();
    mocks.subscriptions.mockReturnValueOnce(subscriptions.promise);
    const order: string[] = [];
    let currentDevices = [pairedOperator("browser-device")];
    mocks.pairing.mockImplementation(() => {
      order.push("authority");
      queueMicrotask(() => order.push("next-microtask"));
      return { pending: [], paired: currentDevices };
    });
    mocks.send.mockImplementation(async () => {
      order.push("send");
      return [];
    });
    createDelivery().handleEvent("cron", { action: "finished", status: "error", jobId: "j" });
    await vi.waitFor(() => expect(mocks.subscriptions).toHaveBeenCalledOnce());
    expect(mocks.pairing).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    if (revoked) {
      currentDevices = [];
    }
    subscriptions.resolve([makeSubscription("browser-device")]);
    await vi.waitFor(() => expect(mocks.pairing).toHaveBeenCalledOnce());
    expect(mocks.send).toHaveBeenCalledTimes(revoked ? 0 : 1);
    expect(order).toEqual(
      revoked ? ["authority", "next-microtask"] : ["authority", "send", "next-microtask"],
    );
  });

  it.each(["preferences changed", "profile merged"] as const)(
    "refreshes recipient preferences after pairing: %s",
    async (change) => {
      const pairingStarted = createDeferred();
      const pairingReady = createDeferred();
      let profileId = "bob";
      let revision = 0;
      setSubscriptions(makeSubscription("browser-device", "bob"));
      mocks.identity.mockImplementation(() => profileIdentity(profileId, ["bob", profileId]));
      mocks.preferences.mockImplementation(async (profileIds: string[]) => {
        const preparedRevision = revision;
        return {
          values: new Map(profileIds.map((id) => [id, revision ? { agentIds: ["other"] } : {}])),
          isCurrent: () => change === "profile merged" || preparedRevision === revision,
        };
      });
      mocks.preparePairing.mockImplementationOnce(async () => {
        pairingStarted.resolve();
        await pairingReady.promise;
      });
      finishAgent(undefined, { runId: "preference-race" }, { agentId: "research" });
      await pairingStarted.promise;
      expect(mocks.send).not.toHaveBeenCalled();
      if (change === "profile merged") {
        profileId = "alice";
      }
      revision += 1;
      pairingReady.resolve();
      await authorityCompleted.promise;
      expect(mocks.send).not.toHaveBeenCalled();
    },
  );

  describe("human mention delivery", () => {
    beforeEach(() => {
      setSubscriptions(makeSubscription("browser-device", "bob"));
    });

    it("targets the recipient's canonical subscriptions, not other readers of the session", async () => {
      const bob = makeSubscription("bob-browser", "bob");
      const mergedBob = makeSubscription("bob-phone", "bob-old");
      setRecipients(
        makeSubscription("alice-browser", "alice"),
        bob,
        mergedBob,
        makeSubscription("anonymous-browser"),
      );
      mocks.identity.mockImplementation((id: string) =>
        profileIdentity(id === "bob-old" ? "bob" : id, [id]),
      );
      const delivery = createDelivery();
      delivery.handleEvent("mentions.changed", humanMention());
      expect(mocks.sender).not.toHaveBeenCalled();
      delivery.deliverMention(humanMention({ recipientProfileId: "bob-old" }));
      await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
      expectSend({
        subscriptions: [bob, mergedBob],
        payload: expect.objectContaining({ url: "chat/research/thread%2E1" }),
      });
    });

    it("records one safe default-logger warning for partial delivery failures across copy groups", async () => {
      const browser = makeSubscription("bob-browser", "bob");
      const phone = makeSubscription("bob-phone", "bob", { detailLevel: "private" });
      setRecipients(browser, phone);
      mocks.send.mockImplementation(
        async ({ subscriptions }: { subscriptions: BoundWebPushSubscription[] }) =>
          subscriptions.map((subscription) => ({
            ok: subscription.subscriptionId === browser.subscriptionId,
            subscriptionId: subscription.subscriptionId,
            error: "private transport endpoint details",
          })),
      );
      createDelivery().deliverMention(humanMention());
      await vi.waitFor(() => expect(mocks.warn).toHaveBeenCalledOnce());
      expect(mocks.warn).toHaveBeenCalledWith("event Web Push delivery failed", {
        category: "human-mentioned",
        attempted: 2,
        failed: 1,
      });
      expect(mocks.send).toHaveBeenCalledTimes(2);
    });

    it("records the raw cause and stage of an agent-finished preparation failure", async () => {
      const failure = new TypeError("synthetic invalid VAPID key", {
        cause: new Error("invalid key length"),
      });
      mocks.sender.mockRejectedValueOnce(failure);
      finishAgent(createDelivery(), { runId: "failure-run" });
      await vi.waitFor(() => expect(mocks.warn).toHaveBeenCalledOnce());
      expect(mocks.warn).toHaveBeenCalledWith("event Web Push delivery could not complete", {
        category: "agent-finished",
        stage: "sender",
        error: "synthetic invalid VAPID key | invalid key length",
        errorName: "TypeError",
        errorCode: undefined,
        stack: failure.stack,
        retry: false,
      });
    });

    it.each([
      "eligible admin",
      "device downgrade",
      "profile downgrade",
      "missing role policy",
      "generic event",
    ] as const)(
      "fences draft-session visibility without main-thread SQLite: %s",
      async (scenario) => {
        const [profiles, preferences, sessions, roles, sharing] = await Promise.all([
          vi.importActual<typeof import("../state/user-profile-list.js")>(
            "../state/user-profile-list.js",
          ),
          vi.importActual<typeof import("../state/user-preferences.js")>(
            "../state/user-preferences.js",
          ),
          vi.importActual<typeof import("./session-sharing-preparation.js")>(
            "./session-sharing-preparation.js",
          ),
          vi.importActual<typeof import("./operator-role-policy.js")>("./operator-role-policy.js"),
          vi.importActual<typeof import("./session-sharing.js")>("./session-sharing.js"),
        ]);
        mocks.profiles.mockImplementation(profiles.prepareUserProfileCatalog);
        mocks.preferences.mockImplementation(preferences.getUserPreferenceValues);
        mocks.sessions.mockImplementation(sessions.prepareSessionMutationFacts);
        mocks.rolePolicy.mockImplementation(roles.resolveOperatorRolePolicyForAssignment);
        mocks.canReceive.mockImplementation(sharing.canReceiveSessionEvent);
        await withOpenClawTestState({ scenario: "minimal" }, async () => {
          const owner = ensureProfileForEmail("draft-owner@example.test");
          const recipient = ensureProfileForEmail("draft-admin@example.test");
          setUserProfileRole(recipient.id, "admin");
          let cfg: OpenClawConfig = {
            gateway: {
              roles: {
                default: "reader",
                definitions: {
                  admin: { scopes: ["operator.admin"], sessions: { others: "write" }, agents: "*" },
                  reader: { scopes: ["operator.read"], sessions: { others: "view" }, agents: "*" },
                },
              },
            },
          };
          setRuntimeConfigSnapshot(cfg);
          const sessionKey = "agent:main:foreign-draft";
          await upsertSessionEntryCore(
            { agentId: "main", sessionKey },
            {
              sessionId: "foreign-draft",
              updatedAt: 1,
              visibility: "draft",
              createdActor: { type: "human", source: "profile", id: owner.id },
            },
          );
          if (scenario === "eligible admin") {
            // Cold-store preparation must use the persisted rows after native and worker handles close.
            await closeOpenClawAgentDatabasesAsync();
            await closeOpenClawStateDatabaseAsync();
          }
          const subscription = makeSubscription("admin-browser", recipient.id);
          setSubscriptions(subscription);
          setPaired(pairedOperator("admin-browser", ["operator.admin"]));
          const preparation = prepareSender();
          const getRuntimeConfig = vi.fn(() => cfg);
          const delivery = createDelivery(getRuntimeConfig);
          if (scenario === "generic event") {
            finishAgent(
              delivery,
              { agentId: "main" },
              { sessionKeys: [sessionKey], agentId: "main" },
            );
          } else {
            delivery.deliverMention(
              humanMention({ recipientProfileId: recipient.id, sessionKey, agentId: "main" }),
            );
          }
          expect(getRuntimeConfig).not.toHaveBeenCalled();
          if (scenario === "device downgrade") {
            setPaired(pairedOperator("admin-browser"));
          } else if (scenario === "profile downgrade") {
            setUserProfileRole(recipient.id, "reader");
            invalidateOperatorRolePolicy(recipient.id);
          } else if (scenario === "missing role policy") {
            cfg = {};
          }
          const { StatementSync } = requireNodeSqlite();
          const statements = (["get", "all", "run", "iterate"] as const).map((method) =>
            vi.spyOn(StatementSync.prototype, method),
          );
          try {
            preparation.resolve(mocks.send);
            await authorityCompleted.promise;
            expect(statements.map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0, 0]);
            if (scenario === "eligible admin") {
              expectSend({ subscriptions: [subscription] });
            } else {
              expect(mocks.send).not.toHaveBeenCalled();
            }
          } finally {
            for (const spy of statements) {
              spy.mockRestore();
            }
          }
        });
      },
    );

    it.each(["private", "identified"] as const)(
      "keeps %s mention copy label-only and PWA-routed",
      async (detailLevel) => {
        const subscription = makeSubscription("browser-device", "bob", { detailLevel });
        setSubscriptions(subscription);
        createDelivery(gatewayConfig).deliverMention(
          humanMention({ senderLabel: "Al\nice", sessionTitle: "Review\u202E" }),
        );
        await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
        expectSend({
          payload: {
            title: detailLevel === "private" ? "Mention" : "Review\\u{202E}",
            body:
              detailLevel === "private"
                ? "Someone mentioned you in a conversation."
                : "Al\\u{A}ice mentioned you.",
            tag: expect.stringMatching(/^openclaw-mention-[\w-]{43}$/u),
            renotify: false,
            url: "chat/research/thread%2E1#gatewayUrl=wss%3A%2F%2Fgateway.example.test%2Foperator",
          },
        });
      },
    );

    it.each([
      ["token revocation", () => setPaired(pairedOperator("browser-device", undefined, 1))],
      ["profile role downgrade", () => mocks.rolePolicy.mockReturnValue({ scopes: [] })],
      ["profile removal", () => mocks.identity.mockReturnValue(undefined)],
      [
        "browser account switch",
        () => setSubscriptions(makeSubscription("browser-device", "carol")),
      ],
      ["mention expiry or dismissal", () => mocks.mentionCurrent.mockReturnValue(false)],
    ] as const)("rechecks %s after sender preparation", async (_name, revoke) => {
      const preparation = prepareSender();
      const getRuntimeConfig = vi.fn(() => ({}));
      createDelivery(getRuntimeConfig).deliverMention(humanMention());
      await vi.waitFor(() => expect(mocks.sender).toHaveBeenCalledOnce());
      expect(getRuntimeConfig).not.toHaveBeenCalled();
      revoke();
      preparation.resolve(mocks.send);
      await authorityCompleted.promise;
      expect(mocks.send).not.toHaveBeenCalled();
    });

    it.each([
      { name: "disabled category", preferences: { categories: { humanMentioned: false } } },
      { name: "disabled browser", preferences: { enabled: false } },
      { name: "agent filter", preferences: { agentIds: ["other"] } },
      {
        name: "quiet hours",
        preferences: {
          quietHours: { enabled: true, startMinute: 0, endMinute: 1439, timeZone: "UTC" },
        },
      },
    ])("suppresses $name despite owner eligibility", async ({ preferences }) => {
      vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-09-01T12:00:00Z"));
      const preparation = prepareSender();
      createDelivery().deliverMention(humanMention());
      setSubscriptions(makeSubscription("browser-device", "bob", preferences));
      preparation.resolve(mocks.send);
      await authorityCompleted.promise;
      expect(mocks.send).not.toHaveBeenCalled();
      expect(mocks.mentionCurrent).toHaveReturnedWith(true);
    });

    it("refreshes the mention after awaited pairing preparation before its final send fence", async () => {
      let durable = true;
      let prepared = true;
      mocks.preparePairing.mockImplementationOnce(async () => {
        durable = false;
      });
      const prepare = vi.fn(async () => {
        prepared = durable;
      });
      mocks.mentionCurrent.mockImplementation(() => prepared);
      createDelivery().deliverMention(humanMention({ prepare }));
      await authorityCompleted.promise;
      expect(prepare).toHaveBeenCalledOnce();
      expect(mocks.mentionCurrent).toHaveBeenCalledOnce();
      expect(mocks.send).not.toHaveBeenCalled();
    });

    it("runs the mention's final owner fence without yielding before network I/O", async () => {
      const order: string[] = [];
      mocks.mentionCurrent.mockImplementation(() => {
        order.push("current");
        queueMicrotask(() => order.push("next-microtask"));
        return true;
      });
      mocks.send.mockImplementation(async () => {
        order.push("send");
        return [];
      });
      createDelivery().deliverMention(humanMention());
      await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
      expect(order).toEqual(["current", "send", "next-microtask"]);
    });
  });

  describe("shared-auth local owner", () => {
    const owner = GATEWAY_OWNER_PROFILE_ID;
    const auth = { mode: "token", token: "event-push-owner-test" } as const;
    const cfg: OpenClawConfig = {
      gateway: {
        auth,
        roles: {
          default: "guest",
          definitions: {
            guest: { scopes: ["operator.read"], agents: "*", sessions: { others: "none" } },
          },
        },
      },
    };
    const sessionKey = researchContext.sessionKeys[0]!;
    const ownerCreator = { type: "human", source: "profile", id: owner } as const;
    const foreignCreator = { ...ownerCreator, id: "other-owner" };

    function pairedOwner(
      deviceId = "owner-browser",
      scopes = ["operator.read"],
      revokedAtMs?: number,
    ) {
      const generation = resolveSharedGatewaySessionGeneration(
        resolveGatewayAuth({ authConfig: auth }),
      );
      if (!generation) {
        throw new Error("Expected shared gateway credentials");
      }
      const device = pairedOperator(deviceId, scopes, revokedAtMs);
      return {
        ...device,
        tokens: {
          operator: {
            ...device.tokens.operator,
            issuer: { kind: "shared-gateway-auth" as const, generation },
          },
        },
      };
    }

    function sessionTarget(entry: Partial<SessionEntry> = {}) {
      return {
        agentId: "research",
        canonicalKey: sessionKey,
        storeKey: sessionKey,
        storeKeys: [sessionKey],
        storePath: "/sessions/research.sqlite",
        entry: { sessionId: "owner-session", updatedAt: 1, ...entry },
      };
    }

    function useSession(target: () => ReturnType<typeof sessionTarget> | null) {
      const leases: Array<{ released: boolean }> = [];
      mocks.sessions.mockImplementation(async () => {
        const lease = { released: false };
        leases.push(lease);
        return {
          prepareRead: () => undefined,
          readCurrent: () => ({ target: target(), membership: new Set<string>() }),
          release: () => {
            lease.released = true;
          },
        };
      });
      return leases;
    }

    beforeEach(async () => {
      const [roles, sharing] = await Promise.all([
        vi.importActual<typeof import("./operator-role-policy.js")>("./operator-role-policy.js"),
        vi.importActual<typeof import("./session-sharing.js")>("./session-sharing.js"),
      ]);
      mocks.rolePolicy.mockImplementation(roles.resolveOperatorRolePolicyForAssignment);
      mocks.canReceive.mockImplementation(sharing.canReceiveSessionEvent);
      setSubscriptions(makeSubscription("owner-browser", owner));
      setPaired(pairedOwner());
    });

    it.each([
      { name: "shared", entry: {}, sent: true },
      {
        name: "owner draft",
        entry: { visibility: "draft", createdActor: ownerCreator },
        sent: true,
      },
      { name: "missing", entry: null, sent: false },
      { name: "incognito", entry: { incognito: true }, sent: false },
      {
        name: "foreign draft",
        entry: { visibility: "draft", createdActor: foreignCreator },
        sent: false,
      },
      { name: "unattributed draft", entry: { visibility: "draft" }, sent: false },
    ] satisfies Array<{ name: string; entry: Partial<SessionEntry> | null; sent: boolean }>)(
      "checks $name before delivering a completion",
      async ({ entry, sent }) => {
        useSession(() => (entry ? sessionTarget(entry) : null));
        finishAgent(
          createDelivery(() => cfg),
          {},
          researchContext,
        );
        await authorityCompleted.promise;
        expect(mocks.canReceive).toHaveReturnedWith(true);
        expect(mocks.send).toHaveBeenCalledTimes(Number(sent));
      },
    );

    it("delivers a targeted admin mention of a foreign draft", async () => {
      useSession(() => sessionTarget({ visibility: "draft", createdActor: foreignCreator }));
      setPaired(pairedOwner("owner-browser", ["operator.admin"]));
      createDelivery(() => cfg).deliverMention(humanMention({ recipientProfileId: owner }));
      await authorityCompleted.promise;
      expect(mocks.send).toHaveBeenCalledOnce();
    });

    it("keeps role-free completion and suppresses role-enforced sessionless delivery", async () => {
      useSession(() => null);
      finishAgent(
        createDelivery(() => ({ gateway: { auth } })),
        {},
        researchContext,
      );
      await authorityCompleted.promise;
      expect(mocks.send).toHaveBeenCalledOnce();
      expect(mocks.canReceive.mock.calls[0]?.[0]?.client.internal).toBeUndefined();

      authorityCompleted = createDeferred();
      createDelivery(() => cfg).handleEvent("cron", {
        action: "finished",
        jobId: "job",
        status: "error",
      });
      await authorityCompleted.promise;
      expect(mocks.send).toHaveBeenCalledOnce();
    });

    it.each([
      { name: "both scopes", scopes: ["operator.read", "operator.questions"], sent: true },
      { name: "missing questions", scopes: ["operator.read"], sent: false },
      { name: "missing read", scopes: ["operator.questions"], sent: false },
    ])("requires both question scopes ($name)", async ({ scopes, sent }) => {
      setPaired(pairedOwner("owner-browser", scopes));
      useSession(() => sessionTarget());
      createDelivery(() => cfg).handleEvent(
        "question.requested",
        { id: "question:owner", sessionKey },
        researchContext,
      );
      await authorityCompleted.promise;
      expect(mocks.send).toHaveBeenCalledTimes(Number(sent));
      if (sent) {
        expectSend({
          payload: expect.objectContaining({ tag: "openclaw-question-question:owner" }),
        });
      }
    });

    function startDetailed(leases: ReturnType<typeof useSession>) {
      const original = makeSubscription("owner-browser", owner, { detailLevel: "detailed" });
      const summaryStarted = createDeferred();
      const summary = createDeferred<string | undefined>();
      const readSummary = async () => {
        expect.soft(leases[0]?.released).toBe(true);
        summaryStarted.resolve();
        return await summary.promise;
      };
      const intent = humanMentionNotificationIntent(humanMention({ recipientProfileId: owner }));
      setSubscriptions(original);
      createDelivery(() => cfg).deliver({ ...intent, readSummary });
      return { original, summaryStarted, summary };
    }

    it("drops a dismissed recipient after the summary without reacquiring authority", async () => {
      const leases = useSession(() => sessionTarget());
      const { summaryStarted, summary } = startDetailed(leases);
      const checked = createDeferred();
      try {
        await authorityCompleted.promise;
        await summaryStarted.promise;
        expect(mocks.send).not.toHaveBeenCalled();
        mocks.mentionCurrent.mockImplementation(() => {
          checked.resolve();
          return false;
        });
        summary.resolve("Summary for a dismissed mention");
        await checked.promise;
        expect(mocks.subscriptions).toHaveBeenCalledOnce();
        expect(mocks.send).not.toHaveBeenCalled();
      } finally {
        summary.resolve("Summary for a dismissed mention");
      }
    });

    it("rechecks an admin mention's draft creator when the summary is undefined", async () => {
      const target = sessionTarget({ visibility: "draft", createdActor: ownerCreator });
      const leases = useSession(() => target);
      setPaired(pairedOwner("owner-browser", ["operator.admin"]));
      const { summaryStarted, summary } = startDetailed(leases);
      try {
        await authorityCompleted.promise;
        await summaryStarted.promise;
        expect(mocks.canReceive).toHaveReturnedWith(true);
        expect(mocks.send).not.toHaveBeenCalled();

        authorityCompleted = createDeferred();
        target.entry.createdActor = foreignCreator;
        summary.resolve(undefined);
        await authorityCompleted.promise;
        expect(mocks.subscriptions).toHaveBeenCalledTimes(2);
        expect(mocks.send).not.toHaveBeenCalled();
      } finally {
        summary.resolve(undefined);
      }
    });

    it.each([
      "revocation",
      "scope downgrade",
      "device rebind",
      "profile rebind",
      "canonical key",
      "store path",
      "session id",
      "lifecycle revision",
      "foreign draft",
      "unattributed draft",
      "incognito",
      "session removed",
      "recipient expired at send",
      "unchanged",
    ] as const)("rechecks detailed delivery after the summary (%s)", async (change) => {
      let current: ReturnType<typeof sessionTarget> | null = sessionTarget();
      const entry = current.entry;
      const leases = useSession(() => current);
      const { original, summaryStarted, summary } = startDetailed(leases);
      const order: string[] = [];
      try {
        await authorityCompleted.promise;
        await summaryStarted.promise;
        expect(mocks.send).not.toHaveBeenCalled();
        authorityCompleted = createDeferred();
        switch (change) {
          case "revocation":
            setPaired(pairedOwner("owner-browser", ["operator.read"], 1));
            break;
          case "scope downgrade":
            setPaired({ ...pairedOwner(), approvedScopes: [] });
            break;
          case "device rebind":
            setSubscriptions({ ...original, deviceId: "replacement-browser" });
            setPaired(pairedOwner("replacement-browser"));
            break;
          case "profile rebind":
            mocks.identity.mockImplementation((id: string) =>
              profileIdentity(id === "owner-alias" ? owner : id, [id]),
            );
            setSubscriptions({ ...original, userProfileId: "owner-alias" });
            break;
          case "canonical key":
            current.canonicalKey += "-replacement";
            break;
          case "store path":
            current.storePath = "/sessions/replacement.sqlite";
            break;
          case "session id":
            entry.sessionId = "replacement";
            break;
          case "lifecycle revision":
            entry.lifecycleRevision = "replacement";
            break;
          case "foreign draft":
            entry.visibility = "draft";
            entry.createdActor = foreignCreator;
            break;
          case "unattributed draft":
            entry.visibility = "draft";
            break;
          case "incognito":
            entry.incognito = true;
            break;
          case "session removed":
            current = null;
            break;
          case "recipient expired at send":
            mocks.mentionCurrent.mockReturnValueOnce(true).mockReturnValue(false);
            break;
          case "unchanged": {
            mocks.mentionCurrent.mockReturnValueOnce(true).mockImplementation(() => {
              order.push("current");
              queueMicrotask(() => order.push("next-microtask"));
              return true;
            });
            mocks.send.mockImplementation(async () => {
              order.push("send");
              return [];
            });
            const late = makeSubscription("late-browser", owner, { detailLevel: "detailed" });
            setSubscriptions(original, late);
            setPaired(pairedOwner(), pairedOwner("late-browser"));
            break;
          }
        }
        summary.resolve("A checked summary");
        await authorityCompleted.promise;
        expect(mocks.subscriptions).toHaveBeenCalledTimes(2);
        if (change === "unchanged") {
          expect(mocks.send).toHaveBeenCalledOnce();
          expectSend({
            subscriptions: [original],
            payload: expect.objectContaining({ body: "A checked summary" }),
          });
          expect(order).toEqual(["current", "send", "next-microtask"]);
        } else {
          expect(mocks.send).not.toHaveBeenCalled();
          if (change === "recipient expired at send") {
            expect(mocks.mentionCurrent).toHaveBeenCalledTimes(2);
          }
        }
      } finally {
        summary.resolve("A checked summary");
      }
    });
  });
});
