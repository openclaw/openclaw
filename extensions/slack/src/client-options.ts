import { createRequire } from "node:module";
import { WebAPIRateLimitedError, type RetryOptions, type WebClientOptions } from "@slack/web-api";
import {
  addActiveManagedProxyTlsOptions,
  createHttp1EnvHttpProxyAgent,
  captureChannelReadAuthority,
  resolveFetch,
  resolveEnvHttpProxyAgentOptions,
} from "openclaw/plugin-sdk/fetch-runtime";
import { isDebugProxyGlobalFetchPatchInstalled } from "openclaw/plugin-sdk/proxy-capture";
import { parseRetryAfterHeaderSeconds, retryAsync } from "openclaw/plugin-sdk/retry-runtime";
import { sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import { fetchWithRuntimeDispatcher } from "openclaw/plugin-sdk/runtime-fetch";
import type { EnvHttpProxyAgent as SlackSocketModeEnvHttpProxyAgent } from "undici";

export type SlackProxyDispatcher = ReturnType<typeof createHttp1EnvHttpProxyAgent>;
export type SlackSocketModeDispatcher = SlackSocketModeEnvHttpProxyAgent;
export type SlackLookupClientOptions = Pick<
  WebClientOptions,
  "fetch" | "slackApiUrl" | "teamId" | "timeout"
>;

export const SLACK_DEFAULT_RETRY_OPTIONS: RetryOptions = {
  retries: 2,
  factor: 2,
  minTimeout: 500,
  maxTimeout: 3000,
  randomize: true,
};

export const SLACK_WRITE_RETRY_OPTIONS: RetryOptions = {
  retries: 0,
};

const SLACK_READ_TIMEOUT_MS = 30_000;
const SLACK_POST_MESSAGE_TIMEOUT_MS = 30_000;

const SLACK_LOOKUP_RETRY_OPTIONS: RetryOptions = {
  retries: 0,
};

function normalizeSlackFetchInit(init?: RequestInit): RequestInit | undefined {
  if (init?.body !== "") {
    return init;
  }
  const { body: _body, ...rest } = init;
  return rest;
}

function resolveSlackProxyDispatcher(): SlackProxyDispatcher | undefined {
  const options = resolveEnvHttpProxyAgentOptions();
  if (!options) {
    return undefined;
  }
  try {
    return createHttp1EnvHttpProxyAgent(options, undefined, process.env);
  } catch {
    return undefined;
  }
}

type SlackSocketModeUndici = Pick<typeof import("undici"), "EnvHttpProxyAgent">;
let slackSocketModeUndici: SlackSocketModeUndici | undefined;

function loadSlackSocketModeUndici(): SlackSocketModeUndici {
  if (slackSocketModeUndici) {
    return slackSocketModeUndici;
  }
  const requireFromPlugin = createRequire(import.meta.url);
  const requireFromBolt = createRequire(requireFromPlugin.resolve("@slack/bolt/package.json"));
  const requireFromSocketMode = createRequire(
    requireFromBolt.resolve("@slack/socket-mode/package.json"),
  );
  // SAFETY: package-relative resolution pins this require to Socket Mode's declared undici.
  slackSocketModeUndici = requireFromSocketMode("undici/index.js") as SlackSocketModeUndici;
  return slackSocketModeUndici;
}

function resolveSlackSocketModeDispatcher(
  webApi: SlackProxyDispatcher | undefined,
): SlackSocketModeDispatcher | undefined {
  const options = resolveEnvHttpProxyAgentOptions();
  if (!options) {
    return undefined;
  }
  const { EnvHttpProxyAgent } = loadSlackSocketModeUndici();
  if (webApi instanceof EnvHttpProxyAgent) {
    return webApi;
  }
  const agentOptions = addActiveManagedProxyTlsOptions(options);
  try {
    return new EnvHttpProxyAgent(agentOptions);
  } catch {
    return undefined;
  }
}

export function resolveSlackMonitorDispatchers(mode: "socket" | "http" | "relay") {
  const webApi = resolveSlackProxyDispatcher();
  const socketMode = mode === "socket" ? resolveSlackSocketModeDispatcher(webApi) : undefined;
  return {
    webApi,
    socketMode,
    close: async () => {
      await webApi?.close();
      if (socketMode !== webApi) {
        await socketMode?.close();
      }
    },
  };
}

const DIRECT_SLACK_DISPATCHER_OPTIONS = {
  httpProxy: "",
  httpsProxy: "",
  noProxy: "*",
};

export function createSlackProbeDispatcher(timeoutMs: number): SlackProxyDispatcher {
  const options = resolveEnvHttpProxyAgentOptions() ?? DIRECT_SLACK_DISPATCHER_OPTIONS;
  try {
    return createHttp1EnvHttpProxyAgent(options, timeoutMs, process.env);
  } catch {
    return createHttp1EnvHttpProxyAgent(DIRECT_SLACK_DISPATCHER_OPTIONS, timeoutMs, {});
  }
}

function buildSlackFetch(
  dispatcher?: SlackProxyDispatcher,
): NonNullable<WebClientOptions["fetch"]> | undefined {
  if (!dispatcher || isDebugProxyGlobalFetchPatchInstalled()) {
    const slackFetch = resolveFetch();
    if (!slackFetch) {
      return undefined;
    }
    return ((input: RequestInfo | URL, init?: RequestInit) =>
      slackFetch(input, normalizeSlackFetchInit(init))) as NonNullable<WebClientOptions["fetch"]>;
  }
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    return fetchWithRuntimeDispatcher(input, {
      ...normalizeSlackFetchInit(init),
      dispatcher,
    });
  }) as NonNullable<WebClientOptions["fetch"]>;
}

function fenceSlackReadFetch(
  slackFetch: NonNullable<WebClientOptions["fetch"]>,
  assertDirectAdapterHandoff?: () => void,
): NonNullable<WebClientOptions["fetch"]> {
  const assertReadAuthority = captureChannelReadAuthority();
  return async (input, init) => {
    assertReadAuthority?.();
    captureChannelReadAuthority()?.();
    assertDirectAdapterHandoff?.();
    return slackFetch(input, init);
  };
}

function boundSlackPostMessageFetch(
  slackFetch: NonNullable<WebClientOptions["fetch"]>,
): NonNullable<WebClientOptions["fetch"]> {
  return (input, init) => {
    if (!new URL(input).pathname.endsWith("/chat.postMessage")) {
      return slackFetch(input, init);
    }
    const deadline = new AbortController();
    setTimeout(
      () =>
        deadline.abort(
          new Error(
            "Slack did not confirm this message within 30 seconds. It may already be visible; do not resend it.",
          ),
        ),
      SLACK_POST_MESSAGE_TIMEOUT_MS,
    ).unref();
    return slackFetch(input, {
      ...init,
      signal: init?.signal ? AbortSignal.any([init.signal, deadline.signal]) : deadline.signal,
    });
  };
}

function resolveSlackClientOptions(
  input: WebClientOptions,
  dispatcher: SlackProxyDispatcher | undefined,
  assertDirectAdapterHandoff: (() => void) | undefined,
): WebClientOptions {
  const options: WebClientOptions = Object.assign({}, input);
  const slackApiUrl = options.slackApiUrl ?? (process.env.SLACK_API_URL?.trim() || undefined);
  const fetch = options.fetch ?? buildSlackFetch(dispatcher);
  if (slackApiUrl !== undefined) {
    options.slackApiUrl = slackApiUrl;
  } else {
    delete options.slackApiUrl;
  }
  if (!fetch) {
    if (assertDirectAdapterHandoff) {
      throw new Error("Slack request fetch is unavailable for live authority.");
    }
  } else {
    options.fetch = fenceSlackReadFetch(fetch, assertDirectAdapterHandoff);
  }
  return options;
}

export function resolveSlackWebClientOptions(
  options: WebClientOptions = {},
  dispatcher = resolveSlackProxyDispatcher(),
  assertDirectAdapterHandoff?: () => void,
): WebClientOptions {
  const resolved = resolveSlackClientOptions(options, dispatcher, assertDirectAdapterHandoff);
  resolved.retryConfig ??= SLACK_DEFAULT_RETRY_OPTIONS;
  return resolved;
}

export function resolveSlackReadClientOptions(
  options: WebClientOptions = {},
  dispatcher = resolveSlackProxyDispatcher(),
  assertDirectAdapterHandoff?: () => void,
): WebClientOptions {
  const resolved = resolveSlackWebClientOptions(options, dispatcher, assertDirectAdapterHandoff);
  resolved.timeout ??= SLACK_READ_TIMEOUT_MS;
  return resolved;
}

export function resolveSlackWriteClientOptions(
  options: WebClientOptions = {},
  dispatcher = resolveSlackProxyDispatcher(),
  assertDirectAdapterHandoff?: () => void,
): WebClientOptions {
  const resolved = resolveSlackClientOptions(options, dispatcher, assertDirectAdapterHandoff);
  resolved.retryConfig ??= SLACK_WRITE_RETRY_OPTIONS;
  if (resolved.fetch && resolved.timeout === undefined) {
    resolved.fetch = boundSlackPostMessageFetch(resolved.fetch);
  }
  if (resolved.rejectRateLimitedCalls !== true && resolved.retryConfig.retries === 0) {
    const slackFetch = resolved.fetch ?? buildSlackFetch(dispatcher);
    if (slackFetch) {
      resolved.fetch = (input, init) =>
        retryAsync(
          async () => {
            init?.signal?.throwIfAborted();
            const response = await slackFetch(input, init);
            if (response.status !== 429) {
              return response;
            }
            const retryAfter = parseRetryAfterHeaderSeconds(response.headers.get("retry-after"));
            // SAFETY: Runtime fetch responses expose an optional standard body stream.
            void (response as { body?: ReadableStream | null }).body
              ?.cancel()
              .catch(() => undefined);
            init?.signal?.throwIfAborted();
            if (retryAfter === undefined || retryAfter * 1000 > 2_147_000_000) {
              return response;
            }
            throw new WebAPIRateLimitedError(retryAfter);
          },
          {
            attempts: 3,
            minDelayMs: 0,
            maxDelayMs: 0,
            shouldRetry: (error) => error instanceof WebAPIRateLimitedError,
            retryAfterMs: (error) =>
              error instanceof WebAPIRateLimitedError ? error.retryAfter * 1000 : undefined,
            sleep: (delayMs) => sleepWithAbort(delayMs, init?.signal),
          },
        );
    }
    resolved.rejectRateLimitedCalls = true;
  }
  return resolved;
}

export function resolveSlackLookupClientOptions(
  options: SlackLookupClientOptions = {},
  dispatcher = resolveSlackProxyDispatcher(),
  assertDirectAdapterHandoff?: () => void,
): WebClientOptions {
  const resolved = resolveSlackClientOptions(options, dispatcher, assertDirectAdapterHandoff);
  resolved.rejectRateLimitedCalls = true;
  resolved.retryConfig = SLACK_LOOKUP_RETRY_OPTIONS;
  resolved.timeout ??= SLACK_READ_TIMEOUT_MS;
  return resolved;
}
