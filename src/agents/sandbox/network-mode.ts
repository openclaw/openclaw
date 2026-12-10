import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";

type NetworkModeBlockReason =
  | "host"
  | "container_namespace_join"
  | "podman_namespace_join"
  | "podman_host_loopback";

export function normalizeNetworkMode(network: string | undefined): string | undefined {
  const normalized = normalizeOptionalLowercaseString(network);
  return normalized || undefined;
}

function hasPastaHostAccess(options: string[]): boolean {
  return options.some((option, index) => {
    if (option === "--map-gw") {
      return true;
    }
    const equals = option.indexOf("=");
    const name = equals === -1 ? option : option.slice(0, equals);
    const hostOption = ["--map-host-loopback", "--tcp-ns", "--udp-ns"].some(
      (fullName) => name.length >= 7 && fullName.startsWith(name),
    );
    if (hostOption) {
      const value = equals === -1 ? options[index + 1] : option.slice(equals + 1);
      return value !== "none";
    }
    const shortOption = /^-[dqfeh461]*[TU](.*)$/.exec(option);
    return shortOption !== null && (shortOption[1] || options[index + 1]) !== "none";
  });
}

export function getBlockedNetworkModeReason(params: {
  network: string | undefined;
  backend?: string;
  allowContainerNamespaceJoin?: boolean;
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
  if (params.backend?.trim() !== "podman") {
    return null;
  }
  if (normalized.startsWith("ns:")) {
    return "podman_namespace_join";
  }
  const colon = network.indexOf(":");
  if (colon === -1) {
    return null;
  }
  const mode = network.slice(0, colon).toLowerCase();
  const options = network.slice(colon + 1).split(",");
  if (
    (mode === "slirp4netns" && options.includes("allow_host_loopback=true")) ||
    (mode === "pasta" && hasPastaHostAccess(options))
  ) {
    return "podman_host_loopback";
  }
  return null;
}

export function isDangerousNetworkMode(network: string | undefined, backend?: string): boolean {
  return getBlockedNetworkModeReason({ network, backend }) !== null;
}
