import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSandboxProcessCleanup } from "./process-cleanup.js";

const execFileAsync = promisify(execFile);

async function captureTermination() {
  let captured: { script: string; args: string[] } | undefined;
  const runShellCommand = vi.fn(async (spec: { script: string; args?: string[] }) => {
    captured = { script: spec.script, args: spec.args ?? [] };
    return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: 0 };
  });
  const cleanup = createSandboxProcessCleanup(runShellCommand, {});
  await cleanup.terminate();
  expect(runShellCommand).toHaveBeenCalledOnce();
  return { env: cleanup.env, ...captured! };
}

async function runTermination(script: string, args: string[]) {
  const startedAt = Date.now();
  await execFileAsync("/bin/sh", ["-c", script, "_", ...args]);
  return Date.now() - startedAt;
}

// Owned-process discovery reads /proc/<pid>/environ, so only Linux exercises the real scan.
describe.runIf(process.platform === "linux")("sandbox process termination script", () => {
  const children: ChildProcess[] = [];
  const start = (script: string, env: Record<string, string>) => {
    const child = spawn("/bin/sh", ["-c", script], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
      stdio: ["ignore", "pipe", "ignore"],
    });
    children.push(child);
    return child;
  };
  const ready = async (child: ChildProcess) => {
    await once(child.stdout!, "data");
  };
  const exited = (child: ChildProcess) =>
    child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve(child.signalCode)
      : once(child, "exit").then(([, signal]) => signal);

  afterEach(() => {
    for (const child of children.splice(0)) {
      child.kill("SIGKILL");
    }
  });

  it("returns without waiting when no owned process remains", async () => {
    const { script, args } = await captureTermination();
    expect(await runTermination(script, args)).toBeLessThan(900);
  });

  it("returns after SIGTERM once every owned process has exited", async () => {
    const { env, script, args } = await captureTermination();
    const owned = start("echo ready; exec sleep 30", env);
    const unrelated = start("echo ready; exec sleep 30", {});
    await Promise.all([ready(owned), ready(unrelated)]);

    const elapsed = await runTermination(script, args);

    expect(await exited(owned)).toBe("SIGTERM");
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThan(1_900);
    expect(unrelated.exitCode).toBeNull();
    expect(unrelated.signalCode).toBeNull();
  });

  it("escalates to SIGKILL when an owned process ignores SIGTERM", async () => {
    const { env, script, args } = await captureTermination();
    const owned = start("trap '' TERM; echo ready; while :; do sleep 0.1; done", env);
    const unrelated = start("echo ready; exec sleep 30", {});
    await Promise.all([ready(owned), ready(unrelated)]);

    const elapsed = await runTermination(script, args);

    expect(await exited(owned)).toBe("SIGKILL");
    expect(elapsed).toBeGreaterThanOrEqual(1_900);
    expect(unrelated.exitCode).toBeNull();
    expect(unrelated.signalCode).toBeNull();
  });
});
