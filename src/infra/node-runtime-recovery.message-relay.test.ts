import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { afterEach, expect, it } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { resolveTestNodeExecPath } from "../test-utils/node-process.js";

const recovery = new URL("../../node-runtime-recovery.mjs", import.meta.url).href;
const processes: ChildProcess[] = [];
const gatewayPids: number[] = [];

afterEach(() => {
  for (const pid of gatewayPids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  for (const child of processes.splice(0)) {
    child.kill("SIGKILL");
  }
});

async function startRecovery(gateway: string, signal: AbortSignal) {
  const wrapper = `import { runRespawnedChild } from ${JSON.stringify(recovery)};
await runRespawnedChild({ command: process.execPath, args: ["-e", ${JSON.stringify(gateway)}], env: process.env });`;
  const child = spawn(
    resolveTestNodeExecPath(),
    ["--input-type=module", "-e", wrapper, "--", "fixture", "gateway", "run"],
    { env: {}, stdio: ["ignore", "pipe", "pipe", "ipc"] },
  );
  processes.push(child);
  const exited = once(child, "exit");
  const received: unknown[] = [];
  child.on("message", (message) => received.push(message));
  let stderr = "";
  child.stderr!.on("data", (data: Buffer) => {
    stderr += data.toString();
  });
  const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
  const nextLine = async () => JSON.parse((await withinTest(lines.next(), signal)).value as string);
  gatewayPids.push((await nextLine()).pid);
  return {
    child,
    received,
    nextLine,
    exited: () => withinTest(exited, signal),
    stderr: () => stderr,
  };
}

const gateway = `const print = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
print({ pid: process.pid });
let answers = 0;
process.on("message", (message) => {
  print(message);
  if (message.type === "openclaw.stop") setTimeout(() => process.exit(7), 200);
  if (message.type === "openclaw.trial" && message.trial === null) {
    if (++answers === 2) process.exit(0);
    process.send({ type: "openclaw.ready", buildId: "again" });
  }
});
process.send({ type: "openclaw.ready", buildId: "new" });`;

it("carries readiness, the launcher's answer and one stop", async ({ signal }) => {
  const run = await startRecovery(gateway, signal);
  if (run.received.length === 0) {
    await withinTest(once(run.child, "message"), signal);
  }
  expect(run.received).toEqual([{ type: "openclaw.ready", buildId: "new" }]);

  const answer = { type: "openclaw.trial", trial: { phase: "committed" } };
  run.child.send(answer);
  expect(await run.nextLine()).toEqual(answer);
  run.child.send({ type: "openclaw.stop" });
  expect(await run.nextLine()).toEqual({ type: "openclaw.stop" });

  expect(await run.exited()).toEqual([7, null]);
  expect(await run.nextLine().catch(() => "no further message")).toBe("no further message");
  expect(run.stderr()).toBe("");
});

it("answers readiness after the launcher is gone", async ({ signal }) => {
  const run = await startRecovery(gateway, signal);
  if (run.received.length === 0) {
    await withinTest(once(run.child, "message"), signal);
  }
  run.child.disconnect();
  const answer = { type: "openclaw.trial", trial: null };
  expect(await run.nextLine()).toEqual(answer);
  expect(await run.nextLine()).toEqual(answer);
  expect(await run.exited()).toEqual([0, null]);
});

it("keeps the exit code when messages arrive while the child exits", async ({ signal }) => {
  const run = await startRecovery(
    `process.stdout.write(JSON.stringify({ pid: process.pid }) + "\\n");
process.once("message", () => process.exit(5));`,
    signal,
  );
  const burst = setInterval(() => {
    if (run.child.connected) {
      run.child.send({ type: "openclaw.stop" }, () => {});
    }
  }, 1);
  try {
    expect(await run.exited()).toEqual([5, null]);
  } finally {
    clearInterval(burst);
  }
  expect(run.stderr()).toBe("");
});
