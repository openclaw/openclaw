import { AsyncLocalStorage } from "node:async_hooks";
import type { Agent } from "node:https";
import { createRequire } from "node:module";
import * as Lark from "@larksuiteoapi/node-sdk";
import { bufferToBlobPart } from "openclaw/plugin-sdk/blob-runtime";
import { isRecord } from "openclaw/plugin-sdk/channel-secret-basic-runtime";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import {
  readPluginPackageVersion,
  resolveAmbientNodeProxyAgent,
} from "openclaw/plugin-sdk/extension-shared";
import {
  captureEffectAuthority,
  captureChannelReadAuthority,
} from "openclaw/plugin-sdk/fetch-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { raceWithTimeoutAndAbort } from "./async.js";
import { resolveConfiguredHttpTimeoutMs } from "./client-timeout.js";
import { captureFeishuSendContext } from "./send-context.js";
import { createSdkTokenCache } from "./tenant-token.js";
import type { FeishuConfig, FeishuDomain, ResolvedFeishuAccount } from "./types.js";

const require = createRequire(import.meta.url);
const pluginVersion = readPluginPackageVersion({ require });

const FEISHU_USER_AGENT = `openclaw-feishu-builtin/${pluginVersion}/${process.platform}`;
const FEISHU_SDK_ORIGIN = "https://open.feishu.cn";

const ignoreSdkLog = () => undefined;
const sdkHttpLogger = {
  error(args: unknown) {
    const failure: unknown = Array.isArray(args) ? args[0] : args;
    const response = isRecord(failure) && isRecord(failure.response) ? failure.response : undefined;
    if (typeof response?.status === "number") {
      console.log(`Feishu SDK request failed (HTTP ${response.status})`);
    }
  },
  warn: ignoreSdkLog,
  info: ignoreSdkLog,
  debug: ignoreSdkLog,
  trace: ignoreSdkLog,
};

export function getFeishuUserAgent(): string {
  return FEISHU_USER_AGENT;
}

function readHeader(headers: unknown, name: string): string | undefined {
  if (!isRecord(headers)) {
    return undefined;
  }
  const normalizedName = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== normalizedName) {
      continue;
    }
    if (typeof value === "string") {
      return value;
    }
    if (Array.isArray(value)) {
      const first = value.find((entry) => typeof entry === "string");
      return typeof first === "string" ? first : undefined;
    }
  }
  return undefined;
}

function isMultipartFormRequest(opts: Lark.HttpRequestOptions<unknown>): boolean {
  return /^multipart\/form-data(?:;|$)/i.test(readHeader(opts.headers, "content-type") ?? "");
}

const FEISHU_MESSAGE_MEDIA_UPLOAD_PATHS = new Set([
  "/open-apis/im/v1/files",
  "/open-apis/im/v1/images",
]);

function isFeishuMessageMediaUploadRequest(
  opts: Lark.HttpRequestOptions<unknown>,
  data: Record<string, unknown>,
): boolean {
  if (typeof opts.url !== "string" || opts.method?.toUpperCase() !== "POST") {
    return false;
  }
  let pathname: string;
  try {
    pathname = new URL(opts.url).pathname;
  } catch {
    return false;
  }
  return (
    FEISHU_MESSAGE_MEDIA_UPLOAD_PATHS.has(pathname) &&
    (Buffer.isBuffer(data.file) || Buffer.isBuffer(data.image))
  );
}

function stringifyMultipartFieldValue(value: unknown): string | undefined {
  switch (typeof value) {
    case "string":
      return value;
    case "number":
    case "boolean":
    case "bigint":
      return String(value);
    default:
      return undefined;
  }
}

function normalizeMultipartUploadData<D>(
  opts: Lark.HttpRequestOptions<D>,
): Lark.HttpRequestOptions<D> {
  if (
    !isMultipartFormRequest(opts) ||
    !isRecord(opts.data) ||
    !isFeishuMessageMediaUploadRequest(opts, opts.data)
  ) {
    return opts;
  }

  const form = new FormData();
  const fileName =
    typeof opts.data.file_name === "string" && opts.data.file_name
      ? opts.data.file_name
      : undefined;
  for (const [key, value] of Object.entries(opts.data)) {
    if (value === undefined || value === null) {
      continue;
    }
    if (Buffer.isBuffer(value)) {
      form.append(
        key,
        new Blob([bufferToBlobPart(value)]),
        key === "file" && fileName ? fileName : `${key}.bin`,
      );
      continue;
    }
    const fieldValue = stringifyMultipartFieldValue(value);
    if (fieldValue !== undefined) {
      form.append(key, fieldValue);
    }
  }

  return { ...opts, data: form as D };
}

function isManagedProxyActive() {
  return process.env["OPENCLAW_PROXY_ACTIVE"] === "1";
}

let cachedFeishuProxyAgent: Agent | undefined;
let pendingFeishuProxyAgent: Promise<Agent | undefined> | undefined;

async function getFeishuProxyAgent(): Promise<Agent | undefined> {
  if (cachedFeishuProxyAgent) {
    return cachedFeishuProxyAgent;
  }
  if (pendingFeishuProxyAgent) {
    return pendingFeishuProxyAgent;
  }

  let resolutionError: unknown;
  const pending = resolveAmbientNodeProxyAgent<Agent>({
    onError: (error) => {
      resolutionError = error;
    },
  }).then((agent) => {
    if (!agent && isManagedProxyActive()) {
      throw new Error("Feishu managed proxy is active but no proxy agent could be created", {
        cause: resolutionError,
      });
    }
    cachedFeishuProxyAgent = agent;
    return agent;
  });
  pendingFeishuProxyAgent = pending;
  try {
    return await pending;
  } finally {
    pendingFeishuProxyAgent = undefined;
  }
}

type FeishuProxyAwareHttpRequestOptions<D> = Lark.HttpRequestOptions<D> &
  Pick<
    Parameters<typeof Lark.defaultHttpInstance.request>[0],
    "transformRequest" | "beforeRedirect"
  > & {
    httpAgent?: Agent;
    httpsAgent?: Agent;
    proxy?: false;
  };

type FeishuRequestAuthority = {
  assertCurrent: () => void;
  assertRedirect: () => void;
  beforeDispatch?: () => Promise<void>;
};

const clientCache = new Map<
  string,
  {
    client: Lark.Client;
    tokens: ReturnType<typeof createSdkTokenCache>;
    config: FeishuClientCredentials;
    operationTimeoutMs?: number;
  }
>();

function resolveSdkDomain(domain: FeishuDomain | undefined): Lark.Domain {
  return domain === "lark" ? Lark.Domain.Lark : Lark.Domain.Feishu;
}

const httpDeadline = new AsyncLocalStorage<number>();

export function withFeishuHttpDeadline<T>(
  timeoutMs: number,
  request: () => Promise<T>,
): Promise<T> {
  return httpDeadline.run(performance.now() + timeoutMs, request);
}

export function requestFeishuWithDeadline<T>(
  client: Lark.Client,
  request: Parameters<Lark.Client["request"]>[0],
  timeoutMs: number,
  abortSignal?: AbortSignal,
) {
  return raceWithTimeoutAndAbort(
    withFeishuHttpDeadline(timeoutMs, () => client.request<T>({ ...request, timeout: timeoutMs })),
    { timeoutMs, abortSignal },
  );
}

function createFeishuHttpInstance(
  resolveRequestTimeoutMs: (options?: Lark.HttpRequestOptions<unknown>) => number,
  configuredDomain?: FeishuDomain,
): Lark.HttpInstance {
  // SAFETY: The SDK owns this Axios instance and unwraps responses to its HttpInstance contract.
  const base = Lark.defaultHttpInstance as Lark.HttpInstance;
  const customDomain =
    configuredDomain && configuredDomain !== "feishu" && configuredDomain !== "lark"
      ? new URL(configuredDomain)
      : undefined;

  function resolveRequestUrl(url: string): string {
    if (!customDomain) {
      return url;
    }
    const requestUrl = new URL(url);
    if (requestUrl.origin !== FEISHU_SDK_ORIGIN) {
      return url;
    }
    const destination = new URL(customDomain);
    destination.pathname = `${destination.pathname.replace(/\/+$/, "")}${requestUrl.pathname}`;
    destination.search = requestUrl.search;
    destination.hash = requestUrl.hash;
    return destination.toString();
  }

  async function injectRequestOptions<D>(
    opts?: Lark.HttpRequestOptions<D>,
    authority?: FeishuRequestAuthority,
  ): Promise<FeishuProxyAwareHttpRequestOptions<D>> {
    const headers = { ...opts?.headers };
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === "user-agent") {
        delete headers[key];
      }
    }
    headers["User-Agent"] = getFeishuUserAgent();
    const next: FeishuProxyAwareHttpRequestOptions<D> = {
      ...opts,
      timeout: resolveRequestTimeoutMs(opts),
      headers,
    };
    if (typeof next.url === "string") {
      next.url = resolveRequestUrl(next.url);
    }
    const agent = await getFeishuProxyAgent();
    authority?.assertCurrent();
    if (agent) {
      if (isManagedProxyActive()) {
        next.httpAgent = agent;
        next.httpsAgent = agent;
      } else {
        next.httpAgent ??= agent;
        next.httpsAgent ??= agent;
      }
      next.proxy = false;
    }
    if (authority?.beforeDispatch) {
      await authority.beforeDispatch();
    }
    if (authority) {
      const defaults = Lark.defaultHttpInstance.defaults;
      const transforms =
        next.transformRequest === undefined ? defaults.transformRequest : next.transformRequest;
      next.transformRequest = [
        ...(Array.isArray(transforms) ? transforms : transforms ? [transforms] : []),
        (data: unknown) => {
          authority.assertCurrent();
          return data;
        },
      ];
      const beforeRedirect =
        next.beforeRedirect === undefined ? defaults.beforeRedirect : next.beforeRedirect;
      next.beforeRedirect = (...args) => {
        beforeRedirect?.(...args);
        authority.assertRedirect();
      };
    }
    return next;
  }

  async function runRequest<T>(
    request: (authority: FeishuRequestAuthority | undefined) => Promise<T>,
    sdkMethod?: "request",
  ): Promise<T> {
    const assertReadAuthority = captureChannelReadAuthority();
    const sendContext = captureFeishuSendContext();
    const recipientVisible = sdkMethod === "request" && sendContext?.recipientVisible === true;
    const onPlatformSendDispatch = recipientVisible
      ? sendContext.onPlatformSendDispatch
      : undefined;
    let fenceFailure: Error | undefined;
    const assertCurrent = () => {
      try {
        assertReadAuthority?.();
        sendContext?.assertCurrent();
      } catch (cause) {
        fenceFailure =
          cause instanceof Error ? cause : new Error("Feishu request authority closed", { cause });
        throw fenceFailure;
      }
    };
    const authority: FeishuRequestAuthority | undefined =
      assertReadAuthority || sendContext
        ? {
            assertCurrent,
            assertRedirect: recipientVisible
              ? () => {
                  try {
                    assertCurrent();
                  } catch {
                    const failure = new Error(
                      "Feishu sender retired before following a message redirect",
                    );
                    fenceFailure = failure;
                    throw failure;
                  }
                }
              : assertCurrent,
            ...(onPlatformSendDispatch
              ? {
                  beforeDispatch: async () => {
                    try {
                      await onPlatformSendDispatch();
                    } catch (cause) {
                      assertCurrent();
                      fenceFailure =
                        cause instanceof PlatformMessageNotDispatchedError
                          ? cause
                          : new PlatformMessageNotDispatchedError(
                              "Feishu dispatch refresh failed before request",
                              { cause },
                            );
                      throw fenceFailure;
                    }
                  },
                }
              : {}),
          }
        : undefined;
    try {
      return await request(authority);
    } catch (error) {
      try {
        assertReadAuthority?.();
      } catch (readError) {
        console.log("Feishu read authority closed");
        throw readError;
      }
      if (fenceFailure) {
        throw fenceFailure;
      }
      throw error;
    }
  }

  async function dispatch<T, D>(
    authority: FeishuRequestAuthority | undefined,
    options: Lark.HttpRequestOptions<D> | undefined,
    send: (options: FeishuProxyAwareHttpRequestOptions<D>) => Promise<T>,
  ): Promise<T> {
    const effect = captureEffectAuthority();
    const prepared = await injectRequestOptions(options, authority);
    return effect.initiate(() => {
      authority?.assertCurrent();
      const deadline = httpDeadline.getStore();
      if (deadline !== undefined) {
        const remaining = Math.ceil(deadline - performance.now());
        if (remaining <= 0) {
          throw new Error("Feishu HTTP deadline exceeded");
        }
        prepared.timeout = Math.min(prepared.timeout || Infinity, remaining);
      }
      return send(prepared);
    });
  }

  const createMethod =
    (method: "get" | "delete" | "head" | "options"): Lark.HttpInstance["get"] =>
    (url, opts) =>
      runRequest((authority) =>
        dispatch(authority, opts, (prepared) => base[method](resolveRequestUrl(url), prepared)),
      );
  const createDataMethod =
    (method: "post" | "put" | "patch"): Lark.HttpInstance["post"] =>
    (url, data, opts) =>
      runRequest((authority) =>
        dispatch(authority, opts, (prepared) =>
          base[method](resolveRequestUrl(url), data, prepared),
        ),
      );

  return {
    request: (opts) =>
      runRequest(
        (authority) =>
          dispatch(authority, normalizeMultipartUploadData(opts), (prepared) =>
            base.request(prepared),
          ),
        "request",
      ),
    get: createMethod("get"),
    post: createDataMethod("post"),
    put: createDataMethod("put"),
    patch: createDataMethod("patch"),
    delete: createMethod("delete"),
    head: createMethod("head"),
    options: createMethod("options"),
  };
}

export type FeishuClientCredentials = {
  accountId?: string;
  appId?: string;
  appSecret?: string;
  domain?: FeishuDomain;
  httpTimeoutMs?: number;
  config?: Pick<FeishuConfig, "httpTimeoutMs">;
  timeoutConfig?: ResolvedFeishuAccount["timeoutConfig"];
};

export function createFeishuClient(
  creds: FeishuClientCredentials,
  operationTimeoutMs?: number,
): Lark.Client {
  const { accountId = "default", appId, appSecret, domain } = creds;

  if (!appId || !appSecret) {
    throw new Error(`Feishu credentials not configured for account "${accountId}"`);
  }

  const cached = clientCache.get(accountId);
  const sameCredentials =
    cached &&
    cached.config.appId === appId &&
    cached.config.appSecret === appSecret &&
    cached.config.domain === domain;
  if (
    sameCredentials &&
    cached.operationTimeoutMs === operationTimeoutMs &&
    cached.config.httpTimeoutMs === creds.httpTimeoutMs &&
    cached.config.config?.httpTimeoutMs === creds.config?.httpTimeoutMs &&
    cached.config.timeoutConfig?.timeouts === creds.timeoutConfig?.timeouts
  ) {
    return cached.client;
  }

  const tokenCache = sameCredentials ? cached.tokens : createSdkTokenCache(appId);
  const client = new Lark.Client({
    logger: sdkHttpLogger,
    cache: tokenCache.cache,
    appId,
    appSecret,
    appType: Lark.AppType.SelfBuild,
    domain: resolveSdkDomain(domain),
    httpInstance: createFeishuHttpInstance(
      (opts) => opts?.timeout ?? operationTimeoutMs ?? resolveConfiguredHttpTimeoutMs(creds),
      domain,
    ),
  });

  tokenCache.bind(client);
  clientCache.set(accountId, {
    client,
    tokens: tokenCache,
    config: {
      appId,
      appSecret,
      domain,
      httpTimeoutMs: creds.httpTimeoutMs,
      config: { httpTimeoutMs: creds.config?.httpTimeoutMs },
      timeoutConfig: creds.timeoutConfig,
    },
    operationTimeoutMs,
  });

  return client;
}

type FeishuWsClientCallbacks = Pick<
  ConstructorParameters<typeof Lark.WSClient>[0],
  "onError" | "onReady" | "onReconnected" | "onReconnecting"
>;

export async function createFeishuWSClient(
  account: ResolvedFeishuAccount,
  callbacks: FeishuWsClientCallbacks = {},
): Promise<Lark.WSClient> {
  const { accountId, appId, appSecret, domain } = account;

  if (!appId || !appSecret) {
    throw new Error(`Feishu credentials not configured for account "${accountId}"`);
  }

  const agent = await getFeishuProxyAgent();
  return new Lark.WSClient({
    appId,
    appSecret,
    domain: resolveSdkDomain(domain),
    httpInstance: createFeishuHttpInstance(
      (opts) =>
        opts?.timeout === 15_000 &&
        opts.method?.toLowerCase() === "post" &&
        opts.url?.endsWith("/callback/ws/endpoint")
          ? resolveTimeoutMs("plugin.feishu.websocket.discovery", 15_000, account.timeoutConfig)
          : (opts?.timeout ?? resolveConfiguredHttpTimeoutMs(account)),
      domain,
    ),
    ...callbacks,
    loggerLevel: Lark.LoggerLevel.info,
    wsConfig: {
      pingTimeout:
        resolveTimeoutMs("plugin.feishu.websocket.pong", 3_000, account.timeoutConfig) / 1_000,
    },
    ...(agent ? { agent } : {}),
  });
}

export function createEventDispatcher(account: ResolvedFeishuAccount): Lark.EventDispatcher {
  return new Lark.EventDispatcher({
    encryptKey: account.encryptKey,
    verificationToken: account.verificationToken,
  });
}
