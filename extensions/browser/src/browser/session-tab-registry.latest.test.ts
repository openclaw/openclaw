import { afterEach, describe, expect, it } from "vitest";
import {
  ensureBrowserControlRuntime,
  stopBrowserControlRuntime,
  withBrowserControlStart,
} from "../browser-control-state.js";
import { getBrowserStateRuntime, setBrowserStateRuntime } from "../browser-runtime-state.js";
import {
  adoptSessionBrowserTabReplacement,
  clearSessionBrowserTabSelection,
  filterTrackedSessionBrowserTabs,
  latestSessionBrowserTab,
  selectedSessionBrowserTab,
  selectSessionBrowserTab,
  touchSessionBrowserTab,
  trackSessionBrowserTab,
  untrackSessionBrowserTab,
} from "./session-tab-registry.js";
import {
  clearProcessLocalTabState,
  installSessionTabRegistrySqliteHarness,
} from "./session-tab-registry.sqlite.test-harness.js";
import { durableOwnership } from "./session-tab-registry.sqlite.test-helpers.js";

const route = { kind: "browser-control" as const, baseUrl: "http://127.0.0.1:19001" };
const hostRoute = { kind: "browser-control" as const };
const sessionA = "agent:main:latest-a";
const sessionB = "agent:main:latest-b";
const profile = "dark-templar";
const tracked: Array<{
  sessionKey: string;
  targetId: string;
  profile: string;
  route?: Parameters<typeof untrackSessionBrowserTab>[0]["route"];
}> = [];

async function track(sessionKey: string, targetId: string, now: number, tabProfile = profile) {
  tracked.push({ sessionKey, targetId, profile: tabProfile });
  await trackSessionBrowserTab({ sessionKey, targetId, route, profile: tabProfile, now });
}

async function latestTargetId(params: Parameters<typeof latestSessionBrowserTab>[0]) {
  return (await latestSessionBrowserTab(params))?.targetId;
}

function latest(sessionKey: string | undefined) {
  return latestTargetId({ sessionKey, route, profile });
}

describe("latestSessionBrowserTab", () => {
  installSessionTabRegistrySqliteHarness();

  afterEach(async () => {
    for (const tab of tracked.splice(0)) {
      await untrackSessionBrowserTab({ route, ...tab });
    }
  });

  it("returns only tabs the asking session tracked, most recently used first", async () => {
    await track(sessionA, "A-OLD", 1_000);
    await track(sessionA, "A-NEW", 2_000);
    await track(sessionB, "B-NEWEST", 3_000);

    await expect(latest(sessionA)).resolves.toBe("A-NEW");
    await expect(latest(sessionB)).resolves.toBe("B-NEWEST");
  });

  it("follows activity: a touched older tab becomes the latest", async () => {
    await track(sessionA, "A-OLD", 1_000);
    await track(sessionA, "A-NEW", 2_000);
    await touchSessionBrowserTab({
      sessionKey: sessionA,
      targetId: "A-OLD",
      route,
      profile,
      now: 5_000,
    });

    await expect(latest(sessionA)).resolves.toBe("A-OLD");
  });

  it("ignores other profiles and sessions without tabs", async () => {
    await track(sessionA, "A-OTHER-PROFILE", 1_000, "openclaw");

    await expect(latest(sessionA)).resolves.toBeUndefined();
    await expect(latest(sessionB)).resolves.toBeUndefined();
    await expect(latest(undefined)).resolves.toBeUndefined();
  });

  it("drops a tab once the session untracks it", async () => {
    await track(sessionA, "A-OLD", 1_000);
    await track(sessionA, "A-NEW", 2_000);
    await untrackSessionBrowserTab({ sessionKey: sessionA, targetId: "A-NEW", route, profile });

    await expect(latest(sessionA)).resolves.toBe("A-OLD");
  });

  it("leaves durable existing-session tabs to the profile selector", async () => {
    const durableRoute = { kind: "browser-control" as const };
    await trackSessionBrowserTab({
      sessionKey: sessionA,
      targetId: "A-HANDLE",
      route: durableRoute,
      profile,
      ownership: durableOwnership("NATIVE-A", "profile-a", "browser-a"),
      now: 1_000,
    });

    await expect(
      latestTargetId({ sessionKey: sessionA, route: durableRoute, profile }),
    ).resolves.toBeUndefined();
  });

  it("returns the native target of a durable managed tab only when asked to", async () => {
    const durableRoute = { kind: "browser-control" as const };
    await trackSessionBrowserTab({
      sessionKey: sessionA,
      targetId: "A-NATIVE",
      route: durableRoute,
      profile,
      ownership: durableOwnership("A-NATIVE", "profile-a", "browser-a"),
      now: 1_000,
    });

    await expect(
      latestTargetId({
        sessionKey: sessionA,
        route: durableRoute,
        profile,
        includeDurable: true,
      }),
    ).resolves.toBe("A-NATIVE");
  });

  it("orders durable tabs by the touch recorded before a restart, with process-local state cleared", async () => {
    const durableRoute = { kind: "browser-control" as const };
    for (const [targetId, now] of [
      ["A-OLD", 1_000],
      ["A-NEW", 2_000],
    ] as const) {
      await trackSessionBrowserTab({
        sessionKey: sessionA,
        targetId,
        route: durableRoute,
        profile,
        ownership: durableOwnership(targetId, "profile-a", "browser-a"),
        now,
      });
    }
    await touchSessionBrowserTab({
      sessionKey: sessionA,
      targetId: "A-OLD",
      route: durableRoute,
      profile,
      now: 5_000,
    });
    clearProcessLocalTabState();

    await expect(
      latestTargetId({
        sessionKey: sessionA,
        route: durableRoute,
        profile,
        includeDurable: true,
      }),
    ).resolves.toBe("A-OLD");
  });

  it("returns the stable tab id recorded at registration for the owning session only", async () => {
    tracked.push({ sessionKey: sessionA, targetId: "A-TAB", profile });
    await trackSessionBrowserTab({
      sessionKey: sessionA,
      targetId: "A-TAB",
      route,
      profile,
      aliases: ["A-TAB", "t1", "report"],
      stableTabId: "t1",
      now: 1_000,
    });

    await expect(
      latestSessionBrowserTab({ sessionKey: sessionA, route, profile }),
    ).resolves.toEqual({
      targetId: "A-TAB",
      stableTabId: "t1",
    });
    await expect(latest(sessionB)).resolves.toBeUndefined();
  });

  it("drops the registered stable tab id once the Browser runtime restarted", async () => {
    tracked.push({ sessionKey: sessionA, targetId: "A-TAB", profile, route: hostRoute });
    await trackSessionBrowserTab({
      sessionKey: sessionA,
      targetId: "A-TAB",
      route: hostRoute,
      ownership: durableOwnership("A-TAB", profile, "browser-a"),
      profile,
      stableTabId: "t1",
      now: 1_000,
    });
    const original = getBrowserStateRuntime();
    await expect(
      latestSessionBrowserTab({
        sessionKey: sessionA,
        route: hostRoute,
        profile,
        includeDurable: true,
      }),
    ).resolves.toEqual({ targetId: "A-TAB", stableTabId: "t1" });

    setBrowserStateRuntime({ ...original });
    try {
      await expect(
        latestSessionBrowserTab({
          sessionKey: sessionA,
          route: hostRoute,
          profile,
          includeDurable: true,
        }),
      ).resolves.toEqual({ targetId: "A-TAB" });
    } finally {
      setBrowserStateRuntime(original);
    }
  });

  it("drops the registered stable tab id once the browser-control service restarted with the tab store retained", async () => {
    tracked.push({ sessionKey: sessionA, targetId: "A-TAB", profile, route: hostRoute });
    const startControl = () =>
      withBrowserControlStart(() =>
        ensureBrowserControlRuntime({
          server: null,
          port: 18_791,
          resolved: { profiles: {}, controlPort: 18_791 } as never,
        }),
      );
    const stopControl = () =>
      stopBrowserControlRuntime({ requestedBy: "service", onWarn: () => {} });
    await startControl();
    try {
      await trackSessionBrowserTab({
        sessionKey: sessionA,
        targetId: "A-TAB",
        route: hostRoute,
        ownership: durableOwnership("A-TAB", profile, "browser-a"),
        profile,
        stableTabId: "t1",
        now: 1_000,
      });
      const retained = getBrowserStateRuntime();
      await expect(
        latestSessionBrowserTab({
          sessionKey: sessionA,
          route: hostRoute,
          profile,
          includeDurable: true,
        }),
      ).resolves.toEqual({ targetId: "A-TAB", stableTabId: "t1" });

      await stopControl();
      await startControl();

      expect(getBrowserStateRuntime()).toBe(retained);
      await expect(
        latestSessionBrowserTab({
          sessionKey: sessionA,
          route: hostRoute,
          profile,
          includeDurable: true,
        }),
      ).resolves.toEqual({ targetId: "A-TAB" });
      await expect(
        latestTargetId({ sessionKey: sessionB, route: hostRoute, profile, includeDurable: true }),
      ).resolves.toBeUndefined();
    } finally {
      await stopControl();
    }
  });

  it("drops the registered stable tab id once its profile was deleted and recreated, and keeps it for a retained profile runtime", async () => {
    tracked.push({ sessionKey: sessionA, targetId: "A-TAB", profile, route: hostRoute });
    const state = await withBrowserControlStart(() =>
      ensureBrowserControlRuntime({
        server: null,
        port: 18_791,
        resolved: { profiles: {}, controlPort: 18_791 } as never,
      }),
    );
    try {
      state.profiles.set(profile, { profile: { name: profile } } as never);
      await trackSessionBrowserTab({
        sessionKey: sessionA,
        targetId: "A-TAB",
        route: hostRoute,
        ownership: durableOwnership("A-TAB", profile, "browser-a"),
        profile,
        stableTabId: "t1",
        now: 1_000,
      });
      await expect(
        latestSessionBrowserTab({
          sessionKey: sessionA,
          route: hostRoute,
          profile,
          includeDurable: true,
        }),
      ).resolves.toEqual({ targetId: "A-TAB", stableTabId: "t1" });

      state.profiles.set(profile, state.profiles.get(profile) as never);
      await expect(
        latestSessionBrowserTab({
          sessionKey: sessionA,
          route: hostRoute,
          profile,
          includeDurable: true,
        }),
      ).resolves.toEqual({ targetId: "A-TAB", stableTabId: "t1" });

      state.profiles.delete(profile);
      state.profiles.set(profile, { profile: { name: profile } } as never);
      await expect(
        latestSessionBrowserTab({
          sessionKey: sessionA,
          route: hostRoute,
          profile,
          includeDurable: true,
        }),
      ).resolves.toEqual({ targetId: "A-TAB" });
    } finally {
      await stopBrowserControlRuntime({ requestedBy: "service", onWarn: () => {} });
    }
  });

  it.each([
    ["sandbox bridge", { kind: "browser-control" as const, baseUrl: "http://127.0.0.1:19002" }],
    [
      "node proxy",
      {
        kind: "node-proxy" as const,
        nodeId: "node-1",
        closeTarget: async () => ({ status: "closed" as const }),
      },
    ],
  ])(
    "keeps the stable tab id of a %s tab when a same-named host profile is created or recreated and the control service restarts",
    async (_name, bridgeRoute) => {
      const startControl = () =>
        withBrowserControlStart(() =>
          ensureBrowserControlRuntime({
            server: null,
            port: 18_791,
            resolved: { profiles: {}, controlPort: 18_791 } as never,
          }),
        );
      const state = await startControl();
      try {
        tracked.push({ sessionKey: sessionA, targetId: "A-TAB", profile, route: bridgeRoute });
        await trackSessionBrowserTab({
          sessionKey: sessionA,
          targetId: "A-TAB",
          route: bridgeRoute,
          profile,
          stableTabId: "t1",
          now: 1_000,
        });
        const read = () =>
          latestSessionBrowserTab({ sessionKey: sessionA, route: bridgeRoute, profile });

        state.profiles.set(profile, { profile: { name: profile } } as never);
        await expect(read()).resolves.toEqual({ targetId: "A-TAB", stableTabId: "t1" });

        state.profiles.delete(profile);
        state.profiles.set(profile, { profile: { name: profile } } as never);
        await expect(read()).resolves.toEqual({ targetId: "A-TAB", stableTabId: "t1" });

        await stopBrowserControlRuntime({ requestedBy: "service", onWarn: () => {} });
        await startControl();
        await expect(read()).resolves.toEqual({ targetId: "A-TAB", stableTabId: "t1" });
      } finally {
        await stopBrowserControlRuntime({ requestedBy: "service", onWarn: () => {} });
      }
    },
  );

  it("keeps the registered tab id apart from a label that spells a sibling's tab id", async () => {
    tracked.push({ sessionKey: sessionA, targetId: "A-TAB", profile });
    await trackSessionBrowserTab({
      sessionKey: sessionA,
      targetId: "A-TAB",
      route,
      profile,
      aliases: ["A-TAB", "t2", "t1"],
      stableTabId: "t2",
      now: 1_000,
    });

    const resolved = await latestSessionBrowserTab({ sessionKey: sessionA, route, profile });

    expect(resolved?.stableTabId).toBe("t2");
  });

  it("returns the stable tab id of a durable tab and drops it once the session untracks the tab", async () => {
    const durableRoute = { kind: "browser-control" as const };
    await trackSessionBrowserTab({
      sessionKey: sessionA,
      targetId: "A-NATIVE",
      route: durableRoute,
      profile,
      ownership: durableOwnership("A-NATIVE", "profile-a", "browser-a"),
      stableTabId: "t1",
      now: 1_000,
    });
    const ask = { sessionKey: sessionA, route: durableRoute, profile, includeDurable: true };

    await expect(latestSessionBrowserTab(ask)).resolves.toEqual({
      targetId: "A-NATIVE",
      stableTabId: "t1",
    });

    await untrackSessionBrowserTab({
      sessionKey: sessionA,
      targetId: "A-NATIVE",
      route: durableRoute,
      profile,
    });

    await expect(latestSessionBrowserTab(ask)).resolves.toBeUndefined();
  });
});

describe("adoptSessionBrowserTabReplacement", () => {
  installSessionTabRegistrySqliteHarness();

  afterEach(async () => {
    for (const tab of tracked.splice(0)) {
      await untrackSessionBrowserTab({ route, ...tab });
    }
  });

  it("lets untrack on the replacement remove the registration it replaced", async () => {
    await track(sessionA, "A1", 1_000);
    await track(sessionA, "A2", 2_000);
    adoptSessionBrowserTabReplacement({
      sessionKey: sessionA,
      route,
      profile,
      targetId: "A2",
      replacementTargetId: "D",
    });

    await untrackSessionBrowserTab({ sessionKey: sessionA, targetId: "D", route, profile });

    await expect(latest(sessionA)).resolves.toBe("A1");
  });

  it("lets activity on the replacement refresh the registration it replaced", async () => {
    await track(sessionA, "A1", 2_000);
    await track(sessionA, "A2", 1_000);
    adoptSessionBrowserTabReplacement({
      sessionKey: sessionA,
      route,
      profile,
      targetId: "A2",
      replacementTargetId: "D",
    });

    await touchSessionBrowserTab({
      sessionKey: sessionA,
      targetId: "D",
      route,
      profile,
      now: 5_000,
    });

    await expect(latest(sessionA)).resolves.toBe("A2");
  });

  it("does not link the replacement into another session's registration", async () => {
    await track(sessionA, "A1", 1_000);
    adoptSessionBrowserTabReplacement({
      sessionKey: sessionB,
      route,
      profile,
      targetId: "A1",
      replacementTargetId: "D",
    });

    await untrackSessionBrowserTab({ sessionKey: sessionA, targetId: "D", route, profile });

    await expect(latest(sessionA)).resolves.toBe("A1");
  });

  it("links the replacement of a durable tab to its stored registration", async () => {
    const durableRoute = { kind: "browser-control" as const };
    for (const [targetId, now] of [
      ["A1", 2_000],
      ["A2", 1_000],
    ] as const) {
      await trackSessionBrowserTab({
        sessionKey: sessionA,
        targetId,
        route: durableRoute,
        profile,
        ownership: durableOwnership(targetId, "profile-a", "browser-a"),
        now,
      });
    }
    adoptSessionBrowserTabReplacement({
      sessionKey: sessionA,
      route: durableRoute,
      profile,
      targetId: "A2",
      replacementTargetId: "D",
    });
    await touchSessionBrowserTab({
      sessionKey: sessionA,
      targetId: "D",
      route: durableRoute,
      profile,
      now: 5_000,
    });

    await expect(
      latestTargetId({ sessionKey: sessionA, route: durableRoute, profile, includeDurable: true }),
    ).resolves.toBe("A2");
  });
});

describe("session tab selection", () => {
  installSessionTabRegistrySqliteHarness();

  afterEach(async () => {
    for (const tab of tracked.splice(0)) {
      await untrackSessionBrowserTab({ route, ...tab });
    }
    clearSessionBrowserTabSelection({ sessionKey: sessionA, route, profile });
    clearSessionBrowserTabSelection({ sessionKey: sessionB, route, profile });
  });

  it("remembers an explicit selection per session without owning the selected tab", async () => {
    await track(sessionA, "A1", 1_000);
    selectSessionBrowserTab({ sessionKey: sessionA, route, profile, targetId: "USER-TAB" });

    expect(selectedSessionBrowserTab({ sessionKey: sessionA, route, profile })).toBe("USER-TAB");
    expect(selectedSessionBrowserTab({ sessionKey: sessionB, route, profile })).toBeUndefined();
    await expect(latest(sessionA)).resolves.toBe("A1");
    await expect(
      filterTrackedSessionBrowserTabs({
        sessionKey: sessionA,
        route,
        profile,
        tabs: [{ targetId: "USER-TAB" }],
      }),
    ).resolves.toEqual([]);
  });

  it("ends the selection when the session touches a tab it owns", async () => {
    await track(sessionA, "A1", 1_000);
    selectSessionBrowserTab({ sessionKey: sessionA, route, profile, targetId: "USER-TAB" });

    await touchSessionBrowserTab({
      sessionKey: sessionA,
      targetId: "A1",
      route,
      profile,
      now: 2_000,
    });

    expect(selectedSessionBrowserTab({ sessionKey: sessionA, route, profile })).toBeUndefined();
  });

  it("keeps the selection when the session touches a tab it does not own", async () => {
    await track(sessionA, "A1", 1_000);
    selectSessionBrowserTab({ sessionKey: sessionA, route, profile, targetId: "USER-TAB" });

    await touchSessionBrowserTab({
      sessionKey: sessionA,
      targetId: "USER-TAB",
      route,
      profile,
      now: 2_000,
    });

    expect(selectedSessionBrowserTab({ sessionKey: sessionA, route, profile })).toBe("USER-TAB");
  });

  it("ends the selection when the session opens a new tab", async () => {
    selectSessionBrowserTab({ sessionKey: sessionA, route, profile, targetId: "USER-TAB" });

    await track(sessionA, "A-NEW", 3_000);

    expect(selectedSessionBrowserTab({ sessionKey: sessionA, route, profile })).toBeUndefined();
  });
});
