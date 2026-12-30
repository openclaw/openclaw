import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import { readRegularFileSync } from "@openclaw/fs-safe/advanced";
import { isPathInside } from "@openclaw/fs-safe/path";
import { hasErrnoCode } from "../../infra/errno.js";
import { createHostIoPressureProbe } from "../../infra/host-io-pressure.js";
import { isWorktreePermissionError, RetiredCheckoutInUseError } from "./removal-errors.js";
import { scanRetiredCheckoutBacklog } from "./retired-worktree-backlog.js";
import {
  RETIRED_CHECKOUT_COMPLETE_WITH_PRESSURE,
  RETIRED_CHECKOUT_IN_USE,
  RETIRED_CHECKOUT_PRESSURE,
  RETIRED_CHECKOUT_YIELD,
} from "./retired-worktree-cleanup-contract.js";
import { inspectIdleRetiredCheckout } from "./retired-worktree-process-use.js";

const run = promisify(execFile);
const directory = process.argv[2] ?? "";
try {
  if (!directory) {
    throw new Error("Retired checkout path is required");
  }
  if (process.argv[3] === "backlog") {
    process.stdout.write(JSON.stringify(scanRetiredCheckoutBacklog(directory)));
  } else if (process.argv[3] === "preflight") {
    await inspectIdleRetiredCheckout(directory);
  } else {
    await cleanup();
  }
} catch (error) {
  process.stderr.write(error instanceof Error ? error.message : String(error));
  process.exitCode = error instanceof RetiredCheckoutInUseError ? RETIRED_CHECKOUT_IN_USE : 1;
}

function hasTrustedSubvolumeParents(target: string, uid: number): boolean {
  for (let parent = path.dirname(target); ; parent = path.dirname(parent)) {
    const stat = fs.lstatSync(parent, { throwIfNoEntry: false });
    if (
      !stat?.isDirectory() ||
      (stat.uid !== uid && stat.uid !== 0) ||
      ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0)
    ) {
      return false;
    }
    if (path.dirname(parent) === parent) {
      return true;
    }
  }
}

async function deleteSubvolume(target: string): Promise<void> {
  await run("btrfs", ["subvolume", "delete", "--", target], {
    env: { ...process.env, LC_ALL: "C" },
    maxBuffer: 64 * 1024,
  });
}

async function removeNestedSubvolumes(root: string, dev: number): Promise<boolean> {
  const deadline = performance.now() + 30_000;
  const pending = [root];
  const nested: string[] = [];
  let scanned = 0;
  for (let parent = pending.pop(); parent !== undefined; parent = pending.pop()) {
    if (performance.now() >= deadline) {
      return false;
    }
    if (++scanned % 1_024 === 0) {
      await pause(100);
    }
    for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      const target = path.join(parent, entry.name);
      const stat = fs.lstatSync(target);
      if (stat.dev === dev) {
        pending.push(target);
      } else if (stat.ino === 256) {
        nested.push(target);
      }
    }
  }
  for (const target of nested) {
    await deleteSubvolume(target);
  }
  return nested.length > 0;
}

async function cleanup(): Promise<void> {
  const hasIoPressure = createHostIoPressureProbe(directory, process.argv[3] === "resume");
  let entries = 0;
  let bytes = 0;
  const MAX_ENTRIES = 128;
  const MAX_BYTES = 8 * 1024 * 1024;
  const removalRoot = fs.lstatSync(directory, { throwIfNoEntry: false });
  const canonicalRemovalRoot = removalRoot?.isDirectory() ? fs.realpathSync(directory) : undefined;

  let pressured: boolean;

  async function removeSubvolume(subvolume: { path: string; dev: number }): Promise<boolean> {
    const current = fs.lstatSync(subvolume.path, { throwIfNoEntry: false });
    if (
      !current ||
      current.dev !== subvolume.dev ||
      current.dev !== removalRoot?.dev ||
      current.ino !== removalRoot.ino
    ) {
      throw new Error("Retired checkout filesystem identity mismatch");
    }
    const uid = process.getuid?.();
    if (
      uid === undefined ||
      (current.uid !== uid && current.uid !== 0) ||
      !hasTrustedSubvolumeParents(subvolume.path, uid)
    ) {
      return false;
    }
    for (let retry = true; ; retry = false) {
      try {
        await deleteSubvolume(subvolume.path);
        break;
      } catch (error) {
        const remaining = fs.lstatSync(subvolume.path, { throwIfNoEntry: false });
        if (!remaining) {
          return true;
        }
        if (remaining.dev !== current.dev || remaining.ino !== current.ino) {
          throw error;
        }
        const nestedRemain = error instanceof Error && error.message.includes("not empty");
        if (
          !retry ||
          !nestedRemain ||
          !(await removeNestedSubvolumes(subvolume.path, current.dev).catch(() => false))
        ) {
          return false;
        }
      }
    }
    if (fs.lstatSync(subvolume.path, { throwIfNoEntry: false })) {
      throw new Error("Retired checkout is still present after subvolume deletion");
    }
    return true;
  }

  async function remove(target: string, deadline: number): Promise<boolean> {
    if (performance.now() >= deadline) {
      return false;
    }
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stat) {
      return true;
    }
    let marker: string | undefined;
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
          if (target === directory && child.name === ".git" && child.isFile()) {
            marker = path.join(target, child.name);
            continue;
          }
          if (!(await remove(path.join(target, child.name), deadline))) {
            return false;
          }
        }
      } finally {
        handle.closeSync();
      }
    }
    const pointer = marker
      ? readRegularFileSync({ filePath: marker, maxBytes: 32_768 })
      : undefined;
    const size = stat.isFile() ? stat.size : (pointer?.buffer.length ?? 0);
    const cost = marker ? 2 : 1;
    if (entries && (entries + cost > MAX_ENTRIES || bytes + size > MAX_BYTES)) {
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
      if (marker) {
        fs.unlinkSync(marker);
      }
      try {
        fs.rmdirSync(target);
      } catch (error) {
        if (marker && pointer) {
          fs.writeFileSync(marker, pointer.buffer, { flag: "wx", mode: pointer.stat.mode });
        }
        if (!hasErrnoCode(error, "ENOTEMPTY")) {
          throw error;
        }
        throw new RetiredCheckoutInUseError("Files appeared during retired checkout cleanup");
      }
    } else {
      fs.unlinkSync(target);
    }
    entries += cost;
    bytes += size;
    return true;
  }

  try {
    pressured = await hasIoPressure();
    if (pressured && removalRoot?.ino !== 256) {
      process.exitCode = RETIRED_CHECKOUT_PRESSURE;
      return;
    }
    const subvolume = await inspectIdleRetiredCheckout(directory);
    if (process.platform === "linux") {
      pressured = (await hasIoPressure()) || pressured;
      if (subvolume && (await removeSubvolume(subvolume))) {
        if (pressured || (await hasIoPressure())) {
          process.exitCode = RETIRED_CHECKOUT_COMPLETE_WITH_PRESSURE;
        }
        return;
      }
      if (pressured || (subvolume && (pressured = await hasIoPressure()))) {
        process.exitCode = RETIRED_CHECKOUT_PRESSURE;
        return;
      }
    }
    const deadline = process.platform === "linux" ? performance.now() + 30_000 : Infinity;
    if (!(await remove(directory, deadline))) {
      process.exitCode = pressured ? RETIRED_CHECKOUT_PRESSURE : RETIRED_CHECKOUT_YIELD;
    }
  } catch (error) {
    if (isWorktreePermissionError(error)) {
      throw new Error("Retired checkout permission denied", { cause: error });
    }
    throw error;
  }
}
