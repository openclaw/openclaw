import type { ChildProcess } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import fs from "node:fs";
import path from "node:path";
import { isMainThread } from "node:worker_threads";
import type { CommandFixture } from "../helpers/command-fixture.js";

export function windowsDeclarationTiming(command: CommandFixture, name: string) {
  if (process.platform !== "win32") {
    return undefined;
  }
  // Outside the compiler inputs, so recording a cache hit cannot itself cause a miss.
  const log = path.join(command.createTempDir("declaration-timing-"), "child-timings");
  const preload = new URL(import.meta.url);
  preload.searchParams.set("timings", log);
  const diagnostics = command.enableDiagnostics(name, () =>
    fs.existsSync(log) ? fs.readFileSync(log, "utf8").trimEnd().split("\n") : [],
  );
  diagnostics.stage("fixture");
  return {
    ...diagnostics,
    preload: preload.href,
    env: { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${preload.href}` },
  };
}

// The test worker imports this helper without a destination; only the selected children record.
const log = new URL(import.meta.url).searchParams.get("timings");
export function mark(event: string, pid = process.pid, code?: number | null) {
  if (log) {
    fs.appendFileSync(
      log,
      `${Date.now()} ${event} pid=${pid}${code === undefined ? "" : ` code=${code}`}\n`,
    );
  }
}

if (log) {
  const role = process.argv[1]?.endsWith("write-plugin-sdk-entry-dts.ts")
    ? "writer"
    : !process.argv[1] && "ambient-module";
  if (role && isMainThread) {
    mark(role + " start");
    process.once("exit", (code) => mark(role + " exit", process.pid, code));
  }
  subscribe("child_process", (message) => {
    const { process: child } = message as { process: ChildProcess };
    child.once("spawn", () => {
      const mode = ["--showConfig", "--listFiles"].find((arg) => child.spawnargs.includes(arg));
      if (mode) {
        mark(`tsgo ${mode} spawn`, child.pid);
        child.once("exit", (code) => mark(`tsgo ${mode} exit`, child.pid, code));
      }
    });
  });
}
