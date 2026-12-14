import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createChannelIngressQueueForTests } from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import * as sqliteRuntimeTesting from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMattermostIngressMonitor } from "./monitor-ingress.js";

type MattermostIngressQueue = NonNullable<
  Parameters<typeof createMattermostIngressMonitor>[0]["queue"]
>;
type MattermostIngressPayload = Parameters<MattermostIngressQueue["enqueue"]>[1];
type MattermostIngressDispatch = Parameters<typeof createMattermostIngressMonitor>[0]["dispatch"];
const adopt: MattermostIngressDispatch = async (_post, _payload, lifecycle) => {
  await lifecycle.onAdopted();
};

function interceptAdmission(
  queue: MattermostIngressQueue,
  intercept: <T>(write: () => Promise<T>) => Promise<T>,
) {
  const enqueue = queue.enqueue.bind(queue);
  queue.enqueue = (...args) => intercept(() => enqueue(...args));
  const enqueueAndClaim = queue.enqueueAndClaim?.bind(queue);
  if (enqueueAndClaim) {
    queue.enqueueAndClaim = (...args) => intercept(() => enqueueAndClaim(...args));
  }
}

function postedEvent(
  postId = "post-1",
  event: "posted" | "post_edited" = "posted",
  channelId = "channel-1",
): string {
  return JSON.stringify({
    event,
    data: {
      post: JSON.stringify({
        id: postId,
        channel_id: channelId,
        user_id: "user-1",
        message: "hello",
      }),
    },
  });
}

let stateDir: string;
let queue: MattermostIngressQueue;
let defaultDispatch: ReturnType<typeof vi.fn<MattermostIngressDispatch>>;
const monitors = new Set<ReturnType<typeof createMattermostIngressMonitor>>();
function startMonitor(
  ingressQueue: MattermostIngressQueue,
  dispatch: MattermostIngressDispatch,
  accountId = "default",
  runtime: Parameters<typeof createMattermostIngressMonitor>[0]["runtime"] = {
    error: vi.fn(),
    log: vi.fn(),
  },
) {
  const monitor = createMattermostIngressMonitor({
    accountId,
    queue: ingressQueue,
    dispatch,
    runtime,
    pollIntervalMs: 60_000,
    adoptionStallTimeoutMs: 5_000,
  });
  monitors.add(monitor);
  const stop = monitor.stop;
  monitor.stop = async () => {
    await stop();
    monitors.delete(monitor);
  };
  return monitor;
}

function createQueue(directory: string, accountId: string): MattermostIngressQueue {
  return createChannelIngressQueueForTests<MattermostIngressPayload>({
    channelId: "mattermost",
    receiptTimeSource: { version: 1, rawField: "rawEvent" },
    accountId,
    stateDir: directory,
  });
}

function authorlessEvent() {
  return JSON.stringify({
    event: "posted",
    data: {
      post: JSON.stringify({
        id: "post-missing-author",
        channel_id: "channel-1",
        message: "hello",
      }),
    },
    broadcast: { channel_id: "channel-1", user_id: "broadcast-user" },
  });
}
async function expectDeadLetter(ingressQueue: MattermostIngressQueue, id: string) {
  expect((await ingressQueue.enqueue(id, {} as MattermostIngressPayload)).kind).toBe("failed");
}

function failEnqueues(count: number) {
  const failures = { remaining: count };
  interceptAdmission(queue, async (write) => {
    if (failures.remaining > 0) {
      failures.remaining--;
      throw new Error("sqlite busy");
    }
    return await write();
  });
  return failures;
}
beforeEach(async () => {
  stateDir = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-mattermost-ingress-")),
  );
  queue = createQueue(stateDir, "default");
  defaultDispatch = vi.fn<MattermostIngressDispatch>();
});
afterEach(async () => {
  const stopped = await Promise.allSettled([...monitors].map((monitor) => monitor.stop()));
  monitors.clear();
  const errors = stopped.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
  try {
    // Queue shutdown does not join the database resources that own this directory.
    await sqliteRuntimeTesting.closeOpenClawStateDatabaseByPathAsync(
      path.join(stateDir, "state", "openclaw.sqlite"),
    );
    await fs.rm(stateDir, { recursive: true, force: true });
  } catch (error) {
    errors.push(error);
  } finally {
    vi.restoreAllMocks();
  }
  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, "Mattermost ingress fixture cleanup failed.");
  }
});

it("visibly rejects an authorless event without disconnecting subsequent ingress", async () => {
  const enqueue = vi.spyOn(queue, "enqueue");
  const runtime = { error: vi.fn(), log: vi.fn() };
  const monitor = startMonitor(queue, defaultDispatch, "default", runtime);
  await monitor.receive(authorlessEvent());
  expect(enqueue).not.toHaveBeenCalled();
  expect(defaultDispatch).not.toHaveBeenCalled();
  expect(runtime.error).toHaveBeenCalledWith(
    expect.stringContaining("Mattermost posted event is missing post.user_id"),
  );

  await monitor.receive(postedEvent("post-after-invalid"));
  await vi.waitFor(() => expect(defaultDispatch).toHaveBeenCalledTimes(1));
});

it("dispatches same-channel steering while preserving a deferred follow-up claim", async () => {
  const active = createDeferred<void>();
  const finish = createDeferred<void>();
  const deferred = createDeferred<() => void | Promise<void>>();
  const otherChannel = createDeferred<void>();
  const dispatched: string[] = [];
  const monitor = startMonitor(queue, async (post, _payload, lifecycle) => {
    dispatched.push(post.id);
    if (post.id === "01-active") {
      await lifecycle.onAdopted();
      active.resolve();
      await finish.promise;
    } else if (post.id === "02-follow-up") {
      lifecycle.onDeferred();
      deferred.resolve(lifecycle.onAdopted);
      return { kind: "deferred" };
    } else {
      await lifecycle.onAdopted();
      if (post.id === "04-other-channel") {
        otherChannel.resolve();
      }
    }
    return undefined;
  });
  let adoptFollowup: (() => void | Promise<void>) | undefined;
  try {
    await monitor.receive(postedEvent("01-active"));
    await active.promise;
    await monitor.receive(postedEvent("02-follow-up"));
    adoptFollowup = await deferred.promise;
    const claims = await queue.listClaims();
    expect(claims).toEqual([expect.objectContaining({ id: "02-follow-up" })]);

    await monitor.receive(postedEvent("03-steer"));
    await monitor.receive(postedEvent("04-other-channel", "posted", "channel-2"));
    await otherChannel.promise;
    expect(dispatched).toEqual(["01-active", "02-follow-up", "03-steer", "04-other-channel"]);
    expect(await queue.listClaims()).toEqual(claims);

    await adoptFollowup();
    adoptFollowup = undefined;
    expect(await queue.listClaims()).toEqual([]);
  } finally {
    finish.resolve();
    await adoptFollowup?.();
    await monitor.stop();
  }
});

it("settles only the restarted account and recovers its durable row exactly once", async () => {
  const queueA = createQueue(stateDir, "account-a");
  const queueB = createQueue(stateDir, "account-b");
  const dispatchA = vi.fn<MattermostIngressDispatch>(async (_post, _payload, lifecycle) => {
    lifecycle.onDeferred();
    return { kind: "deferred" } as const;
  });
  const dispatchBBeforeRestart = vi.fn<MattermostIngressDispatch>(async () => undefined);
  const monitorA = startMonitor(queueA, dispatchA, "account-a");
  const monitorBBeforeRestart = startMonitor(queueB, dispatchBBeforeRestart, "account-b");
  const admissionStored = createDeferred<void>();
  const releaseAdmission = createDeferred<void>();
  interceptAdmission(queueB, async (write) => {
    const result = await write();
    admissionStored.resolve();
    await releaseAdmission.promise;
    return result;
  });
  let admittingB: Promise<void> | undefined;
  let stoppingB: Promise<void> | undefined;

  try {
    await Promise.all([monitorA.waitForIdle(), monitorBBeforeRestart.waitForIdle()]);
    const rawEventA = postedEvent("post-account-a");
    await monitorA.receive(rawEventA);
    await monitorA.waitForIdle();
    const claimsABefore = await queueA.listClaims();
    expect(claimsABefore).toEqual([
      expect.objectContaining({
        id: "post-account-a",
        laneKey: "channel:channel-1",
        payload: expect.objectContaining({ rawEvent: rawEventA }),
      }),
    ]);
    expect(dispatchA).toHaveBeenCalledTimes(1);

    admittingB = monitorBBeforeRestart.receive(postedEvent("post-account-b"));
    await admissionStored.promise;
    let stopSettled = false;
    stoppingB = monitorBBeforeRestart.stop().then(() => {
      stopSettled = true;
    });
    await Promise.resolve();

    expect(stopSettled).toBe(false);
    expect(await queueA.listClaims()).toEqual(claimsABefore);
    expect(dispatchA).toHaveBeenCalledTimes(1);

    releaseAdmission.resolve();
    await Promise.all([admittingB, stoppingB]);
    expect(dispatchBBeforeRestart).not.toHaveBeenCalled();
    expect(await queueB.listPending({ limit: "all" })).toEqual([
      expect.objectContaining({ id: "post-account-b" }),
    ]);
    expect(await queueA.listClaims()).toEqual(claimsABefore);

    const dispatchBAfterRestart = vi.fn<MattermostIngressDispatch>(adopt);
    const monitorBAfterRestart = startMonitor(queueB, dispatchBAfterRestart, "account-b");
    try {
      await monitorBAfterRestart.waitForIdle();
      expect(dispatchBAfterRestart).toHaveBeenCalledTimes(1);
      expect(dispatchBAfterRestart.mock.calls[0]?.[0].id).toBe("post-account-b");

      await monitorBAfterRestart.receive(postedEvent("post-account-b"));
      await monitorBAfterRestart.waitForIdle();
      expect(dispatchBAfterRestart).toHaveBeenCalledTimes(1);
      expect(await queueA.listClaims()).toEqual(claimsABefore);
      expect(dispatchA).toHaveBeenCalledTimes(1);
    } finally {
      await monitorBAfterRestart.stop();
    }
  } finally {
    releaseAdmission.resolve();
    await Promise.allSettled(
      [admittingB, stoppingB].filter((task): task is Promise<void> => task !== undefined),
    );
    await Promise.allSettled([monitorA.stop(), monitorBBeforeRestart.stop()]);
  }
});

it("keeps edit recovery and dedupe separate from the original post", async () => {
  const beforeRestart = startMonitor(queue, async () => ({ kind: "deferred" }));
  const edit = postedEvent("post-edit", "post_edited");
  await beforeRestart.receive(edit);
  await beforeRestart.waitForIdle();
  await beforeRestart.stop();

  defaultDispatch.mockImplementation(adopt);
  const monitor = startMonitor(queue, defaultDispatch);
  await monitor.waitForIdle();
  await monitor.receive(edit);
  await monitor.receive(postedEvent("post-edit"));
  await monitor.waitForIdle();
  await monitor.receive(postedEvent("post-edit"));
  await monitor.waitForIdle();
  expect(defaultDispatch.mock.calls.map(([post, payload]) => [post.id, payload.event])).toEqual([
    ["post-edit", "post_edited"],
    ["post-edit", "posted"],
  ]);
});

it("preserves same-channel arrival order across an append retry backoff", async () => {
  failEnqueues(1);
  const dispatched: string[] = [];
  const ingress = startMonitor(queue, async (post, _payload, lifecycle) => {
    dispatched.push(post.id);
    await lifecycle.onAdopted();
  });
  const admitA = ingress.receive(postedEvent("post-A"));
  const admitB = ingress.receive(postedEvent("post-B"));
  await Promise.all([admitA, admitB]);
  await vi.waitFor(() => expect(dispatched).toEqual(["post-A", "post-B"]), {
    timeout: 5_000,
  });
});

it("never dispatches from a pump racing stop through the async prune", async () => {
  const pruneGate = createDeferred<void>();
  const prune = queue.prune.bind(queue);
  queue.prune = async (...args) => {
    await pruneGate.promise;
    return await prune(...args);
  };
  const ingress = startMonitor(queue, defaultDispatch);
  await ingress.receive(postedEvent("post-stop-race"));

  const stopping = ingress.stop();
  pruneGate.resolve();
  await stopping;

  expect(defaultDispatch).not.toHaveBeenCalled();
});

it("retries a transient append failure and escalates a persistent one", async () => {
  const failures = failEnqueues(2);
  const ingress = startMonitor(queue, defaultDispatch);
  await ingress.receive(postedEvent("post-retry"));
  await ingress.waitForIdle();
  expect(failures.remaining).toBe(0);
  expect(defaultDispatch).toHaveBeenCalledOnce();

  failures.remaining = Number.POSITIVE_INFINITY;
  await expect(ingress.receive(postedEvent("post-lost"))).rejects.toThrow("sqlite busy");
});

it("accepts a post whose channel id arrives at the envelope level", async () => {
  const dispatched: string[] = [];
  const ingress = startMonitor(queue, async (post, _payload, lifecycle) => {
    dispatched.push(post.id);
    await lifecycle.onAdopted();
  });
  await ingress.receive(
    JSON.stringify({
      event: "posted",
      data: {
        channel_id: "channel-envelope",
        post: JSON.stringify({ id: "post-envelope", user_id: "user-1", message: "hi" }),
      },
    }),
  );
  await vi.waitFor(() => expect(dispatched).toEqual(["post-envelope"]));
});

const persist = (id: string, rawEvent: string) =>
  queue.enqueue(
    id,
    { version: 1, receivedAt: 1, rawEvent },
    { receivedAt: 1, laneKey: "channel:channel-1" },
  );

it.each([
  ["malformed JSON", "post-malformed", "{"],
  ["authorless post with broadcast recipient", "post-missing-author", authorlessEvent()],
])("dead-letters persisted %s without retry", async (_name, id, raw) => {
  await persist(id, raw);
  await startMonitor(queue, defaultDispatch).waitForIdle();
  await expectDeadLetter(queue, id);
  expect(defaultDispatch).not.toHaveBeenCalled();
});

it.each([
  ["post-auth", "401 Unauthorized: invalid token", true],
  ["post-transient", "503 Service Unavailable", false],
] as const)(
  "settles %s according to permanent failure classification",
  async (id, failure, permanent) => {
    defaultDispatch.mockImplementation(async () => {
      throw new Error(`Mattermost API ${failure}`);
    });
    const monitor = startMonitor(queue, defaultDispatch);
    await monitor.receive(postedEvent(id));
    await monitor.waitForIdle();
    if (permanent) {
      await expectDeadLetter(queue, id);
    } else {
      expect(await queue.listPending({ limit: "all" })).toEqual([expect.objectContaining({ id })]);
    }
    expect(defaultDispatch).toHaveBeenCalledTimes(1);
  },
);

describe("Mattermost ingress fixture cleanup", () => {
  type Observation = {
    root: string;
    databasePath: string;
    databaseCreated: boolean;
    monitorStopped: boolean;
    deliberateFailure: boolean;
    closedDatabasePaths: string[];
    removalsAfterClose: boolean[];
  };
  const observations: Observation[] = [];
  const closeDatabase = sqliteRuntimeTesting.closeOpenClawStateDatabaseByPathAsync;
  const remove = fs.rm;
  let observation: Observation;

  beforeEach(() => {
    observation = {
      root: stateDir,
      databasePath: path.join(stateDir, "state", "openclaw.sqlite"),
      databaseCreated: false,
      monitorStopped: false,
      deliberateFailure: false,
      closedDatabasePaths: [],
      removalsAfterClose: [],
    };
    observations.push(observation);
    vi.spyOn(sqliteRuntimeTesting, "closeOpenClawStateDatabaseByPathAsync").mockImplementation(
      async (...args) => {
        const result = await closeDatabase(...args);
        observations
          .find((entry) => entry.databasePath === args[0])
          ?.closedDatabasePaths.push(args[0]);
        return result;
      },
    );
    vi.spyOn(fs, "rm").mockImplementation(async (...args) => {
      const entry = observations.find(({ root }) => root === args[0]);
      const closed = entry ? entry.closedDatabasePaths.includes(entry.databasePath) : false;
      const result = await remove(...args);
      entry?.removalsAfterClose.push(closed);
      return result;
    });
  });

  async function receiveBeforeCleanup(fail: boolean) {
    const ingress = startMonitor(queue, async (_post, _payload, lifecycle) => {
      await lifecycle.onAdopted();
    });
    const stop = ingress.stop;
    vi.spyOn(ingress, "stop").mockImplementation(async () => {
      await stop();
      observation.monitorStopped = true;
    });
    await ingress.receive(postedEvent("owned-cleanup"));
    await ingress.waitForIdle();
    observation.databaseCreated = (await fs.stat(observation.databasePath)).isFile();
    if (fail) {
      observation.deliberateFailure = true;
      throw new Error("deliberate ingress fixture test failure");
    }
  }

  it("closes its database before removing a successful fixture", () => receiveBeforeCleanup(false));
  it.fails("closes its database before removing a failed fixture", () =>
    receiveBeforeCleanup(true));

  afterAll(async () => {
    try {
      expect(observations).toHaveLength(2);
      expect(new Set(observations.map(({ root }) => root)).size).toBe(2);
      expect(observations.map(({ deliberateFailure }) => deliberateFailure)).toEqual([false, true]);
      for (const entry of observations) {
        expect(entry.databaseCreated).toBe(true);
        expect(entry.monitorStopped).toBe(true);
        expect(entry.removalsAfterClose).toEqual([true]);
        expect(entry.closedDatabasePaths).toEqual([entry.databasePath]);
        await expect(fs.stat(entry.root)).rejects.toMatchObject({ code: "ENOENT" });
      }
    } finally {
      vi.restoreAllMocks();
      for (const entry of observations) {
        await closeDatabase(entry.databasePath);
        await remove(entry.root, { recursive: true, force: true });
      }
    }
  });
});
