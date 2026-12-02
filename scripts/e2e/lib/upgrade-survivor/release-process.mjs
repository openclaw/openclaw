import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";

const outputLimit = 64 * 1024;

export function reportSchemaDowngradePhase(phase, facts = {}, error) {
  if (process.env.OPENCLAW_UPGRADE_SURVIVOR_RELEASE_CASE !== "downgrade") {
    return;
  }
  try {
    const failure =
      error === undefined
        ? {}
        : {
            failure: {
              kind: ["Error", "AssertionError", "SyntaxError", "TypeError", "AbortError"].includes(
                error?.name,
              )
                ? error.name
                : "other",
              messageSha256: createHash("sha256")
                .update(String(error?.message ?? error))
                .digest("hex"),
            },
          };
    console.error(`[schema-downgrade] ${JSON.stringify({ phase, ...facts, ...failure })}`);
  } catch {
    // Diagnostic output must not replace the fixture's original failure.
  }
}

export function killFixtureProcessGroup(pid, signal = "SIGKILL") {
  if (!pid) {
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") {
      throw error;
    }
  }
}

// A release launcher may respawn: own the entire detached process group, not just Node.
export function startNodeFixture(args, env) {
  let tail = Buffer.alloc(0);
  let spawnError;
  let stdoutBytes = 0;
  let stderrBytes = 0;
  const child = spawn(process.execPath, args, {
    env,
    cwd: env.HOME,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const facts = () => ({
    pid: child.pid ?? null,
    exitCode: child.exitCode,
    signal: child.signalCode,
    stdoutBytes,
    stderrBytes,
    stdoutEnded: child.stdout.readableEnded,
    stderrEnded: child.stderr.readableEnded,
    stdoutDestroyed: child.stdout.destroyed,
    stderrDestroyed: child.stderr.destroyed,
  });
  reportSchemaDowngradePhase("process.spawn", facts());
  const exited = new Promise((resolve) => {
    child.once("error", (error) => {
      spawnError = error;
      reportSchemaDowngradePhase("process.spawn-error", facts(), error);
      resolve({ code: null, signal: null });
    });
    child.once("exit", (code, signal) => {
      reportSchemaDowngradePhase("process.exit", facts());
      resolve({ code, signal });
    });
  });
  const done = new Promise((resolve) => {
    // A detached child can keep these pipes open after the launcher itself exits.
    child.once("close", (code, signal) => {
      reportSchemaDowngradePhase("process.close", facts());
      resolve({ code, signal });
    });
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => {
      if (stream === child.stdout) stdoutBytes += chunk.length;
      else stderrBytes += chunk.length;
      tail =
        chunk.length >= outputLimit
          ? Buffer.from(chunk.subarray(-outputLimit))
          : Buffer.concat([tail.subarray(-(outputLimit - chunk.length)), chunk]);
    });
  }
  let stopping;
  return {
    child,
    exited,
    done,
    output: () => tail.toString("utf8"),
    error: () => spawnError,
    stop(initialSignal = "SIGTERM", graceMs = 2000) {
      stopping ??= (async () => {
        reportSchemaDowngradePhase("process.stop.begin", { ...facts(), initialSignal, graceMs });
        const childGroups = new Set();
        let inspectionError;
        if (child.pid && child.exitCode === null && child.signalCode === null && !spawnError) {
          try {
            // Snapshot before signaling: detached children are reparented when the resident exits.
            const listing = execFileSync("ps", ["-axo", "ppid=,pgid="], {
              encoding: "utf8",
              timeout: 2000,
            });
            for (const line of listing.trim().split("\n")) {
              const [parentPid, group] = line.trim().split(/\s+/).map(Number);
              if (parentPid === child.pid && group > 0 && group !== child.pid) {
                childGroups.add(group);
              }
            }
          } catch (error) {
            inspectionError = error;
          }
        }
        reportSchemaDowngradePhase("process.stop.signal", { ...facts(), initialSignal });
        killFixtureProcessGroup(child.pid, initialSignal);
        let hardShutdown = initialSignal === "SIGKILL";
        if (!hardShutdown) {
          let timer;
          try {
            hardShutdown = !(await Promise.race([
              done.then(() => true),
              new Promise((resolve) => {
                timer = setTimeout(() => resolve(false), graceMs);
              }),
            ]));
          } finally {
            clearTimeout(timer);
          }
        }
        // Reap the owned group, but leave detached children alone after a graceful close.
        killFixtureProcessGroup(child.pid);
        if (hardShutdown) {
          reportSchemaDowngradePhase("process.stop.hard-shutdown", {
            ...facts(),
            childGroups: childGroups.size,
          });
          for (const group of childGroups) {
            killFixtureProcessGroup(group);
          }
          let timer;
          try {
            await Promise.race([
              done,
              new Promise((resolve, reject) => {
                timer = setTimeout(() => {
                  reportSchemaDowngradePhase("process.stop.close-deadline", facts());
                  child.stdout.destroy();
                  child.stderr.destroy();
                  if (child.exitCode === null && child.signalCode === null && !spawnError) {
                    reject(new Error("Fixture did not exit within 2 seconds of SIGKILL"));
                  } else {
                    resolve();
                  }
                }, 2000);
              }),
            ]);
          } finally {
            clearTimeout(timer);
          }
        }
        reportSchemaDowngradePhase("process.stop.await-close", facts());
        const exit = await done;
        reportSchemaDowngradePhase("process.stop.closed", facts());
        if (inspectionError) {
          throw new Error("Could not inspect fixture child process groups", {
            cause: inspectionError,
          });
        }
        return exit;
      })();
      return stopping;
    },
  };
}
