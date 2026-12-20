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
});
