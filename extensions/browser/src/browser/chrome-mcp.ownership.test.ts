import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSessionStub,
  pagesResult,
  resetChromeMcpSessionsForTest,
  setChromeMcpSessionFactoryForTest,
  textResult,
  type ToolCall,
} from "./chrome-mcp.test-support.js";

const { fetchJsonMock, fetchOkMock, withCdpSocketMock } = vi.hoisted(() => ({
  fetchJsonMock: vi.fn(),
  fetchOkMock: vi.fn(),
  withCdpSocketMock: vi.fn(),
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
    withCdpSocket: withCdpSocketMock,
    resolveCdpTabOwnershipContext: async (
      params: Parameters<typeof actual.resolveCdpTabOwnershipContext>[0],
    ) => ({
      ownership: {
        status: "durable" as const,
        nativeTargetId: params.nativeTargetId,
        profileFingerprint: "sha256:fixture-profile",
        browserInstanceFingerprint: "sha256:fixture-browser",
      },
      browserWebSocketUrl: "ws://127.0.0.1:9222/devtools/browser/fixture-id",
    }),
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

import {
  listChromeMcpTabs,
  openChromeMcpTab,
  resolveChromeMcpDurableTargetHandles,
} from "./chrome-mcp.js";
import { BrowserCdpEndpointBlockedError } from "./errors.js";

type FakePage = {
  id: number;
  nativeTargetId: string;
  url: string;
};

const existingPage = { id: 1, nativeTargetId: "NATIVE-EXISTING", url: "about:blank" };
const cdpProfile = { cdpUrl: "http://127.0.0.1:9222" };

function createMarkerSession(options: { existingPage?: boolean; navigateError?: Error } = {}) {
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
  return { callTool, pages, events };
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

  it("resolves durable opaque handles by verified browser and native target identity without matching URL", async () => {
    const pageGlobals = new Map<string, Record<string, string>>([
      ["NATIVE-A", {}],
      ["NATIVE-B", {}],
    ]);
    const pages: FakePage[] = [
      { id: 1, nativeTargetId: "NATIVE-A", url: "https://same.example/" },
      { id: 2, nativeTargetId: "NATIVE-B", url: "https://same.example/" },
    ];
    const callTool = vi.fn(async (call: ToolCall) => {
      if (call.name === "list_pages") {
        return pagesResult(pages);
      }
      if (call.name === "evaluate_script") {
        const page = pages.find((entry) => entry.id === call.arguments?.pageId);
        const store = page ? (pageGlobals.get(page.nativeTargetId) ?? {}) : {};
        return textResult("```json\n" + JSON.stringify(store) + "\n```");
      }
      throw new Error(`unexpected tool: ${call.name}`);
    });
    const session = createSessionStub(callTool, 123);
    setChromeMcpSessionFactoryForTest(() => session);

    const detached: string[] = [];
    withCdpSocketMock.mockImplementationOnce(
      async (
        _wsUrl: string,
        fn: (
          send: (m: string, p?: Record<string, unknown>, s?: string) => Promise<unknown>,
        ) => Promise<unknown>,
      ) =>
        await fn(async (method, params, sessionId) => {
          if (method === "Target.getTargets") {
            return {
              targetInfos: pages.map((page) => ({ targetId: page.nativeTargetId, type: "page" })),
            };
          }
          if (method === "Target.attachToTarget") {
            return { sessionId: `sess:${String(params?.targetId)}` };
          }
          if (method === "Runtime.evaluate") {
            const targetId = String(sessionId ?? "").replace(/^sess:/, "");
            const expr = String(params?.expression ?? "");
            const setMatch = /defineProperty\(globalThis, "([^"]+)", \{ value: "([^"]+)"/.exec(
              expr,
            );
            const setKey = setMatch?.[1];
            const setValue = setMatch?.[2];
            if (setKey && setValue !== undefined) {
              pageGlobals.get(targetId)![setKey] = setValue;
            }
            const delMatch = /delete globalThis\["([^"]+)"\]/.exec(expr);
            const delKey = delMatch?.[1];
            if (delKey) {
              delete pageGlobals.get(targetId)![delKey];
            }
            return { result: { value: true } };
          }
          if (method === "Target.detachFromTarget") {
            detached.push(String(params?.sessionId));
            return {};
          }
          return {};
        }),
    );

    const tabs = await listChromeMcpTabs("chrome-live", cdpProfile);
    const resolved = await resolveChromeMcpDurableTargetHandles({
      profileName: "chrome-live",
      profileOptions: cdpProfile,
      tabs,
      durableRecords: [
        {
          nativeTargetId: "NATIVE-A",
          profileFingerprint: "sha256:fixture-profile",
          browserInstanceFingerprint: "sha256:fixture-browser",
        },
        {
          nativeTargetId: "NATIVE-B",
          profileFingerprint: "sha256:fixture-profile",
          browserInstanceFingerprint: "sha256:other-browser",
        },
      ],
      options: { cdpPolicy: {} },
    });

    expect(resolved.resolved).toBe(true);
    expect(resolved.handlesByNativeTargetId.get("NATIVE-A")).toBe(tabs[0]?.targetId);
    expect(resolved.handlesByNativeTargetId.has("NATIVE-B")).toBe(false);
    expect(pageGlobals.get("NATIVE-A")).toEqual({});
    expect(detached).toEqual(["sess:NATIVE-A"]);
  });

  it("bounds durable handle probe commands with operation abort scope and commandTimeoutMs", async () => {
    const pages: FakePage[] = [{ id: 1, nativeTargetId: "NATIVE-A", url: "https://example.com/a" }];
    const callTool = vi.fn(async (call: ToolCall) => {
      if (call.name === "list_pages") {
        return pagesResult(pages);
      }
      return textResult("{}");
    });
    setChromeMcpSessionFactoryForTest(() => createSessionStub(callTool, 123));

    let capturedOpts: Record<string, unknown> | undefined;
    const controller = new AbortController();
    withCdpSocketMock.mockImplementationOnce(
      async (_wsUrl: string, _fn: unknown, opts?: Record<string, unknown>) => {
        capturedOpts = opts;
        controller.abort(new Error("caller aborted probe"));
        throw controller.signal.reason;
      },
    );

    const tabs = await listChromeMcpTabs("chrome-live", cdpProfile);
    await expect(
      resolveChromeMcpDurableTargetHandles({
        profileName: "chrome-live",
        profileOptions: cdpProfile,
        tabs,
        durableRecords: [
          {
            nativeTargetId: "NATIVE-A",
            profileFingerprint: "sha256:fixture-profile",
            browserInstanceFingerprint: "sha256:fixture-browser",
          },
        ],
        options: { cdpPolicy: {}, timeoutMs: 1234, signal: controller.signal },
      }),
    ).rejects.toThrow("caller aborted probe");

    expect(capturedOpts).toMatchObject({
      handshakeTimeoutMs: 1234,
      commandTimeoutMs: 1234,
      abortScope: "operation",
      signal: controller.signal,
    });
  });
});
