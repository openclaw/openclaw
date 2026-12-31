import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import { matchesNoProxy } from "./proxy-env.js";
import {
  buildHttp1AgentOptions,
  buildHttp1ProxyAgentOptions,
  buildProxyConnectOptions,
  loadUndiciModule,
} from "./undici-dispatcher-options.js";
import { withUndiciErrorDiagnostics } from "./undici-error-diagnostics.js";

export type UndiciRuntimeDeps = {
  Agent: typeof import("undici").Agent;
  EnvHttpProxyAgent: typeof import("undici").EnvHttpProxyAgent;
  FormData?: typeof import("undici").FormData;
  ProxyAgent: typeof import("undici").ProxyAgent;
  fetch: typeof import("undici").fetch;
};

export type UndiciGlobalDispatcherDeps = Pick<
  typeof import("undici"),
  "getGlobalDispatcher" | "setGlobalDispatcher"
>;

type UndiciAgentOptions = ConstructorParameters<UndiciRuntimeDeps["Agent"]>[0];
type UndiciEnvHttpProxyAgentOptions = ConstructorParameters<
  UndiciRuntimeDeps["EnvHttpProxyAgent"]
>[0];
type UndiciProxyAgentOptions = ConstructorParameters<UndiciRuntimeDeps["ProxyAgent"]>[0];

export function loadUndiciRuntimeDeps(): UndiciRuntimeDeps {
  return loadUndiciModule(["Agent", "EnvHttpProxyAgent", "ProxyAgent", "fetch"]);
}

export function loadUndiciGlobalDispatcherDeps(): UndiciGlobalDispatcherDeps {
  return loadUndiciModule(["getGlobalDispatcher", "setGlobalDispatcher"]);
}

export function createHttp1Agent(
  options?: UndiciAgentOptions,
  timeoutMs?: number,
): import("undici").Agent {
  const { Agent } = loadUndiciRuntimeDeps();
  return withUndiciErrorDiagnostics(new Agent(buildHttp1AgentOptions(options, timeoutMs)));
}

function isSocksProxy(uri: string | undefined): boolean {
  return uri !== undefined && ["socks:", "socks5:"].includes(URL.parse(uri)?.protocol ?? "");
}

function createSocksProxyAgent(
  options: Exclude<UndiciProxyAgentOptions, string | URL>,
  timeoutMs?: number,
): import("undici").Dispatcher {
  const { Agent, Socks5ProxyAgent, buildConnector, errors } = loadUndiciModule([
    "Agent",
    "Socks5ProxyAgent",
    "buildConnector",
  ]);
  if (typeof options.clientFactory !== "function") {
    throw new errors.InvalidArgumentError("Proxy opts.clientFactory must be a function.");
  }
  if (options.auth && options.token) {
    throw new errors.InvalidArgumentError(
      "opts.auth cannot be used in combination with opts.token",
    );
  }
  const connect = buildConnector(buildProxyConnectOptions(options, timeoutMs));
  class SocksProxyAgent extends Agent {}
  const agent = withUndiciErrorDiagnostics(
    new SocksProxyAgent({
      ...options,
      factory: () =>
        withUndiciErrorDiagnostics(new Socks5ProxyAgent(options.uri, { ...options, connect })),
    }),
  );
  const defaults = {
    connections: options.connections,
    pipelining: options.pipelining,
    bodyTimeout: options.bodyTimeout,
    headersTimeout: options.headersTimeout,
  };
  return agent.compose((dispatch) => (request, handler) => {
    const headers = request.headers;
    const names = Array.isArray(headers) ? headers.filter((_, index) => index % 2 === 0) : [];
    if (!Array.isArray(headers)) {
      for (const name in headers) {
        names.push(name);
      }
    }
    if (
      names.some((name) => typeof name === "string" && name.toLowerCase() === "proxy-authorization")
    ) {
      throw new errors.InvalidArgumentError(
        "Proxy-Authorization should be sent in ProxyAgent constructor",
      );
    }
    return dispatch({ ...defaults, ...request }, handler);
  });
}

type LifecycleCallback = (error: Error | null, data: null) => void;
function completeProxyLifecycle(
  start: () => Promise<unknown>,
  callback?: LifecycleCallback,
): Promise<void> | void {
  if (callback !== undefined && typeof callback !== "function") {
    const { errors } = loadUndiciModule([]);
    throw new errors.InvalidArgumentError("invalid callback");
  }
  const completion = start().then(() => undefined);
  if (callback) {
    void completion.then(
      () => callback(null, null),
      (error: unknown) => callback(toErrorObject(error, "Proxy shutdown failed"), null),
    );
  } else {
    return completion;
  }
}

const ENV_PROXY_DISPATCH_ROUTE = Symbol.for("openclaw.env_proxy_dispatch_route");

export function readEnvProxyDispatchRoute(dispatcher: unknown): boolean | undefined {
  if (typeof dispatcher !== "object" || dispatcher === null) {
    return undefined;
  }
  const route: unknown = Reflect.get(dispatcher, ENV_PROXY_DISPATCH_ROUTE);
  if (typeof route === "object" && route !== null) {
    const proxied: unknown = Reflect.get(route, "proxied");
    if (typeof proxied === "boolean") {
      return proxied;
    }
  }
  return undefined;
}

export function createHttp1EnvHttpProxyAgent(
  options?: UndiciEnvHttpProxyAgentOptions,
  timeoutMs?: number,
  managedTlsEnv?: NodeJS.ProcessEnv,
): import("undici").EnvHttpProxyAgent {
  const { EnvHttpProxyAgent } = loadUndiciRuntimeDeps();
  const route = { proxied: false };
  const httpProxy = options?.httpProxy ?? process.env.http_proxy ?? process.env.HTTP_PROXY;
  const httpsProxy =
    (options?.httpsProxy ?? process.env.https_proxy ?? process.env.HTTPS_PROXY) || httpProxy;
  const proxies = new Map<string, import("undici").Dispatcher>();
  for (const uri of [httpProxy, httpsProxy]) {
    if (uri && !proxies.has(uri)) {
      proxies.set(uri, createHttp1ProxyAgent({ ...options, uri }, timeoutMs, managedTlsEnv));
    }
  }
  const dispatcher = withUndiciErrorDiagnostics(
    new EnvHttpProxyAgent({
      ...buildHttp1AgentOptions(options, timeoutMs),
      httpProxy: "",
      httpsProxy: "",
      noProxy: "*",
    }),
  );
  if (proxies.size === 0) {
    Reflect.set(dispatcher, ENV_PROXY_DISPATCH_ROUTE, route);
    return dispatcher;
  }
  const owned = [dispatcher, ...proxies.values()];
  const isDestroyed = () => owned.every((agent) => Reflect.get(agent, "destroyed") === true);
  let closing: Promise<void[]> | undefined;
  return new Proxy(dispatcher, {
    get(target, property, receiver) {
      if (property === ENV_PROXY_DISPATCH_ROUTE) {
        return route;
      }
      if (property === "destroyed") {
        return isDestroyed();
      }
      if (property === "dispatch") {
        return (
          request: Parameters<typeof target.dispatch>[0],
          handler: Parameters<typeof target.dispatch>[1],
        ) => {
          const origin = request?.origin ? URL.parse(String(request.origin)) : null;
          const uri = origin?.protocol === "https:" ? httpsProxy : httpProxy;
          const proxy = uri && proxies.get(uri);
          const bypassEnv =
            options?.noProxy === undefined ? process.env : { no_proxy: options.noProxy };
          if (proxy && origin && !matchesNoProxy(origin, bypassEnv)) {
            route.proxied = true;
            return proxy.dispatch(request, handler);
          }
          route.proxied = false;
          return target.dispatch(request, handler);
        };
      }
      if (property === "close") {
        return (callback?: LifecycleCallback) =>
          completeProxyLifecycle(
            () =>
              isDestroyed()
                ? target.close()
                : (closing ??= Promise.all(owned.map((agent) => agent.close())).finally(() => {
                    closing = undefined;
                  })),
            callback,
          );
      }
      if (property === "destroy") {
        return (error?: Error | null | LifecycleCallback, callback?: LifecycleCallback) =>
          completeProxyLifecycle(
            () =>
              Promise.all(
                owned.map((agent) =>
                  agent.destroy(typeof error === "function" ? null : (error ?? null)),
                ),
              ),
            typeof error === "function" ? error : callback,
          );
      }
      return Reflect.get(target, property, receiver);
    },
  });
}

export function createHttp1ProxyAgent(
  options: UndiciProxyAgentOptions,
  timeoutMs?: number,
  managedTlsEnv?: NodeJS.ProcessEnv,
): import("undici").Dispatcher {
  const prepared = buildHttp1ProxyAgentOptions(options, timeoutMs, managedTlsEnv);
  if (isSocksProxy(prepared.uri)) {
    return createSocksProxyAgent(prepared, timeoutMs);
  }
  const { ProxyAgent } = loadUndiciRuntimeDeps();
  return withUndiciErrorDiagnostics(
    new ProxyAgent({ ...prepared, proxyTls: buildProxyConnectOptions(prepared, timeoutMs) }),
  );
}
