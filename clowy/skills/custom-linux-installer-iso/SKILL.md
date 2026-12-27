---
name: custom-linux-installer-iso
description: When building a customized Linux installer ISO, preserve manual disk choice, inject only tested setup defaults, and verify boot media and embedded files.
---

# Custom Linux Installer ISO

1. Download the upstream amd64 installer from its official release directory into a persistent project `source/` directory; download its published checksum file and verify it with `sha512sum -c`. Do not proceed on a mismatch.
2. Inspect its boot records with `xorriso -indev source.iso -report_el_torito as_mkisofs`, then extract boot-menu configs to a project `build/` directory before editing them.
3. Keep installer defaults in a reviewed preseed/config file and never add partition, autopartition, or wipe directives unless the user has explicitly requested unattended disk handling; preserve normal interactive target-disk selection by default.
4. Add the preseed argument only to the intended normal installer entries in both BIOS and UEFI boot menus; leave rescue and automated entries unchanged, and assert this in the boot-config patch step.
5. Put persistent post-install setup scripts and service/timer units under `config/`, not credentials. Ensure services are gated until the user completes hardware-specific selection, then install those files with the installer late-command.
6. Build with `xorriso` `-boot_image any replay` into a fresh output path. Before rebuilding, move an existing ISO to trash or write a new uniquely named output; do not reuse a populated xorriso output target.
7. Verify the built artifact: extract embedded preseed and setup files with xorriso and compare them byte-for-byte to source; confirm no partition directives; inspect BIOS/UEFI boot metadata and `file` output; compute SHA-256 and run `sha256sum -c`. Record what remains untested on physical hardware.
8. Keep build inputs, logs, artifact and checksum in the persistent project directory; document the installation flow, whether network access is required, manual disk selection, and post-install steps. Never claim hardware testing unless the machine actually booted and was checked.
