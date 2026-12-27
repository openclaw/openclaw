---
name: intel-arc-idle-power-linux
description: When an Intel Arc GPU idles above expected power on Linux, audit display load, i915 runtime PM and PCIe ASPM; measure reversibly and guide BIOS correction.
---

# Diagnose Intel Arc idle power on Linux

1. Read Intel Arc idle-power guidance and Linux i915 runtime-PM documentation before changing anything; Arc low-power states require PCIe ASPM L1 and can be limited by display topology and refresh rate.
2. Identify the Arc PCI BDF with lspci -Dnnk and match its sysfs device under /sys/bus/pci/devices/<BDF>; record kernel, board/BIOS, bound driver, DRM connectors/modes, and processes holding /dev/dri/renderD*. If no userspace holder explains an active GPU, inspect `/sys/kernel/debug/dri/<BDF>/i915_runtime_pm_status`, `i915_display_info`, `internal_clients`, and `i915_power_domain_info`; kernel fbdev can keep a KMS CRTC scanning out with no process holding a DRM node, and unbinding a VT console alone does not disable that scanout.
3. Read the Arc endpoint and immediate PCIe parent fields: power/control, power/runtime_status, power/runtime_suspended_time, power_state, d3cold_allowed, link speed/width and /sys/module/pcie_aspm/parameters/policy. Inspect Link Control on endpoint and parent with lspci -vv -s <BDF>; when config reads are denied, parse PCI config bytes through a temporary read-only privileged probe. Require ASPM L1 at both ends before concluding the link can enter L1.
4. Measure board power from i915 hwmon energy1_input: take two samples several seconds apart and calculate (delta microjoules / elapsed seconds) / 1,000,000 = watts. Label this as GPU-board energy, not whole-system wall power.
5. If power/control is on, optionally test auto as a temporary per-device sysfs write. Record the exact prior value, change one setting, wait for runtime-PM, remeasure, and restore the original value if there is no improvement or any problem. Do not change global ASPM policy or force ASPM with kernel parameters.
6. If ASPM is disabled at endpoint/root port, explain the BIOS/UEFI route and ask the owner to enable Native/OS-controlled ASPM plus PCIe root-port ASPM L1 (and L1 substates if offered). Do not remotely alter UEFI, use setpci, or persist a boot/kernel setting. After the owner applies BIOS changes and boots, verify both Link Control registers and repeat the same power measurement.
7. Rank only evidence-supported causes: ASPM disabled, runtime power forced on, display topology/refresh, or active GPU clients. Intel published low-power targets allow one display up to 4K60 or two up to 1080p60; more displays or higher refresh/resolution may hold higher clocks. Do not promise a specific watt target.
8. Document evidence, reversible tests and outcomes in the relevant Obsidian hardware/dashboard note and MEMORY.md; keep advice conditional on measurements and do not change GPU drivers as part of idle-power troubleshooting.
