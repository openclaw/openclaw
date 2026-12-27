import fsSync, { type Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isPathInside } from "@openclaw/fs-safe/path";
import { decodeMountInfoPath } from "@openclaw/normalization-core/mountinfo-path";
import { hasErrnoCode, ignoreMissingPath, isMissingPathError } from "../../infra/errno.js";
import { RetiredCheckoutInUseError } from "./removal-errors.js";

export const BTRFS_SUPER_MAGIC = 0x9123683e;
const O_PATH = 0o10000000;

type Mount = {
  id: string;
  parentId: string;
  device: string;
  root: string;
  point: string;
  type: string;
};
type BackingPath = { mount: Mount; path: string };

async function readMounts(task: string): Promise<Mount[]> {
  const info = await fs.readFile(`${task}/mountinfo`, "utf8");
  const mounts: Mount[] = [];
  for (const line of info.split("\n")) {
    const [mount = "", filesystem] = line.split(" - ", 2);
    const [id, parentId, device, root, point] = mount.split(" ", 5);
    const type = filesystem?.split(" ", 1)[0];
    if (id && parentId && device && root && point && type) {
      mounts.push({
        id,
        parentId,
        device,
        root: decodeMountInfoPath(root),
        point: decodeMountInfoPath(point),
        type,
      });
    }
  }
  return mounts;
}

function filesystemPath(mount: Mount | undefined, directory: string): BackingPath | undefined {
  if (!mount || !isPathInside(mount.point, directory)) {
    return undefined;
  }
  return { mount, path: path.join(mount.root, path.relative(mount.point, directory)) };
}

// Only the standalone cleanup worker scans /proc. Keep each task's descriptor
// checks together without a thread pool round trip for every lookup.
function readWorkingDirectory(fd: number): { path: string; mountId: string } {
  const directory = fsSync.readlinkSync(`/proc/self/fd/${fd}`);
  const info = fsSync.readFileSync(`/proc/self/fdinfo/${fd}`, "utf8");
  return {
    path: directory.replace(/ \(deleted\)$/u, ""),
    mountId: /^mnt_id:\s*(\d+)$/mu.exec(info)?.[1] ?? "",
  };
}

function processDisappearedOrPrivate(error: unknown): boolean {
  return (
    isMissingPathError(error) ||
    hasErrnoCode(error, "ESRCH") ||
    hasErrnoCode(error, "EACCES") ||
    hasErrnoCode(error, "EPERM")
  );
}

async function readTaskMounts(task: string): Promise<Mount[]> {
  try {
    return await readMounts(task);
  } catch (error) {
    if (processDisappearedOrPrivate(error) || hasErrnoCode(error, "EINVAL")) {
      return [];
    }
    throw error;
  }
}

function* visibleTasks(): Generator<string> {
  for (const pid of fsSync.readdirSync("/proc")) {
    if (!/^\d+$/u.test(pid)) {
      continue;
    }
    const group = `/proc/${pid}/task`;
    try {
      for (const tid of fsSync.readdirSync(group)) {
        yield `${group}/${tid}`;
      }
    } catch (error) {
      if (!processDisappearedOrPrivate(error)) {
        throw error;
      }
    }
  }
}

export async function inspectIdleRetiredCheckout(
  directory: string,
): Promise<{ path: string; dev: number } | undefined> {
  if (process.platform !== "linux") {
    return undefined;
  }
  const canonical = await fs.realpath(directory).catch(ignoreMissingPath);
  const root = canonical && (await fs.lstat(canonical).catch(ignoreMissingPath));
  if (!canonical || !root) {
    return undefined;
  }
  const checkoutIsBtrfs = (await fs.statfs(canonical)).type === BTRFS_SUPER_MAGIC;
  const subvolume = root.isDirectory() && root.ino === 256 && checkoutIsBtrfs;
  const checkout = await fs.open(canonical, O_PATH).catch(ignoreMissingPath);
  if (!checkout) {
    return undefined;
  }
  let checkoutMountId: string;
  try {
    checkoutMountId = readWorkingDirectory(checkout.fd).mountId;
  } finally {
    await checkout.close();
  }
  const localMountsById = new Map(
    (await readMounts("/proc/self")).map((mount) => [mount.id, mount]),
  );
  const checkoutMount = localMountsById.get(checkoutMountId);
  const checkoutPath = filesystemPath(checkoutMount, canonical);
  const liesInCheckout = (device: string, candidate: string): boolean =>
    checkoutPath !== undefined &&
    device === checkoutPath.mount.device &&
    isPathInside(checkoutPath.path, candidate);
  const localBacking = async (
    displayedPath: string,
    opened: Stats,
  ): Promise<BackingPath | undefined> => {
    if (!path.isAbsolute(displayedPath)) {
      return undefined;
    }
    try {
      const local = await fs.open(displayedPath, O_PATH);
      try {
        const stat = await local.stat();
        if (stat.dev !== opened.dev || stat.ino !== opened.ino) {
          return undefined;
        }
        const resolved = readWorkingDirectory(local.fd);
        return filesystemPath(localMountsById.get(resolved.mountId), resolved.path);
      } finally {
        await local.close();
      }
    } catch (error) {
      if (processDisappearedOrPrivate(error)) {
        return undefined;
      }
      throw error;
    }
  };
  const assertNoMountsInCheckout = (
    mounts: Map<string, Mount>,
    processRoot?: string,
    rootBacking?: BackingPath,
  ): boolean => {
    let hasHiddenParent = false;
    for (const mount of mounts.values()) {
      const parent = mounts.get(mount.parentId);
      hasHiddenParent ||= !parent && mount.point !== "/";
      const backing = filesystemPath(parent, mount.point);
      if (
        isPathInside(canonical, path.join(processRoot ?? "/", mount.point)) ||
        liesInCheckout(mount.device, mount.root) ||
        (backing && liesInCheckout(backing.mount.device, backing.path)) ||
        (!parent &&
          rootBacking &&
          liesInCheckout(rootBacking.mount.device, path.join(rootBacking.path, mount.point)))
      ) {
        throw new RetiredCheckoutInUseError("A filesystem is mounted in the retired checkout");
      }
    }
    return hasHiddenParent;
  };
  assertNoMountsInCheckout(localMountsById, "/");
  const localNamespace = await fs.readlink("/proc/self/ns/mnt");
  const mountsByNamespaceAndRoot = new Map([[`${localNamespace}\0/`, localMountsById]]);
  for (const task of visibleTasks()) {
    const cwdPath = `${task}/cwd`;
    try {
      const cwd = fsSync.readlinkSync(cwdPath);
      if (isPathInside(canonical, cwd.replace(/ \(deleted\)$/u, ""))) {
        throw new RetiredCheckoutInUseError("A local process is using the retired checkout");
      }
      const namespace = fsSync.readlinkSync(`${task}/ns/mnt`);
      const processRoot = fsSync.readlinkSync(`${task}/root`);
      const mountRoot = namespace === localNamespace ? "/" : processRoot;
      const mountKey = `${namespace}\0${mountRoot}`;
      let mountsById = mountsByNamespaceAndRoot.get(mountKey);
      if (!mountsById) {
        const mounts = await readTaskMounts(task);
        mountsById = new Map(mounts.map((mount) => [mount.id, mount]));
        if (assertNoMountsInCheckout(mountsById, mountRoot)) {
          const taskRootPath = `${task}/root`;
          const taskRoot = await fs.stat(taskRootPath);
          const rootBacking = await localBacking(mountRoot, taskRoot);
          if (rootBacking) {
            assertNoMountsInCheckout(mountsById, mountRoot, rootBacking);
          }
          if (
            (!rootBacking || !checkoutPath) &&
            (taskRoot.dev === root.dev ||
              (checkoutIsBtrfs && (await fs.statfs(taskRootPath)).type === BTRFS_SUPER_MAGIC))
          ) {
            throw new RetiredCheckoutInUseError(
              "Cannot resolve a mounted filesystem below a process root on the checkout's filesystem",
            );
          }
        }
        mountsByNamespaceAndRoot.set(mountKey, mountsById);
      }
      const fd = fsSync.openSync(cwdPath, O_PATH);
      try {
        const workingDirectory = readWorkingDirectory(fd);
        const mount = mountsById.get(workingDirectory.mountId);
        if (mount && checkoutMount && mount.type !== checkoutMount.type) {
          continue;
        }
        const cwdStat = fsSync.fstatSync(fd);
        let location = isPathInside(mountRoot, workingDirectory.path)
          ? filesystemPath(mount, path.join("/", path.relative(mountRoot, workingDirectory.path)))
          : undefined;
        location ??= await localBacking(workingDirectory.path, cwdStat);
        if (location && liesInCheckout(location.mount.device, location.path)) {
          throw new RetiredCheckoutInUseError("A local process is using the retired checkout");
        }
        if (
          (!location || !checkoutPath) &&
          checkoutIsBtrfs &&
          (await fs.statfs(`/proc/self/fd/${fd}`)).type === BTRFS_SUPER_MAGIC
        ) {
          throw new RetiredCheckoutInUseError(
            "Cannot rule out a process working directory in a nested checkout subvolume",
          );
        }
        if (cwdStat.dev !== root.dev) {
          continue;
        }
        if (subvolume) {
          throw new RetiredCheckoutInUseError("A local process is using the retired checkout");
        }
        if (!location || !checkoutPath) {
          throw new RetiredCheckoutInUseError(
            "Cannot resolve a process working directory on the retired checkout's filesystem",
          );
        }
      } finally {
        fsSync.closeSync(fd);
      }
    } catch (error) {
      if (!processDisappearedOrPrivate(error)) {
        throw error;
      }
      if (hasErrnoCode(error, "EACCES") || hasErrnoCode(error, "EPERM")) {
        const mounts = await readTaskMounts(task);
        assertNoMountsInCheckout(new Map(mounts.map((mount) => [mount.id, mount])));
      }
    }
  }
  return subvolume ? { path: canonical, dev: root.dev } : undefined;
}
