/* @vitest-environment jsdom */
/* @vitest-environment-options {"url":"https://gateway.example/"} */

import { webcrypto } from "node:crypto";
import { MessageChannel } from "node:worker_threads";
import {
  DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS,
  type ConnectParams,
} from "@openclaw/gateway-client/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectErrorDetailCodes } from "../../../packages/gateway-protocol/src/connect-error-details.js";
import {
  CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE,
  CONTROL_UI_BOOTSTRAP_CONFIG_PATH,
} from "../../../src/gateway/control-ui-bootstrap-contract.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { MockWebSocket, wsInstances } from "../api/gateway-socket.test-support.ts";
import type { GatewayBrowserClientOptions, GatewayHelloOk } from "../api/gateway.ts";
import { storeDeviceAuthToken } from "../lib/nodes/index.ts";
import { createStorageMock } from "../test-helpers/storage.ts";
import { prepareApplicationStartup } from "./bootstrap-connection.ts";
import { bootstrapApplication, type ApplicationRuntime } from "./bootstrap.ts";
import { fetchControlUiResource } from "./browser-http.ts";
import {
  captureGatewayClients,
  createGatewayStoreTestStore,
  GATEWAY_STORE_TEST_HELLO,
} from "./gateway-store.test-support.ts";
import * as gatewayStore from "./gateway-store.ts";
import {
  loadSettings,
  loadUiPreferences,
  patchSettings,
  persistSessionToken,
  saveSettings,
} from "./settings.ts";
import * as staleChunkReload from "./stale-chunk-reload.ts";

const NATIVE_AUTH_KEY = "__OPENCLAW_NATIVE_CONTROL_AUTH__";
const originalUrl = window.location.href;
let runtime: ApplicationRuntime | undefined;

function setNativeAuth(auth: { gatewayUrl: string; token?: string; password?: string }) {
  window[NATIVE_AUTH_KEY] = auth;
}
function useGateway(settings?: Parameters<typeof createGatewayStoreTestStore>[0]) {
  const store = createGatewayStoreTestStore(settings);
  vi.spyOn(gatewayStore, "createApplicationGateway").mockReturnValue(store.gateway);
  return store;
}
async function startDocument() {
  runtime = bootstrapApplication();
  vi.spyOn(runtime.router, "start").mockResolvedValue(undefined);
  await runtime.start();
}
function mockBrowserHandoff() {
  const fetchMock = vi.fn<typeof fetch>(async () =>
    Response.json({ bootstrapToken: "owner-bootstrap", bootstrapProfile: "owner" }),
  );
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
    new URL(input instanceof Request ? input.url : input, window.location.href).pathname ===
    "/.well-known/openclaw/browser-bootstrap"
      ? fetchMock(input, init)
      : Promise.resolve(
          init?.method === "HEAD" ? Response.json({}) : new Response(null, { status: 401 }),
        ),
  );
  return fetchMock;
}
function rejectAuth(store: ReturnType<typeof useGateway>, code: string) {
  store.current().testOptions.onClose?.({
    code: 4008,
    reason: "connect failed",
    willRetry: false,
    error: { code: "INVALID_REQUEST", message: "authentication missing", details: { code } },
  });
}

beforeEach(() => {
  wsInstances.length = 0;
  vi.spyOn(Math, "random").mockReturnValue(0);
  vi.stubGlobal("localStorage", createStorageMock());
  vi.stubGlobal("sessionStorage", createStorageMock());
});

afterEach(() => {
  runtime?.stop();
  wsInstances.length = 0;
  runtime = undefined;
  delete window[NATIVE_AUTH_KEY];
  window.history.replaceState({}, "", originalUrl);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(["start", "connect", "plugins"])(
  "retires the %s config response when the application stops",
  async (entry) => {
    window.history.replaceState({}, "", "/focus/terminal");
    const store = useGateway();
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ basePath: "" }));
    vi.stubGlobal("fetch", fetchMock);
    runtime = bootstrapApplication();
    if (entry !== "start") {
      await runtime.start();
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10 * 60_000);
    }
    const previous = runtime.context.config.current;
    const response = createDeferred<Response>();
    fetchMock.mockClear();
    fetchMock.mockImplementation(async () => (await response.promise).clone());
    const refresh = vi.spyOn(runtime.context.config, "refresh");
    if (entry === "start") {
      await runtime.start();
    } else {
      store.current().testOptions.onHello?.({
        ...GATEWAY_STORE_TEST_HELLO,
        auth: { role: "operator", scopes: ["operator.read"] },
        ...(entry === "plugins" ? { features: { methods: ["plugins.controlUi.list"] } } : {}),
      });
    }
    expect(refresh).toHaveBeenCalledTimes(entry === "plugins" ? 2 : 1);
    const requests = refresh.mock.results.map((request) => {
      if (request.type !== "return") {
        throw new Error("expected a pending config refresh");
      }
      return request.value;
    });
    const signal = fetchMock.mock.calls.at(-1)?.[1]?.signal;

    runtime.stop();
    response.resolve(Response.json({ basePath: "", serverVersion: "retired-runtime" }));
    await Promise.all(requests);

    expect(runtime.context.config.current).toBe(previous);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(signal?.aborted).toBe(true);
  },
);

describe("startup config requests", () => {
  describe.each(["", "/mounted"])("configured Vite Gateway at %s", (mount) => {
    const gatewayUrl = "ws://127.0.0.1:18789" + mount;
    const proxyPath = "/__openclaw_dev_gateway__/" + encodeURIComponent(gatewayUrl);
    // Vite pins the running store to one Gateway, so isolate each initial selection.
    it.each([
      [gatewayUrl, "fixture-upstream", "Bearer fixture-upstream"],
      ["wss://gateway.example" + proxyPath + mount, "fixture-proxy", null],
      [gatewayUrl + "/other", "fixture-other", null],
    ] as const)(
      "scopes startup and refreshed config auth for %s",
      async (selected, token, expected) => {
        vi.stubGlobal("OPENCLAW_UI_DEV_GATEWAY", { gatewayUrl, proxyPath });
        window.history.replaceState({}, "", "/focus/terminal");
        const headers: (string | null)[] = [];
        vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
          if (url === proxyPath + mount + CONTROL_UI_BOOTSTRAP_CONFIG_PATH) {
            const request = new Headers(init?.headers);
            headers.push(
              request.get("X-OpenClaw-Gateway-Authorization") ?? request.get("Authorization"),
            );
          }
          return Response.json({ basePath: mount });
        });
        const store = useGateway({ settings: { ...loadSettings(), gatewayUrl: selected, token } });
        await startDocument();
        expect(store.gateway.connection.gatewayUrl).toBe(selected);
        expect(headers).toEqual([expected]);
        await runtime!.context.config.refresh();
        expect(headers).toEqual([expected, expected]);
      },
    );
  });

  it("scopes configuration auth to the document on startup and after Gateway changes", async () => {
    const remote = "wss://other.example";
    const { gateway } = useGateway({
      settings: { ...loadSettings(), gatewayUrl: remote, token: "fixture-remote" },
    });
    window.history.replaceState({}, "", "/focus/terminal");
    const headers: (string | null)[] = [];
    vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
      if (url === CONTROL_UI_BOOTSTRAP_CONFIG_PATH) {
        const request = new Headers(init?.headers);
        headers.push(
          request.get("X-OpenClaw-Gateway-Authorization") ?? request.get("Authorization"),
        );
      }
      return Response.json({ basePath: "" });
    });
    await startDocument();
    expect(headers).toEqual([null]);
    gateway.connect({ gatewayUrl: "wss://gateway.example", token: "fixture-local" });
    await runtime!.context.config.refresh();
    expect(headers.at(-1)).toBe("Bearer fixture-local");
    gateway.connect({ gatewayUrl: remote, token: "fixture-remote" });
    await runtime!.context.config.refresh();
    expect(headers.at(-1)).toBeNull();
    expect(headers).not.toContain("Bearer fixture-remote");
  });
  afterEach(() => document.documentElement.removeAttribute(CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE));

  it.each([
    { embedded: false, rejectBootstrap: false },
    { embedded: true, rejectBootstrap: false },
    { embedded: false, rejectBootstrap: true },
    { embedded: true, rejectBootstrap: true },
  ])(
    "waits for a device credential on bootstrap (embedded: $embedded, terminal rejection then manual retry: $rejectBootstrap)",
    async ({ embedded, rejectBootstrap }) => {
      window.history.replaceState({}, "", "/focus/terminal#bootstrapToken=fixture-bootstrap");
      if (embedded) {
        document.documentElement.setAttribute(
          CONTROL_UI_BOOTSTRAP_CONFIG_ATTRIBUTE,
          JSON.stringify({ basePath: "", serverVersion: "embedded" }),
        );
      }
      const fetchMock = vi.fn<typeof fetch>(async () =>
        Response.json({ basePath: "", serverVersion: "connected" }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const hello = {
        ...GATEWAY_STORE_TEST_HELLO,
        auth: { role: "operator", scopes: ["operator.read"], deviceToken: "fixture-device" },
      };
      const connections: GatewayBrowserClientOptions[] = [];
      captureGatewayClients((client, options) => {
        vi.spyOn(client, "start").mockImplementation(() => {});
        vi.spyOn(client, "request").mockRejectedValue(new Error("unexpected gateway request"));
        connections.push(options);
      });
      await startDocument();
      expect(fetchMock).not.toHaveBeenCalled();
      const { gateway, config } = runtime!.context;
      const initial = connections[0]!;
      expect(initial.bootstrapToken).toBe("fixture-bootstrap");
      expect(config.current.serverVersion).toBe(embedded ? "embedded" : null);
      if (rejectBootstrap) {
        initial.onClose?.({
          code: 4008,
          reason: "connect failed",
          willRetry: false,
          error: {
            code: "INVALID_REQUEST",
            message: "bootstrap token invalid",
            details: { code: ConnectErrorDetailCodes.AUTH_BOOTSTRAP_TOKEN_INVALID },
          },
        });
        expect(gateway.snapshot).toMatchObject({
          phase: "stopped",
          lastErrorCode: ConnectErrorDetailCodes.AUTH_BOOTSTRAP_TOKEN_INVALID,
        });
        expect(gateway.connection.bootstrapToken).toBe("");
        expect(config.current.serverVersion).toBe(embedded ? "embedded" : null);
        expect(connections).toHaveLength(1);
        expect(fetchMock).not.toHaveBeenCalled();

        gateway.connect({
          gatewayUrl: gateway.connection.gatewayUrl,
          token: "fixture-retry",
          password: "",
        });
        expect(connections[1]!.token).toBe("fixture-retry");
        expect(connections[1]!.bootstrapToken).toBeUndefined();
        initial.onHello?.(hello);
        expect(gateway.snapshot.phase).toBe("connecting");
        expect(fetchMock).not.toHaveBeenCalled();
      }
      connections.at(-1)!.onHello?.(hello);
      await expect.poll(() => config.current.serverVersion).toBe("connected");
      expect(gateway.snapshot.phase).toBe("connected");
      expect(connections).toHaveLength(rejectBootstrap ? 2 : 1);
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock.mock.calls[0]![0]).toBe(CONTROL_UI_BOOTSTRAP_CONFIG_PATH);
      expect(new Headers(fetchMock.mock.calls[0]![1]?.headers).get("Authorization")).toBe(
        "Bearer fixture-device",
      );
      gateway.connect();
      connections.at(-1)!.onHello?.(hello);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1]![0]).toBe(CONTROL_UI_BOOTSTRAP_CONFIG_PATH);
    },
  );

  it("waits for hello before fetching config when a stored device token is present", async () => {
    window.history.replaceState({}, "", "/focus/terminal");
    localStorage.setItem(
      "openclaw-device-identity-v1",
      JSON.stringify({
        version: 1,
        deviceId: "stored-device",
        publicKey: "AA",
        privateKey: "AA",
        createdAtMs: 1,
      }),
    );
    storeDeviceAuthToken({
      deviceId: "stored-device",
      gatewayUrl: "wss://gateway.example",
      role: "operator",
      token: "stored-token",
      scopes: ["operator.read"],
    });
    const fetchMock = vi.fn<typeof fetch>(async () =>
      Response.json({ basePath: "", serverVersion: "connected" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const connections: GatewayBrowserClientOptions[] = [];
    captureGatewayClients((client, options) => {
      vi.spyOn(client, "start").mockImplementation(() => {});
      vi.spyOn(client, "request").mockRejectedValue(new Error("unexpected gateway request"));
      connections.push(options);
    });
    await startDocument();
    expect(fetchMock).not.toHaveBeenCalled();
    connections[0]!.onHello?.({
      ...GATEWAY_STORE_TEST_HELLO,
      auth: { role: "operator", scopes: ["operator.read"], deviceToken: "stored-token" },
    });
    await expect.poll(() => runtime!.context.config.current.serverVersion).toBe("connected");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]![0]).toBe(CONTROL_UI_BOOTSTRAP_CONFIG_PATH);
    expect(new Headers(fetchMock.mock.calls[0]![1]?.headers).get("Authorization")).toBe(
      "Bearer stored-token",
    );
  });

  it.each([
    ["ordinary", "", null],
    ["token", "token=fixture-token&bootstrapToken=fixture-bootstrap", "Bearer fixture-token"],
    ["pending", "gatewayUrl=wss://other.example&bootstrapToken=fixture-bootstrap", null],
    ["remote", "bootstrapToken=fixture-bootstrap", null],
  ] as const)(
    "keeps the initial config request for %s startup",
    async (kind, fragment, authorization) => {
      if (kind === "remote") {
        patchSettings({ gatewayUrl: "wss://other.example" });
      }
      window.history.replaceState({}, "", `/focus/terminal#${fragment}`);
      vi.stubGlobal("WebSocket", MockWebSocket);
      const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ basePath: "" }));
      vi.stubGlobal("fetch", fetchMock);
      await startDocument();
      expect(runtime!.pendingGatewayConnection !== null).toBe(kind === "pending");
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock.mock.calls[0]![0]).toBe(CONTROL_UI_BOOTSTRAP_CONFIG_PATH);
      expect(
        new Headers(fetchMock.mock.calls[0]![1]?.headers).get("X-OpenClaw-Gateway-Authorization"),
      ).toBe(authorization);
    },
  );
});

describe("pending Gateway credentials", () => {
  it.each([
    ["wss://gateway.example", "Bearer document-gateway-token"],
    ["wss://gateway.example/other", null],
    ["wss://gateway.example?tenant=other", null],
    ["wss://other-gateway.example", null],
  ])(
    "scopes browser recovery credentials to the document Gateway (%s)",
    async (gatewayUrl, authorization) => {
      useGateway({
        settings: { ...loadSettings(), gatewayUrl, token: "document-gateway-token" },
      });
      const fetchMock = vi.fn<typeof fetch>(
        async (_url, init) =>
          new Response(null, {
            status: init?.method === "HEAD" ? 200 : 401,
            headers: { "content-type": "application/json" },
          }),
      );
      vi.stubGlobal("fetch", fetchMock);
      runtime = bootstrapApplication();
      await fetchControlUiResource("/__openclaw__/assistant-media");
      await expect
        .poll(() => fetchMock.mock.calls.filter(([, init]) => init?.method === "HEAD").length)
        .toBe(1);
      const [url, probeInit] = fetchMock.mock.calls.find(([, init]) => init?.method === "HEAD")!;
      expect(url).toBe("https://gateway.example/control-ui-config.json");
      expect(probeInit?.redirect).toBe(authorization ? "error" : "manual");
      const headers = new Headers(probeInit?.headers);
      expect(headers.get("Authorization")).toBeNull();
      expect(headers.get("X-OpenClaw-Gateway-Authorization")).toBe(authorization);
    },
  );

  it.each([
    { decision: "confirm", queryGatewayUrl: "" },
    { decision: "cancel", queryGatewayUrl: "" },
    { decision: "confirm", queryGatewayUrl: "wss://query-gateway.example" },
  ] as const)(
    "binds a reloaded bootstrap after another tab selects a remote ($decision, query: $queryGatewayUrl)",
    async ({ decision, queryGatewayUrl }) => {
      const sockets: RecordingWebSocket[] = [];
      class RecordingWebSocket extends MockWebSocket {
        constructor(readonly url: string) {
          super(url);
          sockets.push(this);
        }
        override close(code = 1000, reason = "") {
          this.emitClose(code, reason);
        }
        async connectFrame() {
          this.emitOpen();
          this.emitMessage({
            type: "event",
            event: "connect.challenge",
            payload: { nonce: "synthetic-challenge", ts: Date.now() },
          });
          await vi.waitFor(() => expect(this.sent).toHaveLength(1));
          const frame: { id: string; method: string; params: ConnectParams } = JSON.parse(
            this.sent[0]!,
          );
          expect(frame.method).toBe("connect");
          return frame;
        }
      }
      vi.stubGlobal("WebSocket", RecordingWebSocket);
      vi.stubGlobal("crypto", webcrypto);
      const bootstrapToken = "synthetic-bound-bootstrap";
      const originalGatewayUrl = "wss://gateway.example";
      const remoteGatewayUrl = "wss://other-gateway.example/openclaw";
      window.history.replaceState(
        {},
        "",
        `/settings/appearance#bootstrapToken=${bootstrapToken}&bootstrapProfile=owner`,
      );
      const probe = createDeferred<Response>();
      const fetchMock = vi.fn<typeof fetch>(() => probe.promise);
      vi.stubGlobal("fetch", fetchMock);
      const reload = vi
        .spyOn(staleChunkReload, "reloadControlUiDocument")
        .mockImplementation(() => {});
      const startSocket = async () => {
        await startDocument();
        return sockets.at(-1)!;
      };
      const originalSocket = await startSocket();
      const firstConnect = await originalSocket.connectFrame();
      expect(originalSocket.url).toBe(originalGatewayUrl);
      expect(firstConnect.params.auth?.bootstrapToken).toBe(bootstrapToken);
      if (queryGatewayUrl) {
        window.history.replaceState(
          {},
          "",
          `/settings/appearance?gatewayUrl=${encodeURIComponent(queryGatewayUrl)}`,
        );
      }
      originalSocket.emitMessage({
        type: "res",
        id: firstConnect.id,
        ok: false,
        error: {
          code: "UNAVAILABLE",
          message: "protocol mismatch: OpenClaw updated; reload this page to continue",
          details: {
            code: ConnectErrorDetailCodes.PROTOCOL_MISMATCH,
            gatewayBuildId: "replacement-build",
            reloadRequired: true,
          },
        },
      });
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());

      patchSettings({ gatewayUrl: remoteGatewayUrl });
      expect(loadUiPreferences().gatewayUrl).toBe(remoteGatewayUrl);
      expect(runtime!.context.gateway.connection.gatewayUrl).toBe(originalGatewayUrl);
      probe.resolve(new Response(null, { status: 200 }));
      await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
      const destination = reload.mock.calls[0]![0]!;
      runtime!.stop();
      window.history.replaceState({}, "", destination);

      const remoteSocket = await startSocket();
      const remoteConnect = await remoteSocket.connectFrame();
      expect(remoteSocket.url).toBe(remoteGatewayUrl);
      expect(remoteConnect.params.auth?.bootstrapToken).toBeUndefined();
      expect(runtime!.pendingGatewayConnection?.gatewayUrl).toBe(originalGatewayUrl);
      expect(loadUiPreferences().gatewayUrl).toBe(remoteGatewayUrl);
      expect(window.location.hash).toBe("");

      if (decision === "confirm") {
        runtime!.confirmPendingGatewayConnection();
        const confirmedSocket = sockets.at(-1)!;
        const confirmedConnect = await confirmedSocket.connectFrame();
        expect(confirmedSocket.url).toBe(originalGatewayUrl);
        expect(confirmedConnect.params.auth?.bootstrapToken).toBe(bootstrapToken);
        expect(confirmedConnect.params.scopes).toContain("operator.admin");
        expect(loadUiPreferences().gatewayUrl).toBe(originalGatewayUrl);
      } else {
        runtime!.cancelPendingGatewayConnection();
        runtime!.confirmPendingGatewayConnection();
        expect(sockets).toHaveLength(2);
        expect(remoteSocket.sent).toEqual([JSON.stringify(remoteConnect)]);
        expect(runtime!.context.gateway.connection.gatewayUrl).toBe(remoteGatewayUrl);
        expect(loadUiPreferences().gatewayUrl).toBe(remoteGatewayUrl);
      }
      expect(runtime!.pendingGatewayConnection).toBeNull();
      for (const storage of [localStorage, sessionStorage]) {
        for (let index = 0; index < storage.length; index++) {
          expect(storage.getItem(storage.key(index)!)).not.toContain(bootstrapToken);
        }
      }
    },
  );

  it.each([
    [ConnectErrorDetailCodes.AUTH_TOKEN_MISSING, false],
    [ConnectErrorDetailCodes.AUTH_PASSWORD_MISSING, true],
  ] as const)(
    "recovers %s through its same-origin handoff (retry unavailable: %s) without changing the route",
    async (authCode, retryUnavailable) => {
      window.history.replaceState({}, "", "/settings/appearance?keep=yes#section");
      const initialUrl = window.location.href;
      const store = useGateway();
      const fetchMock = mockBrowserHandoff();
      await startDocument();
      expect(fetchMock).not.toHaveBeenCalled();

      if (retryUnavailable) {
        const revision = store.gateway.connectionRevision;
        store.current().testOptions.onClose?.({
          code: 4008,
          reason: "connect failed",
          error: { code: "UNAVAILABLE", message: "Gateway temporarily unavailable" },
          willRetry: false,
        });
        expect(store.gateway.snapshot).toMatchObject({
          phase: "stopped",
          lastErrorCode: "UNAVAILABLE",
        });
        expect(fetchMock).not.toHaveBeenCalled();

        store.gateway.connect();
        expect(store.gateway.connectionRevision).toBe(revision);
      }

      rejectAuth(store, authCode);

      await vi.waitFor(() =>
        expect(store.gateway.connection.bootstrapToken).toBe("owner-bootstrap"),
      );
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock).toHaveBeenCalledWith(
        "/.well-known/openclaw/browser-bootstrap",
        expect.objectContaining({
          method: "GET",
          credentials: "same-origin",
          cache: "no-store",
          redirect: "error",
        }),
      );
      expect(store.current().testOptions.bootstrapProfile).toBe("owner");
      expect(window.location.href).toBe(initialUrl);
    },
  );

  it.each(["native client", "unconfirmed Gateway"])(
    "does not replace the %s authentication flow with a browser handoff",
    async (flow) => {
      window.history.replaceState({}, "", "/settings/appearance");
      const store = useGateway();
      if (flow === "native client") {
        window[NATIVE_AUTH_KEY] = {
          gatewayUrl: store.gateway.connection.gatewayUrl,
          client: {
            id: "openclaw-ios",
            mode: "ui",
            platform: "iOS 27.0.0",
            deviceFamily: "iPhone",
            scopes: ["operator.read"],
          },
        };
      } else {
        window.history.replaceState(
          {},
          "",
          "/settings/appearance?gatewayUrl=wss%3A%2F%2Fother-gateway.example",
        );
      }
      const fetchMock = mockBrowserHandoff();
      await startDocument();
      rejectAuth(store, ConnectErrorDetailCodes.AUTH_TOKEN_MISSING);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(store.clients).toHaveLength(1);
    },
  );

  it("keeps the saved browser Gateway selection until native fragment admission", () => {
    const savedGatewayUrl = "wss://saved.example";
    const pageGatewayUrl = "wss://gateway.example";
    saveSettings({ ...loadSettings(), gatewayUrl: savedGatewayUrl });
    persistSessionToken(savedGatewayUrl, "saved-token");
    window.history.replaceState(
      {},
      "",
      `/#nativeControlAuth=${encodeURIComponent(pageGatewayUrl)}`,
    );

    const initial = prepareApplicationStartup();

    expect(initial.startup.pendingNativeControlAuth?.gatewayUrl).toBe(pageGatewayUrl);
    expect(initial.settings.gatewayUrl).toBe(savedGatewayUrl);
    expect(loadSettings()).toMatchObject({ gatewayUrl: savedGatewayUrl, token: "saved-token" });
    const app = bootstrapApplication(initial);
    expect(app.context.gateway.connection.gatewayUrl).toBe(savedGatewayUrl);
    app.stop();
  });

  it("defers browser Gateway startup for an Android WebView native hint", async () => {
    vi.stubGlobal("navigator", {
      language: "en-US",
      platform: "Linux armv8l",
      userAgent:
        "Mozilla/5.0 (Linux; Android 10; Pixel 8; wv) AppleWebKit/537.36 Version/4.0 Chrome/153.0.0.0 Mobile Safari/537.36",
    });
    const store = useGateway();
    const start = vi.spyOn(store.gateway, "start");
    window.history.replaceState(
      {},
      "",
      `/#nativeControlAuth=${encodeURIComponent("wss://gateway.example")}`,
    );
    const fetchMock = vi.fn(async () => Response.json({ basePath: "" }));
    vi.stubGlobal("fetch", fetchMock);
    await startDocument();
    expect(start).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(localStorage.getItem("openclaw-device-identity-v1")).toBeNull();
  });

  it.each([
    { suffix: "", explicit: false },
    { suffix: "&token=synthetic", explicit: false },
    { suffix: "&bootstrapToken=synthetic", explicit: false },
    { suffix: "&gatewayUrl=wss://gateway.example/openclaw", explicit: true },
  ])(
    "preserves native route spelling and settles only implicit choices: $suffix",
    async ({ suffix, explicit }) => {
      vi.stubGlobal("navigator", {
        language: "en-US",
        platform: "Linux armv8l",
        userAgent:
          "Mozilla/5.0 (Linux; Android 10; Pixel 8; wv) AppleWebKit/537.36 Version/4.0 Chrome/153.0.0.0 Mobile Safari/537.36",
      });
      vi.stubGlobal("WebSocket", MockWebSocket);
      vi.stubGlobal("crypto", webcrypto);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json({ basePath: "" })),
      );
      const seen: GatewayBrowserClientOptions[] = [];
      captureGatewayClients((_client, options) => {
        seen.push(options);
      });
      const routeGatewayUrl = "wss://gateway.example/openclaw//";
      window.history.replaceState(
        {},
        "",
        `/openclaw/settings/appearance#nativeControlAuth=${encodeURIComponent(routeGatewayUrl)}${suffix}`,
      );
      runtime = bootstrapApplication();
      vi.spyOn(runtime.router, "start").mockResolvedValue(undefined);
      await runtime.start();
      expect(seen).toHaveLength(0);
      const pageUrl = "wss://gateway.example/openclaw";
      expect(runtime.pendingGatewayConnection?.gatewayUrl).toBe(suffix ? pageUrl : undefined);
      const channel = new MessageChannel();
      try {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: JSON.stringify({
              type: "openclaw.native-control-auth",
              gatewayUrl: routeGatewayUrl,
            }),
            origin: "",
            ports: [channel.port2 as unknown as MessagePort],
          }),
        );
        await vi.waitFor(() => expect(seen).toHaveLength(1));
        expect(seen[0]?.nativeConnectAuth).toBeTypeOf("function");
        expect(seen[0]?.url).toBe(routeGatewayUrl);
        expect(runtime.pendingGatewayConnection?.gatewayUrl).toBe(explicit ? pageUrl : undefined);
        if (!explicit) {
          expect(runtime.confirmPendingGatewayConnection()).toBe(false);
          expect(seen).toHaveLength(1);
        }
      } finally {
        channel.port1.close();
        channel.port2.close();
      }
    },
  );

  it.each([
    { path: "/", savedSessionKey: "main", expected: "admitted" },
    { path: "/chat", savedSessionKey: "agent:main:saved", expected: "admitted" },
    { path: "/chat/main", savedSessionKey: "agent:main:saved", expected: "explicit" },
    {
      path: "/chat",
      savedSessionKey: "agent:main:saved",
      admittedSessionKey: "global",
      admittedSelectedAgentId: "work",
      rosterAgents: ["main", "work"],
      globalScope: true,
      expected: "work",
    },
  ])(
    "resolves native admission landing through the real startup resolver and router for $path",
    async ({
      path,
      savedSessionKey,
      admittedSessionKey = "agent:main:admitted",
      admittedSelectedAgentId,
      rosterAgents = ["main"],
      globalScope = false,
      expected,
    }) => {
      vi.stubGlobal("navigator", {
        language: "en-US",
        platform: "Linux armv8l",
        userAgent:
          "Mozilla/5.0 (Linux; Android 10; Pixel 8; wv) AppleWebKit/537.36 Version/4.0 Chrome/153.0.0.0 Mobile Safari/537.36",
      });
      vi.stubGlobal("WebSocket", MockWebSocket);
      vi.stubGlobal("crypto", webcrypto);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json({ basePath: "" })),
      );
      const savedGatewayUrl = "wss://saved.example";
      const pageGatewayUrl = "wss://gateway.example";
      saveSettings({
        ...loadSettings(),
        gatewayUrl: savedGatewayUrl,
        sessionKey: savedSessionKey,
        lastActiveSessionKey: savedSessionKey,
      });
      saveSettings(
        {
          ...loadSettings(),
          gatewayUrl: pageGatewayUrl,
          sessionKey: admittedSessionKey,
          lastActiveSessionKey: admittedSessionKey,
          ...(admittedSelectedAgentId ? { selectedAgentId: admittedSelectedAgentId } : {}),
        },
        { selectGateway: false },
      );
      const roster = {
        defaultId: "main",
        mainKey: "main",
        scope: globalScope ? "global" : "per-sender",
        agents: rosterAgents.map((id) => ({ id, kind: "agent" })),
      };
      const store = createGatewayStoreTestStore({
        deferConnectionStart: true,
        configureClient(client) {
          client.request.mockImplementation(async (method: string, params?: unknown) => {
            if (method === "agents.list") {
              return roster;
            }
            if (method === "sessions.resolve") {
              return {
                ok: true,
                key: (params as { key?: string } | undefined)?.key,
                agentId: "main",
              };
            }
            throw new Error(`Unexpected Gateway request: ${method}`);
          });
        },
      });
      vi.spyOn(gatewayStore, "createApplicationGateway").mockReturnValue(store.gateway);
      window.history.replaceState(
        {},
        "",
        `${path}#nativeControlAuth=${encodeURIComponent(pageGatewayUrl)}`,
      );
      runtime = bootstrapApplication();
      const start = runtime.start();
      const channel = new MessageChannel();
      try {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: JSON.stringify({
              type: "openclaw.native-control-auth",
              gatewayUrl: pageGatewayUrl,
            }),
            origin: "",
            ports: [channel.port2 as unknown as MessagePort],
          }),
        );
        await vi.waitFor(() => expect(store.clients).toHaveLength(1));
        store.current().testOptions.onHello?.({
          ...GATEWAY_STORE_TEST_HELLO,
          auth: { role: "operator", scopes: ["operator.read", "operator.write"] },
          snapshot: {
            sessionDefaults: {
              defaultAgentId: "main",
              mainKey: "main",
              ...(globalScope ? { mainSessionKey: "global", scope: "global" } : {}),
            },
          },
        } as unknown as GatewayHelloOk);
        await start;
        if (expected === "admitted") {
          await vi.waitFor(() => expect(window.location.pathname).toContain("admitted"));
        } else if (expected === "work") {
          await vi.waitFor(() => expect(window.location.pathname).toBe("/chat/work"));
        } else {
          expect(window.location.pathname).toBe("/chat/main");
        }
        expect(runtime!.context.gateway.snapshot.sessionKey).toBe(admittedSessionKey);
      } finally {
        channel.port1.close();
        channel.port2.close();
      }
    },
  );

  it.each(["pending", "untouched", "history", "reconnect"] as const)(
    "resolves a startup-installed session after late admission: %s",
    async (action) => {
      const original = createDeferred<{ ok: false }>();
      let originalClient = true;
      const resolution = createDeferred<{ ok: true; key: string; agentId: string }>();
      vi.stubGlobal("WebSocket", MockWebSocket);
      vi.stubGlobal("crypto", webcrypto);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json({ basePath: "" })),
      );
      const savedGatewayUrl = "wss://saved.example";
      const admittedGatewayUrl = "wss://gateway.example";
      saveSettings({
        ...loadSettings(),
        gatewayUrl: savedGatewayUrl,
        sessionKey: "agent:main:saved",
        lastActiveSessionKey: "agent:main:saved",
      });
      saveSettings(
        {
          ...loadSettings(),
          gatewayUrl: admittedGatewayUrl,
          sessionKey: "agent:main:admitted",
          lastActiveSessionKey: "agent:main:admitted",
        },
        { selectGateway: false },
      );
      const store = createGatewayStoreTestStore({
        configureClient(client) {
          const savedClient = originalClient;
          originalClient = false;
          client.request.mockImplementation(async (method: string, params?: unknown) => {
            if (method === "agents.list") {
              return {
                defaultId: "main",
                mainKey: "main",
                scope: "per-sender",
                agents: [{ id: "main", kind: "agent" }],
              };
            }
            if (method === "sessions.resolve") {
              if ((params as { key?: string })?.key === "agent:main:admitted") {
                return resolution.promise;
              }
              if (
                action === "pending" &&
                (params as { key?: string })?.key === "agent:main:saved"
              ) {
                return savedClient ? original.promise : { ok: false };
              }
              return {
                ok: true,
                key: (params as { key?: string } | undefined)?.key,
                agentId: "main",
              };
            }
            throw new Error(`Unexpected Gateway request: ${method}`);
          });
        },
      });
      vi.spyOn(gatewayStore, "createApplicationGateway").mockReturnValue(store.gateway);
      window.history.replaceState(
        {},
        "",
        `/chat#nativeControlAuth=${encodeURIComponent(admittedGatewayUrl)}`,
      );
      runtime = bootstrapApplication();
      const start = runtime.start();
      const hello = {
        ...GATEWAY_STORE_TEST_HELLO,
        auth: { role: "operator", scopes: ["operator.read", "operator.write"] },
        snapshot: { sessionDefaults: { defaultAgentId: "main", mainKey: "main" } },
      } as unknown as GatewayHelloOk;
      await vi.waitFor(() => expect(store.clients).toHaveLength(1));
      const browserClient = store.current();
      browserClient.testOptions.onHello?.(hello);
      if (action === "pending") {
        await vi.waitFor(() =>
          expect(store.current().request).toHaveBeenCalledWith(
            "sessions.resolve",
            expect.objectContaining({ key: "agent:main:saved" }),
            expect.anything(),
          ),
        );
      } else {
        await start;
      }
      await vi.waitFor(() => expect(window.location.pathname).toContain("saved"));
      const channel = new MessageChannel();
      try {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: JSON.stringify({
              type: "openclaw.native-control-auth",
              gatewayUrl: admittedGatewayUrl,
            }),
            origin: "",
            ports: [channel.port2 as unknown as MessagePort],
          }),
        );
        await vi.waitFor(() => expect(store.clients).toHaveLength(2));
        store.current().testOptions.onHello?.(hello);
        await vi.waitFor(() =>
          expect(store.current().request).toHaveBeenCalledWith(
            "sessions.resolve",
            expect.objectContaining({ key: "agent:main:admitted" }),
            expect.anything(),
          ),
        );
        if (action === "pending") {
          original.resolve({ ok: false });
          await start;
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 0);
          });
          expect(browserClient.request).toHaveBeenCalledWith(
            "sessions.resolve",
            expect.objectContaining({ key: "agent:main:saved" }),
            expect.objectContaining({ signal: expect.objectContaining({ aborted: true }) }),
          );
          expect(store.current().request).not.toHaveBeenCalledWith(
            "sessions.resolve",
            expect.objectContaining({ key: "agent:main:saved" }),
            expect.anything(),
          );
        }
        const saved = window.location.pathname;
        expect(runtime.context.gateway.connection.gatewayUrl).toBe(admittedGatewayUrl);
        if (action === "history") {
          for (const path of ["/chat/main", saved]) {
            window.history.replaceState({}, "", path);
            window.dispatchEvent(new PopStateEvent("popstate"));
          }
        } else if (action === "reconnect") {
          const revision = store.gateway.connectionRevision;
          store.gateway.connect({ gatewayUrl: admittedGatewayUrl, token: "fixture-new" });
          expect(store.gateway.connectionRevision).toBeGreaterThan(revision);
          store.current().testOptions.onHello?.(hello);
        }
        resolution.resolve({ ok: true, key: "agent:main:admitted", agentId: "main" });
        if (action === "history" || action === "reconnect") {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 0);
          });
          expect(window.location.pathname).toBe(saved);
          return;
        }
        await vi.waitFor(() => expect(window.location.pathname).toContain("admitted"));
        expect(runtime.context.gateway.snapshot.sessionKey).toBe("agent:main:admitted");
      } finally {
        channel.port1.close();
        channel.port2.close();
      }
    },
  );

  it("preserves explicit Home navigation while the admitted session resolves", async () => {
    vi.stubGlobal("navigator", {
      language: "en-US",
      platform: "Linux armv8l",
      userAgent:
        "Mozilla/5.0 (Linux; Android 10; Pixel 8; wv) AppleWebKit/537.36 Version/4.0 Chrome/153.0.0.0 Mobile Safari/537.36",
    });
    vi.stubGlobal("WebSocket", MockWebSocket);
    vi.stubGlobal("crypto", webcrypto);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ basePath: "" })),
    );
    const pageGatewayUrl = "wss://gateway.example";
    saveSettings({
      ...loadSettings(),
      gatewayUrl: "wss://saved.example",
      sessionKey: "agent:main:saved",
    });
    saveSettings(
      {
        ...loadSettings(),
        gatewayUrl: pageGatewayUrl,
        sessionKey: "agent:main:admitted",
        lastActiveSessionKey: "agent:main:admitted",
      },
      { selectGateway: false },
    );
    const sessionResolution = createDeferred<{ ok: true; key: string; agentId: string }>();
    const store = createGatewayStoreTestStore({
      deferConnectionStart: true,
      configureClient(client) {
        client.request.mockImplementation(async (method: string) => {
          if (method === "agents.list") {
            return {
              defaultId: "main",
              mainKey: "main",
              scope: "per-sender",
              agents: [{ id: "main", kind: "agent" }],
            };
          }
          if (method === "sessions.resolve") {
            return sessionResolution.promise;
          }
          throw new Error("Unexpected Gateway request: " + method);
        });
      },
    });
    vi.spyOn(gatewayStore, "createApplicationGateway").mockReturnValue(store.gateway);
    window.history.replaceState(
      {},
      "",
      "/chat#nativeControlAuth=" + encodeURIComponent(pageGatewayUrl),
    );
    runtime = bootstrapApplication();
    const start = runtime.start();
    const channel = new MessageChannel();
    try {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "openclaw.native-control-auth",
            gatewayUrl: pageGatewayUrl,
          }),
          origin: "",
          ports: [channel.port2 as unknown as MessagePort],
        }),
      );
      await vi.waitFor(() => expect(store.clients).toHaveLength(1));
      store.current().testOptions.onHello?.({
        ...GATEWAY_STORE_TEST_HELLO,
        auth: { role: "operator", scopes: ["operator.read", "operator.write"] },
        snapshot: { sessionDefaults: { defaultAgentId: "main", mainKey: "main" } },
      } as unknown as GatewayHelloOk);
      await vi.waitFor(() =>
        expect(store.current().request).toHaveBeenCalledWith(
          "sessions.resolve",
          expect.objectContaining({ key: "agent:main:admitted" }),
          expect.anything(),
        ),
      );
      window.history.pushState({}, "", "/chat/main");
      sessionResolution.resolve({ ok: true, key: "agent:main:admitted", agentId: "main" });
      await start;
      expect(window.location.pathname).toBe("/chat/main");
    } finally {
      channel.port1.close();
      channel.port2.close();
    }
  });

  it.each([
    { kind: "token", choice: "confirm" },
    { kind: "bootstrapToken", choice: "confirm" },
    { kind: "token", choice: "cancel" },
    { kind: "bootstrapToken", choice: "cancel" },
    { kind: "token", choice: "native" },
    { kind: "bootstrapToken", choice: "native" },
  ] as const)(
    "holds an implicit page $kind until selection ($choice)",
    async ({ kind, choice }) => {
      vi.stubGlobal("navigator", {
        language: "en-US",
        platform: "Linux",
        userAgent: "Android WebView",
      });
      vi.stubGlobal("WebSocket", MockWebSocket);
      vi.stubGlobal("crypto", webcrypto);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json({ basePath: "" })),
      );
      const saved = "wss://saved.example";
      const page = "wss://gateway.example";
      saveSettings({
        ...loadSettings(),
        gatewayUrl: saved,
        sessionKey: "agent:main:prior",
        lastActiveSessionKey: "agent:main:prior",
      });
      const prior = loadSettings();
      expect(prior.gatewayUrl).toBe(saved);
      expect(prior.sessionKey).toBe("agent:main:prior");
      const seen: GatewayBrowserClientOptions[] = [];
      captureGatewayClients((_client, options) => {
        seen.push(options);
      });
      window.history.replaceState(
        {},
        "",
        `/settings/appearance#nativeControlAuth=${encodeURIComponent(page)}&${kind}=synthetic-page`,
      );
      runtime = bootstrapApplication();
      vi.spyOn(runtime.router, "start").mockResolvedValue(undefined);
      await runtime.start();
      expect(runtime.pendingGatewayConnection?.gatewayUrl).toBe(page);
      expect(runtime.context.gateway.connection).toMatchObject({
        gatewayUrl: saved,
        token: prior.token,
        bootstrapToken: "",
      });
      expect(loadSettings()).toMatchObject({
        gatewayUrl: saved,
        token: prior.token,
        sessionKey: prior.sessionKey,
        lastActiveSessionKey: prior.lastActiveSessionKey,
      });
      if (choice === "cancel") {
        runtime.cancelPendingGatewayConnection();
        expect(runtime.pendingGatewayConnection).toBeNull();
        expect(runtime.confirmPendingGatewayConnection()).toBe(false);
        expect(seen).toHaveLength(0);
        expect(loadSettings().sessionKey).toBe(prior.sessionKey);
        return;
      }
      if (choice === "native") {
        const channel = new MessageChannel();
        try {
          window.dispatchEvent(
            new MessageEvent("message", {
              data: JSON.stringify({ type: "openclaw.native-control-auth", gatewayUrl: page }),
              origin: "",
              ports: [channel.port2 as unknown as MessagePort],
            }),
          );
          await vi.waitFor(() => expect(seen).toHaveLength(1));
          expect(runtime.pendingGatewayConnection).toBeNull();
          expect(runtime.context.gateway.connection).toMatchObject({
            gatewayUrl: page,
            token: "",
            bootstrapToken: "",
          });
          expect(seen[0]?.nativeConnectAuth).toBeTypeOf("function");
        } finally {
          channel.port1.close();
          channel.port2.close();
        }
        return;
      }
      runtime.context.gateway.showNativeRecovery?.();
      expect(seen).toHaveLength(0);
      expect(runtime.confirmPendingGatewayConnection()).toBe(true);
      expect(seen).toHaveLength(1);
      expect(runtime.context.gateway.connection).toMatchObject({
        gatewayUrl: page,
        [kind]: "synthetic-page",
      });
      expect(seen[0]?.nativeConnectAuth).toBeUndefined();
    },
  );

  it.each([
    { linkGatewayUrl: "wss://saved.example", action: "confirm" },
    { linkGatewayUrl: "wss://gateway.example", action: "match" },
    { linkGatewayUrl: "wss://gateway.example/", action: "match" },
    { linkGatewayUrl: "wss://GATEWAY.example:443/", action: "match" },
    { linkGatewayUrl: "wss://gateway.example/route/", action: "confirm" },
    { linkGatewayUrl: "wss://gateway.example/?route=other", action: "confirm" },
    { linkGatewayUrl: "wss://saved.example", action: "cancel" },
    { linkGatewayUrl: "wss://saved.example", action: "bootstrap" },
  ])(
    "reconciles an explicit Gateway link against the admitted native destination ($action $linkGatewayUrl)",
    async ({ linkGatewayUrl, action }) => {
      const expectedPending = action !== "match";
      vi.stubGlobal("navigator", {
        language: "en-US",
        platform: "Linux armv8l",
        userAgent:
          "Mozilla/5.0 (Linux; Android 10; Pixel 8; wv) AppleWebKit/537.36 Version/4.0 Chrome/153.0.0.0 Mobile Safari/537.36",
      });
      vi.stubGlobal("WebSocket", MockWebSocket);
      vi.stubGlobal("crypto", webcrypto);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json({ basePath: "" })),
      );
      const savedGatewayUrl = "wss://saved.example";
      const pageGatewayUrl = "wss://gateway.example";
      saveSettings({ ...loadSettings(), gatewayUrl: savedGatewayUrl });
      const seen: GatewayBrowserClientOptions[] = [];
      captureGatewayClients((_client, options) => {
        seen.push(options);
      });
      const credential =
        action === "bootstrap" ? "bootstrapToken=link-bootstrap" : "token=link-token";
      window.history.replaceState(
        {},
        "",
        `/settings/appearance?gatewayUrl=${encodeURIComponent(linkGatewayUrl)}#${credential}&nativeControlAuth=${encodeURIComponent(pageGatewayUrl)}`,
      );
      runtime = bootstrapApplication();
      const notify = vi.fn();
      const unsubscribe = runtime.subscribePendingGateway(notify);
      expect(runtime.pendingGatewayConnection?.gatewayUrl).toBe(linkGatewayUrl);
      expect(runtime.confirmPendingGatewayConnection()).toBe(false);
      expect(loadSettings().token).not.toBe("link-token");
      vi.spyOn(runtime.router, "start").mockResolvedValue(undefined);
      await runtime.start();
      expect(seen).toHaveLength(0);
      const channel = new MessageChannel();
      try {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: JSON.stringify({
              type: "openclaw.native-control-auth",
              gatewayUrl: pageGatewayUrl,
            }),
            origin: "",
            ports: [channel.port2 as unknown as MessagePort],
          }),
        );
        await vi.waitFor(() => expect(seen).toHaveLength(1));
        expect(seen[0]?.nativeConnectAuth).toBeTypeOf("function");
        expect(runtime.context.gateway.connection).toMatchObject({ token: "", bootstrapToken: "" });
        expect(runtime.context.gateway.connection.gatewayUrl).toBe(pageGatewayUrl);
        expect(runtime.pendingGatewayConnection?.gatewayUrl ?? null).toBe(
          expectedPending ? linkGatewayUrl : null,
        );
        expect(notify).toHaveBeenCalledTimes(expectedPending ? 0 : 1);
        unsubscribe();
        if (action === "cancel") {
          runtime.cancelPendingGatewayConnection();
          expect(runtime.confirmPendingGatewayConnection()).toBe(false);
          expect(seen).toHaveLength(1);
          expect(loadSettings().token).not.toBe("link-token");
        } else if (expectedPending) {
          expect(runtime.confirmPendingGatewayConnection()).toBe(true);
          expect(runtime.context.gateway.connection.gatewayUrl).toBe(linkGatewayUrl);
          expect(seen).toHaveLength(2);
          expect(seen[1]?.nativeConnectAuth).toBeUndefined();
          expect(runtime.context.gateway.connection).toMatchObject({
            token: action === "bootstrap" ? "" : "link-token",
            bootstrapToken: action === "bootstrap" ? "link-bootstrap" : "",
          });
          expect(runtime.pendingGatewayConnection).toBeNull();
        } else {
          expect(runtime.confirmPendingGatewayConnection()).toBe(false);
        }
      } finally {
        channel.port1.close();
        channel.port2.close();
      }
    },
  );

  it("retains a pending Gateway confirmation while native admission is deferred", () => {
    vi.stubGlobal("navigator", {
      language: "en-US",
      platform: "Linux armv8l",
      userAgent:
        "Mozilla/5.0 (Linux; Android 10; Pixel 8; wv) AppleWebKit/537.36 Version/4.0 Chrome/153.0.0.0 Mobile Safari/537.36",
    });
    window.history.replaceState(
      {},
      "",
      `/settings/appearance?gatewayUrl=${encodeURIComponent("wss://other-gateway.example")}#nativeControlAuth=${encodeURIComponent("wss://gateway.example")}`,
    );
    runtime = bootstrapApplication();
    expect(runtime.pendingGatewayConnection?.gatewayUrl).toBe("wss://other-gateway.example");
    expect(runtime.confirmPendingGatewayConnection()).toBe(false);
    expect(runtime.pendingGatewayConnection?.gatewayUrl).toBe("wss://other-gateway.example");
    runtime.stop();
    runtime = undefined;
  });

  it("reuses an unchanged transport but replaces the browser client on native admission", () => {
    const authorize = vi.fn<NonNullable<GatewayBrowserClientOptions["nativeConnectAuth"]>>();
    let admitted = false;
    const store = createGatewayStoreTestStore({
      nativeAuthForGateway: () => (admitted ? authorize : undefined),
    });
    store.gateway.connect();
    const browser = store.current();
    browser.testOptions.onHello?.(GATEWAY_STORE_TEST_HELLO);
    const reconnect = vi.spyOn(browser, "reconnectNow").mockImplementation(() => {});
    store.gateway.connect();
    expect(reconnect).toHaveBeenCalledOnce();
    expect(store.current()).toBe(browser);
    admitted = true;
    store.gateway.connect();
    expect(store.current()).not.toBe(browser);
    expect(store.current().testOptions.nativeConnectAuth).toBe(authorize);
    expect(reconnect).toHaveBeenCalledOnce();
    store.gateway.stop();
  });

  it("pauses connection attempts until deferred native admission releases", () => {
    const store = createGatewayStoreTestStore({ deferConnectionStart: true });
    store.gateway.connect();
    expect(store.clients).toHaveLength(0);
    store.gateway.releaseDeferredConnection?.();
    store.gateway.connect();
    expect(store.clients).toHaveLength(1);
  });

  it("opens manual recovery and keeps the deferred connection on the native path", () => {
    const store = createGatewayStoreTestStore({ deferConnectionStart: true });
    store.gateway.connect();
    expect(store.clients).toHaveLength(0);
    store.gateway.showNativeRecovery?.();
    expect(store.gateway.snapshot).toMatchObject({
      nativeAdmission: "recovery",
      lastError: null,
    });
    expect(store.clients).toHaveLength(0);
    expect(store.gateway.isConnectionDeferred?.()).toBe(true);
    store.gateway.connect();
    expect(store.clients).toHaveLength(0);
    store.gateway.releaseDeferredConnection?.();
    expect(store.gateway.isConnectionDeferred?.()).toBe(false);
    store.gateway.connect();
    expect(store.clients).toHaveLength(1);
  });

  it.each([false, true])(
    "handles late admission after manual recovery (browser takeover: %s)",
    async (takeover) => {
      vi.stubGlobal("navigator", {
        language: "en-US",
        platform: "Linux armv8l",
        userAgent:
          "Mozilla/5.0 (Linux; Android 10; Pixel 8; wv) AppleWebKit/537.36 Version/4.0 Chrome/153.0.0.0 Mobile Safari/537.36",
      });
      vi.stubGlobal("WebSocket", MockWebSocket);
      vi.stubGlobal("crypto", webcrypto);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => Response.json({ basePath: "" })),
      );
      window.history.replaceState(
        {},
        "",
        `/settings/appearance${takeover ? "?gatewayUrl=wss%3A%2F%2Fbrowser.example" : ""}#nativeControlAuth=${encodeURIComponent("wss://gateway.example")}`,
      );
      const seen: GatewayBrowserClientOptions[] = [];
      captureGatewayClients((_client, options) => {
        seen.push(options);
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        runtime = bootstrapApplication();
        vi.spyOn(runtime.router, "start").mockResolvedValue(undefined);
        await runtime.start();
        expect(runtime.context.gateway.snapshot.nativeAdmission).toBe("pending");
        expect(runtime.context.gateway.isConnectionDeferred?.()).toBe(true);
        await vi.advanceTimersByTimeAsync(DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS + 1);
        expect(runtime.context.gateway.snapshot.nativeAdmission).toBe("pending");
        expect(seen).toHaveLength(0);
        runtime.context.gateway.showNativeRecovery?.();
        expect(seen).toHaveLength(0);
        expect(runtime.context.gateway.snapshot).toMatchObject({
          nativeAdmission: "recovery",
          lastError: null,
        });
        expect(runtime.context.gateway.isConnectionDeferred?.()).toBe(true);
        if (takeover) {
          expect(runtime.confirmPendingGatewayConnection()).toBe(true);
          expect(seen).toHaveLength(1);
          expect(seen[0]?.url).toBe("wss://browser.example");
        }
        const channel = new MessageChannel();
        try {
          window.dispatchEvent(
            new MessageEvent("message", {
              data: JSON.stringify({
                type: "openclaw.native-control-auth",
                gatewayUrl: "wss://gateway.example",
              }),
              origin: "",
              ports: [channel.port2 as unknown as MessagePort],
            }),
          );
          await vi.advanceTimersByTimeAsync(0);
          expect(seen).toHaveLength(1);
          if (takeover) {
            expect(seen[0]?.nativeConnectAuth).toBeUndefined();
            expect(runtime.context.gateway.connection.gatewayUrl).toBe("wss://browser.example");
          } else {
            expect(seen[0]?.nativeConnectAuth).toBeTypeOf("function");
            expect(seen[0]?.url).toBe("wss://gateway.example");
          }
          expect(runtime.context.gateway.isConnectionDeferred?.()).toBe(false);
        } finally {
          channel.port1.close();
          channel.port2.close();
        }
      } finally {
        vi.useRealTimers();
        runtime?.stop();
        runtime = undefined;
      }
    },
  );

  it("keeps automatic browser sign-in recovery when a native hint is pending", async () => {
    window.history.replaceState(
      {},
      "",
      `/settings/appearance#nativeControlAuth=${encodeURIComponent("wss://gateway.example")}`,
    );
    const store = useGateway();
    const fetchMock = mockBrowserHandoff();
    await startDocument();
    rejectAuth(store, ConnectErrorDetailCodes.AUTH_TOKEN_MISSING);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    expect(store.gateway.connection.bootstrapToken).toBe("owner-bootstrap");
  });

  it("re-scopes credentials before confirming a changed Gateway URL", () => {
    const currentGatewayUrl = "wss://gateway.example/openclaw";
    const nextGatewayUrl = "wss://other-gateway.example/openclaw";
    persistSessionToken(nextGatewayUrl, "next-token");
    setNativeAuth({
      gatewayUrl: currentGatewayUrl,
      token: "old-token",
      password: "old-password",
    });
    window.history.replaceState({}, "", `/#gatewayUrl=${encodeURIComponent(nextGatewayUrl)}`);
    runtime = bootstrapApplication();

    runtime.confirmPendingGatewayConnection();

    expect(runtime.context.gateway.connection).toMatchObject({
      gatewayUrl: nextGatewayUrl,
      token: "next-token",
      password: "",
    });
    persistSessionToken(nextGatewayUrl, "");
  });

  it("keeps a different Gateway's paired-device token off document config requests", async () => {
    const gatewayUrl = "ws://localhost";
    setNativeAuth({ gatewayUrl });
    window.history.replaceState({}, "", "/settings/appearance");
    const store = useGateway({ settings: { ...loadSettings(), gatewayUrl, token: "" } });
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ basePath: "" }));
    vi.stubGlobal("fetch", fetchMock);
    runtime = bootstrapApplication();
    runtime.context.gateway.start();
    const client = store.current();
    client.request.mockImplementation(async () => ({}));
    client.testOptions.onHello?.({
      type: "hello-ok",
      protocol: 1,
      auth: { role: "operator", scopes: ["operator.admin"], deviceToken: "fixture-device-token" },
    });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const requests = fetchMock.mock.calls.filter(
      ([url]) => url === CONTROL_UI_BOOTSTRAP_CONFIG_PATH,
    );
    expect(requests.length).toBeGreaterThan(0);
    for (const [, init] of requests) {
      const headers = new Headers(init?.headers);
      expect(headers.has("Authorization")).toBe(false);
      expect(headers.has("X-OpenClaw-Gateway-Authorization")).toBe(false);
    }
  });

  it("uses paired-device credentials while other connection bootstrap work is pending", async () => {
    const gatewayUrl = "wss://gateway.example";
    setNativeAuth({ gatewayUrl });
    window.history.replaceState({}, "", "/settings/appearance");
    const store = useGateway({
      settings: { ...loadSettings(), gatewayUrl, token: "" },
    });
    const pending = createDeferred();
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      if (new Headers(init?.headers).get("Authorization") !== "Bearer fixture-device-token") {
        return new Response(null, { status: 401 });
      }
      return new Response(
        JSON.stringify({
          serverVersion: "paired",
          pluginAssetsRequireAuth: true,
          pluginFrameGrants: [
            {
              pluginId: "fixture",
              path: "/__openclaw__/plugins/control-ui/fixture/",
              match: "prefix",
            },
          ],
        }),
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    runtime = bootstrapApplication();
    runtime.context.gateway.start();
    const client = store.current();
    client.request.mockImplementation(async (method) => {
      if (method === "update.status" || method === "exec.approval.list") {
        await pending.promise;
      }
      return {};
    });

    try {
      client.testOptions.onHello?.({
        type: "hello-ok",
        protocol: 1,
        auth: { role: "operator", scopes: ["operator.admin"], deviceToken: "fixture-device-token" },
      });
      await vi.waitFor(() => {
        const methods = client.request.mock.calls.map(([method]) => method);
        expect(methods).toContain("update.status");
        expect(methods).toContain("exec.approval.list");
      });
      expect(fetchMock).toHaveBeenCalledOnce();

      await expect(runtime.context.config.refresh({ ifNeeded: true })).resolves.toMatchObject({
        serverVersion: "paired",
        pluginFrameGrants: [{ pluginId: "fixture" }],
      });
    } finally {
      runtime.stop();
      pending.resolve();
    }
  });
});
