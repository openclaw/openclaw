---
name: linux-usb-wifi-selection
description: When selecting or diagnosing USB Wi-Fi adapters for Linux scanners, match exact hardware revision/USB ID to kernel drivers and scan-mode support before recommending.
---

# Linux USB Wi-Fi adapter selection

## Procedure

1. Identify the exact adapter model, hardware revision, USB VID:PID, and chipset. Prefer the physical label or supplier-confirmed revision; treat retailer listings that combine revisions as ambiguous.
2. Check current upstream/Linux Wireless documentation, LKDDb (for example https://linux-hardware.org/?id=usb:VID-PID), and the target kernel's modules.alias/module config for an in-kernel driver. Prefer a maintained in-kernel mac80211 driver over vendor or DKMS modules.
3. If the target device is available, verify uname -r, lsusb -nn, lsusb -t, ip -brief link, iw list, and firmware files/logs. Distinguish USB detection, driver binding, interface creation, regulatory availability, and actual scan/capture capability; do not equate interface-up with a working connection.
4. For monitor-mode or active-scan use, confirm the exact driver and adapter support the required mode/bands and that regulatory rules permit the intended scan. Never imply that normal managed mode or monitor mode automatically captures other clients' traffic.
5. Search only the user's authorized storefront when asked for a buy recommendation. Link the exact product/SKU, state the supported hardware revision and evidence, and call out revision ambiguity. Ask the user to confirm the package label's revision/USB ID if the listing does not guarantee it.
6. Do not buy, install, switch regulatory domains, enable radio interfaces, associate with WLANs, or load external drivers unless specifically requested. External/out-of-tree drivers need maintenance, kernel compatibility, firmware, signing/Secure Boot, licensing, and security review before recommendation.
7. Report the exact model/revision/ID, driver source and minimum kernel, needed firmware, scan/monitor limits, confidence, and any verification still outstanding. Record durable infrastructure outcomes in the appropriate project note, not as one-off product facts in this skill.

## Verification

- Treat support as verified only when the exact USB ID is matched to a driver present for the target kernel and, on-device, lsusb -t shows that driver bound and the expected wireless interface exists.
- For an active scan, run the scan only with authorization and required CAP_NET_ADMIN/privilege; show results without connecting to any network.
