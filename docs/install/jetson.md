---
summary: "Jetson-specific preparation for hosting an OpenClaw Gateway on Linux ARM64"
read_when:
  - Setting up OpenClaw on an NVIDIA Jetson
  - Checking Jetson power, memory, or headless service behavior
title: "NVIDIA Jetson"
---

Run OpenClaw on a Jetson with the standard Linux installation. Start with a cloud model
provider. A [local model](/gateway/local-models) is a separate setup with its own memory
and GPU requirements.

## Prepare the Jetson

1. Install a JetPack release supported by your module and carrier board. Follow
   [NVIDIA's JetPack instructions](https://developer.nvidia.com/embedded/jetpack)
   or [SDK Manager](https://developer.nvidia.com/sdk-manager).
2. Use a 64-bit Linux image. Check `uname -m`; it should report `aarch64`.
3. The image's own Node may not meet the [Node.js requirements](/install/node). The
   [OpenClaw installer](/install#recommended-installer-script) checks it and installs Node
   when needed.
4. Use storage, cooling, and a power supply appropriate for your board. Consider
   an SSD for an always-on host when the board supports it.

## Install and connect

Follow [Getting Started](/start/getting-started) for installation, onboarding,
and verification. For a headless Jetson, the
[Linux CLI and SSH instructions](/platforms/linux#cli-and-ssh-alternative)
cover service installation and an SSH tunnel to the Control UI. Keep the
Gateway on loopback when using that tunnel.

If the Gateway stops when you log out, check systemd lingering. See the
[Gateway service guidance](/gateway#supervision-and-service-lifecycle).

## Jetson diagnostics

On JetPack images that include NVIDIA's tools:

```bash
sudo nvpmodel -q
tegrastats
```

`nvpmodel -q` displays the current power mode. `tegrastats` reports resource use
and temperatures; press Ctrl+C to stop it. Power-mode IDs and limits vary by
module and image. Follow the power and performance documentation for your
JetPack release before changing modes or clocks; see NVIDIA's
[Jetson Linux Developer Guide](https://docs.nvidia.com/jetson/).

If the host runs out of memory, inspect available RAM and swap with `free -h`
and `swapon --show`. Compressed swap (zram) uses the same physical memory.

## Next steps

- [Local models](/gateway/local-models) — connect a separately configured model server
- [Linux server](/vps) — remote access and server operation
- [Backups](/install/backups) — preserve configuration, state, and workspace
- [Updating](/install/updating) — keep OpenClaw up to date
