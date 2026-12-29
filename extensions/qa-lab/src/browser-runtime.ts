import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolvePositiveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { sleep } from "openclaw/plugin-sdk/runtime-env";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";

type QaBrowserGateway = {
  call: (
    method: string,
    params: Record<string, unknown>,
    opts?: { timeoutMs?: number },
  ) => Promise<unknown>;
};

type QaBrowserEnv = {
  cfg?: OpenClawConfig;
  gateway: QaBrowserGateway;
};

type QaBrowserRequestParams = {
  method: "GET" | "POST" | "DELETE";
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  timeoutMs?: number;
};

type QaBrowserStatus = {
  enabled?: boolean;
  running?: boolean;
  cdpReady?: boolean;
};

function normalizeBrowserQuery(
  query: QaBrowserRequestParams["query"],
): Record<string, string> | undefined {
  if (!query) {
    return undefined;
  }
  const normalized = Object.fromEntries(
    Object.entries(query)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, String(value)]),
  );
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export async function callQaBrowserRequest<T = unknown>(
  env: QaBrowserEnv,
  params: QaBrowserRequestParams,
): Promise<T> {
  const timeoutMs = resolvePositiveTimerTimeoutMs(
    params.timeoutMs,
    resolveTimeoutMs("plugin.qa-lab.browser.request", 20_000, env.cfg),
  );
  const payload = await env.gateway.call(
    "browser.request",
    {
      method: params.method,
      path: params.path,
      query: normalizeBrowserQuery(params.query),
      body: params.body,
      timeoutMs,
    },
    { timeoutMs },
  );
  return payload as T;
}

export async function qaBrowserOpenTab<T = unknown>(
  env: QaBrowserEnv,
  params: {
    url: string;
    profile?: string;
    timeoutMs?: number;
  },
): Promise<T> {
  return await callQaBrowserRequest<T>(env, {
    method: "POST",
    path: "/tabs/open",
    query: params.profile ? { profile: params.profile } : undefined,
    body: { url: params.url },
    timeoutMs: params.timeoutMs,
  });
}

export async function qaBrowserSnapshot<T = unknown>(
  env: QaBrowserEnv,
  params: {
    profile?: string;
    targetId?: string;
    format?: "ai" | "aria";
    limit?: number;
    interactive?: boolean;
    compact?: boolean;
    depth?: number;
    selector?: string;
    frame?: string;
    labels?: boolean;
    mode?: "efficient";
    maxChars?: number;
    timeoutMs?: number;
  } = {},
): Promise<T> {
  return await callQaBrowserRequest<T>(env, {
    method: "GET",
    path: "/snapshot",
    query: {
      profile: params.profile,
      targetId: params.targetId,
      format: params.format ?? "ai",
      limit: params.limit,
      interactive: params.interactive,
      compact: params.compact,
      depth: params.depth,
      selector: params.selector,
      frame: params.frame,
      labels: params.labels,
      mode: params.mode,
      maxChars: params.maxChars,
    },
    timeoutMs: params.timeoutMs,
  });
}

export async function qaBrowserAct<T = unknown>(
  env: QaBrowserEnv,
  params: {
    profile?: string;
    request: {
      kind: string;
      targetId?: string;
      ref?: string;
      doubleClick?: boolean;
      button?: string;
      modifiers?: string[];
      text?: string;
      submit?: boolean;
      slowly?: boolean;
      key?: string;
      delayMs?: number;
      startRef?: string;
      endRef?: string;
      values?: string[];
      fields?: Array<Record<string, unknown>>;
      width?: number;
      height?: number;
      timeMs?: number;
      selector?: string;
      url?: string;
      loadState?: string;
      textGone?: string;
      timeoutMs?: number;
      fn?: string;
    };
    timeoutMs?: number;
  },
): Promise<T> {
  return await callQaBrowserRequest<T>(env, {
    method: "POST",
    path: "/act",
    query: params.profile ? { profile: params.profile } : undefined,
    body: params.request,
    timeoutMs: params.timeoutMs,
  });
}

function isQaBrowserReady(status: QaBrowserStatus | null | undefined) {
  return status?.enabled === true && status?.running === true && status?.cdpReady === true;
}

export async function waitForQaBrowserReady<T extends QaBrowserStatus = QaBrowserStatus>(
  env: QaBrowserEnv,
  params: {
    profile?: string;
    timeoutMs?: number;
    intervalMs?: number;
    sleepImpl?: (ms: number) => Promise<unknown>;
  } = {},
): Promise<T> {
  const timeoutMs = resolvePositiveTimerTimeoutMs(
    params.timeoutMs,
    resolveTimeoutMs("plugin.qa-lab.browser.ready", 20_000, env.cfg),
  );
  const probeTimeoutMs = resolveTimeoutMs("plugin.qa-lab.browser.ready-probe", 5_000, env.cfg);
  const intervalMs = resolvePositiveTimerTimeoutMs(params.intervalMs, 250);
  const deadline = Date.now() + timeoutMs;
  let lastStatus: QaBrowserStatus | null = null;
  for (let remainingMs = timeoutMs; remainingMs > 0; remainingMs = deadline - Date.now()) {
    lastStatus = await callQaBrowserRequest<QaBrowserStatus>(env, {
      method: "GET",
      path: "/",
      query: params.profile ? { profile: params.profile } : undefined,
      timeoutMs: Math.min(remainingMs, probeTimeoutMs),
    });
    if (isQaBrowserReady(lastStatus)) {
      return lastStatus as T;
    }
    const delayMs = Math.min(intervalMs, deadline - Date.now());
    if (delayMs > 0) {
      await (params.sleepImpl ?? sleep)(delayMs);
    }
  }
  throw new Error(
    `browser control not ready after ${timeoutMs}ms${
      lastStatus ? ` (${JSON.stringify(lastStatus)})` : ""
    }`,
  );
}
