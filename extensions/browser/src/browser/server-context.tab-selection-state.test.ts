import { lookup as dnsLookup } from "node:dns";
import { setImmediate } from "node:timers/promises";
import { createPluginStateKeyedStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withBrowserFetchPreconnect } from "../../test-fetch.js";
import { closeBrowserLogin, finishBrowserLogin } from "../browser-login.js";
import { browserLoginForTab, createBrowserTabObservation } from "../browser-runtime-state.js";
import "../test-support/browser-security.mock.js";
import "./server-context.chrome-test-harness.js";
import { CDP_JSON_NEW_TIMEOUT_MS } from "./cdp-timeouts.js";
import * as cdpHelpers from "./cdp.helpers.js";
import * as cdp from "./cdp.js";
import { resolveProfile } from "./config.js";
import { BrowserError, BrowserTargetAmbiguousError } from "./errors.js";
import { InvalidBrowserNavigationUrlError } from "./navigation-guard.js";
import { takeBrowserOperatorControl } from "./operator-control.js";
import { withBrowserRequestScope } from "./request-scope.js";
import {
  CLOSE_TAB_VERIFY_POLL_MS,
  CLOSE_TAB_VERIFY_WINDOW_MS,
} from "./server-context.constants.js";
import {
  createTestBrowserRouteContext,
  makeManagedTabsWithNew,
  makeState,
  originalFetch,
} from "./server-context.remote-tab-ops.harness.js";
import { mockLaunchedChrome } from "./server-context.test-harness.js";
import {
  volatileSessionTabTargetKey,
  volatileTabsBySession,
  type VolatileSessionTab,
} from "./session-tab-process-state.js";
import { sweepTrackedBrowserTabs } from "./session-tab-registry.js";
import * as sessionTabStore from "./session-tab-store.js";
import * as sessionTabTracking from "./session-tab-tracking.js";

afterEach(async () => {
  const { closePlaywrightBrowserConnection } = await import("./pw-session.js");
  await closePlaywrightBrowserConnection().catch(() => {});
  globalThis.fetch = originalFetch;
  vi.useRealTimers();
  vi.restoreAllMocks();
  volatileTabsBySession().delete("agent:main:eviction");
});

function mockCreatedTarget(targetId: string, finalUrl: string) {
  return vi.spyOn(cdp, "createTargetViaCdp").mockResolvedValue({ targetId, finalUrl });
}

type DurableTabRecord = Awaited<
  ReturnType<typeof sessionTabStore.readBrowserDashboardTabs>
>[number];

function retainedDashboardRecord(targetId: string): DurableTabRecord {
  return {
    version: 1,
    sessionKey: "agent:main:main",
    nativeTargetId: targetId,
    profile: "openclaw",
    profileFingerprint: "profile",
    browserInstanceFingerprint: "browser",
    interactionTargetKind: "native",
    trackedAt: 1,
    lastUsedAt: 1,
    storageKey: `retained-${targetId.toLowerCase()}`,
    dashboard: {
      sessionKey: "agent:main:main",
      agentId: "main",
      name: "service",
      instanceId: "widget-one",
      url: "http://service.example/",
      state: "active",
    },
  };
}

function seedVolatileTabActivity(entries: Array<{ targetId: string; lastUsedAt: number }>) {
  const sessionKey = "agent:main:eviction";
  const sessions = volatileTabsBySession();
  const tabs = sessions.get(sessionKey) ?? new Map<string, VolatileSessionTab>();
  for (const { targetId, lastUsedAt } of entries) {
    const identity = {
      sessionKey,
      targetId,
      route: { kind: "browser-control" } as const,
      profile: "openclaw",
    };
    tabs.set(volatileSessionTabTargetKey(identity), {
      ...identity,
      kind: "volatile",
      registration: {},
      trackedAt: lastUsedAt,
      lastUsedAt,
    });
  }
  sessions.set(sessionKey, tabs);
}

function page(id: string, url = "about:blank", title = id) {
  return {
    id,
    title,
    url,
    webSocketDebuggerUrl: "ws://127.0.0.1/devtools/page/" + id,
    type: "page",
  };
}

function setup(
  fetcher: (url: string, init?: RequestInit) => Promise<Response>,
  state = makeState("openclaw"),
) {
  const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => fetcher(String(url), init));
  globalThis.fetch = withBrowserFetchPreconnect(fetchMock);
  const openclaw = createTestBrowserRouteContext({ getState: () => state }).forProfile("openclaw");
  return { state, openclaw, runtime: state.profiles.get("openclaw")!, fetchMock };
}

function setupManagedTabEviction(seedActivity?: () => void) {
  vi.spyOn(sessionTabStore, "readBrowserDashboardTabs").mockResolvedValue([
    retainedDashboardRecord("OLD1"),
  ]);
  mockCreatedTarget("NEW", "http://127.0.0.1:3009");
  const closed: string[] = [];
  const cleanup = Promise.withResolvers<void>();
  seedActivity?.();
  const harness = setup(async (url) => {
    if (url.includes("/json/list")) {
      return Response.json(makeManagedTabsWithNew({ newFirst: true }));
    }
    if (url.includes("/json/version")) {
      return Response.json({
        webSocketDebuggerUrl:
          "ws://127.0.0.1:18800/devtools/browser/MANAGED-BROWSER?auth=fixture-value",
      });
    }
    if (url.includes("/json/close/")) {
      closed.push(url);
      cleanup.resolve();
      return new Response();
    }
    throw new Error("unexpected fetch: " + url);
  });
  harness.runtime.running = mockLaunchedChrome(vi.fn(), 1234);
  return { ...harness, closed, cleanup };
}

function listOnly(tabs: () => ReturnType<typeof page>[]) {
  return setup(async (url) => {
    if (url.includes("/json/list")) {
      return Response.json(tabs());
    }
    throw new Error("unexpected fetch: " + url);
  });
}

async function labeled() {
  const closed = new Set<string>();
  const hidden = new Set<string>();
  const harness = setup(async (url) => {
    if (url.includes("/json/list")) {
      return Response.json(
        [
          page("ABCDEF123456"),
          page("ABC999", hidden.has("ABC999") ? "chrome://version/" : undefined),
        ].filter((tab) => !closed.has(tab.id)),
      );
    }
    if (url.includes("/json/close/")) {
      closed.add(url.split("/json/close/")[1] ?? "");
      return new Response();
    }
    if (url.includes("/json/activate/")) {
      return new Response();
    }
    throw new Error("unexpected fetch: " + url);
  });
  await harness.openclaw.labelTab("ABCDEF123456", "docs");
  await harness.openclaw.labelTab("ABC999", "app");
  return { ...harness, closed, hidden };
}

function closingTab(listsBeforeGone: number) {
  let closeRequested = false;
  let listsSinceClose = 0;
  const harness = setup(async (url) => {
    if (url.includes("/json/close/")) {
      closeRequested = true;
      return new Response("Target is closing");
    }
    if (url.includes("/json/list")) {
      listsSinceClose += closeRequested ? 1 : 0;
      return Response.json(
        closeRequested && listsSinceClose > listsBeforeGone ? [] : [page("POPUP")],
      );
    }
    throw new Error("unexpected fetch: " + url);
  });
  harness.runtime.lastTargetId = "POPUP";
  return {
    ...harness,
    closeRequests: () =>
      harness.fetchMock.mock.calls.filter(([url]) => String(url).includes("/json/close/")).length,
  };
}

describe("browser tab selection and ownership", () => {
  it("preserves a disappeared sticky alias when a newly discovered tab is blocked", async () => {
    const create = vi
      .spyOn(cdp, "createTargetViaCdp")
      .mockResolvedValueOnce({ targetId: "GOOD", finalUrl: "about:blank" })
      .mockResolvedValueOnce({ targetId: "BLOCKED", finalUrl: "https://example.com" });
    const closeRequests: string[] = [];
    const { openclaw, state, runtime } = setup(async (url) => {
      if (url.includes("/json/list")) {
        return Response.json([
          create.mock.calls.length === 1 ? page("GOOD") : page("BLOCKED", "http://127.0.0.1:9/"),
        ]);
      }
      if (url.includes("/json/close/")) {
        closeRequests.push(url);
        return new Response();
      }
      throw new Error("unexpected fetch: " + url);
    });
    state.resolved.ssrfPolicy = {};
    await openclaw.openTab("about:blank", { label: "good" });
    const aliases = structuredClone(runtime.tabAliases);
    await expect(openclaw.openTab("https://example.com", { label: "blocked" })).rejects.toThrow(
      /private|blocked|ssrf/i,
    );
    expect(runtime.lastTargetId).toBe("GOOD");
    expect(runtime.tabAliases).toEqual(aliases);
    expect(runtime.tabAliases?.byTargetId).toEqual({
      GOOD: { tabId: "t1", label: "good", url: "about:blank" },
    });
    expect(closeRequests).toEqual(["http://127.0.0.1:18800/json/close/BLOCKED"]);
  });

  it("returns an undiscovered target without adopting or cleaning it", async () => {
    vi.useFakeTimers();
    mockCreatedTarget("UNDISCOVERED", "https://example.com/final");
    const { openclaw, runtime, fetchMock } = listOnly(() => [page("GOOD")]);
    runtime.running = mockLaunchedChrome(vi.fn(), 1234);
    await openclaw.listTabs();
    runtime.lastTargetId = "GOOD";
    const aliases = structuredClone(runtime.tabAliases);
    const opening = openclaw.openTab("https://example.com/start", { label: "undiscovered" });
    await vi.advanceTimersByTimeAsync(2_100);
    await expect(opening).resolves.toEqual({
      targetId: "UNDISCOVERED",
      title: "",
      url: "https://example.com/final",
      type: "page",
      ownership: { status: "non-durable", reason: "browser-identity-lookup-failed" },
    });
    expect(runtime.lastTargetId).toBe("GOOD");
    expect(runtime.tabAliases).toEqual(aliases);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/json/close/"))).toBe(false);
    await expect(openclaw.ensureTabAvailable()).resolves.toMatchObject({
      targetId: "GOOD",
      tabId: "t1",
    });
  });

  it.each(["CDP", "HTTP"] as const)(
    "does not adopt a %s target without a committed navigation",
    async (transport) => {
      const create = vi.spyOn(cdp, "createTargetViaCdp");
      if (transport === "CDP") {
        create.mockResolvedValue({ targetId: "UNSETTLED" });
      } else {
        create.mockRejectedValue(new Error("cdp unavailable"));
        vi.spyOn(cdp, "waitForCdpCommittedNavigationUrl").mockResolvedValue(undefined);
        vi.spyOn(cdpHelpers, "fetchJson").mockResolvedValueOnce(
          page("UNSETTLED", "https://example.com"),
        );
      }
      const { openclaw, runtime, fetchMock } = setup(async () => {
        throw new Error("unexpected discovery or cleanup");
      });
      runtime.running = mockLaunchedChrome(vi.fn(), 1234);
      runtime.lastTargetId = "GOOD";
      runtime.tabAliases = {
        nextTabNumber: 2,
        byTargetId: { GOOD: { tabId: "t1", label: "good", url: "about:blank" } },
      };
      const aliases = structuredClone(runtime.tabAliases);
      await expect(
        openclaw.openTab("https://example.com", { label: "unsettled" }),
      ).resolves.toEqual({
        targetId: "UNSETTLED",
        title: transport === "CDP" ? "" : "UNSETTLED",
        ...(transport === "HTTP"
          ? {
              wsUrl: "ws://127.0.0.1:18800/devtools/page/UNSETTLED",
              wsLookup: expect.any(Function),
            }
          : {}),
        url: "https://example.com",
        type: "page",
        ownership: { status: "non-durable", reason: "browser-identity-lookup-failed" },
      });
      expect(runtime.lastTargetId).toBe("GOOD");
      expect(runtime.tabAliases).toEqual(aliases);
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  it("rejects invalid labels before any browser mutation", async () => {
    const create = vi.spyOn(cdp, "createTargetViaCdp");
    const { openclaw, runtime, fetchMock } = listOnly(() => []);
    await expect(openclaw.openTab("about:blank", { label: "not allowed" })).rejects.toThrow(
      /tab label/i,
    );
    expect(create).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(runtime.tabAliases).toBeUndefined();
  });

  it("retains dashboard and just-opened tabs when evicting excess managed tabs", async () => {
    const { openclaw, runtime, closed, cleanup } = setupManagedTabEviction();
    const opened = await openclaw.openTab("http://127.0.0.1:3009");
    expect(opened).toMatchObject({
      targetId: "NEW",
      ownership: {
        status: "durable",
        nativeTargetId: "NEW",
        profileFingerprint: expect.stringMatching(/^sha256:/),
        browserInstanceFingerprint: expect.stringMatching(/^sha256:/),
      },
    });
    expect(runtime.lastTargetId).toBe("NEW");
    await cleanup.promise;
    expect(closed).toEqual(["http://127.0.0.1:18800/json/close/OLD8"]);
  });

  it("orders managed eviction by recorded activity, not CDP listing position", async () => {
    const { openclaw, closed, cleanup } = setupManagedTabEviction(() =>
      seedVolatileTabActivity(
        Array.from({ length: 7 }, (_, index) => ({
          targetId: `OLD${index + 2}`,
          lastUsedAt: 2_000 + index,
        })),
      ),
    );
    await openclaw.openTab("http://127.0.0.1:3009");
    await cleanup.promise;
    expect(closed).toEqual(["http://127.0.0.1:18800/json/close/OLD2"]);
  });

  it("enforces the cap after a sibling allocation fails before returning a target ID", async () => {
    const origin = "http://127.0.0.1:3009";
    const allocating = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const cancel = new AbortController();
    const { openclaw, closed } = setupManagedTabEviction();
    vi.mocked(cdp.createTargetViaCdp).mockImplementation(async (options) => {
      options.onTargetAllocating?.();
      if (options.url.endsWith("/held")) {
        allocating.resolve();
        await release.promise;
        options.signal?.throwIfAborted();
      }
      options.onTargetCreated?.("NEW");
      return { targetId: "NEW", finalUrl: origin };
    });
    const failed = expect(
      openclaw.openTab(`${origin}/held`, { signal: cancel.signal }),
    ).rejects.toThrow();
    try {
      await allocating.promise;
      await expect(openclaw.openTab(origin)).resolves.toMatchObject({ targetId: "NEW" });
      await setImmediate();
      expect(closed).toEqual([]);
    } finally {
      cancel.abort();
      release.resolve();
      await failed;
    }
    await setImmediate();
    expect(closed).toEqual(["http://127.0.0.1:18800/json/close/OLD8"]);
  });

  it("evicts untracked managed tabs ahead of recently tracked ones", async () => {
    const { openclaw, closed, cleanup } = setupManagedTabEviction(() =>
      seedVolatileTabActivity(
        Array.from({ length: 5 }, (_, index) => ({
          targetId: `OLD${index + 4}`,
          lastUsedAt: 5_000 + index,
        })),
      ),
    );
    await openclaw.openTab("http://127.0.0.1:3009");
    await cleanup.promise;
    expect(closed).toEqual(["http://127.0.0.1:18800/json/close/OLD3"]);
  });

  it.each([
    {
      scenario: "keeps a live sweep when the latest of 2 sibling opens aborts",
      siblingCount: 2,
      abortLater: true,
    },
    {
      scenario: "keeps a live sweep when the latest of 9 sibling opens aborts",
      siblingCount: 9,
      abortLater: true,
    },
    {
      scenario: "keeps the newest open through queued cleanup at a retained cap",
      siblingCount: 2,
      abortLater: false,
    },
    {
      scenario: "keeps the next-newest live open at a retained cap when the newest aborts",
      siblingCount: 2,
      abortLater: false,
      abortNewest: "before" as const,
    },
    {
      scenario: "keeps the next-newest live open when the newest aborts between sweeps",
      siblingCount: 2,
      abortLater: false,
      abortNewest: "between" as const,
    },
  ])("queued managed eviction: $scenario", async ({ siblingCount, abortLater, abortNewest }) => {
    const origin = "http://127.0.0.1:3009";
    const sweepStarted = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
    const releaseSweep = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let sweepIndex = 0;
    vi.spyOn(sessionTabTracking, "readDurableTabs").mockImplementation(async () => {
      const index = sweepIndex++;
      sweepStarted[index]?.resolve();
      await releaseSweep[index]?.promise;
      return [];
    });
    const pages = Array.from({ length: 8 }, (_, i) => page(`OLD${i + 1}`));
    vi.spyOn(sessionTabStore, "readBrowserDashboardTabs").mockResolvedValue(
      (abortLater ? pages.slice(0, 1) : pages).map((tab) => retainedDashboardRecord(tab.id)),
    );
    mockCreatedTarget("TRIGGER", origin).mockImplementation(async ({ url }) => {
      const targetId = new URL(url).pathname.slice(1);
      pages.unshift(page(targetId, url));
      return { targetId, finalUrl: url };
    });
    const closed: string[] = [];
    const newest = new AbortController();
    let abortNewestOnNextList = false;
    const { openclaw, runtime } = setup(async (url) => {
      if (url.endsWith("/json/list")) {
        if (abortNewestOnNextList) {
          abortNewestOnNextList = false;
          newest.abort();
        }
        return Response.json(pages);
      }
      if (url.endsWith("/json/version")) {
        return Response.json({
          webSocketDebuggerUrl: "ws://127.0.0.1:18800/devtools/browser/test",
        });
      }
      if (url.includes("/json/close/")) {
        const id = url.split("/").at(-1)!;
        const index = pages.findIndex((tab) => tab.id === id);
        if (index !== -1) {
          pages.splice(index, 1);
          closed.push(id);
        }
        return new Response();
      }
      throw new Error("unexpected fetch: " + url);
    });
    runtime.running = mockLaunchedChrome(vi.fn(), 1234);
    const trigger = new AbortController();
    const later = new AbortController();
    try {
      await openclaw.openTab(`${origin}/TRIGGER`, { signal: trigger.signal });
      await sweepStarted[0]!.promise;
      await openclaw.openTab(`${origin}/LIVE`);
      await Promise.all(
        Array.from({ length: siblingCount - 1 }, (_, i) =>
          openclaw.openTab(`${origin}/LATER${i}`, { signal: later.signal }),
        ),
      );
      if (abortNewest) {
        await openclaw.openTab(`${origin}/ABORTED`, { signal: newest.signal });
        if (abortNewest === "before") {
          newest.abort();
        }
      }
      trigger.abort();
      releaseSweep[0]!.resolve();
      await sweepStarted[1]!.promise;
      expect(closed).toEqual([]);
      if (abortLater) {
        later.abort();
      }
      abortNewestOnNextList = abortNewest === "between";
    } finally {
      releaseSweep.forEach((gate) => gate.resolve());
    }
    if (!abortLater) {
      await sweepStarted[2]!.promise;
      await setImmediate();
      expect(pages.map((tab) => tab.id)).toEqual([
        "LATER0",
        "OLD1",
        "OLD2",
        "OLD3",
        "OLD4",
        "OLD5",
        "OLD6",
        "OLD7",
        "OLD8",
      ]);
      expect(closed.toSorted()).toEqual(
        abortNewest ? ["ABORTED", "LIVE", "TRIGGER"] : ["LIVE", "TRIGGER"],
      );
      return;
    }
    await expect.poll(() => pages.length, { timeout: 1_000 }).toBe(8);
    expect(closed).toHaveLength(siblingCount + 1);
    expect(closed).not.toContain("LIVE");
    expect(closed).not.toContain("OLD1");
    if (siblingCount === 2) {
      expect(closed).toEqual(["OLD8", "OLD7", "OLD6"]);
    }
  });

  it.each([
    {
      name: "aliased durable activity",
      profile: "chrome",
      aliases: ["openclaw"],
      expected: "OLD2",
    },
    { name: "unrelated durable activity", profile: "other", aliases: ["work"], expected: "OLD8" },
    {
      name: "released dashboard activity",
      profile: "openclaw",
      dashboard: "released",
      expected: "OLD8",
    },
    {
      name: "active aliased dashboard",
      profile: "chrome",
      aliases: ["openclaw"],
      dashboard: "active",
      expected: "OLD2",
    },
    {
      name: "stopping aliased dashboard",
      profile: "chrome",
      aliases: ["openclaw"],
      dashboard: "stopping",
      expected: "OLD2",
    },
  ] as const)("preserves page ownership when evicting with $name", async (scenario) => {
    const record = {
      ...retainedDashboardRecord("OLD8"),
      kind: "durable" as const,
      profile: scenario.profile,
      profileAliases: scenario.aliases ? [...scenario.aliases] : undefined,
      lastUsedAt: scenario.dashboard && scenario.dashboard !== "released" ? 0 : 9_000,
      dashboard: scenario.dashboard
        ? { ...retainedDashboardRecord("OLD8").dashboard!, state: scenario.dashboard }
        : undefined,
    };
    vi.spyOn(sessionTabTracking, "readDurableTabs").mockResolvedValue([record]);
    const { openclaw, closed, cleanup } = setupManagedTabEviction(() =>
      seedVolatileTabActivity(
        Array.from({ length: 6 }, (_, index) => ({
          targetId: `OLD${index + 2}`,
          lastUsedAt: 2_000 + index,
        })),
      ),
    );
    vi.mocked(sessionTabStore.readBrowserDashboardTabs).mockResolvedValue([
      retainedDashboardRecord("OLD1"),
      ...(record.dashboard ? [record] : []),
    ]);
    await openclaw.openTab("http://127.0.0.1:3009");
    await cleanup.promise;
    expect(closed).toEqual([`http://127.0.0.1:18800/json/close/${scenario.expected}`]);
  });

  it("does not block opening on an ordinary managed-tab cleanup close", async () => {
    mockCreatedTarget("NEW", "http://127.0.0.1:3009");
    const started = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<Response>();
    const requests: string[] = [];
    const { openclaw, runtime } = setup(async (url) => {
      if (url.includes("/json/list")) {
        return Response.json(makeManagedTabsWithNew());
      }
      if (url.includes("/json/close/OLD8")) {
        requests.push(url);
        started.resolve();
        return closed.promise;
      }
      throw new Error("unexpected fetch: " + url);
    });
    runtime.running = mockLaunchedChrome(vi.fn(), 1234);
    try {
      expect((await openclaw.openTab("http://127.0.0.1:3009")).targetId).toBe("NEW");
      await started.promise;
      expect(requests).toEqual(["http://127.0.0.1:18800/json/close/OLD8"]);
    } finally {
      closed.resolve(new Response());
    }
  });

  it("does not clean up tabs in an attach-only browser", async () => {
    mockCreatedTarget("NEW", "about:blank");
    const state = makeState("openclaw");
    state.resolved.attachOnly = true;
    const { openclaw, runtime, fetchMock } = setup(async (url) => {
      if (url.includes("/json/list")) {
        return Response.json(makeManagedTabsWithNew());
      }
      throw new Error("unexpected fetch: " + url);
    }, state);
    runtime.running = mockLaunchedChrome(vi.fn(), 1234);
    expect((await openclaw.openTab("about:blank")).targetId).toBe("NEW");
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/json/close/"))).toBe(false);
  });

  it("blocks file URLs before HTTP tab creation", async () => {
    const { openclaw, fetchMock } = listOnly(() => []);
    await expect(openclaw.openTab("file:///etc/passwd")).rejects.toBeInstanceOf(
      InvalidBrowserNavigationUrlError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("adopts the committed target after the HTTP 405 creation fallback", async () => {
    vi.spyOn(cdp, "createTargetViaCdp").mockRejectedValue(new Error("cdp unavailable"));
    const committed = vi
      .spyOn(cdp, "waitForCdpCommittedNavigationUrl")
      .mockResolvedValue("https://example.com");
    const fetchJson = vi
      .spyOn(cdpHelpers, "fetchJson")
      .mockRejectedValueOnce(new Error("HTTP 405"))
      .mockResolvedValueOnce(page("NEW", "https://example.com"));
    const { state, openclaw, runtime } = listOnly(() => []);
    state.resolved.ssrfPolicy = {};
    await expect(openclaw.openTab("https://example.com", { label: "raw" })).resolves.toMatchObject({
      targetId: "NEW",
      tabId: "t1",
      label: "raw",
      suggestedTargetId: "raw",
    });
    expect(runtime.lastTargetId).toBe("NEW");
    expect(committed).toHaveBeenCalledWith(
      expect.objectContaining({
        requestedUrl: "https://example.com",
        cdpPolicy: { allowPrivateNetwork: true, allowedHostnames: ["127.0.0.1"] },
      }),
    );
    const endpoint = "http://127.0.0.1:18800/json/new?https%3A%2F%2Fexample.com";
    expect(fetchJson.mock.calls.slice(0, 2)).toEqual([
      [
        endpoint,
        CDP_JSON_NEW_TIMEOUT_MS,
        { method: "PUT" },
        { allowPrivateNetwork: true, allowedHostnames: ["127.0.0.1"] },
      ],
      [
        endpoint,
        CDP_JSON_NEW_TIMEOUT_MS,
        undefined,
        { allowPrivateNetwork: true, allowedHostnames: ["127.0.0.1"] },
      ],
    ]);
  });

  it("rejects a raw target whose committed URL is blocked", async () => {
    vi.spyOn(cdp, "createTargetViaCdp").mockRejectedValue(new Error("cdp unavailable"));
    vi.spyOn(cdp, "waitForCdpCommittedNavigationUrl").mockResolvedValue(
      "http://127.0.0.1:9/blocked",
    );
    vi.spyOn(cdpHelpers, "fetchJson").mockResolvedValue(page("RAW_BLOCKED", "https://example.com"));
    const { state, openclaw, runtime } = listOnly(() => []);
    state.resolved.ssrfPolicy = {};
    await expect(openclaw.openTab("https://example.com", { label: "blocked" })).rejects.toThrow(
      /private|blocked|ssrf/i,
    );
    expect(runtime.lastTargetId).toBeNull();
    expect(runtime.tabAliases).toBeUndefined();
  });

  it("preserves the opened WebSocket lookup when the same-target relist omits it", async () => {
    vi.spyOn(cdp, "createTargetViaCdp").mockRejectedValue(new Error("raw create failed"));
    vi.spyOn(cdp, "waitForCdpCommittedNavigationUrl").mockResolvedValue(undefined);
    let listCalls = 0;
    vi.spyOn(cdpHelpers, "fetchJson").mockImplementation(async (url) => {
      if (url.includes("/json/list")) {
        return ++listCalls === 1
          ? []
          : [{ id: "NEW", title: "Listed", url: "about:blank", type: "page" }];
      }
      if (url.includes("/json/new")) {
        return {
          ...page("NEW"),
          title: "Opened",
          webSocketDebuggerUrl: "ws://127.0.0.1:18800/devtools/page/NEW",
        };
      }
      throw new Error("unexpected fetchJson: " + url);
    });
    const dns = { lookup: dnsLookup };
    const lookup = vi.spyOn(dns, "lookup").mockImplementation(() => {});
    vi.spyOn(cdpHelpers, "assertCdpEndpointAllowed").mockResolvedValue({
      hostname: "browser.example",
      addresses: ["127.0.0.1"],
      lookup: dns.lookup,
    });
    const { state, openclaw } = listOnly(() => []);
    state.resolved.ssrfPolicy = {};
    const selected = await openclaw.ensureTabAvailable();
    expect(selected).toMatchObject({
      targetId: "NEW",
      title: "Listed",
      url: "about:blank",
      wsUrl: "ws://127.0.0.1:18800/devtools/page/NEW",
    });
    expect(selected.wsLookup).toBeTypeOf("function");
    selected.wsLookup?.("browser.example", {}, () => {});
    expect(lookup).toHaveBeenCalledWith("browser.example", {}, expect.any(Function));
  });

  it("expires ambiguous duplicate-URL aliases but preserves a later one-for-one replacement", async () => {
    const same = "https://app.example/same";
    let targets = [page("OLD_LEFT", same), page("OLD_RIGHT", same)];
    const { openclaw, runtime } = listOnly(() => targets);
    expect((await openclaw.listTabs()).map((tab) => [tab.targetId, tab.tabId])).toEqual([
      ["OLD_LEFT", "t1"],
      ["OLD_RIGHT", "t2"],
    ]);
    await openclaw.labelTab("t1", "left");
    await openclaw.labelTab("t2", "right");
    runtime.lastTargetId = "OLD_LEFT";
    targets = [page("NEW_RIGHT", same), page("NEW_LEFT", same)];
    await expect(openclaw.listTabs()).resolves.toEqual([
      expect.objectContaining({ targetId: "NEW_RIGHT", tabId: "t3", suggestedTargetId: "t3" }),
      expect.objectContaining({ targetId: "NEW_LEFT", tabId: "t4", suggestedTargetId: "t4" }),
    ]);
    expect(runtime.lastTargetId).toBe("OLD_LEFT");
    await expect(openclaw.ensureTabAvailable("left")).rejects.toThrow(/tab not found/i);
    await expect(openclaw.ensureTabAvailable()).rejects.toThrow(/tab not found/i);
    await openclaw.labelTab("t3", "fresh-right");
    targets = [page("NEW_LEFT", same), page("NEWER_RIGHT", same)];
    await expect(openclaw.listTabs()).resolves.toEqual([
      expect.objectContaining({ targetId: "NEW_LEFT", tabId: "t4" }),
      expect.objectContaining({
        targetId: "NEWER_RIGHT",
        tabId: "t3",
        label: "fresh-right",
        suggestedTargetId: "fresh-right",
      }),
    ]);
  });

  it("rejects non-durable dashboard ownership and closes through the captured endpoint", async () => {
    mockCreatedTarget("CREATED", "http://127.0.0.1:8080");
    const closed: string[] = [];
    const { state, openclaw, fetchMock } = setup(async (url) => {
      if (url.includes("/json/list")) {
        return Response.json([page("CREATED", "http://127.0.0.1:8080")]);
      }
      if (url.includes("/json/version")) {
        state.resolved.profiles.openclaw = {
          driver: "existing-session",
          cdpUrl: "http://127.0.0.1:19999",
          color: "#FF4500",
        };
        return Response.json({});
      }
      if (url.includes("/json/close/CREATED")) {
        closed.push(url);
        return new Response();
      }
      throw new Error("unexpected fetch: " + url);
    });
    await expect(
      openclaw.openTab("http://127.0.0.1:8080", { requireDurableOwnership: true }),
    ).rejects.toThrow(/could not verify durable ownership/);
    expect(closed).toEqual(["http://127.0.0.1:18800/json/close/CREATED"]);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes(":19999"))).toBe(false);
  });

  it("propagates abort through the ownership probe even when cleanup fails", async () => {
    mockCreatedTarget("CREATED", "http://127.0.0.1:8080");
    const started = Promise.withResolvers<void>();
    let versionSignal: AbortSignal | null | undefined;
    const closed: string[] = [];
    const { openclaw } = setup(async (url, init) => {
      if (url.includes("/json/list")) {
        return Response.json([page("CREATED", "http://127.0.0.1:8080")]);
      }
      if (url.includes("/json/version")) {
        versionSignal = init?.signal;
        started.resolve();
        return new Promise<Response>((_resolve, reject) => {
          versionSignal?.addEventListener(
            "abort",
            () =>
              reject(
                versionSignal?.reason instanceof Error
                  ? versionSignal.reason
                  : new Error("ownership probe aborted"),
              ),
            { once: true },
          );
        });
      }
      if (url.includes("/json/close/CREATED")) {
        closed.push(url);
        throw new Error("close request failed");
      }
      throw new Error("unexpected fetch: " + url);
    });
    const controller = new AbortController();
    const error = new Error("caller aborted managed ownership probe");
    const opening = openclaw.openTab("http://127.0.0.1:8080", { signal: controller.signal });
    await started.promise;
    controller.abort(error);
    expect(versionSignal?.aborted).toBe(true);
    await expect(opening).rejects.toBe(error);
    expect(closed).toEqual(["http://127.0.0.1:18800/json/close/CREATED"]);
  });

  it("resolves a case-insensitive raw prefix at every operation boundary", async () => {
    const label = await labeled();
    expect((await label.openclaw.labelTab("abcdef", "parity")).targetId).toBe("ABCDEF123456");
    const ensure = await labeled();
    expect((await ensure.openclaw.ensureTabAvailable("abcdef")).targetId).toBe("ABCDEF123456");
    const focus = await labeled();
    await focus.openclaw.focusTab("abcdef");
    expect(
      focus.fetchMock.mock.calls.some(([url]) =>
        String(url).endsWith("/json/activate/ABCDEF123456"),
      ),
    ).toBe(true);
    const close = await labeled();
    expect(await close.openclaw.closeTab("abcdef")).toBe("ABCDEF123456");
    expect(
      close.fetchMock.mock.calls.some(([url]) => String(url).endsWith("/json/close/ABCDEF123456")),
    ).toBe(true);
  });

  it("rejects ambiguous raw prefixes at every operation boundary", async () => {
    const label = await labeled();
    await expect(label.openclaw.labelTab("ABC", "parity")).rejects.toBeInstanceOf(
      BrowserTargetAmbiguousError,
    );
    const ensure = await labeled();
    await expect(ensure.openclaw.ensureTabAvailable("ABC")).rejects.toBeInstanceOf(
      BrowserTargetAmbiguousError,
    );
    const focus = await labeled();
    await expect(focus.openclaw.focusTab("ABC")).rejects.toBeInstanceOf(
      BrowserTargetAmbiguousError,
    );
    const close = await labeled();
    await expect(close.openclaw.closeTab("ABC")).rejects.toBeInstanceOf(
      BrowserTargetAmbiguousError,
    );
  });

  it.each([
    ["promptly", 0],
    ["after Chrome finishes a slow close", 3],
  ])(
    "reports a close once the tab leaves the target list (%s)",
    async (_label, listsBeforeGone) => {
      vi.useFakeTimers();
      const { openclaw, runtime, closeRequests } = closingTab(listsBeforeGone);

      const closing = openclaw.closeTab("POPUP");
      await vi.advanceTimersByTimeAsync(CLOSE_TAB_VERIFY_POLL_MS * listsBeforeGone);

      await expect(closing).resolves.toBe("POPUP");

      expect(closeRequests()).toBe(1);
      expect(runtime.lastTargetId).toBeNull();
    },
  );

  it("rejects, and keeps the sticky target, when the tab survives the close request", async () => {
    vi.useFakeTimers();
    const { openclaw, runtime, closeRequests } = closingTab(Number.POSITIVE_INFINITY);

    const outcome = openclaw.closeTab("POPUP").then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(CLOSE_TAB_VERIFY_WINDOW_MS + CLOSE_TAB_VERIFY_POLL_MS);
    const error = await outcome;

    expect(error).toBeInstanceOf(BrowserError);
    expect(error).toMatchObject({
      message: expect.stringMatching(/POPUP.*still open/),
      status: 500,
    });
    expect(closeRequests()).toBe(1);
    expect(runtime.lastTargetId).toBe("POPUP");
  });

  it("stops verifying a close when the caller aborts", async () => {
    vi.useFakeTimers();
    const { openclaw, runtime } = closingTab(Number.POSITIVE_INFINITY);
    const controller = new AbortController();

    const outcome = openclaw.closeTab("POPUP", { signal: controller.signal }).then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(CLOSE_TAB_VERIFY_POLL_MS * 2);
    controller.abort(new Error("close cancelled by caller"));
    await vi.advanceTimersByTimeAsync(CLOSE_TAB_VERIFY_POLL_MS);

    expect(await outcome).toMatchObject({
      name: "AbortError",
      cause: { message: "close cancelled by caller" },
    });
    expect(runtime.lastTargetId).toBe("POPUP");
  });

  it("rejects, and keeps the sticky target, when the tab list fails after the close request", async () => {
    let closeRequested = false;
    const { openclaw, runtime } = setup(async (url) => {
      if (url.includes("/json/close/")) {
        closeRequested = true;
        return new Response("Target is closing");
      }
      if (url.includes("/json/list") && !closeRequested) {
        return Response.json([page("POPUP")]);
      }
      return new Response("slow down", { status: 429 });
    });
    runtime.lastTargetId = "POPUP";

    await expect(openclaw.closeTab("POPUP")).rejects.toMatchObject({
      name: "BrowserError",
      message: expect.stringMatching(
        /tab POPUP may still be open.*rate limit.*before closing again/s,
      ),
    });
    expect(runtime.lastTargetId).toBe("POPUP");
  });
});

it("keeps sign-in pending until the operator releases the browser profile", async () => {
  const browserControl = await import("../browser-control-state.js");
  const state = makeState("openclaw");
  vi.spyOn(browserControl, "getBrowserControlState").mockReturnValue(state);
  const controller = new AbortController();
  const { sessionKey, enqueueSessionEvent } = await signInRequest("held");
  const login = browserLoginForTab("held");
  if (!login) {
    throw new Error("Expected pending sign-in");
  }
  takeBrowserOperatorControl(state, resolveProfile(state.resolved, "openclaw")!, {
    connId: "other-window",
    signal: controller.signal,
    isCurrent: () => true,
  });
  try {
    await finishBrowserLogin(sessionKey, "request", false);
    expect(enqueueSessionEvent).not.toHaveBeenCalled();
    expect(browserLoginForTab("held")?.id).toBe("request");
  } finally {
    controller.abort();
  }
  enqueueSessionEvent.mockReturnValueOnce({
    id: "refused",
    cancel: () => false,
    accepted: Promise.resolve({ ok: false, error: "unavailable" }),
    settled: Promise.resolve({ status: "completed", executionStarted: true, delivered: true }),
  });
  await expect(finishBrowserLogin(sessionKey, "request", false)).rejects.toThrow("unavailable");
  expect(browserLoginForTab("held")).toBe(login);
  await finishBrowserLogin(sessionKey, "request", false);
  expect(browserLoginForTab("held")).toBeUndefined();
  expect(enqueueSessionEvent).toHaveBeenCalledTimes(2);
});

it("acknowledges closing a manual sign-in tab and settles even if notification fails", async () => {
  const { openclaw } = await labeled();
  const { tab, enqueueSessionEvent } = await signInRequest("ABC999");
  const login = browserLoginForTab(tab.targetId);
  if (!login) {
    throw new Error("Expected pending sign-in");
  }
  login.manual = true;
  const toolTab = createBrowserTabObservation(true);
  const closed = await withBrowserRequestScope({ toolTab }, () => openclaw.closeTab("app"));
  expect(closed).toBe(tab.targetId);
  expect(toolTab.signal.aborted).toBe(false);
  expect(enqueueSessionEvent).toHaveBeenCalledOnce();

  const { tab: second, enqueueSessionEvent: failNotify } = await signInRequest("ABCDEF123456");
  failNotify.mockReturnValueOnce({
    id: "failed",
    cancel: () => false,
    accepted: Promise.resolve({ ok: false, error: "gone" }),
    settled: Promise.resolve({ status: "failed", executionStarted: false, delivered: false }),
  });
  await closeBrowserLogin(second.targetId);
  expect(failNotify).toHaveBeenCalledOnce();
  expect(browserLoginForTab(second.targetId)).toBeUndefined();
});

it("skips a reserved sign-in tab during default tab selection so other tabs stay usable", async () => {
  const { openclaw, runtime } = await labeled();
  await signInRequest("ABC999");
  runtime.lastTargetId = "ABC999";
  const toolTab = createBrowserTabObservation(false);
  const selected = await withBrowserRequestScope({ toolTab }, () =>
    openclaw.ensureTabAvailable(undefined),
  );
  expect(selected.targetId).toBe("ABCDEF123456");
  expect(toolTab.signal.aborted).toBe(false);
});

async function signInRequest(
  targetId: string,
  profile = "openclaw",
  sessionKey = "agent:main:chat",
) {
  const enqueueSessionEvent = vi
    .fn<PluginRuntime["system"]["enqueueSessionEvent"]>()
    .mockReturnValue({
      id: "closed",
      cancel: () => false,
      accepted: Promise.resolve({ ok: true }),
      settled: Promise.resolve({ status: "completed", executionStarted: true, delivered: true }),
    });
  const captureSessionEventTarget = vi.fn<PluginRuntime["system"]["captureSessionEventTarget"]>();
  const state = sessionTabStore.initializeBrowserSessionTabStore({
    state: {
      openKeyedStore: (options) => createPluginStateKeyedStoreForTests("browser", options),
    },
    system: { captureSessionEventTarget, enqueueSessionEvent },
  });
  const tab = { target: "host" as const, profile, targetId };
  state.loginRequests = new Map([
    [
      tab.targetId,
      {
        id: "request",
        origin: "https://example.test",
        agentId: "main",
        sessionKey,
        tab,
        expectedTarget: await captureSessionEventTarget("main", sessionKey),
      },
    ],
  ]);
  return { state, sessionKey, tab, enqueueSessionEvent };
}

it("does not release a filtered sign-in tab until Chromium confirms closure", async () => {
  const { openclaw, hidden, closed } = await labeled();
  const { state, tab, enqueueSessionEvent } = await signInRequest("ABC999");
  hidden.add(tab.targetId);
  const list = () => openclaw.listTabs({ includeOperatorPages: true });
  expect((await list()).some((t) => t.targetId === tab.targetId)).toBe(false);
  hidden.clear();
  await expect(openclaw.ensureTabAvailable(tab.targetId)).resolves.toMatchObject({
    targetId: tab.targetId,
  });
  expect(state.loginRequests?.has(tab.targetId)).toBe(true);
  closed.add(tab.targetId);
  await list();
  expect(state.loginRequests?.size).toBe(0);
  expect(enqueueSessionEvent).toHaveBeenCalledOnce();
});

it.each([{ idleMs: 10 }, { maxTabsPerSession: 1 }])(
  "protects only pending sign-ins during cleanup with %j",
  async (limits) => {
    const { sessionKey, state } = await signInRequest("held", "openclaw", "agent:main:eviction");
    seedVolatileTabActivity([
      { targetId: "held", lastUsedAt: 1 },
      { targetId: "idle", lastUsedAt: 2 },
    ]);
    const closeTab = vi.fn(async () => {});
    const sweep = () =>
      sweepTrackedBrowserTabs({
        now: 100,
        ...limits,
        closeTab,
        sessionFilter: (key) => key === sessionKey,
      });
    await sweep();
    expect(closeTab).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ targetId: "idle" }));
    await finishBrowserLogin(sessionKey, "request", true);
    seedVolatileTabActivity([{ targetId: "recent", lastUsedAt: 99 }]);
    closeTab.mockClear();
    await sweep();
    expect(closeTab).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ targetId: "held" }));
    expect(state.loginRequests?.has("held")).toBe(false);
  },
);

it.each(["pending", "handed back"])(
  "keeps the %s sign-in tab during managed eviction",
  async (phase) => {
    const { openclaw, closed, cleanup } = setupManagedTabEviction();
    const { sessionKey } = await signInRequest("OLD8", "openclaw", "agent:main:eviction");
    seedVolatileTabActivity(
      Array.from({ length: 8 }, (_, i) => ({
        targetId: `OLD${8 - i}`,
        lastUsedAt: i + 1,
      })),
    );
    if (phase === "handed back") {
      await finishBrowserLogin(sessionKey, "request", false);
    }
    await openclaw.openTab("http://127.0.0.1:3009");
    await cleanup.promise;
    expect(closed).toEqual(["http://127.0.0.1:18800/json/close/OLD7"]);
  },
);
