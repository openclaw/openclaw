import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createBackupScratchDirectory, finishBackupScratch } from "../infra/backup-scratch.js";
import * as fsSafe from "../infra/fs-safe.js";
import { noteBackupScratchHealth } from "./doctor-backup-scratch.js";

const mocks = vi.hoisted(() => ({ note: vi.fn(), directories: vi.fn<() => Promise<string[]>>() }));
vi.mock("../../packages/terminal-core/src/note.js", () => ({ note: mocks.note }));
vi.mock("../state/backup-run-records.js", () => ({
  readBackupArchiveDirectories: mocks.directories,
}));
const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("reports without mutation and fixes abandoned scratch at recorded archive locations", async () => {
  const root = dirs.make("doctor-backup-scratch-");
  const fallback = path.join(root, "archive-parent");
  await fs.mkdir(fallback);
  vi.spyOn(os, "tmpdir").mockReturnValue(root);
  mocks.directories.mockResolvedValue([fallback]);
  const stale = await createBackupScratchDirectory(fallback);
  const live = await createBackupScratchDirectory(root);
  stale.release();
  const token = path.join(stale.directory, "owner.sqlite");
  const before = await fs.stat(token);
  try {
    await noteBackupScratchHealth({}, false);
    expect((await fs.stat(token)).mtimeMs).toBe(before.mtimeMs);
    expect(mocks.note).toHaveBeenCalledWith(
      expect.stringContaining(stale.directory),
      "Backup scratch",
    );
    expect(mocks.note).toHaveBeenCalledWith(
      expect.stringContaining("`openclaw doctor --fix`"),
      "Backup scratch",
    );
    mocks.note.mockClear();
    const reclaimed = path.join(root, "openclaw-backup-retired-Gone01");
    await fs.mkdir(reclaimed);
    const createRoot = fsSafe.root;
    vi.spyOn(fsSafe, "root").mockImplementation(async (...args) => {
      if (args[0] === reclaimed) {
        await fs.rmdir(reclaimed);
      }
      return createRoot(...args);
    });
    await noteBackupScratchHealth({}, true);
    await expect(fs.stat(stale.directory)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(live.directory)).resolves.toBeDefined();
    expect(mocks.note).toHaveBeenCalledWith(
      expect.stringContaining(`Removed abandoned backup scratch: ${stale.directory}`),
      "Backup scratch",
    );
    expect(mocks.note).toHaveBeenCalledWith(
      expect.stringContaining(`Kept active backup scratch: ${live.directory}`),
      "Backup scratch",
    );
    expect(mocks.note).toHaveBeenCalledWith(
      expect.stringContaining(`Backup scratch already reclaimed: ${reclaimed}`),
      "Backup scratch",
    );
  } finally {
    await expect(finishBackupScratch(live)).resolves.toBeUndefined();
  }
  mocks.note.mockClear();
  await noteBackupScratchHealth({}, true);
  expect(mocks.note).not.toHaveBeenCalled();
});

it("keeps the selected profile in the repair hint", async () => {
  const root = dirs.make("doctor-backup-scratch-profile-");
  await fs.mkdir(path.join(root, "archive-parent"));
  vi.spyOn(os, "tmpdir").mockReturnValue(root);
  mocks.directories.mockResolvedValue([path.join(root, "archive-parent")]);
  const scratch = await createBackupScratchDirectory(root);
  try {
    await noteBackupScratchHealth({ OPENCLAW_PROFILE: "work" }, false);
    expect(mocks.note).toHaveBeenCalledWith(
      expect.stringContaining("`openclaw --profile work doctor --fix`"),
      "Backup scratch",
    );
  } finally {
    await finishBackupScratch(scratch);
  }
});

it.runIf(process.platform === "darwin")(
  "checks only temporary scratch during updates and skips a stalled backup folder in Doctor",
  async () => {
    const root = dirs.make("doctor-backup-stall-");
    vi.spyOn(os, "tmpdir").mockReturnValue(root);
    const blocked = path.join(root, "Downloads");
    const readable = path.join(root, "archives");
    const scratch = "openclaw-backup-retired-Abc123";
    for (const folder of [root, blocked, readable]) {
      await fs.mkdir(path.join(folder, scratch), { recursive: true });
    }
    mocks.directories.mockResolvedValue([blocked, readable]);
    await noteBackupScratchHealth({ OPENCLAW_UPDATE_IN_PROGRESS: "1" }, true);
    await expect(fs.stat(path.join(root, scratch))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(path.join(readable, scratch))).resolves.toBeDefined();

    const preload = path.join(root, "stall.cjs");
    await fs.writeFile(
      preload,
      `if (process.argv.at(-1) === ${JSON.stringify(blocked)}) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);`,
    );
    vi.stubEnv("NODE_OPTIONS", `--require=${JSON.stringify(preload)}`);
    await noteBackupScratchHealth({ OPENCLAW_TIMEOUTS: '{"doctor.backup-folder":1500}' }, true);
    expect(mocks.note).toHaveBeenCalledWith(
      expect.stringContaining(`${blocked}: The folder took too long`),
      "Backup scratch",
    );
    await expect(fs.stat(path.join(blocked, scratch))).resolves.toBeDefined();
    await expect(fs.stat(path.join(readable, scratch))).rejects.toMatchObject({ code: "ENOENT" });
  },
);
