import { SdkError, SdkErrorCode } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import "../test-support/browser-security.mock.js";
import { focusChromeMcpTab } from "./chrome-mcp-actions.js";
import { listChromeMcpTabs } from "./chrome-mcp-tabs.js";
import {
  createPageSession,
  installChromeMcpSessionTestHooks,
  pagesResult,
  setChromeMcpSessionFactoryForTest,
  textResult,
} from "./chrome-mcp.test-support.js";
import { browserOpenTab } from "./client.js";
import * as navigation from "./navigation-guard.js";
import { createRouteFixture } from "./routes/request.test-support.js";
import { registerBrowserTabRoutes } from "./routes/tabs.js";
import { createBrowserRouteContext } from "./server-context.js";
import { makeBrowserServerState } from "./server-context.test-harness.js";

vi.mock("./chrome-mcp-connect.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chrome-mcp-connect.js")>();
  return { ...actual, createChromeMcpSession: vi.fn(actual.createChromeMcpSession) };
});

const url = "https://example.test/";
function setup(onNewPage?: () => void, onConnect?: () => void) {
  const pages = [{ id: 1, url: "about:blank" }];
  const session = createPageSession({
    pages,
    onTool: {
      new_page: () => {
        pages.push({ id: 2, url: "about:blank" });
        onNewPage?.();
        return pagesResult([{ id: 2, url: "about:blank", selected: true }]);
      },
      navigate_page: () => {
        pages[1]!.url = url;
        return textResult("navigated");
      },
      close_page: () => {
        pages.pop();
        return textResult("closed");
      },
    },
  });
  setChromeMcpSessionFactoryForTest(() => {
    onConnect?.();
    return session;
  });
  const state = makeBrowserServerState({
    resolvedOverrides: {
      defaultProfile: "mcp",
      profiles: { mcp: { driver: "existing-session", color: "#0066CC" } },
    },
  });
  const routes = createRouteFixture();
  registerBrowserTabRoutes(routes.app, createBrowserRouteContext({ getState: () => state }));
  const open = (timeoutMs?: number) =>
    browserOpenTab(
      async (req) => {
        const res = await routes.request("post", req.path, { body: req.body, signal: req.signal });
        if (res.statusCode !== 200) {
          throw new Error(JSON.stringify(res.body));
        }
        return res.body;
      },
      url,
      { timeoutMs },
    );
  const callTool = vi.spyOn(session.client, "callTool");
  const transport = callTool.getMockImplementation();
  if (!transport) {
    throw new Error("Missing MCP transport");
  }
  return { open, routes, callTool, transport, pages, session };
}

describe("Chrome MCP open-tab budgets", () => {
  installChromeMcpSessionTestHooks();

  it.each([
    {
      budgets: {},
      expected: [
        [5_000, 60_000],
        [20_000, 25_000],
      ],
      lists: [undefined, 5_000, 25_000],
    },
    {
      budgets: { tab: 90_000, create: 10_000, nav: 35_000 },
      expected: [
        [10_000, 60_000],
        [35_000, 40_000],
      ],
      lists: [undefined, 10_000, 40_000],
    },
    {
      budgets: { tab: 750, create: 10_000, nav: 35_000 },
      expected: [
        [750, 750],
        [750, 5_750],
      ],
      lists: [undefined, 750, 5_750],
    },
    {
      budgets: { tab: 90_000, create: 10_000, nav: 35_000 },
      caller: 2_000,
      expected: [
        [2_000, 2_000],
        [2_000, 7_000],
      ],
      lists: [undefined, 2_000, 7_000],
    },
    {
      budgets: { tab: 90_000 },
      expected: [
        [90_000, 90_000],
        [90_000, 95_000],
      ],
      lists: [undefined, 90_000, 95_000],
    },
    {
      budgets: { tab: 30_000, create: 5_000, nav: 5_000, request: 1_000 },
      expected: [
        [1_000, 1_000],
        [1_000, 1_000],
      ],
      lists: [1_000, 1_000, 1_000],
    },
    {
      budgets: { create: 90_000, nav: 90_000, request: 60_000 },
      expected: [
        [60_000, 60_000],
        [60_000, 60_000],
      ],
      lists: [60_000, 60_000, 60_000],
    },
    {
      budgets: { create: 90_000, nav: 90_000 },
      expected: [
        [90_000, 95_000],
        [90_000, 95_000],
      ],
      lists: [undefined, 90_000, 95_000],
    },
    {
      budgets: { tab: 120_000, create: 5_000, nav: 5_000 },
      expected: [
        [5_000, 60_000],
        [5_000, 10_000],
      ],
      lists: [undefined, 5_000, 10_000],
    },
    {
      budgets: { tab: 120_000, create: 90_000, nav: 90_000, request: 110_000 },
      expected: [
        [90_000, 95_000],
        [90_000, 95_000],
      ],
      lists: [110_000, 90_000, 95_000],
    },
    {
      budgets: { tab: 120_000, create: 5_000, nav: 5_000, request: 90_000 },
      expected: [
        [5_000, 60_000],
        [5_000, 10_000],
      ],
      lists: [90_000, 5_000, 10_000],
    },
  ])(
    "sends the effective page, navigation and listing limits to MCP: %j",
    async ({ budgets, caller, expected, lists }) => {
      vi.useFakeTimers();
      vi.stubEnv(
        "OPENCLAW_TIMEOUTS",
        JSON.stringify({
          "plugin.browser.client.open-tab": budgets.tab,
          "plugin.browser.mcp.new-page": budgets.create,
          "plugin.browser.mcp.navigation": budgets.nav,
          "plugin.browser.mcp.request": budgets.request,
        }),
      );
      const { open, callTool } = setup();
      await expect(open(caller)).resolves.toMatchObject({ url, resolvedProfile: "mcp" });
      expect(
        callTool.mock.calls
          .filter(([call]) => call.name === "new_page" || call.name === "navigate_page")
          .map(([call, options]) => [call.arguments?.timeout, options?.timeout]),
      ).toEqual(expected);
      expect(
        callTool.mock.calls
          .filter(([call]) => call.name === "list_pages")
          .map(([, options]) => options?.timeout),
      ).toEqual(lists);
    },
  );

  it("caps the select request for an existing target with a longer operation timeout", async () => {
    vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "plugin.browser.mcp.request": 1_000 }));
    const { callTool } = setup();
    const [tab] = await listChromeMcpTabs("mcp");
    if (!tab) {
      throw new Error("Missing test tab");
    }
    callTool.mockResolvedValueOnce({ content: [] });
    await focusChromeMcpTab("mcp", tab.targetId, undefined, { timeoutMs: 5_000 });
    expect(callTool).toHaveBeenLastCalledWith(
      { name: "select_page", arguments: { pageId: 1, bringToFront: true } },
      { timeout: 1_000 },
    );
  });

  it.each([
    ["client", 0, undefined, 6_500],
    ["client", 3_000, undefined, 6_500],
    ["route", 3_000, undefined, 6_500],
    ["route", 3_000, 2_500, 2_500],
  ] as const)(
    "deducts elapsed time for %s including %i ms of connection setup",
    async (entry, connectMs, requestMs, navReceipt) => {
      vi.useFakeTimers();
      vi.stubEnv(
        "OPENCLAW_TIMEOUTS",
        JSON.stringify({
          "plugin.browser.client.open-tab": 10_000,
          "plugin.browser.mcp.request": requestMs,
        }),
      );
      const { open, routes, callTool, transport } = setup(
        () => vi.advanceTimersByTime(500),
        () => vi.advanceTimersByTime(connectMs),
      );
      callTool.mockImplementationOnce(async (request, options) => {
        expect(request.name).toBe("list_pages");
        vi.advanceTimersByTime(8_000 - connectMs);
        return transport(request, options);
      });
      if (entry === "client") {
        await expect(open(10_000)).resolves.toMatchObject({ url });
      } else {
        const response = await routes.request("post", "/tabs/open", {
          body: { url, label: "work" },
        });
        expect(response.body).toMatchObject({ url, label: "work", resolvedProfile: "mcp" });
      }
      expect(
        callTool.mock.calls
          .filter(([call]) => call.name === "new_page" || call.name === "navigate_page")
          .map(([call, options]) => [call.arguments?.timeout, options?.timeout]),
      ).toEqual([
        [2_000, 2_000],
        [1_500, navReceipt],
      ]);
    },
  );

  it.each([
    ["/tabs/open", { url }, "deadline"],
    ["/tabs/action", { action: "new" }, "deadline"],
    ["/tabs/open", { url }, "caller"],
  ] as const)("honors %s %j %s cancellation during attach", async (path, body, cause) => {
    vi.useFakeTimers();
    vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "plugin.browser.client.open-tab": 1_000 }));
    const caller = new AbortController();
    const { routes, callTool } = setup(undefined, () => {
      if (cause === "caller") {
        caller.abort(new Error("caller stopped"));
      } else {
        vi.advanceTimersByTime(1_001);
      }
    });
    const response = await routes.request("post", path, { body, signal: caller.signal });
    expect(response.statusCode).not.toBe(200);
    expect(response.body).toMatchObject({
      error: expect.stringMatching(cause === "caller" ? /caller stopped/i : /timed out/i),
    });
    expect(callTool.mock.calls.map(([call]) => call.name)).not.toContain("new_page");
  });

  it.each([
    ["navigate_page", "deadline", undefined, 1_000],
    ["list_pages", "deadline", undefined, 1_000],
    ["navigate_page", "caller", undefined, 1_000],
    ["navigate_page", "caller", 250, 250],
    ["navigate_page", "request", 250, 250],
    ["list_pages", "request", 250, 250],
  ] as const)(
    "closes the new tab before retiring the session on %s %s",
    async (phase, cause, requestMs, closeTimeout) => {
      vi.useFakeTimers();
      vi.stubEnv(
        "OPENCLAW_TIMEOUTS",
        JSON.stringify({
          "plugin.browser.client.open-tab": 1_000,
          "plugin.browser.mcp.request": requestMs,
        }),
      );
      const { routes, callTool, transport, pages, session } = setup();
      const retire = vi.spyOn(session, "closeTransport");
      const started = Promise.withResolvers<void>();
      const closed = Promise.withResolvers<void>();
      callTool.mockImplementation(async (request, options) => {
        if (request.name === phase && pages.length === 2) {
          const signal = options?.signal;
          if (!signal) {
            throw new Error("Missing navigation signal");
          }
          started.resolve();
          if (cause === "request") {
            expect(options?.timeout).toBe(requestMs);
            throw new SdkError(SdkErrorCode.RequestTimeout, "Request timed out");
          }
          return await new Promise<never>((_, reject) => {
            signal.addEventListener("abort", () => reject(new Error("MCP request cancelled")), {
              once: true,
            });
          });
        }
        if (request.name === "close_page") {
          await closed.promise;
          options?.signal?.throwIfAborted();
        }
        return transport(request, options);
      });
      const caller = new AbortController();
      const reply = vi.fn();
      const pending = routes
        .request("post", "/tabs/open", { body: { url }, signal: caller.signal })
        .then(reply);
      await started.promise;
      const queued = listChromeMcpTabs("mcp").catch((error: unknown) => error);
      try {
        if (cause === "caller") {
          caller.abort(new Error("caller stopped"));
        }
        await vi.advanceTimersByTimeAsync(cause === "deadline" ? 1_000 : 0);
        expect(pages).toHaveLength(2);
        expect(reply).toHaveBeenCalledWith(
          expect.objectContaining({
            body: {
              error: expect.stringMatching(cause === "caller" ? /caller stopped/i : /timed out/i),
            },
          }),
        );
        expect(
          callTool.mock.calls
            .filter(([call]) => call.name === "close_page")
            .map(([call, options]) => [call.arguments, options?.timeout]),
        ).toEqual([[{ pageId: 2 }, closeTimeout]]);
        expect(retire).not.toHaveBeenCalled();
      } finally {
        closed.resolve();
        await pending;
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(pages).toEqual([{ id: 1, url: "about:blank" }]);
      expect(retire).toHaveBeenCalledTimes(1);
      expect(await queued).toEqual(
        expect.objectContaining({
          message: expect.stringContaining("changed before the operation could start"),
        }),
      );
    },
  );

  it("does not navigate or close an existing tab returned as the creation receipt", async () => {
    const { open, callTool, pages } = setup();
    const existing = pagesResult([{ id: 1, url: "about:blank", selected: true }]);
    callTool.mockResolvedValue({ content: [], ...existing });
    await expect(open()).rejects.toThrow("Chrome MCP did not return the created page");
    expect(
      callTool.mock.calls.map(([call]) => call.name).filter((name) => name !== "list_pages"),
    ).toEqual(["new_page"]);
    expect(pages).toEqual([{ id: 1, url: "about:blank" }]);
  });

  it.each([
    [999, "pending", true],
    [1_000, "pending", false],
    [1_001, "pending", false],
    [1_001, "delivered", false],
  ] as const)(
    "settles final URL validation at %i ms with the timer %s",
    async (elapsed, timer, accepted) => {
      vi.useFakeTimers();
      vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "plugin.browser.client.open-tab": 1_000 }));
      const { routes, callTool, pages } = setup();
      const validate = navigation.assertBrowserNavigationResultAllowed;
      let aborted: boolean | undefined;
      vi.spyOn(navigation, "assertBrowserNavigationResultAllowed").mockImplementationOnce(
        async (options) => {
          if (timer === "delivered") {
            vi.advanceTimersByTime(elapsed);
          } else {
            vi.spyOn(performance, "now").mockReturnValue(performance.now() + elapsed);
          }
          aborted = options.signal?.aborted;
          await validate(options);
        },
      );
      const response = await routes.request("post", "/tabs/open", { body: { url } });
      expect(aborted).toBe(timer === "delivered");
      const closed = callTool.mock.calls
        .filter(([call]) => call.name === "close_page")
        .map(([call]) => call.arguments);
      if (accepted) {
        expect(response.body).toMatchObject({ url, resolvedProfile: "mcp" });
        expect(closed).toEqual([]);
        expect(pages).toEqual([
          { id: 1, url: "about:blank" },
          { id: 2, url },
        ]);
      } else {
        expect(response.body).toMatchObject({ error: expect.stringMatching(/timed out/i) });
        expect(closed).toEqual([{ pageId: 2 }]);
        expect(pages).toEqual([{ id: 1, url: "about:blank" }]);
      }
    },
  );

  it("skips final URL validation when the navigation receipt exhausts the tab deadline", async () => {
    vi.useFakeTimers();
    const { open, callTool, transport, pages } = setup();
    const validate = vi.spyOn(navigation, "assertBrowserNavigationResultAllowed");
    callTool.mockImplementation(async (request, options) => {
      const result = await transport(request, options);
      if (request.name === "list_pages" && pages.length === 2) {
        vi.spyOn(performance, "now").mockReturnValue(performance.now() + 1_000);
      }
      return result;
    });
    await expect(open(1_000)).rejects.toThrow(/timed out/i);
    expect(validate).not.toHaveBeenCalled();
    expect(pages).toEqual([{ id: 1, url: "about:blank" }]);
  });

  it("does not start navigation when the overall budget expires during page creation", async () => {
    vi.useFakeTimers();
    vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "plugin.browser.client.open-tab": 1_000 }));
    const { open, callTool, transport, pages } = setup(() => vi.advanceTimersByTime(1_001));
    callTool.mockImplementation(async (request, options) => {
      const result = await transport(request, options);
      if (request.name === "new_page") {
        options?.signal?.throwIfAborted();
      }
      return result;
    });
    await expect(open()).rejects.toThrow(/timed out/i);
    expect(callTool.mock.calls.map(([call]) => call.name)).not.toContain("navigate_page");
    expect(pages).toEqual([{ id: 1, url: "about:blank" }]);
  });
});
