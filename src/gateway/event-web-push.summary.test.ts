import { beforeEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { BoundWebPushSubscription } from "../infra/push-web.js";
import { createWebPushNotificationDestination } from "./event-web-push.js";
import { createNotificationDelivery } from "./notification-delivery.js";

const mocks = vi.hoisted(() => ({ subscriptions: vi.fn(), paired: vi.fn(), send: vi.fn() }));

// mock-isolation: Select synthetic paired subscriptions, allow the session, capture delivery.
vi.mock("../infra/push-web.js", () => ({
  withBoundWebPushSubscriptions: (async (_stateDir, prepare) =>
    (
      await prepare(mocks.subscriptions(), () => {})
    )?.start()) satisfies typeof import("../infra/push-web.js").withBoundWebPushSubscriptions,
  hasBoundWebPushSubscriptions: async () => true,
  prepareWebPushNotificationSender: async () => mocks.send,
}));
vi.mock("../infra/device-pairing-worker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/device-pairing-worker.js")>()),
  withCurrentDevicePairingSnapshot: (async (_stateDir, prepare, preparePublication) => {
    await preparePublication?.();
    return prepare(mocks.paired())?.start();
  }) satisfies typeof import("../infra/device-pairing-worker.js").withCurrentDevicePairingSnapshot,
}));
vi.mock("./session-sharing-preparation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-sharing-preparation.js")>()),
  prepareSessionMutationFacts: async () => ({
    prepareRead: () => undefined,
    readCurrent: () => ({ target: null, membership: new Set<string>() }),
    release: () => {},
  }),
}));
vi.mock("./session-sharing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-sharing.js")>()),
  canReceiveSessionEvent: () => true,
}));

function browser(
  deviceId: string,
  detailLevel: "identified" | "detailed",
): BoundWebPushSubscription {
  return {
    subscriptionId: `subscription-${deviceId}`,
    endpoint: `https://push.example.test/${deviceId}`,
    keys: { p256dh: "synthetic-key", auth: "synthetic-auth" },
    createdAtMs: 1,
    updatedAtMs: 1,
    deviceId,
    userProfileId: null,
    devicePreferences: {
      enabled: true,
      label: "",
      detailLevel,
      categories: { agentFinished: true },
    },
  };
}

function setBrowsers(...subscriptions: BoundWebPushSubscription[]) {
  mocks.subscriptions.mockReturnValue(subscriptions);
  mocks.paired.mockReturnValue(
    subscriptions.map(({ deviceId }) => ({
      deviceId,
      roles: ["operator"],
      approvedScopes: ["operator.read"],
      tokens: { operator: { role: "operator", scopes: ["operator.read"] } },
    })),
  );
}

async function finish(summarize: () => Promise<string | undefined>) {
  createNotificationDelivery(
    [createWebPushNotificationDestination(() => ({}) as OpenClawConfig)],
    summarize,
  ).handleEvent(
    "chat",
    {
      state: "final",
      runId: "run-1",
      sessionKey: "agent:research:main",
      message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
    },
    { agentId: "research", sessionKeys: ["agent:research:main"] },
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
  mocks.send.mockResolvedValue([]);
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
  expect(sent).toEqual(
    expect.arrayContaining([
      { body: "research: An agent completed its response.", devices: ["laptop"] },
      {
        body: "research: Fixed the login redirect. Nothing is needed from you.",
        devices: ["phone", "tablet"],
      },
    ]),
  );
});

it("does not summarize without a detailed browser, and falls back when none arrives", async () => {
  setBrowsers(browser("laptop", "identified"));
  const unused = vi.fn(async () => "unused");
  expect(await finish(unused)).toEqual([
    { body: "research: An agent completed its response.", devices: ["laptop"] },
  ]);
  expect(unused).not.toHaveBeenCalled();

  mocks.send.mockClear();
  setBrowsers(browser("phone", "detailed"));
  expect(await finish(async () => undefined)).toEqual([
    { body: "research: An agent completed its response.", devices: ["phone"] },
  ]);
});
