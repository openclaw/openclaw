import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { expect, it, onTestFinished } from "vitest";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { isPidAlive, isPidDefinitelyDeadAsync } from "../../shared/pid-alive.js";
import { killPidIfAlive } from "../../test-utils/process-tree.js";
import { retireAnchor } from "./service-child-relay-retirement.js";

const EXTINCTION_DEADLINE_MS = 10_000;

async function waitForExtinction(pids: number[]): Promise<void> {
  const startedAt = Date.now();
  for (;;) {
    const dead = await Promise.all(pids.map((pid) => isPidDefinitelyDeadAsync(pid)));
    if (dead.every(Boolean)) {
      return;
    }
    if (Date.now() - startedAt > EXTINCTION_DEADLINE_MS) {
      throw new Error(
        `process survived group escalation: ${pids.filter((pid, i) => !dead[i]).join(", ")}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

it.skipIf(process.platform === "win32")(
  "force-kills a detached anchor's process group when forced cancellation goes unanswered",
  { timeout: 20_000 },
  async () => {
    const tempDirs = createTempDirTracker();
    const cwd = tempDirs.make("openclaw-anchor-retire-");
    const helperPidPath = `${cwd}/helper.pid`;
    const source = `
      const { spawn } = require("node:child_process");
      const { writeFileSync } = require("node:fs");
      const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e9)"], {
        stdio: "ignore",
      });
      writeFileSync(${JSON.stringify(helperPidPath)}, String(helper.pid));
      setInterval(() => {}, 1e9);
    `;
    const anchor = spawn(process.execPath, ["-e", source], {
      cwd,
      detached: true,
      stdio: "ignore",
    });
    const anchorExited = new Promise<void>((resolve) => {
      anchor.once("exit", () => resolve());
    });
    onTestFinished(async () => {
      killPidIfAlive(anchor.pid!);
      if (existsSync(helperPidPath)) {
        killPidIfAlive(Number(readFileSync(helperPidPath, "utf8")));
      }
      tempDirs.cleanup();
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("detached anchor did not report its descendant")),
        10_000,
      );
      const poll = () => {
        if (existsSync(helperPidPath)) {
          clearTimeout(timer);
          resolve();
          return;
        }
        setTimeout(poll, 25);
      };
      poll();
    });
    const helperPid = Number(readFileSync(helperPidPath, "utf8"));
    await new Promise<void>((resolve) => {
      const poll = () => {
        if (isPidAlive(anchor.pid!)) {
          resolve();
          return;
        }
        setTimeout(poll, 25);
      };
      poll();
    });

    const owner = {
      pid: process.pid,
      exitCode: null,
      signalCode: null,
      stdout: { destroy: () => {} },
      stderr: { destroy: () => {} },
      kill: () => {},
    } as unknown as ChildProcess;
    const control = { destroy: () => {} };
    const identities: string[] = [];
    const loseIdentity = (message: string) => {
      identities.push(message);
    };

    retireAnchor(owner, anchor.pid, "active", false, control, loseIdentity);

    expect(identities).toEqual(["detached anchor did not answer forced cancellation"]);
    await waitForExtinction([anchor.pid!, helperPid]);
    await anchorExited;
    expect(isPidAlive(anchor.pid!)).toBe(false);
    expect(isPidAlive(helperPid)).toBe(false);
  },
);
