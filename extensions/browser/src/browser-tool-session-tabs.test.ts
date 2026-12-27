import "./browser-tool.test-support.js";
import { beforeEach, describe, expect, it } from "vitest";
import { createBrowserTool } from "./browser-tool.js";

const {
  browserActionsMocks,
  browserClientMocks,
  browserConfigMocks,
  sessionTabRegistryMocks,
  registerBrowserToolAfterEachReset,
} = await import("./browser-tool.test-support.js");

describe("browser tool tab persistence", () => {
  registerBrowserToolAfterEachReset();
  beforeEach(() => {
    browserConfigMocks.resolveBrowserConfig.mockReturnValue({
      enabled: true,
      controlPort: 18791,
      profiles: { user: { driver: "existing-session", attachOnly: true, color: "#00AA00" } },
      defaultProfile: "openclaw",
      actionTimeoutMs: 60_000,
    });
  });

  it("propagates async activity failure without retrying the completed action", async () => {
    const trackingError = new Error("404: tab not found");
    sessionTabRegistryMocks.touchSessionBrowserTab.mockRejectedValueOnce(trackingError);
    browserActionsMocks.browserAct.mockResolvedValueOnce({ ok: true, targetId: "current-tab" });
    const tool = createBrowserTool({ agentSessionKey: "agent:main:main" });

    await expect(
      tool.execute("call-1", {
        action: "act",
        profile: "user",
        request: { kind: "wait", targetId: "current-tab", timeMs: 1 },
      }),
    ).rejects.toBe(trackingError);

    expect(browserActionsMocks.browserAct).toHaveBeenCalledOnce();
    expect(browserClientMocks.browserTabs).not.toHaveBeenCalled();
  });

  it("sends a targetless action to the calling session's own last tab", async () => {
    const toolA = createBrowserTool({ agentSessionKey: "agent:main:current-tab-a" });
    const toolB = createBrowserTool({ agentSessionKey: "agent:main:current-tab-b" });
    browserClientMocks.browserOpenTab.mockResolvedValueOnce({ targetId: "TAB-A" });
    await toolA.execute("open-a", { action: "open", url: "https://example.com/a" });
    browserClientMocks.browserOpenTab.mockResolvedValueOnce({ targetId: "TAB-B" });
    await toolB.execute("open-b", { action: "open", url: "https://example.com/b" });

    await toolA.execute("nav-a", { action: "navigate", url: "https://example.com/a2" });
    await toolB.execute("act-b", { action: "act", request: { kind: "wait", timeMs: 1 } });
    await toolA.execute("nav-explicit", {
      action: "navigate",
      url: "https://example.com/b2",
      targetId: "TAB-B",
    });

    expect(browserActionsMocks.browserNavigate).toHaveBeenNthCalledWith(
      1,
      undefined,
      expect.objectContaining({ targetId: "TAB-A" }),
    );
    expect(browserActionsMocks.browserNavigate).toHaveBeenNthCalledWith(
      2,
      undefined,
      expect.objectContaining({ targetId: "TAB-B" }),
    );
    expect(browserActionsMocks.browserAct).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ targetId: "TAB-B" }),
      expect.any(Object),
    );
  });

  it("forgets the session's tab once the session closes it", async () => {
    const tool = createBrowserTool({ agentSessionKey: "agent:main:current-tab-close" });
    browserClientMocks.browserOpenTab.mockResolvedValueOnce({ targetId: "TAB-C" });
    await tool.execute("open", { action: "open", url: "https://example.com/c" });
    browserClientMocks.browserCloseTab.mockResolvedValueOnce({ ok: true, targetId: "TAB-C" });
    await tool.execute("close", { action: "close" });
    await tool.execute("nav", { action: "navigate", url: "https://example.com/next" });

    expect(browserClientMocks.browserCloseTab).toHaveBeenCalledWith(
      undefined,
      "TAB-C",
      expect.any(Object),
    );
    expect(browserActionsMocks.browserNavigate).toHaveBeenCalledWith(
      undefined,
      expect.not.objectContaining({ targetId: expect.anything() }),
    );
  });

  it("forgets the session's tab once it is gone, without replaying the action", async () => {
    const tool = createBrowserTool({ agentSessionKey: "agent:main:current-tab-gone" });
    browserClientMocks.browserOpenTab.mockResolvedValueOnce({ targetId: "TAB-D" });
    await tool.execute("open", { action: "open", url: "https://example.com/d" });
    browserActionsMocks.browserNavigate.mockRejectedValueOnce(
      Object.assign(new Error("tab not found"), { status: 404 }),
    );
    await expect(
      tool.execute("nav", { action: "navigate", url: "https://example.com/next" }),
    ).rejects.toThrow("tab not found");
    await tool.execute("nav-again", { action: "navigate", url: "https://example.com/again" });

    const targetless = expect.not.objectContaining({ targetId: expect.anything() });
    expect(browserActionsMocks.browserNavigate).toHaveBeenCalledTimes(2);
    expect(browserActionsMocks.browserNavigate).toHaveBeenNthCalledWith(
      1,
      undefined,
      expect.objectContaining({ targetId: "TAB-D" }),
    );
    expect(browserActionsMocks.browserNavigate).toHaveBeenNthCalledWith(2, undefined, targetless);
  });
  it("drops remembered tabs when the browser stops, so the next navigate relaunches it", async () => {
    const a = createBrowserTool({ agentSessionKey: "agent:main:stop-a" });
    const b = createBrowserTool({ agentSessionKey: "agent:main:stop-b" });
    browserClientMocks.browserOpenTab.mockResolvedValueOnce({ targetId: "TAB-A" });
    await a.execute("open-a", { action: "open", url: "https://example.com/a" });
    browserClientMocks.browserOpenTab.mockResolvedValueOnce({ targetId: "TAB-B" });
    await b.execute("open-b", { action: "open", url: "https://example.com/b" });
    await b.execute("stop", { action: "stop" });
    await a.execute("nav-a", { action: "navigate", url: "https://example.com/a-next" });

    expect(browserActionsMocks.browserNavigate).toHaveBeenCalledWith(
      undefined,
      expect.not.objectContaining({ targetId: expect.anything() }),
    );
  });

  it("relaunches a browser stopped outside the tool on the next targetless call", async () => {
    const tool = createBrowserTool({ agentSessionKey: "agent:main:external-stop" });
    browserClientMocks.browserOpenTab.mockResolvedValueOnce({ targetId: "TAB-E" });
    await tool.execute("open", { action: "open", url: "https://example.com/e" });
    browserActionsMocks.browserNavigate.mockRejectedValueOnce(
      Object.assign(
        new Error(
          'Browser profile "openclaw" is not running. Start the browser or open a new tab.',
        ),
        { status: 409 },
      ),
    );
    await tool.execute("nav", { action: "navigate", url: "https://example.com/next" });
    await tool.execute("nav-again", { action: "navigate", url: "https://example.com/again" });

    const targetless = expect.not.objectContaining({ targetId: expect.anything() });
    expect(browserActionsMocks.browserNavigate).toHaveBeenCalledTimes(3);
    expect(browserActionsMocks.browserNavigate).toHaveBeenNthCalledWith(
      1,
      undefined,
      expect.objectContaining({ targetId: "TAB-E" }),
    );
    expect(browserActionsMocks.browserNavigate).toHaveBeenNthCalledWith(2, undefined, targetless);
    expect(browserActionsMocks.browserNavigate).toHaveBeenNthCalledWith(3, undefined, targetless);
  });

  it("keeps the session's tab through a start and a temporary refusal", async () => {
    const tool = createBrowserTool({ agentSessionKey: "agent:main:keep-tab" });
    browserClientMocks.browserOpenTab.mockResolvedValueOnce({ targetId: "TAB-K" });
    await tool.execute("open", { action: "open", url: "https://example.com/k" });
    await tool.execute("start", { action: "start" });
    browserActionsMocks.browserNavigate.mockRejectedValueOnce(
      Object.assign(new Error("The user has control of this browser."), { status: 409 }),
    );
    await tool
      .execute("nav", { action: "navigate", url: "https://example.com/next" })
      .catch(() => undefined);
    await tool.execute("nav-again", { action: "navigate", url: "https://example.com/again" });

    expect(browserActionsMocks.browserNavigate).toHaveBeenLastCalledWith(
      undefined,
      expect.objectContaining({ targetId: "TAB-K" }),
    );
  });

  it("sends the session's tab to an act request with a blank nested target", async () => {
    const tool = createBrowserTool({ agentSessionKey: "agent:main:current-tab-nested" });
    browserClientMocks.browserOpenTab.mockResolvedValueOnce({ targetId: "TAB-E" });
    await tool.execute("open", { action: "open", url: "https://example.com/e" });
    await tool.execute("click", {
      action: "act",
      request: { kind: "click", ref: "e1", targetId: "" },
    });

    expect(browserActionsMocks.browserAct).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ kind: "click", targetId: "TAB-E" }),
      expect.any(Object),
    );
  });

  it("does not move a session onto another tab when its remembered tab is gone", async () => {
    const tool = createBrowserTool({ agentSessionKey: "agent:main:current-tab-sole" });
    browserClientMocks.browserOpenTab.mockResolvedValueOnce({ targetId: "TAB-A" });
    await tool.execute("open", { action: "open", profile: "user", url: "https://example.com/a" });
    browserActionsMocks.browserAct.mockRejectedValueOnce(
      Object.assign(new Error("tab not found"), { status: 404 }),
    );
    browserClientMocks.browserTabs.mockResolvedValueOnce({
      running: true,
      tabs: [{ targetId: "TAB-B" }],
    });

    await expect(
      tool.execute("wait", {
        action: "act",
        profile: "user",
        request: { kind: "wait", timeMs: 1 },
      }),
    ).rejects.toThrow("tab not found");
    expect(browserActionsMocks.browserAct).toHaveBeenCalledOnce();
    expect(browserActionsMocks.browserAct).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ targetId: "TAB-A" }),
      expect.any(Object),
    );
  });
});
