---
name: linux-direct-ethernet-link
description: When configuring a dedicated point-to-point Ethernet link between Linux hosts, preserve management routes, set static addresses, and verify speed and bidirectional reachability.
---

# Linux direct Ethernet link

1. Inspect both hosts before editing: run `ip -br link`, `ip -br addr`, `ip route show default`, `lspci -nn | grep -Ei 'Ethernet controller|Network controller'`, and `ethtool <iface>`. Match each NIC to its PCI device, driver, current address, carrier, and negotiated speed so you do not configure the management interface.
2. Read every existing Netplan file and check the target file's ownership and mode before changing anything. Preserve the active management NIC, DHCP lease, default route, DNS, and existing YAML; add a separate configuration for only the dedicated NIC.
3. For a point-to-point link, use a non-overlapping private /30 subnet with one static address per host, disable DHCP only on the dedicated NIC, and do not add a gateway or default route. Mark the interface optional if boot should not wait for its cable.
4. Write Netplan YAML with root ownership and mode 0600, then run `sudo netplan generate` to catch syntax or merge errors. When working over SSH, apply with `sudo netplan try --timeout 60`, confirm locally only after verifying the management session remains reachable, and allow automatic rollback if access is lost.
5. Verify on each host: `ip -br addr show <iface>`, `ip route get <peer-ip>`, `cat /sys/class/net/<iface>/carrier`, and `ethtool <iface>`. Confirm the expected address, the route uses the dedicated NIC, carrier is 1, and negotiated speed/duplex match expectations.
6. Ping both ways with `ping -I <iface> -c 4 -W 2 <peer-ip>`; require 4/4 replies on each side. Recheck `ip route show default` on both hosts to prove management routing stayed unchanged.

Keep management and direct-link interfaces separate; never add a default gateway to the point-to-point link. If sudo requires interactive authentication or policy blocks privileged changes, report that blocker and provide the exact local admin step instead of weakening privileges or claiming the link is configured.
