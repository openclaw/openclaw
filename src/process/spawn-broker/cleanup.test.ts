import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { isPidDefinitelyDead } from "../../shared/pid-alive.js";
import { isBrokerChildGroupAlive } from "./cleanup.js";
import { createSpawnBrokerHost } from "./host.js";
import { supportsSpawnBrokerCommandTransport } from "./pipe.js";

const skipBrokerTests = !supportsSpawnBrokerCommandTransport();

describe.skipIf(skipBrokerTests)("spawn broker joined shutdown", () => {
  it("retains child cleanup until a stopped broker resumes its shutdown", async () => {
    const host = createSpawnBrokerHost();
    let childPid: number | undefined;
    let stopped = false;
    try {
      await host.ready();
      const child = host.spawn(
        process.execPath,
        [
          "-e",
          "process.on('SIGTERM',()=>{});process.stdout.write('ready');setInterval(()=>{},1000)",
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      await child.ready();
      childPid = child.pid;
      expect(String((await once(child.stdout!, "data"))[0])).toBe("ready");
      // The broker cannot process disconnect or perform its own graceful cleanup.
      process.kill(host.pid!, "SIGSTOP");
      const closing = host.close();
      expect(isPidDefinitelyDead(host.pid!)).toBe(false);
      // A paused owner cannot settle native work. Resume it instead of treating
      // a watchdog kill as proof that its cleanup ran.
      process.kill(host.pid!, "SIGCONT");
      await closing;
      stopped = isPidDefinitelyDead(childPid!);
      expect(stopped).toBe(true);
      expect(isPidDefinitelyDead(host.pid!)).toBe(true);
    } finally {
      if (host.pid && !isPidDefinitelyDead(host.pid)) {
        process.kill(host.pid, "SIGCONT");
      }
      if (!stopped && childPid) {
        try {
          process.kill(childPid, "SIGKILL");
        } catch {}
      }
      await host.close();
    }
  }, 15_000);
});

describe.runIf(process.platform === "linux")("retained broker group custody", () => {
  it("releases a group once only zombies remain in it", async () => {
    // The group leader exits but `sleep 30` (its parent after exec) never reaps it, as under a
    // non-reaping PID 1. Its backgrounded member keeps the group alive until killed.
    const parent = spawn(
      "/bin/sh",
      ["-c", 'setsid /bin/sh -c "sleep 30 & echo \\$!; exit 0" & exec sleep 30'],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    const state = (pid: number) => readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.[0];
    try {
      const member = Number(String((await once(parent.stdout!, "data"))[0]).trim());
      const leader = Number(readFileSync(`/proc/${member}/stat`, "utf8").split(" ")[4]);
      await vi.waitFor(() => expect(state(leader)).toBe("Z"));
      const identity = { pid: leader, startedAt: null, isLeaderAlive: () => false };
      expect(isBrokerChildGroupAlive(identity)).toBe(true);
      process.kill(member, "SIGKILL");
      await vi.waitFor(() => expect(isPidDefinitelyDead(member)).toBe(true));
      expect(isBrokerChildGroupAlive(identity)).toBe(false);
    } finally {
      parent.kill("SIGKILL");
    }
  });
});
