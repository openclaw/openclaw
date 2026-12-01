import fs from "node:fs/promises";
import path from "node:path";
import { sameFileIdentity } from "@openclaw/fs-safe/advanced";
import { decodeMountInfoPath } from "@openclaw/normalization-core/mountinfo-path";
import { readSystemdNextLaunchProfile } from "./systemd-next-launch-profile.js";
import { verifyNoopPreCommand, type preStartLoader } from "./systemd-pre-start-loader.js";
import { makeSystemdPrivateTmpPrefix } from "./systemd-private-tmp-probe.js";
import {
  createSystemdRuntimePropertyReader,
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

/** Qualify the configured next start. Only a verified runtime file bind needs a live launcher. */
export async function withSystemdRuntimeFilesystem<T>(
  params: {
    destination: string;
    unitPath: string;
    programArguments: readonly string[];
    preLoader: ReturnType<typeof preStartLoader>;
    executable: string;
    account: string;
    root: string;
    probePath: string;
    entry: string;
    timeoutMs: number;
  },
  probe: (prefix: string[]) => Promise<T>,
): Promise<T> {
  await using handles = new AsyncDisposableStack();
  const pin = async (file: string) => {
    const handle = handles.use(await fs.open(file, "r"));
    return `/proc/${process.pid}/fd/${handle.fd}`;
  };
  let prefix: string[];
  try {
    const read = createSystemdRuntimePropertyReader(params.destination, params.timeoutMs);
    if (
      !(await sameFile("/proc/self/ns/mnt", "/proc/1/ns/mnt")) ||
      !(await sameFile("/proc/self/ns/user", "/proc/1/ns/user")) ||
      !(await sameFile("/proc/1/root", "/")) ||
      (await rootMountId("/proc/1/root")) !== (await rootMountId("/")) ||
      !(await isRootOwnedSystemExecutable("/usr/bin/setpriv"))
    ) {
      throw unavailable();
    }
    const drop = (identity: { name: string; groupName: string }) => [
      "/usr/bin/setpriv",
      "--no-new-privs",
      "--clear-groups",
      "--inh-caps=-all",
      "--ambient-caps=-all",
      "--bounding-set=-all",
      "--securebits=-no_setuid_fixup",
      "--reuid=" + identity.name,
      "--regid=" + identity.groupName,
      "--",
    ];
    const profile = await readSystemdNextLaunchProfile(
      {
        ...params,
        verifyNoopPreStart: (identity, executable) =>
          verifyNoopPreCommand({
            identity,
            executable,
            loader: params.preLoader,
            droppedPrefix: drop(identity),
            timeoutMs: params.timeoutMs,
          }),
      },
      read,
    );
    if (profile.kind !== "verified-live") {
      const credentialDrop = drop(profile);
      const view =
        profile.kind === "private-tmp"
          ? await makeSystemdPrivateTmpPrefix(handles, profile, credentialDrop, params.timeoutMs)
          : [];
      prefix = [...view, ...credentialDrop];
    } else {
      const { pid, cgroup, uid, gid } = profile;
      const proc = await pin(`/proc/${pid}`);
      const root = await pin(`${proc}/root`);
      const mount = await pin(`${proc}/ns/mnt`);
      const membership = (await fs.readFile(`${proc}/cgroup`, "utf8")).split("\n");
      if (
        !membership.some(
          (line) => line === `0::${cgroup}` || line === `1:name=systemd:${cgroup}`,
        ) ||
        !(await sameFile(root, "/")) ||
        !(await sameFile(`${proc}/ns/user`, "/proc/self/ns/user"))
      ) {
        throw unavailable();
      }
      const separate = !(await sameFile(mount, "/proc/self/ns/mnt"));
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
      if (
        !mounts.some(
          ({ target, options }) => target === params.executable && options.includes("ro"),
        ) ||
        !(await sameFile(profile.source, root + params.executable)) ||
        !(await sameFile(`${proc}/exe`, root + params.executable)) ||
        !(await isRootOwnedSystemExecutable("/usr/bin/nsenter"))
      ) {
        throw unavailable();
      }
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
