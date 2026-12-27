import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";

const execFileAsync = promisify(execFile);

export type NetworkCounters = { rxBytes: number; txBytes: number };

// Virtual, loopback and tunnel interfaces repeat traffic that a physical interface already counted.
const VIRTUAL_INTERFACE =
  /^(lo|docker|veth|br-|virbr|vnet|tailscale|wg|tun|tap|zt|cni|flannel|cali|kube|utun|awdl|llw|bridge|anpi|gif|stf|ap\d|vmenet|vboxnet)/;

function addCounters(totals: NetworkCounters, rx: string | undefined, tx: string | undefined) {
  const rxBytes = Number(rx);
  const txBytes = Number(tx);
  if (Number.isSafeInteger(rxBytes) && Number.isSafeInteger(txBytes)) {
    totals.rxBytes += rxBytes;
    totals.txBytes += txBytes;
  }
}

function parseProcNetDev(text: string): NetworkCounters | undefined {
  const totals = { rxBytes: 0, txBytes: 0 };
  let found = false;
  for (const line of text.split("\n").slice(2)) {
    const separator = line.indexOf(":");
    if (separator === -1) {
      continue;
    }
    const name = line.slice(0, separator).trim();
    if (!name || VIRTUAL_INTERFACE.test(name)) {
      continue;
    }
    const fields = line
      .slice(separator + 1)
      .trim()
      .split(/\s+/);
    addCounters(totals, fields[0], fields[8]);
    found = true;
  }
  return found ? totals : undefined;
}

// `netstat -ibn` prints one link-level row per interface; its Address column can be empty,
// so byte columns are read from the right: ... Ibytes Opkts Oerrs Obytes Coll.
function parseNetstatInterfaces(text: string): NetworkCounters | undefined {
  const totals = { rxBytes: 0, txBytes: 0 };
  const seen = new Set<string>();
  for (const line of text.split("\n").slice(1)) {
    const fields = line.trim().split(/\s+/);
    const name = fields[0]?.replace(/\*$/, "");
    if (!name || !fields[2]?.startsWith("<Link#") || seen.has(name)) {
      continue;
    }
    seen.add(name);
    if (VIRTUAL_INTERFACE.test(name)) {
      continue;
    }
    addCounters(totals, fields.at(-5), fields.at(-2));
  }
  return seen.size > 0 ? totals : undefined;
}

async function readNetstat(): Promise<string> {
  const { stdout } = await execFileAsync("/usr/sbin/netstat", ["-ibn"], {
    timeout: resolveTimeoutMs("infra.network-counters.netstat", 5_000),
    maxBuffer: 1024 * 1024,
  });
  return stdout;
}

type NetworkCounterSources = {
  platform?: NodeJS.Platform;
  readProcNetDev?: () => Promise<string>;
  readNetstat?: () => Promise<string>;
};

export async function readNetworkCounters({
  platform = process.platform,
  readProcNetDev = () => readFile("/proc/net/dev", "utf8"),
  readNetstat: readNetstatText = readNetstat,
}: NetworkCounterSources = {}): Promise<NetworkCounters | undefined> {
  try {
    if (platform === "linux") {
      return parseProcNetDev(await readProcNetDev());
    }
    if (platform === "darwin") {
      return parseNetstatInterfaces(await readNetstatText());
    }
  } catch {
    // Network throughput is optional telemetry; the other host statistics still publish.
  }
  return undefined;
}
