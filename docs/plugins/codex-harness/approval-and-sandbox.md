---
summary: "YOLO and guardian approval presets, and sandboxed native execution paths"
read_when:
  - You are choosing between YOLO and guardian approval
  - You are running Codex native execution inside an OpenClaw sandbox
  - You are placing Codex execution on a node or cloud worker
title: "Codex approval and sandbox modes"
sidebarTitle: "Approval and sandbox"
---

The approval and sandbox modes of a Codex turn, and where native commands run. Part of the [Codex harness](/plugins/codex-harness) guide.

Native plugin and app tools also follow the [app approval decision order](/plugins/codex-native-plugins#approval-decision-order).

## Approval and sandbox modes

| Mode              | How to select it                                           | `approvalPolicy` | `approvalsReviewer` | `sandbox`              |
| ----------------- | ---------------------------------------------------------- | ---------------- | ------------------- | ---------------------- |
| YOLO              | Default for local stdio                                    | `"never"`        | `"user"`            | `"danger-full-access"` |
| Guardian-reviewed | `tools.exec.mode: "auto"`, or `appServer.mode: "guardian"` | `"on-request"`   | `"auto_review"`     | `"workspace-write"`    |

<Warning>
YOLO runs commands with full host access and no prompts, so unattended turns can make progress. Use a guardian mode when you don't trust every input.
</Warning>

- If the host's Codex requirements file forbids a YOLO value, OpenClaw uses the guardian values that the file allows. It honors `[[remote_sandbox_config]]` entries that match the hostname.
- `tools.exec.mode: "auto"` ignores the legacy overrides `approvalPolicy: "never"` and `sandbox: "danger-full-access"`. Use `tools.exec.mode: "full"` for no approvals.
- `appServer.mode: "guardian"` still works, but prefer `tools.exec.mode: "auto"`. Individual `appServer` policy fields override `mode`.
- `guardian_subagent` is accepted as an old name for `auto_review`.

```json5
{
  plugins: {
    entries: {
      codex: {
        enabled: true,
        config: { appServer: { mode: "guardian", serviceTier: "priority" } },
      },
    },
  },
}
```

The Codex app-server runs on the Gateway host even when the session has an OpenClaw sandbox. For those turns OpenClaw disables Codex native Code Mode, user MCP servers, and app-backed plugins, and provides `sandbox_exec` and `sandbox_process` when the exec tools are allowed. The turn skips the [Computer Use](/plugins/codex-computer-use) readiness check, but a Computer Use plugin already installed in the Codex home stays enabled.

### Linux: Codex tools fail before the command starts

Run `openclaw doctor` as the Gateway service user. It tests the Codex sandbox and reports the cause.

On Ubuntu 24.04 with restricted user namespaces, it can report `bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted`. Interactive Doctor then offers to install Ubuntu's Bubblewrap AppArmor profile. The default is **No**. If you answer **Yes**, Doctor uses `sudo` to:

- refresh the APT package lists
- download `apparmor-profiles` and extract only `bwrap-userns-restrict`
- install `bubblewrap` if it is missing
- load the profile for every caller of `/usr/bin/bwrap` on this host, then test again

Doctor makes no change, and you need the host administrator, when:

- a `bwrap` or `unpriv_bwrap` profile is already loaded
- the local profile is disabled, in complain mode, or modified
- `kernel.unprivileged_userns_clone` is disabled, or installing `bubblewrap` would change it

With `--fix`, `--repair`, `--yes`, or `--non-interactive`, Doctor only prints the manual commands. To apply the repair yourself on an affected Ubuntu 24.04 host:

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

Afterward, rerun `openclaw doctor` as the Gateway service user and retry the tool.

For Docker or Podman sandboxes, Doctor also checks the user namespace, and it checks Codex's sandbox when the container has no network egress. Don't give a container broader privileges to make a nested sandbox work. `openclaw update` skips these checks; run Doctor separately.

## Sandboxed native execution

To run native Codex commands inside the active OpenClaw sandbox instead of disabling them, set this preview flag:

```json5
{
  plugins: {
    entries: {
      codex: {
        enabled: true,
        config: { appServer: { experimental: { sandboxExecServer: true } } },
      },
    },
  },
}
```

If Codex can't register the sandbox, the run stops with an error; it never falls back to the host. The flag needs an app-server on the same host, so a remote WebSocket app-server is rejected. See [Sandbox process streaming](/plugins/codex-harness/sandbox-streaming).

Restricted Codex `fs/readDirectory` requests use the optional `SandboxFsBridge.prepareDirectoryListing` hook on built-in Docker, Podman, SSH, remote-shell and OpenShell bridges. Codex requires read access to the requested path and the first policy path, and checks alternate names (including the physical guest path) for explicit denies. The bridge must verify that directory again before listing guest entries. A failed check does not fall back to an unchecked listing.

Third-party bridges without this hook retain requested-path checks only. Enabling copy-source admission alone does not provide canonical listing protection. If you rely on directory restrictions, confirm that your bridge implements the listing hook.

Canonical copy-source enforcement is provided by the selected sandbox bridge. The built-in mounted bridge (used by Docker and Podman sandboxes), the built-in remote-shell bridge (used by SSH and remote-shell sandboxes), and the OpenShell plugin's mirror and remote bridges implement `SandboxFsBridge.copySourceAdmission`, so restricted `fs/copy` calls check the canonical source read grant before consuming bytes or directory listings. Third-party sandbox backends must opt into that capability and its ordered primary/alternate policy-path contract to provide the same guarantee. A bridge that omits `copySourceAdmission` keeps the legacy requested-path check, so operators using a custom or third-party backend should not assume canonical copy-source enforcement unless that backend implements the capability.

Running commands on a [paired device](/plugins/codex-harness/placement#run-codex-on-a-paired-device) or [cloud worker](/plugins/codex-harness/placement#run-codex-on-a-cloud-worker) is separate and does not use this flag.
