import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";

type NetworkModeBlockReason = "host" | "container_namespace_join" | "podman_host_loopback";

export function normalizeNetworkMode(network: string | undefined): string | undefined {
  const normalized = normalizeOptionalLowercaseString(network);
  return normalized || undefined;
}

const PASTA_ARGUMENT_OPTIONS = new Set(
  "log-file socket fd ns-ifname pcap pid mtu address netmask mac-addr gateway interface outbound dns search hostname tcp-ports udp-ports tcp-ns udp-ns userns netns ns-mac-addr dns-forward runas log-size outbound-if4 outbound-if6 map-host-loopback map-guest-addr dns-host socket-path fqdn repair-path stats conf-path".split(
    " ",
  ),
);
const PASTA_OPTIONS = [
  ...PASTA_ARGUMENT_OPTIONS,
  ..."debug quiet foreground stderr help no-tcp no-udp no-icmp no-dhcp no-dhcpv6 no-ndp no-ra no-splice splice-only freebind no-map-gw ipv4-only ipv6-only one-off dhcp-dns no-dhcp-dns dhcp-search no-dhcp-search no-netns-quit trace version config-net no-copy-routes no-copy-addrs netns-only host-lo-to-ns-lo vhost-user print-capabilities migrate-exit migrate-no-linger chroot-fallback".split(
    " ",
  ),
];

function hasPastaHostAccess(options: string[]): boolean {
  const mapGateway = options.includes("--map-gw");
  const args = options.filter((option) => option !== "--map-gw");
  let noMapGateway = false;
  let mapsLoopback = false;
  let forwardsTcp = false;
  let disablesTcp = false;
  let missingArgument = false;
  const automaticTcp = args.includes("-T") || args.includes("--tcp-ns");
  let unclassifiedOption = false;
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index] ?? "";
    if (option === "--" && !unclassifiedOption) {
      break;
    }
    let name: string | undefined;
    let value: string | undefined;
    if (option.startsWith("--") && option !== "--") {
      const equals = option.indexOf("=");
      const requested = option.slice(2, equals === -1 ? undefined : equals);
      const matches = PASTA_OPTIONS.includes(requested)
        ? [requested]
        : PASTA_OPTIONS.filter((candidate) => candidate.startsWith(requested));
      if (matches.length !== 1) {
        unclassifiedOption = true;
        continue;
      }
      name = matches[0];
      if (name && PASTA_ARGUMENT_OPTIONS.has(name)) {
        if (equals !== -1) {
          value = option.slice(equals + 1);
        } else if (!unclassifiedOption || name === "map-host-loopback" || name === "tcp-ns") {
          value = args[++index];
        }
        missingArgument ||= equals === -1 && value === undefined && index >= args.length - 1;
      }
    } else if (option.startsWith("-") && option !== "-") {
      for (let offset = 1; offset < option.length; offset += 1) {
        const flag = option.charAt(offset);
        if ("lscFIpPmanMgioDSHtuTU".includes(flag)) {
          name = flag === "T" ? "tcp-ns" : undefined;
          value =
            option.slice(offset + 1) ||
            (!unclassifiedOption || name === "tcp-ns" ? args[++index] : undefined);
          missingArgument ||= value === undefined && index >= args.length - 1;
          break;
        }
        if (!"dqfeh461".includes(flag)) {
          unclassifiedOption = true;
        }
      }
    } else if (!unclassifiedOption) {
      break;
    }
    if (name === "no-map-gw" && !unclassifiedOption) {
      noMapGateway = true;
    } else if (name === "map-host-loopback") {
      if (value !== "none") {
        mapsLoopback = true;
      } else if (!unclassifiedOption) {
        mapsLoopback = false;
        noMapGateway = true;
      }
    } else if (name === "tcp-ns") {
      forwardsTcp ||= value !== "none";
      disablesTcp ||= value === "none" && !unclassifiedOption;
    }
  }
  return (
    (mapGateway && !noMapGateway) ||
    mapsLoopback ||
    forwardsTcp ||
    (automaticTcp && !disablesTcp) ||
    (missingArgument && (!noMapGateway || !disablesTcp))
  );
}

export function getBlockedNetworkModeReason(params: {
  network: string | undefined;
  backend?: string;
  allowContainerNamespaceJoin?: boolean;
  allowDangerousNetworkMode?: boolean;
}): NetworkModeBlockReason | null {
  const network = params.network?.trim();
  const normalized = normalizeNetworkMode(network);
  if (!network || !normalized) {
    return null;
  }
  if (normalized === "host") {
    return "host";
  }
  if (normalized.startsWith("container:") && params.allowContainerNamespaceJoin !== true) {
    return "container_namespace_join";
  }
  if (params.backend?.trim() !== "podman" || params.allowDangerousNetworkMode === true) {
    return null;
  }
  const colon = network.indexOf(":");
  if (colon === -1) {
    return null;
  }
  const mode = network.slice(0, colon).toLowerCase();
  const options = network.slice(colon + 1).split(",");
  if (
    (mode === "slirp4netns" &&
      options.findLast((option) => option.startsWith("allow_host_loopback=")) ===
        "allow_host_loopback=true") ||
    (mode === "pasta" && hasPastaHostAccess(options))
  ) {
    return "podman_host_loopback";
  }
  return null;
}

export function isDangerousNetworkMode(network: string | undefined, backend?: string): boolean {
  return getBlockedNetworkModeReason({ network, backend }) !== null;
}

export function formatPodmanNetworkBlockedMessage(
  network: string | undefined,
  recreateHint = "openclaw sandbox recreate --session <scope-key>",
  configuredNetwork?: string,
): string {
  const restoreNetwork =
    configuredNetwork !== undefined && configuredNetwork !== network
      ? `restore sandbox.docker.network="${network}" and `
      : "";
  return (
    `Podman network mode "${network}" is blocked because it can reach services on the host. ` +
    `To allow it, ${restoreNetwork}set sandbox.dangerous_network_mode=true for this agent or in agents.defaults. ` +
    'Otherwise choose a safe sandbox.docker.network such as "none" or "bridge", preserve any needed container data, ' +
    `stop the Gateway through its service owner, then run ${recreateHint}.`
  );
}
