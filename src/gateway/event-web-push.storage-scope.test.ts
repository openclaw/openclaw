import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import type { PairedDevice } from "../infra/device-pairing.types.js";
import { normalizeWebPushDevicePreferences } from "../infra/push-web-preferences.js";
import {
  getWebPushEventBindings,
  hashWebPushEndpoint,
  upsertWebPushSubscription,
  setWebPushSubscriptionPreferences,
  withBoundWebPushSubscriptionByEndpoint,
  withBoundWebPushSubscriptions,
  type BoundWebPushSubscription,
} from "../infra/push-web-store.js";
import type { WebPushWorkerOperations } from "../infra/push-web-store.worker-contract.js";
import type { prepareWebPushNotificationSender } from "../infra/push-web.js";
import { SQLITE_WORKER_MAX_REQUESTS_PER_WORKER } from "../infra/sqlite-worker-broker.js";
import type { SqliteWorkerCommand } from "../infra/sqlite-worker-contract.js";
import { createWarnLogCapture } from "../logging/test-helpers/warn-log-capture.js";
import {
  captureOpenClawStateDatabaseReadAdmission,
  closeOpenClawStateDatabaseByPathAsync,
} from "../state/openclaw-state-db-cache.js";
import type { OpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.types.js";
import { createWebPushNotificationDestination } from "./event-web-push.js";
import { createNotificationDelivery } from "./notification-delivery.js";
import { withCurrentWebPushAuthority } from "./web-push-authority.js";

type PreparedSender = Awaited<ReturnType<typeof prepareWebPushNotificationSender>>;
type WebPushCommand = SqliteWorkerCommand<WebPushWorkerOperations>;
type UpsertInput = WebPushWorkerOperations["webPush.upsertWebPushSubscription"]["input"];

const mocks = vi.hoisted(() => ({
  captureContext: vi.fn(),
  executeWorker: vi.fn(),
  workerUpsert: vi.fn(),
  prepareSender: vi.fn<() => Promise<void>>(),
  preparedSend: vi.fn<PreparedSender>(),
  listPairedDevices: vi.fn<() => PairedDevice[] | Promise<PairedDevice[]>>(),
  nativeDatabaseOpen: vi.fn(),
  prepareSessionFacts: vi.fn(),
  observeLease: vi.fn(),
}));

vi.mock("../shared/keyed-fifo-lease.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../shared/keyed-fifo-lease.js")>();
  return {
    ...actual,
    createKeyedFifoLeaseRegistry: (key: symbol) => {
      const registry = actual.createKeyedFifoLeaseRegistry(key);
      if (key !== Symbol.for("openclaw.webPushStoreLeases")) {
        return registry;
      }
      return {
        reserve: (keys: readonly string[]) => {
          const lease = registry.reserve(keys);
          if (!lease) {
            return lease;
          }
          mocks.observeLease(1);
          return {
            wait: () => lease.wait(),
            release: () => {
              lease.release();
              mocks.observeLease(-1);
            },
          };
        },
      };
    },
  };
});

vi.mock("node:sqlite", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:sqlite")>()),
  DatabaseSync: function DatabaseSync() {
    mocks.nativeDatabaseOpen();
    throw new Error("unexpected native SQLite in pure Web Push ordering control");
  },
}));

vi.mock("../state/openclaw-state-worker-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/openclaw-state-worker-context.js")>()),
  captureOpenClawStateWorkerContext: mocks.captureContext,
  captureOpenClawStateReadContext: mocks.captureContext,
}));
// mock-isolation: Exercise ordering with a synthetic worker context and no real state database.
vi.mock("../state/openclaw-state-worker-store.js", () => ({
  executeOpenClawStateWorker: mocks.executeWorker,
  runOpenClawStateWorkerOperation: async (
    captured: OpenClawStateWorkerContext,
    operation: (scope: { execute: (command: WebPushCommand) => Promise<unknown> }) => unknown,
  ) =>
    operation({
      execute: async (command) =>
        command.type === "webPush.upsertWebPushSubscription"
          ? { subscription: mocks.workerUpsert(command.input) }
          : mocks.executeWorker(captured, command),
    }),
}));
vi.mock("../infra/push-web.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/push-web.js")>()),
  // Keep every store operation real; only the prepared provider is deferred.
  prepareWebPushNotificationSender: async () => {
    await mocks.prepareSender();
    return mocks.preparedSend;
  },
}));
// mock-isolation: Hold synthetic pairing replies without starting the real SQLite worker.
vi.mock("../infra/device-pairing-worker.js", () => ({
  withCurrentDevicePairingSnapshot: async <T>(
    _stateDir: string | undefined,
    prepare: (paired: PairedDevice[]) => { start: () => T } | undefined,
    preparePublication?: () => Promise<void>,
    withPublication?: <Result>(start: () => Result) => Promise<Result>,
  ) => {
    const read = mocks.listPairedDevices();
    const paired = read instanceof Promise ? await read : read;
    if (preparePublication) {
      await preparePublication();
    }
    const start = () => ({ value: prepare(paired)?.start() });
    return (withPublication ? await withPublication(start) : start()).value;
  },
}));
vi.mock("../infra/device-pairing.js", () => ({
  hasEffectivePairedDeviceRole: () => true,
}));
vi.mock("../state/user-profile-list.js", () => ({
  prepareUserProfileCatalog: async () => ({
    readCurrentIdentity: (profileId: string) => ({
      profileId,
      aliases: new Set([profileId]),
      role: null,
    }),
    release: () => {},
  }),
}));
vi.mock("../state/user-preferences.js", () => ({
  getUserPreferenceValues: async () => ({ values: new Map(), isCurrent: () => true }),
}));
vi.mock("./operator-role-policy.js", () => ({
  resolveOperatorRolePolicyForAssignment: () => undefined,
}));
vi.mock("./session-sharing.js", () => ({ canReceiveSessionEvent: () => true }));
vi.mock("./session-sharing-preparation.js", () => ({
  prepareSessionMutationFacts: mocks.prepareSessionFacts,
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.prepareSender.mockResolvedValue(undefined);
});
afterEach(() => expect(mocks.nativeDatabaseOpen).not.toHaveBeenCalled());

function mockCapturedContext() {
  const stateDir = `/synthetic/webpush-storage-scope-${randomUUID()}`;
  const databasePath = `${stateDir}/openclaw.sqlite`;
  const context: OpenClawStateWorkerContext = {
    environment: { OPENCLAW_STATE_DIR: stateDir },
    admission: {
      coordinationKey: `path:${databasePath}`,
      databasePath,
      identity: { key: `path:${databasePath}`, canonicalPath: databasePath },
      isCurrent: () => true,
      assertCurrent: () => {},
    },
  };
  mocks.captureContext.mockReturnValue(context);
  return stateDir;
}

function upsertBinding(stateDir: string, userProfileId: string | null, nowMs: number) {
  const endpoint = "https://push.example.test/scope";
  return upsertWebPushSubscription({
    stateDir,
    endpoint,
    endpointHash: hashWebPushEndpoint(endpoint),
    keys: { p256dh: "synthetic-p256dh", auth: "synthetic-auth" },
    binding: { deviceId: "browser-device", userProfileId },
    candidateSubscriptionId: "scope-subscription",
    nowMs,
  });
}

function mockStore(
  reads: Partial<
    Record<WebPushCommand["type"], (current: BoundWebPushSubscription | undefined) => unknown>
  >,
  onUpsert?: (current: BoundWebPushSubscription) => void,
  preferences?: Parameters<typeof normalizeWebPushDevicePreferences>[0],
) {
  let current: BoundWebPushSubscription | undefined;
  mocks.workerUpsert.mockImplementation((params: UpsertInput) => {
    current = {
      subscriptionId: params.candidateSubscriptionId,
      endpoint: params.endpoint,
      keys: params.keys,
      createdAtMs: 1,
      updatedAtMs: params.nowMs,
      ...expectDefined(params.binding, "synthetic browser binding"),
      devicePreferences: normalizeWebPushDevicePreferences(preferences),
    };
    onUpsert?.(current);
    return current;
  });
  mocks.executeWorker.mockImplementation(
    async (_context: OpenClawStateWorkerContext, command: WebPushCommand) => {
      const read = reads[command.type];
      if (!read) {
        throw new Error(`unexpected synthetic worker command: ${command.type}`);
      }
      return read(current);
    },
  );
  return { current: () => current };
}

function outcome(promise: Promise<unknown>) {
  return promise.then(
    () => undefined,
    (error: unknown) => error,
  );
}

it("keeps stored privacy settings after an uncertain write and browser reconnect", async () => {
  const stateDir = mockCapturedContext();
  const uncertain = new Error("missing worker reply");
  const store = mockStore(
    {
      "webPush.listBoundWebPushSubscriptions": (current) => [current],
      "webPush.setWebPushSubscriptionPreferences": () => {
        throw uncertain;
      },
    },
    undefined,
    { detailLevel: "private" },
  );
  const first = expectDefined(await upsertBinding(stateDir, "profile-a", 1), "registered browser");
  const bindings = expectDefined(
    await getWebPushEventBindings(() => true),
    "event binding snapshot",
  );
  await expect(
    setWebPushSubscriptionPreferences({
      stateDir,
      endpoint: first.endpoint,
      expectedDeviceId: "browser-device",
      expectedUserProfileId: "profile-a",
      preferences: normalizeWebPushDevicePreferences({ detailLevel: "detailed" }),
    }),
  ).rejects.toThrow(uncertain);
  await upsertBinding(stateDir, "profile-a", 2);
  await expect(bindings.withCurrent(undefined, (rows) => rows)).resolves.toEqual([]);

  const refreshed = expectDefined(
    await getWebPushEventBindings(() => true),
    "refreshed event binding snapshot",
  );
  await expect(bindings.withCurrent(undefined, (rows) => rows)).resolves.toEqual([store.current()]);
  expect(refreshed.subscriptions[0]?.devicePreferences.detailLevel).toBe("private");
});

it("shares storage across events and applies interleaved writes and revocations at send", async () => {
  const stateDir = mockCapturedContext();
  const scopes = ["operator.read"];
  const operator = { token: "synthetic-token", role: "operator", scopes, createdAtMs: 1 };
  const pairedDevices = ["browser-device", "revoked-browser", "stable-browser"].map((deviceId) => ({
    deviceId,
    publicKey: "synthetic-public-key",
    approvedScopes: scopes,
    tokens: { operator },
    createdAtMs: 1,
    approvedAtMs: 1,
  }));
  const pairingSelected = createDeferred();
  const pairingReply = createDeferred<PairedDevice[]>();
  mocks.listPairedDevices.mockImplementation(() => {
    pairingSelected.resolve();
    return pairingReply.promise;
  });
  const selected = createDeferred();
  const releaseReply = createDeferred();
  const senderGate = createDeferred();
  const providerResult = createDeferred<Awaited<ReturnType<PreparedSender>>>();
  const sent = new Map<string, Parameters<PreparedSender>[0]["subscriptions"]>();
  mocks.prepareSender.mockImplementation(() => senderGate.promise);
  const eventsBefore = 160;
  const eventsAfter = 10;
  let reads = 0;
  const warnings = createWarnLogCapture("web-push-storage-scope");
  onTestFinished(() => warnings.cleanup());

  mockStore(
    {
      "webPush.hasBoundWebPushSubscriptions": () => true,
      "webPush.listBoundWebPushSubscriptions": async (current) => {
        const row = structuredClone(expectDefined(current, "SELECT source binding"));
        reads++;
        if (reads === 1) {
          selected.resolve();
          await releaseReply.promise;
        }
        return [
          row,
          ...["revoked-browser", "stable-browser"].map((id) =>
            Object.assign({}, row, {
              endpoint: `https://push.example.test/${id}`,
              subscriptionId: id,
              deviceId: id,
              userProfileId: null,
            }),
          ),
        ];
      },
    },
    undefined,
    { categories: { scheduledTaskFailed: true } },
  );
  mocks.preparedSend.mockImplementation(({ payload, subscriptions }) => {
    sent.set(expectDefined(payload.tag, "event tag"), subscriptions);
    return providerResult.promise;
  });
  await upsertBinding(stateDir, "profile-a", 1);
  const delivery = createNotificationDelivery([createWebPushNotificationDestination(() => ({}))]);
  const emit = (key: string) =>
    delivery.handleEvent("cron", { action: "finished", status: "error", jobId: key });
  emit("before-0");
  await selected.promise;
  for (let index = 1; index < eventsBefore; index++) {
    emit(`before-${index}`);
  }
  const mutation = upsertBinding(stateDir, "profile-b", 2);
  const mutationFailure = outcome(mutation);
  for (let index = 0; index < eventsAfter; index++) {
    emit(`after-${index}`);
  }

  try {
    await nextTurn();
    expect(reads).toBe(1);
    expect(mocks.workerUpsert).toHaveBeenCalledOnce();
    releaseReply.resolve();
    expect(await mutationFailure).toBeUndefined();
    await vi.waitFor(() => expect(mocks.prepareSender).toHaveBeenCalled());
    await nextTurn();
    expect(mocks.prepareSender.mock.calls.length).toBeLessThan(
      SQLITE_WORKER_MAX_REQUESTS_PER_WORKER,
    );
    senderGate.resolve();
    await pairingSelected.promise;
    await nextTurn();
    expect(mocks.listPairedDevices.mock.calls.length).toBeLessThan(
      SQLITE_WORKER_MAX_REQUESTS_PER_WORKER,
    );
    expect(sent.size).toBe(0);
    pairingReply.resolve(pairedDevices.filter(({ deviceId }) => deviceId !== "revoked-browser"));
    await vi.waitFor(() => expect(sent.size).toBe(eventsBefore + eventsAfter));
    expect(reads).toBe(2);
    for (const [tag, subscriptions] of sent) {
      expect(subscriptions).toMatchObject(
        tag.includes("before-")
          ? [{ deviceId: "stable-browser", userProfileId: null }]
          : [
              { deviceId: "browser-device", userProfileId: "profile-b" },
              { deviceId: "stable-browser", userProfileId: null },
            ],
      );
    }
  } finally {
    releaseReply.resolve();
    senderGate.resolve();
    pairingReply.resolve(pairedDevices);
    providerResult.resolve([]);
    await Promise.allSettled([mutation]);
    await nextTurn();
  }
  expect(await warnings.findText("event Web Push")).toBeUndefined();
});

it("uses resident category, mute, and viewer facts before reading browser bindings", async () => {
  const stateDir = mockCapturedContext();
  const scopes = ["operator.read"];
  mocks.listPairedDevices.mockReturnValue([
    {
      deviceId: "browser-device",
      publicKey: "synthetic-public-key",
      approvedScopes: scopes,
      tokens: { operator: { token: "synthetic-token", role: "operator", scopes, createdAtMs: 1 } },
      createdAtMs: 1,
      approvedAtMs: 1,
    },
  ]);
  mockStore(
    {
      "webPush.listBoundWebPushSubscriptions": (current) => [current],
      "webPush.setWebPushSubscriptionPreferences": () => true,
    },
    undefined,
    { categories: { scheduledTaskFailed: true, agentFinished: true } },
  );
  const subscription = expectDefined(await upsertBinding(stateDir, null, 1), "registered browser");
  mocks.preparedSend.mockResolvedValue([]);
  const viewers = { isViewedOnDevice: vi.fn(() => true) };
  const delivery = createNotificationDelivery([
    createWebPushNotificationDestination(() => ({}), viewers),
  ]);
  const cron = { action: "finished", status: "error", jobId: "scope-job" };
  delivery.handleEvent("cron", cron);
  await vi.waitFor(() => expect(mocks.preparedSend).toHaveBeenCalledOnce());

  const sessionKey = "agent:main:scope";
  delivery.handleEvent(
    "chat",
    { state: "final", sessionKey, message: { role: "assistant" } },
    {
      sessionKeys: [sessionKey],
      notificationRun: { automation: false },
    },
  );
  delivery.handleEvent("question.requested", { id: "disabled-category" });
  delivery.handleEvent("cron", { ...cron, status: "ok" });
  await nextTurn();
  expect(viewers.isViewedOnDevice).toHaveBeenCalledWith("browser-device", sessionKey);
  expect(mocks.listPairedDevices).toHaveBeenCalledOnce();
  expect(mocks.executeWorker).toHaveBeenCalledOnce();

  await setWebPushSubscriptionPreferences({
    stateDir,
    endpoint: subscription.endpoint,
    expectedDeviceId: "browser-device",
    expectedUserProfileId: null,
    preferences: normalizeWebPushDevicePreferences({ enabled: false }),
  });
  delivery.handleEvent("cron", cron);
  await nextTurn();
  expect(mocks.preparedSend).toHaveBeenCalledOnce();
  expect(mocks.executeWorker.mock.calls.map(([, command]) => command.type)).toEqual([
    "webPush.listBoundWebPushSubscriptions",
    "webPush.setWebPushSubscriptionPreferences",
  ]);
});

function prepareQueuedRead(readError?: Error) {
  const stateDir = mockCapturedContext();
  const selected = createDeferred();
  const releaseReply = createDeferred();
  mockStore({
    "webPush.listBoundWebPushSubscriptions": async () => {
      selected.resolve();
      await releaseReply.promise;
      if (readError) {
        throw readError;
      }
      return [];
    },
  });
  return { stateDir, selected, releaseReply };
}

it("keeps browser storage responsive while notification session facts load", async () => {
  const stateDir = mockCapturedContext();
  const entered = createDeferred();
  const release = createDeferred();
  const provider = createDeferred();
  const factsReleased = vi.fn();
  mocks.prepareSessionFacts.mockImplementation(async () => {
    entered.resolve();
    await release.promise;
    return {
      prepareRead: () => undefined,
      readCurrent: () => ({ target: null, membership: new Set<string>() }),
      release: factsReleased,
    };
  });
  mockStore({
    "webPush.listBoundWebPushSubscriptions": (current) => [current],
    "webPush.findBoundWebPushSubscriptionByEndpoint": (current) => current,
  });
  mocks.listPairedDevices.mockReturnValue([]);
  await upsertBinding(stateDir, "profile-a", 1);
  const start = vi.fn(() => provider.promise);
  const delivery = withCurrentWebPushAuthority(
    { stateDir, getRuntimeConfig: () => ({}), sessionKeys: ["agent:main:scope"] },
    (authority) => {
      expect(authority.subscriptions[0]?.userProfileId).toBe("profile-b");
      return { start };
    },
  );
  await entered.promise;
  const browserFinished = vi.fn();
  const browser = (async () => {
    await upsertBinding(stateDir, "profile-b", 2);
    await withBoundWebPushSubscriptionByEndpoint(
      { stateDir, endpoint: "https://push.example.test/scope" },
      (subscription) => ({
        start: () => expect(subscription?.userProfileId).toBe("profile-b"),
      }),
    );
    browserFinished();
  })();
  try {
    await nextTurn();
    expect(browserFinished).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
    release.resolve();
    await nextTurn();
    expect(start).toHaveBeenCalledOnce();
    expect(
      factsReleased,
      "provider completion must not retain session facts",
    ).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
    provider.resolve();
    await Promise.allSettled([browser, delivery]);
  }
});

it.each([
  {
    budget: "request count",
    count: SQLITE_WORKER_MAX_REQUESTS_PER_WORKER - 1,
    profile: "profile-b",
  },
  {
    budget: "request count while an event read waits",
    count: SQLITE_WORKER_MAX_REQUESTS_PER_WORKER,
    profile: "profile-b",
    eventRead: true,
  },
  { budget: "input bytes", count: 3, profile: "x".repeat(20 * 1024 * 1024) },
])(
  "rejects excess $budget work before storage and readmits after settlement",
  async ({ count, profile, eventRead }) => {
    const { stateDir, selected, releaseReply } = prepareQueuedRead();
    await upsertBinding(stateDir, "profile-a", 1);
    const read = eventRead
      ? getWebPushEventBindings(() => true)
      : withBoundWebPushSubscriptions(stateDir, () => ({ start: () => undefined }));
    await selected.promise;
    const queued = Array.from({ length: count }, (_, index) =>
      upsertBinding(stateDir, profile, index + 2),
    );
    const overflow = upsertBinding(stateDir, profile, count + 2);
    const refusal = outcome(overflow);
    try {
      expect(await Promise.race([refusal, nextTurn()])).toMatchObject({ code: "overloaded" });
      expect(mocks.executeWorker).toHaveBeenCalledOnce();
      expect(mocks.workerUpsert).toHaveBeenCalledOnce();
    } finally {
      releaseReply.resolve();
      await Promise.allSettled([read, ...queued, overflow]);
    }
    await expect(upsertBinding(stateDir, profile, count + 3)).resolves.toMatchObject({
      subscriptionId: "scope-subscription",
    });
    expect(mocks.workerUpsert).toHaveBeenCalledTimes(count + 2);
  },
);

it.each(["read rejection", "preparation exception"] as const)(
  "settles waiting mutations after a %s",
  async (failure) => {
    const error = new Error(`synthetic ${failure}`);
    const { stateDir, selected, releaseReply } = prepareQueuedRead(
      failure === "read rejection" ? error : undefined,
    );
    await upsertBinding(stateDir, "profile-a", 1);
    const read = withBoundWebPushSubscriptions(stateDir, () => {
      throw error;
    });
    const readResult = outcome(read);
    await selected.promise;
    const mutationSettled = vi.fn();
    const mutation = upsertBinding(stateDir, "profile-b", 2).then(mutationSettled);
    try {
      releaseReply.resolve();
      await expect(readResult).resolves.toBe(error);
      await nextTurn();
      expect(mutationSettled).toHaveBeenCalledOnce();
      expect(mocks.workerUpsert).toHaveBeenCalledTimes(2);
    } finally {
      releaseReply.resolve();
      await Promise.allSettled([read, mutation]);
    }
  },
);

it("canonical close seals retained and new admissions and joins the held binding read", async () => {
  const { selected, releaseReply } = prepareQueuedRead();
  // Identity capture inspects missing-path ancestors; this test never creates the directory or DB.
  const stateDir = path.join(os.tmpdir(), `openclaw-webpush-close-${randomUUID()}`);
  const databasePath = path.join(stateDir, "state.sqlite");
  mocks.captureContext.mockImplementation((): OpenClawStateWorkerContext => ({
    environment: { OPENCLAW_STATE_DIR: stateDir },
    admission: captureOpenClawStateDatabaseReadAdmission(databasePath),
  }));
  const start = vi.fn();
  const read = withBoundWebPushSubscriptions(stateDir, () => ({ start }));
  const readResult = outcome(read);
  await selected.promise;
  const queuedMutation = upsertBinding(stateDir, "profile-b", 2);
  const mutationResult = outcome(queuedMutation);
  const closed = vi.fn();
  const closing = closeOpenClawStateDatabaseByPathAsync(databasePath).then(closed);
  const postSealMutation = upsertBinding(stateDir, "profile-c", 3);
  try {
    await expect(postSealMutation).rejects.toMatchObject({
      code: "STATE_DATABASE_READ_ADMISSION_INVALIDATED",
    });
    await nextTurn();
    expect(closed).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(mocks.workerUpsert).not.toHaveBeenCalled();

    releaseReply.resolve();
    await expect(readResult).resolves.toMatchObject({
      code: "STATE_DATABASE_READ_ADMISSION_INVALIDATED",
    });
    await expect(mutationResult).resolves.toMatchObject({
      code: "STATE_DATABASE_READ_ADMISSION_INVALIDATED",
    });
    await closing;
    expect(closed).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
    expect(mocks.workerUpsert).not.toHaveBeenCalled();
  } finally {
    releaseReply.resolve();
    await Promise.allSettled([read, queuedMutation, postSealMutation, closing]);
  }
});

it.runIf(process.env.OPENCLAW_WEB_PUSH_MEASURE === "1").each([1, 50])(
  "measures 200 events per second with %i bindings",
  async (fanout) => {
    const stateDir = mockCapturedContext();
    const count = 200;
    const scopes = ["operator.read"];
    const bindings: BoundWebPushSubscription[] = Array.from({ length: fanout }, (_, index) => ({
      subscriptionId: `browser-${index}`,
      endpoint: `https://push.example.test/${index}`,
      keys: { p256dh: "synthetic-p256dh", auth: "synthetic-auth" },
      createdAtMs: 1,
      updatedAtMs: 1,
      deviceId: `browser-${index}`,
      userProfileId: null,
      devicePreferences: normalizeWebPushDevicePreferences({
        categories: { scheduledTaskFailed: true },
      }),
    }));
    const paired = bindings.map(({ deviceId }) => ({
      deviceId,
      publicKey: "synthetic-public-key",
      approvedScopes: scopes,
      tokens: { operator: { token: "synthetic-token", role: "operator", scopes, createdAtMs: 1 } },
      createdAtMs: 1,
      approvedAtMs: 1,
    }));
    const gate = createDeferred<PairedDevice[]>();
    mocks.listPairedDevices.mockReturnValue(gate.promise);
    let storeReads = 0;
    let pending = 0;
    let peakPendingOperations = 0;
    let delivered = 0;
    let registrationRefused = false;
    mocks.observeLease.mockImplementation((delta: number) => {
      pending += delta;
      peakPendingOperations = Math.max(peakPendingOperations, pending);
    });
    mockStore({
      "webPush.hasBoundWebPushSubscriptions": () => true,
      "webPush.listBoundWebPushSubscriptions": async () => {
        storeReads++;
        return structuredClone(bindings);
      },
    });
    mocks.preparedSend.mockImplementation(async ({ subscriptions }) => {
      delivered += subscriptions.length;
      return [];
    });
    const warnings = createWarnLogCapture("web-push-measure");
    onTestFinished(() => warnings.cleanup());
    const delivery = createNotificationDelivery([createWebPushNotificationDestination(() => ({}))]);
    const start = performance.now();
    const cpuStart = process.threadCpuUsage();
    let registration: Promise<void> | undefined;
    const releaseAuthority = delay(800).then(() => gate.resolve(paired));
    try {
      for (let index = 0; index < count; index++) {
        const wait = start + index * 5 - performance.now();
        if (wait > 0) {
          await delay(wait);
        }
        delivery.handleEvent("cron", {
          action: "finished",
          status: "error",
          jobId: `job-${index}`,
        });
        if (index === 144) {
          registration = upsertBinding(stateDir, "profile-new", 2).then(
            () => {},
            () => {
              registrationRefused = true;
            },
          );
        }
      }
      await releaseAuthority;
      await registration;
      await vi.waitFor(() => expect(pending).toBe(0));
      await nextTurn();
      const cpu = process.threadCpuUsage(cpuStart);
      console.log(
        JSON.stringify({
          fanout,
          events: count,
          storeReads,
          peakPendingOperations,
          droppedAlerts: count * fanout - delivered,
          registrationRefused,
          mainThreadCpuMs: (cpu.user + cpu.system) / 1000,
        }),
      );
    } finally {
      gate.resolve(paired);
      await registration;
      mocks.observeLease.mockReset();
    }
  },
);
