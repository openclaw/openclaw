import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { SessionEntryCurrentPreparation } from "openclaw/plugin-sdk/plugin-state-runtime";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getBrowserStateRuntime } from "../browser-runtime-state.js";
import { createBrowserToolSessionTabs } from "../browser-tool-session-tabs.js";
import type { CloseTrackedCdpTargetResult } from "./cdp.helpers.js";
import { BROWSER_TAB_UNREACHABLE_RETIRE_MS } from "./constants.js";
import { browserSessionTabStorageKey } from "./session-tab-identity.js";
import { startCapCarriedSessions, stopCapCarriedSessions } from "./session-tab-process-state.js";
import {
  cdpMocks,
  clearProcessLocalTabState,
  setBrowserProfileConfig,
  installSessionTabRegistrySqliteHarness,
} from "./session-tab-registry.sqlite.test-harness.js";
import {
  type CloseTab,
  type DurableRecord,
  type RegistryModule,
  durableOwnership as ownership,
} from "./session-tab-registry.sqlite.test-helpers.js";

const { debugDiagnostics } = vi.hoisted(() => ({
  debugDiagnostics: vi.fn<(message: string) => void>(),
}));

vi.mock("openclaw/plugin-sdk/logging-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/logging-core")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => {
      const logger = actual.createSubsystemLogger(subsystem);
      return {
        ...logger,
        child: (name: string) => {
          const child = logger.child(name);
          return {
            ...child,
            child: (nested: string) => ({
              ...child.child(nested),
              ...(subsystem === "browser" && name === "service" && nested === "session-tabs"
                ? { debug: debugDiagnostics }
                : {}),
            }),
          };
        },
      };
    },
  };
});

type Cleanup = RegistryModule["closeTrackedBrowserTabsForSessions"];
const identity = (targetId: string, sessionKey = "agent:main:main", profile = "remote") => ({
  sessionKey,
  targetId,
  profile,
});
const owned = (
  targetId: string,
  nativeTargetId: string,
  options: Partial<Parameters<RegistryModule["trackSessionBrowserTab"]>[0]> = {},
) => ({ ...identity(targetId), ownership: ownership(nativeTargetId), ...options });
function record(nativeTargetId: string, overrides: Partial<DurableRecord> = {}): DurableRecord {
  return {
    version: 1,
    sessionKey: "agent:main:main",
    nativeTargetId,
    profile: "remote",
    profileFingerprint: "test-profile-fingerprint",
    browserInstanceFingerprint: "test-browser-instance-fingerprint",
    interactionTargetKind: "native",
    trackedAt: 1_000,
    lastUsedAt: 1_000,
    ...overrides,
  };
}

describe("durable session tab registry", () => {
  const { openStore, installRuntime, freshRegistry } = installSessionTabRegistrySqliteHarness();
  beforeEach(setBrowserProfileConfig);
  const rows = () =>
    openStore()
      .entries()
      .map((entry) => entry.value);
  const expectRows = (...expected: object[]) =>
    expect(rows()).toEqual(expected.map((row) => expect.objectContaining(row)));
  const expectUnclaimedRow = (expected: object) => {
    expectRows(expected);
    expect(rows()[0]).not.toHaveProperty("cleanupAttemptToken");
  };
  const close = (
    registry: RegistryModule,
    options: Omit<Parameters<Cleanup>[0], "sessionKeys"> & SessionEntryCurrentPreparation,
    sessionKeys = ["agent:main:main"],
  ) => registry.closeTrackedBrowserTabsForSessions({ sessionKeys, ...options });

  it.each(["volatile", "durable", "restarted"])(
    "keeps another agent's global tabs during %s cleanup",
    async (kind) => {
      const registry = await freshRegistry("agent-scope");
      for (const agentId of ["alpha", "beta"]) {
        const params = { agentId, sessionKey: "global", defaultProfile: "remote", registry };
        const tabs = createBrowserToolSessionTabs(params);
        await tabs.trackOpened(
          {
            targetId: `${agentId}-tab`,
            resolvedProfile: "remote",
            ...(kind === "volatile" ? {} : { ownership: ownership(`${agentId}-tab`) }),
          },
          async () => {},
        );
      }
      if (kind === "restarted") {
        clearProcessLocalTabState();
        await installRuntime();
      }
      const closed: string[] = [];
      const closeTab = async ({ targetId }: { targetId: string }) => {
        closed.push(targetId);
      };
      await close(registry, { closeTab }, ["global"]);
      expect(closed).toEqual([]);
      await close(registry, { closeTab }, ["agent:alpha:global"]);
      expect(closed).toEqual(["alpha-tab"]);
      await close(registry, { closeTab }, ["agent:beta:global"]);
      expect(closed).toEqual(["alpha-tab", "beta-tab"]);
    },
  );

  it("prunes legacy raw ownership without adopting or closing its tabs", async () => {
    const registry = await freshRegistry("legacy-ownership");
    const legacy = record("legacy-tab", {
      sessionKey: "global",
      profileFingerprint: "profile",
      browserInstanceFingerprint: "browser",
      trackedAt: 0,
      lastUsedAt: 0,
    });
    const key = browserSessionTabStorageKey(legacy);
    openStore().register(key, legacy);
    const unknownRecord = { ...legacy, version: 999 };
    openStore().register("unknown-legacy", unknownRecord);
    clearProcessLocalTabState();
    await installRuntime();
    const closeTab = vi.fn<CloseTab>(async () => {});
    expect(
      await registry.filterTrackedSessionBrowserTabs({
        sessionKey: "agent:alpha:global",
        profile: "remote",
        tabs: [{ targetId: "legacy-tab" }],
      }),
    ).toEqual([]);
    await close(registry, { closeTab }, ["global", "agent:alpha:global"]);
    await registry.sweepTrackedBrowserTabs({ now: 1000, idleMs: 1, closeTab });
    expect(closeTab).not.toHaveBeenCalled();
    expect([openStore().lookup(key), openStore().lookup("unknown-legacy")]).toEqual([
      undefined,
      undefined,
    ]);
  });

  it("does not publish volatile ownership after its hydrated runtime is replaced", async () => {
    const registry = await freshRegistry("volatile-runtime-replacement");
    const tracking = registry.trackSessionBrowserTab(identity("stale-volatile"));
    const replacement = Promise.resolve().then(() => installRuntime());
    try {
      await expect(tracking).rejects.toThrow("Browser session tab store owner changed");
    } finally {
      await Promise.allSettled([tracking, replacement]);
    }
    const closeTab = vi.fn<CloseTab>(async () => {});
    expect(await close(registry, { closeTab })).toBe(0);
    expect(closeTab).not.toHaveBeenCalled();
  });

  it("keeps browser-bridge aliases isolated from host-browser durable records", async () => {
    const registry = await freshRegistry("bridge-alias-isolation");
    await registry.trackSessionBrowserTab(owned("shared-target", "NATIVE-HOST", { now: 1_000 }));
    const bridge = {
      ...identity("shared-target"),
      route: { kind: "browser-control", baseUrl: "http://127.0.0.1:9999" },
    } as const;
    await registry.trackSessionBrowserTab({
      ...bridge,
      ownership: ownership("NATIVE-BRIDGE"),
      now: 2_000,
    });
    await registry.touchSessionBrowserTab({ ...bridge, now: 3_000 });
    await registry.untrackSessionBrowserTab(bridge);
    expectRows({ nativeTargetId: "NATIVE-HOST", lastUsedAt: 1_000 });
  });

  it("prefers an exact durable target over a volatile alias while untracking", async () => {
    const registry = await freshRegistry("durable-exact-over-volatile-alias");
    await registry.trackSessionBrowserTab(
      owned("DURABLE-NATIVE", "DURABLE-NATIVE", { now: 1_000 }),
    );

    clearProcessLocalTabState();
    await installRuntime();
    const restarted = await freshRegistry("durable-exact-over-volatile-alias-restarted");
    await restarted.trackSessionBrowserTab({
      ...identity("VOLATILE-RAW"),
      ownership: { status: "non-durable", reason: "browser-identity-lookup-failed" },
      aliases: ["DURABLE-NATIVE"],
      now: 2_000,
    });

    await restarted.untrackSessionBrowserTab(identity("DURABLE-NATIVE"));
    expect(openStore().entries()).toEqual([]);

    const closeTab = vi.fn<CloseTab>(async () => {});
    await expect(close(restarted, { closeTab })).resolves.toBe(1);
    expect(closeTab).toHaveBeenCalledWith({
      targetId: "VOLATILE-RAW",
      baseUrl: undefined,
      profile: "remote",
    });
  });

  it("prefers an exact volatile target over a durable alias while untracking", async () => {
    const registry = await freshRegistry("volatile-exact-over-durable-alias");
    await registry.trackSessionBrowserTab({
      ...identity("DURABLE-OPAQUE"),
      ownership: ownership("DURABLE-NATIVE"),
      aliases: ["VOLATILE-RAW"],
      now: 1_000,
    });
    await registry.trackSessionBrowserTab({
      ...identity("VOLATILE-RAW"),
      ownership: { status: "non-durable", reason: "browser-identity-lookup-failed" },
      now: 2_000,
    });

    await registry.untrackSessionBrowserTab(identity("VOLATILE-RAW"));
    expect(openStore().entries()).toHaveLength(1);

    const closeTab = vi.fn<CloseTab>(async () => {});
    await expect(close(registry, { closeTab })).resolves.toBe(1);
    expect(closeTab).toHaveBeenCalledWith(
      expect.objectContaining({ nativeTargetId: "DURABLE-NATIVE" }),
    );
  });

  it("keeps durable ownership when volatile exact profile aliases are ambiguous", async () => {
    const registry = await freshRegistry("cross-kind-exact-ambiguity");
    await registry.trackSessionBrowserTab({
      ...identity("SHARED-NATIVE", "agent:main:main", "requested-profile"),
      ownership: ownership("SHARED-NATIVE"),
      now: 1_000,
    });
    for (const profile of ["resolved-a", "resolved-b"]) {
      await registry.trackSessionBrowserTab({
        sessionKey: "agent:main:main",
        targetId: "SHARED-NATIVE",
        profile,
        profileAliases: ["requested-profile"],
        ownership: { status: "non-durable", reason: "browser-identity-lookup-failed" },
        now: 2_000,
      });
    }

    await registry.untrackSessionBrowserTab(
      identity("SHARED-NATIVE", "agent:main:main", "requested-profile"),
    );
    expect(openStore().entries()).toHaveLength(1);

    const closeTab = vi.fn<CloseTab>(async () => {});
    await expect(close(registry, { closeTab })).resolves.toBe(3);
    expect(closeTab).toHaveBeenCalledTimes(3);
    expect(closeTab).toHaveBeenCalledWith(
      expect.objectContaining({ nativeTargetId: "SHARED-NATIVE", profile: "requested-profile" }),
    );
  });

  it("fails closed when resolved-profile aliases collide", async () => {
    const registry = await freshRegistry("resolved-profile-collision");
    for (const [profile, nativeTargetId] of [
      ["resolved-a", "browser-a"],
      ["resolved-b", "browser-b"],
    ] as const) {
      await registry.trackSessionBrowserTab({
        sessionKey: "agent:main:main",
        targetId: "NATIVE-SHARED",
        profile,
        profileAliases: ["requested-profile"],
        ownership: ownership("NATIVE-SHARED", `profile-${profile}`, nativeTargetId),
        now: 1_000,
      });
    }

    clearProcessLocalTabState();
    await installRuntime();
    const restarted = await freshRegistry("resolved-profile-collision-restarted");

    await restarted.touchSessionBrowserTab({
      ...identity("NATIVE-SHARED", "agent:main:main", "requested-profile"),
      now: 9_000,
    });
    expect(rows()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ browserInstanceFingerprint: "browser-a", lastUsedAt: 1_000 }),
        expect.objectContaining({ browserInstanceFingerprint: "browser-b", lastUsedAt: 1_000 }),
      ]),
    );

    await restarted.untrackSessionBrowserTab(
      identity("NATIVE-SHARED", "agent:main:main", "resolved-b"),
    );
    await restarted.touchSessionBrowserTab({
      ...identity("NATIVE-SHARED", "agent:main:main", "requested-profile"),
      now: 10_000,
    });
    expectRows({ browserInstanceFingerprint: "browser-a", lastUsedAt: 10_000 });
  });

  it("keeps identical native ids isolated across browser instances", async () => {
    const first = await freshRegistry("browser-instance-collision-first");
    await first.trackSessionBrowserTab({
      ...identity("NATIVE-SHARED", "agent:main:collision"),
      ownership: ownership("NATIVE-SHARED", "profile-a", "browser-a"),
      now: 1_000,
    });
    await first.trackSessionBrowserTab({
      ...identity("NATIVE-SHARED", "agent:main:collision"),
      ownership: ownership("NATIVE-SHARED", "profile-b", "browser-b"),
      now: 2_000,
    });
    expect(openStore().entries()).toHaveLength(2);

    clearProcessLocalTabState();
    const restarted = await freshRegistry("browser-instance-collision-restarted");
    await restarted.touchSessionBrowserTab({
      ...identity("NATIVE-SHARED", "agent:main:collision"),
      now: 10_000,
    });
    const closeTab = vi.fn<CloseTab>(async () => {});
    await expect(
      restarted.sweepTrackedBrowserTabs({ now: 10_000, idleMs: 1, closeTab }),
    ).resolves.toBe(0);
    expect(closeTab).not.toHaveBeenCalled();
    expect(
      rows()
        .map((row) => (row as DurableRecord).lastUsedAt)
        .toSorted((left, right) => left - right),
    ).toEqual([1_000, 2_000]);
  });

  it("fails closed at capacity without evicting an existing ownership record", async () => {
    const registry = await freshRegistry("capacity");
    const store = openStore();
    for (let index = 0; index < 5_000; index += 1) {
      const row = record(`NATIVE-${index}`, {
        interactionTargetKind: "opaque",
        trackedAt: index + 1,
        lastUsedAt: index + 1,
      });
      store.register(browserSessionTabStorageKey(row), row);
    }
    await expect(
      registry.trackSessionBrowserTab(owned("tab-5000", "NATIVE-5000", { now: 5_001 })),
    ).rejects.toThrow(/5000-row limit/);

    const records = rows() as DurableRecord[];
    expect(records).toHaveLength(5_000);
    expect(records.some((row) => row.nativeTargetId === "NATIVE-0")).toBe(true);
    expect(records.some((row) => row.nativeTargetId === "NATIVE-4999")).toBe(true);
    expect(records.some((row) => row.nativeTargetId === "NATIVE-5000")).toBe(false);
  });

  it("keeps transient close failures and retires terminal outcomes", async () => {
    const registry = await freshRegistry("outcomes");
    for (const target of ["closed", "missing", "mismatch", "unavailable"]) {
      await registry.trackSessionBrowserTab(
        owned(target, `NATIVE-${target}`, { sessionKey: `agent:main:${target}` }),
      );
    }
    const outcomeByTarget: Record<string, CloseTrackedCdpTargetResult> = {
      "NATIVE-closed": { status: "closed" },
      "NATIVE-missing": { status: "missing" },
      "NATIVE-mismatch": { status: "ownership-mismatch" },
      "NATIVE-unavailable": { status: "unavailable", reason: "target-lookup-failed" },
    };
    cdpMocks.closeTrackedCdpTarget.mockImplementation(
      async ({ nativeTargetId }) => outcomeByTarget[nativeTargetId]!,
    );

    await expect(
      close(registry, {}, ["agent:main:closed", "agent:main:missing", "agent:main:mismatch"]),
    ).resolves.toBe(1);
    await expect(close(registry, {}, ["agent:main:unavailable"])).resolves.toBe(0);
    expectRows({ nativeTargetId: "NATIVE-unavailable" });
  });

  it("warns once per deferred durable tab and keeps repeated deferrals at debug level", async () => {
    const registry = await freshRegistry("deferred-warning-bound");
    const tracked = 1_000;
    await registry.trackSessionBrowserTab(owned("gone", "NATIVE-gone", { now: tracked }));
    const warnings: string[] = [];
    debugDiagnostics.mockClear();
    let reason: "browser-identity-lookup-failed" | "browser-identity-unavailable" =
      "browser-identity-lookup-failed";
    cdpMocks.closeTrackedCdpTarget.mockImplementation(async () => ({
      status: "unavailable",
      reason,
    }));
    const deferred = (value: string) => `deferred tracked browser tab NATIVE-gone: ${value}`;
    const sweepAt = (now: number) =>
      registry.sweepTrackedBrowserTabs({
        now,
        idleMs: 1,
        onWarn: (message) => warnings.push(message),
      });

    await sweepAt(tracked + 1);
    await sweepAt(tracked + 2);
    await sweepAt(tracked + 3);
    expect(warnings).toEqual([deferred("browser-identity-lookup-failed")]);
    expect(debugDiagnostics.mock.calls.map(([message]) => message)).toEqual([
      deferred("browser-identity-lookup-failed"),
      deferred("browser-identity-lookup-failed"),
    ]);
    expect(openStore().entries()).toHaveLength(1);

    reason = "browser-identity-unavailable";
    await sweepAt(tracked + 4);
    expect(warnings).toEqual([
      deferred("browser-identity-lookup-failed"),
      deferred("browser-identity-unavailable"),
    ]);

    await sweepAt(tracked + BROWSER_TAB_UNREACHABLE_RETIRE_MS);
    expect(warnings).toEqual([
      deferred("browser-identity-lookup-failed"),
      deferred("browser-identity-unavailable"),
      "retired unreachable tracked browser tab NATIVE-gone: browser-identity-unavailable",
    ]);
    expect(openStore().entries()).toEqual([]);
  });

  it("re-counts a deferred subagent cap close after another tab closes", async () => {
    const registry = await freshRegistry("subagent-deferred-cap");
    const subagent = "agent:main:subagent:child";
    const track = (index: number) =>
      registry.trackSessionBrowserTab(
        owned(`s-${index}`, `NATIVE-s-${index}`, { sessionKey: subagent, now: 1_000 + index }),
      );
    for (let index = 0; index < 9; index += 1) {
      await track(index);
    }
    const sweep = (now: number) =>
      registry.sweepTrackedBrowserTabs({
        now,
        idleMs: 1,
        maxTabsPerSession: 8,
        sessionFilter: (key) => !key.includes(":subagent:"),
        capSessionFilter: () => true,
        onWarn: () => {},
      });
    cdpMocks.closeTrackedCdpTarget.mockResolvedValueOnce({
      status: "unavailable",
      reason: "browser-identity-lookup-failed",
    });
    await expect(sweep(2_000)).resolves.toBe(0);
    expect(rows()).toHaveLength(9);
    expect((rows() as DurableRecord[]).filter((row) => row.cleanupAttemptToken)).toEqual([]);

    await registry.untrackSessionBrowserTab(identity("s-5", subagent));
    await expect(sweep(3_000)).resolves.toBe(0);
    expect(rows()).toHaveLength(8);
    expect(rows()).toContainEqual(expect.objectContaining({ nativeTargetId: "NATIVE-s-0" }));

    await track(9);
    await expect(sweep(4_000)).resolves.toBe(1);
    expect(rows()).not.toContainEqual(expect.objectContaining({ nativeTargetId: "NATIVE-s-0" }));
    expect(rows()).toHaveLength(8);
  });

  it("rechecks the subagent cap at dispatch after a sibling closes", async () => {
    const registry = await freshRegistry("subagent-cap-dispatch");
    const subagent = "agent:main:subagent:child";
    for (let index = 0; index < 9; index += 1) {
      await registry.trackSessionBrowserTab(
        owned(`s-${index}`, `NATIVE-s-${index}`, { sessionKey: subagent, now: 1_000 + index }),
      );
    }
    cdpMocks.closeTrackedCdpTarget.mockImplementationOnce(async ({ closeIfCurrent }) => {
      await registry.untrackSessionBrowserTab(identity("s-5", subagent));
      return (await closeIfCurrent?.(async () => ({ status: "closed" }))) ?? { status: "closed" };
    });
    await expect(
      registry.sweepTrackedBrowserTabs({
        now: 2_000,
        maxTabsPerSession: 8,
        sessionFilter: (key) => !key.includes(":subagent:"),
        capSessionFilter: () => true,
        onWarn: () => {},
      }),
    ).resolves.toBe(0);
    expect(rows()).toHaveLength(8);
    expect(rows()).toContainEqual(expect.objectContaining({ nativeTargetId: "NATIVE-s-0" }));
  });

  it("caps only subagent sessions first tracked since cleanup started", async () => {
    const registry = await freshRegistry("subagent-cap-carried-over");
    const track = (sessionKey: string, index: number, now: number) =>
      registry.trackSessionBrowserTab(
        owned(`${sessionKey}-${index}`, `NATIVE-${sessionKey}-${index}`, { sessionKey, now }),
      );
    const carried = "agent:main:subagent:carried";
    const fresh = "agent:main:subagent:fresh";
    await track(carried, 0, 1_000);
    for (let index = 1; index < 10; index += 1) {
      await track(carried, index, 5_000 + index);
      await track(fresh, index, 5_000 + index);
    }
    await track(fresh, 0, 5_000);
    await expect(
      registry.sweepTrackedBrowserTabs({
        now: 6_000,
        maxTabsPerSession: 8,
        sessionFilter: (key) => !key.includes(":subagent:"),
        capSessionFilter: () => true,
        capTrackedSince: 5_000,
        onWarn: () => {},
      }),
    ).resolves.toBe(2);
    expect((rows() as DurableRecord[]).filter((row) => row.sessionKey === carried)).toHaveLength(
      10,
    );
    expect((rows() as DurableRecord[]).filter((row) => row.sessionKey === fresh)).toHaveLength(8);
  });

  it("keeps a carried-over subagent uncapped after its pre-start tabs close", async () => {
    const registry = await freshRegistry("subagent-cap-carried-turnover");
    const track = (sessionKey: string, index: number, now: number) =>
      registry.trackSessionBrowserTab(
        owned(`${sessionKey}-${index}`, `NATIVE-${sessionKey}-${index}`, { sessionKey, now }),
      );
    const swept = "agent:main:subagent:swept";
    const seeded = "agent:main:subagent:seeded";
    for (const sessionKey of [swept, seeded]) {
      await track(sessionKey, 0, 1_000);
      for (let index = 1; index < 10; index += 1) {
        await track(sessionKey, index, 5_000 + index);
      }
    }
    const carriedState = startCapCarriedSessions(5_000);
    const carried = carriedState.sessions;
    await registry.untrackSessionBrowserTab(identity(`${seeded}-0`, seeded));
    const sweep = (now: number) =>
      registry.sweepTrackedBrowserTabs({
        now,
        maxTabsPerSession: 8,
        sessionFilter: (key) => !key.includes(":subagent:"),
        capSessionFilter: () => true,
        capTrackedSince: 5_000,
        capCarriedSessions: carried,
        onWarn: () => {},
      });
    await expect(sweep(6_000)).resolves.toBe(0);
    await registry.untrackSessionBrowserTab(identity(`${swept}-0`, swept));
    await expect(sweep(7_000)).resolves.toBe(0);
    const count = (sessionKey: string) =>
      (rows() as DurableRecord[]).filter((row) => row.sessionKey === sessionKey).length;
    expect([count(swept), count(seeded)]).toEqual([9, 9]);
    await expect(close(registry, {}, [swept, seeded])).resolves.toBe(18);
    stopCapCarriedSessions(carriedState);
  });

  it("retires an untouched subagent cap row when its unclaimed close is unreachable", async () => {
    const registry = await freshRegistry("subagent-cap-unreachable-retire");
    const subagent = "agent:main:subagent:child";
    const sweepNow = 1_000 + BROWSER_TAB_UNREACHABLE_RETIRE_MS;
    for (let index = 0; index < 9; index += 1) {
      await registry.trackSessionBrowserTab(
        owned(`s-${index}`, `NATIVE-s-${index}`, {
          sessionKey: subagent,
          now: index === 0 ? 1_000 : sweepNow - 10 + index,
        }),
      );
    }
    cdpMocks.closeTrackedCdpTarget.mockResolvedValueOnce({
      status: "unavailable",
      reason: "browser-identity-lookup-failed",
    });
    const warnings: string[] = [];
    await expect(
      registry.sweepTrackedBrowserTabs({
        now: sweepNow,
        maxTabsPerSession: 8,
        sessionFilter: (key) => !key.includes(":subagent:"),
        capSessionFilter: () => true,
        onWarn: (message) => warnings.push(message),
      }),
    ).resolves.toBe(0);
    expect(rows()).toHaveLength(8);
    expect(rows()).not.toContainEqual(expect.objectContaining({ nativeTargetId: "NATIVE-s-0" }));
    expect(warnings).toEqual([
      "retired unreachable tracked browser tab NATIVE-s-0: browser-identity-lookup-failed",
    ]);
  });

  it("keeps a touched subagent cap row when its unclaimed close is unreachable", async () => {
    const registry = await freshRegistry("subagent-cap-unreachable-touch");
    const subagent = "agent:main:subagent:child";
    const sweepNow = 1_000 + BROWSER_TAB_UNREACHABLE_RETIRE_MS;
    for (let index = 0; index < 9; index += 1) {
      await registry.trackSessionBrowserTab(
        owned(`s-${index}`, `NATIVE-s-${index}`, {
          sessionKey: subagent,
          now: index === 0 ? 1_000 : sweepNow - 10 + index,
        }),
      );
    }
    cdpMocks.closeTrackedCdpTarget.mockImplementationOnce(async () => {
      await registry.touchSessionBrowserTab({ ...identity("s-0", subagent), now: sweepNow });
      return { status: "unavailable", reason: "browser-identity-lookup-failed" };
    });
    await expect(
      registry.sweepTrackedBrowserTabs({
        now: sweepNow,
        maxTabsPerSession: 8,
        sessionFilter: (key) => !key.includes(":subagent:"),
        capSessionFilter: () => true,
        onWarn: () => {},
      }),
    ).resolves.toBe(0);
    expect(rows()).toHaveLength(9);
    expect(rows()).toContainEqual(
      expect.objectContaining({ nativeTargetId: "NATIVE-s-0", lastUsedAt: sweepNow }),
    );
  });

  it("keeps an old unreachable row when activity revokes its retirement claim", async () => {
    const registry = await freshRegistry("unreachable-touch-race");
    const tracked = 1_000;
    const sweepNow = tracked + BROWSER_TAB_UNREACHABLE_RETIRE_MS;
    await registry.trackSessionBrowserTab(owned("gone", "NATIVE-gone", { now: tracked }));

    cdpMocks.closeTrackedCdpTarget.mockImplementation(async ({ closeIfCurrent }) => {
      await registry.touchSessionBrowserTab({ ...identity("gone"), now: sweepNow });
      const dispatch = vi.fn(async () => ({ status: "closed" as const }));
      await expect(closeIfCurrent?.(dispatch)).resolves.toEqual({ status: "cancelled" });
      expect(dispatch).not.toHaveBeenCalled();
      return { status: "unavailable", reason: "browser-identity-lookup-failed" };
    });
    await registry.sweepTrackedBrowserTabs({ now: sweepNow, idleMs: 1 });

    expectUnclaimedRow({ lastUsedAt: sweepNow });
  });

  it("cancels an in-flight sweep when the tab becomes active before close", async () => {
    const registry = await freshRegistry("sweep-touch-race");
    await registry.trackSessionBrowserTab(
      owned("opaque", "NATIVE-RACE", {
        aliases: ["opaque", "docs"],
        now: 1_000,
      }),
    );
    const started = createDeferred<void>();
    const closeGate = createDeferred<void>();
    cdpMocks.closeTrackedCdpTarget.mockImplementation(async ({ closeIfCurrent }) => {
      started.resolve();
      await closeGate.promise;
      if (!closeIfCurrent) {
        throw new Error("Expected current cleanup dispatch");
      }
      return await closeIfCurrent(async () => ({ status: "closed" }));
    });

    const sweep = registry.sweepTrackedBrowserTabs({ now: 10_000, idleMs: 1 });
    await started.promise;
    await registry.touchSessionBrowserTab({ ...identity("docs"), now: 11_000 });
    closeGate.resolve();

    await expect(sweep).resolves.toBe(0);
    expectUnclaimedRow({ nativeTargetId: "NATIVE-RACE", lastUsedAt: 11_000 });
  });

  it("holds only the selected tab through fresh cleanup read and close dispatch", async () => {
    const registry = await freshRegistry("guarded-close-admission");
    const selected = identity("selected");
    const other = { ...selected, targetId: "other" };
    for (const tab of [selected, other]) {
      await registry.trackSessionBrowserTab({
        ...tab,
        ownership: ownership(tab.targetId),
        now: 1_000,
      });
    }
    const key = browserSessionTabStorageKey({
      ...ownership("selected"),
      sessionKey: selected.sessionKey,
    });
    const readCompleted = createDeferred<void>();
    const releaseRead = createDeferred<void>();
    const dispatched = createDeferred<void>();
    const finishClose = createDeferred<void>();
    const runtime = getBrowserStateRuntime();
    const bind = runtime.sessionTabs.withCurrent;
    if (!bind) {
      throw new Error("Expected the real worker comparison store");
    }
    let holdRead = false;
    const observer = vi
      .spyOn(runtime.sessionTabs, "withCurrent")
      .mockImplementation((authority) => {
        const store = bind(authority);
        return {
          ...store,
          lookup: async (requestedKey) => {
            const value = await store.lookup(requestedKey);
            if (holdRead && requestedKey === key) {
              holdRead = false;
              readCompleted.resolve();
              await releaseRead.promise;
            }
            return value;
          },
        };
      });
    cdpMocks.closeTrackedCdpTarget.mockImplementation(
      async ({ nativeTargetId, closeIfCurrent }) => {
        if (nativeTargetId !== "selected") {
          return { status: "unavailable", reason: "target-lookup-failed" };
        }
        holdRead = true;
        if (!closeIfCurrent) {
          throw new Error("Expected current cleanup dispatch");
        }
        return await closeIfCurrent(async () => {
          dispatched.resolve();
          await finishClose.promise;
          return { status: "closed" };
        });
      },
    );
    const cleanup = registry.closeTrackedBrowserTabsForSessions({
      sessionKeys: [selected.sessionKey],
    });
    let touched = false;
    let touch: Promise<void> | undefined;
    try {
      await readCompleted.promise;
      touch = registry.touchSessionBrowserTab({ ...selected, now: 2_000 }).then(() => {
        touched = true;
      });
      await registry.touchSessionBrowserTab({ ...other, now: 3_000 });
      expect(touched).toBe(false);
      releaseRead.resolve();
      await dispatched.promise;
      await touch;
      expect(touched).toBe(true);
      finishClose.resolve();
      await expect(cleanup).resolves.toBe(1);
    } finally {
      releaseRead.resolve();
      finishClose.resolve();
      await Promise.allSettled([cleanup, ...(touch ? [touch] : [])]);
      observer.mockRestore();
    }
  });

  it("does not delete a replacement row after an obsolete close completes", async () => {
    const registry = await freshRegistry("replacement-race");
    await registry.trackSessionBrowserTab(owned("opaque", "NATIVE-REPLACED", { now: 1_000 }));
    cdpMocks.closeTrackedCdpTarget.mockImplementation(async ({ closeIfCurrent }) => {
      if (!closeIfCurrent) {
        throw new Error("Expected current cleanup dispatch");
      }
      return await closeIfCurrent(async () => {
        await registry.trackSessionBrowserTab(owned("opaque", "NATIVE-REPLACED", { now: 2_000 }));
        return { status: "closed" };
      });
    });

    await expect(close(registry, {})).resolves.toBe(1);
    expectUnclaimedRow({ nativeTargetId: "NATIVE-REPLACED", lastUsedAt: 2_000 });
  });

  it("deletes invalid or wrongly keyed rows without closing a target", async () => {
    const validRecord = record("NATIVE-WRONG-KEY");
    openStore().register("wrong-storage-key", validRecord);
    openStore().register("invalid-record", { version: 999, sessionKey: "agent:main:main" });
    openStore().register("partial-cleanup", {
      ...validRecord,
      nativeTargetId: "NATIVE-PARTIAL",
      cleanupRequestedAt: 2_000,
    });
    openStore().register("noncanonical-aliases", {
      ...validRecord,
      nativeTargetId: "NATIVE-ALIASES",
      profileAliases: ["zeta", "alpha"],
    });
    const warnings: string[] = [];
    const registry = await freshRegistry("invalid");
    const closeTab = vi.fn<CloseTab>(async () => {});

    await close(registry, { closeTab, onWarn: (message) => warnings.push(message) }, [
      "agent:main:other",
    ]);
    expect(openStore().entries()).toEqual([]);
    expect(closeTab).not.toHaveBeenCalled();
    expect(warnings).toHaveLength(4);
  });

  it("defers a cold native sweep after observed activity without adopting the row", async () => {
    const coldRecord = record("NATIVE-COLD", { sessionKey: "agent:main:cold" });
    openStore().register(browserSessionTabStorageKey(coldRecord), coldRecord);
    clearProcessLocalTabState();
    const restarted = await freshRegistry("cold-alias");

    const cold = identity("docs-cold", coldRecord.sessionKey, coldRecord.profile);
    const storedCold = () => openStore().lookup(browserSessionTabStorageKey(coldRecord));
    await restarted.touchSessionBrowserTab({ ...cold, now: 9_000 });
    await restarted.untrackSessionBrowserTab(cold);
    expect(storedCold()).toMatchObject({ lastUsedAt: 1_000 });
    await restarted.touchSessionBrowserTab({
      ...cold,
      targetId: coldRecord.nativeTargetId,
      now: 10_000,
    });
    expect(storedCold()).toMatchObject({ lastUsedAt: 1_000 });
    const closeTab = vi.fn<CloseTab>(async () => {});
    await expect(
      restarted.sweepTrackedBrowserTabs({ now: 12_000, idleMs: 5_000, closeTab }),
    ).resolves.toBe(0);
    expect(closeTab).not.toHaveBeenCalled();

    await expect(
      restarted.sweepTrackedBrowserTabs({ now: 20_000, idleMs: 5_000, closeTab }),
    ).resolves.toBe(1);
    expect(storedCold()).toBeUndefined();
  });

  it("defers a pending cold sweep when activity shares its timestamp", async () => {
    const first = await freshRegistry("cold-pending-first");
    const cold = identity("NATIVE-COLD-PENDING", "agent:main:cold-pending");
    await first.trackSessionBrowserTab({
      ...cold,
      ownership: ownership(cold.targetId),
      now: 1_000,
    });
    clearProcessLocalTabState();
    const restarted = await freshRegistry("cold-pending-restarted");
    cdpMocks.closeTrackedCdpTarget.mockResolvedValue({
      status: "unavailable",
      reason: "target-lookup-failed",
    });
    await expect(
      restarted.sweepTrackedBrowserTabs({
        now: 10_000,
        idleMs: 1,
      }),
    ).resolves.toBe(0);

    await restarted.touchSessionBrowserTab({ ...cold, now: 10_000 });
    const closeTab = vi.fn<CloseTab>(async () => {});
    await expect(
      restarted.sweepTrackedBrowserTabs({ now: 10_000, idleMs: 1, closeTab }),
    ).resolves.toBe(0);
    expect(closeTab).not.toHaveBeenCalled();
  });

  it("defers cold opaque handles from sweeps but still performs lifecycle cleanup", async () => {
    const first = await freshRegistry("opaque-first");
    await first.trackSessionBrowserTab(
      owned("mcp-session-handle", "NATIVE-OPAQUE", { sessionKey: "agent:main:opaque", now: 1_000 }),
    );
    clearProcessLocalTabState();
    const restarted = await freshRegistry("opaque-restarted");
    const closeTab = vi.fn<CloseTab>(async () => {});

    await expect(
      restarted.sweepTrackedBrowserTabs({ now: 10_000, idleMs: 1, closeTab }),
    ).resolves.toBe(0);
    expect(closeTab).not.toHaveBeenCalled();

    await expect(close(restarted, { closeTab }, ["agent:main:opaque"])).resolves.toBe(1);
    expect(closeTab).toHaveBeenCalledOnce();
  });
});
