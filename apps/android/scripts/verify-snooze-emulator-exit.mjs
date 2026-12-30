import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const receipt = process.argv[2];
const status = readFileSync(receipt, "utf8");
const serial = /^serial=(emulator-\d+)$/m.exec(status)?.[1];
const pid = /^\s*(\d+)\s+\d+\s+\S+\s+\S+\s+.*\/qemu-system-\S+\s+-avd\s/m.exec(status)?.[1];
if (!serial || !pid) {
  throw new Error("Missing owned emulator serial or QEMU process in capture receipt");
}

const deadline = Number(/^emulator_stop_deadline=(\d+)$/m.exec(status)?.[1]) * 1000;
if (!Number.isSafeInteger(deadline)) {
  throw new Error("Missing acknowledged emulator stop deadline in capture receipt");
}
function run(command, args) {
  const timeout = Math.floor(deadline - Date.now());
  if (timeout <= 0) {
    throw new Error("Emulator teardown exceeded 30 seconds");
  }
  const result = spawnSync(command, args, { encoding: "utf8", timeout });
  if (result.error) {
    throw result.error;
  }
  return result;
}

for (;;) {
  const adb = run("adb", ["devices"]);
  const [header, ...rows] = adb.stdout.trim().split(/\r?\n/);
  if (adb.status !== 0 || header !== "List of devices attached") {
    throw new Error("Could not read the isolated ADB server's transport table");
  }
  const ps = run("ps", ["-p", pid, "-o", "stat="]);
  const state = ps.stdout.trim();
  const gone = ps.status === 1 && !state;
  if (!gone && (ps.status !== 0 || !state)) {
    throw new Error("Could not inspect owned QEMU process");
  }
  console.log(`Teardown: pid=${pid} state=${gone ? "gone" : state} ADB=${JSON.stringify(rows)}`);
  if (rows.some((row) => row.split(/\s+/)[0] !== serial)) {
    throw new Error("Unexpected transport in isolated ADB server");
  }
  if (!rows.length && (gone || state.startsWith("Z"))) {
    break;
  }
  await delay(Math.min(250, Math.max(0, deadline - Date.now())));
}
