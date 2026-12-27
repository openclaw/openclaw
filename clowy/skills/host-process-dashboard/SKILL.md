---
name: host-process-dashboard
description: When a Docker htop-like host process view is needed, build and verify a read-only /proc dashboard with CPU/RAM sorting and safe container isolation.
---

# Host process dashboard

1. Inspect the target host before changing it, because the dashboard must not collide with an existing service.
   - Check the intended port and existing containers with the host container tool, for example:
     ss -ltnp | grep ":8092 " || true; docker ps --format "{{.Names}}\t{{.Ports}}".
   - Record the existing container and port state before removing or replacing anything.

2. Prefer a small standard-library Python service that reads /proc directly, because a host-PID container can expose process metadata without a Docker socket or host filesystem mount.
   - Serve /, /api/health, and /api/processes with ThreadingHTTPServer.
   - Read /proc/meminfo, /proc/loadavg, /proc/stat, and each numeric /proc/<pid> directory.
   - For /proc/<pid>/stat, parse after the final ) and use fields 11/12 for user/system CPU ticks, field 19 for start time, and field 21 for RSS pages; these indices are relative to the fields after the command name.
   - Take two short process snapshots and calculate CPU from tick deltas; do not rely on a blocking ps subprocess for the request path.
   - Escape all process names, users, and commands before inserting them into HTML, and return JSON with no-cache headers.

3. Implement the UI with five-second polling and client-side filtering/sorting, because the process view must stay useful without write access or a database.
   - Show PID, user, CPU percent, RAM percent, elapsed time, command/name, load, memory use, process count, connection status, and last update.
   - Make CPU and RAM descending sorts available and retain a text filter for PID, user, name, or command.

4. Build a minimal image and run it with only the permissions required for observation, because monitoring must remain read-only.
   - Use a pinned Python image, copy only the server source, expose the internal HTTP port, and run as nobody.
   - Build with docker build -t <image>:<date-or-version> <workspace>.
   - Run with --restart unless-stopped --pid=host --read-only --tmpfs /tmp:rw,noexec,nosuid,size=32m -p <host-ip>:<host-port>:8080.
   - Do not add --privileged, Docker socket mounts, host directory mounts, or writeable root filesystems.

5. Replace a failed prototype only after inspecting its state, because an interrupted rollout may already have a listener or container.
   - Inspect with docker ps -a --filter name=<container> and docker logs --tail 100 <container>.
   - Remove only the named obsolete prototype with docker rm -f <container> after confirming it is the intended service.
   - Start the final container and wait briefly for its listener before testing.

6. Verify the service through its real LAN endpoint and container metadata, because a running container alone does not prove useful host visibility.
   - Check curl -fsS http://<host-ip>:<host-port>/api/health.
   - Check /api/processes returns JSON with a nonzero process count and plausible top CPU/RAM entries, including a known host service when available.
   - Inspect docker inspect and require PidMode=host, ReadonlyRootfs=true, no mounts, and the expected port binding.
   - Open / once to verify the HTML dashboard is served, and leave the original monitoring services unchanged.

7. For an existing Borg repository, deploy Borgitory as an isolated dashboard on a free LAN port, because it provides a Docker web UI but needs its own writable application data.
   - Inspect the port and repository first: `ss -ltn '( sport = :8093 )'; ls -ld /mnt/borg-usb/borg-repo; docker ps -a --format '{{.Names}}\t{{.Status}}\t{{.Ports}}' | grep -i borgitory || true`, because the dashboard must not collide with the backup service.
   - Pull and start it with `docker pull mlapaglia/borgitory:latest; docker volume create borgitory-data; docker run -d --name borgitory --restart unless-stopped -p <host-ip>:8093:8000 --read-only --tmpfs /tmp:rw,noexec,nosuid,size=64m -v borgitory-data:/app/data -v /mnt/borg-usb/borg-repo:/repos:ro mlapaglia/borgitory:latest`, because the repository must not be writable by the UI.
   - Do not add `--privileged`, `--cap-add SYS_ADMIN`, or `--device /dev/fuse` for the initial monitoring deployment; archive mounting/browsing can be enabled only as a separately reviewed capability.
   - Verify with `curl -fsS -D - -o /tmp/borgitory.body http://<host-ip>:8093/` and require HTTP 302 to `/login?next=/repositories`; a HEAD request may return 405 even when GET works.
   - Inspect `docker inspect` and require `ReadonlyRootfs=true`, the repository mount `RW=false`, no added capabilities/devices, and the expected port binding.

8. Document the completed deployment in the relevant Obsidian note using context → evidence → decision → implementation → verification → open tasks, because future maintenance needs the security boundary and proof, not raw logs.

User preferences: keep the dashboard LAN-internal, read-only, concise, and private; never store credentials, tokens, or raw secrets in the project, chat, or Obsidian.
