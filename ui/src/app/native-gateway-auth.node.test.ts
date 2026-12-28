// @vitest-environment node
import { createHash, generateKeyPairSync, webcrypto } from "node:crypto";
import { MessageChannel, type MessagePort } from "node:worker_threads";
import {
  DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS,
  type ConnectParams,
} from "@openclaw/gateway-client/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { MockWebSocket, wsInstances } from "../api/gateway-socket.test-support.ts";
import { gatewaySuccessFrame } from "../test-helpers/gateway-frames.test-support.ts";
import { makeUiSettings } from "../test-helpers/settings-node.ts";
import { createStorageMock } from "../test-helpers/storage.ts";
import { createApplicationGateway } from "./gateway-store.ts";
import type { ApplicationGatewayOptions } from "./gateway.ts";
import { isNativeMobileHost, setNativeControlHost } from "./native-web-chrome.ts";
import { resolveApplicationStartupSettings } from "./startup-settings.ts";

const gatewayUrl = "wss://gateway.example/work/";
const scopes = ["operator.read", "operator.write"];
const nativeClient = {
  id: "openclaw-android",
  version: "test",
  mode: "ui",
  platform: "android",
  deviceFamily: "Android",
  instanceId: "native-installation",
} as const;
const keys = generateKeyPairSync("ed25519");
const publicKeyBytes = keys.publicKey.export({ format: "der", type: "spki" }).subarray(-32);
const deviceId = createHash("sha256").update(publicKeyBytes).digest("hex");
const nativeProof = {
  id: deviceId,
  publicKey: publicKeyBytes.toString("base64url"),
  signature: "opaque-native-signature",
};
const signedAt = 1_790_000_000_000;
type Challenge = { id: string; nonce: string; signedAt: number };
const identityKey = "openclaw-device-identity-v1";
const authKey = "openclaw.device.auth.v1:wss://gateway.example/work";

function expectNativeGrant(params: ConnectParams, auth: Record<string, string>) {
  expect(params.device?.id).toBe(deviceId);
  expect(params.scopes).toEqual(scopes);
  expect(params.auth).toEqual(auth);
}

function expectNoStoredCredentials(...storageKeys: string[]) {
  expect(storageKeys.map((key) => localStorage.getItem(key))).toEqual(storageKeys.map(() => null));
}

function store(key: string, value: unknown) {
  localStorage.setItem(key, JSON.stringify(value));
}

function challengeSocket(socket: RecordingSocket, nonce = "challenge-1", ts = signedAt) {
  socket.emitOpen();
  socket.emitMessage({ type: "event", event: "connect.challenge", payload: { nonce, ts } });
}

function deliverPort(port: MessagePort, source: unknown = null, origin = "", target = gatewayUrl) {
  window.dispatchEvent(
    Object.assign(new Event("message"), {
      data: JSON.stringify({ type: "openclaw.native-control-auth", gatewayUrl: target }),
      source,
      origin,
      ports: [port],
    }),
  );
}

class RecordingSocket extends MockWebSocket {
  readonly url: string;
  readonly connect = createDeferred<{ id: string; params: ConnectParams }>();
  constructor(url: string) {
    super(url);
    this.url = url;
  }
  readonly closed = createDeferred();
  override send(data: string) {
    super.send(data);
    const frame = JSON.parse(data);
    if (frame.method === "connect") {
      this.connect.resolve(frame);
    }
  }
  hello(id: string, deviceToken?: string) {
    this.emitMessage(
      gatewaySuccessFrame(id, {
        type: "hello-ok",
        protocol: 3,
        auth: { role: "operator", scopes, ...(deviceToken ? { deviceToken } : {}) },
      }),
    );
  }
  override close(code?: number, reason?: string) {
    super.close(code, reason);
    this.closed.resolve();
  }
}

function nativeAuthorization(
  challenge: Challenge,
  token = "synthetic-native-grant",
  kind: "token" | "password" | "deviceToken" = "deviceToken",
) {
  return {
    id: challenge.id,
    result: {
      client: nativeClient,
      scopes,
      auth: { [kind]: token },
      device: {
        ...nativeProof,
        signedAt: challenge.signedAt,
        nonce: challenge.nonce,
      },
    },
  };
}

describe("native authenticated Control UI", () => {
  let gateway: ReturnType<typeof createApplicationGateway> | undefined;
  let stopped = false;
  const ports: MessagePort[] = [];
  let bridge: {
    onmessage: ((event: { data: string }) => void) | null;
    postMessage: ReturnType<typeof vi.fn<(message: string) => void | Promise<unknown>>>;
  };

  function replyWith(authorize: (challenge: Challenge) => unknown = nativeAuthorization) {
    return (message: string) => {
      bridge.onmessage?.({ data: JSON.stringify(authorize(JSON.parse(message))) });
    };
  }

  function refuse(error: string) {
    return replyWith(({ id }) => ({ id, error }));
  }

  function respondWith(authorize: (challenge: Challenge) => unknown) {
    bridge.postMessage.mockImplementation(replyWith(authorize));
  }

  function authorizeWith(token: string) {
    respondWith((challenge) => nativeAuthorization(challenge, token));
  }

  function nativePort() {
    const channel = new MessageChannel();
    ports.push(channel.port1, channel.port2);
    const send = vi.spyOn(channel.port2, "postMessage");
    return { channel, send };
  }

  function currentSocket(nonce = "challenge-1", ts = signedAt) {
    const socket = wsInstances.at(-1);
    if (!(socket instanceof RecordingSocket)) {
      throw new Error("missing socket");
    }
    challengeSocket(socket, nonce, ts);
    return socket;
  }

  async function expectRejected(socket: RecordingSocket) {
    await socket.closed.promise;
    socket.emitClose(4008, "native authorization unavailable");
    expect(socket.sent).toEqual([]);
    expect(localStorage.getItem(identityKey)).toBeNull();
  }

  async function stopWithoutRetry(socketCount: number) {
    stopped = true;
    gateway!.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(wsInstances).toHaveLength(socketCount);
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    vi.spyOn(Math, "random").mockReturnValue(0);
    wsInstances.length = 0;
    const storage = createStorageMock();
    const location = new URL("https://gateway.example/work/dashboard/main");
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("sessionStorage", createStorageMock());
    vi.stubGlobal("location", location);
    vi.stubGlobal("navigator", {
      platform: "Linux aarch64",
      userAgent: "WebView",
      language: "en-US",
    });
    vi.stubGlobal("crypto", webcrypto);
    vi.stubGlobal("WebSocket", RecordingSocket);
    bridge = { onmessage: null, postMessage: vi.fn(replyWith()) };
    const host = Object.assign(new EventTarget(), {
      location,
      localStorage: storage,
      OpenClawNativeGatewayAuth: bridge,
      __OPENCLAW_NATIVE_CONTROL_AUTH__: {
        gatewayUrl,
        token: "legacy-bootstrap-token",
        password: "legacy-bootstrap-password",
        nativeConnectAuth: true,
      },
    });
    Object.assign(host, { top: host });
    vi.stubGlobal("window", host);
  });

  afterEach(() => {
    setNativeControlHost(false);
    gateway?.stop();
    gateway = undefined;
    window.dispatchEvent(new Event("pagehide"));
    for (const port of ports.splice(0)) {
      port.close();
    }
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    wsInstances.length = 0;
  });

  function createGateway(settings = makeUiSettings(gatewayUrl)) {
    const startup = resolveApplicationStartupSettings(settings, {
      pathname: window.location.pathname,
      search: "",
      hash: window.location.hash,
    });
    const pending = startup.pendingNativeControlAuth ?? null;
    const clientOptions: ApplicationGatewayOptions["clientOptions"] =
      startup.nativeClient ?? (pending ? {} : undefined);
    stopped = false;
    gateway = createApplicationGateway(startup.settings, "", "", {
      persistDefaultConnectionSettings: false,
      deferConnectionStart: pending?.deferBrowserStart === true,
      clientOptions,
    });
    if (pending) {
      void pending.admitted.then((admittedGatewayUrl) => {
        if (stopped || !clientOptions) {
          return;
        }
        clientOptions.nativeConnectAuth = pending.nativeConnectAuth;
        setNativeControlHost(true);
        gateway?.releaseDeferredConnection?.();
        gateway?.connect({ gatewayUrl: admittedGatewayUrl, token: "", password: "" });
      });
    }
    return startup;
  }
  function usePortTransport() {
    Reflect.deleteProperty(window, "__OPENCLAW_NATIVE_CONTROL_AUTH__");
    Object.assign(window, { OpenClawNativeGatewayAuth: undefined });
    window.location.hash = `nativeControlAuth=${encodeURIComponent(gatewayUrl)}`;
  }
  function connect(
    target = gatewayUrl,
    cachedToken = "obsolete-browser-secret",
    challenge = { nonce: "challenge-1", ts: signedAt },
  ) {
    createGateway(makeUiSettings(gatewayUrl, { token: cachedToken }));
    gateway!.connect({ gatewayUrl: target });
    return currentSocket(challenge.nonce, challenge.ts);
  }

  it("uses the approved native identity on older Android WebViews without starting a browser socket", async () => {
    vi.stubGlobal("navigator", {
      platform: "Linux armv8l",
      userAgent:
        "Mozilla/5.0 (Linux; Android 10; Pixel 8; wv) AppleWebKit/537.36 Version/4.0 Chrome/153.0.0.0 Mobile Safari/537.36",
      language: "en-US",
    });
    usePortTransport();
    const { channel, send } = nativePort();
    channel.port1.on("message", (message: string) => {
      channel.port1.postMessage(JSON.stringify(nativeAuthorization(JSON.parse(message))));
    });
    const deliver = (source: unknown, origin: string, target = gatewayUrl) =>
      deliverPort(channel.port2, source, origin, target);
    const startup = createGateway(makeUiSettings(gatewayUrl, { token: "obsolete-browser-secret" }));
    expect(startup.nativeClient).toBeNull();
    expect(startup.pendingNativeControlAuth?.deferBrowserStart).toBe(true);
    expect(startup.pendingNativeControlAuth?.nativeConnectAuth).toBeTypeOf("function");
    expect(isNativeMobileHost()).toBe(false);
    expect(wsInstances).toHaveLength(0);
    deliver(window, window.location.origin);
    deliver(null, "https://foreign.example");
    deliver(null, "", "wss://gateway.example/other/");
    await vi.advanceTimersByTimeAsync(0);
    expect(send).not.toHaveBeenCalled();
    expect(wsInstances).toHaveLength(0);
    expect(localStorage.getItem(identityKey)).toBeNull();
    deliver(null, "");
    await vi.advanceTimersByTimeAsync(0);
    const socket = currentSocket();
    const frame = await socket.connect.promise;
    expectNativeGrant(frame.params, { deviceToken: "synthetic-native-grant" });
    expect(send).toHaveBeenCalledOnce();
    expect(isNativeMobileHost()).toBe(true);
    expect(localStorage.getItem(identityKey)).toBeNull();
    expect(bridge.postMessage).not.toHaveBeenCalled();
  });

  it("challenges the active standalone browser socket before native admission and switches after a port", async () => {
    vi.stubGlobal("navigator", {
      platform: "Linux arm64",
      userAgent:
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/153.0.0.0 Mobile Safari/537.36",
      language: "en-US",
    });
    usePortTransport();
    const { channel, send } = nativePort();
    channel.port1.on("message", (message: string) => {
      channel.port1.postMessage(JSON.stringify(nativeAuthorization(JSON.parse(message))));
    });
    const deliver = (source: unknown, origin: string, target = gatewayUrl) =>
      deliverPort(channel.port2, source, origin, target);
    const startup = createGateway(makeUiSettings(gatewayUrl, { token: "obsolete-browser-secret" }));
    expect(startup.pendingNativeControlAuth?.deferBrowserStart).toBe(false);
    gateway!.connect({ gatewayUrl });
    expect(wsInstances).toHaveLength(1);
    const firstSocket = currentSocket("browser-challenge", signedAt);
    const firstFrame = await firstSocket.connect.promise;
    expect(firstFrame.params.auth).toMatchObject({ token: "obsolete-browser-secret" });
    deliver(window, window.location.origin);
    deliver(null, "https://foreign.example");
    deliver(null, "", "wss://gateway.example/other/");
    await vi.advanceTimersByTimeAsync(0);
    expect(send).not.toHaveBeenCalled();
    expect(wsInstances).toHaveLength(1);
    deliver(null, "");
    await vi.advanceTimersByTimeAsync(0);
    const nativeSocket = currentSocket("native-challenge", signedAt);
    const nativeFrame = await nativeSocket.connect.promise;
    expectNativeGrant(nativeFrame.params, { deviceToken: "synthetic-native-grant" });
    expect(send).toHaveBeenCalledOnce();
    expect(bridge.postMessage).not.toHaveBeenCalled();
  });

  it("uses the exact route from the admitted Android port", async () => {
    const routeGatewayUrl = "wss://gateway.example/openclaw//";
    const routeLocation = new URL("https://gateway.example/openclaw/");
    vi.stubGlobal("location", routeLocation);
    Object.assign(window, { location: routeLocation });
    Reflect.deleteProperty(window, "__OPENCLAW_NATIVE_CONTROL_AUTH__");
    Object.assign(window, { OpenClawNativeGatewayAuth: undefined });
    window.location.hash = `nativeControlAuth=${encodeURIComponent(routeGatewayUrl)}`;
    const { channel, send } = nativePort();
    channel.port1.on("message", (message: string) => {
      channel.port1.postMessage(JSON.stringify(nativeAuthorization(JSON.parse(message))));
    });
    const startup = createGateway(makeUiSettings(routeGatewayUrl));
    expect(startup.pendingNativeControlAuth?.gatewayUrl).toBe("wss://gateway.example/openclaw");
    deliverPort(channel.port2, null, "", routeGatewayUrl);
    await vi.advanceTimersByTimeAsync(0);
    const socket = currentSocket();
    expect(socket.url).toBe(routeGatewayUrl);
    const frame = await socket.connect.promise;
    expectNativeGrant(frame.params, { deviceToken: "synthetic-native-grant" });
    expect(send).toHaveBeenCalledOnce();
  });

  it.each(["legacy port", "native reply"] as const)(
    "retires a cancelled challenge before a late %s arrives",
    async (transport) => {
      let request: Challenge | undefined;
      if (transport === "legacy port") {
        usePortTransport();
        const startup = createGateway(
          makeUiSettings(gatewayUrl, { token: "obsolete-browser-secret" }),
        );
        expect(startup.pendingNativeControlAuth?.deferBrowserStart).toBe(true);
        expect(wsInstances).toHaveLength(0);
        stopped = true;
        gateway!.stop();
        const { channel, send } = nativePort();
        deliverPort(channel.port2);
        await vi.advanceTimersByTimeAsync(0);
        expect(send).not.toHaveBeenCalled();
        expect(wsInstances).toHaveLength(0);
        expect(vi.getTimerCount()).toBe(0);
        expect(localStorage.getItem(identityKey)).toBeNull();
        return;
      }
      bridge.postMessage.mockImplementation((message) => {
        request = JSON.parse(message);
      });
      const socket = connect();
      await vi.waitFor(() => expect(request).toBeDefined());
      stopped = true;
      gateway!.stop();
      bridge.onmessage?.({ data: JSON.stringify(nativeAuthorization(request!)) });
      await vi.advanceTimersByTimeAsync(0);
      expect(socket.sent).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      expect(localStorage.getItem(identityKey)).toBeNull();
    },
  );

  it.each([
    ["Android", "deviceToken"],
    ["WebKit", "deviceToken"],
    ["Tauri", "deviceToken"],
    ["Android", "token"],
    ["Android", "password"],
  ] as const)(
    "%s preserves the approved native %s grant and identity without browser credentials",
    async (transport, kind) => {
      const secret = kind === "deviceToken" ? "synthetic-native-grant" : "accepted-native-secret";
      const authorize = (challenge: Challenge) => nativeAuthorization(challenge, secret, kind);
      if (transport === "WebKit") {
        const handler = { postMessage: async (challenge: Challenge) => authorize(challenge) };
        Object.assign(window, {
          OpenClawNativeGatewayAuth: undefined,
          webkit: { messageHandlers: { OpenClawNativeGatewayAuth: handler } },
        });
      } else if (transport === "Tauri") {
        bridge.postMessage.mockImplementation((message) =>
          Promise.resolve(authorize(JSON.parse(message))),
        );
      } else {
        respondWith(authorize);
      }
      const socket = connect();
      const frame = await socket.connect.promise;
      expectNativeGrant(frame.params, { [kind]: secret });
      expect(frame.params.client).toMatchObject(nativeClient);
      if (transport !== "WebKit") {
        expect(bridge.postMessage).toHaveBeenCalledOnce();
      }
      expect(frame.params.device).toEqual({ ...nativeProof, nonce: "challenge-1", signedAt });
      expect(localStorage.getItem(identityKey)).toBeNull();
      socket.hello(frame.id, "synthetic-hello-grant");
      await vi.advanceTimersByTimeAsync(0);
      expectNoStoredCredentials(identityKey, authKey);
    },
  );

  it("connects an ingress-authenticated native session without a reusable Gateway credential", async () => {
    const ready = vi.fn();
    window.addEventListener("openclaw:native-gateway-auth-ready", ready, { once: true });
    Object.assign(window, {
      OpenClawNativeGatewayAuth: undefined,
      webkit: {
        messageHandlers: {
          OpenClawNativeGatewayAuth: {
            postMessage: async (challenge: Challenge) => {
              const reply = nativeAuthorization(challenge);
              return { ...reply, result: { ...reply.result, auth: {} } };
            },
          },
        },
      },
    });
    createGateway();
    expect(ready).toHaveBeenCalledOnce();
    gateway!.connect();
    const socket = currentSocket();
    await vi.advanceTimersByTimeAsync(0);
    expect(gateway!.snapshot.lastError).toBeFalsy();
    expect(socket.sent).toHaveLength(1);
    const frame = await socket.connect.promise;
    expectNativeGrant(frame.params, {});
    expect(frame.params.device).toEqual({ ...nativeProof, nonce: "challenge-1", signedAt });
    expect(bridge.postMessage).not.toHaveBeenCalled();
    socket.hello(frame.id);
    await vi.advanceTimersByTimeAsync(0);
    expect(gateway!.snapshot.phase).toBe("connected");
    expectNoStoredCredentials(identityKey, authKey);
  });

  type Rejection =
    | { kind: "credential"; auth: unknown }
    | { kind: "target"; target: string }
    | { kind: "unavailable"; failure: "missing bridge" | "wrong challenge" | "subframe" }
    | { kind: "challenge"; challenge: { nonce: string; ts: number } };
  it.each<Rejection>([
    { kind: "credential", auth: { bootstrapToken: "not-a-reusable-native-grant" } },
    { kind: "credential", auth: { token: "shared", deviceToken: "ambiguous-second-method" } },
    { kind: "credential", auth: { token: "" } },
    { kind: "credential", auth: undefined },
    { kind: "credential", auth: null },
    { kind: "credential", auth: [] },
    { kind: "credential", auth: "invalid" },
    { kind: "target", target: "wss://other.example/work/" },
    { kind: "target", target: "wss://gateway.example/other/" },
    { kind: "target", target: "wss://gateway.example/work/?tenant=other" },
    { kind: "unavailable", failure: "missing bridge" },
    { kind: "unavailable", failure: "wrong challenge" },
    { kind: "unavailable", failure: "subframe" },
    { kind: "challenge", challenge: { nonce: "invalid|challenge", ts: signedAt } },
    { kind: "challenge", challenge: { nonce: "challenge", ts: 0 } },
    { kind: "challenge", challenge: { nonce: "é".repeat(257), ts: signedAt } },
    { kind: "challenge", challenge: { nonce: "\u001c", ts: signedAt } },
    { kind: "challenge", challenge: { nonce: "\u0085", ts: signedAt } },
  ])("rejects invalid native authorization without browser fallback: %j", async (scenario) => {
    if (scenario.kind === "credential") {
      respondWith((challenge) => {
        const reply = nativeAuthorization(challenge);
        return { ...reply, result: { ...reply.result, auth: scenario.auth } };
      });
    } else if (scenario.kind === "unavailable") {
      if (scenario.failure === "missing bridge") {
        Object.assign(window, { OpenClawNativeGatewayAuth: undefined });
      } else if (scenario.failure === "subframe") {
        Object.assign(window, { top: {} });
      } else {
        respondWith((request) => nativeAuthorization({ ...request, nonce: "unrelated-challenge" }));
      }
    } else if (scenario.kind === "challenge") {
      bridge.postMessage.mockImplementation(refuse("Invalid gateway challenge"));
    }
    const socket = connect(
      scenario.kind === "target" ? scenario.target : gatewayUrl,
      scenario.kind === "challenge" ? "" : undefined,
      scenario.kind === "challenge" ? scenario.challenge : undefined,
    );
    await expectRejected(socket);
    if (scenario.kind === "credential") {
      const expected =
        scenario.auth !== null && typeof scenario.auth === "object" && !Array.isArray(scenario.auth)
          ? "The app sent Gateway sign-in details OpenClaw couldn’t use. Reconnect in the app."
          : "The app returned an invalid Gateway credential. Reconnect in the app.";
      expect(gateway!.snapshot.lastError).toBe(expected);
    } else if (scenario.kind === "target") {
      expect(bridge.postMessage).not.toHaveBeenCalled();
      expect(gateway!.snapshot.lastError).toBe(
        "This window was opened for a different Gateway address. Select the Gateway in the app.",
      );
    } else {
      expect(gateway!.snapshot.lastError).toBeTruthy();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(wsInstances).toHaveLength(1);
      if (scenario.kind === "unavailable" && scenario.failure === "missing bridge") {
        expect(gateway!.snapshot.lastError).toBe(
          "This window can’t get Gateway authorization from the app. Reopen it in the app.",
        );
      }
      if (scenario.kind === "challenge") {
        expect(bridge.postMessage).not.toHaveBeenCalled();
        expect(gateway!.snapshot.lastError).toBe(
          "OpenClaw couldn’t use the Gateway’s request to verify this connection.",
        );
        expect(vi.getTimerCount()).toBe(0);
      } else if (scenario.failure === "wrong challenge") {
        expect(gateway!.snapshot.lastError).toBe(
          "OpenClaw couldn’t use the app’s response to authorize this window. Reconnect in the app.",
        );
      }
    }
    expect(socket.sent).toEqual([]);
    expect(localStorage.getItem(identityKey)).toBeNull();
  });

  it("obtains the current native grant again when the dashboard reconnects", async () => {
    const first = connect();
    await first.connect.promise;
    authorizeWith("rotated-native-grant");
    gateway!.connect();
    const second = currentSocket("challenge-2", signedAt + 1);
    const frame = await second.connect.promise;
    expect(frame.params.auth).toEqual({ deviceToken: "rotated-native-grant" });
    expect(frame.params.device).toMatchObject({ id: deviceId, nonce: "challenge-2" });
    expect(bridge.postMessage).toHaveBeenCalledTimes(2);
  });

  it.each(["native refusal", "rejected promise", "silent bridge", "silent bridge stopped"])(
    "settles %s without browser credentials and cancels retries when stopped",
    async (failure) => {
      bridge.postMessage.mockImplementation(
        failure === "native refusal"
          ? refuse("Native grant unavailable")
          : () =>
              failure === "rejected promise"
                ? Promise.reject(new Error("Native connection ended"))
                : undefined,
      );
      const first = connect();
      if (failure.startsWith("silent bridge")) {
        await vi.waitFor(() => expect(bridge.postMessage).toHaveBeenCalledOnce());
        await vi.advanceTimersByTimeAsync(DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS / 2);
      }
      await expectRejected(first);
      expect(gateway!.snapshot.lastError).toBeTruthy();
      if (failure.startsWith("silent bridge")) {
        expect(gateway!.snapshot.lastError).toBe(
          "The app didn’t authorize this window in time. If it keeps happening, reconnect in the app.",
        );
      }
      if (failure === "silent bridge stopped") {
        expect(wsInstances).toHaveLength(1);
        await stopWithoutRetry(1);
        return;
      }

      authorizeWith("reconnected-native-grant");
      await vi.advanceTimersByTimeAsync(800);
      expect(wsInstances).toHaveLength(2);
      const second = currentSocket("recovered-challenge", signedAt + 1);
      const frame = await second.connect.promise;
      expectNativeGrant(frame.params, { deviceToken: "reconnected-native-grant" });
      expect(frame.params.device).toMatchObject({
        id: deviceId,
        nonce: "recovered-challenge",
        signedAt: signedAt + 1,
      });
      expect(bridge.postMessage).toHaveBeenCalledTimes(2);
      second.hello(frame.id);
      await vi.advanceTimersByTimeAsync(0);
      expect(gateway!.snapshot.phase).toBe("connected");
      expectNoStoredCredentials(identityKey, authKey);
      await stopWithoutRetry(2);
    },
  );

  it("slows reconnects after ten consecutive native refusals until a grant", async () => {
    bridge.postMessage.mockImplementation(refuse("Native grant unavailable"));
    let socket = connect();
    for (let attempt = 1; attempt < 10; attempt += 1) {
      await expectRejected(socket);
      await vi.advanceTimersByTimeAsync(15_000);
      socket = currentSocket(`refused-${attempt}`, signedAt + attempt);
    }
    await expectRejected(socket);
    expect(wsInstances).toHaveLength(10);
    expect(gateway!.snapshot.phase).toBe("connecting");
    await vi.advanceTimersByTimeAsync(60_000);
    gateway!.connect();
    await expectRejected(currentSocket("activated", signedAt + 10));
    expect(wsInstances).toHaveLength(11);
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    expect(wsInstances).toHaveLength(11);
    authorizeWith("recovered-native-grant");
    await vi.advanceTimersByTimeAsync(1);
    const recovered = currentSocket("recovered", signedAt + 11);
    const frame = await recovered.connect.promise;
    recovered.hello(frame.id);
    await vi.advanceTimersByTimeAsync(0);
    expect(gateway!.snapshot.phase).toBe("connected");

    bridge.postMessage.mockImplementation(refuse("Native grant unavailable"));
    recovered.emitClose(1006, "");
    await vi.advanceTimersByTimeAsync(800);
    await expectRejected(currentSocket("after-grant", signedAt + 12));
    await vi.advanceTimersByTimeAsync(1_360);
    expect(wsInstances).toHaveLength(14);
  });

  it("preserves the shipped iOS nonpersistent identity handoff", async () => {
    const deviceFamily = "iPhone";
    Object.assign(window, {
      __OPENCLAW_NATIVE_CONTROL_AUTH__: {
        gatewayUrl,
        client: { ...nativeClient, id: "openclaw-ios", platform: "iOS", deviceFamily, scopes },
      },
    });
    store(identityKey, {
      version: 1,
      deviceId,
      publicKey: publicKeyBytes.toString("base64url"),
      privateKey: keys.privateKey
        .export({ format: "der", type: "pkcs8" })
        .subarray(-32)
        .toString("base64url"),
      createdAtMs: 1,
    });
    store(authKey, {
      version: 1,
      deviceId,
      tokens: {
        operator: { token: "ios-existing-grant", role: "operator", scopes, updatedAtMs: 1 },
      },
    });
    const socket = connect(gatewayUrl, "");
    const frame = await socket.connect.promise;
    expectNativeGrant(frame.params, { deviceToken: "ios-existing-grant" });
    expect(frame.params.client).toMatchObject({
      id: "openclaw-ios",
      mode: "ui",
      platform: "iOS",
      deviceFamily,
      instanceId: nativeClient.instanceId,
    });
    expect(bridge.postMessage).not.toHaveBeenCalled();
  });
});
