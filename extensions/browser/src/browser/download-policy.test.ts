import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearDownloadDenyRegistry,
  enforceDownloadDeny,
  ensureDownloadDeny,
  isDownloadDenyEnabledForCdpUrl,
  setDownloadDenyForCdpUrl,
} from "./download-policy.js";

function makeBrowser() {
  const sent: Array<{ method: string; params: unknown }> = [];
  const detach = vi.fn(async () => {});
  const send = vi.fn(async (method: string, params: unknown) => {
    sent.push({ method, params });
  });
  const newBrowserCDPSession = vi.fn(async () => ({ send, detach }));
  return { browser: { newBrowserCDPSession }, sent, detach, newBrowserCDPSession };
}

afterEach(() => {
  clearDownloadDenyRegistry();
});

describe("browser download deny policy", () => {
  it("tracks deny per normalized CDP url", () => {
    expect(isDownloadDenyEnabledForCdpUrl("http://127.0.0.1:9223/")).toBe(false);
    setDownloadDenyForCdpUrl("http://127.0.0.1:9223/", true);
    expect(isDownloadDenyEnabledForCdpUrl("http://127.0.0.1:9223")).toBe(true);
    setDownloadDenyForCdpUrl("http://127.0.0.1:9223", false);
    expect(isDownloadDenyEnabledForCdpUrl("http://127.0.0.1:9223/")).toBe(false);
  });

  it("ignores empty endpoints", () => {
    setDownloadDenyForCdpUrl("", true);
    expect(isDownloadDenyEnabledForCdpUrl("")).toBe(false);
  });

  it("forces Chrome download behavior to deny over the browser CDP session", async () => {
    const fixture = makeBrowser();
    await enforceDownloadDeny(fixture.browser as never);
    expect(fixture.sent).toEqual([
      { method: "Browser.setDownloadBehavior", params: { behavior: "deny" } },
    ]);
    expect(fixture.detach).toHaveBeenCalledOnce();
  });

  it("asserts the deny at most once per browser connection", async () => {
    const fixture = makeBrowser();
    await ensureDownloadDeny(fixture.browser as never);
    await ensureDownloadDeny(fixture.browser as never);
    expect(fixture.newBrowserCDPSession).toHaveBeenCalledOnce();
  });
});
