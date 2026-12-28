import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import { format } from "node:util";
import type { CiaoLogger, CiaoService, Responder } from "@homebridge/ciao/native.js";
import { collectErrorGraphCandidates } from "openclaw/plugin-sdk/error-runtime";
import type { PluginLogger } from "openclaw/plugin-sdk/plugin-entry";
import {
  registerUncaughtExceptionHandler,
  registerUnhandledRejectionHandler,
} from "openclaw/plugin-sdk/runtime";
import { parseBooleanValue } from "openclaw/plugin-sdk/string-coerce-runtime";
import { truncateUtf8Prefix } from "openclaw/plugin-sdk/text-utility-runtime";

function formatBonjourError(err: unknown): string {
  if (err instanceof Error) {
    const trimmedMessage = err.message.trim();
    const msg = trimmedMessage || err.name || String(err).trim();
    if (err.name && err.name !== "Error") {
      return msg === err.name ? err.name : `${err.name}: ${msg}`;
    }
    return msg;
  }
  return String(err);
}

const CIAO_NETMASK_ASSERTION_MESSAGE_RE =
  /IP ADDRESS VERSION MUST MATCH\.\s+NETMASK CANNOT HAVE A VERSION DIFFERENT FROM THE ADDRESS!?/u;
const CIAO_INTERFACE_ENUMERATION_FAILURE_RE = /\bUV_INTERFACE_ADDRESSES\b/u;

type CiaoProcessErrorClassification =
  | { kind: "netmask-assertion"; formatted: string }
  | { kind: "interface-enumeration-failure"; formatted: string };

function classifyCiaoProcessError(reason: unknown): CiaoProcessErrorClassification | null {
  for (const candidate of collectErrorGraphCandidates(reason, (current) => [
    current.cause,
    current.reason,
    current.original,
    current.error,
    current.data,
    ...(Array.isArray(current.errors) ? current.errors : []),
  ])) {
    const formatted = formatBonjourError(candidate);
    const message = formatted.toUpperCase();
    if (CIAO_NETMASK_ASSERTION_MESSAGE_RE.test(message)) {
      return { kind: "netmask-assertion", formatted };
    }
    if (CIAO_INTERFACE_ENUMERATION_FAILURE_RE.test(message)) {
      return { kind: "interface-enumeration-failure", formatted };
    }
  }
  return null;
}

type GatewayBonjourAdvertiser = {
  stop: () => Promise<void>;
};

type GatewayBonjourAdvertiseOpts = {
  instanceName?: string;
  gatewayPort: number;
  sshPort?: number;
  gatewayTlsEnabled?: boolean;
  gatewayTlsFingerprintSha256?: string;
  gatewayDirectReachable?: boolean;
  tailnetDns?: string;
  cliPath?: string;
  minimal?: boolean;
};

const CIAO_SELF_PROBE_RETRY_FRAGMENT =
  "failed probing with reason: Error: Can't probe for a service which is announced already.";

const CIAO_MDNS_SOCKET_ERROR_FRAGMENT = "Encountered MDNS socket error on socket";
const CIAO_ENODEV_SOCKET_ERROR_FRAGMENT = "send ENODEV";

function isContainerEnvironment() {
  if (process.env.FLY_MACHINE_ID?.trim() && process.env.FLY_APP_NAME?.trim()) {
    return true;
  }

  for (const sentinelPath of ["/.dockerenv", "/run/.containerenv", "/var/run/.containerenv"]) {
    if (fs.existsSync(sentinelPath)) {
      return true;
    }
  }

  try {
    const cgroup = fs.readFileSync("/proc/1/cgroup", "utf8");
    return /\/docker\/|cri-containerd-[0-9a-f]|containerd\/[0-9a-f]{64}|\/kubepods[/.]|\blxc\b/u.test(
      cgroup,
    );
  } catch {
    return false;
  }
}

function resolveSystemMdnsHostname(): string | null {
  let raw: string;
  try {
    raw = os.hostname();
  } catch {
    return null;
  }
  const firstLabel =
    raw
      .trim()
      .replace(/\.local$/i, "")
      .split(".")[0]
      ?.trim() ?? "";
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(firstLabel)) {
    return null;
  }
  return firstLabel;
}

const MAX_DNS_LABEL_BYTES = 63;
const MAX_TXT_ENTRY_BYTES = 255;

function truncateToDnsLabel(name: string, fallback = "OpenClaw"): string {
  if (Buffer.byteLength(name) <= MAX_DNS_LABEL_BYTES) {
    return name;
  }
  return truncateUtf8Prefix(name, MAX_DNS_LABEL_BYTES).replace(/-+$/, "").trim() || fallback;
}

function fitCiaoLabels(name: string, hostname: string) {
  // Ciao rejects zero and appends the larger conflict counter to both labels.
  // Keep the digits literal if aligning them would exceed either DNS label.
  const [, nameBase = name, nameDigits] = /^(.*) \((\d+)\)$/.exec(name) ?? [];
  const [, hostBase = hostname, hostDigits] = /^(.*)[- ]\((\d+)\)$/.exec(hostname) ?? [];
  const nameNumber = Number(nameDigits ?? 1);
  const hostNumber = Number(hostDigits ?? 1);
  const counter = Math.max(nameNumber, hostNumber);
  const budget = MAX_DNS_LABEL_BYTES - (counter > 1 ? ` (${counter})`.length : 0);
  if (
    nameNumber === 0 ||
    hostNumber === 0 ||
    Buffer.byteLength(nameBase) > budget ||
    Buffer.byteLength(hostBase) > budget
  ) {
    return {
      name: nameDigits ? `${nameBase} [${nameDigits}]` : name,
      hostname: hostDigits ? `${hostBase}-${hostDigits}` : hostname,
    };
  }
  return { name, hostname };
}

function serviceSummary(label: string, svc: CiaoService): string {
  return `${label} fqdn=${svc.getFQDN()} host=${svc.getHostname()} port=${svc.getPort()} state=${svc.serviceState}`;
}

function createCiaoLogger(logger: Pick<PluginLogger, "info" | "warn" | "error">): CiaoLogger {
  return {
    log(...args) {
      if (
        args.some((arg) => typeof arg === "string" && arg.includes(CIAO_SELF_PROBE_RETRY_FRAGMENT))
      ) {
        return;
      }
      logger.info(`bonjour: ${format(...args)}`);
    },
    warn(...args) {
      if (
        args.some(
          (arg) =>
            typeof arg === "string" &&
            arg.includes(CIAO_MDNS_SOCKET_ERROR_FRAGMENT) &&
            arg.includes(CIAO_ENODEV_SOCKET_ERROR_FRAGMENT),
        )
      ) {
        return;
      }
      logger.warn(`bonjour: ${format(...args)}`);
    },
    error(...args) {
      logger.error(`bonjour: ${format(...args)}`);
    },
  };
}

function acceptsLoopbackConnections(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const settle = (accepted: boolean) => {
      socket.destroy();
      resolve(accepted);
    };
    socket.setTimeout(1_000, () => settle(false));
    socket.once("connect", () => settle(true));
    socket.once("error", () => settle(false));
  });
}

export async function startGatewayBonjourAdvertiser(
  opts: GatewayBonjourAdvertiseOpts,
  logger: Pick<PluginLogger, "info" | "warn" | "error">,
): Promise<GatewayBonjourAdvertiser> {
  if (
    process.env.NODE_ENV === "test" ||
    process.env.VITEST ||
    (parseBooleanValue(process.env.OPENCLAW_DISABLE_BONJOUR) ?? isContainerEnvironment())
  ) {
    return { stop: async () => {} };
  }
  if (
    opts.minimal &&
    !opts.gatewayDirectReachable &&
    !(await acceptsLoopbackConnections(opts.sshPort ?? 22))
  ) {
    logger.info(
      "bonjour: not advertising on the local network because the Gateway only accepts local connections and SSH is off",
    );
    return { stop: async () => {} };
  }

  let cleanupUnhandledRejection: (() => void) | undefined;
  let cleanupUncaughtException: (() => void) | undefined;
  let responder: Responder | undefined;

  async function shutdown() {
    try {
      await responder?.shutdown();
    } catch {}
    cleanupUncaughtException?.();
    cleanupUnhandledRejection?.();
  }

  try {
    const { getResponder } = await import("@homebridge/ciao/native.js");
    const handleCiaoProcessError = (reason: unknown): boolean => {
      const classification = classifyCiaoProcessError(reason);
      if (!classification) {
        return false;
      }

      if (classification.kind === "interface-enumeration-failure") {
        logger.warn(
          `bonjour: disabling mDNS — networkInterfaces() unavailable in this environment: ${classification.formatted}`,
        );
      } else {
        logger.warn(`bonjour: suppressing ciao netmask assertion: ${classification.formatted}`);
      }
      return true;
    };
    cleanupUnhandledRejection = registerUnhandledRejectionHandler(handleCiaoProcessError);
    cleanupUncaughtException = registerUncaughtExceptionHandler(handleCiaoProcessError);

    const hostnameRaw =
      process.env.OPENCLAW_MDNS_HOSTNAME?.trim() || resolveSystemMdnsHostname() || "openclaw";
    const hostnameWithoutLocal = hostnameRaw.replace(/\.local$/i, "");
    const dotIndex = hostnameWithoutLocal.indexOf(".");
    const labelEnd = dotIndex === -1 ? hostnameWithoutLocal.length : dotIndex;
    const hostnameLabel = truncateToDnsLabel(
      hostnameWithoutLocal.slice(0, labelEnd).trim() || "openclaw",
      "openclaw",
    );
    const instanceName = opts.instanceName?.trim() || `${hostnameLabel} (OpenClaw)`;
    const { name, hostname } = fitCiaoLabels(truncateToDnsLabel(instanceName), hostnameLabel);
    const normalizedInstanceName = instanceName.trim().replace(/\s+/g, " ");
    const displayName =
      normalizedInstanceName.replace(/\s+\(OpenClaw\)\s*$/i, "").trim() || normalizedInstanceName;

    const gatewayTxt: Record<string, string> = {
      role: "gateway",
      gatewayPort: String(opts.gatewayPort),
      displayName: truncateUtf8Prefix(displayName, MAX_TXT_ENTRY_BYTES - "displayName=".length),
    };
    if (opts.gatewayTlsEnabled) {
      gatewayTxt.gatewayTls = "1";
      if (opts.gatewayTlsFingerprintSha256) {
        gatewayTxt.gatewayTlsSha256 = opts.gatewayTlsFingerprintSha256;
      }
    }
    if (opts.gatewayDirectReachable) {
      gatewayTxt.gatewayDirectReachable = "1";
    }
    if (!opts.minimal) {
      // RFC 6763 §6.1 caps key=value at 255 bytes. Partial hints can point elsewhere.
      for (const key of ["tailnetDns", "cliPath"] as const) {
        const value = opts[key]?.trim();
        if (!value) {
          continue;
        }
        if (Buffer.byteLength(`${key}=${value}`) > MAX_TXT_ENTRY_BYTES) {
          logger.warn(`bonjour: omitting ${key}, TXT entry exceeds ${MAX_TXT_ENTRY_BYTES} bytes`);
          continue;
        }
        gatewayTxt[key] = value;
      }
    }
    gatewayTxt.transport = "gateway";
    if (!opts.minimal) {
      gatewayTxt.sshPort = String(opts.sshPort ?? 22);
    }

    responder = getResponder({ logger: createCiaoLogger(logger) });

    function handleAdvertiseFailure(
      label: string,
      svc: CiaoService,
      err: unknown,
      action: "failed" | "threw",
    ) {
      const classification = classifyCiaoProcessError(err);
      if (classification) {
        logger.warn(
          `bonjour: advertise ${action} with ciao ${classification.kind} (${serviceSummary(
            label,
            svc,
          )}): ${classification.formatted}`,
        );
        return;
      }
      logger.warn(
        `bonjour: advertise ${action} (${serviceSummary(label, svc)}): ${formatBonjourError(err)}`,
      );
    }

    const gateway = responder.createService({
      name,
      type: "openclaw-gw",
      port: opts.gatewayPort,
      domain: "local",
      hostname,
    });

    // Ciao normalizes spaces and aligns conflict counters before probing.
    // Its hostname includes the DNS root dot, which the lanHost hint omits.
    function updateGatewayTxt() {
      gateway.updateTxt({ ...gatewayTxt, lanHost: gateway.getHostname().replace(/\.$/, "") }, true);
    }
    updateGatewayTxt();
    gateway.on("name-change", (nextName) => {
      logger.warn(`bonjour: gateway name conflict resolved; newName=${JSON.stringify(nextName)}`);
    });
    gateway.on("hostname-change", (nextHostname) => {
      updateGatewayTxt();
      logger.warn(
        `bonjour: gateway hostname conflict resolved; newHostname=${JSON.stringify(nextHostname)}`,
      );
    });
    try {
      void gateway
        .advertise()
        .then(() => {
          logger.info(`bonjour: advertised ${serviceSummary("gateway", gateway)}`);
        })
        .catch((err: unknown) => {
          handleAdvertiseFailure("gateway", gateway, err, "failed");
        });
    } catch (err) {
      handleAdvertiseFailure("gateway", gateway, err, "threw");
    }
    let stopPromise: Promise<void> | null = null;

    return {
      stop: () => {
        stopPromise ??= (async () => {
          try {
            await gateway.destroy();
          } catch {}
          await shutdown();
        })();
        return stopPromise;
      },
    };
  } catch (err) {
    await shutdown();
    throw err;
  }
}
