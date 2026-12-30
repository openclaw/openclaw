import fs from "node:fs/promises";
import { decodeMountInfoPath } from "@openclaw/normalization-core/mountinfo-path";

const SLOW_COMMIT_MS = 1_000;
const RESERVATION_HIGH = 40 * 1024 ** 3;
const RESERVATION_LOW = 20 * 1024 ** 3;

type ReservationTarget = string | { reservationRoot: () => string };

async function resolveBtrfsMetadataDirectory(
  target: ReservationTarget,
): Promise<string | null | undefined> {
  try {
    const root = typeof target === "string" ? target : target.reservationRoot();
    const directory = await fs.open(root, "r");
    let mountId: string | undefined;
    try {
      mountId = /^mnt_id:\s+(\d+)$/m.exec(
        await fs.readFile(`/proc/self/fdinfo/${directory.fd}`, "utf8"),
      )?.[1];
    } finally {
      await directory.close();
    }
    const fields = (await fs.readFile("/proc/self/mountinfo", "utf8"))
      .split("\n")
      .find((line) => mountId && line.startsWith(`${mountId} `))
      ?.split(" ");
    const boundary = fields?.indexOf("-") ?? -1;
    const source = fields?.[boundary + 2];
    if (boundary < 6 || !source) {
      return undefined;
    }
    if (fields?.[boundary + 1] !== "btrfs") {
      return null;
    }
    const stat = await fs.stat(decodeMountInfoPath(source), { bigint: true });
    const major = ((stat.rdev >> 8n) & 0xfffn) | ((stat.rdev >> 32n) & 0xfffff000n);
    const minor = (stat.rdev & 0xffn) | ((stat.rdev >> 12n) & 0xffffff00n);
    for (const id of await fs.readdir("/sys/fs/btrfs")) {
      if (!/^[\da-f-]{36}$/i.test(id)) {
        continue;
      }
      const base = `/sys/fs/btrfs/${id}`;
      for (const device of await fs.readdir(`${base}/devices`)) {
        if (
          (await readKernelCounter(`${base}/devices/${device}/dev`)).trim() === `${major}:${minor}`
        ) {
          return `${base}/allocation/metadata`;
        }
      }
    }
  } catch {}
  return undefined;
}

async function readKernelCounter(filePath: string): Promise<string> {
  try {
    const file = await fs.open(filePath, "r");
    try {
      const buffer = Buffer.alloc(4096);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      return buffer.toString("utf8", 0, bytesRead);
    } finally {
      await file.close();
    }
  } catch {
    return "";
  }
}

async function reservationsFillMetadata(directory: string, reserved: number): Promise<boolean> {
  const [rawTotal, rawUsed] = await Promise.all([
    readKernelCounter(`${directory}/total_bytes`),
    readKernelCounter(`${directory}/bytes_used`),
  ]);
  const total = Number(rawTotal);
  const used = Number(rawUsed);
  return (
    Number.isSafeInteger(total) &&
    Number.isSafeInteger(used) &&
    used > 0 &&
    used <= total &&
    reserved >= total - used
  );
}

export function createBtrfsReservationProbe(target: ReservationTarget, resume = false) {
  let metadataDirectory =
    process.platform === "linux" && typeof target === "string" && target
      ? resolveBtrfsMetadataDirectory(target)
      : undefined;
  let reservationPressure = resume;
  return async (checkHeadroom = true): Promise<boolean> => {
    if (process.platform !== "linux" || !target) {
      return false;
    }
    metadataDirectory ??= resolveBtrfsMetadataDirectory(target);
    const directory = await metadataDirectory;
    // A failed lookup can recover. Keep a confirmed non-Btrfs mount cached.
    if (directory === undefined) {
      metadataDirectory = undefined;
    }
    if (!directory) {
      return false;
    }
    const reserved = Number(await readKernelCounter(`${directory}/bytes_may_use`));
    reservationPressure = reserved >= (reservationPressure ? RESERVATION_LOW : RESERVATION_HIGH);
    return (
      reservationPressure ||
      (checkHeadroom &&
        reserved >= RESERVATION_LOW &&
        (await reservationsFillMetadata(directory, reserved)))
    );
  };
}

export function createHostIoPressureProbe(
  target?: ReservationTarget,
  resume = false,
): () => Promise<boolean> {
  let previous = new Map<string, { commits: number; totalMs: number }>();
  let previousStarted = 0;
  const retirementRoot = typeof target === "string" ? target : undefined;
  const hasReservations = target && createBtrfsReservationProbe(target, resume);
  const slowCommitMs = retirementRoot ? 500 : SLOW_COMMIT_MS;
  return async () => {
    if (process.platform !== "linux") {
      return false;
    }
    const started = performance.now();
    const psi = await readKernelCounter("/proc/pressure/io");
    let pressured = Number(/^some avg10=[\d.]+ avg60=([\d.]+)/m.exec(psi)?.[1]) >= 50;
    if (hasReservations && (await hasReservations(!pressured))) {
      pressured = true;
    }
    const next = new Map<string, { commits: number; totalMs: number }>();
    const filesystems = await fs.readdir("/sys/fs/btrfs").catch(() => []);
    for (const id of filesystems) {
      if (!/^[\da-f-]{36}$/i.test(id)) {
        continue;
      }
      const stats = await readKernelCounter(`/sys/fs/btrfs/${id}/commit_stats`);
      const value = (key: string) => Number(new RegExp(`^${key} (\\d+)$`, "m").exec(stats)?.[1]);
      const commits = value("commits");
      const totalMs = value("total_commit_ms");
      if (!Number.isFinite(commits) || !Number.isFinite(totalMs)) {
        continue;
      }
      const before = previous.get(id);
      const fresh = !before || commits !== before.commits || totalMs !== before.totalMs;
      pressured ||= value("cur_commit_ms") >= slowCommitMs;
      if (!pressured && fresh && (before || !retirementRoot)) {
        const lastCommitMs = value("last_commit_ms");
        pressured = lastCommitMs >= slowCommitMs;
        if (before && commits > before.commits && totalMs >= before.totalMs) {
          const commitMs = totalMs - before.totalMs;
          const earlierCommits = commits - before.commits - 1;
          pressured ||=
            commitMs >= Math.max(slowCommitMs, (started - previousStarted) / 2) ||
            (earlierCommits > 0 && commitMs - lastCommitMs >= earlierCommits * slowCommitMs);
        }
      }
      next.set(id, { commits, totalMs });
    }
    previous = next;
    previousStarted = started;
    return pressured || performance.now() - started >= SLOW_COMMIT_MS;
  };
}
