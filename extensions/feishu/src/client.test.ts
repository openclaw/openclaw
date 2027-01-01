import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FEISHU_HTTP_TIMEOUT_MS } from "./client-timeout.js";
import { FeishuConfigSchema } from "./config-schema.js";
import type { ResolvedFeishuAccount } from "./types.js";

const effectGate = vi.hoisted(() => ({ prepare: undefined as (() => Promise<void>) | undefined }));
vi.mock("openclaw/plugin-sdk/fetch-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/fetch-runtime")>();
  return {
    ...actual,
    captureEffectAuthority: () => {
      const authority = actual.captureEffectAuthority();
      const prepare = effectGate.prepare;
      if (!prepare) {
        return authority;
      }
      return {
        ...authority,
        initiate: async <T>(effect: () => T | Promise<T>) => {
          await prepare();
          return authority.initiate(effect);
        },
      };
    },
  };
});

const FEISHU_HTTP_TIMEOUT_ENV_VAR = "OPENCLAW_FEISHU_HTTP_TIMEOUT_MS";
const sdkOrigin = "https://open.feishu.cn";

type ClientModule = typeof import("./client.js");

type HttpInstanceLike = {
  request: (options?: Record<string, unknown>) => Promise<unknown>;
  get: (url: string, options?: Record<string, unknown>) => Promise<unknown>;
  post: (url: string, data: Record<string, unknown>) => Promise<unknown>;
};
type ClientOptions = { httpInstance: HttpInstanceLike; domain: number; agent?: unknown };
const { clientCtorMock, wsClientCtorMock } = vi.hoisted(() => {
  const makeConstructor = () =>
    vi.fn(function (_options: ClientOptions) {
      return { connected: true };
    });
  return { clientCtorMock: makeConstructor(), wsClientCtorMock: makeConstructor() };
});
const proxyAgentInstance = vi.hoisted(() => ({ proxied: true, destroy: vi.fn() }));
const resolveProxyAgent = vi.hoisted(() =>
  vi.fn<() => Promise<typeof proxyAgentInstance | undefined>>(),
);
const mockBaseHttpInstance = vi.hoisted(() => ({
  defaults: {},
  request: vi.fn(async (_options: Record<string, unknown>) => ({})),
  post: vi.fn().mockResolvedValue({}),
  get: vi.fn().mockResolvedValue({}),
  interceptors: { request: { use: vi.fn() } },
}));
let createFeishuClient: ClientModule["createFeishuClient"];
let createFeishuWSClient: ClientModule["createFeishuWSClient"];
let withFeishuHttpDeadline: ClientModule["withFeishuHttpDeadline"];
let userAgentHeaders: { "User-Agent": string };
let withFeishuRequestContext: (typeof import("./send-context.js"))["withFeishuRequestContext"];

const baseAccount: ResolvedFeishuAccount = {
  accountId: "main",
  enabled: true,
  configured: true,
  appId: "app_123",
  appSecret: "secret_123", // pragma: allowlist secret
  domain: "feishu",
  config: FeishuConfigSchema.parse({}),
};

function createHttpInstance(
  accountId: string,
  domain?: Parameters<ClientModule["createFeishuClient"]>[0]["domain"],
): HttpInstanceLike {
  createFeishuClient({ appId: accountId, appSecret: "fixture-secret", accountId, domain });
  return clientCtorMock.mock.lastCall![0].httpInstance;
}

function expectProxyRequest(url: string) {
  expect(resolveProxyAgent).toHaveBeenCalledTimes(1);
  expect(mockBaseHttpInstance.request).toHaveBeenCalledWith({
    url,
    headers: userAgentHeaders,
    timeout: FEISHU_HTTP_TIMEOUT_MS,
    httpAgent: proxyAgentInstance,
    httpsAgent: proxyAgentInstance,
    proxy: false,
  });
}

beforeAll(() => {
  vi.doMock("@larksuiteoapi/node-sdk", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@larksuiteoapi/node-sdk")>()),
    AppType: { SelfBuild: "self" },
    Domain: { Feishu: 0, Lark: 1 },
    LoggerLevel: { info: "info" },
    Client: clientCtorMock,
    WSClient: wsClientCtorMock,
    EventDispatcher: vi.fn(),
    defaultHttpInstance: mockBaseHttpInstance,
  }));
  vi.doMock("openclaw/plugin-sdk/extension-shared", async (importOriginal) => ({
    ...(await importOriginal<typeof import("openclaw/plugin-sdk/extension-shared")>()),
    resolveAmbientNodeProxyAgent: resolveProxyAgent,
  }));
});

beforeEach(async () => {
  resolveProxyAgent.mockReset().mockResolvedValue(undefined);
  vi.stubEnv(FEISHU_HTTP_TIMEOUT_ENV_VAR, undefined);
  vi.stubEnv("OPENCLAW_PROXY_ACTIVE", undefined);
  vi.clearAllMocks();
  vi.resetModules();
  const client = await import("./client.js");
  ({ createFeishuClient, createFeishuWSClient, withFeishuHttpDeadline } = client);
  userAgentHeaders = { "User-Agent": client.getFeishuUserAgent() };
  ({ withFeishuRequestContext } = await import("./send-context.js"));
});

afterEach(() => vi.unstubAllEnvs());

afterAll(() => {
  vi.doUnmock("@larksuiteoapi/node-sdk");
  vi.doUnmock("openclaw/plugin-sdk/extension-shared");
  vi.resetModules();
});

describe("Feishu custom HTTPS API domains", () => {
  const customDomain = "https://private.feishu.test:8443/reverse-proxy/";

  function createCustomDomainHttpInstance(accountId: string): HttpInstanceLike {
    const http = createHttpInstance(accountId, customDomain);
    expect(clientCtorMock.mock.lastCall![0].domain).toBe(0);
    return http;
  }

  it.each(["file", "image"] as const)("normalizes %s uploads before routing", async (field) => {
    const file = field === "file";
    const httpInstance = createHttpInstance(`upload-${field}`, file ? customDomain : undefined);
    const bytes = Buffer.from("pixels");
    const path = `/open-apis/im/v1/${field}s${file ? "?folder=root" : ""}`;
    const headers = { "Content-Type": "multipart/form-data", Authorization: "Bearer test-token" };
    await httpInstance.request({
      url: `${sdkOrigin}${path}`,
      method: "POST",
      headers: Object.freeze({ ...headers, "user-agent": "caller" }),
      data: file
        ? { file_type: "stream", file_name: "proof.txt", file: bytes }
        : { image_type: "message", image: bytes },
    });
    const delegated = mockBaseHttpInstance.request.mock.lastCall![0];
    expect(delegated).toMatchObject({
      url: `${file ? customDomain.slice(0, -1) : sdkOrigin}${path}`,
      timeout: FEISHU_HTTP_TIMEOUT_MS,
    });
    expect(delegated.headers).toEqual({ ...headers, ...userAgentHeaders });
    const form = delegated.data as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(form.get(`${field}_type`)).toBe(file ? "stream" : "message");
    const media = form.get(field) as File;
    expect(media).toBeInstanceOf(Blob);
    expect(media.name).toBe(file ? "proof.txt" : "image.bin");
    expect(Buffer.from(await media.arrayBuffer())).toEqual(bytes);
  });

  it("does not rewrite an unrelated request origin", async () => {
    const url = "https://open.feishu.cn.evil.test/open-apis/im/v1/messages";
    await createCustomDomainHttpInstance("custom-domain-external").get(url);
    expect(mockBaseHttpInstance.get).toHaveBeenCalledWith(url, {
      timeout: FEISHU_HTTP_TIMEOUT_MS,
      headers: userAgentHeaders,
    });
  });

  it("keeps independent account transport origins isolated", async () => {
    const first = createCustomDomainHttpInstance("custom-domain-first-account");
    const second = createHttpInstance(
      "custom-domain-second-account",
      "https://another.feishu.test:9443/tenant",
    );

    await first.get(`${sdkOrigin}/open-apis/im/v1/chats/oc_first`);
    await second.get(`${sdkOrigin}/open-apis/im/v1/chats/oc_second`);

    expect(mockBaseHttpInstance.get.mock.calls.map((call) => call[0])).toEqual([
      "https://private.feishu.test:8443/reverse-proxy/open-apis/im/v1/chats/oc_first",
      "https://another.feishu.test:9443/tenant/open-apis/im/v1/chats/oc_second",
    ]);
  });

  it("routes WebSocket discovery through its configured origin and proxy", async () => {
    resolveProxyAgent.mockResolvedValueOnce(proxyAgentInstance);
    await createFeishuWSClient({
      ...baseAccount,
      accountId: "custom-domain-websocket",
      domain: customDomain,
    });

    const options = wsClientCtorMock.mock.lastCall![0];
    expect(options.domain).toBe(0);
    expect(options.agent).toBe(proxyAgentInstance);
    const httpInstance = options.httpInstance;
    await httpInstance.request({ url: `${sdkOrigin}/callback/ws/endpoint`, method: "post" });

    expect(mockBaseHttpInstance.request).toHaveBeenCalledWith({
      url: "https://private.feishu.test:8443/reverse-proxy/callback/ws/endpoint",
      method: "post",
      headers: userAgentHeaders,
      timeout: FEISHU_HTTP_TIMEOUT_MS,
      httpAgent: proxyAgentInstance,
      httpsAgent: proxyAgentInstance,
      proxy: false,
    });
  });

  it("preserves the existing Lark SDK domain and direct requests", async () => {
    const http = createHttpInstance("official-domain-lark", "lark");
    const url = "https://open.larksuite.com/open-apis/im/v1/messages";
    expect(clientCtorMock.mock.lastCall![0].domain).toBe(1);
    await http.get(url);
    expect(mockBaseHttpInstance.get).toHaveBeenCalledWith(url, {
      timeout: FEISHU_HTTP_TIMEOUT_MS,
      headers: userAgentHeaders,
    });
    expect(mockBaseHttpInstance.interceptors.request.use).not.toHaveBeenCalled();
  });
});

describe("createFeishuClient HTTP timeout", () => {
  it.each([
    [undefined, undefined, undefined, 60_000, 0, 30_000],
    [undefined, 700, undefined, 1_500, 0, 700],
    [500, 700, undefined, 1_500, 0, 500],
    [30_000, 700, undefined, 60_000, 0, 30_000],
    [500, undefined, undefined, 250, 0, 250],
    [500, undefined, undefined, 700, 350, 350],
    [undefined, undefined, 100, 700, 350, 100],
    [undefined, undefined, 0, 700, 350, 350],
    [500, undefined, undefined, 700, 700, undefined],
  ] as const)(
    "bounds HTTP at handoff: account=%s map=%s request=%s window=%s elapsed=%s",
    async (account, map, request, window, elapsed, expected) => {
      using clock = vi.spyOn(performance, "now").mockReturnValue(0);
      createFeishuClient({
        ...baseAccount,
        config: { httpTimeoutMs: account },
        timeoutConfig: { timeouts: map === undefined ? {} : { "plugin.feishu.http": map } },
      });
      const http = clientCtorMock.mock.lastCall![0].httpInstance;
      const url = "https://example.test/message";
      effectGate.prepare = async () => {
        clock.mockReturnValue(elapsed);
      };
      try {
        const reading = withFeishuHttpDeadline(window, () => http.get(url, { timeout: request }));
        if (expected === undefined) {
          await expect(reading).rejects.toThrow("Feishu HTTP deadline exceeded");
          expect(mockBaseHttpInstance.get).not.toHaveBeenCalled();
        } else {
          await reading;
          expect(mockBaseHttpInstance.get).toHaveBeenLastCalledWith(url, {
            timeout: expected,
            headers: userAgentHeaders,
          });
        }
      } finally {
        effectGate.prepare = undefined;
      }
    },
  );

  it("keeps concurrent verification windows off unrelated requests on the same client", async () => {
    vi.useFakeTimers();
    try {
      const http = createHttpInstance("concurrent-reads");
      await Promise.all([
        withFeishuHttpDeadline(300, () => http.get("https://example.test/first")),
        withFeishuHttpDeadline(900, () => http.get("https://example.test/second")),
        http.get("https://example.test/ordinary"),
      ]);
      expect(mockBaseHttpInstance.get).toHaveBeenCalledWith("https://example.test/first", {
        timeout: 300,
        headers: userAgentHeaders,
      });
      expect(mockBaseHttpInstance.get).toHaveBeenCalledWith("https://example.test/second", {
        timeout: 900,
        headers: userAgentHeaders,
      });
      expect(mockBaseHttpInstance.get).toHaveBeenCalledWith("https://example.test/ordinary", {
        timeout: 30_000,
        headers: userAgentHeaders,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("resolves timeout changes on a cached transport without replacing request overrides", async () => {
    const http = createHttpInstance("configured-timeout");
    const url = sdkOrigin + "/open-apis/bot/v3/info";
    for (const timeout of [80, 400_000]) {
      vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "plugin.feishu.http": timeout }));
      await http.get(url);
      expect(mockBaseHttpInstance.get).toHaveBeenLastCalledWith(url, {
        timeout,
        headers: userAgentHeaders,
      });
    }
    vi.stubEnv(FEISHU_HTTP_TIMEOUT_ENV_VAR, "12345");
    await http.get(url);
    expect(mockBaseHttpInstance.get).toHaveBeenLastCalledWith(url, {
      timeout: 12_345,
      headers: userAgentHeaders,
    });
    await http.get(url, { timeout: 0 });
    expect(mockBaseHttpInstance.get).toHaveBeenLastCalledWith(url, {
      timeout: 0,
      headers: userAgentHeaders,
    });
  });
  it.each([
    [{}, 15_000, 3],
    [
      { "plugin.feishu.websocket.discovery": 67_000, "plugin.feishu.websocket.pong": 4_500 },
      67_000,
      4.5,
    ],
  ] as const)(
    "passes discovery and ping budgets to the WS SDK",
    async (timeouts, expected, pongSeconds) => {
      await createFeishuWSClient({
        ...baseAccount,
        config: { ...baseAccount.config, httpTimeoutMs: 1_000 },
        timeoutConfig: { timeouts },
      });
      const options = wsClientCtorMock.mock.lastCall![0];
      expect(options).toMatchObject({ wsConfig: { pingTimeout: pongSeconds } });
      const url = sdkOrigin + "/callback/ws/endpoint";
      await options.httpInstance.request({ url, method: "post", timeout: 15_000 });
      expect(mockBaseHttpInstance.request).toHaveBeenLastCalledWith({
        url,
        method: "post",
        timeout: expected,
        headers: userAgentHeaders,
      });
      const otherUrl = sdkOrigin + "/open-apis/bot/v3/info";
      for (const [request, timeout] of [
        [{ url, timeout: 0 }, 0],
        [{ url: otherUrl }, 1_000],
        [{ url: otherUrl, timeout: 15_000 }, 15_000],
      ] as const) {
        await options.httpInstance.request({ ...request, method: "post" });
        expect(mockBaseHttpInstance.request).toHaveBeenLastCalledWith({
          ...request,
          method: "post",
          timeout,
          headers: userAgentHeaders,
        });
      }
    },
  );
  it.each([false, true])(
    "rechecks the caller at the SDK handoff after effect preparation (retired=%s)",
    async (retired) => {
      const preparing = createDeferred();
      const prepared = createDeferred();
      const dispatched = createDeferred();
      const response = createDeferred<{ code: number }>();
      const caller = new AbortController();
      const failure = new Error("Feishu caller retired");
      effectGate.prepare = async () => {
        preparing.resolve();
        await prepared.promise;
      };
      mockBaseHttpInstance.request.mockImplementationOnce(() => {
        dispatched.resolve();
        return response.promise;
      });
      const httpInstance = createHttpInstance(`effect-handoff-${retired}`);
      const sending = withFeishuRequestContext(
        () => caller.signal.throwIfAborted(),
        () =>
          httpInstance.request({
            url: `${sdkOrigin}/open-apis/im/v1/messages`,
            method: "POST",
            data: { content: "hello" },
          }),
      ).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      try {
        await Promise.race([
          preparing.promise,
          dispatched.promise.then(() => {
            throw new Error("dispatched before preparation");
          }),
          sending.then(() => {
            throw new Error("settled before preparation");
          }),
        ]);
        expect(mockBaseHttpInstance.request).not.toHaveBeenCalled();
        if (retired) {
          caller.abort(failure);
        }
        prepared.resolve();
        if (!retired) {
          await dispatched.promise;
          caller.abort(failure);
        }
        response.resolve({ code: 0 });
        expect(await sending).toEqual(retired ? { error: failure } : { value: { code: 0 } });
        expect(mockBaseHttpInstance.request).toHaveBeenCalledTimes(retired ? 0 : 1);
      } finally {
        prepared.resolve();
        response.resolve({ code: 0 });
        await sending;
        mockBaseHttpInstance.request.mockReset().mockResolvedValue({});
        effectGate.prepare = undefined;
      }
    },
  );

  it("does not dispatch a cold token POST if the caller retires at the SDK handoff", async () => {
    const http = createHttpInstance("token-handoff");
    const caller = new AbortController();
    const refusal = new Error("route lookup cancelled");
    effectGate.prepare = async () => caller.abort(refusal);
    try {
      await expect(
        withFeishuRequestContext(
          () => caller.signal.throwIfAborted(),
          () => http.post(`${sdkOrigin}/open-apis/auth/v3/tenant_access_token/internal`, {}),
        ),
      ).rejects.toBe(refusal);
      expect(mockBaseHttpInstance.post).not.toHaveBeenCalled();
    } finally {
      effectGate.prepare = undefined;
    }
  });

  it("leaves non-POST requests on the SDK multipart serialization path", async () => {
    const httpInstance = createHttpInstance("multipart-upload-other-GET");
    const data = { file_name: "drive.txt", file: Buffer.from("drive") };

    await httpInstance.request({
      url: `${sdkOrigin}/open-apis/im/v1/files`,
      method: "GET",
      headers: { "Content-Type": "multipart/form-data" },
      data,
    });

    expect(mockBaseHttpInstance.request.mock.lastCall![0].data).toBe(data);
  });

  it("overrides request-level agents while managed proxy mode is active", async () => {
    resolveProxyAgent.mockResolvedValueOnce(proxyAgentInstance);
    process.env.OPENCLAW_PROXY_ACTIVE = "1";
    const httpInstance = createHttpInstance("http-proxy-managed-agent");
    await httpInstance.request({
      url: "https://example.com/api",
      httpAgent: { caller: "http" },
      httpsAgent: { caller: "https" },
    });
    expectProxyRequest("https://example.com/api");
  });

  it("fails closed when the managed proxy resolver returns no agent", async () => {
    process.env.OPENCLAW_PROXY_ACTIVE = "1";

    const httpInstance = createHttpInstance("http-proxy-managed-failure");
    await expect(httpInstance.request({ url: "https://example.com/api" })).rejects.toThrow(
      "Feishu managed proxy is active but no proxy agent could be created",
    );
    expect(mockBaseHttpInstance.request).not.toHaveBeenCalled();
  });
});
