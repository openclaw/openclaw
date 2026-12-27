import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { hasUnjoinedWork, type RunManagedCommandOptions } from "./managed-child-process.mts";
import { resolveTimeoutMs } from "./managed-cleanup-handoff.mts";
import { resolveManagedMemoryEntrypointUrl } from "./managed-memory-entrypoint.mts";

export async function runLinuxMemoryCommand(
  options: RunManagedCommandOptions,
  run: (options: RunManagedCommandOptions) => Promise<number>,
) {
  const { memoryLimitBytes, onMemoryScope, ...command } = options;
  const unit = "openclaw-check-" + randomUUID() + ".scope";
  options.signal?.throwIfAborted();
  const controlTimeout = resolveTimeoutMs("process.memory-scope-control", 5_000);
  const control = (args: string[], budgetMs = controlTimeout) =>
    spawnSync("systemctl", ["--user", ...args, unit], {
      encoding: "utf8",
      timeout: budgetMs,
      killSignal: "SIGKILL",
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
  const initial = control(["show", "--property=LoadState"]);
  if (initial.error || !initial.stdout?.includes("LoadState=not-found")) {
    throw new Error(
      "[memory] A cgroup-v2 systemd user manager is required. Use a bounded Crabbox worker.",
    );
  }
  onMemoryScope?.(unit);
  options.signal?.throwIfAborted();
  const env = { ...(options.env ?? process.env) };
  env.OPENCLAW_MANAGED_NODE_OPTIONS = env.NODE_OPTIONS ?? "";
  delete env.NODE_OPTIONS;
  delete env.OPENCLAW_MANAGED_MEMORY_SCOPE;
  const cleanupScope = async (failure: unknown) => {
    control(["kill", "--kill-whom=all", "--signal=SIGKILL"]);
    control(["stop"]);
    const deadline = Date.now() + resolveTimeoutMs("process.memory-scope-empty", 5_000);
    let empty: boolean;
    do {
      const state = control(
        ["show", "--property=LoadState", "--property=ActiveState", "--property=ControlGroup"],
        Math.max(1, Math.min(controlTimeout, deadline - Date.now())),
      );
      const fields = Object.fromEntries(
        (state.stdout ?? "")
          .trim()
          .split("\n")
          .map((line) => line.split("=")),
      );
      empty = !state.error && fields.LoadState === "not-found";
      if (!state.error && fields.ControlGroup?.endsWith("/" + unit)) {
        try {
          empty = /^populated 0$/mu.test(
            fs.readFileSync(
              path.join("/sys/fs/cgroup", fields.ControlGroup, "cgroup.events"),
              "utf8",
            ),
          );
        } catch (error) {
          empty = Boolean(
            error &&
            typeof error === "object" &&
            "code" in error &&
            error.code === "ENOENT" &&
            fields.ActiveState === "inactive",
          );
        }
      }
      if (empty) {
        break;
      }
      await delay(50);
    } while (Date.now() < deadline);
    if (!empty) {
      throw Object.assign(
        new Error("Memory scope cleanup could not be verified: " + unit, { cause: failure }),
        {
          code: "EPROCESSGROUP_CLEANUP_FAILED",
          processTreeState: "indeterminate",
        },
      );
    }
    if (hasUnjoinedWork(failure)) {
      throw Object.assign(new Error(failure instanceof Error ? failure.message : String(failure)), {
        code: "EPROCESSGROUP_CLEANUP_FAILED",
        processTreeState: "terminated",
      });
    }
  };
  let failure: unknown;
  try {
    return await run({
      ...command,
      requireProcessTreeExit: true,
      bin: "systemd-run",
      shell: false,
      env,
      args: [
        "--user",
        "--scope",
        "--collect",
        "--quiet",
        "--expand-environment=no",
        "--unit=" + unit,
        "--property=MemoryMax=" + memoryLimitBytes,
        "--property=MemorySwapMax=0",
        "--property=OOMPolicy=kill",
        "--",
        process.execPath,
        fileURLToPath(resolveManagedMemoryEntrypointUrl()),
        String(memoryLimitBytes),
        unit,
        String(options.shell ?? false),
        options.bin,
        ...(options.args ?? []),
      ],
    });
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await cleanupScope(failure);
  }
}
