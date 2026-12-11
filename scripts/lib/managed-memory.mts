import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { hasUnjoinedWork, type RunManagedCommandOptions } from "./managed-child-process.mts";
import { resolveManagedMemoryEntrypointUrl } from "./managed-memory-entrypoint.mts";

/** systemd owns the cgroup; the managed child owner still owns signals and output. */
export async function runLinuxMemoryCommand(
  options: RunManagedCommandOptions,
  run: (options: RunManagedCommandOptions) => Promise<number>,
) {
  const { memoryLimitBytes, onMemoryScope, ...command } = options;
  // Scope names belong to this invocation. A caller-selected name can race
  // creation and let a failed contender stop another command during cleanup.
  const unit = "openclaw-check-" + randomUUID() + ".scope";
  options.signal?.throwIfAborted();
  const scopeDeadline = options.deadlineAt ?? Infinity;
  // The outer owner retains time for kill, stop, and an independent extinction probe.
  const innerDeadline = options.deadlineAt === undefined ? undefined : scopeDeadline - 15_000;
  const control = (args: string[]) => {
    const remaining = Math.floor(scopeDeadline - Date.now());
    if (remaining <= 0) {
      return { error: new Error("Memory scope deadline expired"), stdout: "", status: null };
    }
    const result = spawnSync("systemctl", ["--user", ...args, unit], {
      encoding: "utf8",
      timeout: Math.min(5_000, remaining),
      killSignal: "SIGKILL",
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return Date.now() > scopeDeadline
      ? {
          error: new Error("Memory scope observation exceeded its deadline"),
          stdout: "",
          status: null,
        }
      : result;
  };
  if (innerDeadline !== undefined && innerDeadline - Date.now() <= 15_000) {
    throw Object.assign(new Error("Insufficient memory-scope settlement time"), {
      code: "ETIMEDOUT",
    });
  }
  // Qualification precedes creation: unavailable backends must not strand admission.
  const initial = control(["show", "--property=LoadState"]);
  if (initial.error || !initial.stdout?.includes("LoadState=not-found")) {
    throw new Error(
      "[memory] A cgroup-v2 systemd user manager is required. Use a bounded Crabbox worker.",
    );
  }
  onMemoryScope?.(unit);
  options.signal?.throwIfAborted();
  const env = { ...(options.env ?? process.env) };
  // The trusted launcher verifies kernel limits before restoring workload preloads.
  env.OPENCLAW_MANAGED_NODE_OPTIONS = env.NODE_OPTIONS ?? "";
  delete env.NODE_OPTIONS;
  const cleanupScope = async (failure: unknown) => {
    // Inner cleanup has finished its grace period. A stop-client timeout does not
    // escalate systemd's longer stop timer, so kill any remaining owned descendants.
    control(["kill", "--kill-whom=all", "--signal=SIGKILL"]);
    control(["stop"]);
    const deadline = Math.min(scopeDeadline, Date.now() + 5_000);
    let empty: boolean;
    do {
      const state = control([
        "show",
        "--property=LoadState",
        "--property=ActiveState",
        "--property=ControlGroup",
      ]);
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
      // Kernel reads and their ENOENT/inactive alternative can finish after
      // the manager query. Only the complete, timely observation is custody.
      empty = empty && Date.now() <= scopeDeadline;
      if (empty) {
        break;
      }
      if (Date.now() >= deadline) {
        break;
      }
      await delay(Math.min(50, deadline - Date.now()));
    } while (Date.now() < deadline);
    // A failed scope can still contain descendants after a SIGKILL timeout.
    // Only kernel extinction or manager-confirmed removal releases admission.
    if (!empty || Date.now() > scopeDeadline) {
      throw Object.assign(
        new Error("Memory scope cleanup could not be verified: " + unit, { cause: failure }),
        {
          code: "EPROCESSGROUP_CLEANUP_FAILED",
          processTreeState: "indeterminate",
        },
      );
    }
    if (hasUnjoinedWork(failure)) {
      // The cgroup includes detached descendants that escaped the inner process group.
      // Preserve failure, but replace its superseded cleanup receipt after extinction.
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
      ...(innerDeadline === undefined ? {} : { deadlineAt: innerDeadline }),
      // Cgroup ownership starts cleanup at launcher exit, even when a detached
      // descendant still holds output open and the caller supplied no deadline.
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
