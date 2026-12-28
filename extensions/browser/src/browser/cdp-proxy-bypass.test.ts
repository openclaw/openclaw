import http from "node:http";
import https from "node:https";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { registerManagedProxyBrowserCdpBypassMock } = vi.hoisted(() => ({
  registerManagedProxyBrowserCdpBypassMock: vi.fn<(url: string) => (() => void) | undefined>(),
}));
vi.mock("openclaw/plugin-sdk/ssrf-runtime-internal", () => ({
  registerManagedProxyBrowserCdpBypass: registerManagedProxyBrowserCdpBypassMock,
}));
import {
  assertManagedProxyAllowsCdpUrl,
  getDirectAgentForCdp,
  withManagedProxyForCdpUrl,
} from "./cdp-proxy-bypass.js";

const cdpUrl = "http://127.0.0.1:9222";
beforeEach(() => {
  vi.useRealTimers();
  registerManagedProxyBrowserCdpBypassMock.mockReset();
});

describe("cdp-proxy-bypass", () => {
  it.each([
    ["http://127.0.0.1:9222/json/version", http.Agent],
    ["wss://localhost:9222", https.Agent],
    ["https://127.0.0.1:9222/json/version", https.Agent],
    ["ws://[::1]:9222", http.Agent],
  ] as const)("uses a direct agent for %s", (url, Agent) => {
    expect(getDirectAgentForCdp(url)).toBeInstanceOf(Agent);
  });
  it.each(["http://remote-host:9222", "https://example.com:9222", "not-a-url"])(
    "does not supply a direct agent for %s",
    (url) => expect(getDirectAgentForCdp(url)).toBeUndefined(),
  );
});

describe("withManagedProxyForCdpUrl", () => {
  let release = vi.fn<() => void>();
  beforeEach(() => {
    release = vi.fn<() => void>();
    registerManagedProxyBrowserCdpBypassMock.mockReturnValueOnce(release);
  });
  it("registers the exact CDP URL and releases after the operation", () => {
    const url = `${cdpUrl}/json/version`;
    expect(withManagedProxyForCdpUrl(url, () => "ok")).toBe("ok");
    expect(registerManagedProxyBrowserCdpBypassMock).toHaveBeenCalledWith(url);
    expect(release).toHaveBeenCalledOnce();
  });
  it("releases the exact CDP URL when the operation throws", () => {
    const url = "ws://127.0.0.1:9222/devtools/browser/abc";
    expect(() =>
      withManagedProxyForCdpUrl(url, () => {
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(registerManagedProxyBrowserCdpBypassMock).toHaveBeenCalledWith(url);
    expect(release).toHaveBeenCalledOnce();
  });
  it("keeps the exact CDP URL registered until an async operation settles", async () => {
    const deferred = createDeferred<string>();
    const result = withManagedProxyForCdpUrl(`${cdpUrl}/json/version`, () => deferred.promise);
    expect(release).not.toHaveBeenCalled();
    deferred.resolve("ok");
    await expect(result).resolves.toBe("ok");
    expect(release).toHaveBeenCalledOnce();
  });
  it("uses the same scoped registration for launch policy preflight", () => {
    assertManagedProxyAllowsCdpUrl(cdpUrl);
    expect(registerManagedProxyBrowserCdpBypassMock).toHaveBeenCalledWith(cdpUrl);
    expect(release).toHaveBeenCalledOnce();
  });
});
