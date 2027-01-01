import "./agent.snapshot-mocks.test-support.js";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { browserSnapshot } from "../client.js";
import type { BrowserRouteContext } from "../server-context.js";
import { expectResponse, expectResponseContaining, runRoute } from "./agent-route.test-support.js";
import {
  captureBrowserOperationTarget,
  resolveOperationTargetOutcome,
} from "./agent.snapshot-target.js";
import { createBrowserRouteApp } from "./test-helpers.js";
import type { BrowserRequest } from "./types.js";

const tabLookup = vi.hoisted(() => vi.fn());

const routeState = vi.hoisted(() => ({
  profileCtx: {
    profile: {
      driver: "openclaw" as "extension" | "openclaw",
      name: "openclaw",
      cdpUrl: "http://127.0.0.1:18800",
      cdpHost: "127.0.0.1",
      cdpIsLoopback: true,
      headless: false,
    },
    ensureTabAvailable: vi.fn(async () => ({
      targetId: "7",
      url: "http://127.0.0.1:8080/admin",
      wsUrl: "ws://127.0.0.1/devtools/page/7",
      wsLookup: tabLookup,
    })),
  },
}));

const cdp = vi.hoisted(() => ({
  readCdpTargetCrashState: async () => false,
  captureScreenshot: vi.fn(),
  getDocumentIdentitiesViaCdp: vi.fn<
    (_opts?: unknown) => Promise<{ mainFrame?: string; frameTree?: string; url?: string }>
  >(async () => ({
    mainFrame: "cdp:test-document",
    frameTree: "cdp:test-tree",
    url: "https://example.com",
  })),
  snapshotAria: vi.fn(async () => ({
    nodes: [{ ref: "1", role: "link", name: "private", depth: 0 }],
  })),
  snapshotRoleViaCdp: vi.fn(async (_opts: unknown) => ({
    snapshot: '- link "private" [ref=e1]',
    refs: { e1: { role: "link", name: "private" } },
  })),
}));

const playwright = vi.hoisted(() => ({
  module: null as null | Record<string, ReturnType<typeof vi.fn>>,
}));

const browserRuntime = vi.hoisted(() => ({
  profiles: new Map<
    string,
    {
      running: { headless?: boolean; headlessSource?: string } | null;
      externalBrowserMode?: { browserWebSocketUrl: string; headless: Promise<boolean | undefined> };
    }
  >(),
}));
const pwMocks = vi.hoisted(() => ({
  screenshot: false,
  connected: false,
  hasCachedPlaywrightBrowserConnection: vi.fn(() => pwMocks.connected),
  takeScreenshotViaPlaywright: vi.fn(async () => ({ buffer: Buffer.from("owned screenshot") })),
}));

const navigation = vi.hoisted(() => ({
  assertBrowserNavigationAllowed: vi.fn(async () => {}),
  assertBrowserNavigationResultAllowed: vi.fn(async (): Promise<void> => {}),
  withBrowserNavigationPolicy: vi.fn((ssrfPolicy?: unknown) => (ssrfPolicy ? { ssrfPolicy } : {})),
}));

// mock-isolation: Supply this suite's synthetic Playwright module without process-wide browser state.
vi.mock("../pw-ai-module.js", () => ({
  getPwAiModule: vi.fn(async () => playwright.module),
  getLoadedPwAiModule: () => (pwMocks.screenshot ? pwMocks : null),
}));

// mock-isolation: Keep managed snapshot capture in the synthetic CDP fixture, not a live browser.
vi.mock("../cdp.js", () => ({
  ...cdp,
}));

vi.mock("../chrome-mcp.js", () => ({
  evaluateChromeMcpScript: vi.fn(),
  navigateChromeMcpPage: vi.fn(),
  takeChromeMcpScreenshot: vi.fn(),
  takeChromeMcpSnapshot: vi.fn(),
}));

// mock-isolation: Observe navigation policy checks without resolving or connecting fixture URLs.
vi.mock("../navigation-guard.js", () => navigation);

// mock-isolation: Supply synthetic profile and tab ownership without starting a browser service.
vi.mock("./agent.shared.js", () => ({
  assertRouteCurrentDocumentAllowed: vi.fn(async () => {}),
  browserNavigationPolicyForProfile: vi.fn(() => ({
    ssrfPolicy: { dangerouslyAllowPrivateNetwork: false },
  })),
  handleRouteError: vi.fn(
    (res: { status: (code: number) => unknown; json: (body: unknown) => void }, err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      res.status(400);
      res.json({ error: message });
    },
  ),
  readBody: vi.fn((req: BrowserRequest) => req.body ?? {}),
  requirePwAi: vi.fn(async () => (pwMocks.screenshot ? pwMocks : null)),
  resolveProfileContext: vi.fn(() => routeState.profileCtx),
  withPlaywrightRouteContext: vi.fn(),
  withRouteTabContext: vi.fn(
    async (params: {
      run: (ctx: {
        profileCtx: typeof routeState.profileCtx;
        tab: { targetId: string; url: string; wsUrl: string; wsLookup: typeof tabLookup };
        cdpUrl: string;
        signal: AbortSignal;
      }) => Promise<void>;
    }) =>
      await params.run({
        profileCtx: routeState.profileCtx,
        tab: {
          targetId: "tab-1",
          url: "https://example.com",
          wsUrl: "ws://127.0.0.1:18800/devtools/page/tab-1",
          wsLookup: tabLookup,
        },
        cdpUrl: "http://127.0.0.1:18800",
        signal: new AbortController().signal,
      }),
  ),
}));

const { registerBrowserAgentSnapshotRoutes } = await import("./agent.snapshot.js");

const target = { cdpUrl: "http://127.0.0.1:18800", targetId: "7" };
const blocked = "browser navigation blocked by policy";
const changed = "Frame changed while its browser snapshot was being captured; retry.";
const roleQuery = { format: "ai", interactive: "true" };
const snapshotState = () => ({
  profiles: browserRuntime.profiles,
  resolved: { ssrfPolicy: { dangerouslyAllowPrivateNetwork: false } },
});
const dialogState = (pending: { id: string; message: string }[] = []) => ({
  dialogs: { pending, recent: [] },
});

function snapshotRoute(state = snapshotState()) {
  const { app, getHandlers } = createBrowserRouteApp();
  registerBrowserAgentSnapshotRoutes(app, { state: () => state } as never);
  return getHandlers.get("/snapshot");
}

async function snapshot(query: BrowserRequest["query"], handler = snapshotRoute()) {
  return await runRoute(handler, { query });
}

function createPwModule(overrides: Record<string, ReturnType<typeof vi.fn>> = {}) {
  const module = {
    getDocumentIdentitiesViaPlaywright: vi.fn(async () => ({
      mainFrame: "pw:test-document",
      frameTree: "pw:test-tree",
      url: "https://example.com",
    })),
    getObservedBrowserStateViaPlaywright: vi.fn(async () => dialogState()),
    snapshotRoleViaPlaywright: vi.fn(async () => ({
      snapshot: '- button "Playwright" [ref=e1]',
      refs: { e1: { role: "button", name: "Playwright" } },
    })),
    storeSnapshotRefsViaPlaywright: vi.fn(async () => {}),
    ...overrides,
  };
  playwright.module = module;
  return module;
}

describe("local-managed browser snapshot routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pwMocks.screenshot = false;
    cdp.getDocumentIdentitiesViaCdp.mockReset();
    cdp.snapshotRoleViaCdp.mockReset();
    playwright.module = null;
    navigation.assertBrowserNavigationResultAllowed.mockReset().mockResolvedValue(undefined);
  });

  it("blocks AI CDP role snapshots when the current tab violates browser navigation policy", async () => {
    navigation.assertBrowserNavigationResultAllowed.mockRejectedValueOnce(new Error(blocked));
    const response = await snapshot(roleQuery);

    expectResponse(response, { error: blocked }, 400);
    expect(navigation.assertBrowserNavigationResultAllowed).toHaveBeenCalledWith({
      url: "http://127.0.0.1:8080/admin",
      signal: expect.any(AbortSignal),
      ssrfPolicy: { dangerouslyAllowPrivateNetwork: false },
    });
    expect(cdp.snapshotRoleViaCdp).not.toHaveBeenCalled();
  });

  it.each([
    { driver: "Playwright", timeoutMs: undefined, expected: 40_000 },
    {
      driver: "Playwright",
      timeoutMs: 20_000,
      timeoutSource: "inferred" as const,
      expected: 40_000,
    },
    { driver: "Playwright", timeoutMs: 20_000, expected: 20_000 },
    { driver: "CDP", timeoutMs: undefined, expected: 20_000 },
    { driver: "CDP", timeoutMs: 20_000, expected: 20_000 },
  ])(
    "keeps the snapshot floor on $driver with timeout $timeoutMs and source $timeoutSource",
    async ({ driver, timeoutMs, timeoutSource, expected }) => {
      vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "plugin.browser.snapshot.min": 40_000 }));
      onTestFinished(() => void vi.unstubAllEnvs());
      const pw = createPwModule();
      let transport: number | undefined;
      await browserSnapshot(
        async (req) => {
          transport = req.timeoutMs;
          const response = await snapshot(req.query ?? {});
          expect(response.statusCode).toBe(200);
          return response.body;
        },
        {
          format: "ai",
          interactive: true,
          refs: driver === "CDP" ? "role" : "aria",
          timeoutMs,
          timeoutSource,
        },
      );
      const captured = driver === "CDP" ? cdp.snapshotRoleViaCdp : pw.snapshotRoleViaPlaywright;
      expect(captured).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: expected }));
      expect(transport).toBe(20_000);
    },
  );

  it("uses CDP first for unscoped managed role snapshots and publishes its refs", async () => {
    const pw = createPwModule();
    const response = await snapshot({
      format: "ai",
      maxChars: 123,
      limit: 3,
      depth: 2,
      timeoutMs: 3_000_000_000,
    });

    expectResponseContaining(response, { snapshot: expect.stringContaining("private") });
    expect(pw.snapshotRoleViaPlaywright).not.toHaveBeenCalled();
    expect(cdp.snapshotRoleViaCdp).toHaveBeenCalledWith(
      expect.objectContaining({
        recurseIframes: false,
        maxChars: 123,
        limit: 3,
        timeoutMs: 2_147_483_647,
        options: { interactive: undefined, compact: undefined, maxDepth: 2 },
        assignRef: expect.any(Function),
      }),
    );
    expect(pw.storeSnapshotRefsViaPlaywright).toHaveBeenCalledWith({
      ...target,
      cdpPolicy: { allowPrivateNetwork: true, allowedHostnames: ["127.0.0.1"] },
      expectedDocumentIdentity: "pw:test-document",
      refs: { e1: { role: "link", name: "private" } },
      signal: expect.any(AbortSignal),
      deadlineMs: expect.any(Number),
    });
  });

  it.each(["CDP fallback", "ARIA-first"])("uses Playwright for %s", async (mode) => {
    const fallback = mode === "CDP fallback";
    if (fallback) {
      cdp.snapshotRoleViaCdp.mockRejectedValueOnce(new Error("cdp unavailable"));
    }
    const pw = createPwModule();
    const response = await snapshot({ ...roleQuery, ...(fallback ? {} : { refs: "aria" }) });
    expectResponseContaining(response, { snapshot: expect.stringContaining("Playwright") });
    expect(pw.snapshotRoleViaPlaywright).toHaveBeenCalledTimes(1);
    expect(cdp.snapshotRoleViaCdp).toHaveBeenCalledTimes(fallback ? 1 : 0);
  });

  it.each([
    ["native AI", true, { format: "ai" }, true],
    ["recursive CDP", false, { format: "ai" }, true],
    ["main-frame ARIA", true, { format: "aria" }, false],
    ["scoped frame with a changing sibling", true, { format: "ai", frame: "#selected" }, false],
    ["changed main-frame loader", false, roleQuery, true],
  ])(
    "validates only captured documents for %s snapshots",
    async (_label, usePlaywright, query, reject) => {
      const identities = vi
        .fn()
        .mockResolvedValueOnce({
          mainFrame: "main",
          frameTree: "before-child-navigation",
          url: "https://example.com",
        })
        .mockResolvedValue({
          mainFrame: _label === "changed main-frame loader" ? "changed" : "main",
          frameTree: "after-child-navigation",
          url: "https://example.com",
        });
      if (usePlaywright) {
        createPwModule({ getDocumentIdentitiesViaPlaywright: identities });
      } else {
        cdp.getDocumentIdentitiesViaCdp.mockImplementation(identities);
      }
      const response = await snapshot(query);
      expect(response.statusCode).toBe(reject ? 400 : 200);
      if (reject) {
        expect(response.body).toEqual({ error: changed });
      }
    },
  );

  it.each([
    [
      "the default cap for invalid numeric query tokens",
      { refs: "role", limit: "0x10", maxChars: "1.5", depth: "1e0", timeoutMs: "1000ms" },
      { maxChars: 40_000 },
    ],
    ["an explicit zero cap", { maxChars: "0" }, {}],
    ["an explicit node cap", { limit: "3" }, { maxChars: 40_000, limit: 3 }],
  ])("forwards %s to Playwright AI snapshots", async (_name, query, expected) => {
    const { snapshotRoleViaPlaywright } = createPwModule();
    const response = await snapshot(query);

    expect(response.statusCode).toBe(200);
    expect(snapshotRoleViaPlaywright).toHaveBeenCalledWith({
      ...target,
      cdpPolicy: { allowPrivateNetwork: true, allowedHostnames: ["127.0.0.1"] },
      refsMode: "aria",
      signal: expect.any(AbortSignal),
      ssrfPolicy: { dangerouslyAllowPrivateNetwork: false },
      timeoutMs: undefined,
      urls: undefined,
      delta: undefined,
      assignRef: expect.any(Function),
      ...expected,
    });
  });

  it("surfaces pending dialog state without reading the blocked page", async () => {
    const { snapshotRoleViaPlaywright } = createPwModule({
      getObservedBrowserStateViaPlaywright: vi.fn(async () =>
        dialogState([{ id: "d1", message: "Continue?" }]),
      ),
    });
    const response = await snapshot({ format: "ai" });

    expectResponseContaining(response, {
      blockedByDialog: true,
      snapshot: "",
      browserState: {
        dialogs: { pending: [expect.objectContaining({ id: "d1", message: "Continue?" })] },
      },
    });
    expect(snapshotRoleViaPlaywright).not.toHaveBeenCalled();
  });

  it("refuses content when no stable document identity is available", async () => {
    cdp.getDocumentIdentitiesViaCdp.mockResolvedValue({});
    const response = await snapshot(roleQuery);
    expectResponse(
      response,
      { error: "Could not identify the current browser document; retry." },
      400,
    );
    expect(cdp.snapshotRoleViaCdp).not.toHaveBeenCalled();
  });

  it("reuses same-document delta keys across request contexts in one browser runtime", async () => {
    const state = snapshotState();
    const query = { ...roleQuery, urls: "1" };
    const first = await snapshot(query, snapshotRoute(state));
    const second = await snapshot(query, snapshotRoute(state));
    expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
    expect(cdp.getDocumentIdentitiesViaCdp).toHaveBeenCalledWith(
      expect.objectContaining({ wsUrl: "ws://127.0.0.1/devtools/page/7", lookup: tabLookup }),
    );
    expect(cdp.snapshotRoleViaCdp.mock.calls[1]?.[0]).toMatchObject({
      urls: true,
      delta: { mode: "role", previousKeys: expect.any(Set) },
    });
  });
});

async function captureRelay(captureOperationTarget: () => (() => string) | undefined) {
  const relays = new Map([["chrome", { bridge: { captureOperationTarget } }]]);
  const ctx = { state: () => state } as unknown as BrowserRouteContext;
  const state = { extensionRelays: relays, profiles: new Map([["chrome", {}]]) };
  const resolveRelayTarget = await captureBrowserOperationTarget({
    ctx,
    profileName: "chrome",
    targetId: "old-123",
  });
  const outcome = (operationTargetId: string) =>
    resolveOperationTargetOutcome({
      actedOnTargetId: "old-123",
      operationTargetId,
      resolveRelayTarget,
    });
  return { relays, resolveRelayTarget, outcome };
}

describe("captureBrowserOperationTarget", () => {
  it("fails closed when a registered relay cannot capture the acted-on target", async () => {
    const { resolveRelayTarget, outcome } = await captureRelay(() => undefined);

    expect(typeof resolveRelayTarget).toBe("function");
    expect(await outcome("unrelated-999")).toBe("old-123");
  });

  it("rejects a replacement relay even when it reports the same profile and target", async () => {
    const { relays, resolveRelayTarget, outcome } = await captureRelay(
      () => () => "replacement-456",
    );

    expect(await outcome("old-123")).toBe("replacement-456");
    relays.set("chrome", {
      bridge: { captureOperationTarget: () => () => "unrelated-999" },
    });
    expect(await resolveRelayTarget?.()).toBeUndefined();
    expect(await outcome("unrelated-999")).toBe("old-123");
  });
});

async function screenshot(body: Record<string, unknown> = {}) {
  const { app, postHandlers } = createBrowserRouteApp();
  registerBrowserAgentSnapshotRoutes(app, {
    state: () => ({ resolved: { extraArgs: [] }, profiles: browserRuntime.profiles }),
  } as never);
  return await runRoute(postHandlers.get("/screenshot"), { body: { type: "png", ...body } });
}

describe("browser agent snapshot timeout routing", () => {
  beforeEach(() => {
    pwMocks.screenshot = true;
    cdp.captureScreenshot.mockReset();
    routeState.profileCtx.profile.driver = "openclaw";
    routeState.profileCtx.profile.headless = false;
    browserRuntime.profiles.clear();
    pwMocks.connected = false;
    pwMocks.takeScreenshotViaPlaywright.mockClear();
  });

  it("uses the existing Playwright viewport owner even when the tab has a CDP URL", async () => {
    pwMocks.connected = true;
    cdp.captureScreenshot.mockRejectedValueOnce(new Error("fresh CDP loses the viewport"));
    const response = await screenshot({ timeoutMs: 4321 });
    expect(response.statusCode).toBe(200);
    expect(pwMocks.takeScreenshotViaPlaywright).toHaveBeenCalledWith(
      expect.objectContaining({
        cdpUrl: "http://127.0.0.1:18800",
        targetId: "tab-1",
        timeoutMs: 4321,
      }),
    );
    expect(cdp.captureScreenshot).not.toHaveBeenCalled();
  });

  it.each([
    { name: "headed launched browser", running: { headless: false, headlessSource: "request" } },
    { name: "observed headed external browser", running: null },
  ])("passes the actual launch mode for $name", async ({ running }) => {
    routeState.profileCtx.profile.headless = true;
    browserRuntime.profiles.set(routeState.profileCtx.profile.name, {
      running,
      ...(running === null
        ? {
            externalBrowserMode: {
              browserWebSocketUrl: "ws://127.0.0.1:18800/devtools/browser/test-browser",
              headless: Promise.resolve(false),
            },
          }
        : {}),
    });
    cdp.captureScreenshot.mockResolvedValueOnce({ buffer: Buffer.from("png") });
    const response = await screenshot();
    expect(response.statusCode).toBe(200);
    expect(cdp.captureScreenshot).toHaveBeenCalledWith(
      expect.objectContaining({ headless: false }),
    );
    pwMocks.connected = true;
    expect((await screenshot()).statusCode).toBe(200);
    expect(pwMocks.takeScreenshotViaPlaywright).toHaveBeenCalledWith(
      expect.objectContaining({ headless: false }),
    );
  });

  it("passes headed mode for an extension relay profile, whose launch mode is never observed", async () => {
    routeState.profileCtx.profile.driver = "extension";
    routeState.profileCtx.profile.headless = false;
    browserRuntime.profiles.set(routeState.profileCtx.profile.name, { running: null });
    cdp.captureScreenshot.mockResolvedValueOnce({ buffer: Buffer.from("png") });
    expect((await screenshot()).statusCode).toBe(200);
    expect(cdp.captureScreenshot).toHaveBeenCalledWith(
      expect.objectContaining({ headless: false }),
    );
    pwMocks.connected = true;
    expect((await screenshot()).statusCode).toBe(200);
    expect(pwMocks.takeScreenshotViaPlaywright).toHaveBeenCalledWith(
      expect.objectContaining({ headless: false }),
    );
  });

  it("keeps an unobserved non-extension profile unresolved so headless captures still activate", async () => {
    routeState.profileCtx.profile.driver = "openclaw";
    routeState.profileCtx.profile.headless = false;
    browserRuntime.profiles.set(routeState.profileCtx.profile.name, { running: null });
    cdp.captureScreenshot.mockResolvedValueOnce({ buffer: Buffer.from("png") });
    expect((await screenshot()).statusCode).toBe(200);
    const capture = cdp.captureScreenshot.mock.calls[0]?.[0] as { headless?: boolean } | undefined;
    expect(capture?.headless).toBeUndefined();
  });

  it("rejects loose screenshot timeoutMs values before dispatching", async () => {
    const response = await screenshot({ timeoutMs: "1e3" });
    expect(response.statusCode).toBe(400);
    expect(response.body).toEqual({ error: "timeoutMs must be a positive integer." });
    expect(cdp.captureScreenshot).not.toHaveBeenCalled();
  });
});
