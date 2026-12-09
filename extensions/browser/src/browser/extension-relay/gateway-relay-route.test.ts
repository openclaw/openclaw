import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const resolveRequestClientIpMock = vi.fn();
vi.mock("openclaw/plugin-sdk/webhook-ingress", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/webhook-ingress")>()),
  resolveRequestClientIp: () => resolveRequestClientIpMock(),
}));

const getBrowserControlStateMock = vi.fn();
const startBrowserControlServiceFromConfigMock = vi.fn();
vi.mock("../../control-service.js", () => ({
  getBrowserControlState: () => getBrowserControlStateMock(),
  startBrowserControlServiceFromConfig: async () => {
    const state = await startBrowserControlServiceFromConfigMock();
    if (state) {
      getBrowserControlStateMock.mockReturnValue(state);
    }
    return state;
  },
}));

const ensureExtensionRelayForProfileMock = vi.fn();
vi.mock("./relay-lifecycle.js", () => ({
  ensureExtensionRelayForProfile: async (
    state: ReturnType<typeof stateWithExtensionProfile>,
    profile: { name: string; cdpPort: number },
  ) => {
    const result = await ensureExtensionRelayForProfileMock(state, profile);
    const relay = {
      ...result,
      ownership: "owned",
      port: profile.cdpPort,
      token: readExtensionRelayTokenMock(),
    };
    state.extensionRelays.set(profile.name, relay);
    return relay;
  },
}));

const resolveProfileMock = vi.fn();
vi.mock("../config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config.js")>()),
  resolveProfile: (...args: unknown[]) => resolveProfileMock(...args),
}));

vi.mock("./auth-release.js", () => ({ browserRelayAcceptsV2: false }));

const configState = vi.hoisted(() => ({ allowLegacyAuth: true }));
vi.mock("openclaw/plugin-sdk/runtime-config-snapshot", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/runtime-config-snapshot")>()),
  readRuntimeConfig: () => ({
    browser: { extensionRelay: { allowLegacyAuth: configState.allowLegacyAuth } },
  }),
}));

const attachExtensionWebSocketMock = vi.fn();
const authenticateExtensionWebSocketMock = vi.fn();
vi.mock("./relay-server.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./relay-server.js")>()),
  attachExtensionWebSocket: (...args: unknown[]) => attachExtensionWebSocketMock(...args),
  authenticateExtensionWebSocket: (...args: unknown[]) =>
    authenticateExtensionWebSocketMock(...args),
}));

const readExtensionRelayTokenMock = vi.fn();
vi.mock("./relay-auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./relay-auth.js")>()),
  readExtensionRelayToken: () => readExtensionRelayTokenMock(),
}));

import { BrowserRelayAuthV3Authority, invalidateBrowserRelayAuthV3Authority } from "./auth-v3.js";
import {
  disposeGatewayExtensionRelay,
  handleGatewayExtensionUpgrade,
} from "./gateway-relay-route.js";
import { maskedFrame } from "./relay-http.test-support.js";

const TOKEN = "a".repeat(64);
const ROTATED_TOKEN = "b".repeat(64);
const RELAY_PATH = "/browser/extension";
const PROFILE = { name: "chrome", driver: "extension", cdpPort: 18799 };

async function upgrade(request: IncomingMessage, head: Buffer = Buffer.alloc(0)) {
  const writes: string[] = [];
  let destroyed = false;
  const socket = Object.assign(new EventEmitter(), {
    write: (chunk: string) => {
      writes.push(chunk);
      return true;
    },
    end: (chunk: string, callback: () => void) => {
      writes.push(chunk);
      callback();
    },
    destroy: () => {
      destroyed = true;
    },
  }) as unknown as Duplex;
  const handled = await handleGatewayExtensionUpgrade(request, socket, head);
  return { handled, destroyed, response: writes.join("") };
}

function req(url = RELAY_PATH, headers: Record<string, string> = {}): IncomingMessage {
  return {
    url,
    socket: { localPort: 18789 },
    headers: { origin: "chrome-extension://abc", ...headers },
  } as IncomingMessage;
}

function relayReq(token = TOKEN, headers: Record<string, string> = {}): IncomingMessage {
  return req(RELAY_PATH, {
    "sec-websocket-protocol": `openclaw-extension-relay, openclaw-extension-token.${token}`,
    ...headers,
  });
}

function v3Req(url = RELAY_PATH): IncomingMessage {
  return req(url, { "sec-websocket-protocol": "openclaw-extension-relay.v3" });
}

function stateWithExtensionProfile() {
  return {
    profiles: new Map([["chrome", { profile: { ...PROFILE } }]]),
    extensionRelays: new Map(),
    resolved: {
      extensionRelayToken: TOKEN,
      profiles: { chrome: { driver: "extension" } },
    },
  };
}

beforeEach(() => {
  configState.allowLegacyAuth = true;
  resolveRequestClientIpMock.mockReturnValue(undefined);
  readExtensionRelayTokenMock.mockReturnValue(TOKEN);
  getBrowserControlStateMock.mockReturnValue(stateWithExtensionProfile());
  resolveProfileMock.mockReturnValue({ ...PROFILE });
});

afterEach(() => {
  disposeGatewayExtensionRelay();
  invalidateBrowserRelayAuthV3Authority();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function mockSuccessfulUpgrade() {
  const wsMod = await import("openclaw/plugin-sdk/websocket-runtime");
  const ws = Object.assign(new EventEmitter(), {
    readyState: 1,
    close: vi.fn(),
    terminate: vi.fn(),
    send: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
  });
  vi.spyOn(wsMod.WebSocketServer.prototype, "handleUpgrade").mockImplementation(
    (_req, _socket, _head, cb) => {
      (cb as (socket: unknown) => void)(ws);
    },
  );
}

describe("handleGatewayExtensionUpgrade", () => {
  it("ignores non-relay paths", async () => {
    const { handled } = await upgrade(req("/other"));
    expect(handled).toBe(false);
    expect(getBrowserControlStateMock).not.toHaveBeenCalled();
  });

  it("503s when authenticated lazy startup cannot enable browser control", async () => {
    getBrowserControlStateMock.mockReturnValue(null);
    startBrowserControlServiceFromConfigMock.mockResolvedValue(null);
    const result = await upgrade(relayReq());
    expect(result).toMatchObject({ handled: true, destroyed: true });
    expect(result.response).toContain("503");
    expect(startBrowserControlServiceFromConfigMock).toHaveBeenCalledOnce();
  });

  it("403s a non-extension origin", async () => {
    const { response } = await upgrade(relayReq(TOKEN, { origin: "https://evil.example" }));
    expect(response).toContain("403");
  });

  it("401s a missing, wrong, or length-mismatched token", async () => {
    for (const request of [req(), relayReq(ROTATED_TOKEN), relayReq("short")]) {
      expect((await upgrade(request)).response).toContain("401");
    }
    expect(ensureExtensionRelayForProfileMock).not.toHaveBeenCalled();
  });

  it("rejects relay secrets in the public request URL", async () => {
    expect((await upgrade(req("/browser/extension?token=" + TOKEN))).response).toContain("400");
    expect(ensureExtensionRelayForProfileMock).not.toHaveBeenCalled();
  });

  it("does not lazy-start or attach v3 before the in-band client proof succeeds", async () => {
    resolveRequestClientIpMock.mockReturnValue("203.0.113.20");
    getBrowserControlStateMock.mockReturnValue(null);
    startBrowserControlServiceFromConfigMock.mockResolvedValue(stateWithExtensionProfile());
    const bridge = { id: "v2-bridge" };
    ensureExtensionRelayForProfileMock.mockResolvedValue({ bridge });
    await mockSuccessfulUpgrade();

    const { handled } = await upgrade(v3Req());
    expect(handled).toBe(true);
    expect(authenticateExtensionWebSocketMock).toHaveBeenCalledOnce();
    expect(startBrowserControlServiceFromConfigMock).not.toHaveBeenCalled();
    expect(ensureExtensionRelayForProfileMock).not.toHaveBeenCalled();
    expect(attachExtensionWebSocketMock).not.toHaveBeenCalled();

    const authParams = authenticateExtensionWebSocketMock.mock.calls[0]?.[0] as {
      prepareAuthenticated: () => Promise<() => void>;
      resource: string;
      source: string;
    };
    expect(authParams).toMatchObject({
      audience: "gateway:18789",
      resource: "/browser/extension",
      source: "203.0.113.20",
    });
    const attach = await authParams.prepareAuthenticated();
    expect(startBrowserControlServiceFromConfigMock).toHaveBeenCalledOnce();
    expect(ensureExtensionRelayForProfileMock).toHaveBeenCalledOnce();
    expect(attachExtensionWebSocketMock).not.toHaveBeenCalled();
    attach();
    await expect
      .poll(() => attachExtensionWebSocketMock.mock.calls)
      .toContainEqual([
        bridge,
        expect.objectContaining({ readyState: 1 }),
        expect.any(BrowserRelayAuthV3Authority),
      ]);
  });

  it("rejects oversized direct-Gateway upgrade-head data before ws auth or lazy startup", async () => {
    const result = await upgrade(v3Req(), maskedFrame(Buffer.alloc(18 * 1024, 0x20)));
    const { response } = result;
    expect(result).toMatchObject({ handled: true, destroyed: true });
    expect(response.startsWith("HTTP/1.1 400 Bad Request\r\n")).toBe(true);
    expect(response.includes("auth.challenge")).toBe(false);
    expect(response.includes("auth.ok")).toBe(false);
    expect(authenticateExtensionWebSocketMock.mock.calls.length).toBe(0);
    expect(startBrowserControlServiceFromConfigMock.mock.calls.length).toBe(0);
    expect(ensureExtensionRelayForProfileMock.mock.calls.length).toBe(0);
    expect(attachExtensionWebSocketMock.mock.calls.length).toBe(0);
  });

  it("binds v3 to the actual listener and exact profile resource and refuses downgrade", async () => {
    await mockSuccessfulUpgrade();
    await upgrade(v3Req("/browser/extension?profile=chrome"));
    expect(authenticateExtensionWebSocketMock.mock.calls[0]?.[0]).toMatchObject({
      audience: "gateway:18789",
      resource: "/browser/extension?profile=chrome",
    });

    const duplicate = await upgrade(v3Req("/browser/extension?profile=chrome&profile=other"));
    expect(duplicate.response).toContain("400");

    const mixed = await upgrade(
      req("/browser/extension", {
        "sec-websocket-protocol": `openclaw-extension-relay.v3, openclaw-extension-relay, openclaw-extension-token.${TOKEN}`,
      }),
    );
    expect(mixed.response).toContain("400");
    const retired = await upgrade(
      req(RELAY_PATH, {
        "sec-websocket-protocol": "openclaw-extension-relay.v2",
        host: "127.0.0.1:19001",
      }),
    );
    expect(retired.response).toContain("426");
  });

  it("accepts legacy only while the explicit migration gate is enabled", async () => {
    configState.allowLegacyAuth = false;
    expect((await upgrade(relayReq())).response).toContain("401");
    expect(getBrowserControlStateMock).not.toHaveBeenCalled();
  });

  it.each(["policy", "key"] as const)(
    "rejects a legacy handshake when its %s changes during relay startup",
    async (change) => {
      ensureExtensionRelayForProfileMock.mockImplementationOnce(async () => {
        if (change === "policy") {
          configState.allowLegacyAuth = false;
        } else {
          readExtensionRelayTokenMock.mockReturnValue(ROTATED_TOKEN);
        }
        return { bridge: { id: "retired-auth" } };
      });
      const { response, destroyed } = await upgrade(relayReq());
      expect(response).toContain("503");
      expect(destroyed).toBe(true);
      expect(attachExtensionWebSocketMock).not.toHaveBeenCalled();
    },
  );

  it("authenticates against the live relay secret when Browser state is stale", async () => {
    readExtensionRelayTokenMock.mockReturnValue(ROTATED_TOKEN);
    const bridge = { id: "rotated-bridge" };
    ensureExtensionRelayForProfileMock.mockResolvedValue({ bridge });
    await mockSuccessfulUpgrade();

    expect((await upgrade(relayReq(TOKEN))).response).toContain("401");
    expect(ensureExtensionRelayForProfileMock).not.toHaveBeenCalled();

    const { handled } = await upgrade(relayReq(ROTATED_TOKEN));

    expect(handled).toBe(true);
    expect(ensureExtensionRelayForProfileMock).toHaveBeenCalledOnce();
    await expect
      .poll(() => attachExtensionWebSocketMock.mock.calls)
      .toContainEqual([
        bridge,
        expect.objectContaining({ readyState: 1 }),
        expect.any(BrowserRelayAuthV3Authority),
      ]);
  });
});
