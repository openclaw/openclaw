import os from "node:os";
import { isIpInCidr } from "@openclaw/net-policy/ip";
import { pickMatchingExternalInterfaceAddress } from "./network-interfaces.js";

const TAILNET_IPV4_CIDR = "100.64.0.0/10";
const TAILNET_IPV6_CIDR = "fd7a:115c:a1e0::/48";

export function isTailnetIPv4(address: string): boolean {
  return isIpInCidr(address, TAILNET_IPV4_CIDR);
}

export function pickPrimaryTailnetIPv4(): string | undefined {
  return pickMatchingExternalInterfaceAddress(os.networkInterfaces(), {
    family: "IPv4",
    matches: isTailnetIPv4,
  });
}

export function pickPrimaryTailnetIPv6(): string | undefined {
  return pickMatchingExternalInterfaceAddress(os.networkInterfaces(), {
    family: "IPv6",
    matches: (address) => isIpInCidr(address, TAILNET_IPV6_CIDR),
  });
}
