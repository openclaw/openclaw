import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setRuntimeTimeoutDefaults } from "../../packages/normalization-core/src/timeout-defaults.js";
import * as processExec from "../process/exec.js";
import { tryReadDiskSpace } from "./disk-space.js";
import { tryReadDiskAvailableWithPurgeable } from "./macos-purgeable-disk.js";

const disk = { availableBytes: 16, totalBytes: 500 };

beforeEach(() => {
  vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
});
afterEach(() => {
  vi.restoreAllMocks();
  setRuntimeTimeoutDefaults(undefined);
});

it.each([
  ["485\n", 485],
  ["900\n", 500],
  ["16\n", undefined],
  ["0\n", undefined],
  ["\n", undefined],
  ["not a number\n", undefined],
])("reads %j as %s", async (stdout, expected) => {
  const exec = vi.spyOn(processExec, "runExec").mockResolvedValue({ stdout, stderr: "" });
  expect(await tryReadDiskAvailableWithPurgeable(os.tmpdir(), disk)).toBe(expected);
  expect(exec).toHaveBeenCalledOnce();
});

it("reads the volume a symlinked directory points to", async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "purgeable-disk-")));
  try {
    const target = path.join(root, "it's the target");
    const link = path.join(root, "link");
    await fs.mkdir(target);
    await fs.symlink(target, link, "junction");
    const exec = vi.spyOn(processExec, "runExec").mockResolvedValue({ stdout: "485", stderr: "" });
    expect(await tryReadDiskAvailableWithPurgeable(link, disk)).toBe(485);
    expect(exec.mock.calls[0]?.[1].at(-1)).toBe(target);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.each([
  [undefined, 3_000],
  [{ "infra.macos-purgeable-disk": 250 }, 250],
  [{ "infra.macos-purgeable-disk": 20_000 }, 20_000],
  [{ "infra.macos-purgeable-disk": 0 }, 3_000],
])("gives up after the configured time (%j)", async (timeouts, timeoutMs) => {
  setRuntimeTimeoutDefaults(timeouts);
  const exec = vi.spyOn(processExec, "runExec").mockResolvedValue({ stdout: "485", stderr: "" });
  await tryReadDiskAvailableWithPurgeable(os.tmpdir(), disk);
  expect(exec.mock.calls[0]?.[2]).toMatchObject({ timeoutMs });
});

it("shares a read that is still running", async () => {
  let complete!: (result: { stdout: string; stderr: string }) => void;
  const exec = vi
    .spyOn(processExec, "runExec")
    .mockReturnValueOnce(
      new Promise((resolve) => {
        complete = resolve;
      }),
    )
    .mockResolvedValue({ stdout: "300", stderr: "" });
  const first = tryReadDiskAvailableWithPurgeable(os.tmpdir(), disk);
  const second = tryReadDiskAvailableWithPurgeable(os.tmpdir(), { ...disk, totalBytes: 400 });
  await vi.waitFor(() => expect(exec).toHaveBeenCalled());
  complete({ stdout: "485", stderr: "" });
  expect(await Promise.all([first, second])).toEqual([485, 400]);
  expect(exec).toHaveBeenCalledOnce();
  expect(await tryReadDiskAvailableWithPurgeable(os.tmpdir(), disk)).toBe(300);
});

it("omits the figure when the read fails", async () => {
  vi.spyOn(processExec, "runExec").mockRejectedValue(new Error("timed out"));
  expect(await tryReadDiskAvailableWithPurgeable("/", disk)).toBeUndefined();
});

it.each(["linux", "win32"] as const)("does not start a process on %s", async (platform) => {
  vi.spyOn(process, "platform", "get").mockReturnValue(platform);
  const exec = vi.spyOn(processExec, "runExec");
  expect(await tryReadDiskAvailableWithPurgeable("/", disk)).toBeUndefined();
  expect(exec).not.toHaveBeenCalled();
});

it.runIf(os.platform() === "darwin")("reads the real volume through Foundation", async () => {
  const space = tryReadDiskSpace(os.homedir());
  const totalBytes = space!.totalBytes!;
  const bytes = await tryReadDiskAvailableWithPurgeable(os.homedir(), {
    availableBytes: 0,
    totalBytes,
  });
  expect(bytes).toBeGreaterThan(0);
  expect(bytes).toBeLessThanOrEqual(totalBytes);
});
