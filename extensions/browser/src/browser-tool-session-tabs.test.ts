import "./browser-tool.test-support.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createBrowserToolSessionTabs } from "./browser-tool-session-tabs.js";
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
    browserClientMocks.browserTabs.mockResolvedValue({
      running: true,
      tabs: [{ targetId: "OWN-TAB" }],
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

  it("resolves a targetless navigate to the session's own most recent tab", async () => {
    sessionTabRegistryMocks.latestSessionBrowserTabTargetId.mockResolvedValueOnce("OWN-TAB");
    const tool = createBrowserTool({ agentSessionKey: "agent:main:main" });

    await tool.execute("call-1", { action: "navigate", url: "https://example.com/" });

    expect(browserActionsMocks.browserNavigate.mock.calls[0]?.[1]).toMatchObject({
      targetId: "OWN-TAB",
    });
  });

  it("resolves a targetless act request to the session's own most recent tab", async () => {
    sessionTabRegistryMocks.latestSessionBrowserTabTargetId.mockResolvedValueOnce("OWN-TAB");
    browserActionsMocks.browserAct.mockResolvedValueOnce({ ok: true, targetId: "OWN-TAB" });
    const tool = createBrowserTool({ agentSessionKey: "agent:main:main" });

    await tool.execute("call-1", { action: "act", request: { kind: "wait", timeMs: 1 } });

    expect(browserActionsMocks.browserAct.mock.calls[0]?.[1]).toMatchObject({
      targetId: "OWN-TAB",
    });
  });

  it("keeps an explicit targetId over the session's most recent tab", async () => {
    sessionTabRegistryMocks.latestSessionBrowserTabTargetId.mockResolvedValue("OWN-TAB");
    const tool = createBrowserTool({ agentSessionKey: "agent:main:main" });

    await tool.execute("call-1", {
      action: "navigate",
      url: "https://example.com/",
      targetId: "EXPLICIT",
    });

    expect(browserActionsMocks.browserNavigate.mock.calls[0]?.[1]).toMatchObject({
      targetId: "EXPLICIT",
    });
  });

  it("leaves the target unset when the session has no tracked tab", async () => {
    sessionTabRegistryMocks.latestSessionBrowserTabTargetId.mockResolvedValueOnce(undefined);
    const tool = createBrowserTool({ agentSessionKey: "agent:main:main" });

    await tool.execute("call-1", { action: "navigate", url: "https://example.com/" });

    expect(browserActionsMocks.browserNavigate.mock.calls[0]?.[1]).toMatchObject({
      targetId: undefined,
    });
  });

  it("follows a reconciled replacement instead of injecting the replaced tab id", async () => {
    sessionTabRegistryMocks.latestSessionBrowserTabTargetId.mockResolvedValueOnce("REPLACED-A");
    browserClientMocks.browserTabs.mockResolvedValueOnce({
      running: true,
      tabs: [{ targetId: "SIBLING-B" }, { targetId: "REPLACEMENT-D" }],
    });
    const tool = createBrowserTool({ agentSessionKey: "agent:main:main" });

    await expect(
      tool.execute("call-1", { action: "navigate", url: "https://example.com/" }),
    ).rejects.toThrow("action=tabs");
    expect(browserActionsMocks.browserNavigate).not.toHaveBeenCalled();
  });

  it("follows the session's stable alias to a replacement tab while a sibling holds the profile default", async () => {
    sessionTabRegistryMocks.latestSessionBrowserTabTargetId.mockResolvedValueOnce("REPLACED-A");
    sessionTabRegistryMocks.sessionBrowserTabAliases.mockReturnValueOnce(["REPLACED-A", "t1"]);
    browserClientMocks.browserTabs.mockResolvedValueOnce({
      running: true,
      tabs: [
        { targetId: "SIBLING-B", tabId: "t2" },
        { targetId: "REPLACEMENT-D", tabId: "t1" },
      ],
    });
    const tool = createBrowserTool({ agentSessionKey: "agent:main:main" });

    await tool.execute("call-1", { action: "navigate", url: "https://example.com/" });

    expect(browserActionsMocks.browserNavigate.mock.calls[0]?.[1]).toMatchObject({
      targetId: "REPLACEMENT-D",
    });
  });

  it("does not resolve a replaced tab through a label a sibling also uses", async () => {
    sessionTabRegistryMocks.latestSessionBrowserTabTargetId.mockResolvedValueOnce("REPLACED-A");
    sessionTabRegistryMocks.sessionBrowserTabAliases.mockReturnValueOnce([
      "REPLACED-A",
      "t1",
      "report",
    ]);
    browserClientMocks.browserTabs.mockResolvedValueOnce({
      running: true,
      tabs: [{ targetId: "SIBLING-B", tabId: "t2", label: "report" }],
    });
    const tool = createBrowserTool({ agentSessionKey: "agent:main:main" });

    await expect(
      tool.execute("call-1", { action: "navigate", url: "https://example.com/" }),
    ).rejects.toThrow("action=tabs");
    expect(browserActionsMocks.browserNavigate).not.toHaveBeenCalled();
  });

  it("fails without navigating when two live tabs carry the session's stable tab id", async () => {
    sessionTabRegistryMocks.latestSessionBrowserTabTargetId.mockResolvedValueOnce("REPLACED-A");
    sessionTabRegistryMocks.sessionBrowserTabAliases.mockReturnValueOnce(["REPLACED-A", "t1"]);
    browserClientMocks.browserTabs.mockResolvedValueOnce({
      running: true,
      tabs: [
        { targetId: "CANDIDATE-D", tabId: "t1" },
        { targetId: "CANDIDATE-E", tabId: "t1" },
      ],
    });
    const tool = createBrowserTool({ agentSessionKey: "agent:main:main" });

    await expect(
      tool.execute("call-1", { action: "navigate", url: "https://example.com/" }),
    ).rejects.toThrow("action=tabs");
    expect(browserActionsMocks.browserNavigate).not.toHaveBeenCalled();
  });

  it("keeps the session's tab while it is still listed", async () => {
    sessionTabRegistryMocks.latestSessionBrowserTabTargetId.mockResolvedValueOnce("OWN-TAB");
    browserClientMocks.browserTabs.mockResolvedValueOnce({
      running: true,
      tabs: [{ targetId: "OTHER-TAB" }, { targetId: "OWN-TAB" }],
    });
    const tool = createBrowserTool({ agentSessionKey: "agent:main:main" });

    await tool.execute("call-1", { action: "navigate", url: "https://example.com/" });

    expect(browserActionsMocks.browserNavigate.mock.calls[0]?.[1]).toMatchObject({
      targetId: "OWN-TAB",
    });
  });

  it("leaves the target unset on an existing-session profile without looking up the registry", async () => {
    sessionTabRegistryMocks.latestSessionBrowserTabTargetId.mockResolvedValue("OWN-TAB");
    const tool = createBrowserTool({ agentSessionKey: "agent:main:main" });

    await tool.execute("call-1", {
      action: "navigate",
      profile: "user",
      url: "https://example.com/",
    });

    expect(browserActionsMocks.browserNavigate.mock.calls[0]?.[1]).toMatchObject({
      targetId: undefined,
    });
    expect(sessionTabRegistryMocks.latestSessionBrowserTabTargetId).not.toHaveBeenCalled();
  });

  it("closes the session's own tab when close carries no targetId", async () => {
    sessionTabRegistryMocks.latestSessionBrowserTabTargetId.mockResolvedValueOnce("OWN-TAB");
    const tool = createBrowserTool({ agentSessionKey: "agent:main:main" });

    await tool.execute("call-1", { action: "close" });

    expect(browserClientMocks.browserCloseTab).toHaveBeenCalledOnce();
    expect(browserClientMocks.browserCloseTab.mock.calls[0]?.[1]).toBe("OWN-TAB");
  });

  it("does not guess a tab for a node call with an explicit profile", async () => {
    const latestSessionBrowserTabTargetId = vi.fn(async () => "WRONG-PROFILE-TAB");
    const sessionTabs = createBrowserToolSessionTabs({
      sessionKey: "agent:main:main",
      defaultProfile: "openclaw",
      requestedProfile: "openclaw",
      nodeRoute: { kind: "node-proxy", nodeId: "node-1", closeTarget: vi.fn() },
      routeProfile: () => undefined,
      registry: {
        latestSessionBrowserTabTargetId,
        touchSessionBrowserTab: vi.fn(),
        trackSessionBrowserTab: vi.fn(),
        untrackSessionBrowserTab: vi.fn(),
        sessionBrowserTabAliases: vi.fn(() => []),
      },
    });

    await expect(sessionTabs.latest()).resolves.toBeUndefined();
    expect(latestSessionBrowserTabTargetId).not.toHaveBeenCalled();
  });
});
