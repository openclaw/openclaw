---
summary: "YOLO and guardian approval presets, and sandboxed native execution paths"
read_when:
  - You are choosing between YOLO and guardian approval
  - You are running Codex native execution inside an OpenClaw sandbox
  - You are placing Codex execution on a node or cloud worker
title: "Codex approval and sandbox modes"
sidebarTitle: "Approval and sandbox"
---

The approval and sandbox posture of a Codex turn, and where native execution runs. Part of the [Codex harness reference](/plugins/codex-harness-reference); [Where each section moved](/plugins/codex-harness-reference#where-each-section-moved) lists every section.

For native plugin/app tools, also follow the
[app approval decision order](/plugins/codex-native-plugins#approval-decision-order).
App admission, tool enablement, per-tool approval modes, and OpenClaw's
elicitation response are separate from the general presets below.

## Approval and sandbox modes

Local stdio app-server sessions default to YOLO mode:
`approvalPolicy: "never"`, `approvalsReviewer: "user"`, and
`sandbox: "danger-full-access"`. This trusted local operator posture lets
unattended OpenClaw turns and heartbeats make progress without native approval
prompts that nobody is around to answer.

If Codex's local system requirements file disallows implicit YOLO approval,
reviewer, or sandbox values, OpenClaw treats the implicit default as guardian
instead and selects allowed guardian permissions. `tools.exec.mode: "auto"`
also forces guardian-reviewed Codex approvals and does not preserve unsafe
legacy `approvalPolicy: "never"` or `sandbox: "danger-full-access"` overrides;
set `tools.exec.mode: "full"` for an intentional no-approval posture.
Hostname-matching `[[remote_sandbox_config]]` entries in the same requirements
file are honored for the sandbox default decision.

Set `appServer.mode: "guardian"` for Codex guardian-reviewed approvals:

```json5
{
  plugins: {
    entries: {
      codex: {
        enabled: true,
        config: {
          appServer: {
            mode: "guardian",
            serviceTier: "priority",
          },
        },
      },
    },
  },
}
```

The `guardian` preset expands to `approvalPolicy: "on-request"`,
`approvalsReviewer: "auto_review"`, and `sandbox: "workspace-write"` when those
values are allowed. Individual policy fields override `mode`. The older
`guardian_subagent` reviewer value is still accepted as a compatibility alias,
but new configs should use `auto_review`.

When an OpenClaw sandbox is active, the local Codex app-server process still
runs on the Gateway host. OpenClaw therefore disables Codex native Code Mode,
user MCP servers, and app-backed plugin execution for that turn instead of
treating Codex host-side sandboxing as equivalent to the OpenClaw sandbox
backend. The turn also skips [Codex Computer Use](/plugins/codex-computer-use)
readiness, so a Computer Use setup failure cannot block a sandboxed turn. This
skips only the readiness check; it does not disable a Computer Use plugin that is
already installed in the Codex home.
Shell access is exposed through OpenClaw sandbox-backed dynamic tools
such as `sandbox_exec` and `sandbox_process` when the normal exec/process tools
are available.

### Linux: Codex tools fail before the command starts

Run `openclaw doctor` as the Gateway service user. Doctor checks the Codex launcher
selected for a local workspace-write agent or session, including when
`/codex permissions guardian` overrides a full-access agent default. A separate
Docker or Podman agent does not hide this local check. A working sandbox produces
no warning; an unknown failure is reported as unverified rather than blamed on AppArmor.

For a turn using a named network-proxy profile, the Gateway can confirm the host
namespace denial with a separate read-only, network-disabled command. That check
does not test the proxy itself or change the permissions of the original turn.

On stock Ubuntu 24.04 with restricted unprivileged user namespaces, the check
can report `bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted`.
Plain interactive Doctor then offers to install and load Ubuntu's packaged
Bubblewrap AppArmor profile. The default is **No**. Answering **Yes** lets
Doctor use `sudo` to refresh APT package lists, download `apparmor-profiles` without
installing it, and install `bubblewrap` if missing. It extracts only
`bwrap-userns-restrict` from the package, adds the profile for all callers of
`/usr/bin/bwrap` on this host, and reruns the Codex check. It does not install
`apparmor-utils` or load the profile collection. If `kernel.unprivileged_userns_clone`
exists and is disabled, both repair paths stop before changing the host. Installing
`bubblewrap` can reapply sysctl settings, so the repair also stops if the saved
configuration would change an enabled switch.

If either profile name (`bwrap` or `unpriv_bwrap`) is already loaded, Doctor
stops without replacing it. It also respects a disabled, complain-mode, or
modified local profile. Ask the host administrator to review those cases.
With `--fix`, `--repair`, `--yes`, or `--non-interactive`, Doctor prints
the manual commands instead of applying this host change.

To apply the same repair manually on an affected Ubuntu 24.04 host:

```sh
/usr/bin/sudo -- /usr/bin/env -i \
PATH=/usr/sbin:/usr/bin HOME=/root LC_ALL=C /bin/sh -eu <<'BWRAP_PROFILE'
cd /
umask 022
die() { echo "$*" >&2; exit 1; }
clone=/proc/sys/kernel/unprivileged_userns_clone
if [ -e "$clone" ]; then
  value=$(/usr/bin/cat "$clone") || die "Cannot read kernel.unprivileged_userns_clone; stopping."
  [ "$value" = 1 ] || die "kernel.unprivileged_userns_clone=$value: user namespaces are disabled. No repair was applied; ask the host administrator."
fi
name=bwrap-userns-restrict
dir=/etc/apparmor.d
active=$dir/$name
awk '/^(bwrap|unpriv_bwrap) \(/ {
  print "Already loaded: " $0; exit 1
}' /sys/kernel/security/apparmor/profiles >&2
for marker in disable force-complain; do
  file=$dir/$marker/$name
  if [ -e "$file" ] || [ -L "$file" ]; then die "Refusing $file"; fi
done
trusted() {
  [ "$(find "$1" -maxdepth 0 -type "$2" -uid 0 ! -perm /022)" = "$1" ]
}
trusted /etc d || die "Unsafe /etc"
trusted "$dir" d || die "Unsafe $dir"
publish=yes
if [ -e "$active" ] || [ -L "$active" ]; then
  trusted "$active" f || die "Unsafe $active"
  publish=no
fi
stage=$(mktemp -d "$dir/.openclaw-bwrap.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
trap 'exit 1' HUP INT TERM
cd "$stage" || exit 1
apt-get update
apt-get download apparmor-profiles
dpkg-deb --fsys-tarfile ./apparmor-profiles_*.deb > data.tar
member=./usr/share/apparmor/extra-profiles/$name
tar -xOf data.tar "$member" > "$name"
[ -s "$name" ] || die "Missing packaged profile"
if [ "$publish" = no ]; then
  cmp -s "$name" "$active" || die "Local profile differs: $active"
fi
names=$(apparmor_parser --skip-cache --names "$stage/$name")
expected=$(printf '%s\n' bwrap unpriv_bwrap)
[ "$(printf '%s\n' "$names" | sort)" = "$expected" ] ||
  die "Unexpected AppArmor profile names: $names"
[ "$(cat /sys/kernel/security/apparmor/features/policy/set_load)" = yes ] ||
  die "Kernel cannot add both profiles together"
apparmor_parser --skip-cache --stdout "$stage/$name" > policy.bin
[ -s policy.bin ] || die "No compiled Bubblewrap policy"
if [ ! -x /usr/bin/bwrap ]; then
  if [ -e "$clone" ]; then
    settings=$(sysctl --dry-run --system)
    printf '%s
' "$settings" | awk '$1 == "kernel.unprivileged_userns_clone" && $3 != 1 { exit 1 }' ||
      die "Installing bubblewrap would reapply a different kernel.unprivileged_userns_clone setting; stopping."
  fi
  set -- --no-upgrade --no-remove --no-install-recommends bubblewrap
  plan=$(apt-get --simulate install "$@")
  printf '%s\n' "$plan" | awk '
    /^(Inst|Conf|Remv) / && ($2 != "bubblewrap" || $3 ~ /^\[/) {
      print "Refusing additional package work: " $0; exit 1
    }' >&2
  NEEDRESTART_SUSPEND=1 apt-get --yes install "$@" </dev/null
fi
chmod 0644 "$name"
apparmor_parser --add --binary policy.bin
if [ "$publish" = yes ]; then
  ln -T "$name" "$active" || die "Policy is live but could not be saved to $active"
fi
BWRAP_PROFILE
```

After a manual repair, rerun `openclaw doctor` as the Gateway service user
and retry the tool.

For Docker or Podman sandboxes, Doctor also checks the user namespace with
`unshare` and checks Codex's sandbox when a container disables network egress.
Do not grant a container broader privileges to make a nested sandbox work.
These diagnostics are omitted during `openclaw update`; run Doctor separately.

## Sandboxed native execution

The default blocks unsupported execution: active OpenClaw sandboxing disables native
Codex execution surfaces that would otherwise run from the Codex app-server
host. Use `appServer.experimental.sandboxExecServer: true` only when you want
to try Codex's remote environment support with OpenClaw's sandbox backend.
This preview path uses the pinned Codex `0.162.1` app-server.

```json5
{
  plugins: {
    entries: {
      codex: {
        enabled: true,
        config: {
          appServer: {
            experimental: {
              sandboxExecServer: true,
            },
          },
        },
      },
    },
  },
}
```

When the flag is on and the current OpenClaw session is sandboxed, OpenClaw
starts a local loopback exec-server backed by the active sandbox, registers it
with Codex app-server, and starts the Codex thread and turn with that
OpenClaw-owned environment. If the app-server cannot register the environment,
the run stops with an error instead of silently falling back to host execution.

Sandboxed process output streams as ordered stdout, stderr, or PTY
notifications. OpenClaw retains only a bounded recent-output buffer for polling
and replay, so long-running processes cannot grow the app-server bridge without
limit. Process exit and cleanup remain tied to the sandbox-owned process.

This preview path is local-only. A remote WebSocket app-server cannot reach
the loopback exec-server unless it is running on the same host, so OpenClaw
rejects that combination.

Node-backed `remote-exec` placement on a paired device or enrolled Crabbox
cloud worker is a separate, placement-owned execution path and does not require
`appServer.experimental.sandboxExecServer`. The Gateway keeps Codex
app-server and provider auth local, while the authorized node runs the managed,
pinned Codex exec-server over its existing duplex connection. It requires
explicit `gateway.nodes.commands.allow` authorization for
`codex.exec-server.stdio.v1`, the approved pairing surface, and launch
authorization for each attempt. A deliberately selected session **Full access**
permission can replace the critical allow-once prompt only while the exact
admitted turn and placement remain current and both node-local `tools.exec`
and exec-approvals floors allow full/off execution. Ordinary and raw callers
still require human approval. Local deny blocks either launch; local ask and
allowlist policies cannot be bypassed with Full access. Changed local policy
during setup refuses the launch. Gateway and node must both support this
authorization path; missing node policy support blocks launch. The node receives a
fresh private home and sanitized environments, never Gateway provider, cloud,
or GitHub credentials. A lost node connection terminates the attempt and
process instead of resuming it. Each node-backed attempt uses its own Gateway
app-server client because Codex can register a remote environment but cannot
remove one from a running app-server. The node exec-server does not consume an
OpenClaw worker slot. HTTP requests containing authentication, cookies, API
keys, or other credential-bearing headers are rejected before reaching the
node; use a Gateway-owned authenticated request or a credential-free endpoint
instead.
Normal Codex turns are supported, but `/btw` side questions are unavailable
until they can be bound to the active placement.
The managed placement workspace is not an OS sandbox: approved processes and
files have the node account's full access. Use a separate least-privilege node
account when isolation is required.
See [Run Codex on a paired device](/plugins/codex-harness/placement#run-codex-on-a-paired-device)
and [Run Codex on a cloud worker](/plugins/codex-harness/placement#run-codex-on-a-cloud-worker).
