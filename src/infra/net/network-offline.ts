import { createSocket } from "node:dgram";
import { Resolver, lookup as systemLookup } from "node:dns/promises";
import { connect as connectTcp, isIP } from "node:net";
import { checkServerIdentity, connect as connectTls } from "node:tls";
import { resolveEnvHttpProxyAgentOptions, shouldUseEnvHttpProxyForUrl } from "./proxy-env.js";
import { isPrivateIpAddress } from "./ssrf.js";

const ANSWER_TIMEOUT_MS = 3_000;
const DNS_ANSWERED_CODES = new Set(["ENOTFOUND", "ENODATA"]);
const NO_ROUTE_CODES = new Set(["ENETUNREACH", "ENETDOWN", "EHOSTUNREACH", "EADDRNOTAVAIL"]);
const INDEPENDENT_HOSTS = ["docs.openclaw.ai", "github.com"];

type Lookup = { addresses: string[]; answered: boolean };

function hostOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "");
}

function envProxyFor(url: string): URL | null {
  if (!shouldUseEnvHttpProxyForUrl(url)) {
    return null;
  }
  const proxies = resolveEnvHttpProxyAgentOptions();
  const proxy = url.startsWith("https:") ? proxies?.httpsProxy : proxies?.httpProxy;
  return proxy ? URL.parse(proxy) : null;
}

function hasNoRoute(address: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createSocket(isIP(address) === 6 ? "udp6" : "udp4");
    const finish = (error?: NodeJS.ErrnoException) => {
      socket.removeAllListeners();
      socket.on("error", () => {});
      socket.close();
      resolve(error?.code !== undefined && NO_ROUTE_CODES.has(error.code));
    };
    socket.once("error", finish);
    socket.once("connect", () => finish());
    socket.connect(9, address);
  });
}

async function lookup(host: string, signal: AbortSignal): Promise<Lookup> {
  if (isIP(host)) {
    return { addresses: [host], answered: true };
  }
  const resolver = new Resolver({ timeout: ANSWER_TIMEOUT_MS, tries: 1 });
  const cancel = () => resolver.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const results = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
    return {
      addresses: results.flatMap((result) =>
        result.status === "fulfilled" ? result.value.slice(0, 1) : [],
      ),
      answered: results.some(
        (result) =>
          result.status === "fulfilled" ||
          DNS_ANSWERED_CODES.has((result.reason as NodeJS.ErrnoException).code ?? ""),
      ),
    };
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

function answers(params: {
  host: string;
  address: string;
  port: number;
  tls: boolean;
  signal: AbortSignal;
}): Promise<boolean> {
  const { host, address, port, signal } = params;
  return new Promise((resolve) => {
    const tls = params.tls
      ? connectTls({
          host: address,
          port,
          ...(isIP(host) ? {} : { servername: host }),
          rejectUnauthorized: false,
        })
      : undefined;
    const socket = tls ?? connectTcp({ host: address, port });
    const finish = (reached: boolean) => {
      signal.removeEventListener("abort", giveUp);
      socket.destroy();
      resolve(reached);
    };
    const giveUp = () => finish(false);
    socket.on("error", giveUp);
    if (signal.aborted) {
      giveUp();
      return;
    }
    signal.addEventListener("abort", giveUp, { once: true });
    if (tls) {
      tls.once("secureConnect", () =>
        finish(checkServerIdentity(host, tls.getPeerCertificate()) === undefined),
      );
    } else {
      socket.once("connect", () => finish(true));
    }
  });
}

const pendingSystemLookups = new Map<string, Promise<string[]>>();

async function lookupModelHost(host: string, signal: AbortSignal): Promise<Lookup> {
  let system = pendingSystemLookups.get(host);
  if (!system) {
    system = systemLookup(host, { all: true })
      .then(
        (found) => found.map(({ address }) => address),
        () => [],
      )
      .finally(() => pendingSystemLookups.delete(host));
    pendingSystemLookups.set(host, system);
  }
  const aborted = new Promise<string[]>((resolve) => {
    if (signal.aborted) {
      resolve([]);
    }
    signal.addEventListener("abort", () => resolve([]), { once: true });
  });
  const [known, addresses] = await Promise.all([
    lookup(host, signal),
    Promise.race([system, aborted]),
  ]);
  return {
    addresses: [...new Set([...addresses, ...known.addresses])],
    answered: known.answered || addresses.length > 0,
  };
}

async function isAnyReachable(
  targets: { host: string; port: number; tls: boolean; known?: Lookup }[],
  signal: AbortSignal,
): Promise<boolean> {
  const settled = new AbortController();
  const attempt = AbortSignal.any([signal, settled.signal]);
  try {
    await Promise.any(
      targets.map(async ({ known, ...target }) => {
        const { addresses } = known ?? (await lookup(target.host, attempt));
        await Promise.any(
          addresses.map(async (address) => {
            if (!(await answers({ ...target, address, signal: attempt }))) {
              throw new Error("no answer");
            }
          }),
        );
      }),
    );
    return true;
  } catch {
    return false;
  } finally {
    settled.abort();
  }
}

export async function isNetworkOffline(url: string, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  const target = URL.parse(url);
  const proxy = envProxyFor(url);
  const hop = proxy ?? target;
  const host = hop && hostOf(hop);
  if (!host || host === "localhost" || host.endsWith(".localhost")) {
    return false;
  }
  const deadline = AbortSignal.timeout(ANSWER_TIMEOUT_MS);
  const attempt = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const known = await lookupModelHost(host, attempt);
  signal?.throwIfAborted();
  const [address] = known.addresses;
  if (address && (proxy || (isIP(host) && isPrivateIpAddress(address)))) {
    return await hasNoRoute(address);
  }
  if (proxy) {
    return !known.answered;
  }
  if (address && isPrivateIpAddress(address)) {
    const others = await Promise.all(INDEPENDENT_HOSTS.map((name) => lookup(name, attempt)));
    signal?.throwIfAborted();
    const routerAnswersForAll = others.some(({ addresses: [other] }) =>
      Boolean(other && isPrivateIpAddress(other)),
    );
    if (!routerAnswersForAll) {
      return false;
    }
  }
  const tls = hop.protocol === "https:";
  const reachable = await isAnyReachable(
    [
      { host, port: Number(hop.port) || (tls ? 443 : 80), tls, known },
      ...INDEPENDENT_HOSTS.map((name) => ({ host: name, port: 443, tls: true })),
    ],
    signal
      ? AbortSignal.any([signal, AbortSignal.timeout(ANSWER_TIMEOUT_MS)])
      : AbortSignal.timeout(ANSWER_TIMEOUT_MS),
  );
  signal?.throwIfAborted();
  return !reachable;
}
