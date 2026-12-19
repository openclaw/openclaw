import { createRequire } from "node:module";
import net from "node:net";
import { floorPositiveFiniteNumber as normalizedTimeout } from "@openclaw/normalization-core/number-coercion";
import { isRecord as isObjectRecord } from "@openclaw/normalization-core/record-coerce";
import type { Dispatcher } from "undici";
import { addActiveManagedProxyTlsOptions } from "./proxy/managed-proxy-undici.js";
import { withUndiciErrorDiagnostics } from "./undici-error-diagnostics.js";
import { resolveUndiciAutoSelectFamilyConnectOptions } from "./undici-family-policy.js";

const TEST_UNDICI_RUNTIME_DEPS_KEY = "__OPENCLAW_TEST_UNDICI_RUNTIME_DEPS__";
const requireUndici = createRequire(import.meta.url);
let undiciModule: typeof import("undici") | undefined;

export let globalUndiciStreamTimeoutMs: number | undefined;

export function setGlobalUndiciStreamTimeoutMs(timeoutMs: number | undefined): void {
  globalUndiciStreamTimeoutMs = timeoutMs;
}

type UndiciAgentOptions = ConstructorParameters<typeof import("undici").Agent>[0];
type UndiciProxyAgentOptions = ConstructorParameters<typeof import("undici").ProxyAgent>[0];
type UndiciProxyAgentOptionsRecord = Exclude<UndiciProxyAgentOptions, string | URL>;

export function loadUndiciModule(
  requiredExports: ReadonlyArray<keyof typeof import("undici")>,
): typeof import("undici") {
  const override = (globalThis as Record<string, unknown>)[TEST_UNDICI_RUNTIME_DEPS_KEY];
  if (
    isObjectRecord(override) &&
    requiredExports.every((key) => typeof override[key] === "function")
  ) {
    return override as typeof import("undici");
  }
  return (undiciModule ??= requireUndici("undici/index.js") as typeof import("undici"));
}

function createHttp1ProxyClient(origin: URL, poolOptions: object): import("undici").Dispatcher {
  type Connect = ReturnType<typeof import("undici").buildConnector>;
  const connect = isObjectRecord(poolOptions) ? poolOptions.connect : undefined;
  return createUndiciPool(origin, {
    ...poolOptions,
    ...(typeof connect === "function"
      ? {
          connect: (params: Parameters<Connect>[0], callback: Parameters<Connect>[1]) => {
            const { servername, ...withoutServername } = params;
            return connect(
              servername && net.isIP(servername.replace(/^\[|\]$/g, ""))
                ? withoutServername
                : params,
              callback,
            );
          },
        }
      : {}),
  });
}

export function buildProxyConnectOptions(
  options: Omit<UndiciProxyAgentOptionsRecord, "uri">,
  timeoutMs?: number,
) {
  const connect = {
    ...resolveUndiciAutoSelectFamilyConnectOptions(),
    ...(typeof options.connect === "object" ? options.connect : {}),
  };
  const timeout = normalizedTimeout(timeoutMs);
  return {
    autoSelectFamily: connect.autoSelectFamily,
    autoSelectFamilyAttemptTimeout: connect.autoSelectFamilyAttemptTimeout,
    family: "family" in connect ? connect.family : undefined,
    keepAlive: connect.keepAlive,
    keepAliveInitialDelay: connect.keepAliveInitialDelay,
    timeout: options.connectTimeout,
    ...options.proxyTls,
    ...(timeout !== undefined ? { timeout } : {}),
    allowH2: false,
  };
}

function createUndiciClient(
  origin: string | URL,
  options: import("undici").Client.Options,
): import("undici").Dispatcher {
  const { Client } = loadUndiciModule(["Client"]);
  return withUndiciErrorDiagnostics(new Client(origin, options));
}

function createUndiciPool(
  origin: string | URL,
  options: import("undici").Pool.Options,
): import("undici").Dispatcher {
  const { Pool } = loadUndiciModule(["Pool"]);
  return withUndiciErrorDiagnostics(
    new Pool(origin, {
      ...options,
      factory: createUndiciClient,
    }),
  );
}

function createUndiciOriginDispatcher(
  origin: string | URL,
  options: import("undici").Agent.Options,
): import("undici").Dispatcher {
  return options.connections === 1
    ? createUndiciClient(origin, options)
    : createUndiciPool(origin, options);
}

type Http1AgentOptions = NonNullable<UndiciAgentOptions> & {
  factory: NonNullable<NonNullable<UndiciAgentOptions>["factory"]>;
};

export function buildHttp1AgentOptions(
  options: UndiciAgentOptions = {},
  timeoutMs?: number,
): Http1AgentOptions {
  const timeout = normalizedTimeout(timeoutMs);
  // oxlint-disable-next-line typescript/unbound-method -- Undici invokes the factory with the Agent as its receiver.
  const { factory = createUndiciOriginDispatcher } = options;
  return {
    ...options,
    factory,
    allowH2: false,
    connect:
      typeof options.connect === "function"
        ? options.connect
        : {
            ...resolveUndiciAutoSelectFamilyConnectOptions(),
            ...options.connect,
            ...(timeout !== undefined ? { timeout } : {}),
          },
    bodyTimeout: timeout ?? options.bodyTimeout ?? globalUndiciStreamTimeoutMs,
    headersTimeout: timeout ?? options.headersTimeout ?? globalUndiciStreamTimeoutMs,
  };
}

const pooledOriginDispatchers = new WeakMap<object, WeakRef<Dispatcher>>();

export function createPooledHttp1Agent(
  pooledOrigin: string,
  options: UndiciAgentOptions,
  timeoutMs?: number,
): import("undici").Agent {
  const { Agent } = loadUndiciModule(["Agent"]);
  const prepared = buildHttp1AgentOptions(options, timeoutMs);
  const agent: import("undici").Agent = new Agent({
    ...prepared,
    factory(origin, childOptions) {
      const child = prepared.factory.call(this, origin, childOptions);
      if ((typeof origin === "string" ? new URL(origin) : origin).origin === pooledOrigin) {
        pooledOriginDispatchers.set(agent, new WeakRef(child));
      }
      return child;
    },
  });
  return withUndiciErrorDiagnostics(agent);
}

export function takePooledHttp1OriginDispatcher(agent: object): Dispatcher | undefined {
  const origin = pooledOriginDispatchers.get(agent);
  pooledOriginDispatchers.delete(agent);
  return origin?.deref();
}

export function buildHttp1ProxyAgentOptions(
  options: UndiciProxyAgentOptions,
  timeoutMs?: number,
  managedTlsEnv?: NodeJS.ProcessEnv,
): Exclude<UndiciProxyAgentOptions, string> {
  const normalized =
    typeof options === "string" || options instanceof URL ? { uri: options.toString() } : options;
  // oxlint-disable-next-line typescript/unbound-method -- Undici invokes this callback without an options receiver; preserve inherited callbacks too.
  const { clientFactory = createHttp1ProxyClient } = normalized;
  const managed = addActiveManagedProxyTlsOptions(normalized, { env: managedTlsEnv });
  return {
    proxyTunnel: true,
    ...managed,
    ...buildHttp1AgentOptions(managed, timeoutMs),
    clientFactory,
  };
}
