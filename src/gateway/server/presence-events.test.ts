import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { listSystemPresence, upsertPresence } from "../../infra/system-presence.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../../test-utils/gateway-scheduler-clock.js";
import { createBroadcastPeer } from "../server-broadcast.test-support.js";
import { GatewayClientRegistry } from "./client-registry.js";
import { createPresencePublisher } from "./presence-events.js";

function setup(prepare: () => Promise<void> | undefined = () => undefined) {
  const clock = createGatewaySchedulerClock();
  const scheduler = createTestGatewayScheduler(clock.clock);
  const broadcast = vi.fn();
  let version = 0;
  const publisher = createPresencePublisher({
    scheduler,
    broadcast,
    incrementPresenceVersion: () => ++version,
    getHealthVersion: () => 1,
    prepare,
  });
  onTestFinished(async () => {
    publisher.stop();
    await scheduler.stop();
    upsertPresence("coalesced-person", { watchedSessions: undefined });
  });
  const advance = async (ms: number, calls: number) => {
    await clock.advanceBy(ms);
    expect(broadcast).toHaveBeenCalledTimes(calls);
  };
  return { clock, scheduler, broadcast, publisher, advance };
}

it("combines cross-turn changes in a fixed window while authoritative reads stay current", async () => {
  const { broadcast, publisher, advance } = setup();
  const latest = expect.objectContaining({ watchedSessions: ["agent:main:latest"] });
  upsertPresence("coalesced-person", { watchedSessions: ["agent:main:first"] });
  publisher.publish();
  await advance(199, 0);
  upsertPresence("coalesced-person", { watchedSessions: ["agent:main:latest"] });
  publisher.publish();
  expect(listSystemPresence()).toContainEqual(latest);
  await advance(1, 1);
  expect(broadcast).toHaveBeenCalledExactlyOnceWith(
    "presence",
    { presence: expect.arrayContaining([latest]) },
    { dropIfSlow: true, stateVersion: { presence: 2, health: 1 } },
  );
  await advance(400, 1);
  upsertPresence("coalesced-person", { reason: "disconnect", watchedSessions: undefined });
  publisher.publish();
  await advance(200, 2);
  expect(
    broadcast.mock.lastCall?.[1].presence.every(
      (row: { watchedSessions?: string[] }) => !row.watchedSessions?.includes("agent:main:latest"),
    ),
  ).toBe(true);
  broadcast.mockImplementationOnce(() => {
    throw new Error("synthetic publication failure");
  });
  publisher.publish();
  await advance(200, 3);
  publisher.publish();
  await advance(200, 4);
  broadcast.mockImplementationOnce(() => publisher.publish());
  publisher.publish();
  await advance(200, 5);
  await advance(199, 5);
  await advance(1, 6);
  expect(broadcast.mock.lastCall?.[2].stateVersion).toEqual({ presence: 7, health: 1 });
  publisher.publish();
  publisher.stop();
  publisher.publish();
  await advance(200, 6);
});

it.each([false, true])("coalesces pending preparation and joins shutdown=%s", async (stop) => {
  const preparation = createDeferred();
  let ready = false;
  const { clock, scheduler, broadcast, publisher } = setup(() =>
    ready ? undefined : preparation.promise,
  );
  try {
    publisher.publish();
    const publication = clock.advanceBy(200);
    publisher.publish();
    expect(broadcast).not.toHaveBeenCalled();
    const joined = vi.fn();
    let closing: Promise<void> | undefined;
    if (stop) {
      publisher.stop();
      closing = scheduler.stop().then(joined);
      await Promise.resolve();
      await Promise.resolve();
      expect(joined).not.toHaveBeenCalled();
    }
    ready = true;
    preparation.resolve();
    await Promise.all([publication, closing]);
    expect(joined).toHaveBeenCalledTimes(stop ? 1 : 0);
    expect(broadcast).toHaveBeenCalledTimes(stop ? 0 : 1);
    if (!stop) {
      expect(broadcast.mock.lastCall?.[2].stateVersion).toEqual({ presence: 2, health: 1 });
    }
  } finally {
    ready = true;
    preparation.resolve();
  }
});

const retryDelays = [200, 400, 800, 1_600, 3_200, 5_000];

it("retires failed roster preparation until a fresh publication", async () => {
  const prepare = vi
    .fn<() => Promise<void> | undefined>()
    .mockRejectedValue(new Error("unavailable"));
  const { publisher, advance, clock, broadcast } = setup(prepare);
  publisher.publish();
  await advance(200, 0);
  for (const delay of retryDelays) {
    await advance(delay, 0);
  }
  expect(prepare).toHaveBeenCalledTimes(7);
  expect(clock.armedAtMs).toBeNull();
  prepare.mockReturnValue(undefined);
  await advance(60_000, 0);
  publisher.publish();
  publisher.publish();
  await advance(200, 1);
  expect(broadcast.mock.lastCall?.[2].stateVersion.presence).toBe(3);
});

it("starts a fresh retry series for changes during the final preparation", async () => {
  const held = createDeferred();
  const prepare = vi
    .fn<() => Promise<void> | undefined>()
    .mockRejectedValue(new Error("unavailable"));
  const { publisher, advance, clock, broadcast } = setup(prepare);
  publisher.publish();
  await advance(200, 0);
  for (const delay of retryDelays.slice(0, -1)) {
    await advance(delay, 0);
  }
  prepare.mockReturnValueOnce(held.promise);
  const last = clock.advanceBy(5_000);
  publisher.publish();
  held.reject(new Error("unavailable"));
  await last;
  await advance(200, 0);
  expect(prepare).toHaveBeenCalledTimes(8);
  prepare.mockReturnValue(undefined);
  await advance(200, 1);
  expect(broadcast.mock.lastCall?.[2].stateVersion.presence).toBe(2);
  expect(clock.armedAtMs).toBeNull();
});

it("coalesces a new publication without inheriting a queued backoff", async () => {
  const prepare = vi
    .fn<() => Promise<void> | undefined>()
    .mockRejectedValue(new Error("unavailable"));
  const { publisher, advance, broadcast } = setup(prepare);
  publisher.publish();
  await advance(200, 0);
  await advance(200, 0);
  prepare.mockReturnValue(undefined);
  publisher.publish();
  await advance(199, 0);
  publisher.publish();
  await advance(1, 1);
  expect(broadcast.mock.lastCall?.[2].stateVersion.presence).toBe(3);
  await advance(5_000, 1);
});

it.each(["exhausted", "recovered", "disconnected", "superseded", "stopped"] as const)(
  "bounds delayed roster preparation for the current connection (%s)",
  async (outcome) => {
    const clock = createGatewaySchedulerClock();
    const scheduler = createTestGatewayScheduler(clock.clock);
    const controller = new AbortController();
    const { client } = createBroadcastPeer("joining", false, {
      caps: ["chat-startup-commands-on-demand"],
    });
    client.connectionSignal = controller.signal;
    client.presenceDeferred = false;
    client.webSocket = { ping: vi.fn(), once: vi.fn(), off: vi.fn() };
    const clients = new GatewayClientRegistry([client]);
    const targeted = vi.fn();
    const broadcast = vi.fn();
    const prepare = vi
      .fn<() => Promise<void> | undefined>()
      .mockReturnValueOnce(undefined)
      .mockRejectedValue(new Error("unavailable"));
    let version = 0;
    const publisher = createPresencePublisher({
      scheduler,
      broadcast,
      prepare,
      recipients: { clients, broadcastToConnIds: targeted },
      incrementPresenceVersion: () => ++version,
      getHealthVersion: () => 1,
    });
    onTestFinished(async () => {
      controller.abort();
      publisher.stop();
      await scheduler.stop();
    });
    clients.initialPresence.hold(client);
    publisher.publish();
    await clock.advanceBy(200);
    expect(broadcast.mock.lastCall?.[2].excludeConnIds).toEqual(new Set([client.connId]));
    clients.initialPresence.prepareSubscription(client, { initialHistory: {} })?.settle();
    await clock.advanceBy(0);
    expect(prepare).toHaveBeenCalledTimes(2);
    if (outcome === "exhausted") {
      for (const delay of retryDelays) {
        await clock.advanceBy(delay);
      }
      expect(prepare).toHaveBeenCalledTimes(8);
    } else {
      prepare.mockReturnValue(undefined);
      if (outcome === "disconnected") {
        controller.abort();
      } else if (outcome === "superseded") {
        publisher.publish();
      } else if (outcome === "stopped") {
        publisher.stop();
      }
      await clock.advanceBy(200);
    }
    expect(clock.armedAtMs).toBeNull();
    expect(targeted).toHaveBeenCalledTimes(outcome === "recovered" ? 1 : 0);
    expect(broadcast).toHaveBeenCalledTimes(outcome === "superseded" ? 2 : 1);
    if (outcome === "recovered") {
      expect(targeted.mock.lastCall?.[2]).toEqual(new Set([client.connId]));
      expect(targeted.mock.lastCall?.[3].stateVersion.presence).toBe(1);
    }
  },
);
