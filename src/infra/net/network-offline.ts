import type { LookupAddress } from "node:dns";
import { Resolver, lookup as systemLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { fetchWithSsrFGuard, withTrustedEnvProxyGuardedFetchMode } from "./fetch-guard.js";
import { shouldUseEnvHttpProxyForUrl } from "./proxy-env.js";
import { isBlockedHostnameOrIp, isPrivateIpAddress } from "./ssrf.js";

const getAnswerTimeoutMs = () => resolveTimeoutMs("infra.network-offline.answer", 3_000);
const VPN_ADDRESSES = { allowRfc2544BenchmarkRange: true, allowIpv6UniqueLocalRange: true };
const VPN_PLACEHOLDERS = { allowRfc2544BenchmarkRange: true };
const INDEPENDENT_SITES = ["https://docs.openclaw.ai", "https://github.com"];

const pendingSystemLookups = new Map<string, Promise<LookupAddress[]>>();

async function lookupWithoutWorkerThread(host: string): Promise<LookupAddress[]> {
  const resolver = new Resolver({ timeout: getAnswerTimeoutMs(), tries: 1 });
  const deadline = setTimeout(() => resolver.cancel(), getAnswerTimeoutMs());
  try {
    const [v4, v6] = await Promise.all([
      resolver.resolve4(host).catch(() => []),
      resolver.resolve6(host).catch(() => []),
    ]);
    return [
      ...v4.map((address) => ({ address, family: 4 })),
      ...v6.map((address) => ({ address, family: 6 })),
    ];
  } finally {
    clearTimeout(deadline);
  }
}

async function lookupModelHost(host: string): Promise<LookupAddress[]> {
  let system = pendingSystemLookups.get(host);
  if (!system) {
    system = systemLookup(host, { all: true })
      .catch(() => [])
      .finally(() => pendingSystemLookups.delete(host));
    pendingSystemLookups.set(host, system);
  }
  let deadline: NodeJS.Timeout | undefined;
  const unanswered = new Promise<LookupAddress[]>((resolve) => {
    deadline = setTimeout(resolve, getAnswerTimeoutMs(), []);
  });
  return await Promise.race([system, unanswered]).finally(() => clearTimeout(deadline));
}

const hasPrivateAddress = (addresses: LookupAddress[]) =>
  addresses.some(({ address }) => isPrivateIpAddress(address, VPN_PLACEHOLDERS));

async function answers(
  url: string,
  lookupFn: typeof lookupModelHost,
  signal: AbortSignal,
): Promise<void> {
  let answered = false;
  const request = {
    url,
    init: { method: "HEAD" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(getAnswerTimeoutMs())]),
    maxRedirects: 0,
    policy: VPN_ADDRESSES,
    lookupFn,
    onResponse: () => {
      answered = true;
    },
  };
  try {
    const { release } = await fetchWithSsrFGuard(
      shouldUseEnvHttpProxyForUrl(url) ? withTrustedEnvProxyGuardedFetchMode(request) : request,
    );
    await release();
  } catch (error) {
    if (!answered) {
      throw error;
    }
  }
}

export async function isNetworkOffline(baseUrl: string, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  const url = URL.parse(baseUrl);
  const host = url?.hostname.replace(/^\[|\]$/g, "");
  if (url?.protocol !== "https:" || !host || isBlockedHostnameOrIp(host, VPN_PLACEHOLDERS)) {
    return false;
  }
  if (
    !isIP(host) &&
    !shouldUseEnvHttpProxyForUrl(baseUrl) &&
    hasPrivateAddress(await lookupModelHost(host))
  ) {
    const sites = await Promise.all(
      INDEPENDENT_SITES.map((site) => lookupWithoutWorkerThread(new URL(site).hostname)),
    );
    if (!sites.some(hasPrivateAddress)) {
      return false;
    }
  }
  signal?.throwIfAborted();
  const settled = new AbortController();
  const attempt = signal ? AbortSignal.any([signal, settled.signal]) : settled.signal;
  const offline = await Promise.any([
    answers(url.origin, lookupModelHost, attempt),
    ...INDEPENDENT_SITES.map((site) => answers(site, lookupWithoutWorkerThread, attempt)),
  ]).then(
    () => false,
    () => true,
  );
  settled.abort();
  signal?.throwIfAborted();
  return offline;
}
