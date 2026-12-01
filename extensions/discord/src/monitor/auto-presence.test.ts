import {
  createTestPluginServiceScheduler,
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "openclaw/plugin-sdk/plugin-test-api";
import type { AuthProfileStore } from "openclaw/plugin-sdk/provider-auth";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UpdatePresenceData } from "../internal/plugin-contract.js";
import { createDiscordAutoPresenceController } from "./auto-presence.js";

const schedulers = new Set<ReturnType<typeof createTestPluginServiceScheduler>>();
afterEach(async () => {
  await Promise.all(Array.from(schedulers, (scheduler) => scheduler.stop()));
  schedulers.clear();
});

function createController(
  params: Partial<Parameters<typeof createDiscordAutoPresenceController>[0]> = {},
) {
  const clock = createGatewaySchedulerClock(Date.now());
  const scheduler = createTestPluginServiceScheduler(createTestGatewayScheduler(clock.clock));
  schedulers.add(scheduler);
  const updatePresence = vi.fn();
  return {
    ...createDiscordAutoPresenceController({
      accountId: "default",
      discordConfig: { autoPresence: { enabled: true } },
      gateway: { isConnected: true, updatePresence },
      loadAuthStore: () => createStore(),
      ...params,
      scheduler,
    }),
    updatePresence,
    advance: clock.advanceBy,
  };
}

const autoPresence = (intervalMs: number, minUpdateIntervalMs: number) => ({
  enabled: true,
  intervalMs,
  minUpdateIntervalMs,
});

function createStore(
  params?: NonNullable<AuthProfileStore["usageStats"]>[string],
): AuthProfileStore {
  return {
    version: 1,
    profiles: { "openai:default": { type: "api_key", provider: "openai", key: "sk-test" } },
    usageStats: { "openai:default": { ...params } },
  };
}

function presenceUpdate(
  status: UpdatePresenceData["status"],
  activities: UpdatePresenceData["activities"] = [],
): UpdatePresenceData {
  return { since: null, activities, status, afk: false };
}

describe("discord auto presence", () => {
  it("maps overloaded cooldown to dnd", async () => {
    const now = Date.now();
    const updatePresence = vi.fn();
    const controller = createController({
      accountId: "default",
      discordConfig: {
        autoPresence: {
          enabled: true,
        },
      },
      gateway: { isConnected: true, updatePresence },
      loadAuthStore: () =>
        createStore({ cooldownUntil: now + 60_000, failureCounts: { overloaded: 2 } }),
    });
    await controller.start();

    expect(updatePresence).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "dnd",
        activities: [expect.objectContaining({ state: "token exhausted" })],
      }),
    );
  });

  it("reports degraded availability when no auth profiles exist", async () => {
    const controller = createController({
      loadAuthStore: () => ({ version: 1, profiles: {} }),
    });
    await controller.start();
    expect(controller.updatePresence).toHaveBeenCalledWith(
      presenceUpdate("idle", [{ name: "Custom Status", type: 4, state: "runtime degraded" }]),
    );
  });

  it("retains exhausted presence for an existing model-scoped subscription hold", async () => {
    const controller = createController({
      loadAuthStore: () =>
        createStore({
          blockedUntil: Date.now() + 60_000,
          blockedReason: "subscription_limit",
          blockedScope: "model",
          blockedModel: "a",
        }),
    });
    await controller.start();
    expect(controller.updatePresence).toHaveBeenCalledWith(
      presenceUpdate("dnd", [{ name: "Custom Status", type: 4, state: "token exhausted" }]),
    );
  });

  it("does not use a model window to explain an unclassified credential hold", async () => {
    const until = Date.now() + 60_000;
    const controller = createController({
      loadAuthStore: () => createStore({ disabledUntil: until, modelCooldowns: { a: until } }),
    });
    await controller.start();
    expect(controller.updatePresence).toHaveBeenCalledWith(
      presenceUpdate("idle", [{ name: "Custom Status", type: 4, state: "runtime degraded" }]),
    );
  });

  it("clears expired cooldowns without sending presence while disconnected", async () => {
    const store = createStore({ cooldownUntil: Date.now() - 1, cooldownReason: "rate_limit" });
    const updatePresence = vi.fn();
    const controller = createController({
      gateway: { isConnected: false, updatePresence },
      loadAuthStore: () => store,
    });
    await controller.start();
    expect(store.usageStats?.["openai:default"]?.cooldownUntil).toBeUndefined();
    expect(updatePresence).not.toHaveBeenCalled();
  });

  it("recovers from exhausted to online once a profile becomes usable", async () => {
    let store = createStore({ cooldownUntil: Date.now() + 60_000, cooldownReason: "rate_limit" });
    const controller = createController({
      discordConfig: {
        activity: "working",
        activityType: 0,
        autoPresence: autoPresence(5_000, 1_000),
      },
      loadAuthStore: () => store,
    });

    await controller.start();

    store = createStore({ modelCooldowns: { a: Date.now() + 60_000, b: Date.now() + 120_000 } });
    await controller.advance(5_000);

    expect(controller.updatePresence.mock.calls).toEqual([
      [presenceUpdate("dnd", [{ name: "Custom Status", type: 4, state: "token exhausted" }])],
      [presenceUpdate("online", [{ name: "working", type: 0 }])],
    ]);
  });

  it("re-applies presence on refresh even when signature is unchanged", async () => {
    const controller = createController({
      discordConfig: { autoPresence: autoPresence(60_000, 60_000) },
    });

    await controller.start();
    await controller.advance(60_000);
    expect(controller.updatePresence).toHaveBeenCalledTimes(1);
    await controller.refresh();

    const expected = presenceUpdate("online");
    expect(controller.updatePresence.mock.calls).toEqual([[expected], [expected]]);
  });

  it("does nothing when auto presence is disabled", async () => {
    const controller = createController({
      discordConfig: { autoPresence: { enabled: false } },
    });

    await controller.start();
    await controller.refresh();
    await controller.stop();

    expect(controller.enabled).toBe(false);
    expect(controller.updatePresence).not.toHaveBeenCalled();
  });
});
