import fs from "node:fs/promises";
import path from "node:path";
import { sameFileIdentity } from "@openclaw/fs-safe/advanced";
import { decodeMountInfoPath } from "@openclaw/normalization-core/mountinfo-path";
import { extractErrorCode } from "../infra/errors.js";
import {
  readSystemdNextLaunchProfile,
  systemdNeedsIncomingMount,
} from "./systemd-next-launch-profile.js";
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

// Mount IDs and peer-group numbers change on a namespace clone. Filesystem, root,
// mountpoint and effective VFS/superblock flags must not. Reject stacked/idmapped
// mounts rather than guessing which layer or ID map a future lookup will see.
function readMountLayout(text: string) {
  const layout = new Map<string, { root: string; backing: string; flags: string[] }>();
  for (const line of text.trimEnd().split("\n")) {
    const [left, right] = line.split(" - ");
    const fields = left?.split(" ");
    if (!fields?.[2] || !fields[3] || !fields[4] || !fields[5] || !right) {
      throw unavailable();
    }
    const target = decodeMountInfoPath(fields[4]);
    const flags = fields[5].split(",");
    if (layout.has(target) || fields.includes("unbindable") || flags.includes("idmapped")) {
      throw unavailable();
    }
    layout.set(target, {
      root: decodeMountInfoPath(fields[3]),
      backing: fields[2] + " " + right,
      flags,
    });
  }
  if (!layout.has("/")) {
    throw unavailable();
  }
  return layout;
}

type ExpectedBind = { target: string; source: string; flags: string[] };

/** Compare the entire graph, not just mounts below the package: a stale libc or SQLite bind can be anywhere. */
export function assertSystemdBindMountLayout(
  host: string,
  live: string,
  binds: ExpectedBind[],
): void {
  const originals = readMountLayout(host);
  const expected = new Map(originals);
  for (const { target, source, flags } of binds) {
    let parent = source;
    while (!originals.has(parent)) {
      parent = path.dirname(parent);
    }
    const mount = originals.get(parent)!;
    for (const name of expected.keys()) {
      if (name.startsWith(target + "/")) {
        expected.delete(name);
      }
    }
    expected.set(target, {
      root: path.join(mount.root, path.relative(parent, source)),
      backing: mount.backing,
      flags: [...new Set([...mount.flags.filter((flag) => flag !== "rw"), "ro", ...flags])],
    });
  }
  const actual = readMountLayout(live);
  if (actual.size !== expected.size) {
    throw unavailable();
  }
  for (const [target, mount] of expected) {
    const seen = actual.get(target);
    if (
      !seen ||
      seen.root !== mount.root ||
      seen.backing !== mount.backing ||
      seen.flags.toSorted().join(",") !== mount.flags.toSorted().join(",")
    ) {
      throw unavailable();
    }
  }
}

async function verifyReloadedBindLayout(
  profile: { version: number; source: string; unitName: string; bindLogSockets: boolean },
  root: string,
  live: string,
  executable: string,
  dropped: string[],
  timeoutMs: number,
) {
  const binds: ExpectedBind[] = [{ target: executable, source: profile.source, flags: [] }];
  const optional = async (p: string) =>
    fs.lstat(p).catch((cause: unknown) => {
      if (extractErrorCode(cause) !== "ENOENT") {
        throw cause;
      }
      return null;
    });
  if (await optional("/run/credentials")) {
    binds.push({
      target: "/run/credentials",
      source: "/run/systemd/inaccessible/dir",
      flags: ["noexec"],
    });
  }
  if (profile.bindLogSockets) {
    for (const name of ["socket", "stdout", "dev-log"]) {
      const target = "/run/systemd/journal/" + name;
      if ((await optional(target))?.isSocket()) {
        binds.push({ target, source: target, flags: ["nosuid", "nodev", "noexec"] });
      }
    }
  }
  if (await systemdNeedsIncomingMount(profile.version, dropped, timeoutMs)) {
    binds.push({
      target: "/run/systemd/incoming",
      source: "/run/systemd/propagate/" + profile.unitName,
      flags: [],
    });
  }
  for (const bind of binds) {
    bind.source = await fs.realpath(bind.source);
    if (!(await sameFile(bind.source, root + bind.target))) {
      throw unavailable();
    }
  }
  assertSystemdBindMountLayout(await fs.readFile("/proc/self/mountinfo", "utf8"), live, binds);
}

/** Use the authenticated direct launch, or prove the configured view independently after reload. */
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
    const drop = (identity: { name: string; groupName: string }, groups = "--clear-groups") => [
      "/usr/bin/setpriv",
      "--no-new-privs",
      groups,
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
    if (profile.kind === "shared" || profile.kind === "private-tmp") {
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
        ((separate || profile.source) && !groups?.every((id) => !id || id === gid))
      ) {
        throw unavailable();
      }
      if (!separate && !profile.source && profile.kind === "direct") {
        // Use the service login's supplementary groups on the shared host view, as
        // before. No process from a service-created mount namespace runs as root.
        if ((await rootMountId(root)) !== (await rootMountId("/"))) {
          throw unavailable();
        }
        prefix = drop(profile, "--init-groups");
      } else {
        // A package bind can pin yesterday's directory across npm's rename. Accept only a
        // read-only file bind of the recorded executable, and compare its current source.
        const mountinfo = await fs.readFile(`${proc}/mountinfo`, "utf8");
        const mounts = mountinfo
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
          (profile.source &&
            !mounts.some(
              ({ target, options }) => target === params.executable && options.includes("ro"),
            )) ||
          !(await sameFile(profile.source ?? params.executable, root + params.executable)) ||
          (!(await sameFile(`${proc}/exe`, root + params.executable)) &&
            (profile.source ||
              (await fs.stat(`${proc}/exe`)).nlink !== 0 ||
              (await fs.readlink(`${proc}/exe`)) !==
                `${await fs.realpath(params.executable)} (deleted)`)) ||
          !(await isRootOwnedSystemExecutable("/usr/bin/nsenter"))
        ) {
          throw unavailable();
        }
        if (profile.kind === "verified-live") {
          await verifyReloadedBindLayout(
            profile,
            root,
            mountinfo,
            params.executable,
            drop(profile),
            params.timeoutMs,
          );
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
    }
  } catch {
    throw unavailable();
  }
  return await probe(prefix);
}
