import { spawn, type ChildProcess } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeOwnedStdioProcess, type OwnedStdioProcess } from "./owned-stdio.js";

const children: ChildProcess[] = [];
beforeEach(() => {
  children.length = 0;
});
afterEach(() => {
  for (const child of children) {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {}
  }
});

const groupAlive = (pid: number): boolean => {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
};

it.skipIf(process.platform === "win32")(
  "force-kills the retained process group when cancellation cannot settle the chain",
  { timeout: 30_000 },
  async () => {
    const source = `
      process.on("SIGTERM", () => {});
      const { spawn } = require("node:child_process");
      const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e9)"], {
        stdio: "ignore",
      });
      setInterval(() => {}, 1e9);
      process.stdout.write(String(helper.pid));
    `;
    const leader = spawn(process.execPath, ["-e", source], {
      stdio: ["pipe", "pipe", "ignore"],
      detached: true,
    });
    children.push(leader);
    const leaderPid = leader.pid!;
    const exited = new Promise<void>((resolve) => {
      leader.once("exit", () => resolve());
    });
    const helperPid = await new Promise<number>((resolve, reject) => {
      let buffered = "";
      const timer = setTimeout(
        () => reject(new Error("group leader did not report its helper pid")),
        10_000,
      );
      leader.stdout!.on("data", (chunk: Buffer) => {
        buffered += chunk.toString("utf8");
        const parsed = Number(buffered.trim());
        if (Number.isFinite(parsed) && !buffered.trim().endsWith("\n")) {
          if (buffered.trim().length >= 1 && Number.isFinite(parsed)) {
            clearTimeout(timer);
            resolve(parsed);
          }
        }
      });
    });
    await vi.waitFor(() => expect(groupAlive(leaderPid)).toBe(true), { timeout: 5_000 });

    let settled = false;
    const adapter = {
      pid: leaderPid,
      memoryRootPid: leaderPid,
      stdin: leader.stdin,
      supportsRawOutput: true,
      onStdout: () => {},
      onStderr: () => {},
      onExit: () => {},
      onError: () => {},
      kill: () => {},
      dispose: () => {},
      wait: async () => {
        await exited;
        settled = true;
        return "";
      },
      waitForExtinction: () =>
        new Promise<void>((resolve, reject) => {
          const startedAt = Date.now();
          const poll = () => {
            if (!groupAlive(leaderPid)) {
              resolve();
              return;
            }
            if (Date.now() - startedAt > 10_000) {
              reject(new Error("process group did not become extinct"));
              return;
            }
            setTimeout(poll, 50);
          };
          poll();
        }),
    } as unknown as OwnedStdioProcess;

    const closing = closeOwnedStdioProcess(adapter, { graceMs: 100 });
    const outcome = await Promise.race([
      closing.then(() => "settled"),
      new Promise<string>((resolve) => setTimeout(() => resolve("unresolved"), 5_000)),
    ]);
    expect(outcome).toBe("settled");
    expect(settled).toBe(true);
    await vi.waitFor(() => expect(groupAlive(leaderPid)).toBe(false), { timeout: 5_000 });
    try {
      process.kill(helperPid, 0);
      throw new Error("group descendant survived group escalation");
    } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe("ESRCH");
    }
  },
);
