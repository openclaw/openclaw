import fs from "node:fs/promises";
import path from "node:path";
import { tempWorkspace } from "@openclaw/fs-safe/temp";
import { extractErrorCode } from "../infra/errors.js";
import { runCommandBuffered } from "../process/exec.js";
import { isRootOwnedSystemExecutable } from "./systemd-service-account-command.js";

// Only fixed host executables and manager-owned mountpoints are used before setpriv.
// No unit commands, loader environment, or running service namespace enter this setup.
const setup = [
  'mount_at() { /usr/bin/mount --internal-only --no-mtab "$@"; }',
  'readonly_at() { mount_at --bind "$1" "$2" && mount_at -o "remount,bind,ro$3" "$2"; }',
  'mount_at --bind "$1" /tmp',
  'mount_at --bind "$2" /var/tmp',
  "if [ -d /run/credentials ]; then readonly_at /run/systemd/inaccessible/dir /run/credentials ,nodev,nosuid,noexec; fi",
  'if [ -n "$3" ]; then readonly_at "$3" /run/systemd/incoming ""; fi',
  'if [ "$4" = yes ]; then for p in /run/systemd/journal/socket /run/systemd/journal/stdout /run/systemd/journal/dev-log; do if [ -S "$p" ]; then readonly_at "$p" "$p" ,nodev,nosuid,noexec; fi; done; fi',
  'shift 4; exec "$@"',
].join("\n");

export async function makeSystemdPrivateTmpPrefix(
  lifetime: AsyncDisposableStack,
  profile: { unitName: string; bindLogSockets: boolean; version: number },
  droppedPrefix: string[],
  timeoutMs: number,
): Promise<string[]> {
  const unavailable = () =>
    new Error("Cannot reproduce the system manager's private temporary directories.");
  const manager = await fs.readFile("/proc/1/status", "utf8");
  let prop = path.join("/run/systemd/propagate", profile.unitName);
  // systemd creates the per-unit propagation source after unshare succeeds. Never use
  // a live service PID (even if the last start used different settings). This narrow
  // mode needs mount-capable PID 1, ordinary backing and no custom filesystem labels.
  const caps = /^CapEff:\s+([a-f\d]+)$/imu.exec(manager)?.[1];
  if (
    !caps ||
    !(BigInt("0x" + caps) & (1n << 21n)) ||
    (await fs.readFile("/proc/self/mountinfo", "utf8"))
      .split("\n")
      .some((line) => line.split(" - ")[0]?.includes(" unbindable")) ||
    (await fs.access("/sys/fs/selinux/enforce").then(
      () => true,
      (e: unknown) => extractErrorCode(e) !== "ENOENT",
    ))
  ) {
    throw unavailable();
  }
  for (const file of ["/usr/bin/unshare", "/usr/bin/mount", "/bin/sh"]) {
    if (!(await isRootOwnedSystemExecutable(file))) {
      throw unavailable();
    }
  }
  // v259 exec-invoke.c selects the fd-based mount API using mount_new_api_supported().
  // On that path systemd neither creates a propagation source nor overlays incoming.
  // Exercise its null-argument syscall as the service UID; don't infer support from
  // absent directories or borrow a previous process's namespace.
  if (profile.version >= 259) {
    const status = await fs.readFile("/proc/self/status", "utf8");
    if (
      ![manager, status].every((text) => /^Seccomp:\s+0$/mu.test(text)) ||
      (await fs.readFile("/proc/1/attr/current", "utf8")).trim() !== "unconfined"
    ) {
      throw unavailable();
    }
    const check =
      "import ctypes, errno, sys; c=ctypes.CDLL(None,use_errno=True); r=c.mount_setattr(-9,None,0,None,0); e=ctypes.get_errno(); sys.exit(0 if r==-1 and e in (errno.EPERM,errno.EBADF,errno.EINVAL,errno.EFAULT) else 2 if r==-1 and e in (errno.ENOSYS,errno.EOPNOTSUPP) else 1)";
    const result = await runCommandBuffered(
      [...droppedPrefix, "/usr/bin/python3", "-IBS", "-c", check],
      { baseEnv: {}, cwd: "/", timeoutMs, discardOutput: { stdout: true, stderr: true } },
    );
    if (result.termination !== "exit" || result.error || (result.code !== 0 && result.code !== 2)) {
      throw unavailable();
    }
    if (result.code === 0) {
      prop = "";
    }
  }
  for (const dir of ["/run", "/run/systemd", ...(prop ? ["/run/systemd/incoming"] : [])]) {
    const s = await fs.lstat(dir);
    if (!s.isDirectory() || s.uid !== 0 || s.mode & 0o022 || (await fs.realpath(dir)) !== dir) {
      throw unavailable();
    }
  }
  if (prop) {
    for (const dir of [path.dirname(prop), prop]) {
      const info = await fs.lstat(dir).catch((error: unknown) => {
        if (extractErrorCode(error) !== "ENOENT") {
          throw error;
        }
        return null;
      });
      if (!info) {
        // A newly loaded PrivateTmp setting need not have a running private instance.
        // PID 1 would create an empty root-only propagation source at its next start.
        prop = await fs.mkdtemp("/run/.openclaw-propagate-");
        const scratch = prop;
        lifetime.defer(() => fs.rmdir(scratch));
        await fs.chmod(scratch, 0o600);
        break;
      }
      if (
        !info.isDirectory() ||
        info.uid !== 0 ||
        info.mode & 0o022 ||
        (dir === prop && (info.mode & 0o077 || (await fs.readdir(dir)).length))
      ) {
        throw unavailable();
      }
    }
  }
  const creds = await fs.lstat("/run/credentials").catch((e: unknown) => {
    if (extractErrorCode(e) !== "ENOENT") {
      throw e;
    }
    return null;
  });
  if (creds) {
    const mask = await fs.lstat("/run/systemd/inaccessible/dir");
    if (
      !creds.isDirectory() ||
      creds.uid !== 0 ||
      !mask.isDirectory() ||
      mask.uid !== 0 ||
      mask.mode & 0o777
    ) {
      throw unavailable();
    }
  }
  const dirs: string[] = [];
  for (const base of ["/tmp", "/var/tmp"]) {
    const s = await fs.lstat(base);
    if (
      (await fs.realpath(base)) !== base ||
      !s.isDirectory() ||
      s.uid !== 0 ||
      (s.mode & 0o1777) !== 0o1777
    ) {
      throw unavailable();
    }
    const outer = await fs.mkdtemp(path.join(base, ".openclaw-runtime-"));
    lifetime.defer(() => fs.rmdir(outer));
    const owned = await tempWorkspace({
      rootDir: outer,
      prefix: "private-",
      cleanupSafety: "require-bounded",
    });
    lifetime.defer(async () => {
      const result = await owned.cleanup();
      if (result !== "removed" && result !== "missing") {
        throw unavailable();
      }
    });
    const inner = owned.path("tmp");
    await fs.mkdir(inner);
    await fs.chmod(inner, 0o1777);
    dirs.push(inner);
  }
  return [
    "/usr/bin/unshare",
    "--mount",
    "--propagation",
    "slave",
    "--",
    "/bin/sh",
    "-ec",
    setup,
    "openclaw-runtime",
    ...dirs,
    prop,
    profile.bindLogSockets ? "yes" : "no",
  ];
}
