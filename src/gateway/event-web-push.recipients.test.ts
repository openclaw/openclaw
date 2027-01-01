import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadOrCreateProcessDeviceIdentityAsync } from "../infra/device-identity-async.js";
import type { BoundWebPushSubscription } from "../infra/push-web.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createWebPushNotificationDestination } from "./event-web-push.js";
import { makeSubscription, pairedOperator } from "./event-web-push.recipients.test-support.js";
import { createNotificationDelivery } from "./notification-delivery.js";
import { startPeerApprovalForNotification } from "./session-communication-approval.test-support.js";

const mocks = vi.hoisted(() => ({
  subscriptions: vi.fn(),
  paired: vi.fn(),
  send: vi.fn(),
  publicationFinished: vi.fn(),
  canReceive: vi.fn(),
  target: null as null | Record<string, unknown>,
}));

// mock-isolation: Select synthetic paired subscriptions, allow the session, capture delivery.
vi.mock("../infra/push-web.js", () => ({
  getWebPushEventBindings: (async (mayNotify) => {
    const subscriptions: readonly BoundWebPushSubscription[] = await mocks.subscriptions();
    if (!subscriptions.some(mayNotify)) {
      return undefined;
    }
    return {
      subscriptions,
      withCurrent: async (prepare, start) => {
        if (prepare) {
          await prepare();
        }
        const result = await start(subscriptions);
        mocks.publicationFinished();
        return result;
      },
    };
  }) satisfies typeof import("../infra/push-web.js").getWebPushEventBindings,
  prepareWebPushNotificationSender: async () => mocks.send,
}));
vi.mock("../infra/device-pairing-worker.js", async (importOriginal) => {
  const { pairingSnapshot } = await import("./event-web-push.recipients.test-support.js");
  return {
    ...(await importOriginal<typeof import("../infra/device-pairing-worker.js")>()),
    withCurrentDevicePairingSnapshot: pairingSnapshot(mocks.paired),
  };
});
vi.mock("./session-sharing-preparation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-sharing-preparation.js")>()),
  prepareSessionMutationFacts: async () => ({
    prepareRead: () => undefined,
    readCurrent: () => ({ target: mocks.target, membership: new Set<string>() }),
    release: () => {},
  }),
}));
vi.mock("../state/user-profile-list.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/user-profile-list.js")>()),
  prepareUserProfileCatalog: async () => ({
    readCurrentIdentity: (profileId: string) => ({
      profileId,
      role: null,
      aliases: new Set([profileId]),
    }),
    release: () => {},
  }),
}));
vi.mock("./session-sharing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-sharing.js")>()),
  canReceiveSessionEvent: mocks.canReceive,
}));

function browser(
  deviceId: string,
  detailLevel: "identified" | "detailed",
  userProfileId = "member-1",
  sessionScope: "involving-me" | "all" = "all",
): BoundWebPushSubscription {
  return makeSubscription(deviceId, userProfileId, {
    enabled: true,
    label: "",
    detailLevel,
    sessionScope,
    categories: { agentFinished: true, scheduledTaskFailed: true },
  });
}

function setBrowsers(...subscriptions: BoundWebPushSubscription[]) {
  mocks.subscriptions.mockReturnValue(subscriptions);
  mocks.paired.mockReturnValue(
    subscriptions.map(({ deviceId, devicePreferences }) => {
      const scopes = ["operator.read"];
      if (devicePreferences.categories?.agentQuestion) {
        scopes.push("operator.questions");
      }
      return pairedOperator(deviceId, scopes);
    }),
  );
}

function askingBrowser(deviceId: string) {
  const subscription = browser(deviceId, "identified");
  subscription.devicePreferences.categories = { agentQuestion: true };
  return subscription;
}

function askQuestion(
  delivery: ReturnType<typeof createNotificationDelivery>,
  ordinary = true,
  id = "backup-count",
) {
  const now = Date.now();
  delivery.handleEvent(
    "question.requested",
    {
      id,
      agentId: "research",
      sessionKey: "agent:research:main",
      questions: [{ question: "How many backups should I keep?" }],
      createdAtMs: now,
      expiresAtMs: now + 15 * 60_000,
      status: "pending",
    },
    ordinary ? { ordinaryQuestionNotice: true } : undefined,
  );
}

async function finish(
  summarize: () => Promise<string | undefined>,
  resident?: Record<string, unknown>,
) {
  createNotificationDelivery(
    [
      createWebPushNotificationDestination(
        () => ({}) as OpenClawConfig,
        undefined,
        () =>
          ({ readCapabilityEntry: () => (resident ? { entry: resident } : undefined) }) as never,
      ),
    ],
    summarize,
  ).handleEvent(
    "chat",
    {
      state: "final",
      runId: "run-1",
      sessionKey: "agent:research:main",
      message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
    },
    {
      agentId: "research",
      sessionKeys: ["agent:research:main"],
      notificationRun: { automation: false },
    },
  );
  await vi.waitFor(() => expect(mocks.send).toHaveBeenCalled());
  return mocks.send.mock.calls.map(([call]) => ({
    body: call.payload.body,
    devices: call.subscriptions.map(
      (subscription: BoundWebPushSubscription) => subscription.deviceId,
    ),
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.target = null;
  mocks.send.mockResolvedValue([]);
  mocks.publicationFinished.mockReset();
  mocks.canReceive.mockReturnValue(true);
});

it("uses one summary for detailed browsers and the identified copy for others", async () => {
  setBrowsers(
    browser("laptop", "identified"),
    browser("phone", "detailed"),
    browser("tablet", "detailed"),
  );
  const summarize = vi.fn(async () => "Fixed the login redirect. Nothing is needed from you.");

  const sent = await finish(summarize);

  expect(summarize).toHaveBeenCalledTimes(1);
  expect(mocks.send.mock.calls.map(([call]) => call.deliveryOptions.TTL)).toEqual([300, 300]);
  expect(sent).toEqual(
    expect.arrayContaining([
      { body: "Finished its response.", devices: ["laptop"] },
      {
        body: "Fixed the login redirect. Nothing is needed from you.",
        devices: ["phone", "tablet"],
      },
    ]),
  );
});

it.each([true, false])(
  "keeps only ordinary questions deliverable until their deadline (%s)",
  async (ordinary) => {
    if (ordinary) {
      await loadOrCreateProcessDeviceIdentityAsync();
    }
    setBrowsers(askingBrowser("laptop"));
    const delivery = createNotificationDelivery([createWebPushNotificationDestination(() => ({}))]);
    askQuestion(delivery, ordinary);
    await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
    const ttl = mocks.send.mock.calls[0]![0].deliveryOptions.TTL;
    expect(mocks.send.mock.calls[0]![0].payload.ordinaryQuestion).toBe(ordinary ? true : undefined);
    if (ordinary) {
      expect(ttl).toBeGreaterThan(14 * 60);
      expect(ttl).toBeLessThanOrEqual(15 * 60);
    } else {
      expect(ttl).toBe(300);
      expect(mocks.send.mock.calls[0]![0].payload).not.toHaveProperty("gatewayId");
    }
  },
);

it("distinguishes Gateway state identities when VAPID keys are shared", async () => {
  vi.stubEnv("OPENCLAW_VAPID_PUBLIC_KEY", "shared-test-public-key");
  vi.stubEnv("OPENCLAW_VAPID_PRIVATE_KEY", "shared-test-private-key");
  onTestFinished(() => vi.unstubAllEnvs());
  const gatewayIds: unknown[] = [];
  const tags: unknown[] = [];
  const topics: unknown[] = [];
  const questionId = ` ${"q".repeat(81)} `;
  for (let index = 0; index < 2; index++) {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const identity = await loadOrCreateProcessDeviceIdentityAsync();
      mocks.send.mockClear();
      mocks.publicationFinished.mockClear();
      setBrowsers(askingBrowser("laptop"));
      askQuestion(
        createNotificationDelivery([createWebPushNotificationDestination(() => ({}))]),
        true,
        questionId,
      );
      await vi.waitFor(() => expect(mocks.publicationFinished).toHaveBeenCalledOnce());
      expect(mocks.send).toHaveBeenCalledOnce();
      const gatewayId = mocks.send.mock.calls[0]![0].payload.gatewayId;
      expect(gatewayId).toBeTypeOf("string");
      expect(gatewayId).toBe(identity.deviceId);
      expect(mocks.send.mock.calls[0]![0].payload.url).toBe(
        `ask/${encodeURIComponent(questionId)}`,
      );
      gatewayIds.push(gatewayId);
      const delivered = mocks.send.mock.calls[0]![0];
      tags.push(delivered.payload.tag);
      topics.push(delivered.deliveryOptions.topic);
      askQuestion(
        createNotificationDelivery([createWebPushNotificationDestination(() => ({}))]),
        true,
        questionId,
      );
      await vi.waitFor(() => expect(mocks.publicationFinished).toHaveBeenCalledTimes(2));
      expect(mocks.send.mock.calls[1]![0].payload.tag).toBe(delivered.payload.tag);
      expect(mocks.send.mock.calls[1]![0].deliveryOptions.topic).toBe(
        delivered.deliveryOptions.topic,
      );
    });
  }
  expect(gatewayIds[0]).not.toBe(gatewayIds[1]);
  expect(tags[0]).not.toBe(tags[1]);
  expect(topics[0]).not.toBe(topics[1]);
});

it("keeps incognito questions limited to a browser currently approved as admin", async () => {
  const { canReceiveSessionEvent } =
    await vi.importActual<typeof import("./session-sharing.js")>("./session-sharing.js");
  mocks.canReceive.mockImplementation(canReceiveSessionEvent);
  mocks.target = {
    agentId: "research",
    storePath: "/sessions",
    canonicalKey: "agent:research:main",
    entry: { sessionId: "private-chat", incognito: true },
  };
  const admin = askingBrowser("admin");
  setBrowsers(admin, askingBrowser("member"), askingBrowser("unapproved"));
  const memberScopes = ["operator.read", "operator.questions"];
  mocks.paired.mockReturnValue([
    pairedOperator("admin", ["operator.admin"]),
    pairedOperator("member", memberScopes),
    { ...pairedOperator("unapproved", ["operator.admin"]), approvedScopes: memberScopes },
  ]);
  const destination = createWebPushNotificationDestination(() => ({}));
  askQuestion(createNotificationDelivery([destination]));
  await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
  expect(mocks.send.mock.calls[0]![0].subscriptions).toEqual([admin]);
});

it.each([
  { state: "pending", send: true },
  { state: "answered", send: false },
])("only sends the detailed peer approval if it is still pending ($state)", async ({ send }) => {
  const laptop = browser("laptop", "detailed");
  laptop.devicePreferences.categories = { agentQuestion: true };
  setBrowsers(laptop);
  const preparing = createDeferred();
  const summary = createDeferred<string>();
  const published = createDeferred();
  const delivery = createNotificationDelivery(
    [createWebPushNotificationDestination(() => ({}))],
    () => {
      preparing.resolve();
      return summary.promise;
    },
  );
  const { question, answer } = startPeerApprovalForNotification((event, payload, opts) =>
    delivery.handleEvent(event, payload, opts),
  );
  await preparing.promise;
  expect(mocks.send).not.toHaveBeenCalled();
  // Summary starts after the first publication; wait for the retry to reach handoff.
  mocks.publicationFinished.mockImplementationOnce(() => published.resolve());
  if (!send) {
    await answer();
  }
  summary.resolve("Pick a drink.");
  await published.promise;

  expect(mocks.send.mock.calls.map(([params]) => params.payload)).toEqual(
    send ? [expect.objectContaining({ body: "Pick a drink.", url: `ask/${question.id}` })] : [],
  );
});

it("checks pairing again after summary generation and sends only to current browsers", async () => {
  const laptop = browser("laptop", "identified");
  setBrowsers(laptop, browser("phone", "detailed"));
  const summary = createDeferred<string>();
  const summarize = vi.fn(() => summary.promise);
  const delivery = finish(summarize);
  await vi.waitFor(() => expect(summarize).toHaveBeenCalledOnce());
  const paired = mocks.paired();
  mocks.paired.mockReturnValue(
    paired.filter(({ deviceId }: { deviceId: string }) => deviceId !== "phone"),
  );
  summary.resolve("Private conversation summary.");
  expect(await delivery).toEqual([{ body: "Finished its response.", devices: ["laptop"] }]);
});

it("does not summarize without a detailed browser, and falls back when none arrives", async () => {
  setBrowsers(browser("laptop", "identified"));
  const unused = vi.fn(async () => "unused");
  expect(await finish(unused)).toEqual([{ body: "Finished its response.", devices: ["laptop"] }]);
  expect(unused).not.toHaveBeenCalled();

  mocks.send.mockClear();
  setBrowsers(browser("phone", "detailed"));
  expect(await finish(async () => undefined)).toEqual([
    { body: "Finished its response.", devices: ["phone"] },
  ]);
});

it("sends agent finished for sessions involving each person unless they chose all", async () => {
  mocks.target = {
    agentId: "research",
    storePath: "/sessions",
    canonicalKey: "agent:research:main",
    entry: { sessionId: "s1" },
  };
  const mention = { generation: "g", sequence: 1, timestamp: 1 };
  const resident = {
    sessionId: "s1",
    owner: { actor: { type: "human", id: "owner" } },
    participants: [
      { identity: { type: "profile", id: "prompter" } },
      { identity: { type: "profile", id: "hider" } },
    ],
    profileInvolvement: {
      key: "agent:research:main",
      profiles: {
        mentioned: { hidden: false, updatedAt: 1, lastMention: mention },
        hider: { hidden: true, updatedAt: 2 },
      },
    },
  };
  setBrowsers(
    browser("owner", "identified", "owner", "involving-me"),
    browser("prompter", "identified", "prompter", "involving-me"),
    browser("mentioned", "identified", "mentioned", "involving-me"),
    browser("hider", "identified", "hider", "involving-me"),
    browser("bystander", "identified", "bystander", "involving-me"),
    browser("everything", "identified", "everything", "all"),
  );
  const [sent] = await finish(async () => undefined, resident);
  expect(sent?.devices.toSorted()).toEqual(["everything", "mentioned", "owner", "prompter"]);
});

it("escapes display labels but preserves the raw agent filter", async () => {
  const agentId = "agent\n\u202E";
  const subscription = browser("laptop", "identified");
  subscription.devicePreferences.agentIds = [agentId];
  setBrowsers(subscription);
  createNotificationDelivery([
    createWebPushNotificationDestination(() => ({}) as OpenClawConfig),
  ]).handleEvent(
    "cron",
    { action: "finished", status: "error", jobId: "nightly", job: { name: "Nightly" } },
    { agentId },
  );
  await vi.waitFor(() => expect(mocks.send).toHaveBeenCalled());
  expect(mocks.send.mock.calls[0]?.[0].payload).toMatchObject({
    title: "agent\\u{A}\\u{202E}",
    body: "Nightly failed. Check Automations in OpenClaw.",
  });
});

it("sends only failed cron terminal events", async () => {
  setBrowsers(browser("laptop", "identified"));
  const delivery = createNotificationDelivery([
    createWebPushNotificationDestination(() => ({}) as OpenClawConfig),
  ]);
  delivery.handleEvent("cron", { action: "finished", jobId: "cron-1", status: "ok" });
  expect(mocks.send).not.toHaveBeenCalled();
  delivery.handleEvent("cron", {
    action: "finished",
    jobId: "cron-1",
    status: "error",
    job: { name: "Nightly\u2028run" },
  });
  await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
  expect(mocks.send.mock.calls[0]?.[0].payload).toMatchObject({
    title: "Nightly\\u{2028}run",
    body: "An automation run failed. Check Automations in OpenClaw.",
  });
});

it("waits for final completion after a parent yields to its children", async () => {
  setBrowsers(browser("laptop", "identified"));
  const delivery = createNotificationDelivery([
    createWebPushNotificationDestination(() => ({}) as OpenClawConfig),
  ]);
  const notificationRun = { automation: false };
  delivery.handleEvent("chat", { state: "delta", runId: "run-1" });
  delivery.handleEvent(
    "chat",
    { state: "final", runId: "run-1", yielded: true, message: { role: "assistant", content: [] } },
    { notificationRun },
  );
  await Promise.resolve();
  expect(mocks.send).not.toHaveBeenCalled();
  delivery.handleEvent(
    "chat",
    {
      state: "final",
      runId: "run-1",
      sessionKey: "agent:research:main",
      message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
    },
    { agentId: "research", sessionKeys: ["agent:research:main"], notificationRun },
  );
  await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledOnce());
  expect(mocks.send.mock.calls[0]?.[0].payload).toMatchObject({
    tag: "openclaw-agent-finished-run-1",
    url: "chat/research",
  });
});
