import { spawnSync, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { isProcessAlive } from "../../../test/helpers/process-wait.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { killPidIfAlive } from "../../test-utils/process-tree.js";
import { createServiceChildRelayAdapter } from "./service-child-relay-host.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const FOREIGN_UID = "sudo -n setpriv --reuid=65534 --regid=65534 --clear-groups";
const runForeign = (command: string) => spawnSync("sh", ["-c", `${FOREIGN_UID} ${command}`]);
// Root may signal every uid, so the kernel denies the signal only to an unprivileged owner.
const canCreateDeniedChild =
  process.platform === "linux" && process.getuid?.() !== 0 && runForeign("true").status === 0;

it.skipIf(!canCreateDeniedChild)(
  "ends the anchor and relay while a denied child still holds the command lineage",
  async () => {
    const pidFile = path.join(tempDirs.make("openclaw-denied-lineage-"), "denied.pid");
    const cancel = new AbortController();
    let relay: ChildProcess | undefined;
    let denied = 0;
    let anchor = 0;
    let stdout = "";
    // sudo closes descriptors above 2, so the denied child keeps both lineage
    // pipes (3 is the anchor's, 4 the host's) as its stdout and stderr.
    const started = await createServiceChildRelayAdapter(
      {
        command: "/bin/sh",
        args: [
          "-c",
          `trap 'echo final output; exit 7' TERM
           echo $PPID
           ${FOREIGN_UID} sh -c 'sleep 30 & echo $! >&0' 0>"$1" 1>&3 2>&4
           sleep 30 & wait`,
          "sh",
          pidFile,
        ],
        stdinMode: "pipe-closed",
        retainNativeCustody: true,
        terminateOnHostLoss: true,
        oomScoreWrapperSelected: false,
        prepareTargetSpawn: async () => {},
      },
      {
        signal: cancel.signal,
        killSignal: "SIGTERM",
        bindOwner: (child) => {
          relay = child;
        },
      },
    );
    try {
      started.stdout?.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
      started.stderr?.resume();
      await started.ready;
      await expect
        .poll(
          () => {
            anchor = Number(stdout);
            denied = Number(readFileSync(pidFile, { encoding: "utf8", flag: "a+" }));
            return anchor > 0 && denied > 0;
          },
          { timeout: 10_000 },
        )
        .toBe(true);
      expect(isProcessAlive(anchor)).toBe(true);
      expect(() => process.kill(denied, 0)).toThrow(expect.objectContaining({ code: "EPERM" }));

      cancel.abort();
      expect(await started.result).toEqual({ code: 7, signal: null });
      expect(await started.cleanup).toBe("uncertain");
      await expect
        .poll(() => ({ anchor: isProcessAlive(anchor), relay: isProcessAlive(relay!.pid!) }), {
          timeout: 10_000,
        })
        .toEqual({ anchor: false, relay: false });
      expect(stdout).toBe(`${anchor}\nfinal output\n`);
      expect(started.adapter.confirmExtinction()).toBe(false);
      expect(isProcessAlive(denied)).toBe(true);
    } finally {
      if (denied > 0) {
        runForeign(`sh -c 'kill -KILL ${denied}'`);
      }
      killPidIfAlive(anchor);
      killPidIfAlive(relay?.pid);
      started.adapter.dispose();
    }
    await expect.poll(() => isProcessAlive(denied)).toBe(false);
  },
  45_000,
);
