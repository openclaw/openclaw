import { runCommandWithRuntime } from "openclaw/plugin-sdk/cli-runtime";
import { getAsyncWorkSignal } from "openclaw/plugin-sdk/concurrency-runtime";
import {
  callGatewayFromCli,
  isImplicitLocalGatewayTargetFromCli,
  type GatewayRpcOpts,
} from "openclaw/plugin-sdk/gateway-runtime";
import {
  addTimerTimeoutGraceMs,
  MAX_TIMER_TIMEOUT_MS,
  parseStrictNonNegativeInteger,
  parseStrictPositiveInteger,
} from "openclaw/plugin-sdk/number-runtime";
import { danger, defaultRuntime } from "openclaw/plugin-sdk/runtime-env";
import { parseBooleanValue } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import {
  BROWSER_REQUEST_GATEWAY_METHOD,
  BROWSER_REQUEST_GATEWAY_SCOPES,
} from "../browser-gateway-contract.js";
import {
  type BrowserRequestTimeoutSource,
  resolveBrowserProxyTimeouts,
} from "../browser-proxy-timeouts.js";
import { BROWSER_ACTION_TRANSPORT_SLACK_MS } from "../browser/act-policy.js";
import { normalizeBrowserRequestPath } from "../browser/request-policy.js";
import { normalizeBrowserTimerDelayMs } from "../browser/timer-delay.js";

export type BrowserParentOpts = GatewayRpcOpts & {
  json?: boolean;
  browserProfile?: string;
  timeoutSource?: BrowserRequestTimeoutSource;
};

export const BROWSER_TAB_REFERENCE_HELP =
  "Tab reference: suggested target id, tab id, label, raw target id, or unique raw prefix";

type BrowserRequestParams = {
  method: "GET" | "POST" | "DELETE";
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
};

export function withBrowserActionTimeoutSlack(timeoutMs: number | undefined): number {
  return (
    addTimerTimeoutGraceMs(
      timeoutMs ?? resolveTimeoutMs("plugin.browser.response-body", 20_000),
      resolveTimeoutMs("plugin.browser.transport-grace", BROWSER_ACTION_TRANSPORT_SLACK_MS),
    ) ?? 1
  );
}

export async function runBrowserCliCommand(
  action: () => Promise<void>,
  errorPolicy: "runtime" | "inline" = "runtime",
): Promise<void> {
  const run = async () => {
    try {
      await action();
    } catch (error) {
      const signal = getAsyncWorkSignal();
      if (signal?.aborted && error === signal.reason) {
        return;
      }
      throw error;
    }
  };
  const reportError = (error: unknown) => {
    defaultRuntime.error(danger(String(error)));
    defaultRuntime.exit(1);
  };
  if (errorPolicy === "runtime") {
    await runCommandWithRuntime(defaultRuntime, run, reportError);
    return;
  }
  try {
    await run();
  } catch (error) {
    reportError(error);
  }
}

export async function runBrowserCliRequest<T = unknown>(params: {
  parent: BrowserParentOpts;
  method?: BrowserRequestParams["method"];
  path: string;
  query?: BrowserRequestParams["query"];
  body?: unknown;
  profile?: string | null;
  timeoutMs?: number;
  errorPolicy?: "runtime" | "inline";
  successMessage?: string | ((result: T) => string);
  print?: (result: T) => void;
  json?: (result: T) => unknown;
}): Promise<void> {
  const action = async () => {
    const profile =
      params.profile === null ? undefined : (params.profile ?? params.parent.browserProfile);
    const result = await callBrowserRequest<T>(
      params.parent,
      {
        method: params.method ?? "POST",
        path: params.path,
        query: resolveBrowserProfileQuery(profile, params.query),
        body: params.body,
      },
      { timeoutMs: params.timeoutMs },
    );
    if (params.parent.json) {
      defaultRuntime.writeJson(params.json ? params.json(result) : result);
    } else if (params.print) {
      params.print(result);
    } else if (params.successMessage !== undefined) {
      defaultRuntime.log(
        typeof params.successMessage === "function"
          ? params.successMessage(result)
          : params.successMessage,
      );
    }
  };
  const errorPolicy = params.parent.json ? "runtime" : params.errorPolicy;
  await runBrowserCliCommand(action, errorPolicy);
}

export function printBrowserJsonResult(parent: BrowserParentOpts, payload: unknown): boolean {
  if (!parent?.json) {
    return false;
  }
  defaultRuntime.writeJson(payload);
  return true;
}

export function printBrowserList<T>(
  entries: T[],
  emptyMessage: string,
  format: (entry: T, index: number) => string,
  header?: string,
): void {
  if (entries.length === 0) {
    defaultRuntime.log(emptyMessage);
    return;
  }
  if (header !== undefined) {
    defaultRuntime.log(header);
  }
  defaultRuntime.log(entries.map(format).join("\n"));
}

export function resolveBrowserProfileQuery(
  profile?: string,
  extra?: BrowserRequestParams["query"],
): BrowserRequestParams["query"] {
  const query = { ...(profile ? { profile } : {}), ...extra };
  return Object.keys(query).length > 0 ? query : undefined;
}

function normalizeQuery(query: BrowserRequestParams["query"]): Record<string, string> | undefined {
  if (!query) {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) {
      continue;
    }
    out[key] = String(value);
  }
  return Object.keys(out).length ? out : undefined;
}

export function parseBrowserPositiveIntegerOption(raw: string, flag: string): number {
  const parsed = parseStrictPositiveInteger(raw);
  if (parsed === undefined) {
    throw new Error(`${flag} must be a positive integer.`);
  }
  return parsed;
}

export function parseBrowserNonNegativeIntegerOption(raw: string, flag: string): number {
  const parsed = parseStrictNonNegativeInteger(raw);
  if (parsed === undefined) {
    throw new Error(`${flag} must be a non-negative integer.`);
  }
  return parsed;
}

export async function callBrowserRequest<T>(
  opts: BrowserParentOpts,
  params: BrowserRequestParams,
  extra?: { timeoutMs?: number; interruptible?: boolean },
): Promise<T> {
  const query = normalizeQuery(params.query);
  const path = normalizeBrowserRequestPath(params.path);
  const sideEffectOption =
    path === "/snapshot"
      ? query?.labels
      : path === "/errors" || path === "/requests"
        ? query?.clear
        : undefined;
  const hasSideEffect =
    parseBooleanValue(sideEffectOption, { truthy: ["true", "1", "yes"] }) === true;
  const signal =
    params.method === "GET" && !hasSideEffect && extra?.interruptible !== false
      ? getAsyncWorkSignal()
      : undefined;
  signal?.throwIfAborted();
  const { timeoutSource, ...gatewayOptions } = opts;
  const resolvedTimeout =
    timeoutSource === "explicit" && opts.timeout !== undefined
      ? parseBrowserPositiveIntegerOption(opts.timeout, "--timeout")
      : typeof extra?.timeoutMs === "number" && Number.isFinite(extra.timeoutMs)
        ? normalizeBrowserTimerDelayMs(extra.timeoutMs)
        : typeof opts.timeout === "string"
          ? normalizeBrowserTimerDelayMs(
              parseBrowserPositiveIntegerOption(opts.timeout, "--timeout"),
            )
          : undefined;
  const budgets =
    resolvedTimeout === undefined ? undefined : resolveBrowserProxyTimeouts(resolvedTimeout);
  let gatewayTimeoutMs = budgets?.gatewayTimeoutMs;
  if (budgets && timeoutSource === "inferred") {
    gatewayTimeoutMs = (await isImplicitLocalGatewayTargetFromCli(gatewayOptions))
      ? Math.max(
          budgets.gatewayTimeoutMs,
          resolveBrowserProxyTimeouts(resolvedTimeout, undefined, timeoutSource).gatewayTimeoutMs,
        )
      : MAX_TIMER_TIMEOUT_MS;
    signal?.throwIfAborted();
  }
  const payload = await callGatewayFromCli(
    BROWSER_REQUEST_GATEWAY_METHOD,
    { ...gatewayOptions, timeout: gatewayTimeoutMs ? String(gatewayTimeoutMs) : opts.timeout },
    {
      method: params.method,
      path: params.path,
      query,
      body: params.body,
      timeoutMs: budgets?.proxyTimeoutMs,
      timeoutSource,
    },
    { scopes: [...BROWSER_REQUEST_GATEWAY_SCOPES], ...(signal ? { signal } : {}) },
  ).catch((error: unknown) => {
    signal?.throwIfAborted();
    throw error;
  });
  signal?.throwIfAborted();
  if (payload === undefined) {
    throw new Error("Unexpected browser.request response");
  }
  return payload as T;
}
