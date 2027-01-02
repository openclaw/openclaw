# Native sandbox provisioning burst

This driver measures native Podman commands and queue admission, not a full
Gateway turn. It compares 20 simultaneous callers with command concurrency 4 and 8. Two unchanged concurrency-20 controls precede five counterbalanced triplets.
Every sample verifies that all 20 exact container IDs are running. Use
`--mode start --limits 20 2 4` to measure restarting existing stopped containers.

Use an isolated Linux rig with Podman, an existing rootless user and systemd user
manager, the repository's Bun version, and btrfs tools. Check that the rootless
user can start a container in its own systemd scope. The reference run used crun. All data must be synthetic. The commands below
create a disposable loop filesystem. Set `ROOT` to a new directory on a disk with
at least 4 GiB free and `RUN_USER` to that existing rootless user. Run setup as
root. Never select a production directory or a default container engine store.

```bash
set -euo pipefail
ROOT=/path/to/new/disposable-fixture
RUN_USER=existing-rootless-user
test ! -e "$ROOT"
mkdir -p "$ROOT"/{home,tmp,storage,runroot,hooks,workspace}
truncate -s 3G "$ROOT/btrfs.img"
mkfs.btrfs -q -f "$ROOT/btrfs.img"
mount -o loop,noatime "$ROOT/btrfs.img" "$ROOT/workspace"
btrfs subvolume create "$ROOT/workspace/source"
bun --no-install - "$ROOT/workspace/source" <<'JS'
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const file = Buffer.alloc(17_742, "x");
for (let group = 0; group < 62; group++) {
  const directory = join(process.argv[2], "d" + String(group).padStart(2, "0"));
  mkdirSync(directory);
  for (let n = 0; n < 1_000; n++) {
    writeFileSync(join(directory, "f" + String(group * 1_000 + n).padStart(5, "0")), file);
  }
}
JS
chown -R "$RUN_USER" "$ROOT/workspace/source"
for n in $(seq 0 19); do
  btrfs subvolume snapshot "$ROOT/workspace/source" "$ROOT/workspace/session-$n"
done
chown "$RUN_USER" "$ROOT" "$ROOT"/{home,tmp,storage,runroot,hooks}
```

This creates 62,000 files / 1,100,004,000 bytes and 20 separate writable btrfs
snapshots. Content is uniform and compression is disabled. The fixture omits production extent
fragmentation. Image storage uses VFS, not the btrfs graph driver.
As the selected user, enter the fixture directory and set `HOME=$ROOT/home`,
`TMPDIR=$ROOT/tmp`, `XDG_RUNTIME_DIR=/run/user/$(id -u)`, and
`DBUS_SESSION_BUS_ADDRESS=unix:path=$XDG_RUNTIME_DIR/bus`. Prepare the image:

```bash
podman --remote=false --root "$ROOT/storage" --runroot "$ROOT/runroot" \
  --storage-driver=vfs --events-backend=file --hooks-dir "$ROOT/hooks" \
  pull docker.io/library/busybox:1.37.0
nice -n 10 ionice -c3 bun --no-install /path/to/scripts/perf/sandbox-container-burst-measure.mjs \
  "$ROOT" --scope > "$ROOT/provision.jsonl"
```

The default `--mode provision` times create and start. `--mode inspect-start`
checks the identity, stopped state and read-only root before each restart.
`--skills-source DIR` mounts a synthetic directory and verifies a read-only
`SKILL.md` after timing. An empty `DIR` stops the run before Podman starts.
For a nested fixture without a user manager, omit
`--scope` and use `--cgroup-manager cgroupfs`. This skips systemd qualification.

`--scope` wraps each command with the Gateway's `systemd-run --user --scope`
launcher. Each command also has a small shell supervisor. The measured command
time and child CPU include that supervisor, the launcher and waited descendants.
Detached conmon/runtime cleanup is excluded. Bun reports command CPU in
microseconds and peak RSS in bytes.
The driver writes CPU in milliseconds, separates its own CPU, and records the
largest child RSS in KiB across the run up to each timed interval's end.
Treat `nativeCumulativeMaxRssKiB` as an upper bound. Linux can include the
driver's resident pages at spawn in the child peak. Earlier setup, validation
and cleanup processes also count. Use a separate memory profile to measure
Podman itself.

Each create, inspect or start waits separately in the same queue. The
per-session times include that wait. The per-command times exclude it.

This workload leaves out the agent database, JavaScript allocation, template
preparation, registry admission, setup commands and full-Gateway contention.
The last `--limits` list replaces earlier lists. Each sample is written before
the next sample starts. A failed write stops the run with a nonzero exit code.
Ctrl-C, SIGTERM and terminal hangup stop new work even when output is blocked.
Each supervisor verifies that it leads its own Linux session and process group.
It waits for both the command and its output pipes, so a descendant holding
a pipe open stays under the same supervisor after the command exits.

`--interrupt-grace-ms` allows commands to return their IDs after interruption.
The default is 1,000 ms. Cleanup requests an immediate stop with `podman rm -f --time 0`
and gets five times that interval to remove each fixture. After the grace
period the supervisor sends SIGTERM to its own group and escalates to SIGKILL
500 ms later. The driver allows a final 500 ms to drain the pipes. If stderr
stalls, the driver still exits with status 1. Discard an incomplete final line.
The driver records a complete container ID even if the create command fails during shutdown.
Check the private store if a stopped create never returned its ID.

After retaining the JSONL output, verify the private engine has no containers,
remove its image, and verify its image inventory is empty using the same explicit
engine arguments. As root, delete only the 20 named `session-N` subvolumes and
`source`, unmount `ROOT/workspace`, detach its loop device if still attached, and
remove `ROOT`. If cleanup fails, reconcile the reported container IDs
before deleting their storage or mounts. Never apply cleanup to a default store.
