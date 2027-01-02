import { EventEmitter } from "node:events";
import { runExec } from "openclaw/plugin-sdk/process-runtime";
import { isWSL2Sync } from "openclaw/plugin-sdk/runtime-env";
import { chromium, type BrowserContext, type ConnectOverCDPTransport } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openCdpWebSocket } from "./cdp.helpers.js";
import { connectOverCdpTransport } from "./pw-session-cdp-transport.js";
import { setFenceHttpCredentials, usesExtensionRelay } from "./pw-session-http-auth.js";

vi.mock("openclaw/plugin-sdk/process-runtime", { spy: true });
vi.mock("openclaw/plugin-sdk/runtime-env", { spy: true });
vi.mock("./cdp.helpers.js", { spy: true });

const connectOverCdpSpy = vi.spyOn(chromium, "connectOverCDP");

afterEach(() => {
  connectOverCdpSpy.mockReset();
  vi.mocked(openCdpWebSocket).mockReset();
  vi.mocked(runExec).mockReset();
  vi.mocked(isWSL2Sync).mockReset();
});

function mockPageInitializationFailure(
  wire: import("playwright-core").ConnectOverCDPTransport,
  sessionId: string,
  targetId: string,
  transition?: () => void,
) {
  connectOverCdpSpy.mockImplementationOnce((async (value: unknown) => {
    const transport = value as import("playwright-core").ConnectOverCDPTransport;
    wire.onmessage?.({
      method: "Target.attachedToTarget",
      params: {
        sessionId,
        targetInfo: { targetId, type: "page", browserContextId: "default-context" },
      },
    });
    transport.send({ id: 7, method: "Runtime.enable", sessionId });
    transition?.();
    const error = new Error("Timeout 1000ms exceeded");
    error.name = "TimeoutError";
    throw error;
  }) as never);
}

describe("Playwright CDP initialization diagnostics", () => {
  it("identifies the page target whose initialization blocks a cold connection", async () => {
    const closeWire = vi.fn();
    const wire: import("playwright-core").ConnectOverCDPTransport = {
      send: vi.fn(),
      close: closeWire,
    };
    mockPageInitializationFailure(wire, "stalled-session", "STALLED-PAGE");

    const connection = connectOverCdpTransport("http://127.0.0.1:18799", {
      timeout: 1000,
      headers: {},
      preparedTransport: wire,
    });
    await expect(connection).rejects.toThrow(
      'page target "STALLED-PAGE" did not respond during initialization',
    );
    await expect(connection).rejects.toThrow(
      "Close the target in the browser or provider dashboard",
    );
    expect(closeWire).toHaveBeenCalledOnce();
  });

  it("forgets unanswered commands when their page session detaches", async () => {
    const wire: import("playwright-core").ConnectOverCDPTransport = {
      send: vi.fn(),
      close: vi.fn(),
    };
    mockPageInitializationFailure(wire, "detached-session", "DETACHED-PAGE", () => {
      wire.onmessage?.({
        method: "Target.detachedFromTarget",
        params: { sessionId: "detached-session" },
      });
    });

    await expect(
      connectOverCdpTransport("http://127.0.0.1:18799", {
        timeout: 1000,
        headers: {},
        preparedTransport: wire,
      }),
    ).rejects.toThrow("Timeout 1000ms exceeded");
  });

  it("does not blame a target whose initialization command completed", async () => {
    const wire: import("playwright-core").ConnectOverCDPTransport = {
      send: vi.fn(),
      close: vi.fn(),
    };
    mockPageInitializationFailure(wire, "healthy-session", "HEALTHY-PAGE", () => {
      wire.onmessage?.({ id: 7, result: {} });
    });

    await expect(
      connectOverCdpTransport("http://127.0.0.1:18799", {
        timeout: 1000,
        headers: {},
        preparedTransport: wire,
      }),
    ).rejects.toThrow("Timeout 1000ms exceeded");
  });
});

it("gives Windows Chrome a Windows download path from WSL2", async () => {
  const localPath = "/tmp/playwright-artifacts-test";
  const windowsPath = String.raw`\\wsl.localhost\Ubuntu\tmp\playwright-artifacts-test`;
  vi.mocked(isWSL2Sync).mockReturnValue(true);
  vi.mocked(runExec).mockResolvedValue({ stdout: `${windowsPath}\n`, stderr: "" });
  const socket = new EventEmitter();
  const send = vi.fn((raw: string) => {
    const { id, method } = JSON.parse(raw);
    const result = method === "Browser.getVersion" ? { userAgent: "(Windows NT 10.0)" } : {};
    socket.emit("message", JSON.stringify({ id, result }));
  });
  vi.mocked(openCdpWebSocket).mockImplementationOnce(() => {
    queueMicrotask(() => socket.emit("open"));
    return Object.assign(socket, { send, close: vi.fn() }) as never;
  });
  const params = { behavior: "allowAndName", downloadPath: localPath, eventsEnabled: true };
  connectOverCdpSpy.mockImplementationOnce((async (transport: ConnectOverCDPTransport) => {
    for (const [id, method] of [
      [1, "Browser.getVersion"],
      [2, "Browser.setDownloadBehavior"],
    ] as const) {
      const { promise, resolve } = Promise.withResolvers<void>();
      Object.assign(transport, { onmessage: () => resolve() });
      transport.send({ id, method, params });
      await promise;
    }
    return {};
  }) as never);

  await connectOverCdpTransport("ws://127.0.0.1:18799", { timeout: 1000, headers: {} });
  expect(JSON.parse(send.mock.lastCall![0]).params.downloadPath).toBe(windowsPath);
  expect(params.downloadPath).toBe(localPath);
});

it.each([
  { label: "relay revision", revision: "openclaw-extension-relay", noDefaults: false, relay: true },
  { label: "noDefaults", revision: "chromium-123", noDefaults: true, relay: true },
  { label: "direct CDP", revision: "chromium-123", noDefaults: false, relay: false },
])("classifies $label and isolates native CDP auth", async ({ revision, noDefaults, relay }) => {
  const sent: Array<{ params?: { authChallengeResponse?: unknown } }> = [];
  let cdp: ConnectOverCDPTransport | undefined;
  const wire: ConnectOverCDPTransport = {
    send: (msg) => {
      sent.push(msg as { params?: { authChallengeResponse?: unknown } });
      const { id, method } = msg as { id?: number; method?: string };
      if (id !== undefined && method === "Browser.getVersion") {
        wire.onmessage?.({ id, result: { revision } });
      }
    },
    close: vi.fn<() => void>(),
  };
  connectOverCdpSpy.mockImplementationOnce((async (t: ConnectOverCDPTransport) => {
    cdp = t;
    t.send({ id: 1, method: "Browser.getVersion" });
    return {};
  }) as never);
  const opts = { timeout: 1000, headers: {}, preparedTransport: wire, noDefaults };
  const browser = await connectOverCdpTransport("http://127.0.0.1:18799", opts);
  const ctx = { browser: () => browser } as unknown as BrowserContext;
  expect(usesExtensionRelay(ctx)).toBe(relay);
  if (!relay) {
    for (const [sessionId, browserContextId] of Object.entries({ sel: "BC1", oth: "BC2" })) {
      const targetInfo = { targetId: `t-${sessionId}`, browserContextId };
      wire.onmessage?.({ method: "Target.attachedToTarget", params: { sessionId, targetInfo } });
    }
    await setFenceHttpCredentials(ctx, { username: "u", password: "p" }, "BC1");
    const reply = { response: "ProvideCredentials", username: "u", password: "p" };
    for (const [i, sessionId] of ["sel", "oth"].entries()) {
      const params = { requestId: `r${i}`, authChallengeResponse: reply };
      cdp?.send({ id: i + 2, sessionId, method: "Fetch.continueWithAuth", params });
    }
    const got = sent.slice(-2).map((m) => m.params?.authChallengeResponse);
    expect(got).toStrictEqual([reply, { response: "Default" }]);
  }
});
