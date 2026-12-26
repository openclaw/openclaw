import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { SsrFBlockedError } from "openclaw/plugin-sdk/security-runtime";
import { rawDataToString } from "openclaw/plugin-sdk/webhook-ingress";
import { WebSocketServer } from "openclaw/plugin-sdk/websocket-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listenOnLoopback } from "../../../test-support/hanging-loopback-server.js";
import * as cdpHelpers from "./cdp.helpers.js";
import {
  diagnoseChromeCdp,
  renderCdpPolicyTarget,
  renderCdpResolverCause,
} from "./chrome.diagnostics.js";
import * as chrome from "./chrome.js";
import { BrowserCdpEndpointBlockedError } from "./errors.js";
import { createBrowserRouteContext } from "./server-context.js";
import { makeBrowserProfile, makeBrowserServerState } from "./server-context.test-harness.js";

type ProbePhase = "http" | "handshake" | "command";

async function startCdpFixture(
  options: {
    hold?: ProbePhase;
    holdCommand?: boolean;
    advertisedUrl?: string;
    denyWith?: "redirect" | "blocked" | "not-found" | "redirect-to";
    redirectTo?: string;
    refuseUpgrade?: boolean;
  } = {},
) {
  const reached = {
    http: createDeferred<void>(),
    handshake: createDeferred<void>(),
    command: createDeferred<void>(),
  };
  const disconnected = {
    http: createDeferred<void>(),
    handshake: createDeferred<void>(),
    command: createDeferred<void>(),
  };
  const requests: string[] = [];
  const sockets = new Set<Socket>();
  let releaseUpgrade = () => {};
  let releaseCommand = () => {};
  const server = http.createServer((request, response) => {
    requests.push(request.url ?? "");
    request.socket.once("close", () => disconnected.http.resolve());
    reached.http.resolve();
    if (options.hold === "http") {
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"Browser":');
      return;
    }
    if (options.denyWith === "redirect") {
      response.writeHead(302, { location: "http://127.0.0.1:59999/json/version" });
      response.end();
      return;
    }
    if (options.denyWith === "blocked") {
      response.writeHead(403, { "content-type": "text/plain" });
      response.end("forbidden");
      return;
    }
    if (options.denyWith === "not-found") {
      response.writeHead(404, { "content-type": "text/plain" });
      response.end("not found");
      return;
    }
    if (options.denyWith === "redirect-to") {
      response.writeHead(302, {
        location: options.redirectTo ?? "http://127.0.0.1:59999/json/version",
      });
      response.end();
      return;
    }
    const port = (server.address() as AddressInfo).port;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        webSocketDebuggerUrl:
          options.advertisedUrl ?? `ws://127.0.0.1:${port}/devtools/browser/test`,
      }),
    );
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("end", () => socket.destroy());
    socket.on("close", () => {
      sockets.delete(socket);
    });
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  server.on("upgrade", (request, socket, head) => {
    socket.once("close", () => disconnected.handshake.resolve());
    if (options.refuseUpgrade) {
      socket.write("HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    releaseUpgrade = () =>
      wss.handleUpgrade(request, socket, head, (ws) => {
        ws.once("close", () => disconnected.command.resolve());
        ws.on("message", (raw) => {
          const message = JSON.parse(rawDataToString(raw)) as { id: number; method: string };
          expect(message.method).toBe("Browser.getVersion");
          releaseCommand = () =>
            ws.send(
              JSON.stringify({
                id: message.id,
                result: { product: "Chrome/Fixture" },
              }),
            );
          reached.command.resolve();
          if (options.hold !== "command" && !options.holdCommand) {
            releaseCommand();
          }
        });
      });
    reached.handshake.resolve();
    if (options.hold !== "handshake") {
      releaseUpgrade();
    }
  });
  const port = await listenOnLoopback(server);
  return {
    url: `http://127.0.0.1:${port}`,
    reached,
    requests,
    disconnected,
    releaseUpgrade: () => releaseUpgrade(),
    releaseCommand: () => releaseCommand(),
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await Promise.all([
        new Promise<void>((resolve) => {
          wss.close(() => resolve());
        }),
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
      ]);
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function cancellableProbe<T>(probing: Promise<T>) {
  const watchdog = new AbortController();
  try {
    return await Promise.race([
      probing,
      delay(2_000, "probe did not cancel", { signal: watchdog.signal }),
    ]);
  } finally {
    watchdog.abort();
  }
}

function fixtureProfile(url: string) {
  const state = makeBrowserServerState({
    profile: makeBrowserProfile({ cdpUrl: url, cdpPort: Number(new URL(url).port) }),
  });
  return createBrowserRouteContext({ getState: () => state }).forProfile();
}

describe("Chrome CDP diagnostic transport", () => {
  it("diagnoses stale command channels with the discovered WebSocket URL", async () => {
    const fixture = await startCdpFixture({ hold: "command" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const onDiagnostic = vi.fn();
      const probing = chrome.isChromeCdpReady(fixture.url, 1_000, 1_000, undefined, {
        onDiagnostic,
      });
      await fixture.reached.command.promise;
      await vi.advanceTimersByTimeAsync(1_100);

      await expect(probing).resolves.toBe(false);
      expect(onDiagnostic).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          ok: false,
          code: "websocket_health_command_timeout",
          wsUrl: `${fixture.url.replace("http:", "ws:")}/devtools/browser/test`,
        }),
      );
      await fixture.disconnected.command.promise;
    } finally {
      await fixture.close();
    }
  });

  it("gives the health command its full timeout after a delayed handshake", async () => {
    const fixture = await startCdpFixture({ hold: "handshake", holdCommand: true });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const probing = diagnoseChromeCdp(fixture.url, 1_000, 1_000);
      await fixture.reached.handshake.promise;
      await vi.advanceTimersByTimeAsync(600);
      fixture.releaseUpgrade();
      await fixture.reached.command.promise;
      await vi.advanceTimersByTimeAsync(600);
      fixture.releaseCommand();

      await expect(probing).resolves.toMatchObject({ ok: true });
    } finally {
      await fixture.close();
    }
  });

  it.each<ProbePhase>(["http", "handshake", "command"])(
    "cancels an in-flight %s probe without fallback or leftover sockets",
    async (phase) => {
      const fixture = await startCdpFixture({ hold: phase });
      const controller = new AbortController();
      const reason = new Error("diagnostic request cancelled");
      try {
        const probing = diagnoseChromeCdp(
          fixture.url,
          60_000,
          60_000,
          undefined,
          controller.signal,
        ).then(
          (result) => result,
          (error: unknown) => error,
        );
        await fixture.reached[phase].promise;
        controller.abort(reason);

        await expect(cancellableProbe(probing)).resolves.toBe(reason);
        await fixture.disconnected[phase].promise;
        expect(fixture.requests).toEqual(["/json/version"]);
      } finally {
        await fixture.close();
      }
    },
  );

  it("reports malformed advertised WebSocket URLs as a failed diagnostic", async () => {
    const fixture = await startCdpFixture({ advertisedUrl: "not-a-url" });
    try {
      await expect(diagnoseChromeCdp(fixture.url)).resolves.toMatchObject({
        ok: false,
        code: "websocket_handshake_failed",
      });
    } finally {
      await fixture.close();
    }
  });

  it("reports a denied discovery response through the reachability diagnostic", async () => {
    const fixture = await startCdpFixture({ denyWith: "redirect" });
    try {
      const onDiagnostic = vi.fn();
      await expect(
        chrome.isChromeReachable(fixture.url, 1_000, undefined, undefined, { onDiagnostic }),
      ).resolves.toBe(false);
      expect(onDiagnostic).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          ok: false,
          cdpUrl: fixture.url,
        }),
      );
    } finally {
      await fixture.close();
    }
  });

  it("carries the typed policy reason through a denied discovery response", async () => {
    const fixture = await startCdpFixture({});
    try {
      const blocked = await diagnoseChromeCdp(fixture.url, 1_000, 1_000, {
        hostnameAllowlist: ["cdp.example"],
      });
      expect(blocked).toMatchObject({
        ok: false,
        code: "ssrf_blocked",
        policyReason: "allowlist",
      });
    } finally {
      await fixture.close();
    }
  });

  it("falls back to a working bare WebSocket after discovery fails", async () => {
    const fixture = await startCdpFixture({ denyWith: "not-found" });
    try {
      const wsUrl = `${fixture.url.replace("http:", "ws:")}`;
      const onDiagnostic = vi.fn();
      await expect(
        chrome.isChromeReachable(wsUrl, 1_000, undefined, undefined, { onDiagnostic }),
      ).resolves.toBe(true);
      expect(onDiagnostic).not.toHaveBeenCalled();
      // Discovery ran first (404 on the HTTP path) before the socket fallback.
      expect(fixture.requests).toContain("/json/version");
    } finally {
      await fixture.close();
    }
  });

  it("reports the discovery denial when the bare WebSocket fallback also fails", async () => {
    const fixture = await startCdpFixture({ denyWith: "not-found", refuseUpgrade: true });
    try {
      const wsUrl = `${fixture.url.replace("http:", "ws:")}`;
      const onDiagnostic = vi.fn();
      await expect(
        chrome.isChromeReachable(wsUrl, 1_000, undefined, undefined, { onDiagnostic }),
      ).resolves.toBe(false);
      expect(onDiagnostic).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          ok: false,
          discoveryPhase: true,
        }),
      );
    } finally {
      await fixture.close();
    }
  });

  it("keeps the policy reason when the bare WebSocket fallback also fails", async () => {
    const fixture = await startCdpFixture({
      denyWith: "redirect-to",
      redirectTo: "http://blocked-destination.example/json/version",
      refuseUpgrade: true,
    });
    try {
      const wsUrl = `${fixture.url.replace("http:", "ws:")}`;
      const onDiagnostic = vi.fn();
      await expect(
        chrome.isChromeReachable(
          wsUrl,
          4_000,
          { blockedHostnames: ["blocked-destination.example"] },
          undefined,
          { onDiagnostic },
        ),
      ).resolves.toBe(false);
      expect(onDiagnostic).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          ok: false,
          discoveryPhase: true,
          policyReason: "blocklist",
        }),
      );
    } finally {
      await fixture.close();
    }
  });

  it("marks a policy-denied discovery redirect as the discovery phase", async () => {
    const fixture = await startCdpFixture({
      denyWith: "redirect-to",
      redirectTo: "http://blocked-destination.example/json/version",
    });
    try {
      const blocked = await diagnoseChromeCdp(fixture.url, 4_000, 1_000, {
        blockedHostnames: ["blocked-destination.example"],
      });
      expect(blocked).toMatchObject({
        ok: false,
        code: "ssrf_blocked",
        policyReason: "blocklist",
        discoveryPhase: true,
      });
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) {
        expect(blocked.redirectDestination).toBe("blocked-destination.example");
      }
    } finally {
      await fixture.close();
    }
  });

  it("marks a private-range redirect denial without a destination hostname", async () => {
    const fixture = await startCdpFixture({
      denyWith: "redirect-to",
      redirectTo: "http://localhost:19225/json/version",
    });
    try {
      const blocked = await diagnoseChromeCdp(fixture.url, 4_000, 1_000, {});
      expect(blocked).toMatchObject({
        ok: false,
        code: "ssrf_blocked",
        policyReason: "private",
        discoveryPhase: true,
      });
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) {
        // The private-range guard message names no hostname.
        expect(blocked.redirectDestination).toBeUndefined();
      }
    } finally {
      await fixture.close();
    }
  });

  it("extracts the destination from an allowlist denial message", () => {
    const error = new Error(
      "browser endpoint blocked by policy: Domain policy: Blocked hostname (not in allowlist): " +
        "blocked-destination.example. Permitted hostname patterns: allowed.example.",
    );
    expect(renderCdpPolicyTarget(error)).toBe("blocked-destination.example");
    expect(
      renderCdpPolicyTarget(
        new Error("Blocked hostname or private/internal/special-use IP address"),
      ),
    ).toBeUndefined();
    expect(renderCdpPolicyTarget(new Error("blocked: host:8080. review"))).toBeUndefined();
  });

  it("cancels discovery through the default-profile context", async () => {
    const fixture = await startCdpFixture({ hold: "http" });
    const controller = new AbortController();
    const reason = new Error("default profile probe cancelled");
    const profile = fixtureProfile(fixture.url);
    try {
      const probing = profile
        .isHttpReachable(60_000, controller.signal)
        .catch((error: unknown) => error);
      await fixture.reached.http.promise;
      controller.abort(reason);
      await expect(cancellableProbe(probing)).resolves.toBe(reason);
      await fixture.disconnected.http.promise;
      expect(fixture.requests).toEqual(["/json/version"]);
    } finally {
      await fixture.close();
    }
  });

  it("stops a profile while its readiness command is pending", async () => {
    const fixture = await startCdpFixture({ hold: "command" });
    vi.spyOn(chrome, "stopOwnedOpenClawChrome").mockResolvedValue({ status: "not-running" });
    const profile = fixtureProfile(fixture.url);
    let stopping: Promise<unknown> | undefined;
    try {
      const probing = profile.isReachable(60_000).catch((error: unknown) => error);
      await fixture.reached.command.promise;
      stopping = profile.stopRunningBrowser();
      await expect(cancellableProbe(probing)).resolves.toMatchObject({
        message: expect.stringContaining("lifecycle changed"),
      });
      await expect(stopping).resolves.toEqual({ stopped: true });
      await fixture.disconnected.command.promise;
    } finally {
      await fixture.close();
      await stopping;
    }
  });

  it("renders a resolver cause without the blocked-by-policy wrapper", () => {
    const dnsCause = Object.assign(new Error("getaddrinfo ENOTFOUND missing-cdp.invalid"), {
      code: "ENOTFOUND",
    });
    const blocked = new BrowserCdpEndpointBlockedError({ cause: dnsCause });
    expect(renderCdpResolverCause(blocked)).toBe("getaddrinfo ENOTFOUND missing-cdp.invalid");

    const noAddresses = new BrowserCdpEndpointBlockedError({
      cause: new Error("Unable to resolve hostname: missing-cdp.invalid"),
    });
    expect(renderCdpResolverCause(noAddresses)).toBe(
      "Unable to resolve hostname: missing-cdp.invalid",
    );

    expect(renderCdpResolverCause(new Error("totally unrelated"))).toBe("totally unrelated");
  });

  it("carries the policy reason and terminal DNS flag on a failed diagnostic", async () => {
    const blockedUrl = "http://100.64.250.4:9222";
    const privateBlock = Object.assign(
      new BrowserCdpEndpointBlockedError({
        cause: new SsrFBlockedError("Blocked hostname or private/internal/special-use IP address"),
      }),
      {},
    );
    vi.spyOn(cdpHelpers, "assertCdpEndpointAllowed").mockRejectedValue(privateBlock);
    try {
      await expect(diagnoseChromeCdp(blockedUrl, 1_000, 1_000, {})).resolves.toMatchObject({
        ok: false,
        code: "ssrf_blocked",
        policyReason: "private",
      });
    } finally {
      vi.restoreAllMocks();
    }

    const dnsCause = Object.assign(new Error("getaddrinfo EAI_AGAIN slow.test"), {
      code: "EAI_AGAIN",
    });
    vi.spyOn(cdpHelpers, "assertCdpEndpointAllowed").mockRejectedValue(
      new BrowserCdpEndpointBlockedError({ cause: dnsCause }),
    );
    try {
      await expect(
        diagnoseChromeCdp("http://slow.test:9222", 1_000, 1_000, {}),
      ).resolves.toMatchObject({
        ok: false,
        code: "dns_resolution_failed",
        dnsTerminal: false,
        message: "getaddrinfo EAI_AGAIN slow.test",
      });
    } finally {
      vi.restoreAllMocks();
    }
  });
});
