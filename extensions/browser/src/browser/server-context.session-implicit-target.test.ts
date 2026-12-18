import type { OpenKeyedStoreOptions } from "openclaw/plugin-sdk/plugin-state-runtime";
import {
  createPluginStateKeyedStoreForTests,
  resetPluginStateStoreForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerBrowserPlugin } from "../../plugin-registration.js";
import type { OpenClawPluginApi } from "../../runtime-api.js";
import { createTempHomeEnv } from "../../test-support.js";
import {
  ensureBrowserControlRuntime,
  stopBrowserControlRuntime,
  withBrowserControlStart,
} from "../browser-control-state.js";
import * as cdpModule from "./cdp.js";
import { resolveBrowserConfig } from "./config.js";
import * as pwAiModule from "./pw-ai-module.js";
import { withBrowserRequestScope } from "./request-scope.js";
import { createProfileSelectionOps } from "./server-context.selection.js";
import {
  beginInFlightTargetOpen,
  claimInFlightTargetId,
  releaseInFlightTargetId,
  resolveSelectionSessionKey,
} from "./server-context.sticky.js";
import { createProfileTabOps } from "./server-context.tab-ops.js";
import type {
  BrowserOperationOptions,
  BrowserTab,
  ProfileRuntimeState,
} from "./server-context.types.js";
import {
  closeTrackedBrowserTabsForSessions,
  trackSessionBrowserTab,
} from "./session-tab-registry.js";
import { ensureBrowserSessionTabStoreReady } from "./session-tab-store.js";
import { assignTabAliases } from "./target-id.js";

const SESSION_A = "agent:enzo:subagent:session-a";
const SESSION_B = "agent:enzo:subagent:session-b";
const SESSION_C = "agent:enzo:subagent:session-c";

let restoreHome: (() => Promise<void>) | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  await stopBrowserControlRuntime({ requestedBy: "server", onWarn: () => {} });
  resetPluginStateStoreForTests();
  clearRuntimeConfigSnapshot();
  await restoreHome?.();
  restoreHome = undefined;
});

function createSelectionHarness(
  initialTabs: BrowserTab[],
  opts?: {
    profile?: Partial<ProfileRuntimeState["profile"]>;
    listTabs?: (runtime: ProfileRuntimeState, tabs: BrowserTab[]) => Promise<BrowserTab[]>;
    openTab?: (
      url: string,
      options: BrowserOperationOptions | undefined,
      helpers: {
        runtime: ProfileRuntimeState;
        tabs: BrowserTab[];
        allocateTab: (url: string) => BrowserTab;
      },
    ) => Promise<BrowserTab>;
  },
) {
  const tabs = initialTabs.map((tab) => ({ ...tab }));
  let nextOpened = 1;
  const profile = {
    name: "dark-templar",
    cdpUrl: "http://127.0.0.1:18800",
    cdpHost: "127.0.0.1",
    cdpIsLoopback: true,
    cdpPort: 18800,
    color: "#123456",
    driver: "openclaw" as const,
    attachOnly: true,
    headless: true,
    ...opts?.profile,
  };
  const runtime: ProfileRuntimeState = {
    profile,
    running: null,
    lastTargetId: null,
  };
  const allocateTab = (url: string): BrowserTab => {
    const id = `OPENED_${nextOpened++}`;
    const opened: BrowserTab = {
      targetId: id,
      title: "New Tab",
      url,
      type: "page",
      wsUrl: `ws://127.0.0.1:18800/devtools/page/${id}`,
    };
    tabs.push(opened);
    return opened;
  };
  const openTab = vi.fn(
    async (url: string, options?: BrowserOperationOptions): Promise<BrowserTab> => {
      if (opts?.openTab) {
        return await opts.openTab(url, options, { runtime, tabs, allocateTab });
      }
      return allocateTab(url);
    },
  );
  const ops = createProfileSelectionOps({
    profile,
    runtime,
    getCdpControlPolicy: () => ({ dangerouslyAllowPrivateNetwork: true }),
    listTabs: async () =>
      opts?.listTabs ? opts.listTabs(runtime, tabs) : tabs.map((tab) => ({ ...tab })),
    openTab,
  });
  return { tabs, runtime, openTab, ops };
}

describe("session-scoped implicit browser target selection (#206535)", () => {
  it("prevents session B from hijacking session A's live tab when omitting targetId", async () => {
    const tabA: BrowserTab = {
      targetId: "TAB_A",
      title: "Session A Page",
      url: "https://a.example/",
      type: "page",
      wsUrl: "ws://127.0.0.1:18800/devtools/page/TAB_A",
    };
    const harness = createSelectionHarness([tabA]);

    const chosenA = await withBrowserRequestScope({ sessionKey: SESSION_A }, () =>
      harness.ops.ensureTabAvailable("TAB_A"),
    );
    expect(chosenA.targetId).toBe("TAB_A");

    const trackedImplicitTabs: Record<string, unknown>[] = [];
    const chosenB = await withBrowserRequestScope(
      {
        sessionKey: SESSION_B,
        trackImplicitOpenedTab: async (tab) => {
          trackedImplicitTabs.push(tab);
        },
      },
      () => harness.ops.ensureTabAvailable(undefined),
    );
    expect(chosenB.targetId).not.toBe("TAB_A");
    expect(trackedImplicitTabs).toEqual([
      expect.objectContaining({ targetId: chosenB.targetId, resolvedProfile: "dark-templar" }),
    ]);
    expect(harness.openTab).toHaveBeenCalledTimes(1);

    const againA = await withBrowserRequestScope({ sessionKey: SESSION_A }, () =>
      harness.ops.ensureTabAvailable(undefined),
    );
    const againB = await withBrowserRequestScope({ sessionKey: SESSION_B }, () =>
      harness.ops.ensureTabAvailable(undefined),
    );
    expect(againA.targetId).toBe("TAB_A");
    expect(againB.targetId).toBe(chosenB.targetId);
  });

  it("does not throw phantom tab not found for session B after session A's tab is closed", async () => {
    const tabA: BrowserTab = {
      targetId: "TAB_A",
      title: "Session A Page",
      url: "https://a.example/",
      type: "page",
      wsUrl: "ws://127.0.0.1:18800/devtools/page/TAB_A",
    };
    const harness = createSelectionHarness([tabA]);

    await withBrowserRequestScope({ sessionKey: SESSION_A }, () =>
      harness.ops.ensureTabAvailable("TAB_A"),
    );

    harness.tabs.splice(0);

    await expect(
      withBrowserRequestScope({ sessionKey: SESSION_A }, () =>
        harness.ops.ensureTabAvailable(undefined),
      ),
    ).rejects.toThrow(/TAB_A/);
    expect(harness.tabs).toHaveLength(0);
    expect(harness.runtime.lastTargetIdBySession?.get(SESSION_A)).toBe("TAB_A");

    const chosenB = await withBrowserRequestScope({ sessionKey: SESSION_B }, () =>
      harness.ops.ensureTabAvailable(undefined),
    );
    expect(chosenB.targetId).toBe("OPENED_1");
  });

  it("picks an unowned tab for session B without touching session A's tab, and preserves explicit targetId", async () => {
    const tabA: BrowserTab = {
      targetId: "TAB_A",
      title: "Session A Page",
      url: "https://a.example/",
      type: "page",
      wsUrl: "ws://127.0.0.1:18800/devtools/page/TAB_A",
    };
    const unownedTab: BrowserTab = {
      targetId: "TAB_UNOWNED",
      title: "Blank",
      url: "about:blank",
      type: "page",
      wsUrl: "ws://127.0.0.1:18800/devtools/page/TAB_UNOWNED",
    };
    const harness = createSelectionHarness([tabA, unownedTab]);

    await withBrowserRequestScope({ sessionKey: SESSION_A }, () =>
      harness.ops.ensureTabAvailable("TAB_A"),
    );

    const trackImplicitOpenedTab = vi.fn(async () => {});
    const chosenB = await withBrowserRequestScope(
      { sessionKey: SESSION_B, trackImplicitOpenedTab },
      () => harness.ops.ensureTabAvailable(undefined),
    );
    expect(chosenB.targetId).toBe("TAB_UNOWNED");
    expect(trackImplicitOpenedTab).not.toHaveBeenCalled();
    expect(harness.openTab).not.toHaveBeenCalled();

    const explicitB = await withBrowserRequestScope({ sessionKey: SESSION_B }, () =>
      harness.ops.ensureTabAvailable("TAB_A"),
    );
    expect(explicitB.targetId).toBe("TAB_A");
  });

  it("preserves profile-level lastTargetId for non-session callers and migrates session sticky ids", async () => {
    const tab1: BrowserTab = {
      targetId: "TAB_1",
      title: "One",
      url: "https://one.example/",
      type: "page",
      wsUrl: "ws://127.0.0.1:18800/devtools/page/TAB_1",
    };
    const harness = createSelectionHarness([tab1]);

    const nonSession = await harness.ops.ensureTabAvailable(undefined);
    expect(nonSession.targetId).toBe("TAB_1");
    expect(harness.runtime.lastTargetId).toBe("TAB_1");

    await withBrowserRequestScope({ sessionKey: SESSION_A }, () =>
      harness.ops.ensureTabAvailable("TAB_1"),
    );
    assignTabAliases(harness.runtime, [tab1], false);
    const replacement: BrowserTab = {
      targetId: "TAB_1_REPLACED",
      title: "One",
      url: "https://one.example/",
      type: "page",
      wsUrl: "ws://127.0.0.1:18800/devtools/page/TAB_1_REPLACED",
    };
    assignTabAliases(harness.runtime, [replacement], true);
    expect(harness.runtime.lastTargetId).toBe("TAB_1_REPLACED");
    expect(harness.runtime.lastTargetIdBySession?.get(SESSION_A)).toBe("TAB_1_REPLACED");
  });

  it("honors durable SQLite tab ownership on cold in-memory state and retires sticky targets on durable cleanup", async () => {
    const tempHome = await createTempHomeEnv("openclaw-browser-206535-sqlite-");
    restoreHome = tempHome.restore;
    resetPluginStateStoreForTests();
    registerBrowserPlugin(
      createTestPluginApi({
        id: "browser",
        name: "Browser",
        source: "test",
        rootDir: "/plugins/browser",
        config: {},
        runtime: {
          state: {
            openKeyedStore: (options: OpenKeyedStoreOptions) =>
              createPluginStateKeyedStoreForTests("browser", options),
          },
        } as unknown as OpenClawPluginApi["runtime"],
      }),
    );
    await ensureBrowserSessionTabStoreReady();

    const tabA: BrowserTab = {
      targetId: "DURABLE_TAB_A",
      title: "Durable A",
      url: "https://a.example/",
      type: "page",
      wsUrl: "ws://127.0.0.1:18800/devtools/page/DURABLE_TAB_A",
    };
    const harness = createSelectionHarness([tabA]);

    setRuntimeConfigSnapshot({
      browser: {
        enabled: true,
        defaultProfile: "dark-templar",
        profiles: {
          "dark-templar": { cdpUrl: "http://127.0.0.1:18800", color: "#123456", attachOnly: true },
        },
      },
    });
    const serverState = await withBrowserControlStart(() =>
      ensureBrowserControlRuntime({
        port: 0,
        resolved: resolveBrowserConfig({
          defaultProfile: "dark-templar",
          profiles: {
            "dark-templar": {
              cdpUrl: "http://127.0.0.1:18800",
              color: "#123456",
              attachOnly: true,
            },
          },
        }),
      }),
    );
    serverState.profiles.set("dark-templar", harness.runtime);

    await trackSessionBrowserTab({
      sessionKey: SESSION_A,
      targetId: "DURABLE_TAB_A",
      profile: "dark-templar",
      route: { kind: "browser-control" },
      ownership: {
        status: "durable",
        nativeTargetId: "DURABLE_TAB_A",
        profileFingerprint: "fp-profile",
        browserInstanceFingerprint: "fp-browser",
      },
    });

    const chosenB = await withBrowserRequestScope({ sessionKey: SESSION_B }, () =>
      harness.ops.ensureTabAvailable(undefined),
    );
    expect(chosenB.targetId).toBe("OPENED_1");

    const chosenA = await withBrowserRequestScope({ sessionKey: SESSION_A }, () =>
      harness.ops.ensureTabAvailable(undefined),
    );
    expect(chosenA.targetId).toBe("DURABLE_TAB_A");
    expect(harness.runtime.lastTargetIdBySession?.get(SESSION_A)).toBe("DURABLE_TAB_A");

    const closed = await closeTrackedBrowserTabsForSessions({
      sessionKeys: [SESSION_A],
      closeTab: async () => {
        const idx = harness.tabs.findIndex((t) => t.targetId === "DURABLE_TAB_A");
        if (idx >= 0) {
          harness.tabs.splice(idx, 1);
        }
      },
    });
    expect(closed).toBe(1);
    expect(harness.runtime.lastTargetIdBySession?.has(SESSION_A)).toBe(false);
  });

  it("follows confident alias migration through ensureTabAvailable for session and non-session callers, while rejecting unmigrated targets", async () => {
    const initialTabs: BrowserTab[] = [
      {
        targetId: "OLD_SESSION",
        title: "Session A",
        url: "https://session-a.example/",
        type: "page",
        wsUrl: "ws://127.0.0.1:18800/devtools/page/OLD_SESSION",
      },
      {
        targetId: "OLD_CLI",
        title: "CLI",
        url: "https://cli.example/",
        type: "page",
        wsUrl: "ws://127.0.0.1:18800/devtools/page/OLD_CLI",
      },
    ];
    const harness = createSelectionHarness(initialTabs, {
      listTabs: async (runtime, tabs) =>
        assignTabAliases(
          runtime,
          tabs.map((tab) => ({ ...tab })),
          true,
        ),
    });

    const initialA = await withBrowserRequestScope({ sessionKey: SESSION_A }, () =>
      harness.ops.ensureTabAvailable("OLD_SESSION"),
    );
    expect(initialA.targetId).toBe("OLD_SESSION");
    const initialCli = await harness.ops.ensureTabAvailable("OLD_CLI");
    expect(initialCli.targetId).toBe("OLD_CLI");

    harness.tabs.splice(
      0,
      harness.tabs.length,
      {
        targetId: "NEW_SESSION",
        title: "Session A Reloaded",
        url: "https://session-a.example/",
        type: "page",
        wsUrl: "ws://127.0.0.1:18800/devtools/page/NEW_SESSION",
      },
      {
        targetId: "NEW_CLI",
        title: "CLI Reloaded",
        url: "https://cli.example/",
        type: "page",
        wsUrl: "ws://127.0.0.1:18800/devtools/page/NEW_CLI",
      },
    );

    const migratedA = await withBrowserRequestScope({ sessionKey: SESSION_A }, () =>
      harness.ops.ensureTabAvailable(undefined),
    );
    expect(migratedA.targetId).toBe("NEW_SESSION");
    expect(harness.runtime.lastTargetIdBySession?.get(SESSION_A)).toBe("NEW_SESSION");

    const migratedCli = await harness.ops.ensureTabAvailable(undefined);
    expect(migratedCli.targetId).toBe("NEW_CLI");
    expect(harness.runtime.lastTargetId).toBe("NEW_CLI");

    harness.tabs.splice(
      0,
      harness.tabs.length,
      {
        targetId: "DUP_1",
        title: "Dup 1",
        url: "https://session-a.example/",
        type: "page",
        wsUrl: "ws://127.0.0.1:18800/devtools/page/DUP_1",
      },
      {
        targetId: "DUP_2",
        title: "Dup 2",
        url: "https://session-a.example/",
        type: "page",
        wsUrl: "ws://127.0.0.1:18800/devtools/page/DUP_2",
      },
    );
    await expect(
      withBrowserRequestScope({ sessionKey: SESSION_A }, () =>
        harness.ops.ensureTabAvailable(undefined),
      ),
    ).rejects.toThrow(/NEW_SESSION/);
  });

  it("prevents simultaneous first-use sessions from claiming the same unowned tab", async () => {
    const unownedTab: BrowserTab = {
      targetId: "TAB_UNOWNED",
      title: "Initial Blank",
      url: "about:blank",
      type: "page",
      wsUrl: "ws://127.0.0.1:18800/devtools/page/TAB_UNOWNED",
    };

    let listCallCount = 0;
    let releaseFirstCall!: () => void;
    let releaseSecondCall!: () => void;
    const gateFirst = new Promise<void>((resolve) => {
      releaseFirstCall = resolve;
    });
    const gateSecond = new Promise<void>((resolve) => {
      releaseSecondCall = resolve;
    });
    let bothEnteredDiscovery!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      bothEnteredDiscovery = resolve;
    });

    const harness = createSelectionHarness([unownedTab], {
      listTabs: async (_runtime, tabs) => {
        listCallCount += 1;
        if (listCallCount === 1) {
          await gateFirst;
        } else if (listCallCount === 2) {
          bothEnteredDiscovery();
          await gateSecond;
        }
        return tabs.map((tab) => ({ ...tab }));
      },
    });

    const trackA = vi.fn(async () => {});
    const trackB = vi.fn(async () => {});
    const promiseA = withBrowserRequestScope(
      { sessionKey: SESSION_A, trackImplicitOpenedTab: trackA },
      () => harness.ops.ensureTabAvailable(undefined),
    );
    const promiseB = withBrowserRequestScope(
      { sessionKey: SESSION_B, trackImplicitOpenedTab: trackB },
      () => harness.ops.ensureTabAvailable(undefined),
    );

    await enteredPromise;
    releaseFirstCall();
    const chosenA = await promiseA;
    releaseSecondCall();
    const chosenB = await promiseB;

    expect(chosenA.targetId).toBe("TAB_UNOWNED");
    expect(chosenB.targetId).toBe("OPENED_1");
    expect(trackA).not.toHaveBeenCalled();
    expect(trackB).toHaveBeenCalledTimes(1);
    expect(trackB).toHaveBeenCalledWith(
      expect.objectContaining({ targetId: "OPENED_1", resolvedProfile: "dark-templar" }),
      expect.any(Function),
    );
    expect(chosenB.targetId).not.toBe(chosenA.targetId);
    expect(harness.runtime.lastTargetIdBySession?.get(SESSION_A)).toBe("TAB_UNOWNED");
    expect(harness.runtime.lastTargetIdBySession?.get(SESSION_B)).toBe("OPENED_1");

    const followUpA = await withBrowserRequestScope({ sessionKey: SESSION_A }, () =>
      harness.ops.ensureTabAvailable(undefined),
    );
    const followUpB = await withBrowserRequestScope({ sessionKey: SESSION_B }, () =>
      harness.ops.ensureTabAvailable(undefined),
    );
    expect(followUpA.targetId).toBe("TAB_UNOWNED");
    expect(followUpB.targetId).toBe("OPENED_1");
  });

  it("waits for a sibling creation that starts during the final tab list", async () => {
    const tab = { targetId: "NEW", url: "about:blank", title: "", wsUrl: "ws://localhost/NEW" };
    let lists = 0;
    const harness = createSelectionHarness([], {
      listTabs: async (runtime) => {
        if (++lists === 1) {
          return [{ ...tab, targetId: "OLD" }];
        }
        const finish = beginInFlightTargetOpen(runtime, SESSION_A);
        setImmediate(() => {
          claimInFlightTargetId(runtime, Symbol("sibling"), tab.targetId, SESSION_A);
          finish();
        });
        return [tab];
      },
    });
    const chosen = await harness.ops.ensureTabAvailable(undefined, { sessionKey: SESSION_B });
    expect(chosen.targetId).toBe("OPENED_1");
  });

  it("keeps concurrent first-use selection off a sibling page published to CDP while openTab awaits ownership", async () => {
    let releaseFirstOwnershipProbe!: () => void;
    const firstOwnershipGate = new Promise<void>((resolve) => {
      releaseFirstOwnershipProbe = resolve;
    });
    let firstTargetPublishedToCdp!: () => void;
    const publishedPromise = new Promise<void>((resolve) => {
      firstTargetPublishedToCdp = resolve;
    });

    let openCalls = 0;
    const harness = createSelectionHarness([], {
      openTab: async (url, options, { runtime, allocateTab }) => {
        openCalls += 1;
        const callIndex = openCalls;
        const selectionSessionKey = resolveSelectionSessionKey(options?.sessionKey);
        const externalToken = options?.inFlightSelectionToken;
        const token = externalToken ?? Symbol("openTabTest");
        const finishCreate = beginInFlightTargetOpen(runtime, selectionSessionKey);
        let opened: BrowserTab;
        try {
          opened = allocateTab(url);
          claimInFlightTargetId(runtime, token, opened.targetId, selectionSessionKey);
        } finally {
          finishCreate();
        }
        try {
          if (callIndex === 1) {
            firstTargetPublishedToCdp();
            await firstOwnershipGate;
          }
          return opened;
        } finally {
          if (!externalToken) {
            releaseInFlightTargetId(runtime, token);
          }
        }
      },
    });

    const trackA = vi.fn(async () => {});
    const trackB = vi.fn(async () => {});
    const promiseA = withBrowserRequestScope(
      { sessionKey: SESSION_A, trackImplicitOpenedTab: trackA },
      () => harness.ops.ensureTabAvailable(undefined),
    );
    await publishedPromise;
    expect(harness.tabs.map((tab) => tab.targetId)).toEqual(["OPENED_1"]);
    expect(harness.runtime.lastTargetIdBySession?.get(SESSION_A)).toBeUndefined();
    expect(trackA).not.toHaveBeenCalled();

    const promiseB = withBrowserRequestScope(
      { sessionKey: SESSION_B, trackImplicitOpenedTab: trackB },
      () => harness.ops.ensureTabAvailable(undefined),
    );
    const chosenB = await promiseB;
    releaseFirstOwnershipProbe();
    const chosenA = await promiseA;

    expect(chosenA.targetId).toBe("OPENED_1");
    expect(chosenB.targetId).toBe("OPENED_2");
    expect(harness.runtime.lastTargetIdBySession?.get(SESSION_A)).toBe("OPENED_1");
    expect(harness.runtime.lastTargetIdBySession?.get(SESSION_B)).toBe("OPENED_2");
    expect(harness.runtime.inFlightTargetsByToken?.size ?? 0).toBe(0);
  });

  it("releases a finished session's sticky binding on an unowned pre-existing tab without closing that tab", async () => {
    const preExistingTab: BrowserTab = {
      targetId: "TAB_PREEXISTING",
      title: "Shared Landing",
      url: "https://landing.example/",
      type: "page",
      wsUrl: "ws://127.0.0.1:18800/devtools/page/TAB_PREEXISTING",
    };
    const harness = createSelectionHarness([preExistingTab]);
    const trackA = vi.fn(async () => {});

    const chosenA = await withBrowserRequestScope(
      { sessionKey: SESSION_A, trackImplicitOpenedTab: trackA },
      () => harness.ops.ensureTabAvailable(undefined),
    );
    expect(chosenA.targetId).toBe("TAB_PREEXISTING");
    expect(trackA).not.toHaveBeenCalled();
    expect(harness.runtime.lastTargetIdBySession?.get(SESSION_A)).toBe("TAB_PREEXISTING");

    const closed = await closeTrackedBrowserTabsForSessions({
      sessionKeys: [SESSION_A],
    });
    expect(closed).toBe(0);
    expect(harness.tabs.map((tab) => tab.targetId)).toEqual(["TAB_PREEXISTING"]);
    expect(harness.runtime.lastTargetIdBySession?.has(SESSION_A)).toBe(false);

    const trackC = vi.fn(async () => {});
    const chosenC = await withBrowserRequestScope(
      { sessionKey: SESSION_C, trackImplicitOpenedTab: trackC },
      () => harness.ops.ensureTabAvailable(undefined),
    );
    expect(chosenC.targetId).toBe("TAB_PREEXISTING");
    expect(trackC).not.toHaveBeenCalled();
    expect(harness.openTab).not.toHaveBeenCalled();
  });

  it("refuses to adopt an existing page when the durable SQLite ownership read rejects after restart", async () => {
    const tempHome = await createTempHomeEnv("openclaw-browser-206535-read-fail-");
    restoreHome = tempHome.restore;
    resetPluginStateStoreForTests();
    let failEntriesRead = false;
    registerBrowserPlugin(
      createTestPluginApi({
        id: "browser",
        name: "Browser",
        source: "test",
        rootDir: "/plugins/browser",
        config: {},
        runtime: {
          state: {
            openKeyedStore: (options: OpenKeyedStoreOptions) => {
              const store = createPluginStateKeyedStoreForTests("browser", options);
              const origEntries = store.entries.bind(store);
              store.entries = async () => {
                if (failEntriesRead) {
                  throw new Error("simulated SQLite store.entries() I/O failure");
                }
                return await origEntries();
              };
              const { withCurrent } = store;
              store.withCurrent = (authority) => {
                const current = withCurrent(authority);
                const origCurrentEntries = current.entries.bind(current);
                current.entries = async () => {
                  if (failEntriesRead) {
                    throw new Error("simulated SQLite store.entries() I/O failure");
                  }
                  return await origCurrentEntries();
                };
                return current;
              };
              return store;
            },
          },
        } as unknown as OpenClawPluginApi["runtime"],
      }),
    );
    await ensureBrowserSessionTabStoreReady();

    const tabA: BrowserTab = {
      targetId: "DURABLE_TAB_A",
      title: "Durable A",
      url: "https://a.example/",
      type: "page",
      wsUrl: "ws://127.0.0.1:18800/devtools/page/DURABLE_TAB_A",
    };
    const harness = createSelectionHarness([tabA]);

    await trackSessionBrowserTab({
      sessionKey: SESSION_A,
      targetId: "DURABLE_TAB_A",
      profile: "dark-templar",
      route: { kind: "browser-control" },
      ownership: {
        status: "durable",
        nativeTargetId: "DURABLE_TAB_A",
        profileFingerprint: "fp-profile",
        browserInstanceFingerprint: "fp-browser",
      },
    });

    failEntriesRead = true;
    try {
      const chosenB = await withBrowserRequestScope({ sessionKey: SESSION_B }, () =>
        harness.ops.ensureTabAvailable(undefined),
      );
      expect(chosenB.targetId).toBe("OPENED_1");
      expect(chosenB.targetId).not.toBe("DURABLE_TAB_A");
      expect(harness.openTab).toHaveBeenCalledTimes(1);
    } finally {
      failEntriesRead = false;
    }
  });

  it("keeps failed opens reserved through rollback and ignores pre-settlement listings", async () => {
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    const failedTab: BrowserTab = {
      targetId: "FAILED_OPEN_1",
      title: "",
      url: "about:blank",
      type: "page",
      wsUrl: "ws://127.0.0.1:18800/devtools/page/FAILED_OPEN_1",
    };
    const harness = createSelectionHarness([failedTab]);
    const tokenA = Symbol("open-failed");
    claimInFlightTargetId(harness.runtime, tokenA, failedTab.targetId, SESSION_A);
    const finishRollback = beginInFlightTargetOpen(harness.runtime, SESSION_A);

    const rollbackTask = (async () => {
      await closeGate;
      harness.tabs.splice(0);
      releaseInFlightTargetId(harness.runtime, tokenA);
      finishRollback();
    })();

    const pendingB = withBrowserRequestScope({ sessionKey: SESSION_B }, () =>
      harness.ops.ensureTabAvailable(undefined),
    );
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25);
    });
    releaseClose();
    await rollbackTask;
    const chosenB = await pendingB;
    expect(chosenB.targetId).toBe("OPENED_1");
    expect(chosenB.targetId).not.toBe("FAILED_OPEN_1");
    expect(harness.openTab).toHaveBeenCalledTimes(1);
  });

  it("releases creation wait once provisional targetId is published before slow navigation", async () => {
    const existingTab: BrowserTab = {
      targetId: "EXISTING_UNOWNED",
      title: "Existing",
      url: "https://existing.example/",
      type: "page",
      wsUrl: "ws://127.0.0.1:18800/devtools/page/EXISTING_UNOWNED",
    };
    const provisionalTab: BrowserTab = {
      targetId: "SLOW_NAV_TARGET",
      title: "",
      url: "about:blank",
      type: "page",
      wsUrl: "ws://127.0.0.1:18800/devtools/page/SLOW_NAV_TARGET",
    };
    const harness = createSelectionHarness([existingTab, provisionalTab]);
    const tokenA = Symbol("slow-open");
    const finishCreate = beginInFlightTargetOpen(harness.runtime, SESSION_A);
    claimInFlightTargetId(harness.runtime, tokenA, provisionalTab.targetId, SESSION_A);
    finishCreate();

    const chosenB = await withBrowserRequestScope({ sessionKey: SESSION_B }, () =>
      harness.ops.ensureTabAvailable(undefined),
    );
    expect(chosenB.targetId).toBe("EXISTING_UNOWNED");
    releaseInFlightTargetId(harness.runtime, tokenA);
  });

  it("returns actionable guidance on a full single-page Lightpanda profile without opening a second page", async () => {
    const soleTab: BrowserTab = {
      targetId: "LP_PAGE_1",
      title: "Lightpanda",
      url: "https://a.example/",
      type: "page",
      wsUrl: "ws://127.0.0.1:18800/devtools/page/LP_PAGE_1",
    };
    const harness = createSelectionHarness([soleTab], {
      profile: { name: "lp-local", engine: "lightpanda" },
    });

    const chosenA = await withBrowserRequestScope({ sessionKey: SESSION_A }, () =>
      harness.ops.ensureTabAvailable(undefined),
    );
    expect(chosenA.targetId).toBe("LP_PAGE_1");

    await expect(
      withBrowserRequestScope({ sessionKey: SESSION_B }, () =>
        harness.ops.ensureTabAvailable(undefined),
      ),
    ).rejects.toThrow(/explicit targetId.*separate browser profile/i);
    expect(harness.openTab).not.toHaveBeenCalled();
    expect(harness.tabs).toHaveLength(1);
    expect(harness.runtime.lastTargetIdBySession?.get(SESSION_A)).toBe("LP_PAGE_1");
    expect(harness.runtime.lastTargetIdBySession?.get(SESSION_B)).toBeUndefined();
  });

  it("closes an unregistered implicit page by exact target identity so labels cannot be hijacked", async () => {
    const otherTab: BrowserTab = {
      targetId: "OTHER_PAGE",
      title: "Other",
      url: "https://other.example/",
      type: "page",
      wsUrl: "ws://127.0.0.1:18800/devtools/page/OTHER_PAGE",
    };
    const harness = createSelectionHarness([otherTab]);
    harness.tabs[0] = { ...otherTab, label: "OPENED_1" };
    assignTabAliases(harness.runtime, harness.tabs, false);
    harness.runtime.lastTargetIdBySession = new Map([[SESSION_A, "OTHER_PAGE"]]);

    let rollbackError: unknown;
    await expect(
      withBrowserRequestScope(
        {
          sessionKey: SESSION_B,
          trackImplicitOpenedTab: async (opened, closeOpened) => {
            const openedTargetId = String(opened.targetId);
            const idx = harness.tabs.findIndex((t) => t.targetId === openedTargetId);
            if (idx >= 0) {
              harness.tabs.splice(idx, 1);
            }
            try {
              await closeOpened(openedTargetId);
            } catch (err) {
              rollbackError = err;
            }
            throw new Error("registration failed");
          },
        },
        () => harness.ops.ensureTabAvailable(undefined),
      ),
    ).rejects.toThrow("registration failed");

    expect(rollbackError).toBeInstanceOf(Error);
    expect(harness.tabs.map((t) => t.targetId)).toEqual(["OTHER_PAGE"]);
  });

  function createRawCdpOps() {
    vi.spyOn(pwAiModule, "getPwAiModule").mockResolvedValue(null);
    const resolved = resolveBrowserConfig({
      enabled: true,
      defaultProfile: "dark-templar",
      profiles: { "dark-templar": { cdpPort: 18800, color: "#00AA00" } },
      ssrfPolicy: { dangerouslyAllowPrivateNetwork: true },
    });
    const profile = {
      name: "dark-templar",
      cdpPort: 18800,
      cdpUrl: "http://127.0.0.1:18800",
      cdpHost: "127.0.0.1",
      cdpIsLoopback: true,
      color: "#00AA00",
      driver: "openclaw" as const,
      attachOnly: true,
      headless: false,
    };
    const runtime: ProfileRuntimeState = { profile, running: null, lastTargetId: null };
    const tabOps = createProfileTabOps({
      profile,
      runtime,
      state: () => ({
        server: null,
        port: 18791,
        resolved,
        profiles: new Map([[profile.name, runtime]]),
      }),
    });
    const selectionOps = createProfileSelectionOps({
      profile,
      runtime,
      getCdpControlPolicy: () => ({ allowPrivateNetwork: true }),
      listTabs: tabOps.listTabs,
      openTab: tabOps.openTab,
    });
    return { tabOps, selectionOps };
  }

  it("settles a non-cancelled failed raw CDP target before /json/new fallback and keeps it reserved", async () => {
    const cdpTargets = [
      {
        id: "EXISTING_UNOWNED",
        title: "Existing",
        url: "http://127.0.0.2/existing",
        type: "page",
        webSocketDebuggerUrl: "ws://127.0.0.1:18800/devtools/page/EXISTING_UNOWNED",
      },
    ];
    let closeCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/json/list")) {
        return new Response(JSON.stringify(cdpTargets), { status: 200 });
      }
      if (url.includes("/json/close/FAILED_RAW_CDP")) {
        closeCalls += 1;
        return new Response("Target is closing", { status: 200 });
      }
      if (url.includes("/json/new")) {
        const fallback = {
          id: "FALLBACK_HTTP_CDP",
          title: "",
          url: "http://127.0.0.2/allowed",
          type: "page",
        };
        cdpTargets.unshift({ ...fallback, webSocketDebuggerUrl: "" });
        return new Response(JSON.stringify(fallback), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }) as typeof globalThis.fetch;
    vi.spyOn(cdpModule, "createTargetViaCdp").mockImplementation(async (opts) => {
      cdpTargets.unshift({
        id: "FAILED_RAW_CDP",
        title: "",
        url: "http://127.0.0.2/failed",
        type: "page",
        webSocketDebuggerUrl: "ws://127.0.0.1:18800/devtools/page/FAILED_RAW_CDP",
      });
      opts.onTargetCreated?.("FAILED_RAW_CDP");
      throw new Error("raw CDP navigation failed");
    });

    try {
      const { tabOps, selectionOps } = createRawCdpOps();
      const openedA = await withBrowserRequestScope({ sessionKey: SESSION_A }, () =>
        tabOps.openTab("http://127.0.0.2/allowed"),
      );
      expect(openedA.targetId).toBe("FALLBACK_HTTP_CDP");
      expect(closeCalls).toBe(1);

      const chosenB = await withBrowserRequestScope({ sessionKey: SESSION_B }, () =>
        selectionOps.ensureTabAvailable(undefined),
      );
      expect(chosenB.targetId).toBe("EXISTING_UNOWNED");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("does not publish or reuse an implicit tab when registration and compensating close both fail", async () => {
    const cdpTargets = [
      {
        id: "SIBLING_TAB",
        title: "Sibling",
        url: "http://127.0.0.2/sibling",
        type: "page",
        webSocketDebuggerUrl: "ws://127.0.0.1:18800/devtools/page/SIBLING_TAB",
      },
    ];
    let createdCount = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/json/list")) {
        return new Response(JSON.stringify(cdpTargets), { status: 200 });
      }
      if (url.includes("/json/close/")) {
        return new Response("close failed", { status: 500 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof globalThis.fetch;
    vi.spyOn(cdpModule, "createTargetViaCdp").mockImplementation(async (opts) => {
      createdCount += 1;
      const id = `IMPLICIT_${createdCount}`;
      cdpTargets.unshift({
        id,
        title: "",
        url: "about:blank",
        type: "page",
        webSocketDebuggerUrl: `ws://127.0.0.1:18800/devtools/page/${id}`,
      });
      opts.onTargetCreated?.(id);
      return { targetId: id, finalUrl: "about:blank" };
    });

    try {
      const { selectionOps } = createRawCdpOps();
      await withBrowserRequestScope({ sessionKey: SESSION_B }, () =>
        selectionOps.ensureTabAvailable(undefined),
      );

      let attempts = 0;
      const trackImplicitOpenedTab = async (
        tab: Record<string, unknown>,
        rollback: (targetId: string) => Promise<void>,
      ) => {
        attempts += 1;
        if (attempts === 1) {
          await rollback(String(tab.targetId)).catch(() => {});
          throw new Error("sqlite registration failed");
        }
      };

      await expect(
        withBrowserRequestScope({ sessionKey: SESSION_A, trackImplicitOpenedTab }, () =>
          selectionOps.ensureTabAvailable(undefined),
        ),
      ).rejects.toThrow("sqlite registration failed");

      const nextA = await withBrowserRequestScope(
        { sessionKey: SESSION_A, trackImplicitOpenedTab },
        () => selectionOps.ensureTabAvailable(undefined),
      );
      expect(nextA.targetId).toBe("IMPLICIT_2");
      expect(nextA.targetId).not.toBe("IMPLICIT_1");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("releases raw CDP creation wait once onTargetCreated publishes the targetId before navigation settles", async () => {
    const cdpTargets = [
      {
        id: "EXISTING_UNOWNED",
        title: "Existing",
        url: "http://127.0.0.2/existing",
        type: "page",
        webSocketDebuggerUrl: "ws://127.0.0.1:18800/devtools/page/EXISTING_UNOWNED",
      },
    ];
    const navGate = Promise.withResolvers<void>();
    const createdReady = Promise.withResolvers<void>();
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/json/list")) {
        return new Response(JSON.stringify(cdpTargets), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof globalThis.fetch;
    vi.spyOn(cdpModule, "createTargetViaCdp").mockImplementation(async (opts) => {
      cdpTargets.unshift({
        id: "SLOW_RAW_CDP",
        title: "",
        url: "http://127.0.0.2/slow",
        type: "page",
        webSocketDebuggerUrl: "ws://127.0.0.1:18800/devtools/page/SLOW_RAW_CDP",
      });
      opts.onTargetCreated?.("SLOW_RAW_CDP");
      createdReady.resolve();
      await navGate.promise;
      return { targetId: "SLOW_RAW_CDP", finalUrl: "http://127.0.0.2/slow" };
    });

    try {
      const { tabOps, selectionOps } = createRawCdpOps();
      const pendingOpenA = withBrowserRequestScope({ sessionKey: SESSION_A }, () =>
        tabOps.openTab("http://127.0.0.2/slow"),
      );
      await createdReady.promise;

      const chosenB = await withBrowserRequestScope({ sessionKey: SESSION_B }, () =>
        selectionOps.ensureTabAvailable(undefined),
      );
      expect(chosenB.targetId).toBe("EXISTING_UNOWNED");

      navGate.resolve();
      const openedA = await pendingOpenA;
      expect(openedA.targetId).toBe("SLOW_RAW_CDP");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("settles a failed target from an inner WebSocket attempt before a retry attempt succeeds", async () => {
    const cdpTargets = [
      {
        id: "EXISTING_UNOWNED",
        title: "Existing",
        url: "http://127.0.0.2/existing",
        type: "page",
        webSocketDebuggerUrl: "ws://127.0.0.1:18800/devtools/page/EXISTING_UNOWNED",
      },
    ];
    let closeCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/json/list")) {
        return new Response(JSON.stringify(cdpTargets), { status: 200 });
      }
      if (url.includes("/json/close/FAILED_WS1_TARGET")) {
        closeCalls += 1;
        return new Response("Target is closing", { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof globalThis.fetch;
    let ws2Listed!: () => void;
    const ws2ListedPromise = new Promise<void>((resolve) => {
      ws2Listed = resolve;
    });
    let releaseWs2Reply!: () => void;
    const releaseWs2ReplyPromise = new Promise<void>((resolve) => {
      releaseWs2Reply = resolve;
    });
    vi.spyOn(cdpModule, "createTargetViaCdp").mockImplementation(async (opts) => {
      opts.onTargetCreateStart?.();
      cdpTargets.unshift({
        id: "FAILED_WS1_TARGET",
        title: "",
        url: "http://127.0.0.2/ws1",
        type: "page",
        webSocketDebuggerUrl: "ws://127.0.0.1:18800/devtools/page/FAILED_WS1_TARGET",
      });
      opts.onTargetCreated?.("FAILED_WS1_TARGET");
      await opts.onTargetFailed?.("FAILED_WS1_TARGET");

      opts.onTargetCreateStart?.();
      cdpTargets.unshift({
        id: "SUCCEEDED_WS2_TARGET",
        title: "",
        url: "http://127.0.0.2/ws2",
        type: "page",
        webSocketDebuggerUrl: "ws://127.0.0.1:18800/devtools/page/SUCCEEDED_WS2_TARGET",
      });
      ws2Listed();
      await releaseWs2ReplyPromise;
      opts.onTargetCreated?.("SUCCEEDED_WS2_TARGET");
      return { targetId: "SUCCEEDED_WS2_TARGET", finalUrl: "http://127.0.0.2/ws2" };
    });

    try {
      const { tabOps, selectionOps } = createRawCdpOps();
      const openAPromise = withBrowserRequestScope({ sessionKey: SESSION_A }, () =>
        tabOps.openTab("http://127.0.0.2/ws2"),
      );
      await ws2ListedPromise;

      let siblingSettled = false;
      const chooseBPromise = withBrowserRequestScope({ sessionKey: SESSION_B }, () =>
        selectionOps.ensureTabAvailable(undefined),
      ).then((tab) => {
        siblingSettled = true;
        return tab;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(siblingSettled).toBe(false);

      releaseWs2Reply();
      const [openedA, chosenB] = await Promise.all([openAPromise, chooseBPromise]);
      expect(openedA.targetId).toBe("SUCCEEDED_WS2_TARGET");
      expect(closeCalls).toBe(1);
      expect(chosenB.targetId).toBe("EXISTING_UNOWNED");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("does not allocate a fallback tab when an eligible page is listed without a debugger wsUrl", async () => {
    const unlistedWsTab: BrowserTab = {
      targetId: "TAB_NO_WS",
      title: "Existing Page",
      url: "https://example.com/",
      type: "page",
    };
    const harness = createSelectionHarness([unlistedWsTab]);
    const trackImplicitOpenedTab = vi.fn(async () => {});

    await expect(
      withBrowserRequestScope({ sessionKey: SESSION_A, trackImplicitOpenedTab }, () =>
        harness.ops.ensureTabAvailable(undefined),
      ),
    ).rejects.toThrow(/tab not found/i);

    expect(harness.openTab).not.toHaveBeenCalled();
    expect(trackImplicitOpenedTab).not.toHaveBeenCalled();
    expect(harness.runtime.lastTargetIdBySession).toBeUndefined();
  });
});
