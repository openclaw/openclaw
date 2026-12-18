import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { logWarn } from "../../logger.js";
import { formatErrorMessage } from "../errors.js";
import { resolveEnvHttpProxyAgentOptions } from "./proxy-env.js";
import { fetchWithPreparedRuntimeDispatcher } from "./runtime-fetch.js";
import {
  createHttp1EnvHttpProxyAgent,
  createHttp1ProxyAgent,
  loadUndiciRuntimeDeps,
} from "./undici-runtime.js";

const PROXY_FETCH_PROXY_URL = Symbol.for("openclaw.proxyFetch.proxyUrl");
type ProxyFetchWithMetadata = typeof fetch & {
  [PROXY_FETCH_PROXY_URL]?: string;
};

export function makeProxyFetch(proxyUrl: string): typeof fetch {
  const runtimeDeps = loadUndiciRuntimeDeps();
  let agent: ReturnType<typeof createHttp1ProxyAgent> | null = null;
  const proxyFetch: ProxyFetchWithMetadata = (input, init) => {
    agent ??= createHttp1ProxyAgent({ uri: proxyUrl });
    return fetchWithPreparedRuntimeDispatcher(runtimeDeps, input, {
      ...init,
      dispatcher: agent,
    });
  };
  Object.defineProperty(proxyFetch, PROXY_FETCH_PROXY_URL, {
    value: proxyUrl,
  });
  return proxyFetch;
}

export function getProxyUrlFromFetch(fetchImpl?: typeof fetch): string | undefined {
  const proxyUrl = (fetchImpl as ProxyFetchWithMetadata | undefined)?.[PROXY_FETCH_PROXY_URL];
  return normalizeOptionalString(proxyUrl);
}

export function resolveProxyFetchFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): typeof fetch | undefined {
  const proxyOptions = resolveEnvHttpProxyAgentOptions(env);
  if (!proxyOptions) {
    return undefined;
  }
  try {
    const runtimeDeps = loadUndiciRuntimeDeps();
    const agent = createHttp1EnvHttpProxyAgent(proxyOptions, undefined, env);
    return ((input: RequestInfo | URL, init?: RequestInit) =>
      fetchWithPreparedRuntimeDispatcher(runtimeDeps, input, {
        ...init,
        dispatcher: agent,
      })) as typeof fetch;
  } catch (err) {
    logWarn(
      `Proxy env var set but agent creation failed — falling back to direct fetch: ${formatErrorMessage(err)}`,
    );
    return undefined;
  }
}
