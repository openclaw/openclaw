import fs from "node:fs/promises";
import path from "node:path";
import { sameFileIdentity } from "@openclaw/fs-safe/advanced";
import { decodeMountInfoPath } from "@openclaw/normalization-core/mountinfo-path";
import { execFileUtf8 } from "./exec-file.js";
import {
  createSystemdRuntimePropertyReader,
  readSystemdRuntimeManagerVersion,
  isRootOwnedSystemExecutable,
} from "./systemd-service-account-command.js";

const unavailable = () =>
  new Error(
    "Cannot verify the service's filesystem view. Check that its configured launcher is running and its runtime bind still matches; otherwise update manually as the deployment owner. The package was not changed.",
  );

async function rootMountId(root: string): Promise<string> {
  await using directory = await fs.open(root, "r");
  const info = await fs.readFile(`/proc/self/fdinfo/${directory.fd}`, "utf8");
  const id = /^mnt_id:\s+(\d+)$/m.exec(info)?.[1];
  if (!id) {
    throw unavailable();
  }
  return id;
}

async function sameFile(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([
    fs.stat(a, { bigint: true }),
    fs.stat(b, { bigint: true }),
  ]);
  return sameFileIdentity(left, right);
}

/** A manager reload discards ExecStart's per-command PID. MAINPID= alone is not proof of launch. */
export async function assertSystemdReloadedLauncher(
  read: ReturnType<typeof createSystemdRuntimePropertyReader>,
  unit: string,
  pid: number,
  legacyShared: boolean,
): Promise<void> {
  const stamp = legacyShared
    ? "ExecMainStartTimestampMonotonic"
    : "ExecMainHandoffTimestampMonotonic";
  const [assignedPid, time] = await read(unit, "org.freedesktop.systemd1.Service", {
    ExecMainPID: "u",
    [stamp]: "t",
  });
  if (assignedPid !== pid || typeof time !== "number" || time <= 0) {
    throw unavailable();
  }
  if (legacyShared) {
    // Before v256, a MAINPID= replacement was stamped at assignment, after the unit left inactive.
    // Newer executors can stamp the process birth time instead; require their actual handoff.
    const [leftInactive] = await read(unit, "org.freedesktop.systemd1.Unit", {
      InactiveExitTimestampMonotonic: "t",
    });
    if (typeof leftInactive !== "number" || time >= leftInactive) {
      throw unavailable();
    }
  }
}

/** Linux labels an unlinked executable by its old path; a still-linked namesake is not a witness. */
export async function matchesSystemdRuntimeImage(
  image: string,
  selected: string,
  replaceablePath?: string,
): Promise<boolean> {
  if (await sameFile(image, selected)) {
    return true;
  }
  if (!replaceablePath) {
    return false;
  }
  const old = await fs.stat(image);
  return (
    old.isFile() &&
    old.nlink === 0 &&
    (await fs.readlink(image)) === `${await fs.realpath(replaceablePath)} (deleted)`
  );
}

/** Run the existing probe in the selected launcher's mount view, never a helper's or a guessed PID's. */
export async function withSystemdRuntimeFilesystem<T>(
  params: {
    destination: string;
    unitPath: string;
    launchPid: number;
    executable: string;
    account: string;
    root: string;
    probePath: string;
    entry: string;
    timeoutMs: number;
  },
  probe: (prefix?: string[]) => Promise<T>,
): Promise<T> {
  await using handles = new AsyncDisposableStack();
  const pin = async (file: string) => {
    const handle = handles.use(await fs.open(file, "r"));
    return `/proc/${process.pid}/fd/${handle.fd}`;
  };
  let prefix: string[] | undefined;
  try {
    const read = createSystemdRuntimePropertyReader(params.destination, params.timeoutMs);
    const [pid, cgroup, readOnly, writable, directory, image] = await read(
      params.unitPath,
      "org.freedesktop.systemd1.Service",
      {
        MainPID: "u",
        ControlGroup: "s",
        BindReadOnlyPaths: "a(ssbt)",
        BindPaths: "a(ssbt)",
        RootDirectory: "s",
        RootImage: "s",
      },
    );
    if (
      typeof pid !== "number" ||
      pid < 2 ||
      (params.launchPid !== 0 && pid !== params.launchPid) ||
      typeof cgroup !== "string" ||
      !cgroup.startsWith("/") ||
      directory !== "" ||
      image !== "" ||
      !Array.isArray(readOnly) ||
      !Array.isArray(writable) ||
      writable.length ||
      readOnly.length > 1
    ) {
      throw unavailable();
    }
    const proc = await pin(`/proc/${pid}`);
    const root = await pin(`${proc}/root`);
    const mount = await pin(`${proc}/ns/mnt`);
    const membership = (await fs.readFile(`${proc}/cgroup`, "utf8")).split("\n");
    if (
      !membership.some((line) => line === `0::${cgroup}` || line === `1:name=systemd:${cgroup}`) ||
      !(await sameFile(root, "/")) ||
      !(await sameFile("/proc/1/root", "/")) ||
      !(await sameFile("/proc/self/ns/mnt", "/proc/1/ns/mnt")) ||
      !(await sameFile(`${proc}/ns/user`, "/proc/self/ns/user"))
    ) {
      throw unavailable();
    }
    const separate = !(await sameFile(mount, "/proc/self/ns/mnt"));
    if (params.launchPid === 0) {
      const shared = !separate && readOnly.length === 0;
      const legacyShared = shared && (await readSystemdRuntimeManagerVersion(read)) < 256;
      await assertSystemdReloadedLauncher(read, params.unitPath, pid, legacyShared);
      if (legacyShared) {
        // A bind of the root directory can share its inode, but not its mount ID or submounts.
        const host = await rootMountId("/");
        if (
          (await rootMountId(root)) !== host ||
          (await rootMountId("/proc/1/root")) !== host ||
          !(await matchesSystemdRuntimeImage(`${proc}/exe`, params.executable, params.executable))
        ) {
          throw unavailable();
        }
      }
    }
    if (separate || readOnly.length) {
      // A package bind can pin yesterday's directory across npm's rename. Accept only a
      // read-only file bind of the recorded executable, and compare its current source.
      const mounts = (await fs.readFile(`${proc}/mountinfo`, "utf8"))
        .trimEnd()
        .split("\n")
        .map((line) => {
          const fields = line.split(" ");
          const target = fields[4];
          const options = fields[5];
          if (!target || !options) {
            throw unavailable();
          }
          return {
            target: decodeMountInfoPath(target),
            options: options.split(","),
          };
        });
      const pkg = await fs.realpath(params.root);
      if (
        !separate ||
        !(await sameFile(pkg, root + pkg)) ||
        !(await sameFile(params.probePath, root + params.probePath)) ||
        !path.isAbsolute(params.entry) ||
        !(await sameFile(params.entry, root + params.entry)) ||
        mounts.some(({ target }) => target === pkg || target.startsWith(pkg + "/"))
      ) {
        throw unavailable();
      }
      if (readOnly.length) {
        const binding: unknown = readOnly[0];
        if (
          !Array.isArray(binding) ||
          typeof binding[0] !== "string" ||
          !path.isAbsolute(binding[0]) ||
          binding[1] !== params.executable ||
          !mounts.some(
            ({ target, options }) => target === params.executable && options.includes("ro"),
          ) ||
          !(await sameFile(binding[0], root + params.executable))
        ) {
          throw unavailable();
        }
      } else if (!(await sameFile(params.executable, root + params.executable))) {
        throw unavailable();
      }
      if (
        !(await matchesSystemdRuntimeImage(
          `${proc}/exe`,
          root + params.executable,
          readOnly.length ? undefined : params.executable,
        ))
      ) {
        throw unavailable();
      }
      if (
        !(await isRootOwnedSystemExecutable("/usr/bin/setpriv")) ||
        !(await isRootOwnedSystemExecutable("/usr/bin/nsenter"))
      ) {
        throw unavailable();
      }
      const passwd = await execFileUtf8("/usr/bin/getent", ["passwd", params.account], {
        timeout: 1000,
      });
      const [name, , uid, gid] = passwd.stdout.trimEnd().split(":");
      const status = await fs.readFile(`${proc}/status`, "utf8");
      const ids = (key: string) =>
        status
          .split("\n")
          .find((line) => line.startsWith(key + ":"))
          ?.slice(key.length + 1)
          .trim()
          .split(/\s+/u);
      const groups = ids("Groups");
      if (
        passwd.code !== 0 ||
        name !== params.account ||
        !uid ||
        !gid ||
        !/^[1-9]\d*$/u.test(uid) ||
        !/^[1-9]\d*$/u.test(gid) ||
        Number(uid) >= 0xffffffff ||
        Number(gid) >= 0xffffffff ||
        !ids("Uid")?.every((id) => id === uid) ||
        !ids("Gid")?.every((id) => id === gid) ||
        !groups?.every((id) => !id || id === gid)
      ) {
        throw unavailable();
      }
      // Both tools are loaded on the host with a clean environment. nsenter clears groups
      // and sets the nonzero UID before exec; no service shell, NSS module or loader runs as root.
      prefix = [
        "/usr/bin/setpriv",
        "--no-new-privs",
        "--clear-groups",
        "--securebits=-no_setuid_fixup",
        "/usr/bin/nsenter",
        `--mount=${mount}`,
        `--root=${root}`,
        `--wd=${root}`,
        `--setgid=${gid}`,
        `--setuid=${uid}`,
        "--",
      ];
    }
  } catch {
    throw unavailable();
  }
  return await probe(prefix);
}
