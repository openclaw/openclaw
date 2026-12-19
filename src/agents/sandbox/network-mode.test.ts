import { describe, expect, it } from "vitest";
import { getBlockedNetworkModeReason, isDangerousNetworkMode } from "./network-mode.js";

const podmanHostNetworks = [
  "pasta:--map-gw",
  "pasta:--map-gw,--log-file,--no-map-gw",
  "pasta:--map-gw,-ql,--no-map-gw",
  "pasta:--chroot-fallback,--map-host-loopback=10.0.2.2",
  "pasta:--future-option,value,--map-host-loopback=10.0.2.2",
  "pasta:--future-option,--log-file,--map-host-loopback=10.0.2.2",
  "pasta:--map-gw,--future-option,--no-map-gw",
  "slirp4netns:allow_host_loopback=true",
  "slirp4netns:mtu=1500,allow_host_loopback=true",
  "slirp4netns:allow_host_loopback=false,allow_host_loopback=true",
  "pasta:--log-file,-T",
  "pasta:--log-file,--tcp-ns",
  "pasta:--future-option,-T,none",
  "pasta:--dns-forward,169.254.1.1,-t,none,-u,none,-T,none,-U,none,--log-file",
  "pasta:--dhcp-boot=bootfile,--dns-forward,169.254.1.1,-t,none,-u,none,-T,none,-U,none,--log-file",
  "pasta:--dns-forward,169.254.1.1,-t,none,-u,none,-T,none,-U,none,-ql",
  "pasta:--map-host-loopback,10.0.2.2",
  "pasta:--map-host-loopback=fd00::2",
  "pasta:--map-h=10.0.2.2",
  "pasta:-T,auto",
  "pasta:-T8080",
  "pasta:-qT8080",
  "pasta:--tcp-ns=8080",
  "pasta:--tcp-n,8080",
];

describe("Podman network mode policy", () => {
  it.each(podmanHostNetworks)("blocks host access through %s only on Podman", (network) => {
    expect(getBlockedNetworkModeReason({ network, backend: "podman" })).not.toBeNull();
    expect(
      getBlockedNetworkModeReason({
        network,
        backend: "podman",
        allowContainerNamespaceJoin: true,
      }),
    ).not.toBeNull();
    expect(isDangerousNetworkMode(network, "podman")).toBe(true);
    expect(
      getBlockedNetworkModeReason({ network, backend: "podman", allowDangerousNetworkMode: true }),
    ).toBeNull();
    expect(getBlockedNetworkModeReason({ network, backend: "docker" })).toBeNull();
    expect(isDangerousNetworkMode(network, "docker")).toBe(false);
  });

  it.each([
    undefined,
    "none",
    "bridge",
    "my-custom-network",
    "slirp4netns",
    "slirp4netns:allow_host_loopback=false",
    "slirp4netns:allow_host_loopback=true,allow_host_loopback=false",
    "pasta:--log-file,-T,-T,none",
    "pasta:--log-file,--tcp-ns,--tcp-ns,none",
    "pasta:--no-map-gw,-T,none,--log-file",
    "pasta:--dhcp-boot=bootfile,-T,none",
    "slirp4netns:mtu=1500,enable_ipv6=false",
    "pasta",
    "ns:/proc/1/ns/net",
    "ns:/run/netns/example",
    "pasta:--map-gw,--no-map-gw",
    "pasta:--no-map-gw,--map-gw",
    "pasta:--map-gw,--map-host-loopback,none",
    "pasta:--map-gw,--map-host-loopback=10.0.2.2,--map-host-loopback=none",
    "pasta:--log-file,--map-host-loopback,none",
    "pasta:--,--tcp-ns=8080",
    "pasta:--chroot-fallback,--map-host-loopback=none",
    "pasta:--future-option,value,--mtu,1500",
    "pasta:--MAP-GW",
    "pasta:-U,53",
    "pasta:-U53",
    "pasta:--udp-n=auto",
    "pasta:--mtu,1500",
    "pasta:--no-map-gw",
    "pasta:--map-host-loopback,none",
    "pasta:--map-h=none",
    "pasta:-T,none,-U,none",
    "pasta:-Tnone,-Unone",
    "pasta:-4Unone",
    "pasta:--tcp-ns=none,--udp-ns=none",
    "pasta:--tcp-n,none,--udp-n,none",
    "pasta:-t,8080,-u,5353",
    "pasta:--tcp-ports,8080",
    "pasta:-l/tmp/Trace.log",
  ])("allows network mode without explicit host access: %s", (network) => {
    expect(getBlockedNetworkModeReason({ network, backend: "podman" })).toBeNull();
    expect(isDangerousNetworkMode(network, "podman")).toBe(false);
  });

  it.each(["docker", "podman"])("preserves host and container policy on %s", (backend) => {
    expect(
      getBlockedNetworkModeReason({
        network: " HOST ",
        backend,
        allowContainerNamespaceJoin: true,
        allowDangerousNetworkMode: true,
      }),
    ).toBe("host");
    expect(
      getBlockedNetworkModeReason({
        network: "container:peer",
        backend,
        allowDangerousNetworkMode: true,
      }),
    ).toBe("container_namespace_join");
    expect(
      getBlockedNetworkModeReason({
        network: "container:peer",
        backend,
        allowContainerNamespaceJoin: true,
      }),
    ).toBeNull();
    expect(isDangerousNetworkMode("container:peer", backend)).toBe(true);
  });
});
