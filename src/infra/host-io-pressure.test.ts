import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createBtrfsReservationProbe, createHostIoPressureProbe } from "./host-io-pressure.js";

const roots = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

async function kernelFixture(removalRoot?: string) {
  const root = roots.make("host-io-pressure-");
  const volume = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const btrfs = path.join(root, "sys/fs/btrfs");
  const stats = path.join(btrfs, volume, "commit_stats");
  const psi = path.join(root, "proc/pressure/io");
  await fs.mkdir(path.dirname(stats), { recursive: true });
  await fs.mkdir(path.dirname(psi), { recursive: true });
  const open = fs.open.bind(fs);
  const readdir = fs.readdir.bind(fs);
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  vi.spyOn(fs, "open").mockImplementation((target, flags, mode) =>
    open(path.join(root, String(target)), flags, mode),
  );
  vi.spyOn(fs, "readdir").mockImplementation((target, options) =>
    readdir(path.join(root, String(target)), options),
  );
  return {
    root,
    volumeDir: path.dirname(stats),
    probe: createHostIoPressureProbe(removalRoot),
    psi: (some: number, full: number, sustained = 0) =>
      fs.writeFile(
        psi,
        `some avg10=${some} avg60=${sustained} total=42\nfull avg10=${full} total=0\n`,
      ),
    stats: (commits: number, total: number, last: number, current = 0) =>
      fs.writeFile(
        stats,
        `commits ${commits}\nlast_commit_ms ${last}\nmax_commit_ms 15000\ntotal_commit_ms ${total}\ncur_commit_ms ${current}\n`,
      ),
  };
}

it("admits background IO and spikes but brakes sustained host distress", async () => {
  const fixture = await kernelFixture();
  await fixture.stats(100, 5000, 2);
  for (const [some, full, sustained, expected] of [
    [10, 1, 10, false],
    [15, 5, 15, false],
    [35, 30, 20, false],
    [80, 60, 50, true],
    [0.01, 0, 5, false],
  ] as const) {
    await fixture.psi(some, full, sustained);
    expect(await fixture.probe()).toBe(expected);
  }
});

it("brakes when the Gateway's own async IO probe stalls", async () => {
  const fixture = await kernelFixture();
  await fixture.psi(0, 0);
  await fixture.stats(100, 5000, 2);
  vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValueOnce(1500);
  expect(await fixture.probe()).toBe(true);
});

it("uses fresh and in-progress btrfs commits without retaining historical pressure", async () => {
  const fixture = await kernelFixture();
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  await fixture.psi(0, 0);
  await fixture.stats(100, 20000, 8000);
  expect(await fixture.probe()).toBe(true);
  expect(await fixture.probe()).toBe(false);
  clock.mockReturnValue(300_000);
  await fixture.stats(102, 24000, 2);
  expect(await fixture.probe()).toBe(true);
  clock.mockReturnValue(301_000);
  await fixture.stats(103, 24002, 2);
  expect(await fixture.probe()).toBe(false);
  clock.mockReturnValue(311_000);
  await fixture.stats(113, 33271, 2);
  expect(await fixture.probe()).toBe(true);
  expect(await fixture.probe()).toBe(false);
  await fixture.stats(103, 24002, 2, 1500);
  expect(await fixture.probe()).toBe(true);
  await fixture.stats(1, 2, 2);
  expect(await fixture.probe()).toBe(false);
});

it("admits cleanup after repeated backoffs with frequent short btrfs commits", async () => {
  const fixture = await kernelFixture();
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  await fixture.psi(5, 0, 5);
  await fixture.stats(100, 20_000, 1_500);
  expect(await fixture.probe()).toBe(true);
  for (const interval of [1, 2]) {
    clock.mockReturnValue(interval * 300_000);
    await fixture.stats(100 + interval * 45, 20_000 + interval * 21_000, 467);
    expect(await fixture.probe()).toBe(false);
  }
});

it("keeps paced cleanup available without Linux counters", async () => {
  const fixture = await kernelFixture();
  expect(await fixture.probe()).toBe(false);
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  expect(await fixture.probe()).toBe(false);
});

it("retries unavailable mount information but caches confirmed non-Btrfs mounts", async () => {
  const fixture = await kernelFixture();
  const resolve = vi.fn(() => "/state");
  const probe = createBtrfsReservationProbe({ reservationRoot: resolve });
  expect(await probe()).toBe(false);
  await fs.writeFile(path.join(fixture.root, "state"), "");
  vi.spyOn(fs, "readFile")
    .mockRejectedValueOnce(new Error("fdinfo unavailable"))
    .mockResolvedValueOnce("mnt_id: 42\n")
    .mockResolvedValueOnce("42 1 0:99 / /state rw - ext4 . rw\n");
  expect(await probe()).toBe(false);
  expect(await probe()).toBe(false);
  expect(await probe()).toBe(false);
  expect(resolve).toHaveBeenCalledTimes(3);
});

it("defers idle work until metadata reservations on the state volume recover", async () => {
  const fixture = await kernelFixture();
  const device = path.join(fixture.volumeDir, "devices", "disk", "dev");
  const counter = path.join(fixture.volumeDir, "allocation", "metadata", "bytes_may_use");
  await fs.mkdir(path.dirname(device), { recursive: true });
  await fs.mkdir(path.dirname(counter), { recursive: true });
  await fs.writeFile(device, "0:0\n");
  await fs.writeFile(path.join(fixture.root, "state"), "");
  await fixture.psi(20, 0, 30);
  await fixture.stats(1, 1_500, 1_500);
  vi.spyOn(fs, "readFile")
    .mockRejectedValueOnce(new Error("fdinfo unavailable"))
    .mockResolvedValueOnce("mnt_id: 42\n")
    .mockResolvedValueOnce("42 1 0:99 / /state rw - btrfs . rw\n");
  const reservationRoot = vi.fn(() => "/state");
  const probe = createHostIoPressureProbe({ reservationRoot });
  expect(reservationRoot).not.toHaveBeenCalled();
  const sample = async (gib: number) => {
    await fs.writeFile(counter, String(gib * 1024 ** 3));
    return probe();
  };
  expect(await sample(1)).toBe(true);
  await fixture.stats(2, 2_100, 600);
  expect(await sample(1)).toBe(false);
  expect(await sample(40)).toBe(true);
  expect(await sample(30)).toBe(true);
  expect(await sample(19)).toBe(false);

  const metadata = path.dirname(counter);
  const setUsed = (gib: number) =>
    fs.writeFile(path.join(metadata, "bytes_used"), String(gib * 1024 ** 3));
  expect(await sample(38)).toBe(false);
  await fs.writeFile(path.join(metadata, "total_bytes"), String(100 * 1024 ** 3));
  expect(await sample(38)).toBe(false);
  await fs.writeFile(path.join(metadata, "bytes_used"), "invalid");
  expect(await sample(38)).toBe(false);
  await setUsed(101);
  expect(await sample(38)).toBe(false);
  await setUsed(61);
  expect(await sample(38)).toBe(false);
  await setUsed(62);
  expect(await sample(38)).toBe(true);
  expect(await sample(19)).toBe(false);
  await setUsed(66);
  expect(await sample(38)).toBe(true);
  await setUsed(40);
  expect(await sample(38)).toBe(false);
  expect(await sample(40)).toBe(true);
  expect(await sample(20)).toBe(true);
  expect(await sample(19)).toBe(false);
  await setUsed(95);
  expect(await sample(19)).toBe(false);
  expect(reservationRoot).toHaveBeenCalledTimes(2);
});

it("brakes retirement on a fresh 600 ms commit below the reservation watermark", async () => {
  const fixture = await kernelFixture("/retired");
  await fixture.psi(0, 0);
  await fixture.stats(100, 5000, 2);
  expect(await fixture.probe()).toBe(false);
  await fixture.stats(101, 5600, 600);
  expect(await fixture.probe()).toBe(true);
  expect(await fixture.probe()).toBe(false);
});
