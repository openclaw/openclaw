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
    sessionTabRegistryMocks.latestSessionBrowserTab.mockResolvedValueOnce({ targetId: "OWN-TAB" });
    const tool = createBrowserTool({ agentSessionKey: "agent:main:main" });

    await tool.execute("call-1", { action: "navigate", url: "https://example.com/" });

    expect(browserActionsMocks.browserNavigate.mock.calls[0]?.[1]).toMatchObject({
      targetId: "OWN-TAB",
    });
  });

  it("resolves a targetless act request to the session's own most recent tab", async () => {
    sessionTabRegistryMocks.latestSessionBrowserTab.mockResolvedValueOnce({ targetId: "OWN-TAB" });
    browserActionsMocks.browserAct.mockResolvedValueOnce({ ok: true, targetId: "OWN-TAB" });
    const tool = createBrowserTool({ agentSessionKey: "agent:main:main" });

    await tool.execute("call-1", { action: "act", request: { kind: "wait", timeMs: 1 } });

    expect(browserActionsMocks.browserAct.mock.calls[0]?.[1]).toMatchObject({
      targetId: "OWN-TAB",
    });
  });

  it("keeps an explicit targetId over the session's most recent tab", async () => {
    sessionTabRegistryMocks.latestSessionBrowserTab.mockResolvedValue({ targetId: "OWN-TAB" });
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
    sessionTabRegistryMocks.latestSessionBrowserTab.mockResolvedValueOnce(undefined);
    const tool = createBrowserTool({ agentSessionKey: "agent:main:main" });

    await tool.execute("call-1", { action: "navigate", url: "https://example.com/" });

    expect(browserActionsMocks.browserNavigate.mock.calls[0]?.[1]).toMatchObject({
      targetId: undefined,
    });
  });

  it("follows a reconciled replacement instead of injecting the replaced tab id", async () => {
    sessionTabRegistryMocks.latestSessionBrowserTab.mockResolvedValueOnce({
      targetId: "REPLACED-A",
    });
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
    sessionTabRegistryMocks.latestSessionBrowserTab.mockResolvedValueOnce({
      targetId: "REPLACED-A",
      stableTabId: "t1",
    });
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
    expect(sessionTabRegistryMocks.adoptSessionBrowserTabReplacement).toHaveBeenCalledWith(
      expect.objectContaining({ targetId: "REPLACED-A", replacementTargetId: "REPLACEMENT-D" }),
    );
  });

  it("follows an explicit focus on a tab the session does not own before its own tab", async () => {
    sessionTabRegistryMocks.selectedSessionBrowserTab.mockReturnValueOnce("USER-TAB");
    sessionTabRegistryMocks.latestSessionBrowserTab.mockResolvedValueOnce({ targetId: "OWN-TAB" });
    browserClientMocks.browserTabs.mockResolvedValueOnce({
      running: true,
      tabs: [{ targetId: "OWN-TAB" }, { targetId: "USER-TAB" }],
    });
    const tool = createBrowserTool({ agentSessionKey: "agent:main:main" });

    await tool.execute("call-1", { action: "navigate", url: "https://example.com/" });

    expect(browserActionsMocks.browserNavigate.mock.calls[0]?.[1]).toMatchObject({
      targetId: "USER-TAB",
    });
  });

  it("drops a selection whose tab is gone and falls back to the session's own tab", async () => {
    sessionTabRegistryMocks.selectedSessionBrowserTab.mockReturnValueOnce("USER-TAB");
    sessionTabRegistryMocks.latestSessionBrowserTab.mockResolvedValueOnce({ targetId: "OWN-TAB" });
    browserClientMocks.browserTabs.mockResolvedValueOnce({
      running: true,
      tabs: [{ targetId: "OWN-TAB" }],
    });
    const tool = createBrowserTool({ agentSessionKey: "agent:main:main" });

    await tool.execute("call-1", { action: "navigate", url: "https://example.com/" });

    expect(sessionTabRegistryMocks.clearSessionBrowserTabSelection).toHaveBeenCalledOnce();
    expect(browserActionsMocks.browserNavigate.mock.calls[0]?.[1]).toMatchObject({
      targetId: "OWN-TAB",
    });
  });

  it("records the target of an explicit focus as the session's selection", async () => {
    const tool = createBrowserTool({ agentSessionKey: "agent:main:main" });

    await tool.execute("call-1", { action: "focus", targetId: "USER-TAB" });

    expect(sessionTabRegistryMocks.selectSessionBrowserTab).toHaveBeenCalledWith(
      expect.objectContaining({ targetId: "USER-TAB" }),
    );
  });

  it("records the explicit target of a page action as the selection", async () => {
    const tool = createBrowserTool({ agentSessionKey: "agent:main:main" });

    await tool.execute("call-1", {
      action: "navigate",
      url: "https://example.com/",
      targetId: "OTHER-TAB",
    });

    expect(sessionTabRegistryMocks.selectSessionBrowserTab).toHaveBeenCalledWith(
      expect.objectContaining({ targetId: "OTHER-TAB" }),
    );
  });

  it("records the raw target id the tool resolved for an explicit stable tab id or label", async () => {
    browserActionsMocks.browserNavigate.mockResolvedValue({ ok: true, targetId: "RAW-B" });
    const tool = createBrowserTool({ agentSessionKey: "agent:main:main" });

    await tool.execute("call-1", {
      action: "navigate",
      url: "https://example.com/",
      targetId: "t2",
    });
    await tool.execute("call-2", {
      action: "navigate",
      url: "https://example.com/",
      targetId: "report",
    });

    const selected = sessionTabRegistryMocks.selectSessionBrowserTab.mock.calls.map(
      (call) => call[0].targetId,
    );
    expect(selected).toEqual(["t2", "RAW-B", "report", "RAW-B"]);
  });

  it("restores the previous selection when the explicit-target call fails", async () => {
    sessionTabRegistryMocks.selectedSessionBrowserTab.mockReturnValueOnce("USER-TAB");
    browserActionsMocks.browserNavigate.mockRejectedValueOnce(new Error("navigation failed"));
    const tool = createBrowserTool({ agentSessionKey: "agent:main:main" });

    await expect(
      tool.execute("call-1", {
        action: "navigate",
        url: "https://example.com/",
        targetId: "OTHER-TAB",
      }),
    ).rejects.toThrow("navigation failed");

    expect(sessionTabRegistryMocks.selectSessionBrowserTab).toHaveBeenLastCalledWith(
      expect.objectContaining({ targetId: "USER-TAB" }),
    );
  });

  it("does not select the target of an explicit close", async () => {
    const tool = createBrowserTool({ agentSessionKey: "agent:main:main" });

    await tool.execute("call-1", { action: "close", targetId: "OTHER-TAB" });

    expect(sessionTabRegistryMocks.selectSessionBrowserTab).not.toHaveBeenCalled();
  });

  it("does not resolve a replaced tab through a label a sibling also uses", async () => {
    sessionTabRegistryMocks.latestSessionBrowserTab.mockResolvedValueOnce({
      targetId: "REPLACED-A",
      stableTabId: "t2",
    });
    browserClientMocks.browserTabs.mockResolvedValueOnce({
      running: true,
      tabs: [{ targetId: "SIBLING-B", tabId: "t1", label: "t2" }],
    });
    const tool = createBrowserTool({ agentSessionKey: "agent:main:main" });

    await expect(
      tool.execute("call-1", { action: "navigate", url: "https://example.com/" }),
    ).rejects.toThrow("action=tabs");
    expect(browserActionsMocks.browserNavigate).not.toHaveBeenCalled();
  });

  it("fails without navigating when two live tabs carry the session's stable tab id", async () => {
    sessionTabRegistryMocks.latestSessionBrowserTab.mockResolvedValueOnce({
      targetId: "REPLACED-A",
      stableTabId: "t1",
    });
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
    sessionTabRegistryMocks.latestSessionBrowserTab.mockResolvedValueOnce({ targetId: "OWN-TAB" });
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
    sessionTabRegistryMocks.latestSessionBrowserTab.mockResolvedValue({ targetId: "OWN-TAB" });
    const tool = createBrowserTool({ agentSessionKey: "agent:main:main" });

    await tool.execute("call-1", {
      action: "navigate",
      profile: "user",
      url: "https://example.com/",
    });

    expect(browserActionsMocks.browserNavigate.mock.calls[0]?.[1]).toMatchObject({
      targetId: undefined,
    });
    expect(sessionTabRegistryMocks.latestSessionBrowserTab).not.toHaveBeenCalled();
  });

  it("closes the session's own tab when close carries no targetId", async () => {
    sessionTabRegistryMocks.latestSessionBrowserTab.mockResolvedValueOnce({ targetId: "OWN-TAB" });
    const tool = createBrowserTool({ agentSessionKey: "agent:main:main" });

    await tool.execute("call-1", { action: "close" });

    expect(browserClientMocks.browserCloseTab).toHaveBeenCalledOnce();
    expect(browserClientMocks.browserCloseTab.mock.calls[0]?.[1]).toBe("OWN-TAB");
  });

  it("does not guess a tab for a node call with an explicit profile", async () => {
    const latestSessionBrowserTab = vi.fn(async () => ({ targetId: "WRONG-PROFILE-TAB" }));
    const sessionTabs = createBrowserToolSessionTabs({
      sessionKey: "agent:main:main",
      defaultProfile: "openclaw",
      requestedProfile: "openclaw",
      nodeRoute: { kind: "node-proxy", nodeId: "node-1", closeTarget: vi.fn() },
      routeProfile: () => undefined,
      registry: {
        latestSessionBrowserTab,
        touchSessionBrowserTab: vi.fn(),
        trackSessionBrowserTab: vi.fn(),
        untrackSessionBrowserTab: vi.fn(),
        selectedSessionBrowserTab: vi.fn(),
        selectSessionBrowserTab: vi.fn(),
        clearSessionBrowserTabSelection: vi.fn(),
        adoptSessionBrowserTabReplacement: vi.fn(),
      },
    });

    await expect(sessionTabs.latest()).resolves.toBeUndefined();
    expect(latestSessionBrowserTab).not.toHaveBeenCalled();
  });
  it("finds the tab a bridge call just opened when no profile was requested", async () => {
    const tracked: Array<{ targetId?: string; profile?: string }> = [];
    const registry = {
      latestSessionBrowserTab: vi.fn(async (params: { profile?: string }) => {
        const match = tracked.findLast((tab) => tab.profile === params.profile);
        return match?.targetId ? { targetId: match.targetId } : undefined;
      }),
      trackSessionBrowserTab: vi.fn(async (params: { targetId?: string; profile?: string }) => {
        tracked.push({ targetId: params.targetId, profile: params.profile });
        return undefined;
      }),
      touchSessionBrowserTab: vi.fn(),
      untrackSessionBrowserTab: vi.fn(),
      selectedSessionBrowserTab: vi.fn(),
      selectSessionBrowserTab: vi.fn(),
      clearSessionBrowserTabSelection: vi.fn(),
      adoptSessionBrowserTabReplacement: vi.fn(),
    };
    const sessionTabs = createBrowserToolSessionTabs({
      sessionKey: "agent:main:main",
      defaultProfile: "openclaw",
      baseUrl: "http://127.0.0.1:9999",
      registry,
    });

    await sessionTabs.trackOpened(
      { targetId: "BRIDGE-TAB", resolvedProfile: "sandbox-default" },
      vi.fn(),
    );

    await expect(sessionTabs.latest()).resolves.toEqual({ targetId: "BRIDGE-TAB" });
  });
});
