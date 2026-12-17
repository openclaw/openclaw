import { expectDefined } from "@openclaw/normalization-core";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { readTrimmedStringAlias } from "../../utils/string-readers.js";

export const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
] as const;

export function hasProxyEnvConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return readTrimmedStringAlias(env, PROXY_ENV_KEYS) !== undefined;
}

function readProxyEnvValue(
  key: "http_proxy" | "https_proxy" | "all_proxy",
  env: NodeJS.ProcessEnv,
): string | undefined {
  const lower = env[key];
  return normalizeOptionalString(typeof lower === "string" ? lower : env[key.toUpperCase()]);
}

export type EnvHttpProxyAgentProxyOptions = {
  httpProxy?: string;
  httpsProxy?: string;
  noProxy?: string;
};

export function resolveEnvHttpProxyUrl(
  protocol: "http" | "https",
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const httpProxy = readProxyEnvValue("http_proxy", env);
  const httpsProxy = readProxyEnvValue("https_proxy", env);
  return protocol === "https" ? (httpsProxy ?? httpProxy) : httpProxy;
}

export function hasEnvHttpProxyConfigured(
  protocol: "http" | "https" = "https",
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return resolveEnvHttpProxyUrl(protocol, env) !== undefined;
}

export function resolveEnvHttpProxyAgentOptions(
  env: NodeJS.ProcessEnv = process.env,
): EnvHttpProxyAgentProxyOptions | undefined {
  const allProxy = readProxyEnvValue("all_proxy", env);
  const httpProxy = resolveEnvHttpProxyUrl("http", env) ?? allProxy;
  const httpsProxy = resolveEnvHttpProxyUrl("https", env) ?? httpProxy;
  const options: EnvHttpProxyAgentProxyOptions = {
    ...(httpProxy ? { httpProxy } : {}),
    ...(httpsProxy ? { httpsProxy } : {}),
  };
  return options.httpProxy || options.httpsProxy ? options : undefined;
}

export function hasEnvHttpProxyAgentConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveEnvHttpProxyAgentOptions(env) !== undefined;
}

export function shouldUseEnvHttpProxyForUrl(
  targetUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const parsed = URL.parse(targetUrl);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    return false;
  }
  const protocol = parsed.protocol === "https:" ? "https" : "http";
  return hasEnvHttpProxyConfigured(protocol, env) && !matchesNoProxy(parsed, env);
}

export function matchesNoProxy(
  targetUrl: string | URL,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.no_proxy ?? env.NO_PROXY ?? "";
  if (!raw) {
    return false;
  }

  const parsed = targetUrl instanceof URL ? targetUrl : URL.parse(targetUrl);
  if (!parsed) {
    return false;
  }

  const targetHost = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/^(.+)\.$/, "$1");
  if (!targetHost) {
    return false;
  }

  if (raw === "*") {
    return true;
  }

  const targetIpv4 = parseIpv4Address(targetHost);
  const targetPort =
    parsed.port !== ""
      ? parsed.port
      : parsed.protocol === "https:"
        ? "443"
        : parsed.protocol === "http:"
          ? "80"
          : "";

  for (const rawEntry of raw.split(/[,\s]/)) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) {
      continue;
    }
    let entryHost: string;
    let entryPort: string | undefined;
    if (entry.startsWith("[")) {
      const m = entry.match(/^\[([^\]]+)\](?::(\d+))?$/);
      if (!m) {
        continue;
      }
      entryHost = expectDefined(m[1], "m capture group 1");
      entryPort = m[2];
    } else {
      const firstColonIdx = entry.indexOf(":");
      const lastColonIdx = entry.lastIndexOf(":");
      if (
        firstColonIdx > -1 &&
        firstColonIdx === lastColonIdx &&
        /^\d+$/.test(entry.slice(lastColonIdx + 1))
      ) {
        entryHost = entry.slice(0, lastColonIdx);
        entryPort = entry.slice(lastColonIdx + 1);
      } else {
        entryHost = entry;
      }
    }

    if (entryPort && entryPort !== targetPort) {
      continue;
    }

    const normalizedEntry = entryHost.replace(/^\*?\./, "").replace(/^(.+)\.$/, "$1");
    if (!normalizedEntry || normalizedEntry === "*") {
      continue;
    }

    if (matchesIpv4NoProxyPattern(targetIpv4, normalizedEntry)) {
      return true;
    }

    if (targetHost === normalizedEntry) {
      return true;
    }
    if (targetHost.endsWith("." + normalizedEntry)) {
      return true;
    }
  }
  return false;
}

function parseIpv4Address(host: string): number | undefined {
  const parts = host.split(".");
  if (parts.length !== 4) {
    return undefined;
  }
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return undefined;
    }
    const octet = Number(part);
    if (octet > 255) {
      return undefined;
    }
    value = (value << 8) | octet;
  }
  return value >>> 0;
}

function matchesIpv4NoProxyPattern(target: number | undefined, entryHost: string): boolean {
  if (target === undefined) {
    return false;
  }

  const cidrMatch = entryHost.match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/);
  if (cidrMatch) {
    const network = parseIpv4Address(expectDefined(cidrMatch[1], "cidr match capture group 1"));
    const prefixLength = Number(cidrMatch[2]);
    if (network === undefined || prefixLength > 32) {
      return false;
    }
    const mask = prefixLength === 0 ? 0 : (0xffffffff << (32 - prefixLength)) >>> 0;
    return (target & mask) === (network & mask);
  }

  if (!entryHost.includes("*")) {
    return false;
  }
  const patternParts = entryHost.split(".");
  if (patternParts.length > 4) {
    return false;
  }
  for (const [index, part] of patternParts.entries()) {
    if (part === "*") {
      if (index === patternParts.length - 1) {
        return true;
      }
      continue;
    }
    if (!/^\d{1,3}$/.test(part) || Number(part) !== ((target >>> ((3 - index) * 8)) & 255)) {
      return false;
    }
  }
  return patternParts.length === 4;
}
