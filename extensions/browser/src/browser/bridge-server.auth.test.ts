import { AsyncLocalStorage } from "node:async_hooks";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { getBridgeAuthForPort } from "./bridge-auth-registry.js";
import { startBrowserBridgeServer, stopBrowserBridgeServer } from "./bridge-server.js";
import { resolveBrowserConfig } from "./config.js";
import { sandboxDownloadDir } from "./sandbox-downloads.js";
import { isBrowserRuntimeRunning } from "./server-context.lifecycle.js";

const tokenAuth = { authToken: "secret-token" };
const tokenHeaders = { Authorization: "Bearer secret-token" };

describe("startBrowserBridgeServer auth", () => {
  async function startBridge(
    options: Omit<Parameters<typeof startBrowserBridgeServer>[0], "resolved"> = {},
  ) {
    const bridge = await startBrowserBridgeServer({
      resolved: {
        ...resolveBrowserConfig({
          evaluateEnabled: false,
          attachOnly: true,
          defaultProfile: "openclaw",
          profiles: { openclaw: { cdpUrl: "http://127.0.0.1:1" } },
        }),
        controlPort: 0,
      },
      ...options,
    });
    onTestFinished(() => stopBrowserBridgeServer(bridge.server));
    return bridge;
  }

  it.each([
    ["::1", tokenAuth, tokenHeaders],
    [
      "127.0.0.1",
      { authPassword: "secret-password" },
      { "x-openclaw-password": "secret-password" },
    ],
  ] as const)(
    "authenticates through the returned bridge URL on %s with %j",
    async (host, authConfig, headers) => {
      const bridge = await startBridge({ ...authConfig, host });
      const url = `${bridge.baseUrl}/?profile=__auth_probe_missing__`;
      expect((await fetch(url)).status).toBe(401);
      expect((await fetch(url, { headers })).status).toBe(404);
    },
  );

  it("shows opened tabs only for a bridge with a sandbox live view", async () => {
    const watched = await startBridge({ ...tokenAuth, resolveSandboxNoVncToken: () => null });
    const unwatched = await startBridge(tokenAuth);
    expect(watched.state.showOpenedTabs).toBe(true);
    expect(unwatched.state.showOpenedTabs).toBe(false);
  });

  it("requires auth params", async () => {
    await expect(startBridge()).rejects.toThrow(/requires auth/i);
  });

  it("does not carry its preparing turn into later authenticated requests", async () => {
    const turn = new AsyncLocalStorage<string>();
    const observed: Array<string | undefined> = [];
    const bridge = await turn.run("finished-turn", async () => {
      const started = await startBridge({
        ...tokenAuth,
        resolveSandboxNoVncToken: () => {
          observed.push(turn.getStore());
          return { noVncPort: 45678 };
        },
      });
      expect(turn.getStore()).toBe("finished-turn");
      return started;
    });
    const response = await fetch(`${bridge.baseUrl}/sandbox/novnc?token=synthetic`, {
      headers: tokenHeaders,
    });
    expect(response.status).toBe(200);
    await response.text();
    expect(observed).toEqual([undefined]);
  });

  it("closes ingress but retains exact bridge cleanup state for retry", async () => {
    const resolveSandboxNoVncToken = () => null;
    const bridge = await startBridge({ ...tokenAuth, resolveSandboxNoVncToken });
    const { cdpUrl } = bridge.state.resolved.profiles.openclaw!;
    expect(sandboxDownloadDir(cdpUrl!)).toBeDefined();
    const close = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("relay cleanup failed"))
      .mockResolvedValue(undefined);
    const relay = { port: 18_799, token: "relay-token", bridge: {}, close };
    bridge.state.extensionRelays = new Map([["openclaw", relay as never]]);
    expect(getBridgeAuthForPort(bridge.port)).toEqual({ token: "secret-token" });

    const firstStop = stopBrowserBridgeServer(bridge.server);
    expect(stopBrowserBridgeServer(bridge.server)).toBe(firstStop);
    await expect(firstStop).rejects.toThrow("relay cleanup failed");
    expect(bridge.server.listening).toBe(false);
    expect(getBridgeAuthForPort(bridge.port)).toBeUndefined();
    expect(sandboxDownloadDir(cdpUrl!)).toBeUndefined();
    expect(close).toHaveBeenCalledOnce();

    await expect(stopBrowserBridgeServer(bridge.server)).resolves.toBeUndefined();
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("invalidates an active request before waiting for HTTP close", async () => {
    const attachStarted = Promise.withResolvers<void>();
    const releaseAttach = Promise.withResolvers<void>();
    const bridge = await startBridge({
      ...tokenAuth,
      onEnsureAttachTarget: async () => {
        attachStarted.resolve();
        await releaseAttach.promise;
      },
    });

    const startRequest = fetch(`${bridge.baseUrl}/start`, {
      method: "POST",
      headers: tokenHeaders,
    });
    await attachStarted.promise;

    const stopping = stopBrowserBridgeServer(bridge.server);
    try {
      expect(stopBrowserBridgeServer(bridge.server)).toBe(stopping);
      expect(bridge.server.listening).toBe(false);
      expect(isBrowserRuntimeRunning(bridge.state)).toBe(false);
    } finally {
      releaseAttach.resolve();
    }

    await Promise.all([stopping, startRequest.catch(() => undefined)]);
  });

  it("serves a branded noVNC handoff with a safe manual fallback", async () => {
    const resolveToken = vi.fn((token: string) =>
      token === "valid-token" ? { noVncPort: 45678, password: "</script>&\"'" } : null,
    );
    const bridge = await startBridge({
      ...tokenAuth,
      resolveSandboxNoVncToken: resolveToken,
    });

    const unauth = await fetch(`${bridge.baseUrl}/sandbox/novnc?token=valid-token`);
    expect(unauth.status).toBe(401);
    expect(resolveToken).not.toHaveBeenCalled();

    const res = await fetch(`${bridge.baseUrl}/sandbox/novnc?token=valid-token`, {
      headers: tokenHeaders,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");

    const body = await res.text();
    const { document } = parseHTML(body);
    expect(document.querySelector("h1")?.textContent).toBe("Opening sandbox observer…");
    expect(document.querySelector('svg[role="img"]')?.getAttribute("aria-label")).toBe("OpenClaw");
    expect(document.querySelector('.mascot[aria-hidden="true"] svg')).not.toBeNull();
    const target =
      "http://127.0.0.1:45678/vnc.html#autoconnect=1&resize=remote&password=%3C%2Fscript%3E%26%22%27";
    const link = document.querySelector("a");
    expect(link?.getAttribute("href")).toBe(target);
    expect(link?.textContent).toBe("continue to the observer");
    const replace = vi.fn();
    expect(document.querySelectorAll("script")).toHaveLength(1);
    runInNewContext(document.querySelector("script")!.textContent!, {
      window: { location: { replace } },
    });
    expect(replace).toHaveBeenCalledExactlyOnceWith(target);
    expect(body).not.toContain("?password=");
  });
});
