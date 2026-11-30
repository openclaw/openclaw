import { once } from "node:events";
import { note } from "../../packages/terminal-core/src/note.js";
import { spawnProcess } from "../process/spawn-utils.js";
import type { DoctorPrompter } from "./doctor-prompter.js";

// One literal recipe for both entry points. No shell source, cwd, executable search path,
// or staging template comes from the caller. Keep staged policy off AppArmor's boot path
// until the kernel accepts the non-replacing load; never remove a racing admin's policy.
const repairRecipe = String.raw`cd /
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
fi`;

const rootEnv = ["PATH=/usr/sbin:/usr/bin", "HOME=/root", "LC_ALL=C"];
export const ubuntuBwrapRepairCommands = [
  "/usr/bin/sudo -- /usr/bin/env -i \\",
  `${rootEnv.join(" ")} /bin/sh -eu <<'OPENCLAW_BWRAP'`,
  repairRecipe,
  "OPENCLAW_BWRAP",
].join("\n");

/** Called only after explicit interactive consent on an affected Ubuntu 24.04 host. */
async function installUbuntuBwrapProfile(): Promise<void> {
  const args = ["--", "/usr/bin/env", "-i", ...rootEnv, "/bin/sh", "-eu", "-c", repairRecipe];
  const child = spawnProcess("/usr/bin/sudo", args, {
    cwd: "/",
    env: { PATH: "/usr/sbin:/usr/bin" },
    stdio: "inherit",
  });
  const [code, signal] = await once(child, "exit");
  if (code !== 0) {
    throw new Error(`sudo failed (${signal ?? `exit code ${code}`}).`);
  }
}

export async function offerUbuntuBwrapProfile(
  prompter?: Pick<DoctorPrompter, "repairMode" | "confirmRuntimeRepair">,
): Promise<boolean> {
  if (
    !prompter?.repairMode.canPrompt ||
    !process.stdout.isTTY ||
    prompter.repairMode.shouldRepair ||
    prompter.repairMode.shouldForce ||
    prompter.repairMode.updateInProgress
  ) {
    return false;
  }
  const approved = await prompter.confirmRuntimeRepair({
    message:
      "Load Ubuntu's packaged Bubblewrap AppArmor profile now using sudo? This refreshes APT package lists, downloads (but does not install) apparmor-profiles, installs bubblewrap if missing, and enables only bwrap-userns-restrict for all callers of /usr/bin/bwrap on this host. The repair stops if the host disables unprivileged user namespaces.",
    initialValue: false,
    requiresInteractiveConfirmation: true,
  });
  if (!approved) {
    return false;
  }
  try {
    await installUbuntuBwrapProfile();
  } catch (error) {
    note(
      `Could not apply Ubuntu's Bubblewrap profile: ${error instanceof Error ? error.message : String(error)}`,
      "Sandbox",
    );
    return false;
  }
  return true;
}
