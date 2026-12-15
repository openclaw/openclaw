import fs from "node:fs";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { isPathInside } from "@openclaw/fs-safe/path";
import { createHostIoPressureProbe } from "../../infra/host-io-pressure.js";
import { isWorktreePermissionError } from "./removal-errors.js";
import { scanRetiredCheckoutBacklog } from "./retired-worktree-backlog.js";
import {
  RETIRED_CHECKOUT_PRESSURE,
  RETIRED_CHECKOUT_YIELD,
} from "./retired-worktree-cleanup-contract.js";

const directory = process.argv[2] ?? "";
if (!directory) {
  throw new Error("Retired checkout path is required");
}

if (process.argv[3] === "backlog") {
  process.stdout.write(JSON.stringify(scanRetiredCheckoutBacklog(directory)));
} else {
  await cleanup();
}

async function cleanup(): Promise<void> {
  const deadline = process.platform === "linux" ? performance.now() + 30_000 : Infinity;
  const hasIoPressure = createHostIoPressureProbe(directory, process.argv[3] === "resume");
  let entries = 0;
  let bytes = 0;
  const MAX_ENTRIES = 128;
  const MAX_BYTES = 8 * 1024 * 1024;
  const removalRoot = fs.lstatSync(directory, { throwIfNoEntry: false });
  const canonicalRemovalRoot = removalRoot?.isDirectory() ? fs.realpathSync(directory) : undefined;

  let pressured: boolean;

  async function remove(target: string): Promise<boolean> {
    if (performance.now() >= deadline) {
      return false;
    }
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stat) {
      return true;
    }
    if (stat.isDirectory()) {
      if ((stat.mode & 0o200) === 0 && stat.uid === process.getuid?.()) {
        const fd = fs.openSync(
          target,
          fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
        );
        try {
          const opened = fs.fstatSync(fd);
          const currentRoot = fs.lstatSync(directory, { throwIfNoEntry: false });
          if (
            !canonicalRemovalRoot ||
            currentRoot?.dev !== removalRoot?.dev ||
            currentRoot?.ino !== removalRoot?.ino ||
            !isPathInside(canonicalRemovalRoot, fs.realpathSync(target)) ||
            opened.uid !== stat.uid ||
            opened.dev !== stat.dev ||
            opened.ino !== stat.ino
          ) {
            throw new Error(
              `Retired checkout directory changed during permission repair: ${target}`,
            );
          }
          fs.fchmodSync(fd, opened.mode | 0o200);
        } finally {
          fs.closeSync(fd);
        }
      }
      const handle = fs.opendirSync(target);
      try {
        let child;
        while ((child = handle.readSync())) {
          if (!(await remove(path.join(target, child.name)))) {
            return false;
          }
        }
      } finally {
        handle.closeSync();
      }
    }
    const size = stat.isFile() ? stat.size : 0;
    if (entries && (entries >= MAX_ENTRIES || bytes + size > MAX_BYTES)) {
      await pause(100);
      if ((pressured = await hasIoPressure())) {
        return false;
      }
      entries = 0;
      bytes = 0;
    }
    if (performance.now() >= deadline) {
      return false;
    }
    if (stat.isDirectory()) {
      fs.rmdirSync(target);
    } else {
      fs.unlinkSync(target);
    }
    entries++;
    bytes += size;
    return true;
  }

  try {
    if ((pressured = await hasIoPressure()) || !(await remove(directory))) {
      process.exitCode = pressured ? RETIRED_CHECKOUT_PRESSURE : RETIRED_CHECKOUT_YIELD;
    }
  } catch (error) {
    if (isWorktreePermissionError(error)) {
      throw new Error("Retired checkout permission denied", { cause: error });
    }
    throw error;
  }
}
