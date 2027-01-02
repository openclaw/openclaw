import { randomUUID, X509Certificate } from "node:crypto";
import tls from "node:tls";
import { collectErrorGraphCandidates, readErrorCauses } from "../infra/errors.js";
import { shouldUseEnvHttpProxyForUrl } from "../infra/net/proxy-env.js";
import type { PinnedDispatcherPolicy } from "../infra/net/ssrf.js";
import type { Model } from "../llm/types.js";
import type { ProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";
import { isSecretEgressProxyEnv } from "../secrets/egress-proxy/environment.js";
import {
  containsSecretSentinel,
  looksLikeSecretSentinel,
  resolveSecretSentinel,
  swapSecretSentinelsInText,
} from "../secrets/sentinel.js";

const applyProxyKey = Symbol("applySecretEgressProxyKey");
type ProxyKeyModel = Model & {
  [applyProxyKey]?: (
    url: string,
    headers: Headers,
  ) => Extract<PinnedDispatcherPolicy, { mode: "explicit-proxy" }>;
};

export function formatSecretEgressProxyFailure(error: Error): string {
  for (const cause of collectErrorGraphCandidates(error, readErrorCauses)) {
    if (!(cause instanceof Error)) {
      continue;
    }
    if (cause.message.startsWith("Proxy response (403)")) {
      return "The Gateway secret egress proxy denied this destination. Use an allowed model or ask the Gateway operator to check the destination allowlist.";
    }
    if (cause.message.startsWith("Proxy response (407)")) {
      return "The Gateway secret egress proxy grant is no longer valid. Start a new Gateway exec command or use view_image for images.";
    }
  }
  return "Google request through the Gateway secret egress proxy failed. Check the proxy connection or use view_image for images.";
}

function refuseProxyKey(): never {
  throw new Error(
    "This protected Google API key needs the Gateway secret egress proxy. Use Google Interactions in Gateway exec without a proxy override or NO_PROXY match, or use view_image for images.",
  );
}

export function bindSecretEgressProxyKey(model: ProviderRuntimeModel, apiKey: string) {
  const env = process.env;
  const egress = model.compat?.secretEgress;
  if (
    !(egress?.apiKeyEnv instanceof Set) ||
    !looksLikeSecretSentinel(apiKey) ||
    ![...egress.apiKeyEnv].some((name) => apiKey === env[name]) ||
    resolveSecretSentinel(apiKey) !== undefined
  ) {
    return undefined;
  }
  const base = URL.parse(model.baseUrl);
  const proxyUrl = env.HTTPS_PROXY;
  const header = egress.apiKeyHeader;
  if (
    !header ||
    base?.protocol !== "https:" ||
    base.port ||
    !proxyUrl ||
    env.https_proxy !== proxyUrl ||
    !isSecretEgressProxyEnv(env, "NODE_USE_ENV_PROXY") ||
    !isSecretEgressProxyEnv(env, "NODE_EXTRA_CA_CERTS")
  ) {
    refuseProxyKey();
  }
  const ca = tls.getCACertificates("extra")[0];
  if (!ca || new X509Certificate(ca).subject !== "CN=OpenClaw Secret Egress Proxy") {
    refuseProxyKey();
  }
  const marker = randomUUID();
  const bound: ProxyKeyModel = {
    ...model,
    [applyProxyKey](url, headers) {
      if (
        URL.parse(url)?.origin !== base.origin ||
        !shouldUseEnvHttpProxyForUrl(url) ||
        headers.get(header) !== marker
      ) {
        refuseProxyKey();
      }
      headers.set(header, apiKey);
      return {
        mode: "explicit-proxy",
        proxyUrl,
        allowPrivateProxy: true,
        proxyTls: { ca, rejectUnauthorized: true },
      };
    },
  };
  return { model: bound, apiKey: marker };
}

function headersContainSecretSentinel(headers: HeadersInit | undefined): boolean {
  if (!headers) {
    return false;
  }
  const normalized =
    headers instanceof Headers && headers[Symbol.iterator] === Headers.prototype.entries
      ? headers
      : new Headers(headers);
  for (const value of Headers.prototype.values.call(normalized)) {
    if (containsSecretSentinel(value)) {
      return true;
    }
  }
  return false;
}

export function resolveModelSecretEgress(params: {
  model: ProxyKeyModel;
  url: string;
  headers?: HeadersInit;
  allowEnvProxy: boolean;
}): {
  url: string;
  headers?: Headers;
  proxy?: PinnedDispatcherPolicy;
} {
  const swapped = swapSecretSentinelsForEgress(params);
  const applyKey = params.model[applyProxyKey];
  if (!applyKey) {
    return swapped;
  }
  if (!params.allowEnvProxy) {
    refuseProxyKey();
  }
  const headers = swapped.headers ?? new Headers(params.headers);
  return { url: swapped.url, headers, proxy: applyKey(swapped.url, headers) };
}

export function swapSecretSentinelsForEgress(params: { url: string; headers?: HeadersInit }): {
  url: string;
  headers?: Headers;
} {
  if (!containsSecretSentinel(params.url) && !headersContainSecretSentinel(params.headers)) {
    return { url: params.url };
  }
  const urlSwap = swapSecretSentinelsInText(params.url, encodeURIComponent);
  const headers = params.headers ? new Headers(params.headers) : undefined;
  const unknown = new Set(urlSwap.unknown);
  if (headers) {
    for (const [name, value] of headers.entries()) {
      const swapped = swapSecretSentinelsInText(value);
      headers.set(name, swapped.text);
      for (const sentinel of swapped.unknown) {
        unknown.add(sentinel);
      }
    }
  }
  const unresolved = unknown.values().next().value;
  if (unresolved) {
    throw new Error(
      `Secret sentinel ${unresolved} is not registered in this process; refusing to send request`,
    );
  }
  return { url: urlSwap.text, ...(headers ? { headers } : {}) };
}
