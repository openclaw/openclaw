import { expectDefined } from "@openclaw/normalization-core";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import {
  normalizeStringEntries,
  uniqueStrings,
} from "@openclaw/normalization-core/string-normalization";
import pLimit from "p-limit";
import { runCommandWithTimeout } from "../process/exec.js";
import { formatHostForUrl } from "./net/hostname.js";
import { isTailnetIPv4 } from "./tailnet.js";
import { MAX_TCP_PORT, parseTcpPort } from "./tcp-port.js";
import { resolveWideAreaDiscoveryDomain } from "./widearea-dns.js";

export type GatewayBonjourBeacon = {
  instanceName: string;
  domain?: string;
  displayName?: string;
  host?: string;
  port?: number;
  lanHost?: string;
  tailnetDns?: string;
  gatewayPort?: number;
  sshPort?: number;
  gatewayTls?: boolean;
  gatewayTlsFingerprintSha256?: string;
  cliPath?: string;
  role?: string;
  transport?: string;
  txt?: Record<string, string>;
};

export type GatewayDiscoveryResolvedEndpoint = {
  host: string;
  port: number;
  gatewayTlsFingerprintSha256?: string;
  wsUrl: string;
};

export function resolveGatewayDiscoveryEndpoint(
  beacon: GatewayBonjourBeacon,
): GatewayDiscoveryResolvedEndpoint | null {
  const host = beacon.host?.trim().replace(/^\[([^\]]+)\]$/, "$1");
  const port = beacon.port;
  if (
    !host ||
    typeof port !== "number" ||
    !Number.isSafeInteger(port) ||
    port <= 0 ||
    port > MAX_TCP_PORT
  ) {
    return null;
  }
  const scheme = beacon.gatewayTls === true ? "wss" : "ws";
  return {
    host,
    port,
    gatewayTlsFingerprintSha256: beacon.gatewayTlsFingerprintSha256,
    wsUrl: `${scheme}://${formatHostForUrl(host)}:${port}`,
  };
}

type GatewayBonjourDiscoverOpts = {
  timeoutMs?: number;
  wideAreaDomain?: string | null;
  deadlineMs?: number;
  signal?: AbortSignal;
};

function remainingDiscoveryMs(timeoutMs: number, opts: GatewayBonjourDiscoverOpts): number {
  return opts.signal?.aborted
    ? 0
    : Math.max(
        0,
        Math.min(timeoutMs, Math.ceil((opts.deadlineMs ?? Infinity) - performance.now())),
      );
}

const DEFAULT_TIMEOUT_MS = 2000;
const GATEWAY_SERVICE_TYPE = "_openclaw-gw._tcp";

function decodeDnsSdEscapes(value: string): string {
  const parts: Buffer[] = [];
  let offset = 0;
  for (const match of value.matchAll(/\\[0-9]{3}/g)) {
    const byte = Number.parseInt(match[0].slice(1), 10);
    if (byte > 255) {
      continue;
    }
    parts.push(Buffer.from(value.slice(offset, match.index), "utf8"), Buffer.from([byte]));
    offset = match.index + match[0].length;
  }
  if (offset === 0) {
    return value;
  }
  parts.push(Buffer.from(value.slice(offset), "utf8"));
  return Buffer.concat(parts).toString("utf8");
}

function decodeDnsSdTxtEscapes(value: string): string {
  return value.replace(
    /\\\\\\\\|\\\\x([0-9a-f]{2})|\\(.)/gi,
    (_match, hex: string | undefined, escaped: string | undefined) =>
      hex !== undefined ? String.fromCharCode(Number.parseInt(hex, 16)) : (escaped ?? "\\"),
  );
}

function parseDigSrv(stdout: string): { host: string; port: number } | null {
  const line = stdout
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);
  if (!line) {
    return null;
  }
  const parts = line.split(/\s+/).filter(Boolean);
  if (parts.length < 4) {
    return null;
  }
  const port = parseTcpPort(parts[2]);
  const hostRaw = parts[3] ?? "";
  if (port === null) {
    return null;
  }
  const host = hostRaw.replace(/\.$/, "");
  if (!host) {
    return null;
  }
  return { host, port };
}

function parseTailscaleStatusIPv4s(stdout: string): string[] {
  const parsed = stdout ? (JSON.parse(stdout) as Record<string, unknown>) : {};
  const out: string[] = [];

  const addIps = (value: unknown) => {
    if (!value || typeof value !== "object") {
      return;
    }
    const ips = (value as { TailscaleIPs?: unknown }).TailscaleIPs;
    if (!Array.isArray(ips)) {
      return;
    }
    for (const ip of ips) {
      if (typeof ip !== "string") {
        continue;
      }
      const trimmed = ip.trim();
      if (trimmed && isTailnetIPv4(trimmed)) {
        out.push(trimmed);
      }
    }
  };

  addIps((parsed as { Self?: unknown }).Self);

  const peerObj = (parsed as { Peer?: unknown }).Peer;
  if (peerObj && typeof peerObj === "object") {
    for (const peer of Object.values(peerObj as Record<string, unknown>)) {
      addIps(peer);
    }
  }

  return uniqueStrings(out);
}

function parseTxtTokens(
  tokens: string[],
  decodeValue?: (value: string) => string,
): Record<string, string> {
  const txt: Record<string, string> = {};
  for (const token of tokens) {
    const idx = token.indexOf("=");
    if (idx <= 0) {
      continue;
    }
    const key = token.slice(0, idx).trim();
    const rawValue = token.slice(idx + 1);
    const value = decodeValue ? decodeValue(rawValue) : decodeDnsSdEscapes(rawValue.trim());
    if (!key) {
      continue;
    }
    txt[key] = value;
  }
  return txt;
}

function applyBeaconTxt(beacon: GatewayBonjourBeacon, txt: Record<string, string>): void {
  for (const field of ["tailnetDns", "cliPath", "role", "transport"] as const) {
    if (txt[field]) {
      beacon[field] = txt[field];
    }
  }
  beacon.gatewayPort = parseTcpPort(txt.gatewayPort) ?? undefined;
  beacon.sshPort = parseTcpPort(txt.sshPort) ?? undefined;
  if (txt.gatewayTls) {
    const raw = normalizeOptionalLowercaseString(txt.gatewayTls);
    beacon.gatewayTls = raw === "1" || raw === "true" || raw === "yes";
  }
  if (txt.gatewayTlsSha256) {
    beacon.gatewayTlsFingerprintSha256 = txt.gatewayTlsSha256;
  }
}

function parseDnsSdBrowse(stdout: string): string[] {
  const instances = new Map<string, Set<string>>();
  for (const raw of stdout.split("\n")) {
    const match = raw
      .trim()
      .match(/(?:^|\s)(Add|Rmv)\s+\S+\s+(\S+)\s+(\S+)\s+_openclaw-gw\._tcp\.?\s+(.+)$/);
    if (!match?.[4]) {
      continue;
    }
    const instance = decodeDnsSdEscapes(match[4].trim());
    const key = JSON.stringify([match[2], match[3]]);
    const active = instances.get(instance);
    if (match[1] === "Add") {
      if (active) {
        active.add(key);
      } else {
        instances.set(instance, new Set([key]));
      }
    } else if (active) {
      active.delete(key);
      if (active.size === 0) {
        instances.delete(instance);
      }
    }
  }
  return Array.from(instances.keys());
}

function parseDnsSdResolve(stdout: string, instanceName: string): GatewayBonjourBeacon {
  const decodedInstanceName = decodeDnsSdEscapes(instanceName);
  const beacon: GatewayBonjourBeacon = { instanceName: decodedInstanceName };
  let txt: Record<string, string> = {};
  const lines = stdout.split("\n");
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (!line) {
      continue;
    }

    if (line.includes("can be reached at")) {
      const match = line.match(/can be reached at\s+([^\s:]+):([^\s]+)/i);
      if (match?.[1]) {
        beacon.host = match[1].replace(/\.$/, "");
      }
      if (match?.[2]) {
        beacon.port = parseTcpPort(match[2]) ?? undefined;
      }
      if (match) {
        const record = lines[index + 1];
        const tokens =
          record?.startsWith(" ") && !/^ [0-9]:[0-9]{2}:[0-9]{2}[.][0-9]{3} {2}/.test(record)
            ? (record.match(/(?:\\.|[^ \r\n\\])+/g) ?? [])
            : [];
        txt = parseTxtTokens(tokens, decodeDnsSdTxtEscapes);
      }
    }
  }

  beacon.txt = Object.keys(txt).length ? txt : undefined;
  if (txt.displayName) {
    beacon.displayName = txt.displayName;
  }
  if (txt.lanHost) {
    beacon.lanHost = txt.lanHost;
  }
  applyBeaconTxt(beacon, txt);

  if (!beacon.displayName) {
    beacon.displayName = decodedInstanceName;
  }
  return beacon;
}

async function discoverViaDnsSd(
  domain: string,
  timeoutMs: number,
  opts: GatewayBonjourDiscoverOpts,
): Promise<GatewayBonjourBeacon[]> {
  const browseBudget = remainingDiscoveryMs(timeoutMs, opts);
  if (browseBudget <= 0) {
    return [];
  }
  const browse = await runCommandWithTimeout(["dns-sd", "-B", GATEWAY_SERVICE_TYPE, domain], {
    timeoutMs: browseBudget,
    signal: opts.signal,
  });
  const instances = parseDnsSdBrowse(browse.stdout);
  const results: GatewayBonjourBeacon[] = [];
  for (const instance of instances) {
    const budget = remainingDiscoveryMs(timeoutMs, opts);
    if (budget <= 0) {
      break;
    }
    const resolved = await runCommandWithTimeout(
      ["dns-sd", "-L", instance, GATEWAY_SERVICE_TYPE, domain],
      { timeoutMs: budget, signal: opts.signal },
    );
    results.push({ ...parseDnsSdResolve(resolved.stdout, instance), domain });
  }
  return results;
}

async function discoverWideAreaViaTailnetDns(
  domain: string,
  timeoutMs: number,
  opts: GatewayBonjourDiscoverOpts,
): Promise<GatewayBonjourBeacon[]> {
  if (!domain || domain === "local.") {
    return [];
  }
  const startedAt = Date.now();
  const remainingMs = () => remainingDiscoveryMs(timeoutMs - (Date.now() - startedAt), opts);

  const tailscaleCandidates = ["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"];
  let ips: string[] = [];
  for (const candidate of tailscaleCandidates) {
    if (remainingMs() <= 0) {
      break;
    }
    try {
      const res = await runCommandWithTimeout([candidate, "status", "--json"], {
        timeoutMs: Math.max(1, Math.min(700, remainingMs())),
        signal: opts.signal,
      });
      ips = parseTailscaleStatusIPv4s(res.stdout);
      if (ips.length > 0) {
        break;
      }
    } catch {}
  }
  if (ips.length === 0) {
    return [];
  }
  if (remainingMs() <= 0) {
    return [];
  }

  ips = ips.slice(0, 40);

  const probeName = `${GATEWAY_SERVICE_TYPE}.${domain.replace(/\.$/, "")}`;

  let nameserver: string | null = null;
  let ptrs: string[] = [];

  await pLimit(6).map(ips, async (ip) => {
    if (nameserver !== null) {
      return;
    }
    const budget = remainingMs();
    if (budget <= 0) {
      return;
    }
    try {
      const probe = await runCommandWithTimeout(
        ["dig", "+short", "+time=1", "+tries=1", `@${ip}`, probeName, "PTR"],
        { timeoutMs: Math.max(1, Math.min(250, budget)), signal: opts.signal },
      );
      const lines = normalizeStringEntries(probe.stdout.split("\n"));
      if (lines.length > 0) {
        nameserver = ip;
        ptrs = lines;
      }
    } catch {}
  });

  if (!nameserver || ptrs.length === 0) {
    return [];
  }
  if (remainingMs() <= 0) {
    return [];
  }
  const nameserverArg = `@${String(nameserver)}`;

  const results: GatewayBonjourBeacon[] = [];
  for (const ptr of ptrs) {
    const budget = remainingMs();
    if (budget <= 0) {
      break;
    }
    const ptrName = ptr.trim().replace(/\.$/, "");
    if (!ptrName) {
      continue;
    }
    const instanceName = ptrName.replace(/\.?_openclaw-gw\._tcp\..*$/, "");

    const srv = await runCommandWithTimeout(
      ["dig", "+short", "+time=1", "+tries=1", nameserverArg, ptrName, "SRV"],
      { timeoutMs: Math.max(1, Math.min(350, budget)), signal: opts.signal },
    ).catch(() => null);
    const srvParsed = srv ? parseDigSrv(srv.stdout) : null;
    if (!srvParsed) {
      continue;
    }

    const beacon: GatewayBonjourBeacon = {
      instanceName: instanceName || ptrName,
      displayName: instanceName || ptrName,
      domain,
      host: srvParsed.host,
      port: srvParsed.port,
    };
    results.push(beacon);
    const txtBudget = remainingMs();
    if (txtBudget <= 0) {
      continue;
    }

    const txt = await runCommandWithTimeout(
      ["dig", "+short", "+time=1", "+tries=1", nameserverArg, ptrName, "TXT"],
      { timeoutMs: Math.max(1, Math.min(350, txtBudget)), signal: opts.signal },
    ).catch(() => null);
    const txtTokens = (txt?.stdout ?? "")
      .split("\n")
      .flatMap((line) =>
        Array.from(line.matchAll(/"([^"]*)"/g), (match) =>
          (match[1] ?? "").replaceAll("\\\\", "\\").replaceAll('\\"', '"').replaceAll("\\n", "\n"),
        ),
      );
    const txtMap = txtTokens.length > 0 ? parseTxtTokens(txtTokens) : {};

    beacon.displayName = txtMap.displayName || beacon.displayName;
    beacon.txt = Object.keys(txtMap).length ? txtMap : undefined;
    beacon.tailnetDns = txtMap.tailnetDns || undefined;
    beacon.cliPath = txtMap.cliPath || undefined;
    applyBeaconTxt(beacon, txtMap);
  }

  return results;
}

function parseAvahiBrowse(stdout: string): GatewayBonjourBeacon[] {
  const results: GatewayBonjourBeacon[] = [];
  let current: GatewayBonjourBeacon | null = null;

  for (const raw of stdout.split("\n")) {
    const line = raw.trimEnd();
    if (!line) {
      continue;
    }
    if (line.startsWith("=") && line.includes(GATEWAY_SERVICE_TYPE)) {
      if (current) {
        results.push(current);
      }
      const marker = ` ${GATEWAY_SERVICE_TYPE}`;
      const idx = line.indexOf(marker);
      const left = idx >= 0 ? line.slice(0, idx).trim() : line;
      const parts = left.split(/\s+/);
      const instanceName = parts.length > 3 ? parts.slice(3).join(" ") : left;
      current = {
        instanceName,
        displayName: instanceName,
      };
      continue;
    }

    if (!current) {
      continue;
    }

    const trimmed = line.trim();
    if (trimmed.startsWith("hostname =")) {
      const match = trimmed.match(/hostname\s*=\s*\[([^\]]+)\]/);
      if (match?.[1]) {
        current.host = match[1];
      }
      continue;
    }

    if (trimmed.startsWith("port =")) {
      const match = trimmed.match(/port\s*=\s*\[(\d+)\]/);
      if (match?.[1]) {
        current.port = parseTcpPort(match[1]) ?? undefined;
      }
      continue;
    }

    if (trimmed.startsWith("txt =")) {
      const tokens = Array.from(trimmed.matchAll(/"([^"]*)"/g), (match) =>
        expectDefined(match.at(1), "Bonjour TXT token"),
      );
      const txt = parseTxtTokens(tokens);
      current.txt = Object.keys(txt).length ? txt : undefined;
      if (txt.displayName) {
        current.displayName = txt.displayName;
      }
      if (txt.lanHost) {
        current.lanHost = txt.lanHost;
      }
      applyBeaconTxt(current, txt);
    }
  }

  if (current) {
    results.push(current);
  }
  return results;
}

async function discoverViaAvahi(
  domain: string,
  timeoutMs: number,
  opts: GatewayBonjourDiscoverOpts,
): Promise<GatewayBonjourBeacon[]> {
  const args = ["avahi-browse", "-rt", GATEWAY_SERVICE_TYPE];
  if (domain && domain !== "local.") {
    args.push("-d", domain.replace(/\.$/, ""));
  }
  const budget = remainingDiscoveryMs(timeoutMs, opts);
  if (budget <= 0) {
    return [];
  }
  const browse = await runCommandWithTimeout(args, { timeoutMs: budget, signal: opts.signal });
  return parseAvahiBrowse(browse.stdout).map((beacon) => Object.assign({}, beacon, { domain }));
}

export async function discoverGatewayBeacons(
  opts: GatewayBonjourDiscoverOpts = {},
): Promise<GatewayBonjourBeacon[]> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const platform = process.platform;
  const wideAreaDomain = resolveWideAreaDiscoveryDomain({ configDomain: opts.wideAreaDomain });
  const domains = ["local.", ...(wideAreaDomain ? [wideAreaDomain] : [])];

  const discover =
    platform === "darwin" ? discoverViaDnsSd : platform === "linux" ? discoverViaAvahi : undefined;
  if (!discover) {
    return [];
  }
  const perDomain = await Promise.allSettled(
    domains.map((domain) => discover(domain, timeoutMs, opts)),
  );
  const discovered = perDomain.flatMap((result) =>
    result.status === "fulfilled" ? result.value : [],
  );
  if (
    platform === "darwin" &&
    wideAreaDomain &&
    !discovered.some((beacon) => beacon.domain === wideAreaDomain)
  ) {
    const fallback = await discoverWideAreaViaTailnetDns(wideAreaDomain, timeoutMs, opts).catch(
      () => [],
    );
    return [...discovered, ...fallback];
  }
  return discovered;
}
