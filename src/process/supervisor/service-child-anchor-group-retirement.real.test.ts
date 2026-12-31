import { spawn, type ChildProcess } from "node:child_process";
import { Duplex } from "node:stream";
import { existsSync, readFileSync } from "node:fs";
import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import type { ServiceChildAnchorMessage } from "./service-child-protocol.js";
import { readLines } from "./service-child-group-anchor.preparation.test-support.js";
import * as relaySpawn from "../spawn-broker/relay-integration.js";
import {
  createServiceChildRelayAdapter,
  type ServiceChildRelayAdapter,
} from "./service-child-relay-host.js";
import { isPidAlive, isPidDefinitelyDeadAsync } from "../../shared/pid-alive.js";
import { killPidIfAlive } from "../../test-utils/process-tree.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

const EXTINCTION_DEADLINE_MS = 20_000;

async function waitForExtinction(pids: number[]): Promise<void> {
  const startedAt = Date.now();
  for (;;) {
    const dead = await Promise.all(pids.map((pid) => isPidDefinitelyDeadAsync(pid)));
    if (dead.every(Boolean)) {
      return;
    }
    if (Date.now() - startedAt > EXTINCTION_DEADLINE_MS) {
      throw new Error(
        `process survived production retirement: ${pids.filter((pid, i) => !dead[i]).join(", ")}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

it.skipIf(process.platform === "win32" || Boolean(process.versions.bun))(
  "ordinary cleanup expiry escalates to the anchor group and confirms extinction",
  { timeout: 120_000 },
  async () => {
    mockProcessPlatform("darwin");
    const root = tempDirs.make("openclaw-anchor-production-");
    const descendantPidPath = `${root}/descendant.pid`;
    const targetSource = `
      process.on("SIGTERM", () => {});
      const { spawn } = require("node:child_process");
      const { writeFileSync } = require("node:fs");
      const descendant = spawn(
        process.execPath,
        ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1e9);"],
        { stdio: "ignore" },
      );
      writeFileSync(${JSON.stringify(descendantPidPath)}, String(descendant.pid));
      setInterval(() => {}, 1e9);
    `;
    let relay: ChildProcess | undefined;
    let anchorPid: number | undefined;
    const spawnRelay = relaySpawn.spawnServiceChildRelay;
    vi.spyOn(relaySpawn, "spawnServiceChildRelay").mockImplementation((params) => {
      const result = spawnRelay(params);
      relay = result.child;
      const control = result.child.stdio[3];
      if (control instanceof Duplex) {
        readLines(control, (line) => {
          const message = JSON.parse(line) as ServiceChildAnchorMessage;
          if (message.type === "ready") {
            anchorPid = message.anchorPid;
          }
        });
      }
      return result;
    });
    let adapter: ServiceChildRelayAdapter | undefined;
    try {
      const startup = await createServiceChildRelayAdapter({
        command: process.execPath,
        args: ["-e", targetSource],
        cwd: root,
        env: { OPENCLAW_STATE_DIR: root },
        stdinMode: "pipe-closed",
        oomScoreWrapperSelected: false,
      });
      adapter = startup.adapter;
      await startup.ready;
      expect(anchorPid).toBeDefined();
      let pollTimer: NodeJS.Timeout | undefined;
      const descendantPid = await new Promise<number>((resolve, reject) => {
        // A single poll deadline: a failed startup must not leave a recursive
        // timer scheduling every 50ms after teardown.
        const stopPolling = () => {
          clearTimeout(timer);
          clearTimeout(pollTimer);
          pollTimer = undefined;
        };
        const timer = setTimeout(() => {
          stopPolling();
          reject(new Error("target did not report its descendant"));
        }, 15_000);
        const poll = () => {
          if (existsSync(descendantPidPath)) {
            stopPolling();
            resolve(Number(readFileSync(descendantPidPath, "utf8")));
            return;
          }
          pollTimer = setTimeout(poll, 50);
        };
        poll();
      });
      // The startup poll leaves no live timer once the descendant is known.
      expect(pollTimer).toBeUndefined();
      expect(isPidAlive(anchorPid!)).toBe(true);
      expect(isPidAlive(descendantPid)).toBe(true);

      adapter.kill("SIGTERM");

      const waitOutcome = await adapter.wait();
      expect(waitOutcome.code).toBeNull();
      expect(waitOutcome.signal).toBe("SIGTERM");
      const settlement = adapter.waitForExtinction();
      const timeout = await settlement.then(
        () => false,
        () => true,
      );
      expect(timeout).toBe(false);
      await settlement.catch(() => {});
      await waitForExtinction([anchorPid!, descendantPid]);
      expect(isPidAlive(anchorPid!)).toBe(false);
      expect(isPidAlive(descendantPid)).toBe(false);
      if (relay?.pid && relay.pid !== anchorPid) {
        await waitForExtinction([relay.pid]);
      }
    } finally {
      if (existsSync(descendantPidPath)) {
        killPidIfAlive(Number(readFileSync(descendantPidPath, "utf8")));
      }
      if (anchorPid !== undefined) {
        killPidIfAlive(anchorPid);
      }
      if (relay?.pid) {
        killPidIfAlive(relay.pid);
      }
      adapter?.dispose();
    }
  },
);
