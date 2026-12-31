import { SdkError, SdkErrorCode } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSessionStub,
  pagesResult,
  resetChromeMcpSessionsForTest,
  setChromeMcpSessionFactoryForTest,
  textResult,
  type ToolCall,
} from "./chrome-mcp.test-support.js";

const { fetchJsonMock, fetchOkMock } = vi.hoisted(() => ({
  fetchJsonMock: vi.fn(),
  fetchOkMock: vi.fn(),
}));

vi.mock("./chrome-mcp-connect.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chrome-mcp-connect.js")>();
  return { ...actual, createChromeMcpSession: vi.fn(actual.createChromeMcpSession) };
});

vi.mock("./cdp.helpers.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./cdp.helpers.js")>();
  return {
    ...actual,
    fetchJson: fetchJsonMock,
    fetchOk: fetchOkMock,
    resolveCdpTabOwnership: async (params: Parameters<typeof actual.resolveCdpTabOwnership>[0]) => {
      const version = (await fetchJsonMock(
        `${actual.normalizeCdpHttpBaseForJsonEndpoints(params.cdpUrl)}/json/version`,
        params.timeoutMs,
        { signal: params.signal },
        params.ssrfPolicy,
      )) as { webSocketDebuggerUrl?: unknown };
      if (
        typeof version.webSocketDebuggerUrl !== "string" ||
        !/\/devtools\/browser\/[^/?#]+/i.test(new URL(version.webSocketDebuggerUrl).pathname)
      ) {
        return { status: "non-durable", reason: "browser-identity-unavailable" };
      }
      return {
        status: "durable",
        nativeTargetId: params.nativeTargetId,
        profileFingerprint: "sha256:fixture-profile",
        browserInstanceFingerprint: "sha256:fixture-browser",
      };
    },
  };
});

import { openChromeMcpTab } from "./chrome-mcp.js";
import { BrowserCdpEndpointBlockedError } from "./errors.js";

type FakePage = {
  id: number;
  nativeTargetId: string;
  url: string;
};

const existingPage = { id: 1, nativeTargetId: "NATIVE-EXISTING", url: "about:blank" };
const cdpProfile = { cdpUrl: "http://127.0.0.1:9222" };

function createMarkerSession(
  options: { existingPage?: boolean; navigateError?: Error; createError?: Error } = {},
) {
  const pages: FakePage[] = options.existingPage === false ? [] : [{ ...existingPage }];
  const events: string[] = [];
  const readUrl = (value: unknown) => (typeof value === "string" ? value : "");
  const callTool = vi.fn(async (call: ToolCall) => {
    if (call.name === "new_page") {
      const url = readUrl(call.arguments?.url);
      const page = {
        id: pages.length + 1,
        nativeTargetId: `NATIVE-${pages.length + 1}`,
        url,
      };
      pages.push(page);
      events.push(`new:${url}`);
      if (options.createError) {
        throw options.createError;
      }
      return pagesResult([{ id: page.id, url: page.url, selected: true }]);
    }
    if (call.name === "navigate_page") {
      if (options.navigateError) {
        throw options.navigateError;
      }
      const page = pages.find((candidate) => candidate.id === call.arguments?.pageId);
      if (!page) {
        throw new Error("unknown page");
      }
      events.push(`navigate:${page.url}`);
      page.url = readUrl(call.arguments?.url);
      return textResult("navigated");
    }
    if (call.name === "list_pages") {
      return pagesResult(pages.map((page) => ({ id: page.id, url: page.url })));
    }
    if (call.name === "close_page") {
      const pageIndex = pages.findIndex((candidate) => candidate.id === call.arguments?.pageId);
      if (pageIndex < 0) {
        throw new Error("unknown page");
      }
      const [closed] = pages.splice(pageIndex, 1);
      events.push(`close:${closed?.url ?? ""}`);
      return textResult("closed");
    }
    throw new Error(`unexpected tool ${call.name}`);
  });
  const session = createSessionStub(callTool, 123);
  setChromeMcpSessionFactoryForTest(() => session);
  return { callTool, pages, events, session };
}

function mockMarkerLookup(
  pages: FakePage[],
  webSocketDebuggerUrl = "ws://127.0.0.1:9222/devtools/browser/BROWSER-ONE",
) {
  fetchJsonMock.mockImplementation(async (url: string) =>
    url.includes("/json/list")
      ? pages.map((page) => ({ id: page.nativeTargetId, url: page.url, type: "page" }))
      : { webSocketDebuggerUrl },
  );
}

function mockNativeClose(pages: FakePage[]) {
  fetchOkMock.mockImplementationOnce(async (url: string) => {
    const nativeTargetId = decodeURIComponent(url.split("/").at(-1) ?? "");
    const index = pages.findIndex((page) => page.nativeTargetId === nativeTargetId);
    if (index >= 0) {
      pages.splice(index, 1);
    }
  });
}

describe("Chrome MCP durable tab ownership", () => {
  beforeEach(async () => {
    await resetChromeMcpSessionsForTest();
    fetchJsonMock.mockReset();
    fetchOkMock.mockReset().mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await resetChromeMcpSessionsForTest();
    vi.restoreAllMocks();
  });

  it("serializes duplicate-destination opens while preserving unique marker mapping", async () => {
    const { callTool, pages } = createMarkerSession();
    mockMarkerLookup(pages);

    const [first, second] = await Promise.all([
      openChromeMcpTab("chrome-live", "https://example.com/same", cdpProfile, { cdpPolicy: {} }),
      openChromeMcpTab("chrome-live", "https://example.com/same", cdpProfile, { cdpPolicy: {} }),
    ]);

    expect(first.ownership).toMatchObject({ nativeTargetId: "NATIVE-2" });
    expect(second.ownership).toMatchObject({ nativeTargetId: "NATIVE-3" });
    const calls = callTool.mock.calls;
    const markerUrls = calls
      .filter(([call]) => call.name === "new_page")
      .map(([call]) => call.arguments?.url);
    expect(new Set(markerUrls).size).toBe(2);
  });

  it("threads CDP policy, signal, and remote HTTP timeout through marker capture", async () => {
    const { pages } = createMarkerSession();
    mockMarkerLookup(pages, "wss://browser.example/devtools/browser/BROWSER-ONE");
    const controller = new AbortController();
    const cdpPolicy = {
      dangerouslyAllowPrivateNetwork: false,
      allowedHostnames: ["browser.example"],
    };
    const operationOptions = {
      signal: controller.signal,
      cdpPolicy,
      cdpTimeouts: { httpTimeoutMs: 4321, handshakeTimeoutMs: 8765 },
    };

    await openChromeMcpTab(
      "chrome-live",
      "https://example.com",
      { cdpUrl: "https://browser.example" },
      operationOptions,
    );

    const ownershipFetches = fetchJsonMock.mock.calls.filter(([url]) =>
      /\/json\/(?:list|version)/.test(String(url)),
    );
    expect(ownershipFetches).toEqual([
      ["https://browser.example/json/list", 4321, { signal: controller.signal }, cdpPolicy],
      ["https://browser.example/json/version", 4321, { signal: controller.signal }, cdpPolicy],
    ]);
  });

  it.each(["abort", "strict policy"])("propagates %s from marker lookup", async (failure) => {
    const { pages, events } = createMarkerSession();
    const controller = new AbortController();
    const error =
      failure === "abort"
        ? new Error("marker lookup aborted")
        : new BrowserCdpEndpointBlockedError({
            cause: new Error("strict SSRF policy rejected endpoint"),
          });
    fetchJsonMock.mockReset().mockImplementationOnce(async () => {
      if (failure === "abort") {
        controller.abort(error);
      }
      throw error;
    });
    await expect(
      openChromeMcpTab(
        "chrome-live",
        "about:blank",
        {
          cdpUrl: failure === "abort" ? cdpProfile.cdpUrl : "http://10.0.0.1:9222",
        },
        { signal: controller.signal, cdpPolicy: {} },
      ),
    ).rejects.toBe(error);
    expect(pages).toEqual([existingPage]);
    if (failure === "abort") {
      expect(events.at(-1)).toMatch(/^close:about:blank#openclaw-/);
    }
  });

  it.each([false, true])(
    "closes only a unique marker when the creation receipt is lost (duplicate: %s)",
    async (duplicate) => {
      const createError = new Error("new_page transport timeout");
      const { pages } = createMarkerSession({ createError });
      mockMarkerLookup(pages);
      if (duplicate) {
        fetchJsonMock.mockImplementationOnce(() => [
          { id: "NATIVE-2", url: pages[1]?.url },
          { id: "UNRELATED", url: pages[1]?.url },
        ]);
      }
      mockNativeClose(pages);
      await expect(
        openChromeMcpTab("chrome-live", "about:blank", cdpProfile, { cdpPolicy: {} }),
      ).rejects.toBe(createError);
      if (duplicate) {
        expect(fetchOkMock).not.toHaveBeenCalled();
      } else {
        expect(pages).toEqual([existingPage]);
      }
    },
  );

  it.for([
    { budget: "open", duplicate: false },
    { budget: "open", duplicate: true },
    { budget: "request", duplicate: false },
    { budget: "request", duplicate: true },
  ])(
    "recovers only a unique auto-connected marker after $budget timeout (duplicate: $duplicate)",
    async ({ budget, duplicate }, { onTestFinished }) => {
      if (budget === "request") {
        vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "plugin.browser.mcp.request": 750 }));
        onTestFinished(() => {
          vi.unstubAllEnvs();
        });
      }
      const { pages, events, callTool } = createMarkerSession({
        createError: new SdkError(SdkErrorCode.RequestTimeout, "Request timed out"),
      });
      const handle = callTool.getMockImplementation();
      if (!handle) {
        throw new Error("Expected MCP fixture");
      }
      callTool.mockImplementation(async (call) => {
        if (duplicate && call.name === "list_pages" && pages.length > 1) {
          pages.push({ id: 3, nativeTargetId: "UNRELATED", url: pages[1]!.url });
        }
        return handle(call);
      });
      await expect(
        openChromeMcpTab("chrome-live", "https://example.test/", undefined, {
          timeoutMs: budget === "open" ? 750 : undefined,
          cdpPolicy: {},
        }),
      ).rejects.toThrow(/timed out/i);
      expect(events[0]).toMatch(/^new:about:blank#openclaw-/);
      expect(events.filter((event) => event.startsWith("close:"))).toHaveLength(duplicate ? 0 : 1);
      expect(pages).toHaveLength(duplicate ? 3 : 1);
      expect(pages[0]).toEqual(existingPage);
      expect(fetchOkMock).not.toHaveBeenCalled();
    },
  );

  it.for([
    { tabMs: 750, requestMs: undefined, expected: 750 },
    { tabMs: 30_000, requestMs: 1_000, expected: 1_000 },
  ])(
    "reports the timeout at $expected ms while marker recovery holds the lease",
    async ({ tabMs, requestMs, expected }, { onTestFinished }) => {
      vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "plugin.browser.mcp.request": requestMs }));
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      vi.useFakeTimers();
      const { pages, callTool, session } = createMarkerSession({
        createError: new SdkError(SdkErrorCode.RequestTimeout, "Request timed out"),
      });
      const retire = vi.spyOn(session, "closeTransport");
      const receipt = Promise.withResolvers<void>();
      const list = Promise.withResolvers<void>();
      const handle = callTool.getMockImplementation();
      if (!handle) {
        throw new Error("Expected MCP fixture");
      }
      callTool.mockImplementation(async (call) => {
        if (call.name === "new_page") {
          await receipt.promise;
        }
        if (call.name === "list_pages" && pages.length > 1) {
          await list.promise;
        }
        return handle(call);
      });
      const settled = vi.fn();
      const result = openChromeMcpTab("chrome-live", "https://example.test/", undefined, {
        timeoutMs: tabMs,
        cdpPolicy: {},
      }).catch(settled);
      try {
        await vi.advanceTimersByTimeAsync(expected - 1);
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        receipt.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(pages).toHaveLength(2);
        expect(retire).not.toHaveBeenCalled();
        expect(settled).toHaveBeenCalledWith(
          expect.objectContaining({ message: expect.stringMatching(/timed out/i) }),
        );
      } finally {
        receipt.resolve();
        list.resolve();
        await vi.advanceTimersByTimeAsync(0);
        await result;
        vi.useRealTimers();
      }
      expect(retire).toHaveBeenCalledTimes(1);
      expect(settled).toHaveBeenCalledTimes(1);
      expect(callTool.mock.calls.map(([call]) => call.name)).toEqual([
        "list_pages",
        "new_page",
        "list_pages",
        "close_page",
      ]);
      expect(pages).toEqual([existingPage]);
    },
  );

  it("rejects an empty auto-connected browser before creating a page", async () => {
    const { callTool, pages } = createMarkerSession({ existingPage: false });

    await expect(
      openChromeMcpTab("chrome-live", "about:blank", undefined, { cdpPolicy: {} }),
    ).rejects.toThrow("without an explicit CDP endpoint");
    expect(pages).toEqual([]);
    expect(callTool.mock.calls.map(([call]) => call.name)).toEqual(["list_pages"]);
  });

  it("rejects and closes a first page without durable browser ownership", async () => {
    const { pages } = createMarkerSession({ existingPage: false });
    mockMarkerLookup(pages, "ws://127.0.0.1:9222/devtools/page/NATIVE-1");
    mockNativeClose(pages);

    await expect(
      openChromeMcpTab("chrome-live", "about:blank", cdpProfile, { cdpPolicy: {} }),
    ).rejects.toThrow("without durable CDP ownership");
    expect(pages).toEqual([]);
  });

  it.each([
    ["HTTP", "--browserUrl", "http://127.0.0.1:9222"],
    ["WebSocket", "--wsEndpoint", "ws://127.0.0.1:9222/devtools/browser/BROWSER-ONE"],
  ])(
    "closes a failed first-page marker through its captured native target using %s mcpArgs override",
    async (_label, flag, endpoint) => {
      const navigateError = new Error("navigation failed");
      const { callTool, pages } = createMarkerSession({ existingPage: false, navigateError });
      mockMarkerLookup(pages);
      mockNativeClose(pages);

      const profile = { cdpUrl: "http://127.0.0.1:9333", mcpArgs: [flag, endpoint] };
      await expect(
        openChromeMcpTab("chrome-live", "https://example.com", profile, { cdpPolicy: {} }),
      ).rejects.toBe(navigateError);
      expect(pages).toEqual([]);
      expect(fetchJsonMock.mock.calls.map(([url]) => url)).toEqual([
        "http://127.0.0.1:9222/json/list",
        "http://127.0.0.1:9222/json/version",
      ]);
      expect(fetchOkMock).toHaveBeenCalledWith(
        "http://127.0.0.1:9222/json/close/NATIVE-1",
        undefined,
        undefined,
        {},
      );
      const calls = callTool.mock.calls;
      expect(calls.map(([call]) => call.name)).not.toContain("close_page");
    },
  );

  it.each(["target-marker-lookup-failed", "target-marker-not-unique"])(
    "returns non-durable ownership for %s",
    async (reason) => {
      const { pages } = createMarkerSession();
      if (reason === "target-marker-not-unique") {
        mockMarkerLookup(pages);
      }
      fetchJsonMock.mockImplementationOnce(async () =>
        reason === "target-marker-lookup-failed"
          ? [null, undefined, "not-a-target"]
          : ["NATIVE-A", "NATIVE-B"].map((id) => ({ id, type: "page", url: pages.at(-1)?.url })),
      );
      const opened = await openChromeMcpTab(
        "chrome-live",
        "https://example.com/final",
        cdpProfile,
        {
          cdpPolicy: {},
        },
      );
      expect(opened.ownership).toEqual({ status: "non-durable", reason });
    },
  );
});
