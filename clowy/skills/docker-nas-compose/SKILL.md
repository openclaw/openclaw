---
name: docker-nas-compose
description: When deploying a Docker NAS on an existing Linux host, preserve mounted disks, configure SMB/NFS and status services, and verify from LAN clients.
---

# Docker NAS Compose

Use when the host OS and existing filesystem must remain in place while a Compose stack provides SMB, optional NFS, and storage status.

1. Inspect the target host, Docker stacks, active ports, disk model/UUID/filesystem, mountpoint, fstab, used space, ownership, and LAN address with read-only checks; confirm the requested disk before configuring shares.
2. Preserve the existing filesystem and mount; do not partition, format, or recursively change ownership. Create only the intended share subdirectory and apply permissions only to that directory.
3. Define data bind mounts in long Compose syntax with [0mtype: bind[0m, source, target, and [0mcreate_host_path: false[0m; this prevents Compose creating an empty host directory if the disk is absent.
4. Prefer separate maintained containers: Samba for authenticated SMB, NFS-Ganesha for NFSv4 if avoiding host kernel NFS services, and Glances for a lightweight status page. Check image maintenance and pin versions or digests before use. For an existing SMB source, install host `cifs-utils`, store credentials in a mode-0600 file using exact key/value lines for the username and the password, without spaces around the separator, and configure a host CIFS automount with `ro,nosuid,nodev,noexec,_netdev,nofail`; bind it into apps with both `create_host_path: false` and `read_only: true`. Avoid Docker local-volume `credentials=` options when the driver forwards them directly to the kernel; verify the active mount with `findmnt` before starting Compose.
5. Bind SMB, NFS, and status ports only to the host's LAN IP; limit NFS clients to the intended subnet, map UID/GID deliberately, and state that AUTH_SYS NFS has no share password.
6. Generate the SMB password, store it in the user's approved password manager, and write the Compose environment file with mode 0600. Never print the value or put it in documentation/repository.
7. Validate with [0mdocker compose config --quiet[0m before starting. After [0mdocker compose up -d[0m, check container status, health, logs, and port bindings.
8. Verify actual service behavior from a second LAN client: authenticate and perform a temporary SMB write/delete; mount NFSv4 read-only and read-write, then unmount and remove test data; check status HTTP and that the real disk appears in filesystem metrics. A Docker-bridge client may not match the NFS client allowlist. For a multi-source Quantum UI, authenticate using the UI's actual request flow, query `/api/settings/sources`, then fetch each source root through `/api/resources`; verify expected names, `ready` status, and root entries, inspect each Docker mount's `RW` flag, and tell the user which source selector to choose because the UI may open on the first source.
9. Document share paths, subnet scope, image refs, credential-manager entry name only, test evidence, and backup risks; verify Obsidian links if maintaining that knowledge layer. Keep the work open if any client-side acceptance test or backup remains.

For operations, check the disk mount before restarting the stack; avoid [0mdocker compose down -v[0m and never treat a single disk or RAID as a backup.
