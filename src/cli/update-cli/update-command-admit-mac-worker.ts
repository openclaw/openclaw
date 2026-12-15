import { existsSync } from "node:fs";
import { runExec } from "../../process/exec.js";

export async function findMacAppStateReader(stateDatabase: string): Promise<number | undefined> {
  const index = `${stateDatabase}-shm`;
  if (process.platform !== "darwin" || !existsSync(index)) {
    return undefined;
  }
  try {
    const workers = await runExec("/usr/bin/pgrep", ["-f", "^openclaw-node-worker( |$)"]);
    const pids = workers.stdout.trim().split(/\s+/u);
    if (!pids.every((pid) => /^\d+$/u.test(pid))) {
      return undefined;
    }
    const files = await runExec("/usr/sbin/lsof", [
      "-nP",
      "-a",
      "-p",
      pids.join(","),
      "-d",
      "txt,mem",
      "-Fp",
      "--",
      index,
    ]);
    const holder = files.stdout
      .split("\n")
      .find((line) => line.startsWith("p") && pids.includes(line.slice(1)));
    if (holder) {
      return Number(holder.slice(1));
    }
  } catch {}
  return undefined;
}
