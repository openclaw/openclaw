import { afterEach, describe, expect, it } from "vitest";
import { volatileTabsBySession } from "./session-tab-process-state.js";
import {
  latestSessionBrowserTabTargetId,
  sessionBrowserTabAliases,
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
const sessionA = "agent:main:latest-a";
const sessionB = "agent:main:latest-b";
const profile = "dark-templar";
const tracked: Array<{ sessionKey: string; targetId: string; profile: string }> = [];

async function track(sessionKey: string, targetId: string, now: number, tabProfile = profile) {
  tracked.push({ sessionKey, targetId, profile: tabProfile });
  await trackSessionBrowserTab({ sessionKey, targetId, route, profile: tabProfile, now });
}

function latest(sessionKey: string | undefined) {
  return latestSessionBrowserTabTargetId({ sessionKey, route, profile });
}

describe("latestSessionBrowserTabTargetId", () => {
  installSessionTabRegistrySqliteHarness();

  afterEach(async () => {
    for (const tab of tracked.splice(0)) {
      await untrackSessionBrowserTab({ ...tab, route });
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
      latestSessionBrowserTabTargetId({ sessionKey: sessionA, route: durableRoute, profile }),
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
      latestSessionBrowserTabTargetId({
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
      latestSessionBrowserTabTargetId({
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
      now: 1_000,
    });

    expect(
      sessionBrowserTabAliases({ sessionKey: sessionA, route, profile, targetId: "A-TAB" }),
    ).toContain("t1");
    expect(
      sessionBrowserTabAliases({ sessionKey: sessionB, route, profile, targetId: "A-TAB" }),
    ).toEqual([]);
  });

  it("returns the stable tab id of a durable tab and drops it once the session untracks the tab", async () => {
    const durableRoute = { kind: "browser-control" as const };
    await trackSessionBrowserTab({
      sessionKey: sessionA,
      targetId: "A-NATIVE",
      route: durableRoute,
      profile,
      ownership: durableOwnership("A-NATIVE", "profile-a", "browser-a"),
      aliases: ["A-NATIVE", "t1"],
      now: 1_000,
    });

    expect(
      sessionBrowserTabAliases({
        sessionKey: sessionA,
        route: durableRoute,
        profile,
        targetId: "A-NATIVE",
      }),
    ).toContain("t1");

    await untrackSessionBrowserTab({
      sessionKey: sessionA,
      targetId: "A-NATIVE",
      route: durableRoute,
      profile,
    });

    expect(
      sessionBrowserTabAliases({
        sessionKey: sessionA,
        route: durableRoute,
        profile,
        targetId: "A-NATIVE",
      }),
    ).toEqual([]);
  });
});
