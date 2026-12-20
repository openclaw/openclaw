import { afterEach, describe, expect, it } from "vitest";
import {
  latestSessionBrowserTabTargetId,
  touchSessionBrowserTab,
  trackSessionBrowserTab,
  untrackSessionBrowserTab,
} from "./session-tab-registry.js";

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
});
