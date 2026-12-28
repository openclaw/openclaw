import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { isPidDefinitelyDead } from "../shared/pid-alive.js";
import { resolveTestNodeExecPath } from "../test-utils/node-process.js";
import { runStandaloneAgentExec, runSupervisedAgentExec } from "./agent-exec-process.js";
import { AGENT_EXEC_WORKER_ARG } from "./argv-invocation.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

it.runIf(process.platform !== "win32")(
  "retires the admitted worker's private group after its supervisor is lost",
  async () => {
    const entry = path.join(dirs.make("agent-exec-owner-loss-"), "command.mjs");
    const agentExec = JSON.stringify(new URL("./agent-exec-process.ts", import.meta.url).href);
    await fs.writeFile(
      entry,
      `
    import { spawn } from "node:child_process";
    import { once } from "node:events";
    import { admitAgentExecWorker, runSupervisedAgentExec } from ${agentExec};
    if (process.argv[2] === ${JSON.stringify(AGENT_EXEC_WORKER_ARG)}) {
      await admitAgentExecWorker(process.argv);
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 18000)"], {stdio: "ignore"});
      await once(child, "spawn");
      process.stdout.write(JSON.stringify([process.pid, child.pid]) + "\\n");
      child.unref();
      setTimeout(() => {}, 18000);
    } else {
      process.exitCode = await runSupervisedAgentExec(process.argv);
    }
  `,
    );
    const owner = spawn(
      resolveTestNodeExecPath(),
      ["--import", import.meta.resolve("tsx"), entry, "agent", "exec"],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    const closed = once(owner, "exit");
    try {
      const [bytes] = await Promise.race([
        once(owner.stdout!, "data", { signal: AbortSignal.timeout(10000) }),
        closed.then(() => {
          throw new Error("Supervisor closed before worker readiness");
        }),
      ]);
      const [workerPid, helperPid] = JSON.parse(String(bytes)) as number[];
      expect(workerPid).toBeGreaterThan(1);
      expect(helperPid).toBeGreaterThan(1);
      owner.kill("SIGKILL");
      await closed;
      await vi.waitFor(
        () =>
          expect([workerPid, helperPid].map((pid) => isPidDefinitelyDead(pid!))).toEqual([
            true,
            true,
          ]),
        { timeout: 12000, interval: 75 },
      );
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) {
        owner.kill("SIGKILL");
      }
      await closed;
    }
  },
  26000,
);

it("renders one machine failure when a real child closes before accepting the command", async () => {
  const entry = path.join(dirs.make("agent-exec-entry-"), "closed.mjs");
  await fs.writeFile(
    entry,
    "process.send({type:'openclaw.agent-exec.ready'}, () => process.disconnect());",
  );
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    const argv = [process.execPath, entry, "agent", "exec"];
    expect(await runStandaloneAgentExec([...argv, "--json"])).toBe(1);
    expect(stdout).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("before accepting") },
    });
    stdout.mockClear();
    expect(await runStandaloneAgentExec([...argv, "--message-file", "--", "--json"])).toBe(1);
    expect(stdout).toHaveBeenCalledTimes(1);
    stdout.mockClear();
    expect(
      await runStandaloneAgentExec([process.execPath, entry, "agent", "--json", "exec", "review"]),
    ).toBe(1);
    expect(stdout).toHaveBeenCalledTimes(1);
    stdout.mockClear();
    expect(
      await runStandaloneAgentExec([
        process.execPath,
        entry,
        "agent",
        "-m",
        "--json",
        "exec",
        "review",
      ]),
    ).toBe(1);
    expect(await runStandaloneAgentExec([...argv, "--message-file", "--json"])).toBe(1);
    expect(await runStandaloneAgentExec(argv)).toBe(1);
    expect(stdout).not.toHaveBeenCalled();
    expect(stderr.mock.calls.some(([line]) => String(line).includes("before accepting"))).toBe(
      true,
    );
  } finally {
    stderr.mockRestore();
    stdout.mockRestore();
  }
});

it("settles a naturally exited command's unref'd child and preserves ordinary exit codes", async () => {
  const root = dirs.make("agent-exec-process-");
  const script = path.join(root, "command.mjs");
  const receipt = path.join(root, "child.pid");
  const cleanupEntry = path.join(root, "handle-free.mjs");
  const agentExec = JSON.stringify(new URL("./agent-exec-process.ts", import.meta.url).href);
  const cleanup = JSON.stringify(new URL("../agents/run-cleanup-timeout.ts", import.meta.url).href);
  await fs.writeFile(
    cleanupEntry,
    `
      import { admitAgentExecWorker, runSupervisedAgentExec } from ${agentExec};
      import { createAgentCleanupScope, runAgentCleanupStep } from ${cleanup};
      if (process.argv[2] === ${JSON.stringify(AGENT_EXEC_WORKER_ARG)}) {
        const owner = await admitAgentExecWorker(process.argv);
        const scope = createAgentCleanupScope(owner.cleanupDeadline);
        await scope.run(() => runAgentCleanupStep({
          runId: "fixture", sessionId: "fixture", step: "dispose", timeoutMs: 100,
          cleanup: () => new Promise(() => {}),
          log: { warn: () => process.stdout.write("cleanup deadline reached\\n") },
        }));
        await owner.terminal(0, true);
      } else {
        process.exitCode = await runSupervisedAgentExec(process.argv);
      }
    `,
  );
  const settled = await promisify(execFile)(
    resolveTestNodeExecPath(),
    ["--import", import.meta.resolve("tsx"), cleanupEntry, "agent", "exec"],
    { timeout: 12_000 },
  );
  expect(settled.stdout.trim()).toBe("cleanup deadline reached");
  await fs.writeFile(
    script,
    `
    import { spawn } from "node:child_process";
    import { writeFileSync } from "node:fs";
    import { dirname } from "node:path";
    if (process.argv[2] === ${JSON.stringify(AGENT_EXEC_WORKER_ARG)}) {
      process.once("message", async (start) => {
        if (start.type !== "openclaw.agent-exec.start") throw new Error("Missing owner");
        await new Promise((resolve, reject) => process.send(
          { type:"openclaw.agent-exec.accepted", token:start.token }, error => error ? reject(error) : resolve()));
        const mode = process.argv[5];
        if (mode === "orphan") {
          // The finite timer also retires this fixture if an older supervisor leaves it alive.
          const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {stdio:"ignore"});
          child.once("spawn", () => {
            writeFileSync(process.argv[6], String(child.pid));
            child.unref();
            process.send({type:"openclaw.agent-exec.terminal", token:start.token, code:0, drained:true});
          });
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
        } else if (mode.startsWith("no-terminal-")) {
          const disposition = mode.slice("no-terminal-".length);
          await new Promise((resolve, reject) => process.send({
            type:"openclaw.agent-exec.state", token:start.token,
            disposition: disposition === "removed" ? "temporary" : disposition, directory:dirname(process.argv[6]),
          }, error => error ? reject(error) : resolve()));
          if (disposition === "removed") {
            await new Promise((resolve, reject) => process.send({
              type:"openclaw.agent-exec.state", token:start.token, disposition:"removed",
            }, error => error ? reject(error) : resolve()));
          }
        } else if (mode !== "no-terminal") {
          process.exitCode = Number(mode);
          process.send({type:"openclaw.agent-exec.terminal", token:start.token, code:process.exitCode, drained:true});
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
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    for (const mode of ["no-terminal", "temporary", "durable", "retained", "removed"]) {
      const scenario = mode === "no-terminal" ? mode : `no-terminal-${mode}`;
      expect(
        await runStandaloneAgentExec([
          process.execPath,
          script,
          "agent",
          "exec",
          scenario,
          receipt,
          "--json",
        ]),
      ).toBe(1);
      expect(stdout).not.toHaveBeenCalled();
      const diagnostic = stderr.mock.calls.map(([line]) => String(line)).join("");
      expect(diagnostic).toContain("before confirming completion");
      const known = mode === "temporary" || mode === "durable" || mode === "retained";
      expect(diagnostic.split(root)).toHaveLength(known ? 2 : 1);
      stderr.mockClear();
    }
    expect(await run("worker-interrupted")).toBe(143);
    expect(stderr.mock.calls.filter(([line]) => line === `Retained state: ${root}\n`)).toHaveLength(
      1,
    );
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}, 30_000);
