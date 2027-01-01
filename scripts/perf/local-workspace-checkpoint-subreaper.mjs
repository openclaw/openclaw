#!/usr/bin/env node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { acquireLinuxChildSubreaper } from "../../src/process/supervisor/linux-child-subreaper.ts";

async function main([program, ...args]) {
  if (!program) {
    throw new Error("Expected the measurement command");
  }
  const owner = acquireLinuxChildSubreaper();
  const child = spawn(program, args, { detached: true, stdio: "inherit" });
  if (child.pid) {
    owner.retainSpawnedChild(child.pid, child);
  }
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      if (child.exitCode === null && child.signalCode === null && child.pid) {
        try {
          process.kill(-child.pid, signal);
        } catch (error) {
          if (error.code !== "ESRCH") {
            throw error;
          }
        }
      }
    });
  }
  const [code, signal] = await once(child, "exit");
  while (!owner.drain()) {
    await sleep(10);
  }
  return code ?? 128 + constants.signals[signal];
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
if (process.exitCode) {
  console.error("[local-workspace-checkpoint-subreaper] FAILED (exit " + process.exitCode + ")");
}
