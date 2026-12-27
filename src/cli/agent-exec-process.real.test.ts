import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { isPidDefinitelyDead } from "../shared/pid-alive.js";
import { runSupervisedAgentExec } from "./agent-exec-process.js";
import { AGENT_EXEC_WORKER_ARG } from "./argv-invocation.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

it("settles a naturally exited command's unref'd child and preserves ordinary exit codes", async () => {
  const root = dirs.make("agent-exec-process-");
  const script = path.join(root, "command.mjs");
  const receipt = path.join(root, "child.pid");
  await fs.writeFile(
    script,
    `
    import { spawn } from "node:child_process";
    import { writeFileSync } from "node:fs";
    import { dirname } from "node:path";
    if (process.argv[2] === ${JSON.stringify(AGENT_EXEC_WORKER_ARG)}) {
      process.once("message", (start) => {
        if (start.type !== "openclaw.agent-exec.start") throw new Error("Missing owner");
        const mode = process.argv[5];
        if (mode === "orphan") {
          // The finite timer also retires this fixture if an older supervisor leaves it alive.
          const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {stdio:"ignore"});
          child.once("spawn", () => { writeFileSync(process.argv[6], String(child.pid)); child.unref(); });
        } else if (mode === "worker-interrupted") {
          process.once("SIGTERM", () => {
            process.exitCode = 143;
            process.send({type:"openclaw.agent-exec.state", token:start.token, disposition:"retained",
              directory:dirname(process.argv[6])}, () => process.send({type:"openclaw.agent-exec.terminal",
              token:start.token, code:143, drained:true}));
          });
          process.emit("SIGTERM");
        } else if (mode === "held-terminal" || mode === "natural-status" || mode === "undelivered") {
          writeFileSync(process.argv[6], String(process.pid));
          if (mode === "held-terminal") setTimeout(() => {}, 10_000);
          if (mode === "natural-status") process.exitCode = 2;
          process.send({type:"openclaw.agent-exec.terminal", token: start.token,
            code: mode === "held-terminal" ? 2 : 0, drained: mode !== "undelivered"});
        } else {
          process.exitCode = Number(mode);
        }
        process.channel.unref();
      });
      process.send({type:"openclaw.agent-exec.ready"});
    }
  `,
  );
  const run = (mode: string) =>
    runSupervisedAgentExec([process.execPath, script, "agent", "exec", mode, receipt]);
  const samples = { direct: [] as number[], supervised: [] as number[] };
  for (const code of [0, 1, 2]) {
    const direct = performance.now();
    await promisify(execFile)(process.execPath, [...process.execArgv, script]);
    samples.direct.push(performance.now() - direct);
    const supervised = performance.now();
    expect(await run(String(code))).toBe(code);
    samples.supervised.push(performance.now() - supervised);
  }
  const median = (values: number[]) => Math.round(values.toSorted((a, b) => a - b)[1]!);
  console.info(
    `[agent-exec] cold process median: direct ${median(samples.direct)} ms, supervised ${median(samples.supervised)} ms (3 pairs)`,
  );
  expect(await run("orphan")).toBe(0);
  const pid = Number(await fs.readFile(receipt, "utf8"));
  expect(pid).toBeGreaterThan(1);
  expect(isPidDefinitelyDead(pid)).toBe(true);
  expect(await run("natural-status")).toBe(2);
  const held = performance.now();
  expect(await run("held-terminal")).toBe(2);
  expect(performance.now() - held).toBeLessThan(8_000);
  expect(isPidDefinitelyDead(Number(await fs.readFile(receipt, "utf8")))).toBe(true);
  await expect(run("undelivered")).rejects.toThrow("could not confirm delivery");
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    expect(await run("worker-interrupted")).toBe(143);
    expect(stderr.mock.calls.filter(([line]) => line === `Retained state: ${root}\n`)).toHaveLength(
      1,
    );
  } finally {
    stderr.mockRestore();
  }
}, 30_000);
