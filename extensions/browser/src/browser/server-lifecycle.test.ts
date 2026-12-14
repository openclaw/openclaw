import { beforeEach, describe, expect, it, vi } from "vitest";
import { setStickyTargetId } from "./server-context.sticky.js";
import type { ProfileRuntimeState } from "./server-context.types.js";
import { hasSessionStickyTargetsForSessions } from "./session-tab-process-state.js";

const beginProfileTransitionMock = vi.hoisted(() => vi.fn());

vi.mock("./server-context.lifecycle.js", () => ({
  beginProfileTransition: beginProfileTransitionMock,
}));

const { stopKnownBrowserProfiles } = await import("./server-lifecycle.js");

beforeEach(() => {
  beginProfileTransitionMock.mockReset();
});

describe("stopKnownBrowserProfiles", () => {
  it("invalidates every profile before awaiting either drain", async () => {
    const releases: Array<() => void> = [];
    beginProfileTransitionMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          releases.push(() => resolve({ stopped: true }));
        }),
    );
    const runtimes = [{ profile: { name: "openclaw" } }, { profile: { name: "user" } }];
    const state = { profiles: new Map(runtimes.map((runtime) => [runtime.profile.name, runtime])) };

    const stopping = stopKnownBrowserProfiles({
      current: state as never,
      closeSharedAdapters: true,
      onWarn: vi.fn(),
    });

    expect(beginProfileTransitionMock).toHaveBeenCalledTimes(2);
    expect(releases).toHaveLength(2);
    for (const release of releases) {
      release();
    }
    await stopping;
  });

  it("warns after parallel drains when one profile cleanup fails", async () => {
    beginProfileTransitionMock
      .mockResolvedValueOnce({ stopped: true })
      .mockRejectedValueOnce(new Error("profile stop failed"));
    const runtimes = [{ profile: { name: "openclaw" } }, { profile: { name: "user" } }];
    const state = { profiles: new Map(runtimes.map((runtime) => [runtime.profile.name, runtime])) };
    const onWarn = vi.fn();

    await expect(
      stopKnownBrowserProfiles({
        current: state as never,
        closeSharedAdapters: true,
        onWarn,
      }),
    ).rejects.toThrow("profile stop failed");

    expect(onWarn).toHaveBeenCalledWith("openclaw browser stop failed: Error: profile stop failed");
  });

  it("unregisters drained profile session sticky maps on browser runtime shutdown", async () => {
    beginProfileTransitionMock.mockResolvedValueOnce({ stopped: true });
    const sessionKey = "agent:main:shutdown-sticky-leak";
    const runtime = {
      profile: { name: "openclaw" },
      running: null,
      lastTargetId: null,
    } as ProfileRuntimeState;
    setStickyTargetId(runtime, "TAB_1", sessionKey);
    expect(hasSessionStickyTargetsForSessions(new Set([sessionKey]))).toBe(true);

    const state = { profiles: new Map([[runtime.profile.name, runtime]]) };
    await stopKnownBrowserProfiles({
      current: state as never,
      closeSharedAdapters: true,
      onWarn: vi.fn(),
    });

    expect(hasSessionStickyTargetsForSessions(new Set([sessionKey]))).toBe(false);
    expect(runtime.lastTargetIdBySession?.size).toBe(0);
  });
});
